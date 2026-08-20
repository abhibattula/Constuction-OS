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
import { withCompany, withoutTenant } from "@/db/tenancy";
import { createBiddingFixture, makeEstimate, type BiddingFixture } from "@/test/bidding-fixtures";
import {
  attachEstimate,
  beginBidding,
  BidDomainError,
  createBidPackage,
  getBidPackageDetail,
  listBidPackages,
  markOverdueBidPackagesMissed,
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
});
