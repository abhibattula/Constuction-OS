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
 *   - `ai`: for each golden case, builds a price book catalog + assemblies
 *     from the case's OWN JSON (no database), calls the real Claude model
 *     with the SAME prompt src/modules/ai/draft-estimate.ts builds
 *     (src/modules/ai/prompts/estimate.ts — a pure module, safe to import
 *     here), and scores the proposed lines with the exact same
 *     `scoreActualLines` logic the deterministic mode uses. Requires
 *     `ANTHROPIC_API_KEY`; without it, prints a message and exits 0 (CI-safe
 *     — see `resolveMode`'s caller in `main`).
 *
 *     Deliberately does NOT call src/modules/ai/draft-estimate.ts's
 *     `draftEstimateLines` (the governed, `aiCall`-gateway path the real
 *     product pipeline uses) — that module (transitively, via
 *     src/modules/ai/client.ts) carries `import "server-only"`, and the
 *     real `server-only` npm package THROWS UNCONDITIONALLY when resolved
 *     outside Next's webpack "react-server" condition, which plain `tsx`
 *     never sets (verified empirically; only Next's bundler maps it to a
 *     no-op). That is the same reason this file avoids src/db/client.ts,
 *     src/db/tenancy.ts, and src/lib/env.ts (see below) — it now also rules
 *     out anything that imports the AI gateway. This mode therefore makes
 *     its own, UNGOVERNED model call (no `ai_event` row — there is no
 *     company/session for one to belong to) purely for offline model-
 *     quality measurement; it is not, and must never become, a path real
 *     product estimate data flows through.
 */
import { readFile, readdir } from "node:fs/promises";
import { fileURLToPath, pathToFileURL } from "node:url";
import { join } from "node:path";
import Anthropic from "@anthropic-ai/sdk";
import { z } from "zod";
import {
  buildEstimateDraftPrompt,
  estimateDraftOutputSchema,
  type EstimateDraftAssembly,
  type EstimateDraftCatalogItem,
} from "../src/modules/ai/prompts/estimate";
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

export interface ActualLine {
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

/**
 * Score a set of ALREADY-BUILT actual lines against a golden case's
 * `expected_estimate` — every expected `price_book_item_ref` must be
 * present within tolerance, and no actual line may reference a ref the
 * case didn't expect. Pure and mode-agnostic: the deterministic mode below
 * builds `actualLines` via `evaluateFormula`; `runAiEvals` builds them from
 * the model's proposed lines — both score through this ONE function so
 * "pass" means the same thing in either mode.
 */
export function scoreActualLines(goldenCase: GoldenCase, actualLines: ActualLine[]): EvalCaseResult {
  const details: string[] = [];
  let passed = true;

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

  return { id: goldenCase.id, passed, details };
}

function scoreCase(goldenCase: GoldenCase): EvalCaseResult {
  try {
    return scoreActualLines(goldenCase, buildActualLines(goldenCase));
  } catch (error) {
    const message = error instanceof FormulaError || error instanceof Error ? error.message : String(error);
    return { id: goldenCase.id, passed: false, details: [`error: ${message}`] };
  }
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

const AI_EVAL_MODEL = "claude-opus-5";

/** Build one golden case's `price_book`/`assemblies` into the shapes src/modules/ai/prompts/estimate.ts's prompt builder expects. */
function buildAiEvalContext(goldenCase: GoldenCase): { catalog: EstimateDraftCatalogItem[]; assemblies: EstimateDraftAssembly[] } {
  const catalog: EstimateDraftCatalogItem[] = goldenCase.price_book.map((item) => ({
    id: item.id,
    name: item.name,
    kind: item.kind,
    unit: item.unit,
    cost: item.unit_cost_cents,
  }));
  const assemblies: EstimateDraftAssembly[] = goldenCase.assemblies.map((asm) => ({
    id: asm.id,
    name: asm.name,
    jobType: asm.job_type,
    items: asm.items.map((item) => ({
      priceBookItemId: item.price_book_item_id,
      quantityFormula: item.quantity_formula,
      note: item.note ?? null,
    })),
  }));
  return { catalog, assemblies };
}

/**
 * Call the real Claude model for one golden case (see this file's top
 * docstring for why this is an UNGOVERNED call, not `draftEstimateLines`)
 * and score its proposed lines. Never throws — any failure (network,
 * malformed output, schema mismatch) becomes a failed `EvalCaseResult`,
 * same as a deterministic-mode formula error.
 */
async function scoreCaseWithAi(goldenCase: GoldenCase, apiKey: string): Promise<EvalCaseResult> {
  try {
    const { catalog, assemblies } = buildAiEvalContext(goldenCase);
    const { system, contentBlocks } = buildEstimateDraftPrompt({
      jobType: "replacement",
      measurement: goldenCase.measurement,
      catalog,
      assemblies,
    });

    const client = new Anthropic({ apiKey });
    const message = await client.messages.create({
      model: AI_EVAL_MODEL,
      max_tokens: 4096,
      system,
      messages: [
        {
          role: "user",
          content: contentBlocks.map((block) => ({
            type: "text" as const,
            text: block.text,
            ...(block.cacheControl ? { cache_control: { type: "ephemeral" as const } } : {}),
          })),
        },
      ],
    });

    const textBlock = message.content.find(
      (block): block is Extract<typeof block, { type: "text" }> => block.type === "text",
    );
    if (!textBlock) {
      return { id: goldenCase.id, passed: false, details: ["error: model response contained no text content block"] };
    }

    const output = estimateDraftOutputSchema.parse(JSON.parse(textBlock.text));
    const priceBookById = new Map(goldenCase.price_book.map((item) => [item.id, item]));
    const actualLines: ActualLine[] = output.lines.map((line) => {
      const priced = priceBookById.get(line.price_book_item_id);
      // Unknown to this case's catalog (the model hallucinated an id) maps
      // to a ref that can never be in `expected_estimate` — scoreActualLines
      // correctly reports that as an "unexpected extra line", exactly the
      // outcome we want to catch.
      return {
        description: priced?.name ?? line.price_book_item_id,
        price_book_item_ref: line.price_book_item_id,
        quantity: line.quantity,
        unit: priced?.unit ?? "unknown",
      };
    });

    return scoreActualLines(goldenCase, actualLines);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return { id: goldenCase.id, passed: false, details: [`error: ${message}`] };
  }
}

/**
 * Run the `ai` eval mode: `null` when `ANTHROPIC_API_KEY` is absent (the
 * CI-safe skip — checked via `process.env` directly, NOT
 * src/lib/env.ts, which is `server-only`-gated and would throw under plain
 * `tsx`; see this file's top docstring), otherwise a real summary scored
 * against the live model.
 */
export async function runAiEvals(goldenDir: string = GOLDEN_DIR): Promise<EvalSummary | null> {
  const apiKey = process.env.ANTHROPIC_API_KEY;
  if (!apiKey) {
    return null;
  }

  const cases = await loadGoldenCases(goldenDir);
  const results: EvalCaseResult[] = [];
  for (const goldenCase of cases) {
    results.push(await scoreCaseWithAi(goldenCase, apiKey));
  }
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
    const summary = await runAiEvals();
    if (!summary) {
      console.log("ai mode: ANTHROPIC_API_KEY not set — skipping (CI-safe).");
      return;
    }
    printSummary(summary);
    if (summary.failed > 0) {
      process.exitCode = 1;
    }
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
