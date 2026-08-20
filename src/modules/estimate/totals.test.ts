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
import { estimate, estimateLine, unclassifiedLineCost } from "@/db/schema/estimate";
import { property } from "@/db/schema/property";
import { appUser } from "@/db/schema/user";
import type { Session } from "@/lib/auth";
import { createTestDb, type TestDb } from "@/test/db";
import {
  computeEstimateTotals,
  computeLineAmounts,
  pricingContextFromEstimate,
  recomputeEstimateTotals,
  type LineAmounts,
} from "./totals";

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
    // T013 added three aggregates to this shape: the tax BASE (which the
    // tax basis can now narrow), the labor component cost, and the labor
    // hours per-labor-hour overhead will divide by. All three are zero here
    // for the same reason the rest are, and all three are zero for every
    // estimate migrated by feature 002 — which is what makes the addition
    // neutral rather than a behaviour change.
    // T059/T060 added eight more: the four intermediate figures of the
    // cost-plus computation (contingency, overhead, burdened, profit), the
    // three rollups for line types that are priced but are part of no total,
    // and the per-line allocation. All of them are zero (or empty) here for
    // the same reason the rest are, and all of them are zero for every
    // estimate migrated by feature 002 — which is what makes the addition
    // neutral rather than a behaviour change.
    expect(totals).toEqual({
      subtotalCents: 0,
      taxBaseCents: 0,
      taxCents: 0,
      totalCents: 0,
      totalCostCents: 0,
      totalLaborCostCents: 0,
      totalLaborHours: 0,
      grossProfitCents: 0,
      marginBps: 0,
      contingencyCents: 0,
      overheadCents: 0,
      burdenedCostCents: 0,
      profitCents: 0,
      alternateTotalCents: 0,
      optionalTotalCents: 0,
      unitPriceTotalCents: 0,
      linePriceCents: [],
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
            // Migration 0048 enforces the pre-waste quantity and the
            // component sum on every row, from every writer.
            baseQuantity: 10,
            unit: "sq",
            unitCostCents: 10000,
            ...unclassifiedLineCost(10000),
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
            baseQuantity: 5,
            unit: "sq",
            unitCostCents: 20000,
            ...unclassifiedLineCost(20000),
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
  });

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

/**
 * T013 — the component and pricing-context seam. Everything here is
 * OPTIONAL, and the first test is the one that matters most: omitting it all
 * has to leave the shipped behaviour not merely equal but identical.
 */
/**
 * H3 — THE EIGHT COLUMNS, AND THE ONE THAT WENT MISSING WITHOUT A TEST.
 *
 * `pricingContextFromEstimate` is the one conversion from an `estimate` row
 * to the math's inputs, and its return type now forbids DROPPING a field
 * (`Required<EstimatePricingContext>`). A wrong VALUE still compiles — a
 * hardcoded `taxBasis: "full_subtotal"` reads identically to the compiler —
 * and that is what this case is for. It costs FR-022: an estimate stored
 * `material_only` taxed on the full subtotal by the writer, the builder's
 * read, the proposal's pricing authority and the proposal builder alike.
 *
 * The row is deliberately non-neutral in EVERY field, so a copy that silently
 * substitutes a default is a different value rather than the same one.
 */
describe("pricingContextFromEstimate copies all eight pricing columns off the row", () => {
  const ROW = {
    pricingMode: "cost_plus",
    overheadMethod: "per_labor_hour",
    overheadRateCentsPerHour: 9550,
    overheadBps: 1337,
    profitMethod: "margin",
    profitBps: 1500,
    contingencyBps: 500,
    taxBasis: "material_only",
  } as const;

  it("returns the row's own values, field for field", () => {
    expect(pricingContextFromEstimate(ROW)).toEqual(ROW);
  });

  it("returns every field the math reads — a context missing one falls back to a neutral default silently", () => {
    expect(Object.keys(pricingContextFromEstimate(ROW)).sort()).toEqual(
      [
        "contingencyBps",
        "overheadBps",
        "overheadMethod",
        "overheadRateCentsPerHour",
        "pricingMode",
        "profitBps",
        "profitMethod",
        "taxBasis",
      ].sort(),
    );
  });

  it("the tax basis it carries is the one that decides the tax base — not the default", () => {
    // Two lines, one all material, one all labour, at a 1000 bps rate. Under
    // `material_only` the base is the material share alone.
    //   material line  10 x 1000 = 10 000 cost, price 10 000, all material
    //   labour line    10 x 1000 = 10 000 cost, price 10 000, no material
    //   full_subtotal  tax base 20 000, tax 2 000
    //   material_only  tax base 10 000, tax 1 000
    const lines = [
      computeLineAmounts({
        quantity: 10,
        unitCostCents: 1000,
        markupBps: 0,
        components: { materialCents: 1000, laborCents: 0, equipmentCents: 0, subCents: 0, otherCents: 0 },
      }),
      computeLineAmounts({
        quantity: 10,
        unitCostCents: 1000,
        markupBps: 0,
        components: { materialCents: 0, laborCents: 1000, equipmentCents: 0, subCents: 0, otherCents: 0 },
      }),
    ];
    const materialOnly = { ...ROW, pricingMode: "line_markup" as const, overheadMethod: "none" as const, contingencyBps: 0, profitBps: 0 };

    expect(computeEstimateTotals(lines, 1000, pricingContextFromEstimate(materialOnly)).taxCents).toBe(1000);
    expect(computeEstimateTotals(lines, 1000, pricingContextFromEstimate({ ...materialOnly, taxBasis: "full_subtotal" })).taxCents).toBe(2000);
  });
});

describe("optional cost components and pricing context (T013)", () => {
  const COMPONENTS = { materialCents: 6000, laborCents: 3500, equipmentCents: 500, subCents: 0, otherCents: 0 };

  it("a call with no components returns exactly the two keys it always returned", () => {
    const result = computeLineAmounts({ quantity: 3, unitCostCents: 10_000, markupBps: 2000 });
    expect(Object.keys(result).sort()).toEqual(["costCents", "customerPriceCents"]);
  });

  it("rejects components that do not sum to unitCostCents — including one cent short", () => {
    expect(() =>
      computeLineAmounts({
        quantity: 1,
        unitCostCents: 10_000,
        markupBps: 0,
        components: { ...COMPONENTS, materialCents: 5999 },
      }),
    ).toThrow(z.ZodError);
  });

  it("computes the labor share and the material price share when components are supplied", () => {
    const result = computeLineAmounts({
      quantity: 3,
      unitCostCents: 10_000,
      markupBps: 2000,
      components: COMPONENTS,
      laborHours: 4.5,
      taxable: true,
    });
    // Unchanged: cost 3 * 10000 = 30000; price 30000 * 1.2 = 36000.
    expect(result.costCents).toBe(30_000);
    expect(result.customerPriceCents).toBe(36_000);
    // Step 9: round_half_up(3 * 3500) = 10500.
    expect(result.lineLaborCostCents).toBe(10_500);
    // Step 19's material share: round_half_up(36000 * 6000 / 10000) = 21600.
    expect(result.materialPriceCents).toBe(21_600);
    expect(result.laborHours).toBe(4.5);
  });

  it("a zero-cost line has no material share to tax rather than dividing by zero", () => {
    const result = computeLineAmounts({
      quantity: 5,
      unitCostCents: 0,
      markupBps: 3000,
      components: { materialCents: 0, laborCents: 0, equipmentCents: 0, subCents: 0, otherCents: 0 },
    });
    expect(result.materialPriceCents).toBe(0);
    expect(result.costCents).toBe(0);
  });

  it("the default tax basis taxes the whole subtotal — byte-identical to the shipped behaviour", () => {
    const lines: LineAmounts[] = [
      { costCents: 1000, customerPriceCents: 1300 },
      { costCents: 2000, customerPriceCents: 2800 },
    ];
    const withoutContext = computeEstimateTotals(lines, 825);
    const withExplicitDefault = computeEstimateTotals(lines, 825, { taxBasis: "full_subtotal" });
    expect(withExplicitDefault).toEqual(withoutContext);
    expect(withoutContext.taxBaseCents).toBe(4100);
    expect(withoutContext.taxCents).toBe(Math.round((4100 * 825) / 10000));
  });

  it("`material_only` taxes the material share; `none` taxes nothing; the subtotal is untouched by either", () => {
    const lines: LineAmounts[] = [
      { costCents: 30_000, customerPriceCents: 36_000, materialPriceCents: 21_600 },
      { costCents: 10_000, customerPriceCents: 12_000, materialPriceCents: 0 },
    ];
    const full = computeEstimateTotals(lines, 1000);
    const material = computeEstimateTotals(lines, 1000, { taxBasis: "material_only" });
    const none = computeEstimateTotals(lines, 1000, { taxBasis: "none" });

    expect(full.taxBaseCents).toBe(48_000);
    expect(material.taxBaseCents).toBe(21_600);
    expect(none.taxBaseCents).toBe(0);
    expect(material.taxCents).toBe(2160);
    expect(none.taxCents).toBe(0);
    // The tax basis narrows what is TAXED. It never moves what is CHARGED.
    for (const totals of [full, material, none]) {
      expect(totals.subtotalCents).toBe(48_000);
      expect(totals.totalCostCents).toBe(40_000);
    }
  });

  it("a non-taxable line leaves the tax base but stays in the subtotal (FR-022)", () => {
    const lines: LineAmounts[] = [
      { costCents: 10_000, customerPriceCents: 13_000 },
      { costCents: 20_000, customerPriceCents: 28_000, taxable: false },
    ];
    const totals = computeEstimateTotals(lines, 1000);
    expect(totals.subtotalCents).toBe(41_000);
    expect(totals.taxBaseCents).toBe(13_000);
    expect(totals.taxCents).toBe(1300);
  });

  it("sums labor cost and labor hours across lines, treating an unsplit line as contributing neither", () => {
    const lines: LineAmounts[] = [
      { costCents: 30_000, customerPriceCents: 36_000, lineLaborCostCents: 10_500, laborHours: 4.5 },
      { costCents: 10_000, customerPriceCents: 12_000, lineLaborCostCents: 0, laborHours: 0 },
      // A line migrated by 0038 with an unattributable cost: no split, so no
      // labor. Silently inventing labor here is the failure FR-038d names.
      { costCents: 420_000, customerPriceCents: 420_000 },
    ];
    const totals = computeEstimateTotals(lines, 0);
    expect(totals.totalLaborCostCents).toBe(10_500);
    expect(totals.totalLaborHours).toBe(4.5);
  });
});

/**
 * The branch in `recomputeEstimateTotalsInTx` that decides whether a stored
 * row HAS a component split. It exists because migration 0038 adds the
 * columns before the line writers set them, so a line inserted by today's
 * `addLine` carries five zeros against a real unit cost — a shape
 * `computeLineAmounts` would (correctly) reject. Getting this wrong does not
 * produce a slightly wrong total; it produces an estimate that cannot be
 * opened at all.
 */
describe("recomputeEstimateTotals with and without a component split (pglite)", () => {
  let testDb: TestDb;
  let session: Session;
  let splitEstimateId: string;
  let unsplitEstimateId: string;

  beforeAll(async () => {
    testDb = await createTestDb();

    const companyId = await withoutTenant(async (tx) => {
      const [row] = await tx
        .insert(company)
        .values({ name: "Component Split Co", slug: "component-split-co" })
        .returning({ id: company.id });
      return row!.id;
    }, testDb.db);

    const setup = await withCompany(
      companyId,
      async (tx) => {
        const [owner] = await tx
          .insert(appUser)
          .values({ companyId, email: "owner@component-split.test", name: "Owner", role: "owner_office" })
          .returning({ id: appUser.id });
        const [cust] = await tx.insert(customer).values({ companyId, primaryName: "Split" }).returning({ id: customer.id });
        const [prop] = await tx
          .insert(property)
          .values({ companyId, customerId: cust!.id, addressLine1: "1 Split Way", city: "Testville", state: "TX", zip: "78700" })
          .returning({ id: property.id });

        const makeEstimate = async (): Promise<string> => {
          const [est] = await tx
            .insert(estimate)
            .values({ companyId, propertyId: prop!.id, createdBy: owner!.id, jobType: "replacement", taxRateBps: 0 })
            .returning({ id: estimate.id });
          return est!.id;
        };

        const splitId = await makeEstimate();
        await tx.insert(estimateLine).values({
          companyId,
          estimateId: splitId,
          position: 1,
          description: "Crew-priced install",
          quantity: 20,
          baseQuantity: 20,
          unit: "sq",
          unitCostCents: 10_000,
          markupBps: 0,
          materialCostCents: 6000,
          laborCostCents: 3500,
          equipmentCostCents: 500,
          // A LINE TOTAL, not a per-unit rate: contracts/api.md §1 step 10
          // is `labor_hours = round(quantity x crew_hours_per_unit, 2)`, so
          // 20 sq at 1.25 crew-hours per square is stored as 25.
          laborHours: 25,
          source: "manual",
          updatedBy: owner!.id,
        });

        // A COST NOBODY TOOK APART — the whole 420000 in `other`, flagged.
        //
        // This fixture used to be the LEGACY shape: five zero components
        // against a non-zero unit cost, i.e. only the columns the pre-002
        // writers set. Migration 0048's CHECK makes that shape unstorable by
        // anyone, so it cannot be reproduced here — which is the point of the
        // constraint, not a loss of coverage. What the case is actually about
        // survives intact: a line with NO ATTRIBUTED LABOUR must report no
        // labour rather than invent some, and `cost_unclassified` is how the
        // product now says that (FR-038d). The money is identical either way,
        // because an all-`other` split contributes zero to both labour
        // aggregates.
        const unsplitId = await makeEstimate();
        await tx.insert(estimateLine).values({
          companyId,
          estimateId: unsplitId,
          position: 1,
          description: "Tear-off labour and haul away, whole roof",
          quantity: 1,
          baseQuantity: 1,
          unit: "ea",
          unitCostCents: 420_000,
          ...unclassifiedLineCost(420_000),
          markupBps: 0,
          source: "manual",
          updatedBy: owner!.id,
        });

        return { userId: owner!.id, companyId, splitId, unsplitId };
      },
      testDb.db,
    );

    session = { userId: setup.userId, companyId: setup.companyId, role: "owner_office" };
    splitEstimateId = setup.splitId;
    unsplitEstimateId = setup.unsplitId;
  });

  afterAll(async () => {
    await testDb.close();
  });

  it("carries a real split through to the estimate's labor aggregates", async () => {
    const totals = await recomputeEstimateTotals(session, splitEstimateId, testDb.db);
    expect(totals.totalCostCents).toBe(200_000); // 20 * 10000
    expect(totals.totalLaborCostCents).toBe(70_000); // 20 * 3500
    expect(totals.totalLaborHours).toBe(25); // the line's own stored total
  });

  it("prices an unattributed line exactly as before, reporting no labor rather than inventing some", async () => {
    const totals = await recomputeEstimateTotals(session, unsplitEstimateId, testDb.db);
    expect(totals.subtotalCents).toBe(420_000);
    expect(totals.totalCostCents).toBe(420_000);
    expect(totals.totalLaborCostCents).toBe(0);
    expect(totals.totalLaborHours).toBe(0);
  });
});
