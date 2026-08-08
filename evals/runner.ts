/**
 * Eval harness (T027). Scores a golden set of measurement + price book +
 * assembly scenarios (evals/golden/*.json) against the deterministic
 * formula evaluator (src/modules/pricebook/formula.ts) — proving that
 * harness, formulas, and goldens are mutually coherent without needing an
 * API key, a database, or any env var.
 *
 * Standalone script (run via `tsx evals/runner.ts`, same category as
 * src/db/seed.ts / src/db/migrate.ts): imports ONLY
 * src/modules/pricebook/formula.ts, which has no "server-only" dependency
 * of its own, so this file must never import anything that transitively
 * pulls in src/db/client.ts, src/db/tenancy.ts, or src/lib/env.ts (all of
 * which throw for real outside Next's server bundle — see the docstring on
 * src/db/seed.ts for the same constraint).
 *
 * Two modes:
 *   - `deterministic` (default): builds line quantities from each golden
 *     case's assemblies via evaluateFormula and scores them against
 *     `expected_estimate.lines` (quantity within tolerance, every expected
 *     line present, no extras). Needs nothing but this repo — runs in CI
 *     for free on every push (package.json `evals` script), and also runs
 *     inside `pnpm test` via evals/runner.test.ts so goldens can't rot
 *     silently between the (secret-gated) CI evals job's runs.
 *   - `ai`: reserved for T037's AI-drafting pipeline. Not implemented yet —
 *     prints a message and exits 0 regardless of whether
 *     ANTHROPIC_API_KEY is configured, so wiring this mode into CI now
 *     doesn't hard-fail before T037 lands.
 */
import { readFile, readdir } from "node:fs/promises";
import { fileURLToPath, pathToFileURL } from "node:url";
import { join } from "node:path";
import { z } from "zod";
import { buildFormulaValues, evaluateFormula, FormulaError } from "../src/modules/pricebook/formula";

const GOLDEN_DIR = fileURLToPath(new URL("./golden", import.meta.url));

// --- Golden case shape (group-F-brief.md binding decision 4) -----------------

const goldenMeasurementSchema = z.object({
  provenance: z.enum(["manual", "photo_assisted", "provider"]).optional(),
  status: z.string().optional(),
  total_area_sqft: z.number().nullish(),
  squares: z.number().nullish(),
  predominant_pitch: z.string().nullish(),
  ridge_ft: z.number().nullish(),
  hip_ft: z.number().nullish(),
  valley_ft: z.number().nullish(),
  eave_ft: z.number().nullish(),
  rake_ft: z.number().nullish(),
  penetrations_count: z.number().nullish(),
  waste_suggested_bps: z.number().nullish(),
  facets: z.unknown().nullish(),
});

const goldenPriceBookItemSchema = z.object({
  id: z.string(),
  name: z.string(),
  kind: z.string(),
  unit: z.string(),
  unit_cost_cents: z.number(),
  default_markup_bps: z.number().nullish(),
});

const goldenAssemblyItemSchema = z.object({
  price_book_item_id: z.string(),
  quantity_formula: z.string(),
  note: z.string().nullish(),
});

const goldenAssemblySchema = z.object({
  id: z.string(),
  name: z.string(),
  job_type: z.string(),
  items: z.array(goldenAssemblyItemSchema),
});

const goldenExpectedLineSchema = z.object({
  description: z.string(),
  price_book_item_ref: z.string(),
  quantity: z.number(),
  unit: z.string(),
});

const goldenCaseSchema = z.object({
  id: z.string(),
  description: z.string(),
  measurement: goldenMeasurementSchema,
  price_book: z.array(goldenPriceBookItemSchema),
  assemblies: z.array(goldenAssemblySchema),
  expected_estimate: z.object({
    lines: z.array(goldenExpectedLineSchema),
    tolerance: z.object({ quantity_pct: z.number() }),
  }),
});

export type GoldenCase = z.infer<typeof goldenCaseSchema>;

// --- Scoring -------------------------------------------------------------------

interface ActualLine {
  description: string;
  price_book_item_ref: string;
  quantity: number;
  unit: string;
}

function withinTolerance(actual: number, expected: number, quantityPct: number): boolean {
  if (expected === 0) return actual === 0;
  return Math.abs(actual - expected) / Math.abs(expected) <= quantityPct / 100;
}

/** Build actual lines for a golden case by evaluating every assembly item's formula against its measurement. */
function buildActualLines(goldenCase: GoldenCase): ActualLine[] {
  const values = buildFormulaValues(goldenCase.measurement);
  const priceBookById = new Map(goldenCase.price_book.map((item) => [item.id, item]));

  const lines: ActualLine[] = [];
  for (const asm of goldenCase.assemblies) {
    for (const item of asm.items) {
      const priced = priceBookById.get(item.price_book_item_id);
      if (!priced) {
        throw new Error(
          `golden case "${goldenCase.id}": assembly "${asm.id}" item references unknown price_book_item_id "${item.price_book_item_id}"`,
        );
      }
      const quantity = evaluateFormula(item.quantity_formula, values);
      lines.push({ description: priced.name, price_book_item_ref: priced.id, quantity, unit: priced.unit });
    }
  }
  return lines;
}

export interface EvalCaseResult {
  id: string;
  passed: boolean;
  details: string[];
}

function scoreCase(goldenCase: GoldenCase): EvalCaseResult {
  const details: string[] = [];
  let passed = true;

  try {
    const actualLines = buildActualLines(goldenCase);
    const actualByRef = new Map(actualLines.map((line) => [line.price_book_item_ref, line]));
    const expectedRefs = new Set(goldenCase.expected_estimate.lines.map((line) => line.price_book_item_ref));
    const tolerancePct = goldenCase.expected_estimate.tolerance.quantity_pct;

    for (const expected of goldenCase.expected_estimate.lines) {
      const actual = actualByRef.get(expected.price_book_item_ref);
      if (!actual) {
        passed = false;
        details.push(`missing expected line "${expected.price_book_item_ref}" (${expected.description})`);
        continue;
      }
      if (!withinTolerance(actual.quantity, expected.quantity, tolerancePct)) {
        passed = false;
        details.push(
          `quantity out of tolerance for "${expected.price_book_item_ref}": expected ${expected.quantity}, got ${actual.quantity} (tolerance ${tolerancePct}%)`,
        );
      }
    }

    for (const actual of actualLines) {
      if (!expectedRefs.has(actual.price_book_item_ref)) {
        passed = false;
        details.push(`unexpected extra line "${actual.price_book_item_ref}" (${actual.description}), quantity ${actual.quantity}`);
      }
    }
  } catch (error) {
    passed = false;
    const message = error instanceof FormulaError || error instanceof Error ? error.message : String(error);
    details.push(`error: ${message}`);
  }

  return { id: goldenCase.id, passed, details };
}

// --- Loading + running -----------------------------------------------------------

export interface EvalSummary {
  total: number;
  passed: number;
  failed: number;
  results: EvalCaseResult[];
}

async function loadGoldenCases(goldenDir: string): Promise<GoldenCase[]> {
  const entries = await readdir(goldenDir);
  const jsonFiles = entries.filter((entry) => entry.endsWith(".json")).sort();
  const cases: GoldenCase[] = [];
  for (const file of jsonFiles) {
    const raw = await readFile(join(goldenDir, file), "utf-8");
    const parsed = goldenCaseSchema.parse(JSON.parse(raw));
    cases.push(parsed);
  }
  return cases;
}

/**
 * Run the deterministic (no API key, no DB) eval mode: score every golden
 * case in `goldenDir` (defaults to evals/golden) and return a summary.
 * Exported so both the CLI entrypoint below and evals/runner.test.ts (the
 * thin vitest wrapper that runs this inside `pnpm test`) can call it.
 */
export async function runDeterministicEvals(goldenDir: string = GOLDEN_DIR): Promise<EvalSummary> {
  const cases = await loadGoldenCases(goldenDir);
  const results = cases.map(scoreCase);
  const passed = results.filter((result) => result.passed).length;
  return { total: results.length, passed, failed: results.length - passed, results };
}

function printSummary(summary: EvalSummary): void {
  for (const result of summary.results) {
    console.log(`${result.passed ? "PASS" : "FAIL"}  ${result.id}`);
    for (const detail of result.details) {
      console.log(`       - ${detail}`);
    }
  }
  console.log(`\n${summary.passed}/${summary.total} golden cases passed.`);
}

function resolveMode(): "deterministic" | "ai" {
  const flagArg = process.argv.find((arg) => arg.startsWith("--mode="));
  const mode = flagArg?.slice("--mode=".length) ?? process.env.EVAL_MODE ?? "deterministic";
  return mode === "ai" ? "ai" : "deterministic";
}

async function main(): Promise<void> {
  const mode = resolveMode();

  if (mode === "ai") {
    // Reserved for T037's AI-drafting pipeline (group-F-brief.md binding
    // decision 4). Always exits 0 for now — this is not yet a real gate.
    console.log("ai mode pending T037");
    return;
  }

  const summary = await runDeterministicEvals();
  printSummary(summary);
  if (summary.failed > 0) {
    process.exitCode = 1;
  }
}

// Only run when executed directly (`pnpm evals` / `tsx evals/runner.ts`),
// never when imported (e.g. by evals/runner.test.ts).
const isMain = Boolean(process.argv[1]) && import.meta.url === pathToFileURL(process.argv[1] as string).href;
if (isMain) {
  main().catch((error: unknown) => {
    console.error(error);
    process.exit(1);
  });
}
