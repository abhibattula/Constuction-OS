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
 */
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { computeEstimateTotals, computeLineAmounts, type LineAmounts } from "./totals";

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
