/**
 * Estimate-drafting prompt (T037, group-H-brief.md binding decision 2).
 *
 * PURE MODULE — no `import "server-only"`, no database, no `aiCall`/SDK
 * import. This is deliberate, mirroring src/modules/pricebook/formula.ts:
 * evals/runner.ts (run standalone via `tsx`, see its own docstring) must be
 * able to import this file directly. `tsx` resolves the real `server-only`
 * npm package's "default" export condition, which THROWS UNCONDITIONALLY
 * (only Next's webpack "react-server" condition maps it to a no-op) — so
 * anything this module imports must itself be free of that marker,
 * transitively. src/modules/ai/draft-estimate.ts is the (server-only)
 * orchestration layer that wraps this prompt with the governed `aiCall`
 * gateway for the real product pipeline; this file only builds the prompt
 * and validates the shape of what comes back — the schema below intentionally
 * validates SHAPE only (a string rationale, a number quantity, an enum
 * confidence); it enforces none of the safety rules below, because none of
 * them can be expressed as "is this JSON well-formed."
 *
 * This module does NOT, by itself, bound how large a `quantity` this
 * schema accepts (`z.number()`, no `.max()`) or force confidence down for
 * quantities it cannot verify — those are runtime, per-estimate decisions
 * (they depend on THIS estimate's assemblies/measurement, which this pure
 * module never sees) and belong to the caller. src/jobs/estimate-draft.ts's
 * `priceProposedLines` (group-H fix-round-1, Finding 4) is where they are
 * actually enforced, server-side, after this prompt's output comes back:
 *   - an ABSOLUTE hard cap on quantity (currently 1000) — beyond it, the
 *     line is dropped outright (reason `quantity_exceeds_cap`), same as an
 *     unknown item. This is the backstop for the case the softer 10x
 *     assembly-formula clamp (binding decision 2d) cannot catch: an item
 *     with NO matching assembly formula had no ceiling at all before this.
 *   - confidence forced to at most `medium` for any item with no
 *     formula-derived quantity to check it against — never `high`,
 *     regardless of what the model itself returned — specifically so
 *     "Accept all high-confidence" (src/modules/estimate/dispositions.ts)
 *     can never bulk-admit a quantity nothing has actually verified.
 * The system prompt's rule 5 below asks the model to behave consistently
 * with the second rule already (an item the assemblies don't cover should
 * self-report at most "medium"); the server enforces it regardless of
 * whether the model complies.
 */
import { z } from "zod";
import type { MeasurementFormulaInput } from "@/modules/pricebook/formula";

/**
 * A price_book_item as shown to the model: id, name, kind, unit, cost
 * (verbatim group-H-brief.md binding decision 2). `cost` is context only —
 * the server prices every line independently from its OWN lookup of the
 * same row and never trusts a price the model might echo back or invent
 * (constitution II: AI drafts and cites, never prices).
 */
export interface EstimateDraftCatalogItem {
  id: string;
  name: string;
  kind: string;
  unit: string;
  /** `unit_cost_cents`. */
  cost: number;
}

export interface EstimateDraftAssemblyItem {
  priceBookItemId: string;
  quantityFormula: string;
  note?: string | null;
}

export interface EstimateDraftAssembly {
  id: string;
  name: string;
  jobType: string;
  items: EstimateDraftAssemblyItem[];
}

/**
 * The measurement JSON shown to the model — the same snake_case shape
 * `src/modules/pricebook/formula.ts`'s formula evaluator reads (so the
 * estimate-draft job can build ONE measurement object and use it for both
 * the prompt and its own server-side quantity-sanity check), plus
 * `predominant_pitch`, which formulas never reference but a roofing
 * estimator needs (steep-slope labor, waste factor context).
 */
export type EstimateDraftMeasurement = MeasurementFormulaInput & {
  predominant_pitch?: string | null;
};

/** Job types AI drafting ever runs for (FR-007: replacement only — the caller enforces this; this module just labels it). */
export type EstimateDraftJobType = "replacement" | "repair";

export const ESTIMATE_DRAFT_SYSTEM_PROMPT = `You are an expert roofing estimator working for a residential roofing contractor in the United States. You are drafting a line-item estimate for a full roof replacement from a roof measurement report and the contractor's own price book.

Rules you MUST follow, without exception:
1. You may ONLY propose line items using price_book_item_id values that appear in the "priceBook" catalog you are given. Never invent an item, a SKU, or an id that is not in that catalog.
2. You MUST NEVER invent, estimate, or return a price, cost, or dollar amount of any kind. Pricing is computed server-side from the contractor's own price book — your job is quantities and item selection only, never prices.
3. Use the "assemblies" you are given (if any match this job) as your primary guide for which items a standard replacement of this type needs and roughly what quantity each should be, adjusted for this specific roof's measurements (squares, pitch, waste factor, ridge/hip/valley/eave/rake footage, penetrations).
4. For every proposed line, give a short, specific "rationale" grounded in the measurement data (e.g. "40 ridge ft + 10% waste" or "22 squares x 3 bundles/square standard coverage") — never a generic or boilerplate reason.
5. Assign "confidence": "high" when the item and quantity are directly and unambiguously derived from the measurement and a matching assembly formula; "medium" when derived with a reasonable assumption (e.g. an item the assemblies don't cover but the measurement clearly implies); "low" when you are guessing or the measurement data is incomplete for that item.
6. Respond with ONLY a single JSON object matching the schema you were given in the instructions — no prose, no markdown fences, no commentary before or after the JSON.

Every proposed line is reviewed by a licensed human estimator before it ever reaches a customer — you are drafting a starting point for their review, not a final price.`;

export const estimateDraftLineSchema = z.object({
  price_book_item_id: z.string().min(1),
  quantity: z.number(),
  rationale: z.string().min(1),
  confidence: z.enum(["high", "medium", "low"]),
});
export type EstimateDraftLine = z.infer<typeof estimateDraftLineSchema>;

export const estimateDraftOutputSchema = z.object({
  lines: z.array(estimateDraftLineSchema),
});
export type EstimateDraftOutput = z.infer<typeof estimateDraftOutputSchema>;

export interface EstimateDraftPromptContentBlock {
  text: string;
  cacheControl?: boolean;
}

export interface BuildEstimateDraftPromptParams {
  jobType: EstimateDraftJobType;
  measurement: EstimateDraftMeasurement;
  catalog: EstimateDraftCatalogItem[];
  assemblies: EstimateDraftAssembly[];
}

export interface EstimateDraftPrompt {
  system: string;
  contentBlocks: EstimateDraftPromptContentBlock[];
}

const OUTPUT_SCHEMA_INSTRUCTION =
  'Return ONLY JSON of the exact shape {"lines": [{"price_book_item_id": string, "quantity": number, ' +
  '"rationale": string, "confidence": "high" | "medium" | "low"}]}. Every price_book_item_id MUST be one of ' +
  'the ids in the "priceBook" catalog above — never an id that is not in that list, and never a price.';

/**
 * Build the prompt for the estimate-drafting model call: a system prompt
 * plus two user-message content blocks — the price book catalog +
 * assemblies (large, stable across requests for the same company, so
 * `cacheControl: true` marks it as an Anthropic prompt-caching breakpoint)
 * followed by the smaller, per-request measurement + instruction block.
 * Pure and deterministic — no I/O, no randomness — so it is exercised
 * directly by both src/modules/ai/draft-estimate.ts (the governed
 * production path) and evals/runner.ts's `ai` mode (which builds its own,
 * ungoverned model call — see that file's docstring for why).
 */
export function buildEstimateDraftPrompt(params: BuildEstimateDraftPromptParams): EstimateDraftPrompt {
  const catalogBlockText = JSON.stringify({
    priceBook: params.catalog,
    assemblies: params.assemblies,
  });
  const instructionBlockText = JSON.stringify({
    jobType: params.jobType,
    measurement: params.measurement,
    instruction: OUTPUT_SCHEMA_INSTRUCTION,
  });

  return {
    system: ESTIMATE_DRAFT_SYSTEM_PROMPT,
    contentBlocks: [
      { text: catalogBlockText, cacheControl: true },
      { text: instructionBlockText },
    ],
  };
}
