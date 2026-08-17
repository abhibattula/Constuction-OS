/**
 * The money primitive (T002). `roundHalfUpDiv` is the single rounding rule
 * every cent in this product passes through, so the cases that matter are the
 * ones a casual test never reaches:
 *
 *   - the exact .5 boundary, in BOTH signs — the whole reason the primitive
 *     is `floor((2n + d) / 2d)` and not a native BigInt divide, which
 *     truncates toward zero and would answer -1 for -1.6;
 *   - values past `Number.MAX_SAFE_INTEGER`. Money here is integer cents in
 *     BigInt precisely so a large estimate cannot drift, and a test that only
 *     exercises small numbers proves nothing about that. The cases below pin
 *     exact BigInt answers at magnitudes where the corresponding float
 *     arithmetic is provably a cent short, so an implementation that ever
 *     went through `Number` fails them rather than passing by luck.
 *
 * Pure module — no env, no DB, no database fixture.
 */
import { describe, expect, it } from "vitest";
import { floorDivBigInt, roundHalfUpDiv } from "./money";

describe("roundHalfUpDiv: half-up at the .5 boundary", () => {
  it("rounds a positive tie up (2.5 -> 3)", () => {
    expect(roundHalfUpDiv(5n, 2n)).toBe(3n);
  });

  it("rounds negative ties toward +Infinity, the direction Math.round uses", () => {
    expect(roundHalfUpDiv(-1n, 2n)).toBe(0n); // -0.5 -> 0, not -1
    expect(roundHalfUpDiv(-3n, 2n)).toBe(-1n); // -1.5 -> -1
    expect(roundHalfUpDiv(-5n, 2n)).toBe(-2n); // -2.5 -> -2
  });

  it("rounds just below a tie down and just above it up, in both signs", () => {
    expect(roundHalfUpDiv(49_999n, 100_000n)).toBe(0n); //  0.49999
    expect(roundHalfUpDiv(50_001n, 100_000n)).toBe(1n); //  0.50001
    expect(roundHalfUpDiv(-49_999n, 100_000n)).toBe(0n); // -0.49999
    expect(roundHalfUpDiv(-50_001n, 100_000n)).toBe(-1n); // -0.50001
  });

  it("rounds a non-tie negative away from zero (-1.6 -> -2), where truncation would not", () => {
    // Native BigInt division truncates toward zero and answers -1n. If the
    // primitive ever degrades to `numerator / denominator`, this goes red.
    expect(roundHalfUpDiv(-16n, 10n)).toBe(-2n);
  });

  it("leaves an exact quotient alone, in both signs", () => {
    expect(roundHalfUpDiv(4200n, 100n)).toBe(42n);
    expect(roundHalfUpDiv(-4200n, 100n)).toBe(-42n);
    expect(roundHalfUpDiv(0n, 10_000n)).toBe(0n);
  });

  it("agrees with Math.round across every tenth from -5.0 to 5.0", () => {
    // Math.round is the rule this primitive restates for BigInt, ties and
    // negatives included — so it is the reference, sweep by sweep, rather
    // than a claim in a comment.
    for (let tenths = -50; tenths <= 50; tenths++) {
      expect(roundHalfUpDiv(BigInt(tenths), 10n), `${tenths}/10`).toBe(BigInt(Math.round(tenths / 10)));
    }
  });

  it("returns a bigint, never a number", () => {
    expect(typeof roundHalfUpDiv(5n, 2n)).toBe("bigint");
  });
});

describe("roundHalfUpDiv: basis-point money math", () => {
  it("applies a bps rate to a cents amount (the shape every caller uses)", () => {
    // $1,234.56 at 8.75% tax = 10,802.4 cents -> 10,802
    expect(roundHalfUpDiv(123_456n * 875n, 10_000n)).toBe(10_802n);
  });

  it("rounds a bps result sitting exactly on the half-cent up", () => {
    // 2,000 cents at 12.5 bps = 2.5 cents -> 3
    expect(roundHalfUpDiv(2000n * 125n, 100_000n)).toBe(3n);
  });

  it("handles a negative basis — a modifier that reduces a cost, or a loss-making margin", () => {
    expect(roundHalfUpDiv(-123_456n * 875n, 10_000n)).toBe(-10_802n);
  });
});

describe("roundHalfUpDiv: past Number.MAX_SAFE_INTEGER", () => {
  const MAX_SAFE = BigInt(Number.MAX_SAFE_INTEGER); // 9_007_199_254_740_991n

  it("returns a result past MAX_SAFE_INTEGER exactly, to the last cent", () => {
    // 2^53 + 1 has no double representation — Number() collapses it onto
    // 2^53, one cent short — so an implementation routed through floats
    // cannot produce this answer.
    const target = 9_007_199_254_740_993n;
    expect(target > MAX_SAFE).toBe(true);
    expect(roundHalfUpDiv(target * 10_000n, 10_000n)).toBe(target);
  });

  it("keeps a tie exact when the .5 boundary sits past MAX_SAFE_INTEGER", () => {
    // A hundred quintillion cents plus a half. Through doubles the +1 that
    // decides this tie disappears before the division even happens.
    const wholeCents = 10n ** 20n;
    expect(roundHalfUpDiv(wholeCents * 2n + 1n, 2n)).toBe(wholeCents + 1n); //  x.5 -> up
    expect(roundHalfUpDiv(wholeCents * 2n - 1n, 2n)).toBe(wholeCents); // (x-1).5 -> up
    expect(roundHalfUpDiv(wholeCents * 2n - 3n, 2n)).toBe(wholeCents - 1n); // (x-2).5 -> up
  });

  it("survives a numerator that exceeds MAX_SAFE_INTEGER only mid-multiply", () => {
    // $10bn held as integer cents, at a 3500 bps markup. Both operands are
    // ordinary; their product is 1.35e16, past the limit, and it is the
    // product the rounding divides.
    const cents = 1_000_000_000_000n;
    const product = cents * 13_500n;
    expect(product > MAX_SAFE).toBe(true);
    expect(roundHalfUpDiv(product, 10_000n)).toBe(1_350_000_000_000n);
  });

  it("does not lose a numerator whose float form is already rounded", () => {
    const odd = 2n ** 53n + 1n;
    expect(roundHalfUpDiv(odd, 1n)).toBe(odd);
    // Stated as a fact about our own output: passing it through Number
    // changes it, which is exactly what the primitive exists to avoid.
    expect(BigInt(Number(roundHalfUpDiv(odd, 1n)))).not.toBe(odd);
  });

  it("rounds correctly at a magnitude where the float quotient is off by whole cents", () => {
    // 2^70 + 1 cents split three ways: the exact quotient's remainder is 2,
    // so it rounds up. Doubles cannot even hold the numerator's last bit.
    const numerator = 2n ** 70n + 1n;
    const exact = numerator / 3n; // truncating; remainder 2 of 3 -> rounds up
    expect(roundHalfUpDiv(numerator, 3n)).toBe(exact + 1n);
  });
});

describe("roundHalfUpDiv: rejected inputs", () => {
  it("throws on a zero denominator rather than returning Infinity or NaN", () => {
    expect(() => roundHalfUpDiv(100n, 0n)).toThrow(/denominator must be positive/);
  });

  it("throws on a negative denominator, which would flip the rounding direction", () => {
    expect(() => roundHalfUpDiv(100n, -10n)).toThrow(/denominator must be positive/);
  });
});

describe("floorDivBigInt", () => {
  it("floors toward -Infinity where native division truncates toward zero", () => {
    expect(floorDivBigInt(-7n, 2n)).toBe(-4n);
    expect(-7n / 2n).toBe(-3n); // the behaviour being corrected for
  });

  it("agrees with native division for a non-negative dividend", () => {
    expect(floorDivBigInt(7n, 2n)).toBe(3n);
    expect(floorDivBigInt(0n, 5n)).toBe(0n);
  });

  it("does not adjust an exact negative quotient", () => {
    expect(floorDivBigInt(-8n, 2n)).toBe(-4n);
  });

  it("floors exactly past Number.MAX_SAFE_INTEGER", () => {
    expect(floorDivBigInt(-(2n ** 70n) - 1n, 2n)).toBe(-(2n ** 69n) - 1n);
  });

  it("agrees with Math.floor across every tenth from -5.0 to 5.0", () => {
    for (let tenths = -50; tenths <= 50; tenths++) {
      expect(floorDivBigInt(BigInt(tenths), 10n), `${tenths}/10`).toBe(BigInt(Math.floor(tenths / 10)));
    }
  });

  it("throws on a non-positive divisor", () => {
    expect(() => floorDivBigInt(10n, 0n)).toThrow(/divisor must be positive/);
    expect(() => floorDivBigInt(10n, -2n)).toThrow(/divisor must be positive/);
  });
});
