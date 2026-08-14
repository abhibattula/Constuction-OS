import Link from "next/link";
import { and, desc, eq, ne } from "drizzle-orm";
import { notFound } from "next/navigation";
import { withCompany } from "@/db";
import { company } from "@/db/schema/company";
import { LEAD_STAGES, type LeadStage } from "@/db/schema/lead";
import { proposal } from "@/db/schema/proposal";
import { AuthError, requireSession } from "@/lib/auth";
import { hasIntegration } from "@/lib/env";
import { listProposalEvents } from "@/modules/proposal";
import { suggestDuplicatesForCustomer } from "@/modules/crm/dedupe";
import { getLeadDetail, listConversationMessages } from "@/modules/crm/leads";
import { ActivityFeed } from "@/app/(office)/proposals/[id]/activity";
import { dateTimeFormatter, ticketNo } from "@/app/_ui/format";
import { ErrorNotice } from "@/app/_ui/error-notice";
import { Chip, Entry, Field, Masthead, Stamp, TicketBlock } from "@/app/_ui/ticket";
import { moveLeadStageAction } from "../actions";
import { LeadMergePanel } from "./merge";
import { LeadMessages } from "./messages";

interface LeadDetailPageProps {
  params: Promise<{ id: string }>;
  searchParams: Promise<{ error?: string }>;
}

const STAGE_LABELS: Record<LeadStage, string> = {
  new: "New",
  contacted: "Contacted",
  inspection: "Inspection",
  estimating: "Estimating",
  proposal_sent: "Proposal sent",
  negotiation: "Negotiation",
  won: "Won",
  lost: "Lost",
};

/**
 * Lead detail page (T062 binding decision 6): summary, stage control,
 * linked property/estimates/proposals, the compact last-3 ActivityFeed
 * variant on a linked proposal (CARRIED T053 — the component itself
 * shipped in Group L variant-ready), the messages thread (T063), and the
 * dedupe merge panel (T064) when a duplicate is suspected.
 *
 * Polish audit I15: the stage `<select>` and the lost-reason input relied on
 * a placeholder for their entire meaning. A placeholder is not an accessible
 * name in several AT/browser combinations and it vanishes the moment you type
 * — on the only field that captures why a deal died. Both now carry real
 * labels, and the lost-reason field's conditional purpose lives in a hint that
 * is programmatically attached rather than in disappearing grey text.
 */
export default async function LeadDetailPage({ params, searchParams }: LeadDetailPageProps) {
  let session;
  try {
    session = await requireSession();
  } catch (error) {
    if (error instanceof AuthError) {
      return null;
    }
    throw error;
  }

  const { id } = await params;
  const { error } = await searchParams;

  if (!hasIntegration("database")) {
    notFound();
  }

  const lead = await getLeadDetail(session, id);
  if (!lead) {
    notFound();
  }

  const [messages, duplicates, companyRow, liveProposal] = await Promise.all([
    listConversationMessages(session, id),
    suggestDuplicatesForCustomer(session, lead.customerId),
    withCompany(session.companyId, (tx) => tx.select({ twilioNumber: company.twilioNumber }).from(company).where(eq(company.id, session.companyId)).limit(1)),
    withCompany(session.companyId, (tx) =>
      tx
        .select({ id: proposal.id, status: proposal.status })
        .from(proposal)
        .where(and(eq(proposal.leadId, id), ne(proposal.status, "superseded")))
        .orderBy(desc(proposal.version))
        .limit(1),
    ),
  ]);

  const proposalRow = liveProposal[0] ?? null;
  const proposalEvents = proposalRow ? await listProposalEvents(session, proposalRow.id) : [];

  let sendDisabledReason: string | null = null;
  let canRecordConsent = false;
  if (!hasIntegration("twilio")) {
    sendDisabledReason = "SMS is not configured for this environment.";
  } else if (!companyRow[0]?.twilioNumber) {
    sendDisabledReason = "No sender number is configured — set one in Settings > Messaging.";
  } else if (!lead.customerPhone) {
    sendDisabledReason = "This contact has no phone number on file.";
  } else if (lead.customerSmsOptOut) {
    sendDisabledReason = "This contact has opted out of SMS.";
  } else if (!lead.customerSmsConsentBasis || lead.customerSmsConsentBasis === "none") {
    sendDisabledReason = "No recorded SMS consent for this contact.";
    // IMPORTANT 8: recoverable ONLY here (not opted out, phone + sender
    // present) — staff can attest a real consent basis obtained some other
    // way (see LeadMessages' attestation form).
    canRecordConsent = true;
  }

  const consentBasis =
    lead.customerSmsConsentBasis && lead.customerSmsConsentBasis !== "none" ? lead.customerSmsConsentBasis : null;

  return (
    <div className="flex flex-col gap-6">
      <Masthead
        backHref="/leads"
        backLabel="Leads"
        title={lead.customerName}
        meta={ticketNo(lead.id)}
        chips={
          <>
            <Stamp tone={lead.stage === "lost" ? "red" : lead.stage === "won" ? "ink" : "pencil"}>
              {STAGE_LABELS[lead.stage]}
            </Stamp>
            {lead.dedupeSuspected && <Chip tone="pencil">Possible duplicate</Chip>}
          </>
        }
        lede={`${lead.propertyAddressLine1}${lead.propertyAddressLine2 ? `, ${lead.propertyAddressLine2}` : ""}, ${lead.propertyCity}, ${lead.propertyState} ${lead.propertyZip}`}
      />

      {error && <ErrorNotice heading="Not saved">{error}</ErrorNotice>}

      <div className="grid gap-6 lg:grid-cols-2 lg:items-start">
        <TicketBlock title="On the ticket">
          <dl className="ruled">
            <Entry term="Source">
              <span className="capitalize">{lead.source.replace("_", " ")}</span>
            </Entry>
            <Entry term="Assigned to">{lead.assignedUserName ?? "Unassigned"}</Entry>
            <Entry term="Phone">{lead.customerPhone ?? "—"}</Entry>
            <Entry term="Email">{lead.customerEmail ?? "—"}</Entry>
            <Entry term="SMS consent">
              {consentBasis ? (
                consentBasis
              ) : (
                <span className="unfilled">not recorded</span>
              )}
              {lead.customerSmsOptOut ? " (opted out)" : ""}
            </Entry>
            <Entry term="Acknowledgment">
              {lead.ackSentAt
                ? `SMS sent ${dateTimeFormatter.format(new Date(lead.ackSentAt))}`
                : lead.needsFirstTouchAt
                  ? "Flagged for manual follow-up"
                  : "Pending"}
            </Entry>
          </dl>
          <p className="mt-3 text-sm">
            <Link href={`/properties/${lead.propertyId}`} className="t-link">
              View property, measurements &amp; estimates
            </Link>
          </p>
        </TicketBlock>

        <TicketBlock title="Move stage">
          <form action={moveLeadStageAction} className="flex flex-col gap-4">
            <input type="hidden" name="leadId" value={lead.id} />
            <div className="flex flex-wrap items-end gap-3">
              <Field label="Stage" className="w-48">
                <select name="stage" defaultValue={lead.stage} className="t-field">
                  {LEAD_STAGES.map((s) => (
                    <option key={s} value={s}>
                      {STAGE_LABELS[s]}
                    </option>
                  ))}
                </select>
              </Field>
              <Field
                label="Lost reason"
                className="min-w-[16rem] flex-1"
                hintId="lost-reason-hint"
                hint="Only used when the stage is moving to Lost. It is the one place the reason a deal died is recorded."
              >
                <input
                  type="text"
                  name="lostReason"
                  aria-describedby="lost-reason-hint"
                  placeholder="e.g. went with another contractor"
                  className="t-field"
                />
              </Field>
              <button type="submit" className="t-btn">
                Update
              </button>
            </div>
          </form>
        </TicketBlock>
      </div>

      {proposalRow && (
        <section className="border border-edge bg-pink-wash">
          <div className="flex flex-wrap items-center justify-between gap-3 border-b border-edge bg-pink px-4 py-2 text-band-ink">
            <h2 className="t-label">Recent activity</h2>
            <Link href={`/proposals/${proposalRow.id}`} className="t-link t-link-band text-sm">
              View proposal
            </Link>
          </div>
          <div className="px-4 py-3">
            <ActivityFeed status={proposalRow.status} events={proposalEvents} variant="compact" />
          </div>
        </section>
      )}

      <LeadMergePanel leadId={lead.id} primaryCustomerId={lead.customerId} primaryCustomerName={lead.customerName} candidates={duplicates} />

      <section aria-labelledby="lead-messages" className="border border-edge bg-ground-raised">
        <h2 id="lead-messages" className="t-label border-b border-rule bg-ground-sunk px-4 py-2">
          Messages
        </h2>
        <div className="px-4 py-3">
          <LeadMessages leadId={lead.id} messages={messages} sendDisabledReason={sendDisabledReason} canRecordConsent={canRecordConsent} />
        </div>
      </section>
    </div>
  );
}
