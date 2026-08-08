/**
 * Deposit / platform-fee money math (T083), failing-first per the TDD order
 * in .superpowers/sdd/tasks/group-J-brief.md: this file is committed BEFORE
 * src/modules/payment/deposit.ts exists, so it fails on module resolution.
 * A later commit adds deposit.ts to make it pass; T051 (a future task) is
 * the only caller that turns these pure numbers into a real Stripe
 * PaymentIntent — this module never touches Stripe or the database.
 *
 * Money convention matches src/modules/estimate/totals.ts: integer cents
 * in/out, half-up rounding done via BigInt (never a float `Math.round` on a
 * money value), and negative inputs are REJECTED (zod), not silently
 * clamped — same house rule totals.test.ts exercises for line math.
 */
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { computeApplicationFeeCents, computeDepositCents } from "./deposit";

describe("computeDepositCents", () => {
  it("flat deposit: returns the configured cents amount regardless of contract price", () => {
    expect(computeDepositCents({ depositType: "flat", depositValue: 50_000, contractPriceCents: 763_893 })).toBe(
      50_000,
    );
    expect(computeDepositCents({ depositType: "flat", depositValue: 50_000, contractPriceCents: 1 })).toBe(50_000);
  });

  it("percent deposit: basis points of the contract price total", () => {
    // 10% of $1,000.00
    expect(
      computeDepositCents({ depositType: "percent", depositValue: 1000, contractPriceCents: 100_000 }),
    ).toBe(10_000);
    // 30% (the seeded demo company's deposit rate) of the seeded demo estimate total (763,893 cents)
    // 763893 * 0.30 = 229167.9 -> half-up -> 229168
    expect(
      computeDepositCents({ depositType: "percent", depositValue: 3000, contractPriceCents: 763_893 }),
    ).toBe(229_168);
  });

  it("rounds a percent deposit's fractional cent half-up", () => {
    // 50% of 100,001 cents = 50,000.5 -> half-up -> 50,001
    expect(computeDepositCents({ depositType: "percent", depositValue: 5000, contractPriceCents: 100_001 })).toBe(
      50_001,
    );
    // 50% of 100,003 cents = 50,001.5 -> half-up -> 50,002
    expect(computeDepositCents({ depositType: "percent", depositValue: 5000, contractPriceCents: 100_003 })).toBe(
      50_002,
    );
  });

  it("a zero-bps percent deposit is zero", () => {
    expect(computeDepositCents({ depositType: "percent", depositValue: 0, contractPriceCents: 100_000 })).toBe(0);
  });

  it("a 100% (10000 bps) percent deposit equals the full contract price", () => {
    expect(
      computeDepositCents({ depositType: "percent", depositValue: 10_000, contractPriceCents: 763_893 }),
    ).toBe(763_893);
  });

  it("a flat deposit of 0 is a legal (if unusual) zero-deposit configuration", () => {
    expect(computeDepositCents({ depositType: "flat", depositValue: 0, contractPriceCents: 100_000 })).toBe(0);
  });

  it("rejects a negative deposit value", () => {
    expect(() =>
      computeDepositCents({ depositType: "flat", depositValue: -100, contractPriceCents: 100_000 }),
    ).toThrow(z.ZodError);
  });

  it("rejects a negative contract price", () => {
    expect(() =>
      computeDepositCents({ depositType: "percent", depositValue: 1000, contractPriceCents: -1 }),
    ).toThrow(z.ZodError);
  });

  it("rejects a non-integer contractPriceCents", () => {
    expect(() =>
      computeDepositCents({ depositType: "flat", depositValue: 100, contractPriceCents: 100.5 }),
    ).toThrow(z.ZodError);
  });

  it("rejects a non-integer depositValue", () => {
    expect(() =>
      computeDepositCents({ depositType: "percent", depositValue: 1000.5, contractPriceCents: 100_000 }),
    ).toThrow(z.ZodError);
  });

  it("rejects an invalid depositType", () => {
    expect(() =>
      computeDepositCents({
        depositType: "carrier_pigeon" as unknown as "flat",
        depositValue: 100,
        contractPriceCents: 100_000,
      }),
    ).toThrow(z.ZodError);
  });
});

describe("computeApplicationFeeCents", () => {
  it("is 0 when applicationFeeBps is 0 (data-model.md: '0 during founding cohort')", () => {
    expect(computeApplicationFeeCents({ amountCents: 100_000, applicationFeeBps: 0 })).toBe(0);
  });

  it("computes a configured basis-point fee of the payment amount", () => {
    // 1.5% platform fee of a $500.00 deposit
    expect(computeApplicationFeeCents({ amountCents: 50_000, applicationFeeBps: 150 })).toBe(750);
  });

  it("rounds a fractional-cent fee half-up", () => {
    // 1% of 10,050 cents = 100.5 -> half-up -> 101
    expect(computeApplicationFeeCents({ amountCents: 10_050, applicationFeeBps: 100 })).toBe(101);
  });

  it("never returns a negative amount for any valid (non-negative) input — floored at 0 by construction", () => {
    const result = computeApplicationFeeCents({ amountCents: 1, applicationFeeBps: 1 });
    expect(result).toBeGreaterThanOrEqual(0);
  });

  it("rejects a negative amountCents", () => {
    expect(() => computeApplicationFeeCents({ amountCents: -1, applicationFeeBps: 100 })).toThrow(z.ZodError);
  });

  it("rejects a negative applicationFeeBps", () => {
    expect(() => computeApplicationFeeCents({ amountCents: 50_000, applicationFeeBps: -1 })).toThrow(z.ZodError);
  });
});

describe("property test: computeDepositCents (percent) matches an independent BigInt reference", () => {
  // Deterministic PRNG (mulberry32), same construction totals.test.ts uses,
  // so this property test is reproducible, not flaky.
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

  function referenceHalfUp(numerator: bigint, denominator: bigint): number {
    return Number((numerator * 2n + denominator) / (denominator * 2n));
  }

  it("matches across 300 random (contractPriceCents, depositValueBps) pairs", () => {
    const rand = mulberry32(20260808);
    for (let i = 0; i < 300; i++) {
      const contractPriceCents = Math.floor(rand() * 10_000_000); // up to $100,000
      const depositValueBps = Math.floor(rand() * 10_001); // 0-100%

      const actual = computeDepositCents({
        depositType: "percent",
        depositValue: depositValueBps,
        contractPriceCents,
      });
      const expected = referenceHalfUp(BigInt(contractPriceCents) * BigInt(depositValueBps), 10_000n);

      expect(actual).toBe(expected);
    }
  });
});
