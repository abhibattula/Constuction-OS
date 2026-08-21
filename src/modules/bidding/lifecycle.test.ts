/**
 * T064 / T067b — the bid package lifecycle, on real Postgres (pglite, zero
 * env vars).
 *
 * Two properties are under test and neither is "the happy path works":
 *
 *   1. EVERY TRANSITION IS GUARDED AND ROWCOUNT-CHECKED, so a REPLAY is
 *      refused rather than silently re-applied. Each case below performs the
 *      transition twice and asserts the second attempt names what already
 *      happened.
 *   2. THE DATABASE, NOT THE MODULE, IS THE LAST WORD on the invariants that
 *      a writer nobody told us about could break — the status/outcome
 *      agreement, the subcontract-only-on-awarded rule, the append-only
 *      delivery log. Those are asserted by attempting the write RAW, past the
 *      domain module entirely.
 */
import { readFileSync, readdirSync, statSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { getTableColumns, getTableName, eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { auditLog } from "@/db/schema/audit";
import { bidAddendum, bidDelivery, bidPackage, scopeStatement } from "@/db/schema/bidding";
import { company } from "@/db/schema/company";
import { appUser } from "@/db/schema/user";
import { withCompany, withoutTenant } from "@/db/tenancy";
import type { Session } from "@/lib/auth";
import { createBiddingFixture, makeEstimate, type BiddingFixture } from "@/test/bidding-fixtures";
import {
  attachEstimate,
  beginBidding,
  BidDomainError,
  createBidPackage,
  getBidPackageDetail,
  listBidPackages,
  markOverdueBidPackagesMissed,
  recordBidDelivery,
  recordBidNoBid,
  recordOutcome,
  recordSubcontract,
  submitBid,
  transitionBidPackageInTx,
} from "./index";
import type { ComplianceGate } from "./compliance";

let fx: BiddingFixture;
const cleanCompliance: ComplianceGate = async () => ({ available: true, expired: [], missing: [] });
const DUE_AT = new Date("2026-10-01T14:00:00.000Z");

async function refusal(fn: () => Promise<unknown>): Promise<BidDomainError> {
  try {
    await fn();
  } catch (error) {
    if (error instanceof BidDomainError) return error;
    throw error;
  }
  throw new Error("expected a BidDomainError and the call succeeded");
}

/** The whole error chain as one string (the shape src/db/schema/proposal.test.ts uses) — drizzle wraps driver errors in `cause`. */
async function caught(fn: () => Promise<unknown>): Promise<string> {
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

async function statusOf(bidPackageId: string): Promise<string> {
  const [row] = await withCompany(
    fx.companyId,
    (tx) => tx.select({ status: bidPackage.status }).from(bidPackage).where(eq(bidPackage.id, bidPackageId)),
    fx.testDb.db,
  );
  return row!.status;
}

async function auditActionsFor(entityId: string): Promise<string[]> {
  const rows = await withCompany(
    fx.companyId,
    (tx) => tx.select({ action: auditLog.action }).from(auditLog).where(eq(auditLog.entityId, entityId)),
    fx.testDb.db,
  );
  return rows.map((row) => row.action);
}

async function newPackage(projectName: string, dueAt: Date = DUE_AT): Promise<string> {
  const { bidPackageId } = await createBidPackage(
    fx.owner,
    { generalContractorName: "Mortenson", projectName, dueAt },
    fx.testDb.db,
  );
  return bidPackageId;
}

beforeAll(async () => {
  fx = await createBiddingFixture("bid-lifecycle");
});

afterAll(async () => {
  await fx.close();
});

describe("invited -> bidding -> priced -> submitted -> awarded", () => {
  it("walks the whole path and records who did what at each step", async () => {
    const { estimateId } = await makeEstimate(fx, fx.ownerId, [{ quantity: 10, unitCostCents: 30_000 }]);
    const bidPackageId = await newPackage("Full lifecycle");
    expect(await statusOf(bidPackageId)).toBe("invited");

    await beginBidding(fx.owner, { bidPackageId }, fx.testDb.db);
    expect(await statusOf(bidPackageId)).toBe("bidding");

    await attachEstimate(fx.owner, { bidPackageId, estimateId }, fx.testDb.db);
    expect(await statusOf(bidPackageId)).toBe("priced");

    await submitBid(
      fx.owner,
      { bidPackageId, method: "download", documentHash: "sha256:lifecycle" },
      fx.testDb.db,
      { complianceGate: cleanCompliance, now: new Date("2026-09-30T10:00:00.000Z") },
    );
    expect(await statusOf(bidPackageId)).toBe("submitted");

    await recordOutcome(
      fx.owner,
      { bidPackageId, outcome: "awarded" },
      fx.testDb.db,
      { now: new Date("2026-10-15T09:00:00.000Z") },
    );

    const detail = await getBidPackageDetail(fx.owner, bidPackageId, fx.testDb.db);
    expect(detail.package.status).toBe("awarded");
    expect(detail.package.outcome).toBe("awarded");
    expect(detail.package.outcomeRecordedAt).toEqual(new Date("2026-10-15T09:00:00.000Z"));
    expect(detail.submittedByName).toBe("Dana Owner");
    expect(detail.deliveries).toHaveLength(1);
    expect(await auditActionsFor(bidPackageId)).toEqual(
      expect.arrayContaining(["created", "bidding_started", "estimate_attached", "submitted", "outcome_recorded"]),
    );
  });
});

describe("a replayed transition is refused, not silently re-applied", () => {
  it("beginBidding twice: the second names the status it is already in", async () => {
    const bidPackageId = await newPackage("Replayed begin");
    await beginBidding(fx.owner, { bidPackageId }, fx.testDb.db);
    const error = await refusal(() => beginBidding(fx.owner, { bidPackageId }, fx.testDb.db));
    expect(error.code).toBe("wrong_status");
    expect(error.message).toContain("bidding");
  });

  it("recordOutcome twice: the second names the outcome already recorded and when", async () => {
    const { estimateId } = await makeEstimate(fx, fx.ownerId, [{ quantity: 3 }]);
    const bidPackageId = await newPackage("Replayed outcome");
    await beginBidding(fx.owner, { bidPackageId }, fx.testDb.db);
    await attachEstimate(fx.owner, { bidPackageId, estimateId }, fx.testDb.db);
    await submitBid(fx.owner, { bidPackageId, method: "download", documentHash: "sha256:o" }, fx.testDb.db, {
      complianceGate: cleanCompliance,
    });
    await recordOutcome(fx.owner, { bidPackageId, outcome: "lost" }, fx.testDb.db, {
      now: new Date("2026-10-20T09:00:00.000Z"),
    });

    const error = await refusal(() => recordOutcome(fx.owner, { bidPackageId, outcome: "awarded" }, fx.testDb.db));
    expect(error.code).toBe("wrong_status");
    expect(error.message).toContain("lost");
    expect(error.message).toContain("2026-10-20T09:00:00.000Z");
    // ...and it did not become awarded.
    expect(await statusOf(bidPackageId)).toBe("lost");
  });

  it("re-attaching the SAME estimate to an already-priced package writes nothing at all", async () => {
    const { estimateId } = await makeEstimate(fx, fx.ownerId, [{ quantity: 3 }]);
    const bidPackageId = await newPackage("Idempotent attach");
    await beginBidding(fx.owner, { bidPackageId }, fx.testDb.db);
    await attachEstimate(fx.owner, { bidPackageId, estimateId }, fx.testDb.db);

    const before = await auditActionsFor(bidPackageId);
    await attachEstimate(fx.owner, { bidPackageId, estimateId }, fx.testDb.db);
    const after = await auditActionsFor(bidPackageId);

    // No second `estimate_attached` row: an audit entry whose previous value
    // equals its new value is noise in a trail that exists to show change.
    expect(after).toEqual(before);
    expect(after.filter((action) => action === "estimate_attached")).toHaveLength(1);
  });

  it("attaching a DIFFERENT approved estimate does write, so the no-op guard above is not just 'never writes'", async () => {
    const first = await makeEstimate(fx, fx.ownerId, [{ quantity: 3 }]);
    const second = await makeEstimate(fx, fx.ownerId, [{ quantity: 4 }]);
    const bidPackageId = await newPackage("Re-attach a revision");
    await beginBidding(fx.owner, { bidPackageId }, fx.testDb.db);
    await attachEstimate(fx.owner, { bidPackageId, estimateId: first.estimateId }, fx.testDb.db);
    await attachEstimate(fx.owner, { bidPackageId, estimateId: second.estimateId }, fx.testDb.db);

    const actions = await auditActionsFor(bidPackageId);
    expect(actions.filter((action) => action === "estimate_attached")).toHaveLength(2);
    const detail = await getBidPackageDetail(fx.owner, bidPackageId, fx.testDb.db);
    expect(detail.package.estimateId).toBe(second.estimateId);
  });
});

describe("attachEstimate requires an approved estimate", () => {
  it("refuses a draft one, naming its status", async () => {
    const { estimateId } = await makeEstimate(fx, fx.ownerId, [{ quantity: 3 }], "draft");
    const bidPackageId = await newPackage("Draft estimate");
    await beginBidding(fx.owner, { bidPackageId }, fx.testDb.db);

    const error = await refusal(() => attachEstimate(fx.owner, { bidPackageId, estimateId }, fx.testDb.db));
    expect(error.code).toBe("estimate_not_approved");
    expect(error.message).toContain("draft");
    expect(await statusOf(bidPackageId)).toBe("bidding");
  });
});

describe("a declined invitation is not a missed deadline (FR-028)", () => {
  it("records a no-bid with its reason, from invited, from bidding and from priced", async () => {
    const { estimateId } = await makeEstimate(fx, fx.ownerId, [{ quantity: 3 }]);

    const fromInvited = await newPackage("No bid from invited");
    await recordBidNoBid(fx.owner, { bidPackageId: fromInvited, reason: "Wrong trade" }, fx.testDb.db);
    expect(await statusOf(fromInvited)).toBe("no_bid");

    const fromBidding = await newPackage("No bid from bidding");
    await beginBidding(fx.owner, { bidPackageId: fromBidding }, fx.testDb.db);
    await recordBidNoBid(fx.owner, { bidPackageId: fromBidding, reason: "Schedule conflict" }, fx.testDb.db);
    expect(await statusOf(fromBidding)).toBe("no_bid");

    const fromPriced = await newPackage("No bid from priced");
    await beginBidding(fx.owner, { bidPackageId: fromPriced }, fx.testDb.db);
    await attachEstimate(fx.owner, { bidPackageId: fromPriced, estimateId }, fx.testDb.db);
    await recordBidNoBid(fx.owner, { bidPackageId: fromPriced, reason: "Margin too thin" }, fx.testDb.db);
    expect(await statusOf(fromPriced)).toBe("no_bid");
  });

  it("refuses a no-bid with an empty reason", async () => {
    const bidPackageId = await newPackage("No bid without reason");
    await expect(recordBidNoBid(fx.owner, { bidPackageId, reason: "   " }, fx.testDb.db)).rejects.toThrow(/reason/i);
    expect(await statusOf(bidPackageId)).toBe("invited");
  });

  it("refuses a no-bid on a bid already in the general contractor's hands", async () => {
    const { estimateId } = await makeEstimate(fx, fx.ownerId, [{ quantity: 3 }]);
    const bidPackageId = await newPackage("No bid after submission");
    await beginBidding(fx.owner, { bidPackageId }, fx.testDb.db);
    await attachEstimate(fx.owner, { bidPackageId, estimateId }, fx.testDb.db);
    await submitBid(fx.owner, { bidPackageId, method: "download", documentHash: "sha256:s" }, fx.testDb.db, {
      complianceGate: cleanCompliance,
    });

    const error = await refusal(() => recordBidNoBid(fx.owner, { bidPackageId, reason: "Changed our mind" }, fx.testDb.db));
    expect(error.code).toBe("wrong_status");
    expect(await statusOf(bidPackageId)).toBe("submitted");
  });
});

describe("FR-028's automatic missed sweep", () => {
  it("sweeps everything still unsubmitted past its deadline, and touches nothing else", async () => {
    const past = new Date("2026-01-01T14:00:00.000Z");
    const future = new Date("2027-01-01T14:00:00.000Z");
    const { estimateId } = await makeEstimate(fx, fx.ownerId, [{ quantity: 3 }]);

    const overdueInvited = await newPackage("Overdue invited", past);
    const overdueBidding = await newPackage("Overdue bidding", past);
    await beginBidding(fx.owner, { bidPackageId: overdueBidding }, fx.testDb.db);
    const overduePriced = await newPackage("Overdue priced", past);
    await beginBidding(fx.owner, { bidPackageId: overduePriced }, fx.testDb.db);
    await attachEstimate(fx.owner, { bidPackageId: overduePriced, estimateId }, fx.testDb.db);

    const declined = await newPackage("Overdue but declined", past);
    await recordBidNoBid(fx.owner, { bidPackageId: declined, reason: "Not our market" }, fx.testDb.db);

    const submitted = await newPackage("Overdue but submitted", past);
    await beginBidding(fx.owner, { bidPackageId: submitted }, fx.testDb.db);
    await attachEstimate(fx.owner, { bidPackageId: submitted, estimateId }, fx.testDb.db);
    await submitBid(fx.owner, { bidPackageId: submitted, method: "download", documentHash: "sha256:m" }, fx.testDb.db, {
      complianceGate: cleanCompliance,
    });

    const notYetDue = await newPackage("Not yet due", future);

    const swept = await markOverdueBidPackagesMissed(fx.companyId, new Date("2026-06-01T00:00:00.000Z"), fx.testDb.db);

    expect(swept.sort()).toEqual([overdueInvited, overdueBidding, overduePriced].sort());
    expect(await statusOf(overdueInvited)).toBe("missed");
    expect(await statusOf(overdueBidding)).toBe("missed");
    expect(await statusOf(overduePriced)).toBe("missed");
    // A DECISION is not a missed deadline, which is the distinction FR-028
    // exists to preserve.
    expect(await statusOf(declined)).toBe("no_bid");
    expect(await statusOf(submitted)).toBe("submitted");
    expect(await statusOf(notYetDue)).toBe("invited");

    // The audit row is attributed to the system, because no person did this.
    const rows = await withCompany(
      fx.companyId,
      (tx) => tx.select({ actor: auditLog.actor }).from(auditLog).where(eq(auditLog.entityId, overdueInvited)),
      fx.testDb.db,
    );
    expect(rows.map((row) => row.actor)).toContain("system");
  });
});

describe("T067b / FR-029b — a subcontract is RECORDED, never generated", () => {
  async function awardedPackage(projectName: string): Promise<string> {
    const { estimateId } = await makeEstimate(fx, fx.ownerId, [{ quantity: 3 }]);
    const bidPackageId = await newPackage(projectName);
    await beginBidding(fx.owner, { bidPackageId }, fx.testDb.db);
    await attachEstimate(fx.owner, { bidPackageId, estimateId }, fx.testDb.db);
    await submitBid(fx.owner, { bidPackageId, method: "download", documentHash: "sha256:sub" }, fx.testDb.db, {
      complianceGate: cleanCompliance,
    });
    await recordOutcome(fx.owner, { bidPackageId, outcome: "awarded" }, fx.testDb.db);
    return bidPackageId;
  }

  it("records a value past int4's ceiling without rounding it or wrapping it", async () => {
    const bidPackageId = await awardedPackage("Big subcontract");
    // $38,750,000.00 — 3_875_000_000 cents, comfortably past int4's
    // 2_147_483_647. An `integer` column would have thrown or wrapped.
    await recordSubcontract(
      fx.owner,
      { bidPackageId, valueCents: 3_875_000_000, executedOn: "2026-11-02" },
      fx.testDb.db,
    );

    const detail = await getBidPackageDetail(fx.owner, bidPackageId, fx.testDb.db);
    expect(detail.package.subcontractValueCents).toBe(3_875_000_000);
    expect(detail.package.subcontractExecutedOn).toBe("2026-11-02");
  });

  it("refuses a subcontract against a bid that was not awarded", async () => {
    const { estimateId } = await makeEstimate(fx, fx.ownerId, [{ quantity: 3 }]);
    const bidPackageId = await newPackage("Lost, no subcontract");
    await beginBidding(fx.owner, { bidPackageId }, fx.testDb.db);
    await attachEstimate(fx.owner, { bidPackageId, estimateId }, fx.testDb.db);
    await submitBid(fx.owner, { bidPackageId, method: "download", documentHash: "sha256:l" }, fx.testDb.db, {
      complianceGate: cleanCompliance,
    });
    await recordOutcome(fx.owner, { bidPackageId, outcome: "lost" }, fx.testDb.db);

    const error = await refusal(() =>
      recordSubcontract(fx.owner, { bidPackageId, valueCents: 100, executedOn: "2026-11-02" }, fx.testDb.db),
    );
    expect(error.code).toBe("wrong_status");
    expect(error.message).toContain("lost");
  });

  it("re-recording the same value and date writes nothing; changing either one writes", async () => {
    const bidPackageId = await awardedPackage("Subcontract no-op");
    await recordSubcontract(fx.owner, { bidPackageId, valueCents: 500_000, executedOn: "2026-11-02" }, fx.testDb.db);
    const afterFirst = await auditActionsFor(bidPackageId);

    await recordSubcontract(fx.owner, { bidPackageId, valueCents: 500_000, executedOn: "2026-11-02" }, fx.testDb.db);
    expect(await auditActionsFor(bidPackageId)).toEqual(afterFirst);

    await recordSubcontract(fx.owner, { bidPackageId, valueCents: 500_000, executedOn: "2026-11-03" }, fx.testDb.db);
    const afterChange = await auditActionsFor(bidPackageId);
    expect(afterChange.filter((a) => a === "subcontract_recorded")).toHaveLength(2);
  });

  it("refuses a fractional or negative value before it reaches the database", async () => {
    const bidPackageId = await awardedPackage("Bad subcontract values");
    await expect(
      recordSubcontract(fx.owner, { bidPackageId, valueCents: 12.5, executedOn: "2026-11-02" }, fx.testDb.db),
    ).rejects.toThrow(/whole, non-negative/);
    await expect(
      recordSubcontract(fx.owner, { bidPackageId, valueCents: -1, executedOn: "2026-11-02" }, fx.testDb.db),
    ).rejects.toThrow(/whole, non-negative/);
    await expect(
      recordSubcontract(fx.owner, { bidPackageId, valueCents: 100, executedOn: "02/11/2026" }, fx.testDb.db),
    ).rejects.toThrow(/ISO date/);
  });

  /**
   * THE OTHER WRITER OF THE SAME TWO COLUMNS, and it used to disagree about
   * what is valid.
   *
   * contracts/api.md section 3 says an `awarded` outcome "may carry
   * subcontract value and execution date", so `recordOutcome` writes
   * `subcontract_value_cents` and `subcontract_executed_on` exactly as
   * `recordSubcontract` does. It validated neither, and nothing in the suite
   * ever called it with either field: `"02/11/2026"` was ACCEPTED and Postgres
   * stored **2026-02-11** under its default MDY DateStyle, so a contractor
   * outside the US who typed 2 November got 11 February on a legal record,
   * silently (G1 review, H1, probe P3b).
   *
   * Two writers of the same columns disagreeing about what is valid is the
   * shape that has produced every Critical on this feature. One validator now,
   * and this case is the one that would have caught it.
   */
  it("recordOutcome refuses the same value and the same date recordSubcontract refuses, and stores neither", async () => {
    async function submittedPackage(projectName: string): Promise<string> {
      const { estimateId } = await makeEstimate(fx, fx.ownerId, [{ quantity: 3 }]);
      const bidPackageId = await newPackage(projectName);
      await beginBidding(fx.owner, { bidPackageId }, fx.testDb.db);
      await attachEstimate(fx.owner, { bidPackageId, estimateId }, fx.testDb.db);
      await submitBid(fx.owner, { bidPackageId, method: "download", documentHash: "sha256:outcome" }, fx.testDb.db, {
        complianceGate: cleanCompliance,
      });
      return bidPackageId;
    }

    const dayMonthYear = await submittedPackage("Outcome with a UK date");
    const bad = await refusal(() =>
      recordOutcome(
        fx.owner,
        { bidPackageId: dayMonthYear, outcome: "awarded", subcontractValueCents: 100, subcontractExecutedOn: "02/11/2026" },
        fx.testDb.db,
      ),
    );
    expect(bad.code).toBe("invalid_input");
    expect(bad.message).toMatch(/ISO date/);
    // And it did not half-happen: the outcome is not recorded either.
    expect(await statusOf(dayMonthYear)).toBe("submitted");

    const fractional = await submittedPackage("Outcome with fractional cents");
    const cents = await refusal(() =>
      recordOutcome(
        fx.owner,
        { bidPackageId: fractional, outcome: "awarded", subcontractValueCents: 12.5, subcontractExecutedOn: "2026-11-02" },
        fx.testDb.db,
      ),
    );
    // A DOMAIN refusal, not a raw driver error — contracts/api.md section 2's
    // error contract, which the fractional value used to fall straight past.
    expect(cents.code).toBe("invalid_input");
    expect(cents.message).toMatch(/whole, non-negative/);
    expect(await statusOf(fractional)).toBe("submitted");

    // ...and the good case really does go through this path, so the refusals
    // above are about the values and not about the parameters being ignored.
    const good = await submittedPackage("Outcome carrying a subcontract");
    await recordOutcome(
      fx.owner,
      { bidPackageId: good, outcome: "awarded", subcontractValueCents: 4_250_000, subcontractExecutedOn: "2026-11-02" },
      fx.testDb.db,
    );
    const detail = await getBidPackageDetail(fx.owner, good, fx.testDb.db);
    expect(detail.package.subcontractValueCents).toBe(4_250_000);
    expect(detail.package.subcontractExecutedOn).toBe("2026-11-02");
  });
});

describe("the guarded write itself, driven directly", () => {
  /**
   * WHY THIS EXISTS, and why the cases above are not enough. Every public
   * transition reads the package's status for a friendly error and then puts
   * that status in the UPDATE's own predicate, because under READ COMMITTED a
   * concurrent transition can commit between the two. With ONE connection a
   * test cannot produce that race: it always trips the read first, so deleting
   * the predicate from the write changes nothing it can observe. Mutation
   * testing proved it — removing `status` from `submitBid`'s WHERE clause
   * survived 11 files / 96 tests (G1 report, M5).
   *
   * So the write is driven directly, with a status it does not expect. This is
   * the same reason src/modules/estimate/dispositions.ts exports
   * `setLineReviewState`.
   */
  it("refuses a transition whose expected status the row is not in, and changes nothing", async () => {
    const bidPackageId = await newPackage("Guarded write, wrong status");

    const moved = await withCompany(
      fx.companyId,
      (tx) =>
        transitionBidPackageInTx(tx, bidPackageId, ["priced"], {
          status: "submitted",
          submittedAt: new Date("2026-09-09T09:00:00.000Z"),
          submittedBy: fx.ownerId,
        }),
      fx.testDb.db,
    );

    expect(moved).toBe(false);
    // The row is untouched: an `invited` package did not quietly become a
    // submitted bid with a delivery record nobody wrote.
    const [pkg] = await withCompany(
      fx.companyId,
      (tx) => tx.select().from(bidPackage).where(eq(bidPackage.id, bidPackageId)),
      fx.testDb.db,
    );
    expect(pkg!.status).toBe("invited");
    expect(pkg!.submittedAt).toBeNull();
    expect(pkg!.submittedBy).toBeNull();
  });

  it("performs the transition when the row IS in one of the expected statuses", async () => {
    const bidPackageId = await newPackage("Guarded write, right status");

    const moved = await withCompany(
      fx.companyId,
      (tx) => transitionBidPackageInTx(tx, bidPackageId, ["invited", "bidding"], { status: "bidding" }),
      fx.testDb.db,
    );

    expect(moved).toBe(true);
    expect(await statusOf(bidPackageId)).toBe("bidding");
  });

  it("refuses a transition against an id that does not exist, rather than reporting a phantom success", async () => {
    const moved = await withCompany(
      fx.companyId,
      (tx) =>
        transitionBidPackageInTx(tx, "00000000-0000-4000-8000-00000000dead", ["invited"], { status: "bidding" }),
      fx.testDb.db,
    );
    expect(moved).toBe(false);
  });
});

describe("every writer of bid_package.status, enumerated from the source", () => {
  /**
   * ONE WRITER, AND A TEST THAT FAILS WHEN THERE ARE TWO — the shape
   * `markup-writers.test.ts` uses, and for the reason migration 0044 records:
   * a guard that needs somebody to remember the list is a guard that decays.
   *
   * `transitionBidPackageInTx` is the only `.update(bidPackage)` in the whole
   * source tree. It is what puts the expected status in the UPDATE's own
   * predicate and checks the rowcount, so a second writer added later would be
   * a second place where a replayed transition could silently re-apply. This
   * derives its subjects by walking `src/`, so it catches the writer nobody
   * told it about.
   */
  it("holds: exactly one, and it is the guarded helper", () => {
    const SRC = fileURLToPath(new URL("../../", import.meta.url));
    const walk = (dir: string, acc: string[] = []): string[] => {
      for (const entry of readdirSync(dir)) {
        const full = `${dir}/${entry}`;
        if (statSync(full).isDirectory()) {
          walk(full, acc);
          continue;
        }
        if (!/\.tsx?$/.test(entry) || /\.test\.tsx?$/.test(entry)) continue;
        acc.push(full);
      }
      return acc;
    };

    const writers: Record<string, number> = {};
    for (const file of walk(SRC)) {
      const matches = readFileSync(file, "utf8").match(/\.update\(bidPackage\)/g);
      if (!matches) continue;
      writers[file.slice(SRC.length).replaceAll("\\", "/").replace(/^\/+/, "")] = matches.length;
    }

    expect(
      writers,
      "a second writer of `bid_package` appeared. Every status change must go through " +
        "`transitionBidPackageInTx`, which puts the expected status in the UPDATE's own predicate " +
        "and checks the rowcount — otherwise a replayed transition re-applies itself silently.",
    ).toEqual({ "modules/bidding/index.ts": 1 });
  });

  /**
   * ...AND EVERY CALLER OF THE GUARDED HELPER, for the reason the walker above
   * cannot cover on its own.
   *
   * The walker counts the string `.update(bidPackage)`. But
   * `transitionBidPackageInTx` is EXPORTED (it has to be — that is what makes
   * the rowcount guard testable) and it takes an arbitrary patch, so the
   * second writer the design fears no longer has to write an UPDATE. It can
   * call the helper: one call, inside `withCompany`, moved a package to
   * `submitted` attributed to a SALES user, with zero `bid_delivery` rows and
   * no `submitted` audit row, satisfying every CHECK in migration 0051 because
   * the caller supplied both halves of each pair (G1 review, M2, probe P1).
   *
   * Nothing outside this module calls it today and group G2 is the group that
   * will be tempted, because the helper is the tidiest thing here. So the door
   * is watched: a caller anywhere else in `src/` is a red test and a visible
   * diff, which is the same answer this codebase gave for `.update(...)`.
   */
  it("holds: nothing outside the bidding module calls the guarded transition helper", () => {
    const SRC = fileURLToPath(new URL("../../", import.meta.url));
    const walk = (dir: string, acc: string[] = []): string[] => {
      for (const entry of readdirSync(dir)) {
        const full = `${dir}/${entry}`;
        if (statSync(full).isDirectory()) {
          walk(full, acc);
          continue;
        }
        if (!/\.tsx?$/.test(entry) || /\.test\.tsx?$/.test(entry)) continue;
        acc.push(full);
      }
      return acc;
    };

    const callers: Record<string, number> = {};
    for (const file of walk(SRC)) {
      const matches = readFileSync(file, "utf8").match(/transitionBidPackageInTx/g);
      if (!matches) continue;
      callers[file.slice(SRC.length).replaceAll("\\", "/").replace(/^\/+/, "")] = matches.length;
    }

    expect(
      callers,
      "`transitionBidPackageInTx` is reachable from a new call site. It takes an arbitrary patch, so a " +
        "caller outside this module can write `status: \"submitted\"` past the role check, the readiness " +
        "sweep, the delivery row and the audit row. Submit through `submitBid`, or make the new path " +
        "enforce what `submitBid` enforces.",
    // 8 -> 9 in group G2: `reopenMissedBidPackage` (T075) is the ninth
    // mention — a caller INSIDE the module, guarded, audited, owner-only.
    ).toEqual({ "modules/bidding/index.ts": 9 });
  });
});

describe("tenant isolation on the four bidding tables, driven rather than read off a policy name", () => {
  /**
   * THE GUARANTEE IS ISOLATION AND THE TEST USED TO CHECK A LABEL.
   *
   * `rls-coverage.test.ts` asserts a `<table>_tenant_isolation` policy exists,
   * and now asserts its BODY too — but every fixture in this module creates
   * exactly ONE company, so nothing anywhere drove a second tenant at a bid
   * package. Weakening `bid_package`'s policy to `USING (true)` passed the
   * whole subset (G1 review, M4, mutation RG06); removing it took 65 tests
   * down, which proves RLS is load-bearing for writes and not that the
   * predicate is right.
   *
   * This is the `ai_event` proof (`rls-coverage.test.ts`) applied where the
   * PRICING is: two companies, a package under each, each session seeing
   * exactly its own — and the same for the three tables that hang off it,
   * because a leak through `scope_statement` is a leak of the same bid.
   */
  it("a second company reads none of the first company's bid packages, scope, addenda or deliveries", async () => {
    const otherCompanyId = await withoutTenant(async (tx) => {
      const [row] = await tx
        .insert(company)
        .values({ name: "Rival Mechanical", slug: "rival-mechanical" })
        .returning({ id: company.id });
      return row!.id;
    }, fx.testDb.db);
    const otherOwnerId = await withCompany(
      otherCompanyId,
      async (tx) => {
        const [row] = await tx
          .insert(appUser)
          .values({ companyId: otherCompanyId, email: "owner@rival.test", name: "Rival Owner", role: "owner_office" })
          .returning({ id: appUser.id });
        return row!.id;
      },
      fx.testDb.db,
    );
    const otherOwner: Session = { userId: otherOwnerId, companyId: otherCompanyId, role: "owner_office" };

    // A fully-populated package under the FIRST company: priced, submitted,
    // with scope and an addendum, so every one of the four tables holds a row.
    const { estimateId } = await makeEstimate(fx, fx.ownerId, [{ quantity: 4 }]);
    const mine = await newPackage("Ours alone");
    await beginBidding(fx.owner, { bidPackageId: mine }, fx.testDb.db);
    await attachEstimate(fx.owner, { bidPackageId: mine, estimateId }, fx.testDb.db);
    await withCompany(
      fx.companyId,
      (tx) =>
        tx.insert(scopeStatement).values({
          companyId: fx.companyId,
          bidPackageId: mine,
          kind: "exclusion",
          position: 1,
          body: "Ours",
        }),
      fx.testDb.db,
    );
    await submitBid(fx.owner, { bidPackageId: mine, method: "download", documentHash: "sha256:tenant" }, fx.testDb.db, {
      complianceGate: cleanCompliance,
    });
    // After the submission, so the unacknowledged-addendum gate does not
    // refuse it — FR-028a's late addendum, which is the ordinary case anyway.
    await withCompany(
      fx.companyId,
      (tx) =>
        tx.insert(bidAddendum).values({ companyId: fx.companyId, bidPackageId: mine, number: "T1", summary: "Ours" }),
      fx.testDb.db,
    );

    // The rival's own package, so its zero-rows below is a scoped read and not
    // an empty database.
    const theirs = await createBidPackage(
      otherOwner,
      { generalContractorName: "Someone Else", projectName: "Theirs alone", dueAt: DUE_AT },
      fx.testDb.db,
    );

    const seen = await withCompany(
      otherCompanyId,
      async (tx) => ({
        packages: await tx.select({ id: bidPackage.id }).from(bidPackage),
        scope: await tx.select({ id: scopeStatement.id }).from(scopeStatement),
        addenda: await tx.select({ id: bidAddendum.id }).from(bidAddendum),
        deliveries: await tx.select({ id: bidDelivery.id }).from(bidDelivery),
      }),
      fx.testDb.db,
    );

    expect(seen.packages.map((row) => row.id)).toEqual([theirs.bidPackageId]);
    expect(seen.scope).toEqual([]);
    expect(seen.addenda).toEqual([]);
    expect(seen.deliveries).toEqual([]);

    // And the module's own read surface refuses by id, rather than returning
    // a row the RLS predicate happened to hide from a `select *`.
    const denied = await refusal(() => getBidPackageDetail(otherOwner, mine, fx.testDb.db));
    expect(denied.code).toBe("not_found");

    // The first company still sees its own — so the zero above is isolation
    // and not a broken fixture.
    const stillMine = await withCompany(
      fx.companyId,
      (tx) => tx.select({ id: bidPackage.id }).from(bidPackage).where(eq(bidPackage.id, mine)),
      fx.testDb.db,
    );
    expect(stillMine).toHaveLength(1);
  });
});

describe("the drizzle schema and the migrated catalog agree on every column type", () => {
  /**
   * WHY THIS IS ITS OWN CASE. `subcontract_value_cents` is the one money
   * column on this product that is `bigint` rather than `integer`, because a
   * commercial subcontract passes int4's $21,474,836.47 ceiling. The
   * round-trip case above proves the DATABASE holds one — but mutation
   * testing showed that changing only `src/db/schema/bidding.ts` to
   * `integer(...)`, leaving the migration at `bigint`, survives everything
   * (G1 report, M14b). Nothing in the suite compared the two.
   *
   * That drift matters beyond this column: `drizzle-kit generate` diffs the
   * SCHEMA against its snapshot, so a schema file that disagrees with what
   * was actually migrated is how the NEXT migration ends up carrying an
   * `ALTER COLUMN` nobody asked for. So this compares every column of the
   * four bidding tables, derived from both sides, rather than asserting one
   * column by name.
   */
  it("holds for every column of all four tables, derived from both sides", async () => {
    const tables = [bidPackage, scopeStatement, bidAddendum, bidDelivery];
    // Straight at the catalog, like src/db/rls-coverage.test.ts: `pg_attribute`
    // is not tenant data and needs no company scope.
    const actual = await fx.testDb.db.execute(sql`
      select cls.relname as table_name, att.attname as column_name,
             format_type(att.atttypid, att.atttypmod) as sql_type
      from pg_attribute att
      join pg_class cls on cls.oid = att.attrelid
      join pg_namespace ns on ns.oid = cls.relnamespace
      where ns.nspname = 'public' and cls.relkind = 'r'
        and att.attnum > 0 and not att.attisdropped
        and cls.relname in ('bid_package','scope_statement','bid_addendum','bid_delivery')
    `);
    const catalog = new Map(
      (actual.rows as unknown as { table_name: string; column_name: string; sql_type: string }[]).map(
        (row) => [`${row.table_name}.${row.column_name}`, row.sql_type],
      ),
    );
    expect(catalog.size).toBeGreaterThan(30);

    const mismatches: string[] = [];
    for (const table of tables) {
      const name = getTableName(table);
      for (const column of Object.values(getTableColumns(table))) {
        const key = `${name}.${column.name}`;
        const declared = column.getSQLType();
        const migrated = catalog.get(key);
        if (migrated === undefined) {
          mismatches.push(`${key}: declared ${declared}, absent from the migrated catalog`);
        } else if (migrated !== declared) {
          mismatches.push(`${key}: schema says ${declared}, the database says ${migrated}`);
        }
      }
    }
    expect(
      mismatches,
      "src/db/schema/bidding.ts and migration 0051 disagree. drizzle-kit diffs the SCHEMA, so the " +
        "next generated migration would carry an ALTER COLUMN nobody asked for.",
    ).toEqual([]);
  });
});

describe("the database is the last word, past the domain module entirely", () => {
  it("refuses a raw write that puts an outcome on an unsubmitted package", async () => {
    const bidPackageId = await newPackage("Raw outcome");
    expect(
      await caught(() =>
        withCompany(
          fx.companyId,
          (tx) => tx.execute(sql`update bid_package set outcome = 'awarded' where id = ${bidPackageId}`),
          fx.testDb.db,
        ),
      ),
    ).toMatch(/bid_package_outcome_check/);
  });

  it("refuses a raw write that puts a subcontract on a package that was not awarded", async () => {
    const bidPackageId = await newPackage("Raw subcontract");
    expect(
      await caught(() =>
        withCompany(
          fx.companyId,
          (tx) => tx.execute(sql`update bid_package set subcontract_value_cents = 1 where id = ${bidPackageId}`),
          fx.testDb.db,
        ),
      ),
    ).toMatch(/bid_package_subcontract_check/);
  });

  it("refuses a raw write that claims a submission with nobody and no time behind it", async () => {
    const bidPackageId = await newPackage("Raw submission");
    expect(
      await caught(() =>
        withCompany(
          fx.companyId,
          (tx) => tx.execute(sql`update bid_package set status = 'submitted' where id = ${bidPackageId}`),
          fx.testDb.db,
        ),
      ),
    ).toMatch(/bid_package_submission_check/);
  });

  it("refuses an UPDATE or a DELETE against the append-only delivery log, at BOTH layers", async () => {
    const { estimateId } = await makeEstimate(fx, fx.ownerId, [{ quantity: 3 }]);
    const bidPackageId = await newPackage("Append-only deliveries");
    await beginBidding(fx.owner, { bidPackageId }, fx.testDb.db);
    await attachEstimate(fx.owner, { bidPackageId, estimateId }, fx.testDb.db);
    const { bidDeliveryId } = await submitBid(
      fx.owner,
      { bidPackageId, method: "download", documentHash: "sha256:append" },
      fx.testDb.db,
      { complianceGate: cleanCompliance },
    );

    // GRANT layer: the application's own role has had UPDATE and DELETE
    // revoked, so it never reaches the trigger at all.
    expect(
      await caught(() =>
        withCompany(
          fx.companyId,
          (tx) => tx.update(bidDelivery).set({ documentHash: "sha256:rewritten" }).where(eq(bidDelivery.id, bidDeliveryId)),
          fx.testDb.db,
        ),
      ),
    ).toMatch(/permission denied/i);

    // TRIGGER layer: the privileged connection role, which a REVOKE cannot
    // reach — the half that catches a migration or a maintenance script.
    expect(
      await caught(() =>
        withoutTenant(
          (tx) => tx.update(bidDelivery).set({ documentHash: "sha256:rewritten" }).where(eq(bidDelivery.id, bidDeliveryId)),
          fx.testDb.db,
        ),
      ),
    ).toMatch(/append-only/i);
    expect(
      await caught(() =>
        withoutTenant((tx) => tx.delete(bidDelivery).where(eq(bidDelivery.id, bidDeliveryId)), fx.testDb.db),
      ),
    ).toMatch(/append-only/i);

    // Neither took effect.
    const [still] = await withCompany(
      fx.companyId,
      (tx) => tx.select().from(bidDelivery).where(eq(bidDelivery.id, bidDeliveryId)),
      fx.testDb.db,
    );
    expect(still!.documentHash).toBe("sha256:append");
  });

  it("refuses a DELETE of a submitted package, because FR-029 makes it permanent", async () => {
    const { estimateId } = await makeEstimate(fx, fx.ownerId, [{ quantity: 3 }]);
    const bidPackageId = await newPackage("Permanent record");
    await beginBidding(fx.owner, { bidPackageId }, fx.testDb.db);
    await attachEstimate(fx.owner, { bidPackageId, estimateId }, fx.testDb.db);
    await submitBid(fx.owner, { bidPackageId, method: "download", documentHash: "sha256:perm" }, fx.testDb.db, {
      complianceGate: cleanCompliance,
    });

    // As the privileged role, so the refusal is the guard's and not a GRANT's.
    expect(
      await caught(() =>
        withoutTenant((tx) => tx.execute(sql`delete from bid_package where id = ${bidPackageId}`), fx.testDb.db),
      ),
    ).toMatch(/permanent record/i);
    expect(await statusOf(bidPackageId)).toBe("submitted");
  });

  it("does NOT block deleting a package nobody ever submitted — the guard is conditional on purpose", async () => {
    const bidPackageId = await newPackage("Opened by mistake");
    await withCompany(
      fx.companyId,
      (tx) => tx.execute(sql`delete from bid_package where id = ${bidPackageId}`),
      fx.testDb.db,
    );
    const remaining = await listBidPackages(fx.owner, fx.testDb.db);
    expect(remaining.map((row) => row.id)).not.toContain(bidPackageId);
  });

  /**
   * The two of migration 0051's eighteen CHECKs that survived removal with the
   * suite green (G1 review, L7, mutations RG07 and RG08). Three of their
   * siblings were already driven raw above, which is what made the omission a
   * gap rather than a policy.
   */
  it("refuses a raw emailed delivery with nobody to email", async () => {
    const { estimateId } = await makeEstimate(fx, fx.ownerId, [{ quantity: 3 }]);
    const bidPackageId = await newPackage("Raw email with no recipient");
    await beginBidding(fx.owner, { bidPackageId }, fx.testDb.db);
    await attachEstimate(fx.owner, { bidPackageId, estimateId }, fx.testDb.db);
    await submitBid(fx.owner, { bidPackageId, method: "download", documentHash: "sha256:rec" }, fx.testDb.db, {
      complianceGate: cleanCompliance,
    });

    expect(
      await caught(() =>
        withCompany(
          fx.companyId,
          (tx) =>
            tx.execute(sql`
              insert into bid_delivery (company_id, bid_package_id, method, document_hash, delivery_status)
              values (${fx.companyId}, ${bidPackageId}, 'email', 'sha256:rec', 'sent')
            `),
          fx.testDb.db,
        ),
      ),
    ).toMatch(/bid_delivery_recipient_check/);

    // And the module says the same thing in words, rather than letting a
    // 23514 out (G1 review, L4).
    const refused = await refusal(() =>
      recordBidDelivery(fx.owner, { bidPackageId, method: "email", documentHash: "sha256:rec" }, fx.testDb.db),
    );
    expect(refused.code).toBe("invalid_input");
    expect(refused.message).toMatch(/who it went to/);
  });

  it("refuses a raw submission that names no submitter", async () => {
    const bidPackageId = await newPackage("Raw submission without a person");
    expect(
      await caught(() =>
        withCompany(
          fx.companyId,
          (tx) =>
            tx.execute(
              sql`update bid_package set status = 'submitted', submitted_at = now() where id = ${bidPackageId}`,
            ),
          fx.testDb.db,
        ),
      ),
    ).toMatch(/bid_package_submitted_by_check/);
  });
});

describe("the refusals this module makes that nothing held it to", () => {
  /**
   * Five mutations survived the review's subset because the behaviour they
   * removed was asserted nowhere (G1 review, L8). Each is a refusal the module
   * genuinely makes, and each is now driven.
   */
  it("refuses to record a delivery of a bid nobody has submitted (RG09)", async () => {
    const { estimateId } = await makeEstimate(fx, fx.ownerId, [{ quantity: 3 }]);
    const bidPackageId = await newPackage("Delivery before submission");
    await beginBidding(fx.owner, { bidPackageId }, fx.testDb.db);
    await attachEstimate(fx.owner, { bidPackageId, estimateId }, fx.testDb.db);

    const error = await refusal(() =>
      recordBidDelivery(fx.owner, { bidPackageId, method: "download", documentHash: "sha256:early" }, fx.testDb.db),
    );
    expect(error.code).toBe("wrong_status");
    expect(error.message).toContain("has not been submitted");

    const deliveries = await withCompany(
      fx.companyId,
      (tx) => tx.select().from(bidDelivery).where(eq(bidDelivery.bidPackageId, bidPackageId)),
      fx.testDb.db,
    );
    expect(deliveries).toEqual([]);
  });

  it("refuses a re-delivery claiming a DIFFERENT document from the one submitted (L5)", async () => {
    const { estimateId } = await makeEstimate(fx, fx.ownerId, [{ quantity: 3 }]);
    const bidPackageId = await newPackage("Substituted document");
    await beginBidding(fx.owner, { bidPackageId }, fx.testDb.db);
    await attachEstimate(fx.owner, { bidPackageId, estimateId }, fx.testDb.db);
    await submitBid(fx.owner, { bidPackageId, method: "download", documentHash: "sha256:sent" }, fx.testDb.db, {
      complianceGate: cleanCompliance,
    });

    const error = await refusal(() =>
      recordBidDelivery(fx.owner, { bidPackageId, method: "download", documentHash: "sha256:other" }, fx.testDb.db),
    );
    expect(error.code).toBe("invalid_input");
    // Both hashes named, because "these do not match" without them is not
    // something a person can act on.
    expect(error.message).toContain("sha256:sent");
    expect(error.message).toContain("sha256:other");

    // The SAME document re-delivered is fine — that is the whole point of
    // FR-029d's re-download and FR-029e's second attempt.
    await recordBidDelivery(fx.owner, { bidPackageId, method: "download", documentHash: "sha256:sent" }, fx.testDb.db);
    const deliveries = await withCompany(
      fx.companyId,
      (tx) => tx.select().from(bidDelivery).where(eq(bidDelivery.bidPackageId, bidPackageId)),
      fx.testDb.db,
    );
    expect(deliveries).toHaveLength(2);
  });

  it("refuses to submit a package the deadline sweep already marked missed (RG10)", async () => {
    const past = new Date("2026-01-01T14:00:00.000Z");
    const { estimateId } = await makeEstimate(fx, fx.ownerId, [{ quantity: 3 }]);
    const bidPackageId = await newPackage("Swept then submitted", past);
    await beginBidding(fx.owner, { bidPackageId }, fx.testDb.db);
    await attachEstimate(fx.owner, { bidPackageId, estimateId }, fx.testDb.db);
    await markOverdueBidPackagesMissed(fx.companyId, new Date("2026-06-01T00:00:00.000Z"), fx.testDb.db);
    expect(await statusOf(bidPackageId)).toBe("missed");

    const error = await refusal(() =>
      submitBid(fx.owner, { bidPackageId, method: "download", documentHash: "sha256:late" }, fx.testDb.db, {
        complianceGate: cleanCompliance,
      }),
    );
    expect(error.code).toBe("wrong_status");
    expect(error.message).toContain("missed");
    expect(await statusOf(bidPackageId)).toBe("missed");
  });

  it("sweeps a package due EXACTLY at the sweep's instant — FR-028's 'once its due time passes' (RG15)", async () => {
    const dueAt = new Date("2026-03-01T14:00:00.000Z");
    const onTheLine = await newPackage("Due exactly now", dueAt);
    const aSecondLater = await newPackage("Due one second later", new Date(dueAt.getTime() + 1000));

    const swept = await markOverdueBidPackagesMissed(fx.companyId, dueAt, fx.testDb.db);
    expect(swept).toContain(onTheLine);
    expect(swept).not.toContain(aSecondLater);
    expect(await statusOf(aSecondLater)).toBe("invited");
  });

  /**
   * L3 — "the latest delivery" must be an ANSWER, not whatever the heap
   * returned. `sent_at` is caller-supplied (`submitBid` passes `options.now`,
   * and T074's job will pass the provider's timestamp), so two attempts can
   * genuinely share an instant.
   *
   * THE IDS ARE CHOSEN, and that is the whole point of this case. The first
   * version of it let the module mint random uuids and asserted the returned
   * order equalled those ids sorted descending — which passes about half the
   * time whatever the query does, and it survived its own mutation on the
   * first pass of this round's table (FX11). The rows below are written raw
   * with ids picked so that the one inserted FIRST is the one that must come
   * LAST: without the `id` tiebreaker the sort has nothing to separate them
   * and returns them in the order they were written, which is the order this
   * case refuses.
   */
  it("orders deliveries deterministically when two attempts share an instant (L3)", async () => {
    const { estimateId } = await makeEstimate(fx, fx.ownerId, [{ quantity: 3 }]);
    const bidPackageId = await newPackage("Two attempts, one instant");
    await beginBidding(fx.owner, { bidPackageId }, fx.testDb.db);
    await attachEstimate(fx.owner, { bidPackageId, estimateId }, fx.testDb.db);

    const submittedAt = new Date("2026-09-20T11:00:00.000Z");
    const submission = await submitBid(
      fx.owner,
      { bidPackageId, method: "download", documentHash: "sha256:tie" },
      fx.testDb.db,
      { complianceGate: cleanCompliance, now: submittedAt },
    );

    const sameInstant = new Date("2026-09-20T12:00:00.000Z");
    const writtenFirst = "11111111-1111-4111-8111-111111111111";
    const writtenSecond = "99999999-9999-4999-8999-999999999999";
    for (const id of [writtenFirst, writtenSecond]) {
      await withCompany(
        fx.companyId,
        (tx) =>
          tx.insert(bidDelivery).values({
            id,
            companyId: fx.companyId,
            bidPackageId,
            method: "download",
            sentAt: sameInstant,
            documentHash: "sha256:tie",
            deliveryStatus: "recorded",
            sentBy: fx.ownerId,
          }),
        fx.testDb.db,
      );
    }

    const detail = await getBidPackageDetail(fx.owner, bidPackageId, fx.testDb.db);
    expect(detail.deliveries.map((row) => row.sentAt)).toEqual([sameInstant, sameInstant, submittedAt]);
    expect(detail.deliveries.map((row) => row.id)).toEqual([writtenSecond, writtenFirst, submission.bidDeliveryId]);
  });

  /**
   * The sweep's OWN predicate, driven directly — the same reason the rowcount
   * guard is driven directly above. With one connection a test always trips
   * the SELECT first, so `due_at <= now` in the UPDATE can only be exercised
   * by calling the helper with the guard the sweep passes it (G1 review, L1,
   * and item 4 of the T075 ruling).
   */
  it("the guarded write honours an extra predicate, so a package whose deadline moved is not swept", async () => {
    const bidPackageId = await newPackage("Deadline moved under the sweep", new Date("2027-05-01T14:00:00.000Z"));
    const now = new Date("2026-06-01T00:00:00.000Z");

    const moved = await withCompany(
      fx.companyId,
      (tx) =>
        transitionBidPackageInTx(
          tx,
          bidPackageId,
          ["invited"],
          { status: "missed" },
          sql`${bidPackage.dueAt} <= ${now}`,
        ),
      fx.testDb.db,
    );

    expect(moved).toBe(false);
    expect(await statusOf(bidPackageId)).toBe("invited");
  });

  /**
   * ...AND THE SWEEP ACTUALLY PASSES IT. The case above proves the HELPER
   * honours a guard; it says nothing about whether `markOverdueBidPackagesMissed`
   * hands one over, and with a single connection nothing behavioural can — the
   * SELECT and the UPDATE share the same `now`, so no test can make them
   * disagree. That is exactly how the docstring came to describe a predicate
   * that was not there (G1 review, L1).
   *
   * So the call site is read from the source, the shape `markup-writers.test.ts`
   * uses for the writers it cannot otherwise reach. Weaker than a behavioural
   * proof and honest about being the only one available; between them the two
   * halves cover both the helper and its caller.
   */
  it("the sweep hands the guarded write its due_at predicate, read from the source", () => {
    const source = readFileSync(
      fileURLToPath(new URL("./index.ts", import.meta.url)),
      "utf8",
    );
    // Non-vacuity: the file is real and the sweep is in it.
    expect(source.length).toBeGreaterThan(10_000);
    expect(source).toContain("export async function markOverdueBidPackagesMissed");

    const sweepCall = source.match(
      /transitionBidPackageInTx\(\s*tx,\s*candidate\.id,[\s\S]{0,400}?\);/,
    );
    expect(sweepCall, "the sweep no longer calls the guarded write in a shape this test recognises").not.toBeNull();
    expect(
      sweepCall![0],
      "FR-028's sweep must put `due_at <= now` in the UPDATE's own predicate, not only in the query that found the row.",
    ).toContain("dueAt} <= ${now}");
  });
});
