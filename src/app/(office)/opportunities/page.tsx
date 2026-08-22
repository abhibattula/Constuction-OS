import Link from "next/link";
import { notFound } from "next/navigation";
import { AuthError, requireSession } from "@/lib/auth";
import { hasIntegration } from "@/lib/env";
import { formatBidDeadline } from "@/modules/bidding/document-html";
import {
  listOpportunities,
  OPPORTUNITY_CONFIGURATION_PROMPTS,
  OpportunityDomainError,
  type OpportunityListRow,
} from "@/modules/opportunity";
import { dateFormatter, dateTimeFormatter, relativeTime } from "@/app/_ui/format";
import { ErrorNotice } from "@/app/_ui/error-notice";
import { Blanks, Chip, Field, Masthead, Notice, Stamp, TicketBlock, TicketFrame } from "@/app/_ui/ticket";
import { recordOpportunityDecisionAction, refreshOpportunitiesAction } from "./actions";

interface OpportunitiesPageProps {
  searchParams: Promise<{ error?: string; notice?: string }>;
}

/**
 * PUBLIC bid opportunities (T089).
 *
 * THE COPY ON THIS PAGE IS A COMPLIANCE SURFACE, NOT A VOICE CHOICE (FR-038).
 * The FTC's $7.2M order against HomeAdvisor rested on claims that leads
 * matched providers' services and geography; every claim this page makes is
 * measured against that. So: it says "public bid opportunities", it names the
 * source and prints the basis on which the product is allowed to read it, and
 * nothing anywhere implies coverage of private bid networks — which are not
 * ingested in any form (research.md D14). src/modules/opportunity/copy.test.ts
 * reads this file and fails on the wording that would.
 *
 * AND IT PROMISES NO ALERTING (FR-033c). Retrieval happens when somebody
 * presses Refresh and at no other time, so the product cannot tell a
 * contractor about a new match or an approaching deadline on something they
 * have not accepted. That is stated on the page rather than left to be
 * discovered, and `retrieved_at` is printed where it cannot be missed
 * (FR-033b) — the whole point of an on-demand feed is that the freshness is
 * the reader's to judge.
 *
 * AN UNCONFIGURED COMPANY IS TOLD WHAT TO CONFIGURE (FR-033d), by name, with
 * the sentence the domain hands over. An empty list with no explanation is the
 * outcome that requirement exists to forbid.
 */
export default async function OpportunitiesPage({ searchParams }: OpportunitiesPageProps) {
  let session;
  try {
    session = await requireSession();
  } catch (error) {
    if (error instanceof AuthError) {
      return null;
    }
    throw error;
  }

  const { error, notice } = await searchParams;

  if (!hasIntegration("database")) {
    notFound();
  }

  let listing;
  try {
    listing = await listOpportunities(session);
  } catch (caught) {
    // `sales` is refused by the domain, and the page folds that into the same
    // 404 an unknown route gets rather than drawing a shell it may not see.
    if (caught instanceof OpportunityDomainError) {
      notFound();
    }
    throw caught;
  }

  const { configuration, sources, lastRetrievedAt, open, history } = listing;
  const failing = sources.filter((source) => source.enabled && source.lastError !== null);
  const switchedOn = sources.filter((source) => source.enabled);
  // A company holding solicitations with every source switched off was being
  // shown "Not retrieved yet" over a populated list: `lastRetrievedAt` is
  // computed from the ENABLED sources and is null when there are none, while
  // the list itself is not filtered by enablement. The list is real; what is
  // not true is that nothing was ever retrieved.
  const nothingSwitchedOn = sources.length > 0 && switchedOn.length === 0;
  // FR-033d: a service area of counties alone passes the configuration gate —
  // "states and/or counties" — and then matches nothing at all from a source
  // that publishes no county. An empty list with no explanation is exactly
  // what that requirement forbids, so the reason is printed beside it.
  const countiesOnlyAgainstStateOnlySources =
    configuration.configured &&
    configuration.serviceAreaStates.length === 0 &&
    configuration.serviceAreaCounties.length > 0 &&
    switchedOn.every((source) => !source.publishesCounty);

  return (
    <div className="flex flex-col gap-6">
      <Masthead
        title="Public bid opportunities"
        meta={
          <span>
            {lastRetrievedAt ? (
              <>
                Retrieved {dateTimeFormatter.format(lastRetrievedAt)} ({relativeTime(lastRetrievedAt)})
              </>
            ) : nothingSwitchedOn ? (
              <span className="unfilled text-pencil">No source is switched on</span>
            ) : (
              <span className="unfilled text-pencil">Not retrieved yet</span>
            )}
          </span>
        }
        actions={
          <form action={refreshOpportunitiesAction}>
            <button type="submit" className="t-btn-stamp">
              Refresh now
            </button>
          </form>
        }
        lede={
          "Solicitations published by public agencies, read from their own official sources when you ask for them. " +
          "Private bid networks are not included."
        }
      />

      {error && <ErrorNotice heading="Not retrieved">{error}</ErrorNotice>}
      {notice && (
        <Notice tone="stock" heading="Last refresh" role="status">
          {notice}
        </Notice>
      )}

      {/* FR-033c, stated rather than left to be discovered. */}
      <Notice tone="pencil" heading="Nothing refreshes this in the background" role="status">
        This list is read only when you press Refresh, so it is as current as the time above and no more. Nothing here
        watches for new solicitations or warns you about a deadline. Once you accept one it becomes a bid package, and
        its deadline is tracked there.
      </Notice>

      {!configuration.configured && (
        <Notice tone="stamp" heading="Not configured yet" role="alert">
          <p className="mb-2">
            Nothing can be matched until you say what you bid and where. This is not an empty list — it is a list that
            has not been asked for anything yet.
          </p>
          <ul className="flex list-disc flex-col gap-1 pl-5">
            {configuration.missing.map((gap) => (
              <li key={gap}>{OPPORTUNITY_CONFIGURATION_PROMPTS[gap]}</li>
            ))}
          </ul>
          <p className="mt-2">
            <Link href="/settings/company" className="t-link">
              Open Settings &gt; Company
            </Link>
          </p>
        </Notice>
      )}

      {nothingSwitchedOn && (
        <Notice tone="stamp" heading="No source is switched on" role="alert">
          <p className="mb-2">
            Every approved source is switched off for this company, so pressing Refresh reads nothing at all. This is
            not an empty result — it is a result nobody asked a source for.
          </p>
          <p>
            The federal extract stays off until its published address has been downloaded once by hand and what came
            back recorded; docs/known-limitations.md carries that checklist. Anything listed below was read while a
            source was switched on, and nothing has looked at it since.
          </p>
        </Notice>
      )}

      {countiesOnlyAgainstStateOnlySources && (
        <Notice tone="stamp" heading="Your service area is counties only" role="alert">
          <p className="mb-2">
            The sources switched on publish a city and a state for each solicitation and no county, so a service area
            written as counties alone matches nothing from them. That is why this list is empty, rather than because
            nothing was posted.
          </p>
          <p>
            <Link href="/settings/company" className="t-link">
              Add the states you cover in Settings &gt; Company
            </Link>
            .
          </p>
        </Notice>
      )}

      {failing.length > 0 && (
        <Notice tone="stamp" heading="A source could not be read" role="alert">
          <ul className="flex flex-col gap-1">
            {failing.map((source) => (
              <li key={source.key}>
                <span className="t-label">{source.name}</span> — {source.lastError}
                {source.lastAttemptedAt ? ` (tried ${dateTimeFormatter.format(source.lastAttemptedAt)})` : ""}
              </li>
            ))}
          </ul>
          <p className="mt-2">
            Everything already retrieved is still below. Nothing was marked withdrawn on account of a source that did
            not answer.
          </p>
        </Notice>
      )}

      <TicketFrame
        title="Open opportunities"
        note={
          configuration.configured
            ? `${open.length} matching your trade and service area, of ${listing.retrievedCount} retrieved`
            : "not configured"
        }
      >
        {open.length === 0 ? (
          <Blanks lines={3}>
            {configuration.configured
              ? "No public solicitations currently match your trade classification and service area. Press Refresh to read the sources again."
              : "Nothing has been matched yet. What is still to be filled in is listed above."}
          </Blanks>
        ) : (
          <div className="overflow-x-auto" data-density="ledger">
            <table className="w-full min-w-[860px] border-collapse text-left text-sm">
              <thead className="border-b border-ink bg-ground-sunk">
                <tr>
                  <th scope="col" className="t-label px-3 py-2">Solicitation</th>
                  <th scope="col" className="t-label px-3 py-2">Issuing agency</th>
                  <th scope="col" className="t-label px-3 py-2">Place</th>
                  <th scope="col" className="t-label px-3 py-2">Source</th>
                  <th scope="col" className="t-label px-3 py-2 text-right">Responses due</th>
                  <th scope="col" className="t-label px-3 py-2 text-right">Bid / no bid</th>
                </tr>
              </thead>
              <tbody>
                {open.map((row) => (
                  <OpportunityRow key={row.opportunity.id} row={row} />
                ))}
              </tbody>
            </table>
          </div>
        )}
      </TicketFrame>

      <TicketFrame title="Decisions on record" tone="pink" note={`${history.length} recorded`}>
        {history.length === 0 ? (
          <Blanks lines={2}>
            No bid or no-bid decisions recorded yet. Every one you make is kept here, including after the solicitation
            closes.
          </Blanks>
        ) : (
          <div className="overflow-x-auto" data-density="ledger">
            <table className="w-full min-w-[720px] border-collapse text-left text-sm">
              <thead className="border-b border-ink bg-ground-sunk">
                <tr>
                  <th scope="col" className="t-label px-3 py-2">Solicitation</th>
                  <th scope="col" className="t-label px-3 py-2">Decision</th>
                  <th scope="col" className="t-label px-3 py-2">Reason</th>
                  <th scope="col" className="t-label px-3 py-2 text-right">Decided</th>
                </tr>
              </thead>
              <tbody>
                {history.map((row) => (
                  <tr key={row.opportunity.id} className="ruled-row border-b border-rule align-top last:border-0">
                    <th scope="row" className="px-3 py-1.5 text-left font-normal">
                      <a href={row.opportunity.officialUrl} className="t-link" rel="noreferrer noopener" target="_blank">
                        {row.opportunity.title}
                      </a>
                      {row.opportunity.withdrawnObservedAt && (
                        <span className="ml-2">
                          <Stamp tone="red">Withdrawn</Stamp>
                        </span>
                      )}
                    </th>
                    <td className="px-3 py-1.5">
                      {row.decision?.decision === "pursue" ? (
                        row.decision.bidPackageId ? (
                          <Link href={`/bids/${row.decision.bidPackageId}`} className="t-link">
                            Pursuing
                          </Link>
                        ) : (
                          <Chip tone="ink">Pursuing</Chip>
                        )
                      ) : (
                        <Stamp tone="ink">No bid</Stamp>
                      )}
                    </td>
                    <td className="px-3 py-1.5 text-ink-soft">{row.decision?.reason ?? "—"}</td>
                    <td className="t-data px-3 py-1.5 text-right text-xs">
                      {row.decision ? dateFormatter.format(row.decision.decidedAt) : "—"}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </TicketFrame>

      {/* FR-038: the origin is stated, with the basis on which it is read. */}
      <TicketBlock title="Where these come from">
        {sources.length === 0 ? (
          <Blanks lines={2}>
            No sources on the approved list yet. Press Refresh and the approved public sources are recorded here.
          </Blanks>
        ) : (
          <dl className="flex flex-col gap-3">
            {sources.map((source) => (
              <div key={source.key} className="ruled-row flex flex-col gap-1 py-2">
                <dt className="t-label flex flex-wrap items-center gap-2">
                  {source.name}
                  {!source.enabled && <Chip tone="pencil">Switched off</Chip>}
                  {source.lastSucceededAt && (
                    <span className="t-data text-xs font-normal normal-case tracking-normal text-ink-soft">
                      read {dateTimeFormatter.format(source.lastSucceededAt)}
                    </span>
                  )}
                </dt>
                <dd className="max-w-[68ch] text-sm text-ink-soft">{source.accessBasis}</dd>
              </div>
            ))}
          </dl>
        )}
        <p className="mt-3 max-w-[68ch] text-sm text-ink-soft">
          Only official public sources are read, and only the ones listed above. Private bid networks are not read, and
          this product never signs in to any service on your behalf.
        </p>
      </TicketBlock>
    </div>
  );
}

/** One open solicitation: what it is, where it is, when it closes, and the two decisions available. */
function OpportunityRow({ row }: { row: OpportunityListRow }) {
  const { opportunity, sourceName, decision } = row;
  return (
    <tr className="ruled-row border-b border-rule align-top last:border-0">
      <th scope="row" className="px-3 py-1.5 text-left font-normal">
        <span className="flex flex-col gap-0.5">
          {/* SC-007: the official public source, on every row, always. */}
          <a href={opportunity.officialUrl} className="t-link" rel="noreferrer noopener" target="_blank">
            {opportunity.title}
          </a>
          <span className="t-data text-xs text-ink-soft">
            {opportunity.naicsCode ? `NAICS ${opportunity.naicsCode}` : "no trade code published"}
            {opportunity.postedOn ? ` · posted ${opportunity.postedOn}` : ""}
          </span>
        </span>
      </th>
      <td className="px-3 py-1.5">{opportunity.agency}</td>
      <td className="px-3 py-1.5">{opportunity.placeOfPerformance ?? "—"}</td>
      <td className="px-3 py-1.5 text-ink-soft">{sourceName}</td>
      <td className="t-data px-3 py-1.5 text-right text-xs">
        {opportunity.dueAt ? (
          <span className="flex flex-col items-end">
            <span>{formatBidDeadline(opportunity.dueAt)}</span>
            <span className="text-ink-soft">{relativeTime(opportunity.dueAt)}</span>
          </span>
        ) : (
          <span className="unfilled text-pencil">No deadline published</span>
        )}
      </td>
      <td className="px-3 py-1.5 text-right">
        {decision ? (
          decision.bidPackageId ? (
            <Link href={`/bids/${decision.bidPackageId}`} className="t-link">
              Bid package
            </Link>
          ) : (
            <Chip tone="ink">Decided</Chip>
          )
        ) : (
          <div className="flex flex-col items-end gap-2">
            <form action={recordOpportunityDecisionAction}>
              <input type="hidden" name="opportunityId" value={opportunity.id} />
              <input type="hidden" name="decision" value="pursue" />
              <button type="submit" className="t-btn-ink" aria-label={`Pursue ${opportunity.title}`}>
                Pursue
              </button>
            </form>
            <form action={recordOpportunityDecisionAction} className="flex items-end gap-2">
              <input type="hidden" name="opportunityId" value={opportunity.id} />
              <input type="hidden" name="decision" value="no_bid" />
              <Field label="Reason" className="w-52">
                <input
                  type="text"
                  name="reason"
                  required
                  className="t-field"
                  placeholder="Why not this one?"
                  aria-label={`Reason for not bidding ${opportunity.title}`}
                />
              </Field>
              <button type="submit" className="t-btn-void" aria-label={`Record no bid on ${opportunity.title}`}>
                No bid
              </button>
            </form>
          </div>
        )}
      </td>
    </tr>
  );
}
