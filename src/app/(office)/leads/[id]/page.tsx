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

const FIELD_CLASS =
  "rounded-default border border-muted bg-background px-2 py-1.5 text-sm focus-visible:outline focus-visible:outline-2 focus-visible:outline-accent";

/**
 * Lead detail page (T062 binding decision 6): summary, stage control,
 * linked property/estimates/proposals, the compact last-3 ActivityFeed
 * variant on a linked proposal (CARRIED T053 — the component itself
 * shipped in Group L variant-ready), the messages thread (T063), and the
 * dedupe merge panel (T064) when a duplicate is suspected.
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

  return (
    <div className="flex flex-col gap-8">
      <header className="flex flex-col gap-1">
        <Link href="/leads" className="text-sm text-accent underline underline-offset-2 hover:no-underline">
          &larr; Leads
        </Link>
        <div className="flex flex-wrap items-center gap-2">
          <h1 className="text-2xl font-semibold">{lead.customerName}</h1>
          <span className="rounded-default bg-muted px-2 py-0.5 text-xs font-medium">{STAGE_LABELS[lead.stage]}</span>
          {lead.dedupeSuspected && (
            <span className="rounded-default bg-red-100 px-2 py-0.5 text-xs font-medium text-red-800">Possible duplicate</span>
          )}
        </div>
        <p className="text-sm text-foreground/70">
          {lead.propertyAddressLine1}
          {lead.propertyAddressLine2 ? `, ${lead.propertyAddressLine2}` : ""}, {lead.propertyCity}, {lead.propertyState} {lead.propertyZip}
        </p>
      </header>

      {error && (
        <p role="alert" className="rounded-default border border-red-300 bg-red-50 p-3 text-sm text-red-800">
          {error}
        </p>
      )}

      <section className="grid gap-4 rounded-default border border-muted p-4 sm:grid-cols-2">
        <div className="flex flex-col gap-1 text-sm">
          <span className="text-foreground/60">Source</span>
          <span className="capitalize">{lead.source.replace("_", " ")}</span>
        </div>
        <div className="flex flex-col gap-1 text-sm">
          <span className="text-foreground/60">Assigned to</span>
          <span>{lead.assignedUserName ?? "Unassigned"}</span>
        </div>
        <div className="flex flex-col gap-1 text-sm">
          <span className="text-foreground/60">Phone / Email</span>
          <span>
            {lead.customerPhone ?? "—"} &middot; {lead.customerEmail ?? "—"}
          </span>
        </div>
        <div className="flex flex-col gap-1 text-sm">
          <span className="text-foreground/60">SMS consent</span>
          <span>
            {lead.customerSmsConsentBasis && lead.customerSmsConsentBasis !== "none" ? lead.customerSmsConsentBasis : "none"}
            {lead.customerSmsOptOut ? " (opted out)" : ""}
          </span>
        </div>
        <div className="flex flex-col gap-1 text-sm">
          <span className="text-foreground/60">Acknowledgment</span>
          <span>
            {lead.ackSentAt ? `SMS sent ${new Date(lead.ackSentAt).toLocaleString()}` : lead.needsFirstTouchAt ? "Flagged for manual follow-up" : "Pending"}
          </span>
        </div>
        <div className="flex flex-col gap-1 text-sm">
          <span className="text-foreground/60">Property / estimates</span>
          <Link href={`/properties/${lead.propertyId}`} className="text-accent underline underline-offset-2 hover:no-underline">
            View property, measurements &amp; estimates
          </Link>
        </div>
      </section>

      <section className="flex flex-col gap-2">
        <h2 className="text-sm font-medium">Move stage</h2>
        <form action={moveLeadStageAction} className="flex flex-wrap items-end gap-3">
          <input type="hidden" name="leadId" value={lead.id} />
          <select name="stage" defaultValue={lead.stage} className={FIELD_CLASS}>
            {LEAD_STAGES.map((s) => (
              <option key={s} value={s}>
                {STAGE_LABELS[s]}
              </option>
            ))}
          </select>
          <input type="text" name="lostReason" placeholder="Lost reason (if moving to Lost)" className={`${FIELD_CLASS} w-64`} />
          <button
            type="submit"
            className="rounded-default border border-muted px-3 py-1.5 text-sm font-medium hover:bg-muted focus-visible:outline focus-visible:outline-2 focus-visible:outline-accent"
          >
            Update
          </button>
        </form>
      </section>

      {proposalRow && (
        <section className="flex flex-col gap-2 rounded-default border border-muted p-4">
          <div className="flex items-center justify-between">
            <h2 className="text-sm font-medium">Recent activity</h2>
            <Link href={`/proposals/${proposalRow.id}`} className="text-xs text-accent underline underline-offset-2 hover:no-underline">
              View proposal
            </Link>
          </div>
          <ActivityFeed status={proposalRow.status} events={proposalEvents} variant="compact" />
        </section>
      )}

      <LeadMergePanel leadId={lead.id} primaryCustomerId={lead.customerId} primaryCustomerName={lead.customerName} candidates={duplicates} />

      <section className="flex flex-col gap-2">
        <h2 className="text-lg font-medium">Messages</h2>
        <LeadMessages leadId={lead.id} messages={messages} sendDisabledReason={sendDisabledReason} canRecordConsent={canRecordConsent} />
      </section>
    </div>
  );
}
