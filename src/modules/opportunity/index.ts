// SERVER-ONLY MODULE: writes to the database via withCompany. Under plain
// Vitest/Node the `server-only` specifier is aliased to an empty stub —
// see vitest.config.ts.
import "server-only";

import { and, asc, eq, inArray, isNull, notInArray, or, sql } from "drizzle-orm";
import { z } from "zod";
import type { Database, DatabaseTransaction } from "@/db";
import { withCompany } from "@/db";
import { company } from "@/db/schema/company";
import {
  OPPORTUNITY_DECISIONS,
  opportunity,
  opportunityDecision,
  opportunitySource,
  type Opportunity,
  type OpportunityDecision,
  type OpportunitySource,
} from "@/db/schema/opportunity";
import {
  approvedOpportunitySources,
  defaultOpportunityFetch,
  retrieveFromSource,
  type NormalisedOpportunity,
  type OpportunityFetch,
} from "@/integrations/opportunity-sources";
import type { Session } from "@/lib/auth";
import { isChanged } from "@/lib/patch";
import { writeAudit } from "@/modules/audit";
import { createBidPackageInTx } from "@/modules/bidding";

/**
 * Public bid opportunities (T087, T088, T090) — the work-finding channel.
 *
 * FOUR DECISIONS THIS FILE IS BUILT ON, each of which has a wrong version
 * that looks reasonable:
 *
 *   1. RETRIEVAL IS THREE-PHASE, WITH NOTHING EXTERNAL INSIDE A TRANSACTION
 *      (the rule the 001 polish pass set, restated on tasks.md for this task
 *      and T074, and the shape `src/jobs/bidding.ts` already uses). Phase 1
 *      reads the registry and the company's configuration in one short
 *      transaction. Phase 2 talks to the sources with no transaction open at
 *      all. Phase 3 writes what came back. A public bulk extract is a slow,
 *      large read; holding row locks across it is how a refresh becomes an
 *      outage.
 *
 *   2. ONE SOURCE FAILING NEVER BLANKS THE LIST, AND NEVER SHORTENS IT
 *      EITHER (T082). Each source's failure is caught around ITS OWN
 *      retrieval and recorded against ITS OWN registry row; the others are
 *      stored normally. Critically, a source that FAILED has none of its
 *      opportunities marked withdrawn: absence from a pass that never
 *      happened is not evidence of anything, and marking them would turn a
 *      transient 503 into "forty solicitations were withdrawn this morning".
 *
 *   3. THE TRADE FILTER IS APPLIED AT RETRIEVAL AND THE SERVICE-AREA FILTER
 *      AT PRESENTATION, deliberately (FR-033, FR-036). Trade classification
 *      goes to the adapter, so the federal firehose is never carried into a
 *      tenant's rows. Geography is applied on the way to the screen instead,
 *      because a store-time geography filter makes FR-036 lie: an
 *      opportunity dropped because the contractor NARROWED their service area
 *      would be absent from the next pass and marked "withdrawn", which is a
 *      claim about the source, not about a settings change. Both filters run
 *      before anything is presented, which is what US3's acceptance scenario
 *      asks for; and a company that widens its area sees the work it already
 *      holds immediately rather than after another refresh.
 *
 *   4. NOTHING IS EVER DELETED (FR-033a, FR-036). An opportunity absent from
 *      a successful pass is marked withdrawn with the time it was observed
 *      gone. One that reappears has its withdrawal lifted — solicitations get
 *      re-posted, and a permanent tombstone would be a different lie. The
 *      decision recorded against it survives all of it.
 *
 * ON DEMAND, NEVER ON A SCHEDULE (FR-033, research.md D13). There is no job
 * here and contracts/events.md says in as many words that the absence is
 * deliberate: `refreshOpportunities` runs inside the request that serves the
 * view. The accepted cost is that the product cannot alert a contractor to a
 * new match or an approaching deadline before they accept it, which FR-033c
 * turns into a prohibition on claiming otherwise — and which the copy test in
 * ./copy.test.ts enforces on every surface this module feeds.
 */

/**
 * Who may work with opportunities: owner/office and estimator — the same two
 * roles that may assemble a bid package, because a pursue decision creates
 * one (data-model.md section 8's capability table). `sales` may not: a public
 * solicitation is not a homeowner deal, and the row it would create is a
 * commercial invitation to bid.
 */
export const OPPORTUNITY_ROLES = ["owner_office", "estimator"] as const;

export class OpportunityDomainError extends Error {
  constructor(
    message: string,
    readonly code:
      /** An action this session's role may not take. The message always names the role required. */
      | "forbidden"
      | "not_found"
      /** The company has not configured its trade classification, its service area, or both (FR-033d). `missing` says which. */
      | "not_configured"
      /** A decision already exists for this opportunity. The message names it and when it was made. */
      | "already_decided"
      /** `pursue` on a solicitation whose source published no response deadline. */
      | "no_due_date"
      /** `pursue` on a solicitation the source has withdrawn. */
      | "withdrawn"
      | "invalid_input",
    readonly missing?: OpportunityConfigurationGap[],
  ) {
    super(message);
    this.name = "OpportunityDomainError";
  }
}

function assertCanUseOpportunities(session: Session, action: string): void {
  if (!(OPPORTUNITY_ROLES as readonly string[]).includes(session.role)) {
    throw new OpportunityDomainError(
      `${action}: public bid opportunities require the owner/office or estimator role (this session is "${session.role}").`,
      "forbidden",
    );
  }
}

// --- configuration ----------------------------------------------------------------

/** What a company still has to fill in before anything can be matched (FR-033d). */
export type OpportunityConfigurationGap = "trade_classification" | "service_area";

export interface OpportunityConfiguration {
  tradeClassificationCodes: string[];
  serviceAreaStates: string[];
  serviceAreaCounties: string[];
  /** Empty when nothing is missing. The surfaces print this rather than an unexplained empty list. */
  missing: OpportunityConfigurationGap[];
  configured: boolean;
}

function readConfiguration(row: {
  tradeClassificationCodes: string[] | null;
  serviceAreaStates: string[] | null;
  serviceAreaCounties: string[] | null;
}): OpportunityConfiguration {
  const trades = (row.tradeClassificationCodes ?? []).filter((code) => code.trim().length > 0);
  const states = (row.serviceAreaStates ?? []).filter((code) => code.trim().length > 0);
  const counties = (row.serviceAreaCounties ?? []).filter((code) => code.trim().length > 0);
  const missing: OpportunityConfigurationGap[] = [];
  if (trades.length === 0) missing.push("trade_classification");
  // A service area is states OR counties OR both -- FR-033d's "and/or".
  if (states.length === 0 && counties.length === 0) missing.push("service_area");
  return {
    tradeClassificationCodes: trades,
    serviceAreaStates: states,
    serviceAreaCounties: counties,
    missing,
    configured: missing.length === 0,
  };
}

async function readConfigurationInTx(tx: DatabaseTransaction, companyId: string): Promise<OpportunityConfiguration> {
  const [row] = await tx
    .select({
      tradeClassificationCodes: company.tradeClassificationCodes,
      serviceAreaStates: company.serviceAreaStates,
      serviceAreaCounties: company.serviceAreaCounties,
    })
    .from(company)
    .where(eq(company.id, companyId))
    .limit(1);
  if (!row) throw new OpportunityDomainError(`Company ${companyId} not found`, "not_found");
  return readConfiguration(row);
}

/** The sentence a surface prints for each gap. One place, so the page and the action cannot drift. */
export const OPPORTUNITY_CONFIGURATION_PROMPTS: Record<OpportunityConfigurationGap, string> = {
  trade_classification:
    "Set your trade classification in Settings > Company. Roofing is NAICS 238160, and it is what decides which " +
    "public solicitations are read at all.",
  service_area:
    "Set your service area in Settings > Company, as states, counties, or both. Without it there is no geography " +
    "to match against.",
};

// --- matching (T088) --------------------------------------------------------------

/**
 * Does this solicitation fall inside the company's configured trade and
 * service area?
 *
 * PURE, and exported, so the rule is testable without a database and so the
 * page and the domain cannot answer it differently.
 *
 * State and county are a UNION, not an intersection: a company covering Texas
 * plus one New Mexico county is describing two areas, and requiring both
 * would match nothing. An opportunity whose source published no state and no
 * county does NOT match a configured area — it cannot be shown to be inside
 * one, and presenting it as a match is the FTC-shaped claim FR-038 exists to
 * prevent.
 */
export function matchesConfiguredWork(
  candidate: Pick<Opportunity, "naicsCode" | "placeOfPerformanceState" | "placeOfPerformanceCounty">,
  configuration: OpportunityConfiguration,
): boolean {
  if (!configuration.configured) return false;
  const trade = candidate.naicsCode?.trim();
  if (!trade || !configuration.tradeClassificationCodes.includes(trade)) return false;

  const state = candidate.placeOfPerformanceState?.trim().toUpperCase();
  if (state && configuration.serviceAreaStates.includes(state)) return true;
  const county = candidate.placeOfPerformanceCounty?.trim();
  if (county && configuration.serviceAreaCounties.includes(county)) return true;
  return false;
}

// --- the registry, seeded from the approved list ------------------------------------

/**
 * Give this company a registry row for every source on the code-side approved
 * list, and keep the product's own description of each one current.
 *
 * WHAT THIS WRITES AND WHAT IT LEAVES ALONE. `name` and `access_basis`
 * describe the SOURCE and belong to the product: an access basis is a legal
 * statement about why reading is permitted, and printing a stale one beside a
 * live feed would be worse than churning the row, so both are brought up to
 * date when the code's differ. `enabled` and `base_url` belong to the
 * COMPANY — one is their decision, the other their override — and are never
 * touched after the row exists.
 *
 * This does not weaken FR-037. Everything planted here comes from the code
 * registry, which is the approved list; the deliberate, reviewable act of
 * adding a source is the code change, and this is how it reaches a company
 * that was provisioned before it.
 */
async function syncApprovedSourcesInTx(tx: DatabaseTransaction, companyId: string): Promise<void> {
  const existing = await tx
    .select({
      id: opportunitySource.id,
      key: opportunitySource.key,
      name: opportunitySource.name,
      accessBasis: opportunitySource.accessBasis,
    })
    .from(opportunitySource)
    .where(eq(opportunitySource.companyId, companyId));
  const byKey = new Map(existing.map((row) => [row.key, row]));

  for (const adapter of approvedOpportunitySources()) {
    const row = byKey.get(adapter.key);
    if (!row) {
      await tx.insert(opportunitySource).values({
        companyId,
        key: adapter.key,
        name: adapter.name,
        accessBasis: adapter.accessBasis,
        baseUrl: adapter.defaultBaseUrl,
        // SWITCHED OFF while the adapter's endpoint is a documented default
        // rather than a verified one. Seeding `true` against a URL nobody has
        // ever fetched makes the first contractor who presses Refresh the
        // experiment; the flag lives on the adapter so the day somebody
        // captures the file, one line turns it on for everybody.
        enabled: adapter.endpointVerified,
      });
      continue;
    }
    // The shared no-op guard (src/lib/patch.ts): an UPDATE whose previous
    // value equals its new one is noise, and this runs on every refresh.
    const changes: Partial<typeof opportunitySource.$inferInsert> = {};
    if (isChanged(row.name, adapter.name)) changes.name = adapter.name;
    if (isChanged(row.accessBasis, adapter.accessBasis)) changes.accessBasis = adapter.accessBasis;
    if (Object.keys(changes).length > 0) {
      await tx.update(opportunitySource).set(changes).where(eq(opportunitySource.id, row.id));
    }
  }
}

// --- retrieval (T087) -------------------------------------------------------------

/** One source's account of itself after a refresh. Reported per source, all the way to the screen (T082). */
export interface OpportunitySourceOutcome {
  key: string;
  name: string;
  accessBasis: string;
  status: "ok" | "failed";
  /** Null on success. On failure, what to tell the contractor — never a stack trace. */
  error: string | null;
  /** How many rows the source published, before this company's filters. */
  rowsRead: number;
  /** Rows the adapter deliberately did not turn into opportunities, by reason. */
  skipped: Record<string, number>;
  newCount: number;
  updatedCount: number;
  withdrawnCount: number;
}

export interface RefreshOpportunitiesResult {
  retrievedAt: Date;
  sources: OpportunitySourceOutcome[];
  newCount: number;
  updatedCount: number;
  withdrawnCount: number;
}

export interface RefreshOpportunitiesOptions {
  /**
   * The network seam, injected so tests read a checked-in fixture instead of
   * the internet (T086: no network access in tests).
   *
   * IT CANNOT BE USED TO REACH AN UNAPPROVED SOURCE, which is why it is safe
   * to have: `retrieveFromSource` resolves the adapter and checks the pinned
   * origin BEFORE this is ever called, so the worst a caller can do with it is
   * feed made-up rows to an approved adapter. That is a test's job and nobody
   * else's, so the seam is watched the same way the compliance gate is:
   * ./refresh.test.ts enumerates every non-test mention of `fetchImpl` in
   * `src/` and fails when one appears somewhere new.
   */
  fetchImpl?: OpportunityFetch;
}

/** The fields that make an opportunity what it is. `retrieved_at` is not one of them — it moves on every pass. */
const CONTENT_FIELDS = [
  "title",
  "agency",
  "naicsCode",
  "placeOfPerformance",
  "placeOfPerformanceState",
  "placeOfPerformanceCounty",
  "postedOn",
  "officialUrl",
] as const;

function sameInstant(a: Date | null, b: Date | null): boolean {
  if (a === null || b === null) return a === b;
  return a.getTime() === b.getTime();
}

/**
 * What genuinely changed about this solicitation since the last pass.
 *
 * `dueAt` is compared BY INSTANT and not through the shared `isChanged`
 * predicate, deliberately: two different `Date` objects are both non-null
 * objects with no enumerable keys, so a structural comparison calls every
 * pair of dates equal — and a general contractor moving a bid date is exactly
 * the change a contractor must not be allowed to miss.
 */
function contentChanges(
  existing: Opportunity,
  incoming: NormalisedOpportunity,
): Partial<typeof opportunity.$inferInsert> {
  const changes: Partial<typeof opportunity.$inferInsert> = {};
  for (const field of CONTENT_FIELDS) {
    const next = incoming[field];
    if (isChanged(existing[field], next)) {
      Object.assign(changes, { [field]: next });
    }
  }
  if (!sameInstant(existing.dueAt, incoming.dueAt)) changes.dueAt = incoming.dueAt;
  if (isChanged(existing.rawPayload, incoming.rawPayload)) changes.rawPayload = incoming.rawPayload;
  return changes;
}

/**
 * `refreshOpportunities` (contracts/api.md section 4) — user-initiated only.
 * Iterates `opportunity_source` where `enabled`; returns counts of new,
 * updated and withdrawn, plus `retrieved_at`; partial source failure is
 * reported per source, not swallowed.
 *
 * See this file's docstring for the four decisions the shape rests on.
 */
export async function refreshOpportunities(
  session: Session,
  options: RefreshOpportunitiesOptions = {},
  db?: Database,
): Promise<RefreshOpportunitiesResult> {
  assertCanUseOpportunities(session, "refreshOpportunities");
  const fetchImpl = options.fetchImpl ?? defaultOpportunityFetch;

  // --- Phase 1: read the registry and the configuration. One short
  // transaction, no external call, no locks held for longer than it takes.
  const { sources, configuration } = await withCompany(
    session.companyId,
    async (tx) => {
      await syncApprovedSourcesInTx(tx, session.companyId);
      const configuration = await readConfigurationInTx(tx, session.companyId);
      const sources = await tx
        .select()
        .from(opportunitySource)
        .where(and(eq(opportunitySource.companyId, session.companyId), eq(opportunitySource.enabled, true)))
        .orderBy(asc(opportunitySource.key));
      return { sources, configuration };
    },
    db,
  );

  // FR-033d: an unconfigured company is TOLD WHAT TO CONFIGURE. Refusing here
  // rather than retrieving and matching nothing also means the product never
  // pulls a public extract it has no use for.
  if (!configuration.configured) {
    throw new OpportunityDomainError(
      `Public bid opportunities need your ${configuration.missing
        .map((gap) => (gap === "trade_classification" ? "trade classification" : "service area"))
        .join(" and ")} before anything can be matched. ` +
        configuration.missing.map((gap) => OPPORTUNITY_CONFIGURATION_PROMPTS[gap]).join(" "),
      "not_configured",
      configuration.missing,
    );
  }

  // --- Phase 2: talk to the sources, with NO transaction open. Each is
  // isolated: one failing must not take the others down (T082).
  const retrievedAt = new Date();
  const retrievals = await Promise.all(
    sources.map(async (source) => {
      try {
        const result = await retrieveFromSource(source, configuration.tradeClassificationCodes, fetchImpl);
        return { source, result, error: null as string | null };
      } catch (caught) {
        return {
          source,
          result: null,
          // The message, not the object: this reaches a contractor's screen,
          // and a stack trace on a bid-finding page helps nobody.
          error: caught instanceof Error ? caught.message : String(caught),
        };
      }
    }),
  );

  // --- Phase 3: write what came back, in one transaction.
  return withCompany(
    session.companyId,
    async (tx) => {
      const outcomes: OpportunitySourceOutcome[] = [];

      for (const { source, result, error } of retrievals) {
        if (result === null) {
          await tx
            .update(opportunitySource)
            .set({ lastAttemptedAt: retrievedAt, lastError: error })
            .where(eq(opportunitySource.id, source.id));
          outcomes.push({
            key: source.key,
            name: source.name,
            accessBasis: source.accessBasis,
            status: "failed",
            error,
            rowsRead: 0,
            skipped: {},
            newCount: 0,
            updatedCount: 0,
            withdrawnCount: 0,
            // NOTE the absence: nothing belonging to this source is marked
            // withdrawn. Absence from a pass that never happened is not
            // evidence that a solicitation was withdrawn.
          });
          continue;
        }

        const existing = await tx
          .select()
          .from(opportunity)
          .where(and(eq(opportunity.companyId, session.companyId), eq(opportunity.sourceKey, source.key)));
        const byExternalId = new Map(existing.map((row) => [row.externalId, row]));

        const incoming = result.opportunities;
        const presentIds = incoming.map((row) => row.externalId);
        const fresh = incoming.filter((row) => !byExternalId.has(row.externalId));
        let updatedCount = 0;

        let insertedCount = 0;
        if (fresh.length > 0) {
          // ON CONFLICT DO NOTHING, because two refreshes of the same company
          // can overlap -- a double-clicked Refresh is enough. Both passes read
          // the same source and both try to insert the same notice; without
          // this the second transaction dies on
          // `opportunity_company_source_external_unique` and rolls back
          // everything it had done for every other source. The same row
          // arriving twice is the same fact arriving twice, not an error.
          //
          // `returning` is what keeps `newCount` honest: it reports the rows
          // this pass actually inserted, not the rows it hoped to.
          const inserted = await tx
            .insert(opportunity)
            .values(
            fresh.map((row) => ({
              companyId: session.companyId,
              sourceKey: source.key,
              externalId: row.externalId,
              title: row.title,
              agency: row.agency,
              naicsCode: row.naicsCode,
              placeOfPerformance: row.placeOfPerformance,
              placeOfPerformanceState: row.placeOfPerformanceState,
              placeOfPerformanceCounty: row.placeOfPerformanceCounty,
              postedOn: row.postedOn,
              dueAt: row.dueAt,
              officialUrl: row.officialUrl,
              rawPayload: row.rawPayload,
              retrievedAt,
            })),
            )
            .onConflictDoNothing({
              target: [opportunity.companyId, opportunity.sourceKey, opportunity.externalId],
            })
            .returning({ id: opportunity.id });
          insertedCount = inserted.length;
        }

        if (presentIds.length > 0) {
          // Everything still on the source: `retrieved_at` moves, and any
          // withdrawal is lifted. Solicitations get re-posted, and a permanent
          // tombstone on one that came back would be its own lie.
          await tx
            .update(opportunity)
            .set({ retrievedAt, withdrawnAt: null, withdrawnObservedAt: null })
            .where(
              and(
                eq(opportunity.companyId, session.companyId),
                eq(opportunity.sourceKey, source.key),
                inArray(opportunity.externalId, presentIds),
              ),
            );

          for (const row of incoming) {
            const before = byExternalId.get(row.externalId);
            if (!before) continue;
            const changes = contentChanges(before, row);
            const revived = before.withdrawnAt !== null;
            if (Object.keys(changes).length > 0) {
              await tx.update(opportunity).set(changes).where(eq(opportunity.id, before.id));
            }
            // "Updated" means the solicitation changed or came back, never
            // merely that we looked at it again. A count that ticked up on
            // every refresh would tell a contractor nothing.
            if (Object.keys(changes).length > 0 || revived) updatedCount += 1;
          }
        }

        // FR-036: absent from a SUCCESSFUL pass -> withdrawn, never deleted,
        // and dated with the retrieval that observed it gone.
        // Named for what it SELECTS, which is the rows the source no longer
        // publishes. An empty pass selects every row this company holds for
        // this source, which is right: the source answered, and it published
        // nothing.
        const noLongerPublished =
          presentIds.length > 0 ? notInArray(opportunity.externalId, presentIds) : sql`true`;
        // AND ONLY WHAT THE PASS ACTUALLY ASKED FOR.
        //
        // The trade filter is applied AT RETRIEVAL (decision 3 above), so a
        // pass only ever sees rows inside the company's current trade
        // classification. Without this clause, editing that classification
        // withdrew everything stored under the old one -- the product
        // asserting that two agencies pulled their solicitations because
        // somebody corrected a typo in a NAICS code. It is the same rule as
        // the failed-source rule two branches up, and for the same reason:
        // absence from a pass that never asked about a row is not evidence
        // about that row. Widening the classification brings them back under
        // the sweep on the next pass; narrowing it leaves them stored,
        // unwithdrawn and unmatched, which is what they are.
        // AND A ROW WITH NO TRADE CODE AT ALL IS INSIDE EVERY PASS.
        //
        // SQL `IN` is NULL-blind: `NULL IN ('238160')` is NULL, never TRUE, so
        // a stored row whose `naics_code` is null was invisible to this sweep
        // FOR EVER -- it could never be withdrawn by anything. Not reachable
        // through today's adapter, which drops a notice whose NaicsCode is not
        // in the wanted set before it is ever stored; but the whole argument
        // for narrowing the sweep is that it has to stay correct for the NEXT
        // adapter, and the next adapter is exactly the one that publishes a
        // solicitation with no trade code on it.
        //
        // Included rather than excluded, deliberately: an adapter cannot
        // filter a row by a code the row does not have, so a source that
        // stored one is a source that returns it while it is published. Its
        // absence from a pass IS evidence about it, which is the same test
        // every other row in this sweep is held to.
        const withinThisPassesTrades = or(
          isNull(opportunity.naicsCode),
          inArray(opportunity.naicsCode, [...configuration.tradeClassificationCodes]),
        );
        const withdrawn = await tx
          .update(opportunity)
          .set({ withdrawnAt: new Date(), withdrawnObservedAt: retrievedAt })
          .where(
            and(
              eq(opportunity.companyId, session.companyId),
              eq(opportunity.sourceKey, source.key),
              isNull(opportunity.withdrawnAt),
              withinThisPassesTrades,
              noLongerPublished,
            ),
          )
          .returning({ id: opportunity.id });

        await tx
          .update(opportunitySource)
          .set({ lastAttemptedAt: retrievedAt, lastSucceededAt: retrievedAt, lastError: null })
          .where(eq(opportunitySource.id, source.id));

        outcomes.push({
          key: source.key,
          name: source.name,
          accessBasis: source.accessBasis,
          status: "ok",
          error: null,
          rowsRead: result.rowsRead,
          skipped: result.skipped,
          newCount: insertedCount,
          updatedCount,
          withdrawnCount: withdrawn.length,
        });
      }

      return {
        retrievedAt,
        sources: outcomes,
        newCount: outcomes.reduce((total, o) => total + o.newCount, 0),
        updatedCount: outcomes.reduce((total, o) => total + o.updatedCount, 0),
        withdrawnCount: outcomes.reduce((total, o) => total + o.withdrawnCount, 0),
      };
    },
    db,
  );
}

// --- reading (T088) ---------------------------------------------------------------

export interface OpportunityDecisionSummary {
  id: string;
  decision: OpportunityDecision;
  reason: string | null;
  decidedAt: Date;
  decidedBy: string;
  bidPackageId: string | null;
}

export interface OpportunityListRow {
  opportunity: Opportunity;
  /** The source's name as the registry records it, so every row can say where it came from (FR-038). */
  sourceName: string;
  accessBasis: string;
  decision: OpportunityDecisionSummary | null;
}

/** One source's standing state, read rather than retrieved — what the view shows between refreshes. */
export interface OpportunitySourceStatus {
  key: string;
  name: string;
  accessBasis: string;
  enabled: boolean;
  lastAttemptedAt: Date | null;
  lastSucceededAt: Date | null;
  lastError: string | null;
  /**
   * Whether this source publishes a county, taken from the ADAPTER rather
   * than from the row (FR-033d). A company whose service area is counties
   * alone passes the configuration gate — "states and/or counties" — and
   * against sources that publish none it then gets a permanently empty list
   * with no explanation, which is the outcome FR-033d exists to forbid. The
   * page says so beside the empty list, and says it from this.
   *
   * False for a source key with no adapter: an unregistered source publishes
   * nothing at all.
   */
  publishesCounty: boolean;
}

export interface OpportunityListing {
  configuration: OpportunityConfiguration;
  sources: OpportunitySourceStatus[];
  /**
   * FR-033b. The oldest successful retrieval across the enabled sources, not
   * the newest: a list is only as current as its stalest source, and printing
   * the newest would overstate how fresh the whole thing is. Null when nothing
   * has been retrieved yet.
   */
  lastRetrievedAt: Date | null;
  /** Matching, not withdrawn, and not declined. The list a contractor works from. */
  open: OpportunityListRow[];
  /** Every decision this company has recorded, newest first. Retained after the solicitation closes (FR-033a, FR-035). */
  history: OpportunityListRow[];
  /** How many of this company's stored solicitations the source has since withdrawn. */
  withdrawnCount: number;
  /**
   * How many solicitations this company currently HOLDS from its sources,
   * before the service-area filter — the difference between "nothing was
   * posted" and "nothing near you".
   *
   * Withdrawn rows are excluded. They were retrieved once and they are gone
   * now, and printing "0 matching, of 12 retrieved" beside a set that is
   * eight-twelfths tombstones would overstate what is actually out there.
   */
  retrievedCount: number;
}

/**
 * `listOpportunities` (contracts/api.md section 4) — filtered by the
 * company's trade classification and service area, always accompanied by
 * `retrieved_at`.
 *
 * A pure read: it never retrieves, never seeds and never writes. FR-033 is
 * explicit that retrieval is user-initiated, and a list that quietly fetched
 * on render would be a background schedule wearing a page's clothes.
 */
export async function listOpportunities(session: Session, db?: Database): Promise<OpportunityListing> {
  assertCanUseOpportunities(session, "listOpportunities");

  return withCompany(
    session.companyId,
    async (tx) => {
      const configuration = await readConfigurationInTx(tx, session.companyId);
      const sourceRows = await tx
        .select()
        .from(opportunitySource)
        .where(eq(opportunitySource.companyId, session.companyId))
        .orderBy(asc(opportunitySource.key));
      const sourceByKey = new Map(sourceRows.map((row) => [row.key, row]));

      const rows = await tx
        .select()
        .from(opportunity)
        .where(eq(opportunity.companyId, session.companyId))
        .orderBy(sql`${opportunity.dueAt} asc nulls last`, asc(opportunity.postedOn));

      const decisions = await tx
        .select()
        .from(opportunityDecision)
        .where(eq(opportunityDecision.companyId, session.companyId));
      const decisionByOpportunity = new Map(decisions.map((row) => [row.opportunityId, row]));

      const toListRow = (row: Opportunity): OpportunityListRow => {
        const source = sourceByKey.get(row.sourceKey);
        const decision = decisionByOpportunity.get(row.id);
        return {
          opportunity: row,
          // A source removed from the registry leaves its opportunities behind
          // (FR-033a); the key is still the truthful answer to "where did this
          // come from" when the row that named it is gone.
          sourceName: source?.name ?? row.sourceKey,
          accessBasis: source?.accessBasis ?? "",
          decision: decision
            ? {
                id: decision.id,
                decision: decision.decision,
                reason: decision.reason,
                decidedAt: decision.decidedAt,
                decidedBy: decision.decidedBy,
                bidPackageId: decision.bidPackageId,
              }
            : null,
        };
      };

      const open = rows
        .filter((row) => row.withdrawnAt === null)
        .filter((row) => matchesConfiguredWork(row, configuration))
        .filter((row) => decisionByOpportunity.get(row.id)?.decision !== "no_bid")
        .map(toListRow);

      const history = rows
        .filter((row) => decisionByOpportunity.has(row.id))
        .map(toListRow)
        .sort((a, b) => (b.decision?.decidedAt.getTime() ?? 0) - (a.decision?.decidedAt.getTime() ?? 0));

      const enabled = sourceRows.filter((row) => row.enabled);
      const succeeded = enabled.map((row) => row.lastSucceededAt);
      const lastRetrievedAt =
        enabled.length > 0 && succeeded.every((at): at is Date => at !== null)
          ? succeeded.reduce((oldest, at) => (at < oldest ? at : oldest))
          : null;

      return {
        configuration,
        // Every registry row, enabled or not: a source somebody switched off
        // is part of the answer to "why is this list short", and hiding it
        // would make the list look like the whole of what is available.
        sources: sourceRows.map(toSourceStatus),
        lastRetrievedAt,
        open,
        history,
        withdrawnCount: rows.filter((row) => row.withdrawnAt !== null).length,
        retrievedCount: rows.filter((row) => row.withdrawnAt === null).length,
      };
    },
    db,
  );
}

function toSourceStatus(row: OpportunitySource): OpportunitySourceStatus {
  return {
    key: row.key,
    name: row.name,
    accessBasis: row.accessBasis,
    enabled: row.enabled,
    lastAttemptedAt: row.lastAttemptedAt,
    lastSucceededAt: row.lastSucceededAt,
    lastError: row.lastError,
    // Derived from the approved list, not hard-coded: the day an adapter that
    // publishes counties is registered, the sentence on the page stops being
    // printed on its own.
    publishesCounty: approvedOpportunitySources().some((adapter) => adapter.key === row.key && adapter.publishesCounty),
  };
}

// --- decisions (T090) -------------------------------------------------------------

const recordDecisionSchema = z
  .object({
    opportunityId: z.string().uuid(),
    decision: z.enum(OPPORTUNITY_DECISIONS),
    reason: z.string().trim().min(1).nullish(),
  })
  .refine((value) => value.decision !== "no_bid" || Boolean(value.reason), {
    message: "A no-bid decision needs a reason — it is what the company reads back next quarter.",
    path: ["reason"],
  });
export type RecordOpportunityDecisionParams = z.input<typeof recordDecisionSchema>;

export interface RecordOpportunityDecisionResult {
  decisionId: string;
  /** Set on `pursue`. The package created from the solicitation, carrying its link and its deadline. */
  bidPackageId: string | null;
}

/**
 * `recordOpportunityDecision` (contracts/api.md section 4) — `pursue` creates
 * a bid package; `no_bid` requires a reason. Retained after close.
 *
 * THE PACKAGE IS CREATED THROUGH G1's MODULE (`createBidPackageInTx`), not by
 * an insert of our own. There is one bid package writer in this codebase and
 * a walker in ./refresh.test.ts that fails a second one, which is right: a
 * package written here would miss the role check, the audit row and every
 * CHECK the bidding module's own validation puts in front of the database.
 * Both writes share this transaction, because a package with no decision
 * behind it is an invitation nobody can explain and a `pursue` whose
 * `bid_package_id` points at nothing is a promise the surface cannot keep.
 *
 * THE AGENCY STANDS IN THE GENERAL CONTRACTOR'S PLACE. `bid_package` was
 * built for a sub bidding to a GC and its `general_contractor_name` is NOT
 * NULL; on a public solicitation the issuing agency is the party the bid goes
 * to, which is the same job that column does. `opportunity.agency` is NOT
 * NULL and non-empty by CHECK, so this can never produce a package with a
 * blank counterparty.
 *
 * TWO REFUSALS THAT LOOK LIKE PEDANTRY AND ARE NOT. A solicitation with no
 * published response deadline cannot become a package, because
 * `bid_package.due_at` is NOT NULL and the FR-028 sweep acts on it — a guessed
 * date would mark a package `missed` on a deadline nobody set. And a
 * withdrawn solicitation cannot be pursued, because there is nothing left to
 * bid; a `no_bid` on one is still accepted, since deciding not to chase
 * something is a fact worth keeping either way.
 */
export async function recordOpportunityDecision(
  session: Session,
  params: RecordOpportunityDecisionParams,
  db?: Database,
): Promise<RecordOpportunityDecisionResult> {
  assertCanUseOpportunities(session, "recordOpportunityDecision");
  const parsed = recordDecisionSchema.parse(params);

  return withCompany(
    session.companyId,
    async (tx) => {
      const [row] = await tx
        .select()
        .from(opportunity)
        .where(eq(opportunity.id, parsed.opportunityId))
        .limit(1)
        .for("update");
      if (!row) {
        throw new OpportunityDomainError(`Opportunity ${parsed.opportunityId} not found`, "not_found");
      }

      // The unique index on `opportunity_id` is the arbiter; this read is the
      // fast path that turns a constraint violation into a sentence naming
      // what was already decided and when.
      const [existing] = await tx
        .select()
        .from(opportunityDecision)
        .where(eq(opportunityDecision.opportunityId, parsed.opportunityId))
        .limit(1);
      if (existing) {
        throw new OpportunityDomainError(
          `"${row.title}" was already decided: ${existing.decision === "pursue" ? "pursued" : "no-bid"} on ` +
            `${existing.decidedAt.toISOString()}. A decision is a record of what the company chose, so it is not ` +
            "overwritten; record a new invitation by hand if the position has changed.",
          "already_decided",
        );
      }

      let bidPackageId: string | null = null;
      if (parsed.decision === "pursue") {
        if (row.withdrawnAt !== null) {
          throw new OpportunityDomainError(
            `"${row.title}" was withdrawn from ${row.sourceKey} (observed ${row.withdrawnObservedAt?.toISOString()}), ` +
              "so there is nothing left to bid. Record a no-bid decision if you want the reason kept.",
            "withdrawn",
          );
        }
        if (row.dueAt === null) {
          throw new OpportunityDomainError(
            `"${row.title}" was published with no response deadline, and a bid package needs the date AND time bids ` +
              "are due (FR-028) — the deadline sweep acts on it. Open the official notice, then record the " +
              "invitation by hand with the date the agency gives.",
            "no_due_date",
          );
        }
        ({ bidPackageId } = await createBidPackageInTx(tx, session, {
          generalContractorName: row.agency,
          projectName: row.title,
          dueAt: row.dueAt,
          officialUrl: row.officialUrl,
          opportunityId: row.id,
        }));
      }

      const [decisionRow] = await tx
        .insert(opportunityDecision)
        .values({
          companyId: session.companyId,
          opportunityId: row.id,
          decision: parsed.decision,
          reason: parsed.reason ?? null,
          decidedBy: session.userId,
          bidPackageId,
        })
        .returning({ id: opportunityDecision.id });

      await writeAudit(tx, {
        companyId: session.companyId,
        entityType: "opportunity_decision",
        entityId: decisionRow!.id,
        action: "recorded",
        actorUserId: session.userId,
        newValue: {
          opportunityId: row.id,
          decision: parsed.decision,
          reason: parsed.reason ?? null,
          bidPackageId,
          // The solicitation as it stood when the call was made. The row can
          // be withdrawn, re-posted or re-titled afterwards; what the company
          // decided about is this.
          title: row.title,
          agency: row.agency,
          officialUrl: row.officialUrl,
          sourceKey: row.sourceKey,
        },
      });

      return { decisionId: decisionRow!.id, bidPackageId };
    },
    db,
  );
}

export { OPPORTUNITY_DECISIONS };
export type { Opportunity, OpportunityDecision, OpportunitySource };
