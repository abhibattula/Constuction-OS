/**
 * T020 — THE CLOSURE INVARIANT (SC-002, FR-008, data-model.md §2,
 * contracts/api.md §1).
 *
 *     final == base + Σ delta_cents                      exactly
 *     Σ line_delta_cents == post - pre line component cost
 *
 * This is what makes the "why is this number what it is" panel arithmetically
 * honest rather than decorative. An estimator reads four named contributions
 * beside a total and has to be able to add them up. A panel whose amounts do
 * not reconcile is not an explanation — it is an invitation to an argument
 * with a customer that nobody can win, on a document they are about to sign.
 *
 * HOW THIS FILE AVOIDS CHECKING THE ENGINE AGAINST ITSELF. A property test's
 * standing hazard is that it re-derives its expectation by calling the thing
 * it is testing, at which point it can only ever confirm the code is
 * self-consistent. Three defences, deliberately:
 *
 *   1. `base` and `quantity` are INPUTS. `base + Σ delta` compares the
 *      engine's output against a number the test supplied, not one it
 *      received back.
 *   2. `expectedLineCost` below is an INDEPENDENT half-up rounding —
 *      quotient-and-remainder in BigInt, written out here, never
 *      `roundHalfUpDiv` and never the module's own `lineCost`. If both
 *      implementations were wrong in the same direction the properties would
 *      pass; they are different enough code that this is not the likely
 *      failure.
 *   3. The hand-worked cases carry LITERAL cents with the arithmetic written
 *      beside them, including two cases (`101 at +333 twice`, and the 0.333
 *      quantity) where the obvious wrong implementation gives a different
 *      answer and would go red here.
 */
import { describe, expect, it } from "vitest";
import { COST_COMPONENTS, type CostComponentCents } from "@/db/schema/pricebook";
import {
  applyConditionModifiers,
  appliesToKind,
  componentsSum,
  ModifierError,
  ZERO_COMPONENTS,
  type ApplicableModifier,
} from "./modifiers";

const COLUMNS = [
  "materialCostCents",
  "laborCostCents",
  "equipmentCostCents",
  "subCostCents",
  "otherCostCents",
] as const satisfies readonly (keyof CostComponentCents)[];

/**
 * `round_half_up(quantity x cents)`, implemented INDEPENDENTLY of
 * src/lib/money.ts: exact thousandths, then an explicit
 * quotient-and-remainder comparison against half the divisor. Non-negative
 * only, which is all this file needs — a cost component is never negative.
 */
function expectedLineCost(quantity: number, cents: number): number {
  const scaled = BigInt(Math.round(quantity * 1000)) * BigInt(cents);
  const whole = scaled / 1000n;
  const remainder = scaled % 1000n;
  return Number(remainder * 2n >= 1000n ? whole + 1n : whole);
}

function modifier(overrides: Partial<ApplicableModifier> & Pick<ApplicableModifier, "code" | "target" | "factorBps">): ApplicableModifier {
  return {
    conditionModifierId: null,
    name: overrides.code,
    applyOrder: 100,
    reason: "it applies to every job",
    source: "auto",
    baselineLabeled: false,
    ...overrides,
  };
}

function components(overrides: Partial<CostComponentCents>): CostComponentCents {
  return { ...ZERO_COMPONENTS, ...overrides };
}

// --- Hand-worked cases, with the arithmetic written out -------------------------

describe("applying one condition", () => {
  it("adds the factor against the base and records what it added", () => {
    // 10000 x 2500/10000 = 2500. Labour only: a steep roof costs more
    // labour and not one cent more shingle, which is the entire reason a
    // condition targets a component rather than the line.
    const result = applyConditionModifiers({
      base: components({ materialCostCents: 40_000, laborCostCents: 10_000 }),
      quantity: 1,
      modifiers: [modifier({ code: "STEEP_GT", target: "labor", factorBps: 2500 })],
    });

    expect(result.final.laborCostCents).toBe(12_500);
    expect(result.final.materialCostCents).toBe(40_000);
    expect(result.unitCostCents).toBe(52_500);
    expect(result.applied).toHaveLength(1);
    expect(result.applied[0]).toMatchObject({ basisCents: 10_000, deltaCents: 2500, lineDeltaCents: 2500 });
  });

  it("leaves everything alone at a neutral zero factor, and still explains itself", () => {
    const result = applyConditionModifiers({
      base: components({ laborCostCents: 10_000 }),
      quantity: 3,
      modifiers: [modifier({ code: "NEUTRAL", target: "labor", factorBps: 0, reason: "pitch rise is 9, which is between 7 and 9" })],
    });

    expect(result.final.laborCostCents).toBe(10_000);
    // A matched modifier at zero is still recorded: "this condition applied
    // and cost you nothing" is a different, and more useful, statement than
    // its absence from the panel.
    expect(result.applied).toHaveLength(1);
    expect(result.applied[0]).toMatchObject({ deltaCents: 0, lineDeltaCents: 0, reason: "pitch rise is 9, which is between 7 and 9" });
  });

  it("takes money off for a negative factor", () => {
    // 10000 x -1500/10000 = -1500.
    const result = applyConditionModifiers({
      base: components({ laborCostCents: 10_000 }),
      quantity: 2,
      modifiers: [modifier({ code: "NEW_CONSTRUCTION", target: "labor", factorBps: -1500 })],
    });

    expect(result.final.laborCostCents).toBe(8500);
    expect(result.applied[0]!.deltaCents).toBe(-1500);
    // 2 x 10000 = 20000 -> 2 x 8500 = 17000.
    expect(result.applied[0]!.lineDeltaCents).toBe(-3000);
  });

  it("cannot drive a component below zero even at the extreme permitted factor", () => {
    // -9999 bps is the largest discount the CHECK allows. 3 x -9999/10000
    // = -2.99970 -> -3, leaving zero rather than a negative cost.
    const result = applyConditionModifiers({
      base: components({ laborCostCents: 3 }),
      quantity: 1,
      modifiers: [modifier({ code: "ALMOST_FREE", target: "labor", factorBps: -9999 })],
    });
    expect(result.final.laborCostCents).toBe(0);
    expect(result.unitCostCents).toBe(0);
  });
});

describe("stacking", () => {
  it("rounds against the RUNNING basis, not once at the end", () => {
    // base 101, +333 bps twice:
    //   step 1: 101 x 0.0333 =  3.3633 -> 3, running 104
    //   step 2: 104 x 0.0333 =  3.4632 -> 3, running 107
    // Rounding once at the end instead: 101 x 1.0333 x 1.0333
    //   = 101 x 1.06770889 = 107.838... -> 108.
    // The end-rounded total is defensible on its own and its per-step
    // amounts do not sum to it — 3 + 3 = 6, and 101 + 6 = 107, not 108.
    // That one-cent gap is the whole reason this module exists.
    const result = applyConditionModifiers({
      base: components({ laborCostCents: 101 }),
      quantity: 1,
      modifiers: [
        modifier({ code: "A", target: "labor", factorBps: 333, applyOrder: 10 }),
        modifier({ code: "B", target: "labor", factorBps: 333, applyOrder: 20 }),
      ],
    });

    expect(result.final.laborCostCents).toBe(107);
    expect(result.final.laborCostCents).not.toBe(108);
    expect(result.applied.map((a) => a.deltaCents)).toEqual([3, 3]);
    expect(101 + result.applied.reduce((sum, a) => sum + a.deltaCents, 0)).toBe(result.final.laborCostCents);
  });

  it("compounds rather than adding the factors together", () => {
    // 10000 -> +2500 -> 12500 -> +1000 -> 13750.
    // Additive stacking (+3500 in one step) would give 13500 — $2.50 a
    // square less on precisely the steep two-storey job that loses money.
    const result = applyConditionModifiers({
      base: components({ laborCostCents: 10_000 }),
      quantity: 1,
      modifiers: [
        modifier({ code: "STEEP_GT", target: "labor", factorBps: 2500, applyOrder: 10 }),
        modifier({ code: "HIGH_2STORY", target: "labor", factorBps: 1000, applyOrder: 20 }),
      ],
    });

    expect(result.final.laborCostCents).toBe(13_750);
    expect(result.final.laborCostCents).not.toBe(13_500);
    expect(result.applied.map((a) => [a.basisCents, a.deltaCents])).toEqual([
      [10_000, 2500],
      [12_500, 1250],
    ]);
  });

  it("applies in (apply_order, code) order whatever order the caller supplied", () => {
    // Order changes the answer once each step is rounded:
    //   AAA then BBB: 101 -> +3 (3.3633)  = 104 -> +52 (52.0)   = 156
    //   BBB then AAA: 101 -> +51 (50.5)   = 152 -> +5  (5.0616) = 157
    // Both modifiers share apply_order 100, so `code` is the only thing
    // deciding which cent this line lands on (FR-006).
    const aaa = modifier({ code: "AAA", target: "labor", factorBps: 333 });
    const bbb = modifier({ code: "BBB", target: "labor", factorBps: 5000 });

    const asGiven = applyConditionModifiers({ base: components({ laborCostCents: 101 }), quantity: 1, modifiers: [aaa, bbb] });
    const reversed = applyConditionModifiers({ base: components({ laborCostCents: 101 }), quantity: 1, modifiers: [bbb, aaa] });

    expect(asGiven.final.laborCostCents).toBe(156);
    expect(reversed.final.laborCostCents).toBe(156);
    expect(asGiven.applied.map((a) => a.code)).toEqual(["AAA", "BBB"]);
    expect(reversed.applied.map((a) => a.code)).toEqual(["AAA", "BBB"]);
  });

  it("puts a lower apply_order first even when its code sorts later", () => {
    const result = applyConditionModifiers({
      base: components({ laborCostCents: 10_000 }),
      quantity: 1,
      modifiers: [
        modifier({ code: "ZZZ", target: "labor", factorBps: 1000, applyOrder: 10 }),
        modifier({ code: "AAA", target: "labor", factorBps: 1000, applyOrder: 20 }),
      ],
    });
    expect(result.applied.map((a) => a.code)).toEqual(["ZZZ", "AAA"]);
  });
});

describe("line deltas", () => {
  it("records the change in the LINE cost, not the per-unit delta times quantity", () => {
    // quantity 0.333, labour 100, +1000 bps:
    //   per-unit delta   = round(10.0)   = 10, final 110
    //   delta x quantity = round(3.33)   =  3   <- the obvious answer
    //   line cost moves    round(33.3)=33 -> round(36.63)=37, i.e. 4
    // Only 4 telescopes to the line's actual movement. A panel built on the
    // product is a cent out on ONE modifier, and further out on a stack —
    // and the two definitions agree at every whole quantity, which is how
    // this stays green for a long time before anybody notices.
    const result = applyConditionModifiers({
      base: components({ laborCostCents: 100 }),
      quantity: 0.333,
      modifiers: [modifier({ code: "STEEP_GT", target: "labor", factorBps: 1000 })],
    });

    expect(result.applied[0]!.deltaCents).toBe(10);
    expect(result.applied[0]!.lineDeltaCents).toBe(4);
    expect(result.applied[0]!.lineDeltaCents).not.toBe(3);
    expect(result.baseLineComponentCents.laborCostCents).toBe(33);
    expect(result.finalLineComponentCents.laborCostCents).toBe(37);
  });

  it("is zero on a zero-quantity line, while the unit cost still moves", () => {
    const result = applyConditionModifiers({
      base: components({ laborCostCents: 10_000 }),
      quantity: 0,
      modifiers: [modifier({ code: "STEEP_GT", target: "labor", factorBps: 2500 })],
    });
    expect(result.applied[0]!.deltaCents).toBe(2500);
    expect(result.applied[0]!.lineDeltaCents).toBe(0);
    expect(result.final.laborCostCents).toBe(12_500);
  });
});

describe("a condition targeting every component", () => {
  it("applies the factor to each component in its own right", () => {
    // material 5 and labour 5 at +1000 bps:
    //   per component: round(0.5) = 1 each -> 2 cents in total
    //   total-then-split: round(1.0) = 1 cent, allocated somewhere
    // Per-component is the correct money: a condition that raises
    // everything by 10% must raise BOTH by 10%, not raise the total and
    // then decide, for rounding reasons alone, which component got it.
    const result = applyConditionModifiers({
      base: components({ materialCostCents: 5, laborCostCents: 5 }),
      quantity: 1,
      modifiers: [modifier({ code: "REMOTE_SITE", target: "all", factorBps: 1000 })],
    });

    expect(result.final).toMatchObject({ materialCostCents: 6, laborCostCents: 6 });
    expect(result.applied[0]!.deltaCents).toBe(2);
    expect(result.applied[0]!.deltaCents).not.toBe(1);
    // The basis is the running UNIT cost, which is what it multiplied.
    expect(result.applied[0]!.basisCents).toBe(10);
    expect(result.applied[0]!.componentDeltaCents).toMatchObject({ materialCostCents: 1, laborCostCents: 1, equipmentCostCents: 0 });
  });

  it("leaves a component that is already zero at zero", () => {
    const result = applyConditionModifiers({
      base: components({ laborCostCents: 1000 }),
      quantity: 1,
      modifiers: [modifier({ code: "REMOTE_SITE", target: "all", factorBps: 2000 })],
    });
    expect(result.final).toMatchObject({ ...ZERO_COMPONENTS, laborCostCents: 1200 });
    expect(result.applied[0]!.deltaCents).toBe(200);
  });
});

// --- The property: ≥1000 generated cases (SC-002) --------------------------------

/** Deterministic PRNG (mulberry32) — a failure here has to be reproducible, and `Math.random` makes it a story rather than a bug report. */
function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const CASES = 2000;

describe("the closure invariant over generated cases", () => {
  it(`holds exactly across ${CASES} randomly generated lines and modifier stacks`, () => {
    const random = mulberry32(20260817);
    const pick = <T>(items: readonly T[]): T => items[Math.floor(random() * items.length)]!;
    const int = (min: number, max: number) => min + Math.floor(random() * (max - min + 1));

    let casesWithModifiers = 0;
    let casesWithFractionalQuantity = 0;
    let casesWithAllTarget = 0;
    let casesWithNegativeFactor = 0;

    for (let caseIndex = 0; caseIndex < CASES; caseIndex += 1) {
      // A base with plenty of zeros: real catalog rows are single-component
      // far more often than not, and a zero basis is where rounding is most
      // likely to behave differently.
      const base: CostComponentCents = { ...ZERO_COMPONENTS };
      for (const column of COLUMNS) {
        base[column] = random() < 0.45 ? 0 : int(0, 250_000);
      }

      // Quantities at `numeric(12,3)`: whole, third-of-a-unit, and awkward
      // three-decimal values, plus zero.
      const quantity =
        random() < 0.1 ? 0 : random() < 0.4 ? int(1, 400) : Math.round(random() * 400_000) / 1000;
      if (!Number.isInteger(quantity)) casesWithFractionalQuantity += 1;

      const modifierCount = int(0, 6);
      if (modifierCount > 0) casesWithModifiers += 1;
      const modifiers: ApplicableModifier[] = [];
      for (let m = 0; m < modifierCount; m += 1) {
        const target = pick([...COST_COMPONENTS, "all"] as const);
        if (target === "all") casesWithAllTarget += 1;
        const factorBps = random() < 0.2 ? int(-9999, -1) : int(0, 6000);
        if (factorBps < 0) casesWithNegativeFactor += 1;
        modifiers.push(
          modifier({
            code: `M${String(m).padStart(2, "0")}_${int(0, 99)}`,
            target,
            factorBps,
            // Deliberately few distinct orders, so ties — and therefore the
            // code tie-break — are exercised on most cases.
            applyOrder: pick([10, 10, 20, 100, 100]),
          }),
        );
      }
      // Codes must be unique per line (the DB enforces it); regenerate the
      // rare collision rather than assert about a state that cannot exist.
      const codes = new Set(modifiers.map((m) => m.code));
      if (codes.size !== modifiers.length) continue;

      const result = applyConditionModifiers({ base, quantity, modifiers });
      const context = `case ${caseIndex} (quantity ${quantity}, ${modifiers.length} modifiers)`;

      for (const column of COLUMNS) {
        // (1) PER-UNIT CLOSURE, against the base the TEST supplied.
        const summedDelta = result.applied.reduce((sum, a) => sum + a.componentDeltaCents[column], 0);
        expect(result.final[column], `${context}: ${column} closure`).toBe(base[column] + summedDelta);
        expect(result.final[column], `${context}: ${column} non-negative`).toBeGreaterThanOrEqual(0);

        // (2) LINE CLOSURE, against an INDEPENDENT half-up rounding.
        const pre = expectedLineCost(quantity, base[column]);
        const post = expectedLineCost(quantity, result.final[column]);
        expect(result.baseLineComponentCents[column], `${context}: ${column} pre line cost`).toBe(pre);
        expect(result.finalLineComponentCents[column], `${context}: ${column} post line cost`).toBe(post);
        const summedLineDelta = result.applied.reduce((sum, a) => sum + a.componentLineDeltaCents[column], 0);
        expect(summedLineDelta, `${context}: ${column} line closure`).toBe(post - pre);
      }

      // (3) The stored aggregates are exactly the per-component sums, so the
      // panel's own columns reconcile without reaching for the breakdown.
      const baseUnitCost = componentsSum(base);
      const summedDeltaCents = result.applied.reduce((sum, a) => sum + a.deltaCents, 0);
      expect(result.unitCostCents, `${context}: unit cost closure`).toBe(baseUnitCost + summedDeltaCents);
      const summedLineDeltaCents = result.applied.reduce((sum, a) => sum + a.lineDeltaCents, 0);
      const totalLineMovement = COLUMNS.reduce(
        (sum, column) => sum + expectedLineCost(quantity, result.final[column]) - expectedLineCost(quantity, base[column]),
        0,
      );
      expect(summedLineDeltaCents, `${context}: line cost closure`).toBe(totalLineMovement);

      // (4) Every modifier is accounted for, in a deterministic order.
      expect(result.applied, `${context}: every modifier recorded`).toHaveLength(modifiers.length);
      const orderKeys = result.applied.map((a) => `${String(a.applyOrder).padStart(6, "0")}:${a.code}`);
      expect(orderKeys, `${context}: application order`).toEqual([...orderKeys].sort());
    }

    // The generator must actually have generated the interesting shapes —
    // a property test over 2000 whole-quantity, zero-modifier cases proves
    // nothing, and would pass just as happily against a broken engine.
    expect(casesWithModifiers).toBeGreaterThan(1000);
    expect(casesWithFractionalQuantity).toBeGreaterThan(500);
    expect(casesWithAllTarget).toBeGreaterThan(200);
    expect(casesWithNegativeFactor).toBeGreaterThan(200);
  });

  it("gives the same cents whatever order the caller lists the modifiers in", () => {
    const random = mulberry32(998877);
    for (let caseIndex = 0; caseIndex < 250; caseIndex += 1) {
      const base = components({
        materialCostCents: Math.floor(random() * 90_000),
        laborCostCents: Math.floor(random() * 90_000),
        otherCostCents: Math.floor(random() * 9000),
      });
      const quantity = Math.round(random() * 90_000) / 1000;
      const modifiers = [0, 1, 2, 3].map((m) =>
        modifier({
          code: `C${m}`,
          target: ([...COST_COMPONENTS, "all"] as const)[Math.floor(random() * 6)]!,
          factorBps: Math.floor(random() * 4000) - 500,
          applyOrder: [10, 10, 50, 50][m]!,
        }),
      );

      const forward = applyConditionModifiers({ base, quantity, modifiers });
      const backward = applyConditionModifiers({ base, quantity, modifiers: [...modifiers].reverse() });
      expect(backward.final, `case ${caseIndex}`).toEqual(forward.final);
      expect(backward.applied.map((a) => a.deltaCents)).toEqual(forward.applied.map((a) => a.deltaCents));
      expect(backward.applied.map((a) => a.lineDeltaCents)).toEqual(forward.applied.map((a) => a.lineDeltaCents));
    }
  });
});

// --- Refusals ---------------------------------------------------------------------

describe("what the engine refuses", () => {
  it("refuses a factor at or below -10000, which would drive a cost negative", () => {
    const base = components({ laborCostCents: 1000 });
    expect(() =>
      applyConditionModifiers({ base, quantity: 1, modifiers: [modifier({ code: "FREE", target: "labor", factorBps: -10_000 })] }),
    ).toThrow(ModifierError);
    expect(() =>
      applyConditionModifiers({ base, quantity: 1, modifiers: [modifier({ code: "FREE", target: "labor", factorBps: -10_001 })] }),
    ).toThrow(/-10000/);
    // The neighbouring value IS permitted — so the case above cannot pass by
    // refusing every negative factor.
    expect(() =>
      applyConditionModifiers({ base, quantity: 1, modifiers: [modifier({ code: "NEARLY", target: "labor", factorBps: -9999 })] }),
    ).not.toThrow();
  });

  it("refuses a fractional factor, order or component", () => {
    const base = components({ laborCostCents: 1000 });
    expect(() =>
      applyConditionModifiers({ base, quantity: 1, modifiers: [modifier({ code: "X", target: "labor", factorBps: 12.5 })] }),
    ).toThrow(ModifierError);
    expect(() =>
      applyConditionModifiers({ base, quantity: 1, modifiers: [modifier({ code: "X", target: "labor", factorBps: 100, applyOrder: 1.5 })] }),
    ).toThrow(ModifierError);
    expect(() => applyConditionModifiers({ base: components({ laborCostCents: 10.5 }), quantity: 1, modifiers: [] })).toThrow(
      /whole number of cents/,
    );
  });

  it("refuses a negative component or quantity", () => {
    expect(() => applyConditionModifiers({ base: components({ laborCostCents: -1 }), quantity: 1, modifiers: [] })).toThrow(
      /cannot be negative/,
    );
    expect(() => applyConditionModifiers({ base: components({ laborCostCents: 1 }), quantity: -1, modifiers: [] })).toThrow(
      /non-negative/,
    );
    expect(() => applyConditionModifiers({ base: components({ laborCostCents: 1 }), quantity: Number.NaN, modifiers: [] })).toThrow(
      ModifierError,
    );
  });

  it("refuses a modifier with no code", () => {
    expect(() =>
      applyConditionModifiers({
        base: components({ laborCostCents: 100 }),
        quantity: 1,
        modifiers: [modifier({ code: "   ", target: "labor", factorBps: 100 })],
      }),
    ).toThrow(ModifierError);
  });
});

describe("kind scoping", () => {
  it("treats a NULL list as every kind", () => {
    expect(appliesToKind(null, "material")).toBe(true);
    expect(appliesToKind(null, null)).toBe(true);
  });

  it("covers only the listed kinds", () => {
    expect(appliesToKind(["labor"], "labor")).toBe(true);
    expect(appliesToKind(["labor"], "material")).toBe(false);
    expect(appliesToKind(["labor", "equipment"], "equipment")).toBe(true);
  });

  it("does not cover a line with no catalog item behind it", () => {
    // Nobody has said what kind of work a manually typed total is, so a
    // rule scoped to a kind cannot know it applies. The unrestricted rule
    // still does.
    expect(appliesToKind(["labor"], null)).toBe(false);
    expect(appliesToKind(null, null)).toBe(true);
  });
});
