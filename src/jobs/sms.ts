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
import { writeAudit } from "@/modules/audit";
import { notify } from "@/modules/notifications";
import { inngest } from "./client";
import { DOMAIN_EVENTS, WEBHOOK_EVENTS } from "./events";

/**
 * Twilio outbound sends + inbound webhook processing (T060). Two halves,
 * one file (matching the brief's file list):
 *
 *   1. `sendOutboundMessageTx`/`sendOutboundMessage` — the ONE path every
 *      outbound SMS goes through (the ack branch in src/jobs/lead-created.ts
 *      AND the office conversation UI's send box, T063's binding decision
 *      7: "server action -> sendSms"): consent + quiet-hours gate, write the
 *      `message` row, call src/integrations/twilio.ts's pure `sendSms`,
 *      record the outcome.
 *   2. `runInboundTwilioEvent` — the Inngest consumer for
 *      `webhook/twilio.received` (enqueued by src/app/api/webhooks/twilio/
 *      route.ts, T018/T060): classifies the persisted, already-signature-
 *      verified payload as either a delivery-status callback or a genuine
 *      inbound message, and dispatches accordingly. Triggered on the SAME
 *      transport-level event Stripe/Dropbox Sign's consumers use
 *      (src/jobs/{payments,signing}.ts) — no extra domain-event hop.
 */

// --- Outbound (consent + quiet-hours gated) ---------------------------------------------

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

/** True when `now` falls inside the company's configured allowed-send window (`quiet_hours_start`..`quiet_hours_end`) — the window OUTSIDE it is "quiet hours," blocked for non-transactional sends only. Handles both a same-day window (08:00-21:00) and an overnight wrap (e.g. 22:00-06:00). */
export function isWithinAllowedSendWindow(companyRow: { quietHoursStart: string; quietHoursEnd: string }, now: Date = new Date()): boolean {
  const startMin = parseHHMM(companyRow.quietHoursStart);
  const endMin = parseHHMM(companyRow.quietHoursEnd);
  const nowMin = now.getUTCHours() * 60 + now.getUTCMinutes();
  if (startMin === endMin) return true; // degenerate "24h window" configuration
  if (startMin < endMin) return nowMin >= startMin && nowMin < endMin;
  return nowMin >= startMin || nowMin < endMin; // overnight wrap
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
  /** `"ack"` is transactional (FR-003 clarification: 24/7, bypasses quiet hours); every other kind is non-transactional and gated by `isWithinAllowedSendWindow`. */
  kind: "ack" | "reply";
}

export type SendOutboundMessageResult =
  | { status: "sent"; messageId: string; twilioSid: string }
  | { status: "blocked"; reason: string }
  | { status: "failed"; messageId: string; reason: string };

/**
 * Core send logic on an ALREADY-OPEN transaction (src/jobs/lead-created.ts's
 * ack branch calls this directly, inside its own `withCompany`). "When in
 * doubt, don't send" (group-M-brief.md's constitutional framing): every
 * gate below is a `blocked` result, never a thrown error and never a
 * best-effort send — consent, a configured sender, and (for non-
 * transactional kinds) the allowed-hours window are all hard requirements.
 */
export async function sendOutboundMessageTx(tx: DatabaseTransaction, params: SendOutboundMessageParams): Promise<SendOutboundMessageResult> {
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
  if (!customerRow.smsConsentBasis || customerRow.smsConsentBasis === "none") {
    return { status: "blocked", reason: "No recorded SMS consent for this contact." };
  }
  if (params.kind !== "ack" && !isWithinAllowedSendWindow(companyRow)) {
    return { status: "blocked", reason: "Outside quiet hours — non-transactional messages only send during the configured window." };
  }

  const conversationId = await getOrCreateConversationTx(tx, params.companyId, params.leadId);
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
    })
    .returning({ id: message.id });
  const messageId = messageRow!.id;

  try {
    const result = await sendSms({ to: customerRow.phone, from: companyRow.twilioNumber, body: params.body });
    await tx.update(message).set({ status: "sent", twilioSid: result.sid }).where(eq(message.id, messageId));
    return { status: "sent", messageId, twilioSid: result.sid };
  } catch (error) {
    const reason = error instanceof Error ? error.message : "Unknown Twilio error";
    await tx.update(message).set({ status: "failed", errorCode: reason }).where(eq(message.id, messageId));
    captureError(error, { stage: "sms-send", companyId: params.companyId, leadId: params.leadId, messageId });
    return { status: "failed", messageId, reason };
  }
}

/** Public wrapper — opens its own `withCompany` transaction. Used by the office conversation UI's send action (T063). */
export async function sendOutboundMessage(params: SendOutboundMessageParams, db?: Database): Promise<SendOutboundMessageResult> {
  return withCompany(params.companyId, (tx) => sendOutboundMessageTx(tx, params), db);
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

/** Genuine inbound message: known-number threading, STOP/opt-out, or unknown-number auto-lead-creation. */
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
  const [companyRow] = await withoutTenant((tx) => tx.select({ id: company.id }).from(company).where(eq(company.twilioNumber, to)).limit(1), db);
  if (!companyRow) return { status: "skipped-not-actionable" };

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

  let leadId: string;
  let consentBasis: CustomerSmsConsentBasis | null;
  let assignedUserId: string | null = null;
  let leadCreated = false;

  if (customerRow) {
    if (stop) {
      await withCompany(
        companyRow.id,
        async (tx) => {
          await tx.update(customer).set({ smsOptOut: true }).where(eq(customer.id, customerRow.id));
          await writeAudit(tx, {
            companyId: companyRow.id,
            entityType: "customer",
            entityId: customerRow.id,
            action: "sms_opted_out",
            newValue: { body },
          });
        },
        db,
      );
    }

    const openLead = await withCompany(
      companyRow.id,
      async (tx) => {
        const leads = await tx.select().from(lead).where(eq(lead.customerId, customerRow.id)).orderBy(desc(lead.createdAt));
        return leads.find((l) => l.stage !== "won" && l.stage !== "lost") ?? leads[0] ?? null;
      },
      db,
    );
    if (!openLead) {
      return stop ? { status: "opted_out" } : { status: "skipped-not-actionable" };
    }
    leadId = openLead.id;
    consentBasis = customerRow.smsConsentBasis;
    assignedUserId = openLead.assignedUserId;
  } else {
    if (stop) {
      // Nothing on file for this number — no consent/opt-out state to flip.
      return { status: "skipped-not-actionable" };
    }
    // Unknown number: auto-create a lead (source "sms", consent basis
    // "none" — inbound texts are not consent to marketing, T060 binding
    // decision 4). Reuses the SAME createLead() the form/manual paths use.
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
      if (assignedUserId && !stop) {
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
  return stop ? { status: "opted_out", leadId } : { status: "threaded", leadId };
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
