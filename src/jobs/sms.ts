import { and, desc, eq, isNull } from "drizzle-orm";
import type { Database, DatabaseTransaction } from "@/db";
import { withCompany, withoutTenant } from "@/db";
import { company } from "@/db/schema/company";
import { customer, type CustomerSmsConsentBasis } from "@/db/schema/customer";
import { lead } from "@/db/schema/lead";
import { conversation, message, type MessageStatus } from "@/db/schema/messaging";
import { webhookEvent } from "@/db/schema/webhook-events";
import { hasIntegration } from "@/lib/env";
import { captureError } from "@/lib/observability";
import { isStopKeyword, sendSms } from "@/integrations/twilio";
import { normalizePhoneDigits } from "@/modules/crm/dedupe";
import { createLead } from "@/modules/crm/leads";
import { isPhoneOptedOut, recordPhoneOptOut } from "@/modules/crm/optout";
import { notify } from "@/modules/notifications";
import { inngest } from "./client";
import { DOMAIN_EVENTS, WEBHOOK_EVENTS } from "./events";

/**
 * Twilio outbound sends + inbound webhook processing (T060). Two halves,
 * one file (matching the brief's file list):
 *
 *   1. `queueOutboundMessageTx` / `deliverQueuedMessage` / `sendOutboundMessage`
 *      — the ONE path every outbound SMS goes through (the ack branch in
 *      src/jobs/lead-created.ts AND the office conversation UI's send box,
 *      T063's binding decision 7). SPLIT INTO TWO TRANSACTIONS (code review
 *      fix round 1, IMPORTANT 3): the Twilio HTTP call must NEVER happen
 *      inside an open DB transaction that might still roll back — if it did
 *      and the transaction aborted AFTER Twilio genuinely sent the message,
 *      a retry would see no trace of the attempt and send a SECOND, real,
 *      billable duplicate. `queueOutboundMessageTx` runs on an
 *      ALREADY-OPEN transaction (so callers like the lead-created pipeline
 *      can gate-check + durably record "we're about to attempt this" as
 *      part of their own atomic unit) and commits a `queued` row WITHOUT
 *      ever calling Twilio. `deliverQueuedMessage` then calls Twilio
 *      OUTSIDE any transaction and records the outcome in a FRESH one —
 *      same "persist first, enqueue/attempt second, mark done last"
 *      discipline src/modules/webhooks/index.ts's `ingestWebhookEvent`/
 *      `markWebhookEventEnqueued` split uses. `message.kind = "ack"` is the
 *      durable idempotency marker across attempts: a retry that lands here
 *      again (a process crash between phases) finds the SAME row (already
 *      `sent` -> no-op; still `queued` -> resumes delivery on it) instead
 *      of inserting a brand-new one.
 *   2. `runInboundTwilioEvent` — the Inngest consumer for
 *      `webhook/twilio.received` (enqueued by src/app/api/webhooks/twilio/
 *      route.ts, T018/T060): classifies the persisted, already-signature-
 *      verified payload as either a delivery-status callback or a genuine
 *      inbound message, and dispatches accordingly. Triggered on the SAME
 *      transport-level event Stripe/Dropbox Sign's consumers use
 *      (src/jobs/{payments,signing}.ts) — no extra domain-event hop.
 *
 * "STOP always wins" (code review fix round 1, CRITICAL 2): STOP handling
 * goes through src/modules/crm/optout.ts's `recordPhoneOptOut` — the
 * durable, phone-keyed registry, not a per-customer-row flag alone (a
 * customer row is never reused across intakes — see createLead's
 * docstring — so a flag on ONE row would not survive a second lead from
 * the same number). Both send gates (`queueOutboundMessageTx` here, and
 * `createLead`'s own check at customer-creation time) consult the registry
 * directly, in addition to the per-row `sms_opt_out` mirror.
 */

// --- Outbound (consent + quiet-hours gated, phase-split around the Twilio call) --------

/**
 * "HH:MM" -> minutes since midnight. KNOWN LIMITATION (see
 * src/db/schema/company.ts's `quietHoursStart` docstring): interpreted
 * against UTC, not a real per-company local timezone — this slice has no
 * timezone column.
 */
function parseHHMM(value: string): number {
  const [h, m] = value.split(":").map((n) => Number(n));
  return (h ?? 0) * 60 + (m ?? 0);
}

/**
 * True when `now` falls inside the company's configured QUIET-HOURS window
 * (`quiet_hours_start`..`quiet_hours_end`) — non-transactional sends are
 * BLOCKED while true. Handles both a same-day window and an overnight wrap
 * (e.g. 21:00-08:00, the default — "don't text at night").
 *
 * Code review fix round 1, IMPORTANT 5: renamed from `isWithinAllowedSend-
 * Window` and INVERTED — the column previously stored the ALLOWED window
 * (this function returned true INSIDE it), which read backwards against
 * every label/doc in this codebase and against TCPA/CTIA's own convention
 * ("quiet hours" = the blocked period). See company.ts's docstring for the
 * full rationale and the accompanying data migration.
 */
export function isWithinQuietHours(companyRow: { quietHoursStart: string; quietHoursEnd: string }, now: Date = new Date()): boolean {
  const startMin = parseHHMM(companyRow.quietHoursStart);
  const endMin = parseHHMM(companyRow.quietHoursEnd);
  const nowMin = now.getUTCHours() * 60 + now.getUTCMinutes();
  if (startMin === endMin) return false; // degenerate "zero-width quiet period" configuration -> never quiet
  if (startMin < endMin) return nowMin >= startMin && nowMin < endMin;
  return nowMin >= startMin || nowMin < endMin; // overnight wrap (the common real case)
}

async function getOrCreateConversationTx(tx: DatabaseTransaction, companyId: string, leadId: string): Promise<string> {
  const [existing] = await tx.select({ id: conversation.id }).from(conversation).where(eq(conversation.leadId, leadId)).limit(1);
  if (existing) return existing.id;
  const [created] = await tx.insert(conversation).values({ companyId, leadId }).returning({ id: conversation.id });
  return created!.id;
}

export interface SendOutboundMessageParams {
  companyId: string;
  leadId: string;
  body: string;
  /** `"ack"` is transactional (FR-003 clarification: 24/7, bypasses quiet hours); every other kind is non-transactional and gated by `isWithinQuietHours`. */
  kind: "ack" | "reply";
}

export type QueueOutboundMessageResult =
  | { status: "queued"; messageId: string; to: string; from: string; body: string }
  | { status: "already-sent"; messageId: string }
  | { status: "blocked"; reason: string };

/**
 * Phase 1 (IMPORTANT 3): gate checks + durably record a `queued` message
 * row. NEVER calls Twilio — safe to run on an ALREADY-OPEN transaction
 * (src/jobs/lead-created.ts's ack branch calls this as part of its own
 * larger, atomic pipeline transaction). "When in doubt, don't send"
 * (group-M-brief.md's constitutional framing): every gate below is a
 * `blocked` result, never a thrown error and never a best-effort send.
 *
 * IDEMPOTENCY ACROSS ATTEMPTS (`kind: "ack"` only — a deliberate,
 * staff-initiated `"reply"` is never auto-retried, so it always gets a
 * fresh row): before inserting, looks for the most recent `kind="ack"`
 * message already on this conversation. `sent`/`delivered` -> `already-
 * sent` (a previous attempt already delivered it; the caller must NOT
 * re-send). `queued` -> reused as-is (an interrupted previous attempt;
 * `deliverQueuedMessage` will retry delivery on the SAME row, never a
 * second one). `failed` -> falls through to insert a genuinely NEW attempt.
 */
export async function queueOutboundMessageTx(tx: DatabaseTransaction, params: SendOutboundMessageParams): Promise<QueueOutboundMessageResult> {
  const [leadRow] = await tx.select({ customerId: lead.customerId }).from(lead).where(eq(lead.id, params.leadId)).limit(1);
  if (!leadRow) return { status: "blocked", reason: "Lead not found." };

  const [customerRow] = await tx.select().from(customer).where(eq(customer.id, leadRow.customerId)).limit(1);
  if (!customerRow) return { status: "blocked", reason: "Customer not found." };

  const [companyRow] = await tx
    .select({ twilioNumber: company.twilioNumber, quietHoursStart: company.quietHoursStart, quietHoursEnd: company.quietHoursEnd })
    .from(company)
    .where(eq(company.id, params.companyId))
    .limit(1);

  if (!hasIntegration("twilio")) {
    return { status: "blocked", reason: "SMS is not configured for this environment." };
  }
  if (!companyRow?.twilioNumber) {
    return { status: "blocked", reason: "No sender number is configured — set one in Settings > Messaging." };
  }
  if (!customerRow.phone) {
    return { status: "blocked", reason: "This contact has no phone number on file." };
  }
  if (customerRow.smsOptOut) {
    return { status: "blocked", reason: "This contact has opted out of SMS." };
  }
  // CRITICAL 2 (code review fix round 1): consult the durable opt-out
  // registry directly too — defense in depth alongside the per-row flag
  // (which `createLead` already mirrors a registered opt-out onto at
  // creation time; this is the "send" gate's OWN independent check, per
  // the review's explicit "BOTH send gates ... consult the registry").
  const phoneFingerprint = normalizePhoneDigits(customerRow.phone);
  if (!phoneFingerprint) {
    // FAIL CLOSED on a number that will not normalize. This used to read
    // `if (phoneFingerprint && ...)`, which skipped the registry lookup
    // entirely for such a number and fell through to send — the registry is
    // KEYED on the normalized digits, so "cannot check" was silently treated
    // as "is not opted out." A value like "12-34-5" is seven characters, five
    // digits, and passed every validator this path had.
    return { status: "blocked", reason: "This contact's phone number cannot be checked against the opt-out list." };
  }
  if (await isPhoneOptedOut(tx, params.companyId, phoneFingerprint)) {
    return { status: "blocked", reason: "This contact has opted out of SMS." };
  }
  if (!customerRow.smsConsentBasis || customerRow.smsConsentBasis === "none") {
    return { status: "blocked", reason: "No recorded SMS consent for this contact." };
  }
  if (params.kind !== "ack" && isWithinQuietHours(companyRow)) {
    return { status: "blocked", reason: "Within quiet hours — non-transactional messages only send outside the configured window." };
  }

  const conversationId = await getOrCreateConversationTx(tx, params.companyId, params.leadId);

  if (params.kind === "ack") {
    const [existing] = await tx
      .select({ id: message.id, status: message.status, body: message.body })
      .from(message)
      .where(and(eq(message.conversationId, conversationId), eq(message.kind, "ack")))
      .orderBy(desc(message.createdAt))
      .limit(1);
    if (existing) {
      if (existing.status === "sent" || existing.status === "delivered") {
        return { status: "already-sent", messageId: existing.id };
      }
      if (existing.status === "queued") {
        return { status: "queued", messageId: existing.id, to: customerRow.phone, from: companyRow.twilioNumber, body: existing.body ?? params.body };
      }
      // "failed" (or "received", unreachable for an outbound kind) — a
      // previous attempt did not succeed; fall through to a fresh row.
    }
  }

  const [messageRow] = await tx
    .insert(message)
    .values({
      companyId: params.companyId,
      conversationId,
      direction: "out",
      channel: "sms",
      body: params.body,
      status: "queued",
      consentBasis: customerRow.smsConsentBasis,
      kind: params.kind,
    })
    .returning({ id: message.id });

  return { status: "queued", messageId: messageRow!.id, to: customerRow.phone, from: companyRow.twilioNumber, body: params.body };
}

export type SendOutboundMessageResult =
  | { status: "sent"; messageId: string; twilioSid: string }
  | { status: "blocked"; reason: string }
  | { status: "failed"; messageId: string; reason: string };

/**
 * Phase 2+3 (IMPORTANT 3): call Twilio OUTSIDE any transaction, then record
 * the outcome in a FRESH one. `messageId`/`to`/`from`/`body` come from
 * `queueOutboundMessageTx`'s `"queued"` result. Re-checks the row's CURRENT
 * status first — if some other caller already resolved it (`sent`/
 * `failed`) since it was queued, this is a no-op (never double-sends).
 * Guarded UPDATEs (`WHERE status = 'queued'`) close the same race a
 * concurrent duplicate delivery attempt could otherwise hit.
 */
export async function deliverQueuedMessage(
  companyId: string,
  messageId: string,
  to: string,
  from: string,
  body: string,
  db?: Database,
): Promise<{ status: "sent"; twilioSid: string } | { status: "failed"; reason: string }> {
  const [current] = await withCompany(companyId, (tx) => tx.select({ status: message.status, twilioSid: message.twilioSid }).from(message).where(eq(message.id, messageId)).limit(1), db);
  if (current && current.status !== "queued") {
    // Already resolved by a previous attempt (or a concurrent one that won
    // the race below) — report its ACTUAL outcome rather than re-sending.
    if (current.status === "sent" || current.status === "delivered") {
      return { status: "sent", twilioSid: current.twilioSid ?? "" };
    }
    return { status: "failed", reason: "Already resolved as failed by a previous attempt." };
  }

  try {
    const result = await sendSms({ to, from, body });
    await withCompany(companyId, (tx) => tx.update(message).set({ status: "sent", twilioSid: result.sid }).where(and(eq(message.id, messageId), eq(message.status, "queued"))), db);
    return { status: "sent", twilioSid: result.sid };
  } catch (error) {
    const reason = error instanceof Error ? error.message : "Unknown Twilio error";
    await withCompany(companyId, (tx) => tx.update(message).set({ status: "failed", errorCode: reason }).where(and(eq(message.id, messageId), eq(message.status, "queued"))), db);
    captureError(error, { stage: "sms-send", companyId, messageId });
    return { status: "failed", reason };
  }
}

/** Public one-shot wrapper (T063's office conversation send action): queue then immediately attempt delivery, in two separate transactions (IMPORTANT 3). */
export async function sendOutboundMessage(params: SendOutboundMessageParams, db?: Database): Promise<SendOutboundMessageResult> {
  const queued = await withCompany(params.companyId, (tx) => queueOutboundMessageTx(tx, params), db);
  if (queued.status === "blocked") return queued;
  if (queued.status === "already-sent") {
    const [row] = await withCompany(params.companyId, (tx) => tx.select({ twilioSid: message.twilioSid }).from(message).where(eq(message.id, queued.messageId)).limit(1), db);
    return { status: "sent", messageId: queued.messageId, twilioSid: row?.twilioSid ?? "" };
  }

  const delivered = await deliverQueuedMessage(params.companyId, queued.messageId, queued.to, queued.from, queued.body, db);
  return delivered.status === "sent"
    ? { status: "sent", messageId: queued.messageId, twilioSid: delivered.twilioSid }
    : { status: "failed", messageId: queued.messageId, reason: delivered.reason };
}

// --- Inbound webhook processing ----------------------------------------------------------

export interface SmsInboundReceivedData {
  webhookEventId: string;
}

function classifyTwilioPayload(payload: Record<string, unknown>): "inbound" | "status" | "unknown" {
  if (typeof payload.MessageStatus === "string" && payload.MessageStatus.length > 0) return "status";
  if (typeof payload.From === "string" && (typeof payload.Body === "string" || payload.SmsStatus === "received")) return "inbound";
  return "unknown";
}

function extractMediaUrls(payload: Record<string, unknown>): string[] {
  const count = typeof payload.NumMedia === "string" ? Number.parseInt(payload.NumMedia, 10) : 0;
  if (!Number.isFinite(count) || count <= 0) return [];
  const urls: string[] = [];
  for (let i = 0; i < count; i++) {
    const url = payload[`MediaUrl${i}`];
    if (typeof url === "string") urls.push(url);
  }
  return urls;
}

function mapTwilioStatus(status: string): MessageStatus | null {
  switch (status) {
    case "queued":
    case "accepted":
    case "sending":
      return "queued";
    case "sent":
      return "sent";
    case "delivered":
      return "delivered";
    case "failed":
    case "undelivered":
      return "failed";
    default:
      return null;
  }
}

export type RunInboundTwilioEventResult =
  | { status: "status_updated" }
  | { status: "opted_out"; leadId?: string }
  | { status: "threaded"; leadId: string }
  | { status: "lead_created"; leadId: string }
  | { status: "skipped-not-actionable" };

/** Delivery-status callback (`MessageStatus` present): find the `message` row by `twilio_sid` and advance its status — never regresses `delivered`/`failed` (a delayed out-of-order callback is a no-op, matching events.md's failure contract: the LATEST terminal state wins, not the latest delivery). */
async function handleStatusCallback(payload: Record<string, unknown>, db?: Database): Promise<RunInboundTwilioEventResult> {
  const sid = typeof payload.MessageSid === "string" ? payload.MessageSid : null;
  const statusRaw = typeof payload.MessageStatus === "string" ? payload.MessageStatus.toLowerCase() : null;
  if (!sid || !statusRaw) return { status: "skipped-not-actionable" };

  const nextStatus = mapTwilioStatus(statusRaw);
  if (!nextStatus) return { status: "skipped-not-actionable" };

  const [messageRow] = await withoutTenant((tx) => tx.select().from(message).where(eq(message.twilioSid, sid)).limit(1), db);
  if (!messageRow) return { status: "skipped-not-actionable" };
  if (messageRow.status === "delivered" || messageRow.status === "failed") {
    return { status: "status_updated" }; // already terminal — no-op
  }

  const errorCode = typeof payload.ErrorCode === "string" ? payload.ErrorCode : null;
  await withCompany(
    messageRow.companyId,
    (tx) =>
      tx
        .update(message)
        .set({ status: nextStatus, errorCode: nextStatus === "failed" ? errorCode : messageRow.errorCode })
        .where(eq(message.id, messageRow.id)),
    db,
  );
  return { status: "status_updated" };
}

/** Placeholder property for an unknown-number-triggered lead (T060: "unknown number -> auto-create lead") — inbound SMS carries no address at all. Staff fills in the real address once they follow up; property has no dedicated edit surface in this slice (out of scope). */
function unknownInboundProperty() {
  return {
    addressLine1: "Address unknown — captured from inbound text",
    city: "Unknown",
    state: "XX",
    zip: "00000",
  };
}

/** Genuine inbound message: known-number threading, STOP/opt-out, or unknown-number (or known-customer-with-zero-leads — IMPORTANT 8) auto-lead-creation. */
async function handleInboundMessage(payload: Record<string, unknown>, db?: Database): Promise<RunInboundTwilioEventResult> {
  const from = typeof payload.From === "string" ? payload.From : null;
  const to = typeof payload.To === "string" ? payload.To : null;
  const body = typeof payload.Body === "string" ? payload.Body : "";
  const sid = typeof payload.MessageSid === "string" ? payload.MessageSid : null;
  if (!from || !to) return { status: "skipped-not-actionable" };

  const mediaUrls = extractMediaUrls(payload);
  const stop = isStopKeyword(body);

  // The Twilio `To` number IS the routing capability — the sanctioned
  // cross-tenant lookup pattern src/modules/proposal/share.ts documents for
  // token-capability routes, applied here to a phone number instead of a
  // share token.
  //
  // FAIL CLOSED on ambiguity (polish audit C1): `company_twilio_number_
  // unique` makes two companies claiming one number impossible going
  // forward, but this consumer must never depend on that alone — a
  // pre-index duplicate, or a future migration mistake, would otherwise
  // route a homeowner's reply (or STOP) to an ARBITRARY tenant via
  // `.limit(1)` with no ORDER BY. More than one match -> log loudly and
  // refuse to route, never guess.
  const companyRows = await withoutTenant((tx) => tx.select({ id: company.id }).from(company).where(eq(company.twilioNumber, to)), db);
  if (companyRows.length !== 1) {
    if (companyRows.length > 1) {
      captureError(new Error(`handleInboundMessage: ${companyRows.length} companies claim sender number — refusing to route`), {
        stage: "sms-inbound-ambiguous-number",
        matchCount: companyRows.length,
      });
    }
    return { status: "skipped-not-actionable" };
  }
  const companyRow = companyRows[0]!;

  const normalizedFrom = normalizePhoneDigits(from);
  const fingerprint = normalizedFrom ? `phone:${normalizedFrom}` : null;

  const customerRow = fingerprint
    ? await withCompany(
        companyRow.id,
        async (tx) => {
          const [row] = await tx
            .select()
            .from(customer)
            .where(and(eq(customer.dedupeFingerprint, fingerprint), isNull(customer.deletedAt)))
            .limit(1);
          return row ?? null;
        },
        db,
      )
    : null;

  if (stop) {
    if (customerRow && normalizedFrom) {
      // CRITICAL 2 (code review fix round 1): route through the durable
      // registry — flips EVERY customer row sharing this fingerprint (not
      // just this one), and survives every future lead from this number.
      await withCompany(companyRow.id, (tx) => recordPhoneOptOut(tx, companyRow.id, normalizedFrom, "stop"), db);
      return { status: "opted_out" };
    }
    // Nothing on file for this number — no consent/opt-out state to flip.
    return { status: "skipped-not-actionable" };
  }

  let leadId: string;
  let consentBasis: CustomerSmsConsentBasis | null;
  let assignedUserId: string | null = null;
  let leadCreated = false;

  const openLead = customerRow
    ? await withCompany(
        companyRow.id,
        async (tx) => {
          const leads = await tx.select().from(lead).where(eq(lead.customerId, customerRow.id)).orderBy(desc(lead.createdAt));
          return leads.find((l) => l.stage !== "won" && l.stage !== "lost") ?? leads[0] ?? null;
        },
        db,
      )
    : null;

  if (openLead) {
    leadId = openLead.id;
    consentBasis = customerRow!.smsConsentBasis;
    assignedUserId = openLead.assignedUserId;
  } else {
    // Unknown number OR a known customer with ZERO leads (code review fix
    // round 1, IMPORTANT 8 — previously silently dropped the message):
    // auto-create a lead (source "sms", consent basis "none" — inbound
    // texts are not consent to marketing, T060 binding decision 4). Reuses
    // the SAME createLead() the form/manual paths use; a known customer
    // with zero leads gets a FRESH customer+property row here too (never
    // silent-merge, per createLead's own policy) — the lead-created
    // pipeline's dedupe step will flag it for a human to review/merge, same
    // as any other fingerprint collision.
    const created = await createLead(
      companyRow.id,
      { source: "sms", customer: { primaryName: from, phone: from, smsConsentBasis: "none" }, property: unknownInboundProperty() },
      {},
      db,
    );
    leadId = created.leadId;
    consentBasis = "none";
    leadCreated = true;
  }

  await withCompany(
    companyRow.id,
    async (tx) => {
      const conversationId = await getOrCreateConversationTx(tx, companyRow.id, leadId);
      await tx.insert(message).values({
        companyId: companyRow.id,
        conversationId,
        direction: "in",
        channel: "sms",
        body,
        mediaUrls: mediaUrls.length > 0 ? mediaUrls : null,
        twilioSid: sid,
        status: "received",
        consentBasis,
      });
      if (assignedUserId) {
        await notify(tx, {
          companyId: companyRow.id,
          userId: assignedUserId,
          kind: "lead_reply_received",
          title: "New reply",
          body: body.trim().length > 0 ? body.slice(0, 140) : "(media message)",
          href: `/leads/${leadId}`,
        });
      }
    },
    db,
  );

  if (leadCreated) {
    // Same "best-effort enqueue, never let a failure here lose the
    // already-durable row" discipline the form route / manual-create action
    // use for this exact event — see their own inline try/catch.
    try {
      await inngest.send({ name: DOMAIN_EVENTS.lead.created, data: { companyId: companyRow.id, leadId } });
    } catch (error) {
      captureError(error, { stage: "lead-created-enqueue", leadId, companyId: companyRow.id });
    }
    return { status: "lead_created", leadId };
  }
  return { status: "threaded", leadId };
}

/** Core dispatch (mirrors src/jobs/{payments,signing}.ts: no Inngest `step` wrapper, so a plain unit test can drive it directly). */
export async function runInboundTwilioEvent(data: SmsInboundReceivedData, db?: Database): Promise<RunInboundTwilioEventResult> {
  const [eventRow] = await withoutTenant((tx) => tx.select().from(webhookEvent).where(eq(webhookEvent.id, data.webhookEventId)).limit(1), db);
  if (!eventRow) return { status: "skipped-not-actionable" };

  const payload = eventRow.payload as Record<string, unknown>;
  const kind = classifyTwilioPayload(payload);
  if (kind === "unknown") return { status: "skipped-not-actionable" };
  if (kind === "status") return handleStatusCallback(payload, db);
  return handleInboundMessage(payload, db);
}

/** Real event wiring (registered in src/app/api/inngest/route.ts). Triggered on the SAME transport-level `webhook/twilio.received` event src/app/api/webhooks/twilio/route.ts enqueues (T018) — no extra domain-event hop, matching `paymentsWebhook`/`signingFinalize`'s convention. `retries: 4` for the same "give a transient DB blip room to resolve" reasoning those two share. */
export const smsInboundReceived = inngest.createFunction(
  { id: "sms-inbound-received", triggers: [{ event: WEBHOOK_EVENTS.twilioReceived }], retries: 4 },
  async ({ event, logger }) => {
    const result = await runInboundTwilioEvent(event.data as SmsInboundReceivedData);
    logger.info("sms-inbound-received: done", { ...event.data, ...result });
    return result;
  },
);
