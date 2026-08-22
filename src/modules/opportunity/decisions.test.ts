/**
 * T090 / FR-035 — bid/no-bid decisions, where `pursue` creates a bid package
 * THROUGH the bidding module and `no_bid` requires a reason, and both are
 * retained after the solicitation closes.
 *
 * On real Postgres (pglite, zero env vars), no network. The package that comes
 * out the far end is checked as a real `bid_package` row with the audit trail
 * G1's module writes — because "goes through the module" is a claim about what
 * ends up in the database, not about which function was called.
 */
import { desc, eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { auditLog } from "@/db/schema/audit";
import { bidPackage } from "@/db/schema/bidding";
import { opportunity, opportunityDecision } from "@/db/schema/opportunity";
import { withCompany } from "@/db/tenancy";
import { getBidPackageDetail, listBidPackages } from "@/modules/bidding";
import {
  createOpportunityFixture,
  federalExtract,
  fetchReturning,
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
  fx = await createOpportunityFixture("opportunity-decisions");
});

afterAll(async () => {
  await fx.close();
});

/** Retrieve the given notices for a fresh company and hand back their stored ids. */
async function retrieved(
  fixture: OpportunityFixture,
  notices: Parameters<typeof federalExtract>[0],
): Promise<Record<string, string>> {
  await refreshOpportunities(fixture.owner, { fetchImpl: fetchReturning(federalExtract(notices)) }, fixture.testDb.db);
  const rows = await withCompany(
    fixture.companyId,
    (tx) => tx.select().from(opportunity).where(eq(opportunity.companyId, fixture.companyId)),
    fixture.testDb.db,
  );
  return Object.fromEntries(rows.map((row) => [row.externalId, row.id]));
}

async function refusal(fn: () => Promise<unknown>): Promise<OpportunityDomainError> {
  try {
    await fn();
  } catch (error) {
    if (error instanceof OpportunityDomainError) return error;
    throw error;
  }
  throw new Error("expected an OpportunityDomainError and the call succeeded");
}

describe("pursue creates a bid package, through the bidding module, carrying the link and the deadline", () => {
  it("writes a real bid package at `invited` with the solicitation's agency, title, url and due time on it", async () => {
    const fixture = await createOpportunityFixture("opp-pursue");
    const ids = await retrieved(fixture, [
      {
        noticeId: "pursue-me",
        title: "Roof replacement, Building 4207",
        agency: "DEPT OF DEFENSE",
        subTier: "DEPT OF THE ARMY",
        deadline: "2026-09-15T14:00:00-05:00",
      },
    ]);

    const result = await recordOpportunityDecision(
      fixture.owner,
      { opportunityId: ids["pursue-me"]!, decision: "pursue" },
      fixture.testDb.db,
    );
    expect(result.bidPackageId).not.toBeNull();

    const detail = await getBidPackageDetail(fixture.owner, result.bidPackageId!, fixture.testDb.db);
    expect(detail.package).toMatchObject({
      status: "invited",
      // The issuing agency stands in the general contractor's place: it is the
      // party the bid goes to, which is the job that column does.
      generalContractorName: "DEPT OF DEFENSE - DEPT OF THE ARMY",
      projectName: "Roof replacement, Building 4207",
      officialUrl: "https://sam.gov/opp/pursue-me/view",
      opportunityId: ids["pursue-me"],
    });
    expect(detail.package.dueAt.toISOString()).toBe("2026-09-15T19:00:00.000Z");

    // Through the MODULE, which means the module's audit row is there too.
    const audits = await withCompany(
      fixture.companyId,
      (tx) =>
        tx
          .select()
          .from(auditLog)
          .where(eq(auditLog.entityId, result.bidPackageId!))
          .orderBy(desc(auditLog.at)),
      fixture.testDb.db,
    );
    const created = audits.find((row) => row.entityType === "bid_package" && row.action === "created")!;
    expect(created.actor).toBe(`user:${fixture.ownerId}`);
    expect(created.newValue).toMatchObject({ opportunityId: ids["pursue-me"], status: "invited" });
    await fixture.close();
  });

  it("links the decision to the package it created, both ways", async () => {
    const fixture = await createOpportunityFixture("opp-pursue-link");
    const ids = await retrieved(fixture, [{ noticeId: "linked" }]);
    const { decisionId, bidPackageId } = await recordOpportunityDecision(
      fixture.owner,
      { opportunityId: ids.linked!, decision: "pursue", reason: "Good fit, crew is free." },
      fixture.testDb.db,
    );

    const [decision] = await withCompany(
      fixture.companyId,
      (tx) => tx.select().from(opportunityDecision).where(eq(opportunityDecision.id, decisionId)),
      fixture.testDb.db,
    );
    expect(decision!.bidPackageId).toBe(bidPackageId);
    expect(decision!.reason).toBe("Good fit, crew is free.");

    const [pkg] = await withCompany(
      fixture.companyId,
      (tx) => tx.select().from(bidPackage).where(eq(bidPackage.id, bidPackageId!)),
      fixture.testDb.db,
    );
    expect(pkg!.opportunityId).toBe(ids.linked);
    // And it is on the bids ledger, which is where the work actually gets done.
    expect((await listBidPackages(fixture.owner, fixture.testDb.db)).map((row) => row.id)).toContain(bidPackageId);
    await fixture.close();
  });

  it("an estimator may pursue — assembling a package is their job, committing to the number is not", async () => {
    const fixture = await createOpportunityFixture("opp-pursue-estimator");
    const ids = await retrieved(fixture, [{ noticeId: "est" }]);
    const result = await recordOpportunityDecision(
      fixture.estimator,
      { opportunityId: ids.est!, decision: "pursue" },
      fixture.testDb.db,
    );
    expect(result.bidPackageId).not.toBeNull();
    await fixture.close();
  });

  it("refuses `sales` and writes nothing at all", async () => {
    const fixture = await createOpportunityFixture("opp-pursue-sales");
    const ids = await retrieved(fixture, [{ noticeId: "nope" }]);
    const error = await refusal(() =>
      recordOpportunityDecision(fixture.sales, { opportunityId: ids.nope!, decision: "pursue" }, fixture.testDb.db),
    );
    expect(error.code).toBe("forbidden");
    expect(await listBidPackages(fixture.owner, fixture.testDb.db)).toEqual([]);
    await fixture.close();
  });
});

describe("the two refusals that look like pedantry and are not", () => {
  it("refuses to pursue a solicitation published with no response deadline, and says what to do instead", async () => {
    const fixture = await createOpportunityFixture("opp-no-deadline");
    const ids = await retrieved(fixture, [
      { noticeId: "sources-sought", type: "Sources Sought", deadline: null, title: "Roofing IDIQ" },
    ]);

    const error = await refusal(() =>
      recordOpportunityDecision(
        fixture.owner,
        { opportunityId: ids["sources-sought"]!, decision: "pursue" },
        fixture.testDb.db,
      ),
    );
    expect(error.code).toBe("no_due_date");
    expect(error.message).toContain("Roofing IDIQ");
    expect(error.message).toContain("FR-028");
    // A guessed deadline would be marked `missed` by the FR-028 sweep on a
    // date nobody set, so nothing was written at all.
    expect(await listBidPackages(fixture.owner, fixture.testDb.db)).toEqual([]);
    const decisions = await withCompany(
      fixture.companyId,
      (tx) => tx.select().from(opportunityDecision).where(eq(opportunityDecision.companyId, fixture.companyId)),
      fixture.testDb.db,
    );
    expect(decisions).toEqual([]);

    // ...but a NO-BID on the same notice is fine: deciding not to chase
    // something is a fact worth keeping either way.
    await expect(
      recordOpportunityDecision(
        fixture.owner,
        { opportunityId: ids["sources-sought"]!, decision: "no_bid", reason: "No deadline published; not chasing." },
        fixture.testDb.db,
      ),
    ).resolves.toMatchObject({ bidPackageId: null });
    await fixture.close();
  });

  it("refuses to pursue a withdrawn solicitation, because there is nothing left to bid", async () => {
    const fixture = await createOpportunityFixture("opp-pursue-withdrawn");
    const ids = await retrieved(fixture, [{ noticeId: "gone", title: "Roof coating" }]);
    await refreshOpportunities(
      fixture.owner,
      { fetchImpl: fetchReturning(federalExtract([])) },
      fixture.testDb.db,
    );

    const error = await refusal(() =>
      recordOpportunityDecision(fixture.owner, { opportunityId: ids.gone!, decision: "pursue" }, fixture.testDb.db),
    );
    expect(error.code).toBe("withdrawn");
    expect(error.message).toContain("Roof coating");
    expect(await listBidPackages(fixture.owner, fixture.testDb.db)).toEqual([]);

    // The no-bid still lands, and is what the history keeps.
    await recordOpportunityDecision(
      fixture.owner,
      { opportunityId: ids.gone!, decision: "no_bid", reason: "Withdrawn before we looked at it." },
      fixture.testDb.db,
    );
    const listing = await listOpportunities(fixture.owner, fixture.testDb.db);
    expect(listing.history).toHaveLength(1);
    await fixture.close();
  });
});

describe("no_bid needs a reason, and keeps it", () => {
  it("refuses a no-bid with no reason IN THE DOMAIN, not only at the database", async () => {
    const fixture = await createOpportunityFixture("opp-no-reason");
    const ids = await retrieved(fixture, [{ noticeId: "reasonless" }]);

    // Matched on the SENTENCE, not on the word "reason" -- and that is a
    // correction rather than fussiness. `opportunity_decision_reason_check`
    // refuses this row at the database too, and its message contains the word
    // "reason", so an assertion of /reason/i passed with the domain's own
    // refusal deleted (mutation H21 survived until this line changed). What is
    // under test is that a contractor gets a sentence they can act on rather
    // than a constraint violation, and only the domain produces one.
    await expect(
      recordOpportunityDecision(fixture.owner, { opportunityId: ids.reasonless!, decision: "no_bid" }, fixture.testDb.db),
    ).rejects.toThrow(/reads back next quarter/);

    // Whitespace is not a reason either, and that is the SCHEMA's trim rather
    // than the refinement -- a different guard, asserted on its own message.
    await expect(
      recordOpportunityDecision(
        fixture.owner,
        { opportunityId: ids.reasonless!, decision: "no_bid", reason: "   " },
        fixture.testDb.db,
      ),
    ).rejects.toThrow(/reads back next quarter|Too small|at least 1/i);

    // Neither attempt left a decision behind, which is the half a refusal
    // assertion on its own cannot see.
    const decisions = await withCompany(
      fixture.companyId,
      (tx) => tx.select().from(opportunityDecision).where(eq(opportunityDecision.companyId, fixture.companyId)),
      fixture.testDb.db,
    );
    expect(decisions).toEqual([]);
    await fixture.close();
  });

  it("takes a no-bid off the working list and keeps it in the history, with the reason", async () => {
    const fixture = await createOpportunityFixture("opp-no-bid-history");
    const ids = await retrieved(fixture, [{ noticeId: "declined" }, { noticeId: "kept" }]);
    await recordOpportunityDecision(
      fixture.owner,
      { opportunityId: ids.declined!, decision: "no_bid", reason: "Too far from the yard." },
      fixture.testDb.db,
    );

    const listing = await listOpportunities(fixture.owner, fixture.testDb.db);
    expect(listing.open.map((row) => row.opportunity.externalId)).toEqual(["kept"]);
    expect(listing.history.map((row) => row.opportunity.externalId)).toEqual(["declined"]);
    expect(listing.history[0]!.decision).toMatchObject({ decision: "no_bid", reason: "Too far from the yard." });
    await fixture.close();
  });

  it("keeps a PURSUED solicitation on the working list — the decision was to bid it, not to file it away", async () => {
    const fixture = await createOpportunityFixture("opp-pursue-stays");
    const ids = await retrieved(fixture, [{ noticeId: "chasing" }]);
    await recordOpportunityDecision(
      fixture.owner,
      { opportunityId: ids.chasing!, decision: "pursue" },
      fixture.testDb.db,
    );

    const listing = await listOpportunities(fixture.owner, fixture.testDb.db);
    expect(listing.open.map((row) => row.opportunity.externalId)).toEqual(["chasing"]);
    expect(listing.open[0]!.decision?.bidPackageId).not.toBeNull();
    expect(listing.history).toHaveLength(1);
    await fixture.close();
  });
});

describe("a decision is made once", () => {
  it("refuses a second decision, naming what was already decided and when", async () => {
    const fixture = await createOpportunityFixture("opp-decided-once");
    const ids = await retrieved(fixture, [{ noticeId: "once", title: "Reroof the annex" }]);
    await recordOpportunityDecision(
      fixture.owner,
      { opportunityId: ids.once!, decision: "no_bid", reason: "Wrong system for us." },
      fixture.testDb.db,
    );

    const error = await refusal(() =>
      recordOpportunityDecision(fixture.owner, { opportunityId: ids.once!, decision: "pursue" }, fixture.testDb.db),
    );
    expect(error.code).toBe("already_decided");
    expect(error.message).toContain("Reroof the annex");
    expect(error.message).toContain("no-bid");
    // No second package, and no second decision row.
    expect(await listBidPackages(fixture.owner, fixture.testDb.db)).toEqual([]);
    await fixture.close();
  });

  it("the unique index is the arbiter, not the read in front of it", async () => {
    const fixture = await createOpportunityFixture("opp-decided-index");
    const ids = await retrieved(fixture, [{ noticeId: "raced" }]);
    await recordOpportunityDecision(
      fixture.owner,
      { opportunityId: ids.raced!, decision: "no_bid", reason: "Not for us." },
      fixture.testDb.db,
    );

    // Written past the domain entirely — a concurrent request that got through
    // the read has nothing left but this, and it is what stops the second row.
    const chain = await (async () => {
      try {
        await withCompany(
          fixture.companyId,
          (tx) =>
            tx.insert(opportunityDecision).values({
              companyId: fixture.companyId,
              opportunityId: ids.raced!,
              decision: "no_bid",
              reason: "Also not for us.",
              decidedBy: fixture.ownerId,
            }),
          fixture.testDb.db,
        );
      } catch (error) {
        const parts: string[] = [];
        let current: unknown = error;
        while (current instanceof Error) {
          parts.push(current.message);
          current = current.cause;
        }
        return parts.join(" | ");
      }
      throw new Error("the database allowed a second decision on one opportunity");
    })();
    expect(chain).toMatch(/opportunity_decision_opportunity_unique/);
    await fixture.close();
  });
});

describe("the decision outlives everything around it (FR-033a, FR-035)", () => {
  it("survives the solicitation being withdrawn AND re-posted, unchanged", async () => {
    const fixture = await createOpportunityFixture("opp-decision-survives");
    const both = federalExtract([{ noticeId: "durable" }]);
    const ids = await retrieved(fixture, [{ noticeId: "durable" }]);
    await recordOpportunityDecision(
      fixture.owner,
      { opportunityId: ids.durable!, decision: "no_bid", reason: "Bonding capacity is committed." },
      fixture.testDb.db,
    );

    await refreshOpportunities(fixture.owner, { fetchImpl: fetchReturning(federalExtract([])) }, fixture.testDb.db);
    await refreshOpportunities(fixture.owner, { fetchImpl: fetchReturning(both) }, fixture.testDb.db);

    const decisions = await withCompany(
      fixture.companyId,
      (tx) => tx.select().from(opportunityDecision).where(eq(opportunityDecision.opportunityId, ids.durable!)),
      fixture.testDb.db,
    );
    expect(decisions).toHaveLength(1);
    expect(decisions[0]!.reason).toBe("Bonding capacity is committed.");
    // ...and it is still off the working list, because the company decided.
    const listing = await listOpportunities(fixture.owner, fixture.testDb.db);
    expect(listing.open).toEqual([]);
    expect(listing.history).toHaveLength(1);
    await fixture.close();
  });

  it("records the solicitation as it stood when the call was made, on the audit row", async () => {
    const fixture = await createOpportunityFixture("opp-decision-audit");
    const ids = await retrieved(fixture, [{ noticeId: "audited", title: "Roof replacement, Annex" }]);
    const { decisionId } = await recordOpportunityDecision(
      fixture.owner,
      { opportunityId: ids.audited!, decision: "no_bid", reason: "Schedule clash." },
      fixture.testDb.db,
    );

    const [row] = await withCompany(
      fixture.companyId,
      (tx) => tx.select().from(auditLog).where(eq(auditLog.entityId, decisionId)),
      fixture.testDb.db,
    );
    expect(row).toMatchObject({ entityType: "opportunity_decision", action: "recorded" });
    expect(row!.actor).toBe(`user:${fixture.ownerId}`);
    // The title and the link are copied onto the audit row deliberately: the
    // opportunity row can be re-titled by the next pass, and what the company
    // decided about is what it said at the time.
    expect(row!.newValue).toMatchObject({
      decision: "no_bid",
      reason: "Schedule clash.",
      title: "Roof replacement, Annex",
      officialUrl: "https://sam.gov/opp/audited/view",
    });
    await fixture.close();
  });

  it("refuses a decision against an opportunity that is not this company's", async () => {
    const other = await createOpportunityFixture("opp-other-tenant");
    const ids = await retrieved(other, [{ noticeId: "theirs" }]);
    const error = await refusal(() =>
      recordOpportunityDecision(fx.owner, { opportunityId: ids.theirs!, decision: "pursue" }, fx.testDb.db),
    );
    expect(error.code).toBe("not_found");
    await other.close();
  });
});
