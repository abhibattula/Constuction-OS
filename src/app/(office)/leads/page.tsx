import Link from "next/link";
import { LEAD_STAGES, type LeadStage } from "@/db/schema/lead";
import { AuthError, requireSession } from "@/lib/auth";
import { hasIntegration } from "@/lib/env";
import { LEADS_BOARD_DEFAULT_PER_STAGE, listLeadsBoard, type LeadListItem } from "@/modules/crm/leads";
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

function formatAge(date: Date): string {
  const diffMs = Date.now() - new Date(date).getTime();
  const minutes = Math.round(diffMs / 60_000);
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.round(minutes / 60);
  if (hours < 24) return `${hours}h`;
  const days = Math.round(hours / 24);
  return `${days}d`;
}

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
        <h1 className="text-2xl font-semibold">Leads</h1>
        <p className="text-sm text-foreground/70">Database is not configured.</p>
      </div>
    );
  }

  const columns = await listLeadsBoard(session, stageLimitsFromSearchParams(params));
  const totalLeads = columns.reduce((sum, c) => sum + c.totalCount, 0);

  return (
    <div className="flex flex-col gap-6">
      <header className="flex items-center justify-between gap-3">
        <h1 className="text-2xl font-semibold">Leads</h1>
        <Link
          href="/leads/new"
          className="rounded-default bg-accent px-3 py-1.5 text-sm font-medium text-white hover:opacity-90 focus-visible:outline focus-visible:outline-2 focus-visible:outline-accent focus-visible:outline-offset-2"
        >
          New lead
        </Link>
      </header>

      {error && (
        <p role="alert" className="rounded-default border border-red-300 bg-red-50 p-3 text-sm text-red-800">
          {error}
        </p>
      )}

      {totalLeads === 0 ? (
        <p className="rounded-default border border-muted p-6 text-sm text-foreground/70">
          No leads yet — they&apos;ll appear here from the hosted form, inbound texts, or manual entry.
        </p>
      ) : (
        <div className="flex gap-4 overflow-x-auto pb-2">
          {columns.map((column) => (
            <section key={column.stage} className="flex w-64 shrink-0 flex-col gap-2 rounded-default border border-muted bg-muted/40 p-2">
              <h2 className="flex items-center justify-between px-1 text-xs font-semibold uppercase text-foreground/60">
                {STAGE_LABELS[column.stage]}
                <span className="rounded-default bg-muted px-1.5 py-0.5 text-[10px] font-medium text-foreground/60">{column.totalCount}</span>
              </h2>
              <div className="flex flex-col gap-2">
                {column.leads.map((l) => (
                  <LeadCard key={l.id} lead={l} />
                ))}
              </div>
              {column.hasMore && (
                <Link
                  href={showMoreHref(params, column.stage, column.leads.length + LEADS_BOARD_DEFAULT_PER_STAGE)}
                  className="px-1 py-0.5 text-xs text-accent underline underline-offset-2 hover:no-underline"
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
    <div className="flex flex-col gap-1.5 rounded-default border border-muted bg-background p-2.5 text-xs shadow-sm">
      <Link href={`/leads/${lead.id}`} className="font-medium text-foreground hover:underline">
        {lead.customerName}
      </Link>
      <span className="text-foreground/60">
        {lead.propertyAddressLine1}, {lead.propertyCity} {lead.propertyState}
      </span>
      <div className="flex flex-wrap items-center gap-1">
        <span className="rounded-default bg-muted px-1.5 py-0.5 text-[10px] capitalize text-foreground/70">{lead.source.replace("_", " ")}</span>
        <span className="text-[10px] text-foreground/50">{formatAge(lead.createdAt)} ago</span>
      </div>
      <div className="flex flex-wrap items-center gap-1">
        {lead.ackSentAt && (
          <span className="rounded-default bg-emerald-100 px-1.5 py-0.5 text-[10px] font-medium text-emerald-800" title="Acknowledgment text sent">
            Ack sent
          </span>
        )}
        {lead.needsFirstTouchAt && (
          <span className="rounded-default bg-amber-100 px-1.5 py-0.5 text-[10px] font-medium text-amber-900" title="Needs immediate manual follow-up">
            Needs first touch
          </span>
        )}
        {lead.dedupeSuspected && (
          <span className="rounded-default bg-red-100 px-1.5 py-0.5 text-[10px] font-medium text-red-800" title="Possible duplicate customer">
            Possible duplicate
          </span>
        )}
      </div>
      <span className="text-foreground/50">{lead.assignedUserName ? `Assigned: ${lead.assignedUserName}` : "Unassigned"}</span>
      <StageMoveControl leadId={lead.id} customerName={lead.customerName} currentStage={lead.stage} stages={STAGE_OPTIONS} />
    </div>
  );
}
