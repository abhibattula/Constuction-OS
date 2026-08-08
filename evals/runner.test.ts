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
import { runAiEvals, runDeterministicEvals } from "./runner";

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
