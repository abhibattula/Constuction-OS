/**
 * Estimate totals money math (T025), failing-first per the TDD order in
 * .superpowers/sdd/tasks/group-F-brief.md: this file is committed BEFORE
 * src/modules/estimate/totals.ts exists, so it fails on module resolution.
 * T035 implements totals.ts to make these pass.
 *
 * All money is integer cents; all rounding is half-up at the line level
 * (binding decision 2 in the brief). `computeLineAmounts`/
 * `computeEstimateTotals` are pure functions — no DB dependency — so this
 * file needs zero env vars and no database.
 *
 * The final describe block (added alongside the T035 implementation, per
 * that task's "with test" requirement) proves `recomputeEstimateTotals` —
 * the persistence layer wrapping this math — on real Postgres (pglite).
 */
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { z } from "zod";
import { withCompany, withoutTenant } from "@/db";
import { company } from "@/db/schema/company";
import { customer } from "@/db/schema/customer";
import { estimate, estimateLine } from "@/db/schema/estimate";
import { property } from "@/db/schema/property";
import { appUser } from "@/db/schema/user";
import type { Session } from "@/lib/auth";
import { createTestDb, type TestDb } from "@/test/db";
import { computeEstimateTotals, computeLineAmounts, recomputeEstimateTotals, type LineAmounts } from "./totals";

describe("computeLineAmounts", () => {
  it("computes cost and customer price for a simple whole-unit line", () => {
    const result = computeLineAmounts({ quantity: 10, unitCostCents: 500, markupBps: 3000 });
    expect(result.costCents).toBe(5000); // 10 * 500
    expect(result.customerPriceCents).toBe(6500); // 5000 * 1.30
  });

  it("handles fractional quantities (33.333 sq)", () => {
    const result = computeLineAmounts({ quantity: 33.333, unitCostCents: 12000, markupBps: 3500 });
    // cost = 33.333 * 12000 = 399996.0 cents exactly
    expect(result.costCents).toBe(399996);
    // price = 399996 * 1.35 = 539994.6 -> half-up -> 539995
    expect(result.customerPriceCents).toBe(539995);
  });

  it("rounds a 0.5-cent cost boundary half-up", () => {
    const result = computeLineAmounts({ quantity: 0.5, unitCostCents: 1, markupBps: 0 });
    expect(result.costCents).toBe(1); // 0.5 rounds up to 1
  });

  it("rounds a 0.5-cent customer-price boundary half-up", () => {
    // 100 * (1 + 50/10000) = 100.5 -> half-up -> 101
    const result = computeLineAmounts({ quantity: 1, unitCostCents: 100, markupBps: 50 });
    expect(result.customerPriceCents).toBe(101);
  });

  it("applies zero markup (customer price equals cost)", () => {
    const result = computeLineAmounts({ quantity: 12, unitCostCents: 2599, markupBps: 0 });
    expect(result.customerPriceCents).toBe(result.costCents);
  });

  it("handles a zero quantity line (contributes nothing)", () => {
    const result = computeLineAmounts({ quantity: 0, unitCostCents: 5000, markupBps: 2000 });
    expect(result).toEqual({ costCents: 0, customerPriceCents: 0 });
  });

  it("rejects a negative quantity", () => {
    expect(() => computeLineAmounts({ quantity: -1, unitCostCents: 100, markupBps: 0 })).toThrow(z.ZodError);
  });

  it("rejects a negative unit cost", () => {
    expect(() => computeLineAmounts({ quantity: 1, unitCostCents: -100, markupBps: 0 })).toThrow(z.ZodError);
  });

  it("rejects a negative markup", () => {
    expect(() => computeLineAmounts({ quantity: 1, unitCostCents: 100, markupBps: -1 })).toThrow(z.ZodError);
  });

  it("rejects non-finite quantities", () => {
    expect(() => computeLineAmounts({ quantity: Infinity, unitCostCents: 100, markupBps: 0 })).toThrow(z.ZodError);
    expect(() => computeLineAmounts({ quantity: Number.NaN, unitCostCents: 100, markupBps: 0 })).toThrow(z.ZodError);
  });

  it("rejects non-integer unit cost or markup (cents/bps are integers)", () => {
    expect(() => computeLineAmounts({ quantity: 1, unitCostCents: 100.5, markupBps: 0 })).toThrow(z.ZodError);
    expect(() => computeLineAmounts({ quantity: 1, unitCostCents: 100, markupBps: 0.5 })).toThrow(z.ZodError);
  });
});

describe("computeEstimateTotals", () => {
  it("returns all zeros for zero lines", () => {
    const totals = computeEstimateTotals([], 825);
    expect(totals).toEqual({
      subtotalCents: 0,
      taxCents: 0,
      totalCents: 0,
      totalCostCents: 0,
      grossProfitCents: 0,
      marginBps: 0,
    });
  });

  it("computes tax at 0 bps (no tax)", () => {
    const lines: LineAmounts[] = [{ costCents: 1000, customerPriceCents: 1300 }];
    const totals = computeEstimateTotals(lines, 0);
    expect(totals.taxCents).toBe(0);
    expect(totals.totalCents).toBe(1300);
  });

  it("computes tax at 825 bps (8.25%)", () => {
    const lines: LineAmounts[] = [{ costCents: 100000, customerPriceCents: 130000 }];
    const totals = computeEstimateTotals(lines, 825);
    // 130000 * 0.0825 = 10725 exactly
    expect(totals.taxCents).toBe(10725);
    expect(totals.totalCents).toBe(140725);
  });

  it("sums multiple lines for subtotal/cost/profit/margin", () => {
    const lines: LineAmounts[] = [
      { costCents: 1000, customerPriceCents: 1300 },
      { costCents: 2000, customerPriceCents: 2800 },
    ];
    const totals = computeEstimateTotals(lines, 0);
    expect(totals.subtotalCents).toBe(4100);
    expect(totals.totalCostCents).toBe(3000);
    expect(totals.grossProfitCents).toBe(1100);
    expect(totals.marginBps).toBe(Math.round((1100 * 10000) / 4100));
  });

  it("handles a loss-making estimate (cost exceeds price) without throwing", () => {
    const lines: LineAmounts[] = [{ costCents: 5000, customerPriceCents: 4000 }];
    const totals = computeEstimateTotals(lines, 0);
    expect(totals.grossProfitCents).toBe(-1000);
    expect(totals.marginBps).toBeLessThan(0);
  });

  it("rejects a negative tax rate", () => {
    expect(() => computeEstimateTotals([], -1)).toThrow(z.ZodError);
  });

  it("rejects a non-integer tax rate", () => {
    expect(() => computeEstimateTotals([], 82.5)).toThrow(z.ZodError);
  });
});

describe("property test: no float drift vs an independent BigInt reference", () => {
  // Deterministic PRNG (mulberry32) so the property test is reproducible,
  // not flaky.
  function mulberry32(seed: number): () => number {
    let state = seed;
    return () => {
      state |= 0;
      state = (state + 0x6d2b79f5) | 0;
      let t = Math.imul(state ^ (state >>> 15), 1 | state);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  }

  /**
   * Independent reference implementation: exact rational arithmetic via
   * BigInt, structured directly against the decimal string (never routes
   * quantity through a float multiply/divide chain), so it cannot share a
   * float-drift bug with the production implementation.
   */
  function referenceLineAmounts(
    quantity: number,
    unitCostCents: number,
    markupBps: number,
  ): { costCents: number; customerPriceCents: number } {
    const [whole, frac = "000"] = quantity.toFixed(3).split(".");
    const quantityMilli = BigInt(whole!) * 1000n + BigInt(frac.padEnd(3, "0"));
    const unitCostCentsBig = BigInt(unitCostCents);
    const markupBpsBig = BigInt(markupBps);

    const costCents = halfUpDivide(quantityMilli * unitCostCentsBig, 1000n);
    const customerPriceCents = halfUpDivide(
      quantityMilli * unitCostCentsBig * (10_000n + markupBpsBig),
      10_000_000n,
    );

    return { costCents: Number(costCents), customerPriceCents: Number(customerPriceCents) };
  }

  function halfUpDivide(numerator: bigint, denominator: bigint): bigint {
    // Both operands are non-negative for every input this property test
    // generates (quantity/unitCostCents/markupBps are all >= 0).
    return (numerator * 2n + denominator) / (denominator * 2n);
  }

  it("matches the BigInt reference across 300 random lines, including large values", () => {
    const rand = mulberry32(20260808);
    for (let i = 0; i < 300; i++) {
      const quantity = Math.round(rand() * 100_000 * 1000) / 1000; // up to 100,000, 3 decimals
      const unitCostCents = Math.floor(rand() * 5_000_000); // up to $50,000/unit
      const markupBps = Math.floor(rand() * 100_000); // up to 1000% markup

      const actual = computeLineAmounts({ quantity, unitCostCents, markupBps });
      const expected = referenceLineAmounts(quantity, unitCostCents, markupBps);

      expect(actual).toEqual(expected);
    }
  });
});

describe("recomputeEstimateTotals (pglite integration)", () => {
  let testDb: TestDb;
  let session: Session;
  let ownerId: string;
  let salesId: string;
  let estimateId: string;
  let lineAId: string;
  let lineBId: string;

  beforeAll(async () => {
    testDb = await createTestDb();

    const companyId = await withoutTenant(async (tx) => {
      const [row] = await tx
        .insert(company)
        .values({ name: "India Roofing", slug: "india-roofing" })
        .returning({ id: company.id });
      return row!.id;
    }, testDb.db);

    const setup = await withCompany(
      companyId,
      async (tx) => {
        const [owner] = await tx
          .insert(appUser)
          .values({ companyId, email: "owner@india-roofing.test", name: "Owner", role: "owner_office" })
          .returning({ id: appUser.id });
        const [sales] = await tx
          .insert(appUser)
          .values({ companyId, email: "sales@india-roofing.test", name: "Sales", role: "sales" })
          .returning({ id: appUser.id });
        const [cust] = await tx
          .insert(customer)
          .values({ companyId, primaryName: "Concurrency Test Customer" })
          .returning({ id: customer.id });
        const [prop] = await tx
          .insert(property)
          .values({
            companyId,
            customerId: cust!.id,
            addressLine1: "1 Test Way",
            city: "Testville",
            state: "TX",
            zip: "78700",
          })
          .returning({ id: property.id });
        const [est] = await tx
          .insert(estimate)
          .values({ companyId, propertyId: prop!.id, createdBy: owner!.id, jobType: "replacement", taxRateBps: 0 })
          .returning({ id: estimate.id });
        const [lineA] = await tx
          .insert(estimateLine)
          .values({
            companyId,
            estimateId: est!.id,
            position: 1,
            description: "Line A",
            quantity: 10,
            unit: "sq",
            unitCostCents: 10000,
            markupBps: 0,
            source: "manual",
            updatedBy: owner!.id,
          })
          .returning({ id: estimateLine.id });
        const [lineB] = await tx
          .insert(estimateLine)
          .values({
            companyId,
            estimateId: est!.id,
            position: 2,
            description: "Line B",
            quantity: 5,
            unit: "sq",
            unitCostCents: 20000,
            markupBps: 0,
            source: "manual",
            updatedBy: owner!.id,
          })
          .returning({ id: estimateLine.id });
        return {
          ownerId: owner!.id,
          salesId: sales!.id,
          estimateId: est!.id,
          lineAId: lineA!.id,
          lineBId: lineB!.id,
        };
      },
      testDb.db,
    );

    ownerId = setup.ownerId;
    salesId = setup.salesId;
    estimateId = setup.estimateId;
    lineAId = setup.lineAId;
    lineBId = setup.lineBId;
    session = { userId: ownerId, companyId, role: "owner_office" };
  }, 60_000);

  afterAll(async () => {
    await testDb.close();
  });

  it("computes totals matching the pure function for the seeded lines", async () => {
    const result = await recomputeEstimateTotals(session, estimateId, testDb.db);
    const expected = computeEstimateTotals(
      [
        computeLineAmounts({ quantity: 10, unitCostCents: 10000, markupBps: 0 }),
        computeLineAmounts({ quantity: 5, unitCostCents: 20000, markupBps: 0 }),
      ],
      0,
    );
    expect(result.subtotalCents).toBe(expected.subtotalCents);
    expect(result.totalCostCents).toBe(expected.totalCostCents);
    expect(result.lineCount).toBe(2);
  });

  it(
    "excludes rejected lines from every total (group-H-brief.md binding decision 5 — a deliberate, " +
      "documented semantic), while a non-rejected line's totals are unaffected",
    async () => {
      await withCompany(
        session.companyId,
        (tx) => tx.update(estimateLine).set({ reviewState: "rejected" }).where(eq(estimateLine.id, lineBId)),
        testDb.db,
      );

      const result = await recomputeEstimateTotals(session, estimateId, testDb.db);
      const expected = computeEstimateTotals([computeLineAmounts({ quantity: 10, unitCostCents: 10000, markupBps: 0 })], 0);

      expect(result.subtotalCents).toBe(expected.subtotalCents);
      expect(result.totalCostCents).toBe(expected.totalCostCents);
      expect(result.lineCount).toBe(1); // line B excluded, not just zeroed

      // Restore for later tests in this describe block.
      await withCompany(
        session.companyId,
        (tx) => tx.update(estimateLine).set({ reviewState: "accepted" }).where(eq(estimateLine.id, lineBId)),
        testDb.db,
      );
    },
  );

  it("throws for an estimate id that does not exist", async () => {
    await expect(
      recomputeEstimateTotals(session, "00000000-0000-4000-8000-000000000000", testDb.db),
    ).rejects.toThrow(/not found/);
  });

  it(
    "stays consistent under application-level interleaved per-line writes — pglite is a single " +
      "connection, so true concurrent transactions cannot be exercised here; this simulates the " +
      "interleaving SEQUENCE an app server would observe under real concurrency (two independent " +
      "read-modify-write cycles racing on different lines, applied out of session order) and " +
      "asserts the property that matters: recompute reflects both final writes, and neither " +
      "line's updated_by is clobbered by the other line's writer",
    async () => {
      // "Session 1" (owner) begins editing line A: reads current state first.
      const lineABefore = await withCompany(
        session.companyId,
        (tx) => tx.select().from(estimateLine).where(eq(estimateLine.id, lineAId)),
        testDb.db,
      );
      expect(lineABefore).toHaveLength(1);

      // "Session 2" (sales) fully completes its edit to line B in between.
      await withCompany(
        session.companyId,
        (tx) => tx.update(estimateLine).set({ quantity: 8, updatedBy: salesId }).where(eq(estimateLine.id, lineBId)),
        testDb.db,
      );

      // "Session 1" now completes its edit to line A, based on the state it read earlier —
      // interleaved with (not overwritten by) session 2's line B write.
      await withCompany(
        session.companyId,
        (tx) => tx.update(estimateLine).set({ quantity: 15, updatedBy: ownerId }).where(eq(estimateLine.id, lineAId)),
        testDb.db,
      );

      const result = await recomputeEstimateTotals(session, estimateId, testDb.db);
      const expected = computeEstimateTotals(
        [
          computeLineAmounts({ quantity: 15, unitCostCents: 10000, markupBps: 0 }),
          computeLineAmounts({ quantity: 8, unitCostCents: 20000, markupBps: 0 }),
        ],
        0,
      );
      expect(result.subtotalCents).toBe(expected.subtotalCents);
      expect(result.totalCostCents).toBe(expected.totalCostCents);

      const finalLines = await withCompany(
        session.companyId,
        (tx) =>
          tx
            .select({ id: estimateLine.id, updatedBy: estimateLine.updatedBy, quantity: estimateLine.quantity })
            .from(estimateLine)
            .where(eq(estimateLine.estimateId, estimateId)),
        testDb.db,
      );
      const finalLineA = finalLines.find((l) => l.id === lineAId);
      const finalLineB = finalLines.find((l) => l.id === lineBId);
      expect(finalLineA?.updatedBy).toBe(ownerId);
      expect(finalLineB?.updatedBy).toBe(salesId);
      expect(finalLineA?.quantity).toBe(15);
      expect(finalLineB?.quantity).toBe(8);
    },
  );
});
