import type { CSSProperties } from "react";
import Link from "next/link";
import { and, desc, eq, inArray, isNotNull, isNull, sql } from "drizzle-orm";
import { withCompany } from "@/db";
import { company } from "@/db/schema/company";
import { customer } from "@/db/schema/customer";
import { estimate } from "@/db/schema/estimate";
import { lead } from "@/db/schema/lead";
import { property } from "@/db/schema/property";
import { proposal } from "@/db/schema/proposal";
import { AuthError, requireSession, scopedToAssignments, type Session } from "@/lib/auth";
import { hasIntegration } from "@/lib/env";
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
 * Every row is company-scoped through `withCompany` and FR-021-scoped through
 * `scopedToAssignments`, exactly as the list pages are: a sales user's briefing
 * shows only what their scope shows. It does NOT reuse the list pages' read
 * functions any more (review P-9). `listProposals` and `listEstimates` have no
 * LIMIT, so a three-year-old tenant transferred its entire proposal and
 * estimate history into Node memory to print at most twelve rows, and
 * `listLeadsBoard` ran nine serialized per-stage SELECTs — twelve queries
 * across four concurrent `withCompany` transactions on the app's
 * highest-traffic route, which at postgres-js's default pool of 10 meant three
 * concurrent renders of `/` saturated the pool. This is now seven bounded,
 * index-backed reads inside ONE transaction, each filtered in SQL to the rows
 * the briefing can actually print.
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
  const briefing = await buildBriefing(session);
  const overflow = briefing.totalItems - briefing.items.length;

  return (
    <div className="flex flex-col gap-6">
      <Masthead
        title={briefing.companyName ?? "Construction OS"}
        meta={
          <span className="flex flex-wrap items-center gap-x-3">
            {/* The day's own counter-ticket number. Derived from the date it
                covers, so a contractor and their office can say the same thing
                out loud, and it invents nothing. */}
            <span>{briefingTicketNo(today)}</span>
            <span aria-hidden="true">·</span>
            <span>{dateFormatter.format(today)}</span>
            <span aria-hidden="true">·</span>
            {/* Counted BEFORE the ticket is cut to length (review P-7): this
                used to read off the already-sliced array, so a tenant with
                forty open items was told it had twelve. */}
            <span>
              {briefing.totalItems} open item{briefing.totalItems === 1 ? "" : "s"}
            </span>
          </span>
        }
      />

      <div className="grid gap-6 lg:grid-cols-[minmax(0,1fr)_16rem] lg:items-stretch">
        <TicketFrame
          title="What needs attention"
          note={`${briefing.totalItems} line${briefing.totalItems === 1 ? "" : "s"}`}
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
          {/* The ticket prints a fixed number of lines and then points at the
              full list — which `MAX_ATTENTION_LINES`'s own comment always said
              it did, and which was never built (review P-7). */}
          {overflow > 0 && (
            <p className="ruled-row border-t border-rule px-4 py-2.5 text-sm text-ink-soft">
              {overflow} more {overflow === 1 ? "line does" : "lines do"} not fit on today&apos;s ticket — open{" "}
              <Link href="/leads" className="t-link">
                Leads
              </Link>
              ,{" "}
              <Link href="/estimates" className="t-link">
                Estimates
              </Link>{" "}
              or{" "}
              <Link href="/proposals" className="t-link">
                Proposals
              </Link>{" "}
              for the rest.
            </p>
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
          asideLabel="Closed"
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
 * `needs_first_touch_at` means "the acknowledgment text never went out"
 * (`src/jobs/lead-created.ts` is its only writer), and NOTHING in the repo ever
 * clears it. Read as live urgency with no stage filter, a company with no
 * Twilio credentials — for which `docs/ops` documents "every lead is flagged
 * and none are texted" as the expected state — printed "Call X · No text sent"
 * for every lead it had ever taken, including won and lost ones, forever, and
 * those stale rows crowded every actionable money item off the ticket (review
 * P-8). A first touch is only still meaningful while nobody has made one, so
 * the scan is bounded to the two stages where that is true AND to leads whose
 * ack genuinely never sent. The durable fix — clearing the column when a lead
 * leaves `new` — belongs in the domain layer.
 */
const FIRST_TOUCH_STAGES = ["new", "contacted"] as const;

/** Proposal statuses that put a line on the ticket, in the order they earn one. */
const ATTENTION_PROPOSAL_STATUSES = ["signed", "declined", "expired", "draft"] as const;

/** Proposal statuses that are out with a homeowner right now — the tape's "Out for signature". */
const LIVE_PROPOSAL_STATUSES = ["sent", "viewed", "option_selected"] as const;

/** Every source is read to the ticket's own length: past that the rows can never be printed, only counted. */
const ATTENTION_READ_LIMIT = MAX_ATTENTION_LINES;

/** The exact size of a filtered set, taken alongside its first N rows in one query rather than a second round trip. */
const TOTAL_OVER_WINDOW = sql<number>`cast(count(*) over () as int)`;

/**
 * The briefing, composed from bounded reads inside ONE transaction. Ordering is
 * by how close the item is to money that is already committed: a signed
 * contract with no deposit outranks a lead nobody has called yet, which
 * outranks an estimate still waiting for approval.
 *
 * Each source reports its OWN full size next to its truncated rows, so the
 * ticket can be cut to twelve lines and still say honestly how many there are.
 */
async function buildBriefing(session: Session) {
  return withCompany(session.companyId, async (tx) => {
    const leadScope = scopedToAssignments(session, lead);
    const estimateScope = scopedToAssignments(session, estimate);

    const [companyRow] = await tx
      .select({ name: company.name })
      .from(company)
      .where(eq(company.id, session.companyId))
      .limit(1);

    // The tape's pipeline counts: one grouped count, no per-stage row reads.
    const stageCounts = await tx
      .select({ stage: lead.stage, count: sql<number>`cast(count(*) as int)` })
      .from(lead)
      .where(and(isNull(lead.deletedAt), leadScope))
      .groupBy(lead.stage);
    const countByStage = new Map(stageCounts.map((row) => [row.stage, row.count]));

    const firstTouchLeads = await tx
      .select({
        id: lead.id,
        createdAt: lead.createdAt,
        customerName: customer.primaryName,
        addressLine1: property.addressLine1,
        city: property.city,
        state: property.state,
        total: TOTAL_OVER_WINDOW,
      })
      .from(lead)
      .innerJoin(customer, eq(customer.id, lead.customerId))
      .innerJoin(property, eq(property.id, lead.propertyId))
      .where(
        and(
          isNull(lead.deletedAt),
          isNotNull(lead.needsFirstTouchAt),
          isNull(lead.ackSentAt),
          inArray(lead.stage, [...FIRST_TOUCH_STAGES]),
          leadScope,
        ),
      )
      .orderBy(desc(lead.createdAt))
      .limit(ATTENTION_READ_LIMIT);

    const duplicateLeads = await tx
      .select({
        id: lead.id,
        customerName: customer.primaryName,
        addressLine1: property.addressLine1,
        city: property.city,
        state: property.state,
        total: TOTAL_OVER_WINDOW,
      })
      .from(lead)
      .innerJoin(customer, eq(customer.id, lead.customerId))
      .innerJoin(property, eq(property.id, lead.propertyId))
      .where(and(isNull(lead.deletedAt), eq(lead.dedupeSuspected, true), leadScope))
      .orderBy(desc(lead.createdAt))
      .limit(ATTENTION_READ_LIMIT);

    // Signed first, because a signed contract with no deposit is the closest
    // thing on this page to money already committed — and because the LIMIT
    // must not be spent on drafts before the deposits are read.
    const attentionProposals = await tx
      .select({
        id: proposal.id,
        status: proposal.status,
        version: proposal.version,
        addressLine1: property.addressLine1,
        city: property.city,
        state: property.state,
        total: TOTAL_OVER_WINDOW,
      })
      .from(proposal)
      .innerJoin(estimate, eq(estimate.id, proposal.estimateId))
      .innerJoin(property, eq(property.id, estimate.propertyId))
      .where(and(inArray(proposal.status, [...ATTENTION_PROPOSAL_STATUSES]), estimateScope))
      .orderBy(sql`case when ${proposal.status} = 'signed' then 0 else 1 end`, desc(proposal.updatedAt))
      .limit(ATTENTION_READ_LIMIT);

    const [liveProposalRow] = await tx
      .select({ count: sql<number>`cast(count(*) as int)` })
      .from(proposal)
      .innerJoin(estimate, eq(estimate.id, proposal.estimateId))
      .where(and(inArray(proposal.status, [...LIVE_PROPOSAL_STATUSES]), estimateScope));

    const estimatesInReview = await tx
      .select({
        id: estimate.id,
        revision: estimate.revision,
        addressLine1: property.addressLine1,
        city: property.city,
        state: property.state,
        total: TOTAL_OVER_WINDOW,
      })
      .from(estimate)
      .innerJoin(property, eq(property.id, estimate.propertyId))
      .where(and(isNull(estimate.deletedAt), eq(estimate.status, "review"), estimateScope))
      .orderBy(desc(estimate.updatedAt))
      .limit(ATTENTION_READ_LIMIT);

    const items: AttentionItem[] = [];

    for (const row of attentionProposals) {
      if (row.status !== "signed") continue;
      items.push({
        key: `deposit-${row.id}`,
        headline: "Collect the deposit",
        detail: `${row.addressLine1}, ${row.city} ${row.state} · signed, v${row.version}`,
        state: "Signed",
        tone: "ink",
        settled: true,
        action: "Open proposal",
        href: `/proposals/${row.id}`,
      });
    }

    for (const row of firstTouchLeads) {
      items.push({
        key: `touch-${row.id}`,
        headline: `Call ${row.customerName}`,
        // `relativeTime` returns a complete tensed phrase ("3 hours ago"), so
        // the literal "in " that used to sit in front of it read "· in 3 hours
        // ago" — on the highest-priority row type on the page (review P-11).
        detail: `${row.addressLine1}, ${row.city} ${row.state} · ${relativeTime(row.createdAt)}`,
        state: "No text sent",
        tone: "red",
        settled: false,
        action: "Open lead",
        href: `/leads/${row.id}`,
      });
    }

    for (const row of attentionProposals) {
      if (row.status === "signed") continue;
      const where = `${row.addressLine1}, ${row.city} ${row.state}`;
      if (row.status === "draft") {
        items.push({
          key: `send-${row.id}`,
          headline: "Send the proposal",
          detail: `${where} · draft, v${row.version}`,
          state: "Not sent",
          tone: "pencil",
          settled: false,
          action: "Open proposal",
          href: `/proposals/${row.id}`,
        });
      } else {
        items.push({
          key: `${row.status}-${row.id}`,
          headline: row.status === "declined" ? "Proposal declined" : "Share link expired",
          detail: `${where} · v${row.version}`,
          state: row.status === "declined" ? "Declined" : "Expired",
          tone: "red",
          settled: true,
          action: "Open proposal",
          href: `/proposals/${row.id}`,
        });
      }
    }

    for (const row of estimatesInReview) {
      items.push({
        key: `approve-${row.id}`,
        headline: "Approve the estimate",
        detail: `${row.addressLine1}, ${row.city} ${row.state} · rev ${row.revision}`,
        state: "In review",
        tone: "pencil",
        settled: false,
        action: "Open estimate",
        href: `/estimates/${row.id}`,
      });
    }

    for (const row of duplicateLeads) {
      items.push({
        key: `dupe-${row.id}`,
        headline: `Check a possible duplicate: ${row.customerName}`,
        detail: `${row.addressLine1}, ${row.city} ${row.state}`,
        state: "Duplicate?",
        tone: "pencil",
        settled: false,
        action: "Open lead",
        href: `/leads/${row.id}`,
      });
    }

    const totalItems =
      (attentionProposals[0]?.total ?? 0) +
      (firstTouchLeads[0]?.total ?? 0) +
      (estimatesInReview[0]?.total ?? 0) +
      (duplicateLeads[0]?.total ?? 0);

    const liveProposals = liveProposalRow?.count ?? 0;
    const openLeads =
      (countByStage.get("new") ?? 0) +
      (countByStage.get("contacted") ?? 0) +
      (countByStage.get("inspection") ?? 0) +
      (countByStage.get("estimating") ?? 0) +
      (countByStage.get("negotiation") ?? 0);

    return {
      companyName: companyRow?.name ?? null,
      items: items.slice(0, MAX_ATTENTION_LINES),
      totalItems,
      liveTotal: openLeads + liveProposals,
      tape: [
        { label: "New leads", value: String(countByStage.get("new") ?? 0) },
        { label: "Working", value: String(openLeads - (countByStage.get("new") ?? 0)) },
        { label: "Out for signature", value: String(liveProposals) },
        { label: "Won", value: String(countByStage.get("won") ?? 0), muted: true },
        { label: "Lost", value: String(countByStage.get("lost") ?? 0), muted: true },
      ],
    };
  });
}
