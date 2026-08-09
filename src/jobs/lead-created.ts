import { eq } from "drizzle-orm";
import type { Database } from "@/db";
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
import { sendOutboundMessageTx } from "./sms";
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
 */

const DEFAULT_ACK_TEMPLATE = "Thanks for reaching out to {{company_name}}! We'll be in touch shortly.";

/** `{{company_name}}`/`{{customer_name}}` placeholders (T061's settings UI shows a live preview of the same substitution). Falls back to a sane default when the company hasn't configured one yet — FR-003 promises an ack, not a blank message. */
function renderAckTemplate(template: string | null, vars: { companyName: string; customerName: string }): string {
  const base = template && template.trim().length > 0 ? template : DEFAULT_ACK_TEMPLATE;
  return base.replace(/\{\{\s*company_name\s*\}\}/g, vars.companyName).replace(/\{\{\s*customer_name\s*\}\}/g, vars.customerName);
}

/** Best-effort homeowner-facing acknowledgment email (FR-003: "email acknowledgment when an email is on file"). Distinct from `notify()`, which emails the STAFF assignee — this addresses the CUSTOMER directly. Swallows failures (never blocks the flagged branch's other effects). */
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

export interface LeadCreatedData {
  companyId: string;
  leadId: string;
}

export type RunLeadCreatedResult =
  | { status: "skipped-not-found" }
  | { status: "ok"; ackBranch: "sms" | "flagged" | "already-done" };

/** Core pipeline logic (mirrors src/jobs/{payments,signing}.ts: no Inngest `step` wrapper, directly unit-testable). */
export async function runLeadCreated(data: LeadCreatedData, db?: Database): Promise<RunLeadCreatedResult> {
  const outcome = await withCompany(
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
        assignedUserId = await assignLead(tx, data.companyId, leadRow.id, {
          assignmentRule: companyRow.assignmentRule,
          defaultAssigneeUserId: companyRow.defaultAssigneeUserId,
          assignmentRotationCursor: companyRow.assignmentRotationCursor,
        });
      }

      // 4) ack branch (idempotent — at most one of ackSentAt/needsFirstTouchAt is ever set).
      let ackBranch: "sms" | "flagged" | "already-done" = "already-done";
      if (!leadRow.ackSentAt && !leadRow.needsFirstTouchAt) {
        const textable = Boolean(customerRow?.phone) && customerRow?.smsOptOut === false;
        const consented = Boolean(customerRow?.smsConsentBasis && customerRow.smsConsentBasis !== "none");

        let smsSent = false;
        if (textable && consented && customerRow) {
          const body = renderAckTemplate(companyRow?.ackMessageTemplate ?? null, {
            companyName: companyRow?.name ?? "us",
            customerName: customerRow.primaryName,
          });
          const sendResult = await sendOutboundMessageTx(tx, { companyId: data.companyId, leadId: leadRow.id, body, kind: "ack" });
          if (sendResult.status === "sent") {
            await tx.update(lead).set({ ackSentAt: new Date() }).where(eq(lead.id, leadRow.id));
            recordAckSent({ companyId: data.companyId, leadId: leadRow.id, createdAt: leadRow.createdAt });
            ackBranch = "sms";
            smsSent = true;
          }
          // sendResult "blocked"/"failed" falls through to the flagged
          // branch below — "when in doubt, don't send" means a failed SMS
          // attempt is NEVER the lead's only signal; a human always gets
          // flagged too.
        }

        if (!smsSent) {
          await tx.update(lead).set({ needsFirstTouchAt: new Date() }).where(eq(lead.id, leadRow.id));
          if (customerRow?.email && companyRow?.name) {
            await sendCustomerAckEmail(companyRow.name, customerRow.email, customerRow.primaryName);
          }
          if (assignedUserId) {
            await notify(tx, {
              companyId: data.companyId,
              userId: assignedUserId,
              kind: "lead_needs_first_touch",
              title: "Lead needs immediate follow-up",
              body: `${customerRow?.primaryName ?? "A new lead"} could not be texted automatically — follow up now.`,
              href: `/leads/${leadRow.id}`,
            });
          }
          recordFlaggedManual({ companyId: data.companyId, leadId: leadRow.id, createdAt: leadRow.createdAt });
          ackBranch = "flagged";
        }
      }

      // 5) notify assignee of the new lead (general — separate from the
      // ack-branch's specific "needs first touch" page above).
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

      return {
        status: "ok" as const,
        ackBranch,
        propertyId: propertyRow?.id ?? null,
        propertyGeocodeStatus: propertyRow?.geocodeStatus ?? null,
      };
    },
    db,
  );

  if (outcome.status === "ok" && outcome.propertyId && outcome.propertyGeocodeStatus === null) {
    // 1) geocode enqueue — best-effort, outside the main transaction (a
    // network round trip to Inngest should never hold a DB transaction
    // open, and a failure here must not undo the ack/assignment work above).
    try {
      await inngest.send({ name: DOMAIN_EVENTS.property.geocodeRequested, data: { companyId: data.companyId, propertyId: outcome.propertyId } });
    } catch (error) {
      captureError(error, { stage: "lead-created-geocode-enqueue", leadId: data.leadId });
    }
  }

  return outcome.status === "ok" ? { status: "ok", ackBranch: outcome.ackBranch } : outcome;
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
