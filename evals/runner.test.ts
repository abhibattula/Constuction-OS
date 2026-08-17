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
import { runAiEvals, runDeterministicEvals, scoreSeededConditions, type GoldenCase } from "./runner";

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
