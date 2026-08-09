import Link from "next/link";
import { LEAD_STAGES, type LeadStage } from "@/db/schema/lead";
import { AuthError, requireSession } from "@/lib/auth";
import { hasIntegration } from "@/lib/env";
import { listLeads, type LeadListItem } from "@/modules/crm/leads";
import { moveLeadStageAction } from "./actions";

interface LeadsPageProps {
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

const SELECT_CLASS =
  "w-full rounded-default border border-muted bg-background px-1.5 py-1 text-xs focus-visible:outline focus-visible:outline-2 focus-visible:outline-accent";

function formatAge(date: Date): string {
  const diffMs = Date.now() - new Date(date).getTime();
  const minutes = Math.round(diffMs / 60_000);
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.round(minutes / 60);
  if (hours < 24) return `${hours}h`;
  const days = Math.round(hours / 24);
  return `${days}d`;
}

/**
 * Pipeline board (T062): kanban-ish columns over the fixed stage machine
 * (data-model.md), no drag dependency — each card has a select/submit
 * stage-move form instead. FR-021: `listLeads` already applies
 * `scopedToAssignments` (sales sees only assigned leads; owner sees all).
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
  const { error } = await searchParams;

  if (!hasIntegration("database")) {
    return (
      <div className="flex flex-col gap-6">
        <h1 className="text-2xl font-semibold">Leads</h1>
        <p className="text-sm text-foreground/70">Database is not configured.</p>
      </div>
    );
  }

  const leads = await listLeads(session);
  const byStage = new Map<LeadStage, LeadListItem[]>(LEAD_STAGES.map((s) => [s, []]));
  for (const l of leads) {
    byStage.get(l.stage)?.push(l);
  }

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

      {leads.length === 0 ? (
        <p className="rounded-default border border-muted p-6 text-sm text-foreground/70">
          No leads yet — they&apos;ll appear here from the hosted form, inbound texts, or manual entry.
        </p>
      ) : (
        <div className="flex gap-4 overflow-x-auto pb-2">
          {LEAD_STAGES.map((stage) => {
            const stageLeads = byStage.get(stage) ?? [];
            return (
              <section key={stage} className="flex w-64 shrink-0 flex-col gap-2 rounded-default border border-muted bg-muted/40 p-2">
                <h2 className="flex items-center justify-between px-1 text-xs font-semibold uppercase text-foreground/60">
                  {STAGE_LABELS[stage]}
                  <span className="rounded-default bg-muted px-1.5 py-0.5 text-[10px] font-medium text-foreground/60">{stageLeads.length}</span>
                </h2>
                <div className="flex flex-col gap-2">
                  {stageLeads.map((l) => (
                    <LeadCard key={l.id} lead={l} />
                  ))}
                </div>
              </section>
            );
          })}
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
      <form action={moveLeadStageAction} className="flex items-center gap-1">
        <input type="hidden" name="leadId" value={lead.id} />
        <select name="stage" defaultValue={lead.stage} className={SELECT_CLASS}>
          {LEAD_STAGES.map((s) => (
            <option key={s} value={s}>
              {STAGE_LABELS[s]}
            </option>
          ))}
        </select>
        <button
          type="submit"
          className="shrink-0 rounded-default border border-muted px-1.5 py-1 text-[10px] font-medium hover:bg-muted focus-visible:outline focus-visible:outline-2 focus-visible:outline-accent"
        >
          Move
        </button>
      </form>
    </div>
  );
}
