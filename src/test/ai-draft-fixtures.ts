/**
 * ONE BUILDER FOR THE ESTIMATE-DRAFT GATEWAY'S RETURN SHAPE.
 *
 * Four suites mock `draftEstimateLines` (src/jobs/estimate-draft.test.ts,
 * src/modules/audit/wiring.test.ts, src/modules/pricebook/baseline.test.ts,
 * src/modules/ai/scope.test.ts) and each hand-built the resolved value. That
 * held for as long as the shape was `{ aiEventId, lines }` and stopped the
 * moment T101/T102 added the advisory channels: every one of those doubles
 * returned an object the real function can no longer return, and the pipeline
 * failed on all of them at once — with `status: "failed"`, which several of
 * those suites would have reported as a domain assertion rather than as a
 * stale double.
 *
 * So the shape is stated once, `satisfies DraftEstimateLinesResult` pins it to
 * the real one, and the next field added to the gateway's result is a compile
 * error HERE rather than four runtime failures somewhere else. A test double
 * that has quietly stopped resembling the thing it doubles is not a weaker
 * test, it is a test of something that does not exist.
 *
 * Type-only import of the result type: src/modules/ai/draft-estimate.ts is
 * `server-only`-gated, and a value import would drag the AI gateway into every
 * suite that only wants the shape.
 */
import type { DraftEstimateLinesResult } from "@/modules/ai/draft-estimate";
import type { EstimateDraftLine } from "@/modules/ai/prompts/estimate";

/** The fields every proposed line must carry; the rest take the schema's own defaults. */
export interface DraftLineInput {
  price_book_item_id: string;
  /** PRE-waste (contracts/api.md §5) — the server applies the waste factor to this. */
  base_quantity: number;
  rationale?: string;
  confidence?: "high" | "medium" | "low";
  quantity_basis?: EstimateDraftLine["quantity_basis"];
  line_type?: EstimateDraftLine["line_type"];
  measurement_refs?: string[];
}

/** One proposed line, filled out the way `estimateDraftLineSchema`'s defaults would fill it. */
export function draftLine(input: DraftLineInput): EstimateDraftLine {
  return {
    price_book_item_id: input.price_book_item_id,
    base_quantity: input.base_quantity,
    quantity_basis: input.quantity_basis ?? "assembly_formula",
    line_type: input.line_type ?? "standard",
    measurement_refs: input.measurement_refs ?? [],
    rationale: input.rationale ?? "formula-derived",
    confidence: input.confidence ?? "medium",
  };
}

export interface DraftResultOverrides {
  modifierCodesSuggested?: string[];
  conditionsObserved?: Record<string, number>;
  scopeNotes?: string[];
  exclusions?: string[];
  unknowns?: DraftEstimateLinesResult["unknowns"];
}

/**
 * A complete `draftEstimateLines` result. The advisory channels default to
 * EMPTY rather than absent, which is what a model that suggested nothing
 * actually returns — `estimateDraftOutputSchema` fills them in, so a real
 * call never yields `undefined` for one.
 */
export function draftResult(
  aiEventId: string,
  lines: (DraftLineInput | EstimateDraftLine)[],
  overrides: DraftResultOverrides = {},
): DraftEstimateLinesResult {
  return {
    aiEventId,
    lines: lines.map((line) => ("quantity_basis" in line ? (line as EstimateDraftLine) : draftLine(line))),
    modifierCodesSuggested: overrides.modifierCodesSuggested ?? [],
    conditionsObserved: overrides.conditionsObserved ?? {},
    scopeNotes: overrides.scopeNotes ?? [],
    exclusions: overrides.exclusions ?? [],
    unknowns: overrides.unknowns ?? [],
  } satisfies DraftEstimateLinesResult;
}
