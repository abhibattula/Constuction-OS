/**
 * ON-DEMAND RETRIEVAL (T087), and the three guarantees the tasks name:
 *
 *   T080 / SC-007 — every PRESENTED opportunity carries a non-empty official
 *   source link.
 *   T081 / FR-036 — an opportunity absent on a subsequent retrieval is marked
 *   withdrawn, not deleted, and its recorded decision survives.
 *   T082 — one source failing does not blank the list, and the failure is
 *   reported per source.
 *
 * On real Postgres (pglite, zero env vars) and with NO NETWORK: the fetch seam
 * is injected and answers with a federal-shaped extract built by
 * `src/test/opportunity-fixtures.ts`. Everything below it — the registry, the
 * origin check, the adapter, the CSV parser, the upsert, the withdrawal
 * marking — is the shipped code.
 */
import { readdirSync, readFileSync, statSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { opportunity, opportunityDecision, opportunitySource } from "@/db/schema/opportunity";
import { withCompany } from "@/db/tenancy";
import { federalOpportunityAdapter } from "@/integrations/opportunity-sources";
import {
  createOpportunityFixture,
  enableApprovedSources,
  federalExtract,
  FEDERAL_SOURCE_KEY,
  fetchFailing,
  fetchReturning,
  setOpportunityConfiguration,
  type OpportunityFixture,
} from "@/test/opportunity-fixtures";
import {
  listOpportunities,
  OpportunityDomainError,
  recordOpportunityDecision,
  refreshOpportunities,
} from "./index";

let fx: OpportunityFixture;

beforeAll(async () => {
  fx = await createOpportunityFixture("opportunity-refresh");
});

afterAll(async () => {
  await fx.close();
});

/** A fresh company per case, so one test's stored solicitations are never another's premise. */
async function scenario(
  slug: string,
  configuration?: Parameters<typeof createOpportunityFixture>[1],
  options?: Parameters<typeof createOpportunityFixture>[2],
) {
  const fixture = await createOpportunityFixture(slug, configuration, options);
  return fixture;
}

/**
 * The whole error chain as one string — drizzle wraps the driver's error in
 * `cause`, so the constraint's NAME is never in the top-level message. The
 * shape src/modules/bidding/lifecycle.test.ts uses, and for the same reason:
 * matching on "Failed query" would pass for any refusal at all.
 */
async function refusal(fn: () => Promise<unknown>): Promise<string> {
  try {
    await fn();
  } catch (error) {
    const parts: string[] = [];
    let current: unknown = error;
    while (current instanceof Error) {
      parts.push(current.message);
      current = current.cause;
    }
    return parts.join(" | ");
  }
  throw new Error("expected the database to refuse this write, and it did not");
}

/** The `OpportunityDomainError` a call must throw. Anything else fails loudly rather than passing quietly. */
async function domainRefusal(fn: () => Promise<unknown>): Promise<OpportunityDomainError> {
  try {
    await fn();
  } catch (error) {
    if (error instanceof OpportunityDomainError) return error;
    throw error;
  }
  throw new Error("expected an OpportunityDomainError and the call succeeded");
}

async function storedFor(fixture: OpportunityFixture) {
  return withCompany(
    fixture.companyId,
    (tx) => tx.select().from(opportunity).where(eq(opportunity.companyId, fixture.companyId)),
    fixture.testDb.db,
  );
}

describe("T087 — a refresh reads the registry, stores what came back, and says what it did", () => {
  it("seeds the approved sources onto a company that has none, carrying the basis on which access is permitted", async () => {
    const result = await refreshOpportunities(
      fx.owner,
      { fetchImpl: fetchReturning(federalExtract([{ noticeId: "n1" }])) },
      fx.testDb.db,
    );

    const rows = await withCompany(
      fx.companyId,
      (tx) => tx.select().from(opportunitySource).where(eq(opportunitySource.companyId, fx.companyId)),
      fx.testDb.db,
    );
    expect(rows.map((row) => row.key)).toEqual([FEDERAL_SOURCE_KEY]);
    // FR-037: the entry states the basis. Not a flag, a sentence.
    expect(rows[0]!.accessBasis).toContain("bulk extract");
    expect(rows[0]!.baseUrl.startsWith("https://sam.gov/")).toBe(true);
    expect(rows[0]!.enabled).toBe(true);
    // FR-033b: the pass dated itself, on the source, so a later page load can
    // still say when.
    expect(rows[0]!.lastSucceededAt?.getTime()).toBe(result.retrievedAt.getTime());
    expect(rows[0]!.lastError).toBeNull();

    expect(result.sources).toHaveLength(1);
    expect(result.sources[0]).toMatchObject({ key: FEDERAL_SOURCE_KEY, status: "ok", newCount: 1 });
  });

  it("seeds a source whose endpoint nobody has verified SWITCHED OFF, and retrieves nothing from it", async () => {
    // `federalOpportunityAdapter.defaultBaseUrl` is a documented default, not a
    // captured one -- its path, its keylessness and the spelling of every
    // column name come from the extract's published description, and this
    // environment has no network to check them with. Seeding that enabled makes
    // the first contractor who presses Refresh the experiment. So the row is
    // created off, and stays off until the launch gate in
    // docs/known-limitations.md has produced its four artefacts.
    const fixture = await scenario("opp-seeded-off", undefined, { enableSources: false });
    const extract = federalExtract([{ noticeId: "off-1" }]);

    const first = await refreshOpportunities(fixture.owner, { fetchImpl: fetchReturning(extract) }, fixture.testDb.db);
    const seeded = await withCompany(
      fixture.companyId,
      (tx) => tx.select().from(opportunitySource).where(eq(opportunitySource.companyId, fixture.companyId)),
      fixture.testDb.db,
    );
    expect(seeded.map((row) => row.key)).toEqual([FEDERAL_SOURCE_KEY]);
    expect(seeded[0]!.enabled, "an unverified endpoint must be seeded switched off").toBe(false);
    // ...and nothing was read from it, so no page can claim a retrieval.
    expect(first.sources).toEqual([]);
    expect(await storedFor(fixture)).toEqual([]);
    expect((await listOpportunities(fixture.owner, fixture.testDb.db)).lastRetrievedAt).toBeNull();

    // Switched on by an operator -- the step the launch gate ends with -- it
    // retrieves normally. The off switch is a default, not a disablement.
    await enableApprovedSources(fixture.companyId, fixture.testDb.db);
    const second = await refreshOpportunities(fixture.owner, { fetchImpl: fetchReturning(extract) }, fixture.testDb.db);
    expect(second.sources).toHaveLength(1);
    expect(second).toMatchObject({ newCount: 1 });
    await fixture.close();
  });

  it("counts a second pass over unchanged rows as neither new nor updated — a count that ticks up on every refresh says nothing", async () => {
    const fixture = await scenario("opp-idempotent");
    const extract = federalExtract([{ noticeId: "a" }, { noticeId: "b" }]);
    const first = await refreshOpportunities(fixture.owner, { fetchImpl: fetchReturning(extract) }, fixture.testDb.db);
    const second = await refreshOpportunities(fixture.owner, { fetchImpl: fetchReturning(extract) }, fixture.testDb.db);

    expect(first).toMatchObject({ newCount: 2, updatedCount: 0, withdrawnCount: 0 });
    expect(second).toMatchObject({ newCount: 0, updatedCount: 0, withdrawnCount: 0 });
    // ...and `retrieved_at` moved anyway, because it is the answer to "how
    // current is this", not a change log.
    const stored = await storedFor(fixture);
    for (const row of stored) expect(row.retrievedAt.getTime()).toBe(second.retrievedAt.getTime());
    await fixture.close();
  });

  it("counts a moved bid date as an update, which a structural comparison of two Date objects would not", async () => {
    const fixture = await scenario("opp-moved-deadline");
    await refreshOpportunities(
      fixture.owner,
      { fetchImpl: fetchReturning(federalExtract([{ noticeId: "c", deadline: "2026-09-15T14:00:00-05:00" }])) },
      fixture.testDb.db,
    );
    const moved = await refreshOpportunities(
      fixture.owner,
      { fetchImpl: fetchReturning(federalExtract([{ noticeId: "c", deadline: "2026-09-29T14:00:00-05:00" }])) },
      fixture.testDb.db,
    );

    expect(moved.updatedCount).toBe(1);
    const [row] = await storedFor(fixture);
    expect(row!.dueAt?.toISOString()).toBe("2026-09-29T19:00:00.000Z");
    await fixture.close();
  });

  it("refuses to retrieve for a company that has not said what it bids or where, naming both", async () => {
    const fixture = await scenario("opp-unconfigured", {
      tradeClassificationCodes: null,
      serviceAreaStates: null,
      serviceAreaCounties: null,
    });
    const error = await domainRefusal(() =>
      refreshOpportunities(fixture.owner, { fetchImpl: fetchReturning("") }, fixture.testDb.db),
    );

    expect(error.code).toBe("not_configured");
    expect(error.missing).toEqual(["trade_classification", "service_area"]);
    expect(error.message).toContain("trade classification");
    expect(error.message).toContain("service area");
    expect(error.message).toContain("238160");
    await fixture.close();
  });

  it("refuses `sales`, naming the roles that may", async () => {
    const error = await domainRefusal(() =>
      refreshOpportunities(fx.sales, { fetchImpl: fetchReturning("") }, fx.testDb.db),
    );
    expect(error.code).toBe("forbidden");
    expect(error.message).toContain("owner/office or estimator");
  });

  it("lets an estimator refresh — the role exists to prepare a number, and finding the work is part of that", async () => {
    const fixture = await scenario("opp-estimator");
    await expect(
      refreshOpportunities(
        fixture.estimator,
        { fetchImpl: fetchReturning(federalExtract([{ noticeId: "e1" }])) },
        fixture.testDb.db,
      ),
    ).resolves.toMatchObject({ newCount: 1 });
    await fixture.close();
  });

  it("does not retrieve from a source the company disabled", async () => {
    const fixture = await scenario("opp-disabled");
    await refreshOpportunities(
      fixture.owner,
      { fetchImpl: fetchReturning(federalExtract([{ noticeId: "d1" }])) },
      fixture.testDb.db,
    );
    await withCompany(
      fixture.companyId,
      (tx) =>
        tx
          .update(opportunitySource)
          .set({ enabled: false })
          .where(eq(opportunitySource.companyId, fixture.companyId)),
      fixture.testDb.db,
    );

    const after = await refreshOpportunities(
      fixture.owner,
      { fetchImpl: fetchReturning(federalExtract([{ noticeId: "d2" }])) },
      fixture.testDb.db,
    );
    expect(after.sources).toEqual([]);
    // And the disabled source's existing rows were NOT withdrawn: nobody
    // looked, so nobody can say they are gone.
    const stored = await storedFor(fixture);
    expect(stored.map((row) => row.externalId)).toEqual(["d1"]);
    expect(stored[0]!.withdrawnAt).toBeNull();
    await fixture.close();
  });
});

// --- T080 / SC-007 ------------------------------------------------------------------

describe("T080 / SC-007 — every presented opportunity carries a non-empty official source link", () => {
  it("stores a link on every row, and drops the notice that had none rather than presenting it", async () => {
    const fixture = await scenario("opp-links");
    const result = await refreshOpportunities(
      fixture.owner,
      {
        fetchImpl: fetchReturning(
          federalExtract([
            { noticeId: "with-link" },
            { noticeId: "no-link", link: null },
            { noticeId: "also-with-link" },
          ]),
        ),
      },
      fixture.testDb.db,
    );

    expect(result.sources[0]!.skipped).toMatchObject({ no_official_link: 1 });
    const listing = await listOpportunities(fixture.owner, fixture.testDb.db);
    expect(listing.open).toHaveLength(2);
    // The assertion T080 is actually about, over what is PRESENTED.
    for (const row of listing.open) {
      expect(row.opportunity.officialUrl.trim().length).toBeGreaterThan(0);
      expect(row.opportunity.officialUrl.startsWith("https://")).toBe(true);
    }
    expect(listing.open.map((row) => row.opportunity.externalId).sort()).toEqual(["also-with-link", "with-link"]);
    await fixture.close();
  });

  it("the database refuses a linkless opportunity outright, so no future writer can present one", async () => {
    const fixture = await scenario("opp-link-check");
    const insertWithUrl = (externalId: string, officialUrl: string) =>
      withCompany(
        fixture.companyId,
        (tx) =>
          tx.insert(opportunity).values({
            companyId: fixture.companyId,
            sourceKey: FEDERAL_SOURCE_KEY,
            externalId,
            title: "Roof replacement",
            agency: "DEPT OF DEFENSE",
            officialUrl,
          }),
        fixture.testDb.db,
      );

    expect(await refusal(() => insertWithUrl("hand-written", ""))).toMatch(/opportunity_official_url_check/);
    // ...and not merely non-empty: it has to be a link somebody can follow.
    expect(await refusal(() => insertWithUrl("hand-written-2", "ask Dave"))).toMatch(
      /opportunity_official_url_check/,
    );
    // The same insert with a real link goes in, so the two refusals above are
    // about the URL and not about something else in the row.
    await expect(insertWithUrl("hand-written-3", "https://sam.gov/opp/x/view")).resolves.toBeDefined();
    await fixture.close();
  });

  it("the database refuses an EMPTIED service-area list, which is not the same fact as an unset one", async () => {
    // Migration 0055's whole subject. `array_length('{}', 1)` is NULL, `NULL > 0`
    // is NULL, and a CHECK PASSES on NULL -- so the predicate these three columns
    // shipped with in 0053 accepted the empty array it was written to refuse, and
    // nothing in this suite was inserting one to notice. `cardinality('{}')` is 0.
    //
    // The distinction is load-bearing: NULL means NOT CONFIGURED and the
    // opportunities view says which setting to fill in (FR-033d), while `{}`
    // would mean a list somebody emptied and would read as "matches nothing,
    // with no explanation" -- the exact outcome that requirement forbids.
    const fixture = await scenario("opp-empty-array");
    for (const column of ["service_area_states", "service_area_counties", "trade_classification_codes"]) {
      expect(
        await refusal(() =>
          withCompany(
            fixture.companyId,
            (tx) => tx.execute(sql.raw(`update "company" set "${column}" = '{}' where "id" = '${fixture.companyId}'`)),
            fixture.testDb.db,
          ),
        ),
        column,
      ).toMatch(new RegExp(`company_${column}_check`));
    }

    // ...and NULL still goes in, because "not configured" has to remain
    // expressible: it is the state FR-033d's whole prompt hangs off.
    await expect(
      setOpportunityConfiguration(fixture, { serviceAreaStates: null, tradeClassificationCodes: null }),
    ).resolves.toBeUndefined();
    const listing = await listOpportunities(fixture.owner, fixture.testDb.db);
    expect(listing.configuration.missing).toEqual(["trade_classification", "service_area"]);
    await fixture.close();
  });

  it("names the source on every presented row, because FR-038 says the origin is stated and not implied", async () => {
    const fixture = await scenario("opp-source-named");
    await refreshOpportunities(
      fixture.owner,
      { fetchImpl: fetchReturning(federalExtract([{ noticeId: "s1" }])) },
      fixture.testDb.db,
    );
    const listing = await listOpportunities(fixture.owner, fixture.testDb.db);
    expect(listing.open[0]!.sourceName).toContain("SAM.gov");
    expect(listing.open[0]!.accessBasis).toContain("bulk extract");
    await fixture.close();
  });
});

// --- T081 / FR-036 ------------------------------------------------------------------

describe("T081 / FR-036 — absent on a later retrieval is WITHDRAWN, never deleted, and the decision survives", () => {
  it("marks the vanished solicitation withdrawn, dates it, keeps the row, and keeps the no-bid recorded against it", async () => {
    const fixture = await scenario("opp-withdrawn");
    await refreshOpportunities(
      fixture.owner,
      { fetchImpl: fetchReturning(federalExtract([{ noticeId: "stays" }, { noticeId: "vanishes" }])) },
      fixture.testDb.db,
    );

    const [vanishing] = await withCompany(
      fixture.companyId,
      (tx) => tx.select().from(opportunity).where(eq(opportunity.externalId, "vanishes")),
      fixture.testDb.db,
    );
    await recordOpportunityDecision(
      fixture.owner,
      { opportunityId: vanishing!.id, decision: "no_bid", reason: "Crew is booked through October." },
      fixture.testDb.db,
    );

    const second = await refreshOpportunities(
      fixture.owner,
      { fetchImpl: fetchReturning(federalExtract([{ noticeId: "stays" }])) },
      fixture.testDb.db,
    );

    expect(second.withdrawnCount).toBe(1);
    const stored = await storedFor(fixture);
    // NOT DELETED. Both rows are still here.
    expect(stored.map((row) => row.externalId).sort()).toEqual(["stays", "vanishes"]);

    const gone = stored.find((row) => row.externalId === "vanishes")!;
    expect(gone.withdrawnAt).not.toBeNull();
    // FR-036: "MUST show when that was observed" — the retrieval that saw it
    // missing, not merely when the row was touched.
    expect(gone.withdrawnObservedAt?.getTime()).toBe(second.retrievedAt.getTime());
    expect(stored.find((row) => row.externalId === "stays")!.withdrawnAt).toBeNull();

    // ...and the decision is still there, still readable, still reasoned.
    const decisions = await withCompany(
      fixture.companyId,
      (tx) => tx.select().from(opportunityDecision).where(eq(opportunityDecision.opportunityId, gone.id)),
      fixture.testDb.db,
    );
    expect(decisions).toHaveLength(1);
    expect(decisions[0]!.reason).toBe("Crew is booked through October.");

    // FR-033a: it is reviewable afterwards, from the surface, not only from
    // the table.
    const listing = await listOpportunities(fixture.owner, fixture.testDb.db);
    expect(listing.withdrawnCount).toBe(1);
    // "Of N retrieved" counts what is still out there. Both rows are kept, and
    // one of them is a tombstone; counting it would overstate what a contractor
    // could still bid.
    expect(listing.retrievedCount).toBe(1);
    expect(listing.history.map((row) => row.opportunity.externalId)).toEqual(["vanishes"]);
    expect(listing.open.map((row) => row.opportunity.externalId)).toEqual(["stays"]);
    await fixture.close();
  });

  it("lifts the withdrawal when a re-posted solicitation comes back, rather than leaving a permanent tombstone", async () => {
    const fixture = await scenario("opp-reposted");
    const both = federalExtract([{ noticeId: "p" }, { noticeId: "q" }]);
    await refreshOpportunities(fixture.owner, { fetchImpl: fetchReturning(both) }, fixture.testDb.db);
    await refreshOpportunities(
      fixture.owner,
      { fetchImpl: fetchReturning(federalExtract([{ noticeId: "p" }])) },
      fixture.testDb.db,
    );
    const back = await refreshOpportunities(fixture.owner, { fetchImpl: fetchReturning(both) }, fixture.testDb.db);

    expect(back.updatedCount).toBe(1);
    const stored = await storedFor(fixture);
    for (const row of stored) {
      expect(row.withdrawnAt, `${row.externalId} is back`).toBeNull();
      expect(row.withdrawnObservedAt).toBeNull();
    }
    await fixture.close();
  });

  it("withdraws everything on a source that published nothing at all — an empty pass is still a pass", async () => {
    const fixture = await scenario("opp-empty-pass");
    await refreshOpportunities(
      fixture.owner,
      { fetchImpl: fetchReturning(federalExtract([{ noticeId: "only" }])) },
      fixture.testDb.db,
    );
    const empty = await refreshOpportunities(
      fixture.owner,
      { fetchImpl: fetchReturning(federalExtract([])) },
      fixture.testDb.db,
    );
    expect(empty.withdrawnCount).toBe(1);
    expect((await storedFor(fixture))[0]!.withdrawnAt).not.toBeNull();
    await fixture.close();
  });

  it("does not withdraw twice: a second pass leaves the withdrawal's original date alone", async () => {
    const fixture = await scenario("opp-withdraw-once");
    await refreshOpportunities(
      fixture.owner,
      { fetchImpl: fetchReturning(federalExtract([{ noticeId: "z" }])) },
      fixture.testDb.db,
    );
    const first = await refreshOpportunities(
      fixture.owner,
      { fetchImpl: fetchReturning(federalExtract([])) },
      fixture.testDb.db,
    );
    await refreshOpportunities(fixture.owner, { fetchImpl: fetchReturning(federalExtract([])) }, fixture.testDb.db);

    const [row] = await storedFor(fixture);
    // "Observed gone at" is a fact about the FIRST pass that saw it missing.
    // Re-stamping it on every later refresh would move a date backwards in
    // meaning while moving it forwards in value.
    expect(row!.withdrawnObservedAt?.getTime()).toBe(first.retrievedAt.getTime());
    await fixture.close();
  });
});

// --- T082 ----------------------------------------------------------------------------

describe("T082 — one source failing does not blank the list, and the failure is reported per source", () => {
  it("keeps everything already stored, reports the failure against that source, and withdraws nothing", async () => {
    const fixture = await scenario("opp-source-down");
    await refreshOpportunities(
      fixture.owner,
      { fetchImpl: fetchReturning(federalExtract([{ noticeId: "held" }, { noticeId: "also-held" }])) },
      fixture.testDb.db,
    );

    const failed = await refreshOpportunities(
      fixture.owner,
      { fetchImpl: fetchFailing("socket hang up") },
      fixture.testDb.db,
    );

    expect(failed.sources).toHaveLength(1);
    expect(failed.sources[0]).toMatchObject({ key: FEDERAL_SOURCE_KEY, status: "failed" });
    expect(failed.sources[0]!.error).toContain("socket hang up");
    // THE PART THAT MATTERS. A source that did not answer is not evidence that
    // forty solicitations were withdrawn this morning.
    expect(failed.withdrawnCount).toBe(0);

    const listing = await listOpportunities(fixture.owner, fixture.testDb.db);
    expect(listing.open.map((row) => row.opportunity.externalId).sort()).toEqual(["also-held", "held"]);
    for (const row of await storedFor(fixture)) expect(row.withdrawnAt).toBeNull();
    await fixture.close();
  });

  it("records the failure durably, so the NEXT page load still says which source is down and since when", async () => {
    const fixture = await scenario("opp-failure-durable");
    const at = await refreshOpportunities(
      fixture.owner,
      { fetchImpl: fetchFailing("503 from the extract") },
      fixture.testDb.db,
    );

    const listing = await listOpportunities(fixture.owner, fixture.testDb.db);
    const source = listing.sources.find((row) => row.key === FEDERAL_SOURCE_KEY)!;
    expect(source.lastError).toContain("503");
    expect(source.lastAttemptedAt?.getTime()).toBe(at.retrievedAt.getTime());
    expect(source.lastSucceededAt).toBeNull();
    // And a list whose only source has never succeeded does not claim a
    // retrieval time (FR-033b).
    expect(listing.lastRetrievedAt).toBeNull();
    await fixture.close();
  });

  it("clears the recorded failure on the next success, because it describes the LAST attempt", async () => {
    const fixture = await scenario("opp-failure-cleared");
    await refreshOpportunities(fixture.owner, { fetchImpl: fetchFailing("down") }, fixture.testDb.db);
    const ok = await refreshOpportunities(
      fixture.owner,
      { fetchImpl: fetchReturning(federalExtract([{ noticeId: "r" }])) },
      fixture.testDb.db,
    );

    const listing = await listOpportunities(fixture.owner, fixture.testDb.db);
    const source = listing.sources[0]!;
    expect(source.lastError).toBeNull();
    expect(source.lastSucceededAt?.getTime()).toBe(ok.retrievedAt.getTime());
    expect(listing.lastRetrievedAt?.getTime()).toBe(ok.retrievedAt.getTime());
    await fixture.close();
  });

  it("isolates per source: an unregistered row fails alone while the approved one stores normally", async () => {
    const fixture = await scenario("opp-two-sources");
    // A registry row for a key with no adapter — which is what a source
    // absent from the approved list looks like from the database side.
    await withCompany(
      fixture.companyId,
      (tx) =>
        tx.insert(opportunitySource).values({
          companyId: fixture.companyId,
          key: "a_private_bid_network",
          name: "Somebody's bid board",
          accessBasis: "typed in by hand, which is not an approval",
          baseUrl: "https://example.com/feed",
          enabled: true,
        }),
      fixture.testDb.db,
    );

    const result = await refreshOpportunities(
      fixture.owner,
      { fetchImpl: fetchReturning(federalExtract([{ noticeId: "ok1" }])) },
      fixture.testDb.db,
    );

    const byKey = Object.fromEntries(result.sources.map((source) => [source.key, source]));
    expect(byKey.a_private_bid_network).toMatchObject({ status: "failed" });
    expect(byKey.a_private_bid_network!.error).toContain("FR-037");
    // The approved source is entirely unaffected — which is the whole claim.
    expect(byKey[FEDERAL_SOURCE_KEY]).toMatchObject({ status: "ok", newCount: 1 });
    expect((await listOpportunities(fixture.owner, fixture.testDb.db)).open).toHaveLength(1);
    await fixture.close();
  });

  it("reports what a source published and what was filtered out, so an empty list is never unexplained", async () => {
    const fixture = await scenario("opp-counts");
    const result = await refreshOpportunities(
      fixture.owner,
      {
        fetchImpl: fetchReturning(
          federalExtract([
            { noticeId: "roof" },
            { noticeId: "hangar", naics: "236220" },
            { noticeId: "archived", active: "No" },
          ]),
        ),
      },
      fixture.testDb.db,
    );

    expect(result.sources[0]).toMatchObject({ rowsRead: 3, newCount: 1 });
    expect(result.sources[0]!.skipped).toEqual({ other_trade: 1, not_active: 1 });
    await fixture.close();
  });
});

// --- how current the list actually is ------------------------------------------------

describe("FR-033b — a list is only as current as its stalest source", () => {
  it("reports the OLDEST successful retrieval across the enabled sources, not the newest", async () => {
    const fixture = await scenario("opp-oldest-wins");
    await refreshOpportunities(
      fixture.owner,
      { fetchImpl: fetchReturning(federalExtract([{ noticeId: "s" }])) },
      fixture.testDb.db,
    );
    // A second enabled source, last read a week ago. Printing the NEWEST would
    // tell a contractor the whole list is minutes old when half of it is a
    // week old, which is precisely the misleading FR-033b names.
    const stale = new Date("2026-08-13T09:00:00.000Z");
    await withCompany(
      fixture.companyId,
      (tx) =>
        tx.insert(opportunitySource).values({
          companyId: fixture.companyId,
          key: "second_public_source",
          name: "A second public source",
          accessBasis: "public open-data portal",
          baseUrl: "https://example.gov/feed.csv",
          enabled: true,
          lastAttemptedAt: stale,
          lastSucceededAt: stale,
        }),
      fixture.testDb.db,
    );

    const listing = await listOpportunities(fixture.owner, fixture.testDb.db);
    expect(listing.lastRetrievedAt?.toISOString()).toBe(stale.toISOString());
    await fixture.close();
  });

  it("claims no retrieval time at all while an enabled source has never succeeded", async () => {
    const fixture = await scenario("opp-never-succeeded");
    await refreshOpportunities(
      fixture.owner,
      { fetchImpl: fetchReturning(federalExtract([{ noticeId: "s" }])) },
      fixture.testDb.db,
    );
    await withCompany(
      fixture.companyId,
      (tx) =>
        tx.insert(opportunitySource).values({
          companyId: fixture.companyId,
          key: "never_worked",
          name: "A source that has never answered",
          accessBasis: "public open-data portal",
          baseUrl: "https://example.gov/feed.csv",
          enabled: true,
        }),
      fixture.testDb.db,
    );
    expect((await listOpportunities(fixture.owner, fixture.testDb.db)).lastRetrievedAt).toBeNull();
    await fixture.close();
  });

  it("ignores a DISABLED source's staleness, because nobody is claiming it is being read", async () => {
    const fixture = await scenario("opp-disabled-staleness");
    const at = await refreshOpportunities(
      fixture.owner,
      { fetchImpl: fetchReturning(federalExtract([{ noticeId: "s" }])) },
      fixture.testDb.db,
    );
    await withCompany(
      fixture.companyId,
      (tx) =>
        tx.insert(opportunitySource).values({
          companyId: fixture.companyId,
          key: "switched_off",
          name: "A source switched off",
          accessBasis: "public open-data portal",
          baseUrl: "https://example.gov/feed.csv",
          enabled: false,
        }),
      fixture.testDb.db,
    );

    const listing = await listOpportunities(fixture.owner, fixture.testDb.db);
    expect(listing.lastRetrievedAt?.getTime()).toBe(at.retrievedAt.getTime());
    // ...and it is still LISTED, because a source somebody switched off is
    // part of the answer to "why is this list short".
    expect(listing.sources.map((source) => source.key)).toContain("switched_off");
    await fixture.close();
  });
});

// --- the service-area filter is presentation, and why -------------------------------

describe("geography is applied on the way to the screen, and FR-036 is why", () => {
  it("stores work outside the service area and simply does not present it", async () => {
    const fixture = await scenario("opp-geography");
    await refreshOpportunities(
      fixture.owner,
      { fetchImpl: fetchReturning(federalExtract([{ noticeId: "tx" }, { noticeId: "ca", state: "CA" }])) },
      fixture.testDb.db,
    );

    const listing = await listOpportunities(fixture.owner, fixture.testDb.db);
    expect(listing.open.map((row) => row.opportunity.externalId)).toEqual(["tx"]);
    // Both are stored. The count is what lets the surface say "two retrieved,
    // one near you" rather than showing one and implying that is all there is.
    expect(listing.retrievedCount).toBe(2);
    await fixture.close();
  });

  it("shows work in a newly added state immediately, without another refresh", async () => {
    const fixture = await scenario("opp-widened");
    await refreshOpportunities(
      fixture.owner,
      { fetchImpl: fetchReturning(federalExtract([{ noticeId: "tx" }, { noticeId: "ca", state: "CA" }])) },
      fixture.testDb.db,
    );
    await setOpportunityConfiguration(fixture, { serviceAreaStates: ["TX", "CA"] });

    const listing = await listOpportunities(fixture.owner, fixture.testDb.db);
    expect(listing.open.map((row) => row.opportunity.externalId).sort()).toEqual(["ca", "tx"]);
    await fixture.close();
  });

  it("NARROWING the service area withdraws nothing — a settings change is not a claim about the source", async () => {
    const fixture = await scenario("opp-narrowed", { serviceAreaStates: ["TX", "CA"] });
    const extract = federalExtract([{ noticeId: "tx" }, { noticeId: "ca", state: "CA" }]);
    await refreshOpportunities(fixture.owner, { fetchImpl: fetchReturning(extract) }, fixture.testDb.db);
    await setOpportunityConfiguration(fixture, { serviceAreaStates: ["TX"] });
    const after = await refreshOpportunities(fixture.owner, { fetchImpl: fetchReturning(extract) }, fixture.testDb.db);

    // This is the defect a store-time geography filter would produce: the
    // California notice would be absent from the pass, and FR-036 would call
    // it withdrawn — a statement about the agency, made because a contractor
    // edited a settings page.
    expect(after.withdrawnCount).toBe(0);
    for (const row of await storedFor(fixture)) expect(row.withdrawnAt).toBeNull();
    await fixture.close();
  });

  it("NARROWING the trade classification withdraws nothing either, for the identical reason", async () => {
    // The argument above was made for geography and not applied to trade, and
    // the trade filter runs at RETRIEVAL: a pass under the new classification
    // never asks about the rows stored under the old one, and the sweep then
    // called every one of them withdrawn. A contractor who fixed a typo in
    // their NAICS code was told two agencies had pulled their solicitations,
    // with the rows stamped Withdrawn, `pursue` refusing them by name, and the
    // tombstone surviving until another pass re-listed them.
    const fixture = await scenario("opp-trade-narrowed", { tradeClassificationCodes: ["238160", "238170"] });
    const extract = federalExtract([
      { noticeId: "roof-1", naics: "238160" },
      { noticeId: "side-1", naics: "238170" },
    ]);
    const first = await refreshOpportunities(fixture.owner, { fetchImpl: fetchReturning(extract) }, fixture.testDb.db);
    expect(first).toMatchObject({ newCount: 2 });

    await setOpportunityConfiguration(fixture, { tradeClassificationCodes: ["238160"] });
    const after = await refreshOpportunities(fixture.owner, { fetchImpl: fetchReturning(extract) }, fixture.testDb.db);

    expect(after.withdrawnCount, "a settings edit is not evidence that an agency withdrew anything").toBe(0);
    for (const row of await storedFor(fixture)) expect(row.withdrawnAt).toBeNull();
    const listing = await listOpportunities(fixture.owner, fixture.testDb.db);
    expect(listing.withdrawnCount).toBe(0);
    // The siding notice is simply no longer matched — which is the truthful
    // account of a company that stopped bidding siding.
    expect(listing.open.map((row) => row.opportunity.externalId)).toEqual(["roof-1"]);
    expect(listing.retrievedCount).toBe(2);
    await fixture.close();
  });

  it("still withdraws a solicitation that vanished from INSIDE the trade the pass asked about", async () => {
    // The other half of the clause above: narrowing the sweep to the codes this
    // pass asked for must not turn FR-036 off. A notice inside the current
    // classification that stops being published is still withdrawn.
    const fixture = await scenario("opp-trade-narrowed-still-withdraws", {
      tradeClassificationCodes: ["238160", "238170"],
    });
    await refreshOpportunities(
      fixture.owner,
      {
        fetchImpl: fetchReturning(
          federalExtract([
            { noticeId: "roof-1", naics: "238160" },
            { noticeId: "roof-2", naics: "238160" },
            { noticeId: "side-1", naics: "238170" },
          ]),
        ),
      },
      fixture.testDb.db,
    );
    await setOpportunityConfiguration(fixture, { tradeClassificationCodes: ["238160"] });
    const after = await refreshOpportunities(
      fixture.owner,
      { fetchImpl: fetchReturning(federalExtract([{ noticeId: "roof-1", naics: "238160" }])) },
      fixture.testDb.db,
    );

    expect(after.withdrawnCount).toBe(1);
    const stored = new Map((await storedFor(fixture)).map((row) => [row.externalId, row]));
    expect(stored.get("roof-2")!.withdrawnAt).not.toBeNull();
    expect(stored.get("side-1")!.withdrawnAt, "nobody asked about siding this pass").toBeNull();
    await fixture.close();
  });

  it("takes publishesCounty from the ADAPTER, so the page's county sentence is derived and not hard-coded", async () => {
    // The opportunities page prints "your service area is counties only" from
    // this flag, and the page's own test stubs `listOpportunities` — so the
    // derivation itself had no coverage at all, and hard-coding it `true` (in
    // which case the sentence never prints for anybody) survived every subset.
    const fixture = await scenario("opp-publishes-county");
    await refreshOpportunities(
      fixture.owner,
      { fetchImpl: fetchReturning(federalExtract([{ noticeId: "pc-1" }])) },
      fixture.testDb.db,
    );

    const listing = await listOpportunities(fixture.owner, fixture.testDb.db);
    const federal = listing.sources.find((row) => row.key === FEDERAL_SOURCE_KEY)!;
    // Compared against the ADAPTER rather than against a literal: the day a
    // source that publishes counties is registered, this stays true and the
    // sentence stops printing itself without anybody remembering to delete it.
    expect(federal.publishesCounty).toBe(federalOpportunityAdapter.publishesCounty);
    expect(federalOpportunityAdapter.publishesCounty, "the federal extract publishes a city and a state").toBe(false);

    // A registry row whose key has no adapter publishes nothing at all —
    // an unregistered source is unreachable, so it cannot publish a county.
    await withCompany(
      fixture.companyId,
      (tx) =>
        tx.insert(opportunitySource).values({
          companyId: fixture.companyId,
          key: "retired_state_portal",
          name: "A source that is no longer registered",
          accessBasis: "Recorded before the adapter was removed from the approved list in code.",
          baseUrl: "https://example.gov/extract.csv",
          enabled: false,
        }),
      fixture.testDb.db,
    );
    const after = await listOpportunities(fixture.owner, fixture.testDb.db);
    expect(after.sources.find((row) => row.key === "retired_state_portal")!.publishesCounty).toBe(false);
    await fixture.close();
  });

  it("withdraws a stored row that has no trade code at all, which SQL `IN` could never see", async () => {
    // `NULL IN ('238160')` is NULL, never TRUE. The clause that narrows this
    // sweep to the trades a pass asked about therefore made a row with a null
    // `naics_code` invisible to it FOR EVER: nothing could ever withdraw it.
    // Not reachable through today's adapter -- it drops a notice with no code
    // before storing one -- but the entire argument for narrowing the sweep is
    // that it stays correct for the NEXT adapter, and the next adapter is
    // exactly the one that publishes a solicitation with no trade code.
    const fixture = await scenario("opp-null-naics");
    await refreshOpportunities(
      fixture.owner,
      { fetchImpl: fetchReturning(federalExtract([{ noticeId: "coded-1", naics: "238160" }])) },
      fixture.testDb.db,
    );
    await withCompany(
      fixture.companyId,
      (tx) =>
        tx.insert(opportunity).values({
          companyId: fixture.companyId,
          sourceKey: FEDERAL_SOURCE_KEY,
          externalId: "uncoded-1",
          title: "Roof replacement, no trade code published",
          agency: "DEPT OF DEFENSE",
          naicsCode: null,
          officialUrl: "https://sam.gov/opp/uncoded-1/view",
          retrievedAt: new Date(),
        }),
      fixture.testDb.db,
    );
    // Non-vacuity: the row is really there, and really has no code.
    const before = new Map((await storedFor(fixture)).map((row) => [row.externalId, row]));
    expect(before.get("uncoded-1")!.naicsCode, "the subject must have no trade code").toBeNull();
    expect(before.get("uncoded-1")!.withdrawnAt).toBeNull();

    // A pass that publishes nothing. Both rows are gone from the source.
    const after = await refreshOpportunities(
      fixture.owner,
      { fetchImpl: fetchReturning(federalExtract([])) },
      fixture.testDb.db,
    );

    expect(after.withdrawnCount, "the coded row and the uncoded one").toBe(2);
    const stored = new Map((await storedFor(fixture)).map((row) => [row.externalId, row]));
    expect(stored.get("coded-1")!.withdrawnAt).not.toBeNull();
    expect(
      stored.get("uncoded-1")!.withdrawnAt,
      "a row with no trade code was invisible to the sweep, so nothing could ever withdraw it",
    ).not.toBeNull();
    await fixture.close();
  });

  it("prints publishesCounty from whatever the adapter says, not from the one value it happens to have", async () => {
    // The case above compares `false` against `false`, which a hard-coded
    // `false` satisfies exactly as well as the derivation does -- and the
    // failure this guard exists to prevent is the mirror image: the day a
    // county-publishing source is registered, a hard-coded `false` keeps
    // printing "your service area is counties only" at companies for whom it
    // is no longer true. Proving derivation needs the OTHER value in the
    // frame, so the adapter is flipped and the status has to follow it.
    const fixture = await scenario("opp-publishes-county-derived");
    await refreshOpportunities(
      fixture.owner,
      { fetchImpl: fetchReturning(federalExtract([{ noticeId: "pcd-1" }])) },
      fixture.testDb.db,
    );

    const asShipped = await listOpportunities(fixture.owner, fixture.testDb.db);
    expect(asShipped.sources.find((row) => row.key === FEDERAL_SOURCE_KEY)!.publishesCounty).toBe(false);

    const shipped = federalOpportunityAdapter.publishesCounty;
    try {
      Object.assign(federalOpportunityAdapter, { publishesCounty: true });
      const flipped = await listOpportunities(fixture.owner, fixture.testDb.db);
      expect(
        flipped.sources.find((row) => row.key === FEDERAL_SOURCE_KEY)!.publishesCounty,
        "the status did not follow the adapter, so it is a literal wearing a derivation's clothes",
      ).toBe(true);
    } finally {
      Object.assign(federalOpportunityAdapter, { publishesCounty: shipped });
    }
    // ...and the adapter is left exactly as it was found.
    expect(federalOpportunityAdapter.publishesCounty).toBe(false);
    await fixture.close();
  });

  it("matches a county only with its state prefix, because Washington County is in thirty states", async () => {
    const fixture = await scenario("opp-county", {
      serviceAreaStates: null,
      serviceAreaCounties: ["TX:Bell"],
    });
    await refreshOpportunities(
      fixture.owner,
      { fetchImpl: fetchReturning(federalExtract([{ noticeId: "tx" }])) },
      fixture.testDb.db,
    );

    // The federal extract publishes no county, so a county-only service area
    // matches nothing from it. That is a real limitation of the source and the
    // settings surface says so rather than leaving it to be discovered.
    const listing = await listOpportunities(fixture.owner, fixture.testDb.db);
    expect(listing.configuration.configured).toBe(true);
    expect(listing.open).toEqual([]);
    expect(listing.retrievedCount).toBe(1);

    // ...and a source that DOES publish counties matches on the prefixed form.
    await withCompany(
      fixture.companyId,
      (tx) =>
        tx
          .update(opportunity)
          .set({ placeOfPerformanceCounty: "TX:Bell" })
          .where(eq(opportunity.companyId, fixture.companyId)),
      fixture.testDb.db,
    );
    expect((await listOpportunities(fixture.owner, fixture.testDb.db)).open).toHaveLength(1);
    await fixture.close();
  });
});

// --- tenant isolation, driven rather than read off a policy name ----------------------

describe("one company's opportunities are its own", () => {
  it("a second tenant's refresh neither sees nor withdraws the first's rows", async () => {
    const a = await scenario("opp-tenant-a");
    const b = await createOpportunityFixture("opp-tenant-b");
    await refreshOpportunities(
      a.owner,
      { fetchImpl: fetchReturning(federalExtract([{ noticeId: "shared-notice" }])) },
      a.testDb.db,
    );
    await refreshOpportunities(b.owner, { fetchImpl: fetchReturning(federalExtract([])) }, b.testDb.db);

    expect((await storedFor(a))[0]!.withdrawnAt).toBeNull();
    expect(await storedFor(b)).toEqual([]);
    expect((await listOpportunities(b.owner, b.testDb.db)).open).toEqual([]);
    await a.close();
    await b.close();
  });
});

// --- the watched seams ---------------------------------------------------------------

const SRC = fileURLToPath(new URL("../../", import.meta.url));

function sourceFiles(dir: string, acc: string[] = []): string[] {
  for (const entry of readdirSync(dir)) {
    const full = `${dir}${entry}`;
    if (statSync(full).isDirectory()) {
      sourceFiles(`${full}/`, acc);
      continue;
    }
    // Every extension a runtime executes, not `.tsx?`: a second writer saved
    // as `.mjs` was invisible to a walk that kept only TypeScript.
    if (!/\.[cm]?[jt]sx?$/.test(entry) || /\.test\.tsx?$/.test(entry)) continue;
    acc.push(full);
  }
  return acc;
}

function mentionsOf(pattern: RegExp): Record<string, number> {
  const found: Record<string, number> = {};
  for (const full of sourceFiles(SRC)) {
    const matches = readFileSync(full, "utf8").match(pattern);
    if (matches) found[full.slice(SRC.length).replaceAll("\\", "/")] = matches.length;
  }
  return found;
}

describe("the two doors this group opened are watched, not merely documented", () => {
  it("walks a tree with files in it, so an empty walk cannot pass both cases below", () => {
    expect(sourceFiles(SRC).length).toBeGreaterThan(150);
  });

  /**
   * `createBidPackageInTx` is exported so a pursue decision and the package it
   * produces commit together. It is a narrower door than
   * `transitionBidPackageInTx` — everything it writes is an `invited` package
   * with an audit row — but "narrower" is not "safe", and this codebase's
   * answer to an exported writer is a walker rather than a comment.
   */
  it("nothing outside the bidding and opportunity modules creates a bid package inside a transaction", () => {
    expect(
      mentionsOf(/createBidPackageInTx/g),
      "a new caller of the transaction-scoped package writer appeared. There is ONE bid package writer in this " +
        "codebase and G1 built it; a second creation path skips the role check, the schema validation and the " +
        "audit row. Go through `createBidPackage`, or make the new path do what the module does.",
    ).toEqual({
      "modules/bidding/index.ts": 2,
      "modules/opportunity/index.ts": 3,
    });
  });

  /**
   * ...and the same claim about the OPERATION rather than the identifier.
   *
   * The walker above enumerates mentions of a NAME, so a new module doing
   * `tx.insert(bidPackage).values({...})` and never naming the helper walked
   * straight past it — no role check, no zod validation, no audit row, which
   * are precisely the three things the message above says a second writer
   * would skip. A guard that watches a name only catches the contributor who
   * used the name.
   */
  it("nothing outside the bidding module INSERTS a bid package, whatever it calls the helper", () => {
    expect(
      mentionsOf(/insert\s*\(\s*(?:\w+\.)?bidPackage\s*\)/g),
      "a bid package is being written by something other than `createBidPackageInTx`. There is ONE writer in this " +
        "codebase and G1 built it; a row inserted directly skips `assertCanAssemble`, the zod parse and the audit " +
        "row, and an invited package with no audit row is an invitation nobody can explain.",
    ).toEqual({
      "modules/bidding/index.ts": 1,
    });
  });

  /**
   * ...and the same claim about who can REACH the table, because the two
   * walkers above still match a spelling.
   *
   * `import { bidPackage as packages }` followed by `tx.insert(packages)`
   * walks past both of them, and so does `import * as schema` followed by
   * `schema.bidPackage`. Neither is exotic. What a second writer cannot do is
   * reach the table without importing it, so the durable pin is on the
   * IMPORTERS -- a set of four files, each of which had a reason -- rather
   * than on how the identifier is written at the call site.
   */
  it("only four files can reach the bid package table at all, however they spell it", () => {
    // Whole import statements, so a multi-line import block and an aliased
    // binding are both read: the alias is written `bidPackage as packages`,
    // and the name is still in the clause.
    const importers: Record<string, number> = {};
    const namespaceImports: Record<string, number> = {};
    for (const full of sourceFiles(SRC)) {
      const label = full.slice(SRC.length).replaceAll("\\", "/");
      // Line comments off first: the other order treats the `/*` inside a
      // `//` comment as an opening delimiter, which is how `db/client.ts` hid
      // six of its own imports from a sibling census.
      const code = readFileSync(full, "utf8")
        .replace(/^[ \t]*\/\/.*$/gm, " ")
        .replace(/\/\*[\s\S]*?\*\//g, " ");
      for (const statement of code.matchAll(/^[ \t]*(?:import|export)\b[\s\S]*?from[ \t]*["'][^"'\n]+["']/gm)) {
        if (/\bbidPackage\b/.test(statement[0])) importers[label] = (importers[label] ?? 0) + 1;
        // The other way in: a namespace import of the schema, and then a
        // property access no walker over identifiers would recognise.
        if (/^[ \t]*import[ \t]+\*[ \t]+as\b/.test(statement[0]) && /db\/schema|\.\/schema/.test(statement[0])) {
          namespaceImports[label] = (namespaceImports[label] ?? 0) + 1;
        }
      }
    }
    expect(
      importers,
      "a new file imports the `bid_package` table. Writing one goes through `createBidPackage`, which does the " +
        "role check, the zod parse and the audit row; reading one for a page goes through the bidding module. A " +
        "new importer is a new path to the table whatever it does with it, which is the point of pinning the " +
        "IMPORT rather than the call -- an aliased binding defeats a walker over identifiers and does not defeat " +
        "this.",
    ).toEqual({
      // The FK from `opportunity.bid_package_id`, declared on the table.
      "db/schema/opportunity.ts": 1,
      // The deadline and delivery jobs, which read packages and never write one.
      "jobs/bidding.ts": 1,
      // The module that owns the table.
      "modules/bidding/index.ts": 2,
      // The export, which carries packages out for FR-portability.
      "modules/export/index.ts": 1,
    });
    expect(
      namespaceImports,
      "a file imports the whole schema namespace. That is a route to every table by property access, which no " +
        "walker over identifiers can see; the three that do it are the database's own wiring.",
    ).toEqual({
      "db/client.ts": 1,
      "db/seed.ts": 1,
      "test/db.ts": 1,
    });
  });

  /**
   * The fetch seam cannot reach an unapproved source — `retrieveFromSource`
   * resolves the adapter and checks the pinned origin before it is called —
   * so the worst it can do is feed made-up rows to an approved adapter. That
   * is a test's job and nobody else's, and the compliance gate is the
   * precedent for what happens when a convenient injection point is left
   * unwatched.
   */
  it("no non-test caller in src/ injects a fetch seam", () => {
    expect(
      mentionsOf(/fetchImpl/g),
      "somebody outside the opportunity module and the source registry is injecting a fetch. The seam exists so " +
        "tests read a checked-in fixture instead of the internet; a production caller passing one is a retrieval " +
        "path nobody reviewed.",
    ).toEqual({
      "integrations/opportunity-sources/index.ts": 2,
      "modules/opportunity/index.ts": 5,
    });
  });
});
