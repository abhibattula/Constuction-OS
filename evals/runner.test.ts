/**
 * Thin vitest wrapper around the eval harness's deterministic mode (T027,
 * group-F-brief.md binding decision 4): "the deterministic mode also runs
 * inside `pnpm test` via a thin vitest wrapper so goldens can't rot."
 *
 * The real eval gate (regression-fails-the-build against golden expected
 * lines) is T043's job in CI's secret-gated `evals` job (`pnpm evals`,
 * which runs this same deterministic mode as its default). This test's
 * purpose is narrower but still load-bearing: it runs on every `pnpm test`
 * — unlike the CI `evals` job, this needs no ANTHROPIC_API_KEY and no
 * network — so a broken formula, a malformed golden file, or a golden set
 * that drifts out of sync with the formula evaluator surfaces immediately
 * in the always-on `checks` CI job, not only when someone happens to run
 * `pnpm evals` with a key configured.
 */
import { describe, expect, it } from "vitest";
import {
  runAiEvals,
  runDeterministicEvals,
  scoreGoldenFormulasArePreWaste,
  scoreSeededConditions,
  type GoldenCase,
} from "./runner";

describe("eval harness: ai mode (T037 — completes the T027 reservation)", () => {
  it("returns null (CI-safe skip) when ANTHROPIC_API_KEY is not set", async () => {
    const saved = process.env.ANTHROPIC_API_KEY;
    delete process.env.ANTHROPIC_API_KEY;
    try {
      await expect(runAiEvals()).resolves.toBeNull();
    } finally {
      if (saved !== undefined) process.env.ANTHROPIC_API_KEY = saved;
    }
  });
});

describe("eval harness: deterministic mode", () => {
  it("scores every golden case, and all of them pass", async () => {
    const summary = await runDeterministicEvals();

    expect(summary.total).toBeGreaterThanOrEqual(10);

    const failures = summary.results.filter((result) => !result.passed);
    expect(failures, JSON.stringify(failures, null, 2)).toEqual([]);
    expect(summary.failed).toBe(0);
    expect(summary.passed).toBe(summary.total);
  });

  it("loads at least the 10 documented replacement scenarios", async () => {
    const summary = await runDeterministicEvals();
    const ids = summary.results.map((result) => result.id);
    expect(new Set(ids).size).toBe(ids.length); // no duplicate ids
    expect(summary.total).toBeGreaterThanOrEqual(10);
  });
});

/**
 * T050 — THE CONDITION CHECK'S OWN NON-VACUITY.
 *
 * The golden set and the shipped bands agree, which is what the suite above
 * asserts and is exactly why it cannot show that the check WOULD catch a
 * disagreement. These two cases build the disagreement directly, in both
 * directions, over a hand-written case: a band that fires and is not expected,
 * and one that is expected and does not fire. An equality is the only
 * comparison that catches both, and a subset check — the natural way to write
 * this wrong — would silently pass the first.
 */
describe("scoring the seeded condition bands (T050)", () => {
  /** A minimal case: no lines to score, only a measurement and an expectation. */
  function caseWith(measurement: Record<string, unknown>, codes: string[]): GoldenCase {
    return {
      id: "synthetic",
      description: "synthetic",
      measurement,
      price_book: [],
      assemblies: [],
      expected_estimate: { lines: [], tolerance: { quantity_pct: 5 } },
      expected_conditions: { codes, cost_band_cents: null },
    } as GoldenCase;
  }

  it("passes when the fired set is exactly what the case expects", () => {
    expect(scoreSeededConditions(caseWith({ squares: 20, stories: 2 }, ["HIGH_2STORY"]))).toEqual([]);
    expect(scoreSeededConditions(caseWith({ squares: 20, stories: 1 }, []))).toEqual([]);
    // No storey count recorded: the predicate is unevaluable, and an
    // unevaluable predicate never matches.
    expect(scoreSeededConditions(caseWith({ squares: 20 }, []))).toEqual([]);
  });

  it("fails on a band that fires and was NOT expected — the direction a subset check misses", () => {
    const details = scoreSeededConditions(caseWith({ squares: 20, stories: 3 }, []));
    expect(details).toHaveLength(1);
    expect(details[0]).toContain("HIGH_2STORY");
  });

  it("fails on a band that was expected and did NOT fire", () => {
    const details = scoreSeededConditions(caseWith({ squares: 20, stories: 1 }, ["HIGH_2STORY"]));
    expect(details).toHaveLength(1);
    expect(details[0]).toContain("HIGH_2STORY");
  });

  it("never counts a band the seed ships switched off", () => {
    // `ARMV_2` matches two layers on its own terms; it must not be scored,
    // because it cannot be aimed at tear-off alone (known-limitations 1.22)
    // and ships `active: false` for that reason.
    expect(scoreSeededConditions(caseWith({ squares: 20, stories: 1, layer_count: 2 }, []))).toEqual([]);
  });
});

/**
 * T099 / REVIEW J R15 — THE PRE-WASTE GUARD'S OWN NON-VACUITY, AND THE SHARING
 * THAT MAKES IT WORTH ANYTHING.
 *
 * `scoreGoldenFormulasArePreWaste` refuses a fixture whose `quantity_formula`
 * applies a waste factor itself — the divergence that produced a 10.6%
 * overcharge, and the one thing a reverted golden would NOT reveal on its own,
 * because a reverted fixture stays internally coherent: its formula and its
 * expectation would still agree with each other while grading the model against
 * a post-waste figure.
 *
 * Its docstring makes the SHARING load-bearing: the same predicate
 * `applyBaselineCatalog` refuses to seed against and the pricing path forces
 * waste to zero for. Nothing pinned that. Swapping the shared predicate for a
 * literal substring test left this file green at 7 passed, because all ten
 * goldens spell waste the same way and a hand-rolled check agrees with the
 * parser on every one of them.
 *
 * So these cases spell it in ways the golden set does not. Each is a formula
 * the PARSER calls waste-bearing and a plausible hand-rolled check does not.
 */
describe("the golden set is graded PRE-waste, and the rule is the pricing path's own (T099)", () => {
  function caseWithFormula(formula: string): GoldenCase {
    return {
      id: "synthetic",
      description: "synthetic",
      measurement: { squares: 20 },
      price_book: [],
      assemblies: [
        { id: "asm", name: "asm", job_type: "replacement", items: [{ price_book_item_id: "pb-shingle", quantity_formula: formula }] },
      ],
      expected_estimate: { lines: [], tolerance: { quantity_pct: 5 } },
      expected_conditions: { codes: [], cost_band_cents: null },
    } as unknown as GoldenCase;
  }

  it("passes a formula that leaves waste to the line, which is what every golden carries", () => {
    expect(scoreGoldenFormulasArePreWaste(caseWithFormula("ceil(squares * 3)"))).toEqual([]);
    expect(scoreGoldenFormulasArePreWaste(caseWithFormula("ceil(squares / 4)"))).toEqual([]);
  });

  it("refuses the spelling the golden set used before T099", () => {
    const details = scoreGoldenFormulasArePreWaste(caseWithFormula("ceil(squares * (1 + waste_bps/10000) * 3)"));
    expect(details).toHaveLength(1);
    expect(details[0]).toContain("pb-shingle");
  });

  it("refuses the SAME waste factor written another way — the case a literal check misses", () => {
    // Arithmetically identical to the line above and textually nothing like
    // it. A substring test for "(1 + waste_bps/10000)" passes this; the
    // parser, which asks which identifiers the formula reads, does not.
    const details = scoreGoldenFormulasArePreWaste(caseWithFormula("ceil(squares * 3 * (10000 + waste_bps) / 10000)"));
    expect(details).toHaveLength(1);
    expect(details[0]).toContain("pb-shingle");
  });

  it("refuses a formula that only applies waste on ONE branch", () => {
    // The capability question, not the necessity one: this formula DOES take
    // waste on the branch that fires, and applying it twice there is just as
    // wrong as applying it twice unconditionally. A check built on
    // `requiredVariables` — the natural way to get this wrong — passes it.
    const details = scoreGoldenFormulasArePreWaste(
      caseWithFormula("if(pitch_rise >= 8, ceil(squares * (1 + waste_bps/10000) * 3), ceil(squares * 3))"),
    );
    expect(details).toHaveLength(1);
    expect(details[0]).toContain("pb-shingle");
  });
});
