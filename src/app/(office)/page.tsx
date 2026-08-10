import type { CSSProperties } from "react";
import Link from "next/link";
import { eq } from "drizzle-orm";
import { withCompany } from "@/db";
import { company } from "@/db/schema/company";
import { AuthError, requireSession, type Session } from "@/lib/auth";
import { hasIntegration } from "@/lib/env";
import { listLeadsBoard } from "@/modules/crm/leads";
import { listEstimates } from "@/modules/estimate";
import { listProposals } from "@/modules/proposal";
import { Blanks, Chip, Masthead, Stamp, Tape, TicketFrame } from "@/app/_ui/ticket";
import { dateFormatter, relativeTime } from "@/app/_ui/format";

/** The day's own counter-ticket number: the date it covers, in ticket grammar. */
function briefingTicketNo(day: Date): string {
  return `NO. ${day.getFullYear()}-${String(day.getMonth() + 1).padStart(2, "0")}${String(day.getDate()).padStart(2, "0")}`;
}

/**
 * The briefing (PRODUCT.md: "home = the answer, not a menu").
 *
 * WHAT NEEDS ATTENTION is a numbered, ruled ticket list: one line per thing
 * that is actually stopping money, the state stamped in the margin, and its
 * action at the right margin where a counter ticket puts the amount. The rail
 * beside it is the counter tape — the pipeline counts running down a narrow
 * column and totting up visibly. There are no KPI tiles; the ruled line is the
 * unit of this whole product.
 *
 * Every row is derived in this component from the SAME company-scoped,
 * FR-021-scoped read functions the list pages already use — `listLeadsBoard`,
 * `listEstimates`, `listProposals`. No new domain query, no new action, no
 * invented figure: a sales user's briefing shows only what their scope shows.
 *
 * `requireSession()` here is redundant with the (office) layout's own guard,
 * but keeps this page self-contained and independently correct — EXCEPT the
 * layout and page are separate Server Components that Next can render/prerender
 * independently, so an unauthenticated throw here must not propagate uncaught:
 * it must not race ahead of the layout's own `redirect("/sign-in")` and fail
 * the build (seen during `next build`'s static generation with zero env vars).
 * The layout is the actual auth boundary; this catch just makes the page a
 * no-op (`null`) when there's no session, trusting the layout to redirect.
 */
export default async function DashboardPage() {
  let session;
  try {
    session = await requireSession();
  } catch (error) {
    if (error instanceof AuthError) {
      return null;
    }
    throw error;
  }

  if (!hasIntegration("database")) {
    return (
      <div className="flex flex-col gap-6">
        <Masthead title="Today" meta={dateFormatter.format(new Date())} />
        <Blanks lines={3}>Database is not configured, so there is nothing on the ticket yet.</Blanks>
      </div>
    );
  }

  const today = new Date();
  const [companyName, briefing] = await Promise.all([
    withCompany(session.companyId, async (tx) => {
      const [row] = await tx
        .select({ name: company.name })
        .from(company)
        .where(eq(company.id, session.companyId))
        .limit(1);
      return row?.name ?? null;
    }),
    buildBriefing(session),
  ]);

  return (
    <div className="flex flex-col gap-6">
      <Masthead
        title={companyName ?? "Construction OS"}
        meta={
          <span className="flex flex-wrap items-center gap-x-3">
            {/* The day's own counter-ticket number. Derived from the date it
                covers, so a contractor and their office can say the same thing
                out loud, and it invents nothing. */}
            <span>{briefingTicketNo(today)}</span>
            <span aria-hidden="true">·</span>
            <span>{dateFormatter.format(today)}</span>
            <span aria-hidden="true">·</span>
            <span>
              {briefing.items.length} open item{briefing.items.length === 1 ? "" : "s"}
            </span>
          </span>
        }
      />

      <div className="grid gap-6 lg:grid-cols-[minmax(0,1fr)_16rem] lg:items-stretch">
        <TicketFrame
          title="What needs attention"
          note={`${briefing.items.length} line${briefing.items.length === 1 ? "" : "s"}`}
          // The ruled blanks run to the foot of the SHEET, not to a fixed card height:
          // viewport-relative, less the masthead and the page padding above it.
          className="flex min-h-[24rem] flex-col lg:min-h-[calc(100vh-13rem)]"
        >
          {briefing.items.length === 0 ? (
            <div className="p-4">
              <Blanks lines={3}>
                Nothing is waiting on you. New leads land on the top line the moment they come in.
              </Blanks>
            </div>
          ) : (
            <ol className="ruled">
              {briefing.items.map((item, index) => (
                <li
                  key={item.key}
                  className="ruled-row feeds-in flex flex-wrap items-center gap-x-4 gap-y-2 px-4 py-2.5"
                  style={{ "--feed-index": index } as CSSProperties}
                >
                  <span className="t-data w-6 shrink-0 text-sm text-pencil" aria-hidden="true">
                    {String(index + 1).padStart(2, "0")}
                  </span>
                  <span className="flex min-w-0 flex-1 flex-col">
                    <span className="text-sm font-medium text-ink">{item.headline}</span>
                    <span className="t-data text-xs text-ink-soft">{item.detail}</span>
                  </span>
                  {item.settled ? <Stamp tone={item.tone === "red" ? "red" : "ink"}>{item.state}</Stamp> : <Chip tone={item.tone}>{item.state}</Chip>}
                  <Link href={item.href} className="t-btn t-tap ml-auto">
                    {item.action}
                  </Link>
                </li>
              ))}
            </ol>
          )}
          {/* The rest of the sheet: ruled lines with nothing on them yet. A
              counter ticket does not stop where the last entry stops, and the
              blanks are the affordance — they say more lands here. */}
          {briefing.items.length > 0 && (
            <div aria-hidden="true" className="ruled-blank min-h-[8rem] flex-1 border-t border-rule" />
          )}
        </TicketFrame>

        <Tape
          title="Counter tape"
          rows={briefing.tape}
          total={{ label: "Live", value: String(briefing.liveTotal) }}
        />
      </div>
    </div>
  );
}

interface AttentionItem {
  key: string;
  /** What a contractor would say out loud, in trade language. */
  headline: string;
  /** The typed reference line under it — address, age, revision. */
  detail: string;
  state: string;
  tone: "ink" | "red" | "pencil" | "canary" | "pink";
  /** A state a human or a settled system fact has committed gets STAMPED; anything still in flight stays a written chip. */
  settled: boolean;
  action: string;
  href: string;
}

/** How many lines the ticket prints before it points at the full list. */
const MAX_ATTENTION_LINES = 12;

/**
 * The briefing, composed from existing scoped reads. Ordering is by how close
 * the item is to money that is already committed: a signed contract with no
 * deposit outranks a lead nobody has called yet, which outranks an estimate
 * still waiting for approval.
 */
async function buildBriefing(session: Session) {
  const [columns, proposals, estimates] = await Promise.all([
    listLeadsBoard(session, { new: 10, contacted: 10, inspection: 5, estimating: 5, proposal_sent: 5, negotiation: 5, won: 1, lost: 1 }),
    listProposals(session),
    listEstimates(session),
  ]);

  const countByStage = new Map(columns.map((c) => [c.stage, c.totalCount]));
  const leads = columns.flatMap((c) => c.leads);

  const items: AttentionItem[] = [];

  for (const proposal of proposals) {
    const where = `${proposal.propertyAddressLine1}, ${proposal.propertyCity} ${proposal.propertyState}`;
    if (proposal.status === "signed") {
      items.push({
        key: `deposit-${proposal.id}`,
        headline: "Collect the deposit",
        detail: `${where} · signed, v${proposal.version}`,
        state: "Signed",
        tone: "ink",
        settled: true,
        action: "Open proposal",
        href: `/proposals/${proposal.id}`,
      });
    }
  }

  for (const lead of leads) {
    if (!lead.needsFirstTouchAt) continue;
    items.push({
      key: `touch-${lead.id}`,
      headline: `Call ${lead.customerName}`,
      detail: `${lead.propertyAddressLine1}, ${lead.propertyCity} ${lead.propertyState} · in ${relativeTime(lead.createdAt)}`,
      state: "No text sent",
      tone: "red",
      settled: false,
      action: "Open lead",
      href: `/leads/${lead.id}`,
    });
  }

  for (const proposal of proposals) {
    const where = `${proposal.propertyAddressLine1}, ${proposal.propertyCity} ${proposal.propertyState}`;
    if (proposal.status === "declined" || proposal.status === "expired") {
      items.push({
        key: `${proposal.status}-${proposal.id}`,
        headline: proposal.status === "declined" ? "Proposal declined" : "Share link expired",
        detail: `${where} · v${proposal.version}`,
        state: proposal.status === "declined" ? "Declined" : "Expired",
        tone: "red",
        settled: true,
        action: "Open proposal",
        href: `/proposals/${proposal.id}`,
      });
    } else if (proposal.status === "draft") {
      items.push({
        key: `send-${proposal.id}`,
        headline: "Send the proposal",
        detail: `${where} · draft, v${proposal.version}`,
        state: "Not sent",
        tone: "pencil",
        settled: false,
        action: "Open proposal",
        href: `/proposals/${proposal.id}`,
      });
    }
  }

  for (const estimate of estimates) {
    if (estimate.status !== "review") continue;
    items.push({
      key: `approve-${estimate.id}`,
      headline: "Approve the estimate",
      detail: `${estimate.propertyAddressLine1}, ${estimate.propertyCity} ${estimate.propertyState} · rev ${estimate.revision}`,
      state: "In review",
      tone: "pencil",
      settled: false,
      action: "Open estimate",
      href: `/estimates/${estimate.id}`,
    });
  }

  for (const lead of leads) {
    if (!lead.dedupeSuspected) continue;
    items.push({
      key: `dupe-${lead.id}`,
      headline: `Check a possible duplicate: ${lead.customerName}`,
      detail: `${lead.propertyAddressLine1}, ${lead.propertyCity} ${lead.propertyState}`,
      state: "Duplicate?",
      tone: "pencil",
      settled: false,
      action: "Open lead",
      href: `/leads/${lead.id}`,
    });
  }

  const liveProposals = proposals.filter(
    (p) => p.status === "sent" || p.status === "viewed" || p.status === "option_selected",
  ).length;
  const openLeads =
    (countByStage.get("new") ?? 0) +
    (countByStage.get("contacted") ?? 0) +
    (countByStage.get("inspection") ?? 0) +
    (countByStage.get("estimating") ?? 0) +
    (countByStage.get("negotiation") ?? 0);

  return {
    items: items.slice(0, MAX_ATTENTION_LINES),
    liveTotal: openLeads + liveProposals,
    tape: [
      { label: "New leads", value: String(countByStage.get("new") ?? 0) },
      { label: "Working", value: String(openLeads - (countByStage.get("new") ?? 0)) },
      { label: "Out for signature", value: String(liveProposals) },
      { label: "Won", value: String(countByStage.get("won") ?? 0), muted: true },
      { label: "Lost", value: String(countByStage.get("lost") ?? 0), muted: true },
    ],
  };
}
