import Link from "next/link";
import { LEAD_STAGES, type LeadStage } from "@/db/schema/lead";
import { AuthError, requireSession } from "@/lib/auth";
import { hasIntegration } from "@/lib/env";
import { LEADS_BOARD_DEFAULT_PER_STAGE, listLeadsBoard, type LeadListItem } from "@/modules/crm/leads";
import { relativeTime } from "@/app/_ui/format";
import { ErrorNotice } from "@/app/_ui/error-notice";
import { Blanks, Chip, Masthead } from "@/app/_ui/ticket";
import { StageMoveControl, type StageOption } from "./stage-control";

interface LeadsPageProps {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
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

const STAGE_OPTIONS: StageOption[] = LEAD_STAGES.map((s) => ({ value: s, label: STAGE_LABELS[s] }));

/** Per-stage "show N" limits from the query string (`?show_new=100`) — the "load more" affordance's state, capped in the domain layer either way. */
function stageLimitsFromSearchParams(params: Record<string, string | string[] | undefined>): Partial<Record<LeadStage, number>> {
  const limits: Partial<Record<LeadStage, number>> = {};
  for (const stage of LEAD_STAGES) {
    const raw = params[`show_${stage}`];
    const value = typeof raw === "string" ? Number.parseInt(raw, 10) : NaN;
    if (Number.isFinite(value) && value > 0) {
      limits[stage] = value;
    }
  }
  return limits;
}

function showMoreHref(params: Record<string, string | string[] | undefined>, stage: LeadStage, nextLimit: number): string {
  const query = new URLSearchParams();
  for (const s of LEAD_STAGES) {
    const raw = params[`show_${s}`];
    if (typeof raw === "string") query.set(`show_${s}`, raw);
  }
  query.set(`show_${stage}`, String(nextLimit));
  return `/leads?${query.toString()}`;
}

/**
 * Pipeline board (T062; reshaped by polish audit C7): kanban-ish columns
 * over the fixed stage machine, no drag dependency. The stage filter and a
 * per-column LIMIT now live in the QUERY (`listLeadsBoard`) instead of
 * fetching every lead and bucketing in JS, and the per-card stage-move
 * control is ONE shared client component (`StageMoveControl`) so the RSC
 * payload carries a single action reference rather than ~2000 forms.
 * Column lists are capped (default 50, "show more" per column), which is
 * what keeps the DOM small enough that virtualization is unnecessary at
 * this payload size. FR-021: `listLeadsBoard` applies `scopedToAssignments`
 * (sales sees only assigned leads; owner sees all).
 *
 * Polish audit I15: each column is a `<section>` named by its own heading, and
 * the cards are a real `<ul>`/`<li>` list rather than a div inside a div — so
 * a screen reader user gets "New, list, 12 items" instead of an undifferentiated
 * run of unnamed controls.
 *
 * VISUALLY each stage is a spike of counter tickets: a stamped head, then one
 * ruled line per lead with the move control at the foot of each.
 */
export default async function LeadsPage({ searchParams }: LeadsPageProps) {
  let session;
  try {
    session = await requireSession();
  } catch (error) {
    if (error instanceof AuthError) {
      return null;
    }
    throw error;
  }
  const params = await searchParams;
  const error = typeof params.error === "string" ? params.error : undefined;

  if (!hasIntegration("database")) {
    return (
      <div className="flex flex-col gap-6">
        <Masthead title="Leads" />
        <Blanks lines={3}>Database is not configured.</Blanks>
      </div>
    );
  }

  const columns = await listLeadsBoard(session, stageLimitsFromSearchParams(params));
  const totalLeads = columns.reduce((sum, c) => sum + c.totalCount, 0);

  return (
    <div className="flex flex-col gap-6">
      <Masthead
        title="Leads"
        meta={`${totalLeads} on the pad`}
        actions={
          <Link href="/leads/new" className="t-btn-stamp">
            New lead
          </Link>
        }
      />

      {error && <ErrorNotice heading="Not moved">{error}</ErrorNotice>}

      {totalLeads === 0 ? (
        <Blanks lines={4}>
          No leads yet — they&apos;ll appear here from the hosted form, inbound texts, or manual entry.
        </Blanks>
      ) : (
        <div className="flex gap-3 overflow-x-auto pb-3">
          {columns.map((column) => (
            <section
              key={column.stage}
              aria-labelledby={`stage-${column.stage}`}
              className="flex w-64 shrink-0 flex-col border border-edge bg-ground-raised"
            >
              <h2
                id={`stage-${column.stage}`}
                className="t-label flex items-center justify-between gap-2 border-b border-ink bg-ground-sunk px-3 py-2"
              >
                {STAGE_LABELS[column.stage]}
                <span className="t-data text-xs font-normal text-ink-soft">{column.totalCount}</span>
              </h2>
              <ul className="ruled" data-density="ledger">
                {column.leads.map((l) => (
                  <li key={l.id} className="p-3">
                    <LeadCard lead={l} />
                  </li>
                ))}
              </ul>
              {column.hasMore && (
                <Link
                  href={showMoreHref(params, column.stage, column.leads.length + LEADS_BOARD_DEFAULT_PER_STAGE)}
                  className="t-link border-t border-rule px-3 py-2 text-xs"
                >
                  Show more ({column.totalCount - column.leads.length} hidden)
                </Link>
              )}
            </section>
          ))}
        </div>
      )}
    </div>
  );
}

function LeadCard({ lead }: { lead: LeadListItem }) {
  return (
    <div className="flex flex-col gap-2">
      <Link href={`/leads/${lead.id}`} className="t-link text-sm font-medium">
        {lead.customerName}
      </Link>
      <span className="t-data text-xs text-ink-soft">
        {lead.propertyAddressLine1}, {lead.propertyCity} {lead.propertyState}
      </span>
      <div className="flex flex-wrap items-center gap-1.5">
        <Chip tone="ink" className="capitalize">
          {lead.source.replace("_", " ")}
        </Chip>
        <span className="t-data text-xs text-ink-soft">{relativeTime(lead.createdAt)}</span>
      </div>
      {(lead.ackSentAt || lead.needsFirstTouchAt || lead.dedupeSuspected) && (
        <div className="flex flex-wrap items-center gap-1.5">
          {lead.ackSentAt && <Chip tone="canary">Ack sent</Chip>}
          {lead.needsFirstTouchAt && <Chip tone="red">Needs first touch</Chip>}
          {lead.dedupeSuspected && <Chip tone="pencil">Possible duplicate</Chip>}
        </div>
      )}
      <span className="text-xs text-ink-soft">
        {lead.assignedUserName ? `Assigned: ${lead.assignedUserName}` : "Unassigned"}
      </span>
      <StageMoveControl leadId={lead.id} customerName={lead.customerName} currentStage={lead.stage} stages={STAGE_OPTIONS} />
    </div>
  );
}
