import { and, eq, isNull } from "drizzle-orm";
import type { Database, DatabaseTransaction } from "@/db";
import { withCompany } from "@/db";
import { company } from "@/db/schema/company";
import { customer } from "@/db/schema/customer";
import { lead } from "@/db/schema/lead";
import { property } from "@/db/schema/property";
import { hasIntegration } from "@/lib/env";
import { captureError } from "@/lib/observability";
import { escapeHtml, notify, sendEmail } from "@/modules/notifications";
import { assignLead } from "@/modules/crm/assignment";
import { findDuplicateCustomers } from "@/modules/crm/dedupe";
import { recordAckSent, recordFlaggedManual } from "@/modules/crm/metrics";
import { deliverQueuedMessage, queueOutboundMessageTx } from "./sms";
import { inngest } from "./client";
import { DOMAIN_EVENTS } from "./events";

/**
 * `lead/created` pipeline job (T059, contracts/events.md's row + group-M-
 * brief.md binding decision 3): geocode enqueue, dedupe fingerprint flag,
 * assignment, the FR-003-CLARIFIED ack branch, and a general "new lead
 * assigned" notification. Idempotent per lead — every step re-checks the
 * lead's CURRENT persisted state before acting, so an Inngest retry (or a
 * second delivery of the same event) never double-sends the ack SMS,
 * double-assigns, or double-flags.
 *
 * FR-003 as CLARIFIED, verbatim: acknowledgment texts ONLY with a textable
 * number + recorded consent basis; everyone else gets flagged for
 * immediate manual follow-up (email ack when possible) inside the same
 * 2-minute SLA. "When in doubt, don't send" — any failure/ambiguity in the
 * SMS branch (blocked by consent, quiet hours [never applies to ack, but
 * defensive], Twilio unconfigured, or the send itself failing) falls
 * through to the flagged branch rather than silently doing nothing.
 *
 * THREE PHASES (code review fix round 1, IMPORTANT 3 — mirrors src/jobs/
 * sms.ts's queue/deliver split): phase 1 (one transaction) reads state,
 * flags dedupe, assigns, and either QUEUES an ack SMS (never calls Twilio)
 * or resolves the flagged branch directly (no Twilio involved there).
 * Phase 2 (outside any transaction) calls Twilio for a queued ack. Phase 3
 * (a fresh transaction) records the delivery outcome — `ack_sent_at` on
 * success, or the flagged branch on failure. This is what makes an
 * aborted-after-Twilio-succeeded retry safe: phase 1's `queued` message row
 * is already durable by the time Twilio is ever called.
 */

const DEFAULT_ACK_TEMPLATE = "Thanks for reaching out to {{company_name}}! We'll be in touch shortly.";

/** `{{company_name}}`/`{{customer_name}}` placeholders (T061's settings UI shows a live preview of the same substitution). Falls back to a sane default when the company hasn't configured one yet — FR-003 promises an ack, not a blank message. */
function renderAckTemplate(template: string | null, vars: { companyName: string; customerName: string }): string {
  const base = template && template.trim().length > 0 ? template : DEFAULT_ACK_TEMPLATE;
  return base.replace(/\{\{\s*company_name\s*\}\}/g, vars.companyName).replace(/\{\{\s*customer_name\s*\}\}/g, vars.customerName);
}

/** Best-effort homeowner-facing acknowledgment email (FR-003: "email acknowledgment when an email is on file"). Distinct from `notify()`, which emails the STAFF assignee — this addresses the CUSTOMER directly. Swallows failures (never blocks the flagged branch's other effects). Same accepted "inside an open transaction" risk `notify()`'s own Resend fallback already documents — a duplicate courtesy email on a rare retry is a far smaller harm than a duplicate BILLED SMS (the reason the Twilio call itself was moved out of any transaction — see this file's docstring). */
async function sendCustomerAckEmail(companyName: string, to: string, customerName: string): Promise<void> {
  if (!hasIntegration("resend")) return;
  try {
    await sendEmail({
      to,
      subject: `${companyName}: we received your request`,
      html: `<p>Hi ${escapeHtml(customerName)},</p><p>Thanks for reaching out to ${escapeHtml(companyName)} — we received your request and will be in touch shortly.</p>`,
    });
  } catch (error) {
    captureError(error, { stage: "lead-created-customer-ack-email" });
  }
}

interface FlagParams {
  companyId: string;
  leadId: string;
  leadCreatedAt: Date;
  customerName: string;
  customerEmail: string | null;
  companyName: string | null;
  assignedUserId: string | null;
}

/**
 * The flagged branch's effects — guarded so it is safe to call from EITHER
 * phase 1 (no textable/consented number at all) OR phase 3 (a queued ack's
 * Twilio delivery genuinely failed). The guarded UPDATE (`WHERE needs_
 * first_touch_at IS NULL AND ack_sent_at IS NULL`) is the idempotency
 * check: a no-op (returns `false`) if some other attempt already resolved
 * this lead's ack decision one way or the other.
 */
async function flagForManualFollowUp(tx: DatabaseTransaction, params: FlagParams): Promise<boolean> {
  const updated = await tx
    .update(lead)
    .set({ needsFirstTouchAt: new Date() })
    .where(and(eq(lead.id, params.leadId), isNull(lead.needsFirstTouchAt), isNull(lead.ackSentAt)))
    .returning({ id: lead.id });
  if (updated.length === 0) return false;

  if (params.customerEmail && params.companyName) {
    await sendCustomerAckEmail(params.companyName, params.customerEmail, params.customerName);
  }
  if (params.assignedUserId) {
    await notify(tx, {
      companyId: params.companyId,
      userId: params.assignedUserId,
      kind: "lead_needs_first_touch",
      title: "Lead needs immediate follow-up",
      body: `${params.customerName} could not be texted automatically — follow up now.`,
      href: `/leads/${params.leadId}`,
    });
  }
  recordFlaggedManual({ companyId: params.companyId, leadId: params.leadId, createdAt: params.leadCreatedAt });
  return true;
}

export interface LeadCreatedData {
  companyId: string;
  leadId: string;
}

export type RunLeadCreatedResult =
  | { status: "skipped-not-found" }
  | { status: "ok"; ackBranch: "sms" | "flagged" | "already-done" };

interface Phase1Ok {
  status: "ok";
  ackBranch: "sms-pending" | "flagged" | "already-done";
  queuedMessage: { messageId: string; to: string; from: string; body: string } | null;
  leadCreatedAt: Date;
  customerName: string;
  customerEmail: string | null;
  companyName: string | null;
  assignedUserId: string | null;
  propertyId: string | null;
  propertyGeocodeStatus: string | null;
}
type Phase1Result = { status: "skipped-not-found" } | Phase1Ok;

/** Core pipeline logic (mirrors src/jobs/{payments,signing}.ts: no Inngest `step` wrapper, directly unit-testable). */
export async function runLeadCreated(data: LeadCreatedData, db?: Database): Promise<RunLeadCreatedResult> {
  const phase1 = await withCompany<Phase1Result>(
    data.companyId,
    async (tx) => {
      const [leadRow] = await tx.select().from(lead).where(eq(lead.id, data.leadId)).limit(1);
      if (!leadRow) return { status: "skipped-not-found" as const };

      const [customerRow] = await tx.select().from(customer).where(eq(customer.id, leadRow.customerId)).limit(1);
      const [propertyRow] = await tx
        .select({ id: property.id, geocodeStatus: property.geocodeStatus })
        .from(property)
        .where(eq(property.id, leadRow.propertyId))
        .limit(1);
      const [companyRow] = await tx.select().from(company).where(eq(company.id, data.companyId)).limit(1);

      // 2) dedupe fingerprint + suggestion — flag only, never merge.
      if (!leadRow.dedupeSuspected && customerRow?.dedupeFingerprint) {
        const dupes = await findDuplicateCustomers(tx, customerRow.dedupeFingerprint, customerRow.id);
        if (dupes.length > 0) {
          await tx.update(lead).set({ dedupeSuspected: true }).where(eq(lead.id, leadRow.id));
        }
      }

      // 3) assignment (round_robin | fixed | unconfigured -> unassigned).
      let assignedUserId = leadRow.assignedUserId;
      if (!assignedUserId && companyRow) {
        assignedUserId = await assignLead(tx, data.companyId, leadRow.id);
      }

      // 5) notify assignee of the new lead (general — separate from the
      // ack-branch's specific "needs first touch" page below). Done here,
      // inside phase 1, so it always fires exactly once alongside
      // assignment regardless of which ack branch this lead takes.
      if (assignedUserId) {
        await notify(tx, {
          companyId: data.companyId,
          userId: assignedUserId,
          kind: "lead_assigned",
          title: "New lead assigned",
          body: `${customerRow?.primaryName ?? "A new lead"} — ${leadRow.source}`,
          href: `/leads/${leadRow.id}`,
        });
      }

      const flagParams: FlagParams = {
        companyId: data.companyId,
        leadId: leadRow.id,
        leadCreatedAt: leadRow.createdAt,
        customerName: customerRow?.primaryName ?? "A new lead",
        customerEmail: customerRow?.email ?? null,
        companyName: companyRow?.name ?? null,
        assignedUserId,
      };

      // 4) ack branch (idempotent — at most one of ackSentAt/needsFirstTouchAt is ever set).
      let ackBranch: Phase1Ok["ackBranch"] = "already-done";
      let queuedMessage: Phase1Ok["queuedMessage"] = null;
      if (!leadRow.ackSentAt && !leadRow.needsFirstTouchAt) {
        const textable = Boolean(customerRow?.phone) && customerRow?.smsOptOut === false;
        const consented = Boolean(customerRow?.smsConsentBasis && customerRow.smsConsentBasis !== "none");

        if (textable && consented && customerRow) {
          const body = renderAckTemplate(companyRow?.ackMessageTemplate ?? null, {
            companyName: companyRow?.name ?? "us",
            customerName: customerRow.primaryName,
          });
          // Phase 1 ONLY queues — never calls Twilio (IMPORTANT 3). Consent
          // (incl. the opt-out registry) and quiet-hours gates are
          // re-checked here by `queueOutboundMessageTx` itself.
          const queueResult = await queueOutboundMessageTx(tx, { companyId: data.companyId, leadId: leadRow.id, body, kind: "ack" });
          if (queueResult.status === "queued") {
            ackBranch = "sms-pending";
            queuedMessage = { messageId: queueResult.messageId, to: queueResult.to, from: queueResult.from, body: queueResult.body };
          } else if (queueResult.status === "already-sent") {
            // A previous attempt's phase 3 never committed `ack_sent_at`
            // (crashed between delivery and that write), but delivery
            // itself already succeeded — finalize now, no re-send.
            await tx.update(lead).set({ ackSentAt: new Date() }).where(and(eq(lead.id, leadRow.id), isNull(lead.ackSentAt)));
            recordAckSent({ companyId: data.companyId, leadId: leadRow.id, createdAt: leadRow.createdAt });
            ackBranch = "already-done";
          } else {
            // Blocked at the queue gate (consent/quiet-hours/opt-out/no
            // sender) -> flagged now, synchronously (no Twilio involved).
            await flagForManualFollowUp(tx, flagParams);
            ackBranch = "flagged";
          }
        } else {
          await flagForManualFollowUp(tx, flagParams);
          ackBranch = "flagged";
        }
      }

      return {
        status: "ok" as const,
        ackBranch,
        queuedMessage,
        leadCreatedAt: leadRow.createdAt,
        customerName: flagParams.customerName,
        customerEmail: flagParams.customerEmail,
        companyName: flagParams.companyName,
        assignedUserId,
        propertyId: propertyRow?.id ?? null,
        propertyGeocodeStatus: propertyRow?.geocodeStatus ?? null,
      };
    },
    db,
  );

  if (phase1.status === "skipped-not-found") return phase1;

  if (phase1.propertyId && phase1.propertyGeocodeStatus === null) {
    // 1) geocode enqueue — best-effort, outside the main transaction (a
    // network round trip to Inngest should never hold a DB transaction
    // open, and a failure here must not undo the ack/assignment work above).
    try {
      await inngest.send({ name: DOMAIN_EVENTS.property.geocodeRequested, data: { companyId: data.companyId, propertyId: phase1.propertyId } });
    } catch (error) {
      captureError(error, { stage: "lead-created-geocode-enqueue", leadId: data.leadId });
    }
  }

  if (phase1.ackBranch !== "sms-pending" || !phase1.queuedMessage) {
    return { status: "ok", ackBranch: phase1.ackBranch === "sms-pending" ? "flagged" : phase1.ackBranch };
  }

  // Phase 2: call Twilio OUTSIDE any transaction.
  const delivery = await deliverQueuedMessage(
    data.companyId,
    phase1.queuedMessage.messageId,
    phase1.queuedMessage.to,
    phase1.queuedMessage.from,
    phase1.queuedMessage.body,
    db,
  );

  // Phase 3: record the outcome in a FRESH transaction.
  if (delivery.status === "sent") {
    await withCompany(data.companyId, (tx) => tx.update(lead).set({ ackSentAt: new Date() }).where(and(eq(lead.id, data.leadId), isNull(lead.ackSentAt))), db);
    recordAckSent({ companyId: data.companyId, leadId: data.leadId, createdAt: phase1.leadCreatedAt });
    return { status: "ok", ackBranch: "sms" };
  }

  // Twilio genuinely failed to deliver — "when in doubt, don't send" means
  // a failed SMS attempt is NEVER the lead's only signal; fall through to
  // the flagged branch now, in its own fresh transaction.
  await withCompany(
    data.companyId,
    (tx) =>
      flagForManualFollowUp(tx, {
        companyId: data.companyId,
        leadId: data.leadId,
        leadCreatedAt: phase1.leadCreatedAt,
        customerName: phase1.customerName,
        customerEmail: phase1.customerEmail,
        companyName: phase1.companyName,
        assignedUserId: phase1.assignedUserId,
      }),
    db,
  );
  return { status: "ok", ackBranch: "flagged" };
}

/** Real event wiring (registered in src/app/api/inngest/route.ts). `retries: 4` — same "give a transient blip room to resolve" reasoning src/jobs/{payments,signing}.ts share; no `onFailure` visible-failure write (unlike those two): a lead with no ack/flag is already visible on the pipeline board as a lead with neither `ack_sent_at` nor `needs_first_touch_at` set, which Inngest's own retry (and, worst case, a manual re-send of the same event) resolves without a separate failure-state column. */
export const leadCreated = inngest.createFunction(
  { id: "lead-created", triggers: [{ event: DOMAIN_EVENTS.lead.created }], retries: 4 },
  async ({ event, logger }) => {
    const result = await runLeadCreated(event.data as LeadCreatedData);
    logger.info("lead-created: done", { ...event.data, ...result });
    return result;
  },
);
