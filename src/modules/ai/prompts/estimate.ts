/**
 * Estimate-drafting prompt (T037, group-H-brief.md binding decision 2;
 * brought onto contracts/api.md §5 by T099/T100).
 *
 * PURE MODULE — no `import "server-only"`, no database, no `aiCall`/SDK
 * import. This is deliberate, mirroring src/modules/pricebook/formula.ts:
 * evals/runner.ts (run standalone via `tsx`, see its own docstring) must be
 * able to import this file directly. `tsx` resolves the real `server-only`
 * npm package's "default" export condition, which THROWS UNCONDITIONALLY
 * (only Next's webpack "react-server" condition maps it to a no-op) — so
 * anything this module imports must itself be free of that marker,
 * transitively. That is why the one value import below reaches
 * `../../pricebook/formula` by a RELATIVE specifier: the `@/` alias resolves
 * under Next and Vitest but not under plain `tsx`, and a type-only import
 * (which is all this file used to have) is erased before that matters.
 * src/modules/ai/draft-estimate.ts is the (server-only) orchestration layer
 * that wraps this prompt with the governed `aiCall` gateway for the real
 * product pipeline; this file only builds the prompt and validates the shape
 * of what comes back.
 *
 * THE MODEL RETURNS A PRE-WASTE `base_quantity` (T099, contracts/api.md §5).
 * It did not always. The shipped prompt used to ask for a POST-waste
 * `quantity` and said so five ways — rule 3 told the model to "adjust for
 * waste factor", rule 4's worked example was "40 ridge ft + 10% waste", the
 * schema field was `quantity`, the assemblies went over with their
 * `quantityFormula` (which on an un-migrated company multiplies waste in),
 * and evals/runner.ts graded the golden set against those same post-waste
 * formulas. Group D implemented §5's pre-waste contract against that prompt
 * and applied waste twice: 73 bundles where 66 is correct, $245.00 over on
 * the largest material line of a 20-square roof, which was T038's armed trap
 * verbatim. So the prompt, this schema and all ten goldens moved together,
 * and NONE of them may move back alone. Two things here hold that line:
 * `PRE_WASTE_RULE` says it to the model in the words the old rule 3 used to
 * contradict, and `buildEstimateDraftPrompt` WITHHOLDS any assembly formula
 * that applies waste itself, because handing the model a formula that
 * multiplies waste in while asking it for a pre-waste number is the same
 * instruction the old prompt gave.
 *
 * THE MODEL IS NEVER SHOWN A COST (T100, contracts/api.md §5.1). The catalog
 * block used to carry `unit_cost_cents` per item as "context only". That was
 * the single input that made "never return a price" hard to hold: a model
 * that has been shown the numbers can echo one back, and the resulting line
 * would look exactly like a line the server priced. `buildEstimateDraftPrompt`
 * now PROJECTS every catalog row and assembly item onto the fields below
 * rather than serialising the objects it is handed, so what the model sees is
 * decided here and not by whatever a caller's `.map` happened to include.
 *
 * SHAPE, NOT SAFETY. `estimateDraftOutputSchema` validates that the JSON is
 * well-formed — a string rationale, a number quantity, an enum confidence. It
 * enforces none of the server-authority rules in contracts/api.md §5.2-§5.6,
 * because none of them can be expressed as "is this JSON well-formed": those
 * are runtime, per-estimate decisions (they depend on THIS estimate's
 * assemblies, measurement and conditions, which this pure module never sees)
 * and belong to src/jobs/estimate-draft.ts. In particular this module does
 * NOT bound how large a `base_quantity` it accepts (`z.number()`, no
 * `.max()`) or force confidence down for quantities it cannot verify. That
 * is `priceProposedLines`/`applyPricedLines` there:
 *   - an ABSOLUTE hard cap on `base_quantity` (currently 1000) — beyond it,
 *     the line is dropped outright (reason `quantity_exceeds_cap`), same as
 *     an unknown item. Run against the PRE-waste figure (T103) so a waste
 *     factor cannot eat the clamp headroom.
 *   - confidence forced to at most `medium` for any item with no
 *     formula-derived quantity to check it against — never `high`,
 *     regardless of what the model itself returned — specifically so
 *     "Accept all high-confidence" (src/modules/estimate/dispositions.ts)
 *     can never bulk-admit a quantity nothing has actually verified.
 *   - confidence forced to `low` on any line whose conditions could not be
 *     evaluated because of a field the MODEL claimed to observe (T102).
 * The system prompt's rule 6 below asks the model to behave consistently
 * with the second rule already; the server enforces it regardless of whether
 * the model complies.
 */
import { z } from "zod";
import {
  formulaAppliesWasteItself,
  MEASUREMENT_FORMULA_INPUT_KEYS,
  type MeasurementFormulaInput,
} from "../../pricebook/formula";

/**
 * A price_book_item as shown to the model: id, name, kind, unit.
 *
 * NO COST FIELD, AND THAT ABSENCE IS THE POINT (T100, contracts/api.md
 * §5.1: "The model's context no longer contains catalog unit costs"). It
 * carried `cost` — the row's `unit_cost_cents` — as declared context until
 * this task. Nothing read it back: the server has always priced every line
 * from its own lookup of the same row. But the constitution's rule is that
 * AI never prices (II), and the cheapest way to keep a promise about what a
 * model returns is not to put the answer in front of it. Item selection and
 * quantities need a name, a kind and a unit; they have never needed a price.
 */
export interface EstimateDraftCatalogItem {
  id: string;
  name: string;
  kind: string;
  unit: string;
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
 * `src/modules/pricebook/formula.ts`'s formula evaluator reads, so the
 * estimate-draft job builds ONE measurement object and uses it for both the
 * prompt and its own server-side quantity-sanity check.
 *
 * IT IS THE WHOLE VOCABULARY NOW, INCLUDING THE CONDITION FIELDS (T099).
 * The job used to keep two objects — a narrow one for the model and a wide
 * one for the server — and the comment there deferred the choice to this
 * group. Widening it is what makes §5.2 and §5.3 possible to comply with
 * usefully: `modifier_codes_suggested` is only worth reading if the model can
 * see `stories` and `layer_count` for itself, and `conditions_observed` is
 * meant to report what the report does NOT record, which the model cannot
 * know while the recorded fields are hidden from it.
 */
export type EstimateDraftMeasurement = MeasurementFormulaInput;

/** Job types AI drafting ever runs for (FR-007: replacement only — the caller enforces this; this module just labels it). */
export type EstimateDraftJobType = "replacement" | "repair";

/**
 * Line types the MODEL may assign (contracts/api.md §5.5). `allowance` and
 * `alternate` are human-only and are not merely omitted from this list — an
 * allowance IS a dollar figure the contractor carries for scope nobody has
 * measured, and an alternate is a commercial decision about what to offer a
 * general contractor. Both are prices in the sense constitution II means,
 * and neither is a quantity judgement. `optional` is human-only for the same
 * reason: it decides what does and does not sit in the base bid.
 *
 * Exported so src/jobs/estimate-draft.ts can re-check membership before it
 * writes `estimate_line.line_type`, which accepts all six. Schema validation
 * here is the boundary for a REAL model call; that check is the boundary for
 * everything else that reaches the writer.
 */
export const ESTIMATE_DRAFT_LINE_TYPES = ["standard", "unit_price", "note"] as const;
export type EstimateDraftLineType = (typeof ESTIMATE_DRAFT_LINE_TYPES)[number];

/** Where a proposed quantity came from — the model's own account of its evidence (contracts/api.md §5). */
export const ESTIMATE_DRAFT_QUANTITY_BASES = ["measurement", "assembly_formula", "assumption"] as const;
export type EstimateDraftQuantityBasis = (typeof ESTIMATE_DRAFT_QUANTITY_BASES)[number];

/**
 * The one sentence this whole group exists to make true, kept as a named
 * constant so the prompt and the tests that pin it cannot drift: the model
 * returns the quantity BEFORE waste, and the server adds waste itself.
 */
export const PRE_WASTE_RULE =
  'Every "base_quantity" you return is the quantity BEFORE waste — before any waste factor, ' +
  "cut-loss allowance, overage or round-up-for-ordering. The server applies the contractor's own " +
  "waste factor to your figure afterwards, from their price book and this measurement report. If you " +
  "include waste yourself it is applied twice and the customer is overcharged by roughly that factor " +
  "on the largest material line of the estimate.";

export const ESTIMATE_DRAFT_SYSTEM_PROMPT = `You are an expert roofing estimator working for a residential roofing contractor in the United States. You are drafting a line-item estimate for a full roof replacement from a roof measurement report and the contractor's own price book.

Rules you MUST follow, without exception:
1. You may ONLY propose line items using price_book_item_id values that appear in the "priceBook" catalog you are given. Never invent an item, a SKU, or an id that is not in that catalog.
2. You MUST NEVER invent, estimate, or return a price, cost, rate, factor or dollar amount of any kind. You are not shown the contractor's costs, and you must not ask for them, guess at them, or describe one in a rationale. Pricing is computed server-side from the contractor's own price book — your job is quantities and item selection only.
3. ${PRE_WASTE_RULE}
4. Use the "assemblies" you are given (if any match this job) as your primary guide for which items a standard replacement of this type needs and roughly what quantity each should be, adjusted for this specific roof's measurements (squares, pitch, ridge/hip/valley/eave/rake footage, penetrations). An assembly item whose "quantityFormula" is null has been withheld because it already includes a waste factor — treat that item as one you must reason about from the measurement instead, and still return a pre-waste figure.
5. For every proposed line, give a short, specific "rationale" grounded in the measurement data (e.g. "40 ridge ft of ridge cap" or "22 squares x 3 bundles/square standard coverage"), and list the measurement fields you used in "measurement_refs" (e.g. ["squares", "eave_ft"]) — never a generic or boilerplate reason.
6. Assign "confidence": "high" when the item and quantity are directly and unambiguously derived from the measurement and a matching assembly formula; "medium" when derived with a reasonable assumption (e.g. an item the assemblies don't cover but the measurement clearly implies); "low" when you are guessing or the measurement data is incomplete for that item.
7. "line_type" is "standard" for ordinary work, "unit_price" for scope that cannot be quantified until the roof is opened up (decking replacement is the usual case), and "note" for a line that carries wording rather than work. You may NOT return "allowance", "alternate" or "optional" — an allowance is a dollar figure and an alternate is a commercial decision, and both belong to the human estimator.
8. "modifier_codes_suggested" is ADVISORY ONLY. The server evaluates every condition itself against the measurement report and will apply the ones that match whether or not you named them, and refuse the ones that do not whether or not you named them. Suggest a code only when the recorded measurement supports it.
9. "conditions_observed" is for a fact you believe about this roof that the measurement report does NOT record — for example a second layer of shingles visible in a photo when "layer_count" is absent. It NEVER prices anything. It is shown to the human estimator as a question, and nothing you put there can move a number until they confirm it on the report themselves.
10. Use "exclusions" for scope this estimate does not cover, and "unknowns" for scope nobody can quantify yet, each with what you recommend doing about it ("unit_price" or "allowance", for the human to decide).
11. Respond with ONLY a single JSON object matching the schema you were given in the instructions — no prose, no markdown fences, no commentary before or after the JSON.

Every proposed line is reviewed by a licensed human estimator before it ever reaches a customer — you are drafting a starting point for their review, not a final price.`;

export const estimateDraftLineSchema = z.object({
  price_book_item_id: z.string().min(1),
  /** PRE-waste (contracts/api.md §5, `PRE_WASTE_RULE`). The server applies waste to this. */
  base_quantity: z.number(),
  quantity_basis: z.enum(ESTIMATE_DRAFT_QUANTITY_BASES).default("assumption"),
  line_type: z.enum(ESTIMATE_DRAFT_LINE_TYPES).default("standard"),
  measurement_refs: z.array(z.string()).default([]),
  rationale: z.string().min(1),
  confidence: z.enum(["high", "medium", "low"]),
});
export type EstimateDraftLine = z.infer<typeof estimateDraftLineSchema>;

/** One piece of scope nobody can quantify yet, and what the model recommends doing about it. */
export const estimateDraftUnknownSchema = z.object({
  item: z.string().min(1),
  recommend: z.string().min(1),
});
export type EstimateDraftUnknown = z.infer<typeof estimateDraftUnknownSchema>;

export const estimateDraftOutputSchema = z.object({
  lines: z.array(estimateDraftLineSchema),
  /** ADVISORY ONLY — contracts/api.md §5.2. The server evaluates every predicate itself. */
  modifier_codes_suggested: z.array(z.string()).default([]),
  /**
   * NEVER FEEDS PRICING — contracts/api.md §5.3. A model-supplied value for a
   * field the report leaves NULL becomes a measurement SUGGESTION a human
   * must confirm, and holds the lines it would have affected at low
   * confidence until they do.
   */
  conditions_observed: z.record(z.string(), z.number()).default({}),
  scope_notes: z.array(z.string()).default([]),
  exclusions: z.array(z.string()).default([]),
  unknowns: z.array(estimateDraftUnknownSchema).default([]),
});
export type EstimateDraftOutput = z.infer<typeof estimateDraftOutputSchema>;

/**
 * THE READ SIDE OF A STORED `ai_event.output`, AND ONLY THE PART A READER
 * NEEDS (review J HIGH 2).
 *
 * `estimateDraftOutputSchema` is a WRITE-side contract: it validates what a
 * model just returned, this deploy, against this prompt. The AI review screen
 * re-parses the STORED blob on every render to recover each line's rationale,
 * and it used the write schema to do it — so T099's `quantity` ->
 * `base_quantity` rename made every blob written before that deploy fail
 * validation, and the screen dropped the model's account of itself for every
 * pre-deploy draft, silently, on a `continue`.
 *
 * That is squarely constitutional: II requires AI output to be labelled as
 * AI-generated until a human verifies it, and the rationale is the thing the
 * estimator reviews the line AGAINST.
 *
 * So a reader parses for what it reads. Two fields, both of which have been in
 * every shape this schema has ever had, and no `.strict()` — a blob carrying
 * `quantity`, `base_quantity`, both or neither passes, because none of that is
 * any of a rationale reader's business. The next rename cannot reach it.
 */
export const estimateDraftRationaleSchema = z.object({
  lines: z.array(z.object({ price_book_item_id: z.string().min(1), rationale: z.string().min(1) })),
});
export type EstimateDraftRationales = z.infer<typeof estimateDraftRationaleSchema>;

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
  /**
   * WHAT THE MODEL WAS ACTUALLY SHOWN, after every projection and every
   * withholding — the governance record's half of the same decision (review J
   * LOW 2).
   *
   * `aiCall` stores its `input` as `ai_event.input_refs`, and the caller used
   * to hand it the objects it had HANDED IN rather than the ones that went
   * over. Since `buildEstimateDraftPrompt` withholds any assembly formula that
   * applies waste itself, the record of "what we asked the AI" contained a
   * formula the AI never saw — on exactly the companies where the difference
   * matters. Constitution II's inputs hash stayed deterministic either way; it
   * was the human-readable half that over-stated.
   *
   * Its assembly items carry `quantityFormula: null` for a withheld formula,
   * exactly as the model's copy does, so the record shows the gap rather than
   * papering over it.
   */
  sent: EstimateDraftPromptSent;
}

/** The prompt's own view of its inputs — see `EstimateDraftPrompt.sent`. */
export interface EstimateDraftPromptSent {
  jobType: EstimateDraftJobType;
  measurement: EstimateDraftMeasurement;
  catalog: EstimateDraftCatalogItem[];
  assemblies: { id: string; name: string; jobType: string; items: PromptAssemblyItem[] }[];
}

const OUTPUT_SCHEMA_INSTRUCTION =
  'Return ONLY JSON of the exact shape {"lines": [{"price_book_item_id": string, "base_quantity": number, ' +
  '"quantity_basis": "measurement" | "assembly_formula" | "assumption", "line_type": "standard" | "unit_price" | "note", ' +
  '"measurement_refs": string[], "rationale": string, "confidence": "high" | "medium" | "low"}], ' +
  '"modifier_codes_suggested": string[], "conditions_observed": {[measurement_field: string]: number}, ' +
  '"scope_notes": string[], "exclusions": string[], "unknowns": [{"item": string, "recommend": string}]}. ' +
  'Every price_book_item_id MUST be one of the ids in the "priceBook" catalog above — never an id that is not in ' +
  "that list. Every base_quantity is PRE-waste. No field anywhere in this object may be a price, a cost, a rate or a dollar amount.";

/** Said in the withheld formula's place, so the gap is legible to the model rather than looking like an assembly item with no rule. */
const WITHHELD_FORMULA_NOTE =
  "quantityFormula withheld: it already includes a waste factor, and base_quantity must be pre-waste.";

/**
 * What the model is shown for one assembly item — the projection, not the
 * row. `quantityFormula` is null exactly when the contractor's own formula
 * applies waste itself.
 */
export interface PromptAssemblyItem {
  priceBookItemId: string;
  quantityFormula: string | null;
  note: string | null;
}

/**
 * THE MEASUREMENT, PROJECTED (review J MEDIUM 2).
 *
 * The catalog and the assembly items were rebuilt field by field and the
 * measurement was not: `measurement: params.measurement` handed the caller's
 * object to `JSON.stringify` as it arrived. The excess-property argument this
 * module makes for the catalog applies here unchanged, and with a named hazard
 * behind it — `EstimateDraftMeasurement` is `MeasurementFormulaInput`,
 * TypeScript's excess-property check does not survive a variable, and
 * `measurement_report` also carries `report_document_url`, a private R2
 * storage key that has no business in a model's context. The loader projects
 * today, so the risk was theoretical; the GUARANTEE this module states was not.
 *
 * Absent stays absent rather than becoming an explicit `undefined`: "nobody
 * measured this" is a real state, and a missing key is how the model reads it.
 */
function promptMeasurement(measurement: EstimateDraftMeasurement): EstimateDraftMeasurement {
  const projected: Record<string, unknown> = {};
  for (const key of MEASUREMENT_FORMULA_INPUT_KEYS) {
    const value = measurement[key];
    if (value !== undefined) projected[key] = value;
  }
  return projected as EstimateDraftMeasurement;
}

/**
 * WITHHOLD A FORMULA THAT APPLIES WASTE ITSELF (T099/T100).
 *
 * Rule 4 tells the model to use these formulas as its primary guide and rule
 * 3 tells it to return a pre-waste figure. On a company whose formulas
 * predate T038 — a contractor's own waste-bearing formula, or a seeded row
 * migration 0046 deliberately declined to rewrite — those two instructions
 * contradict each other, and the model resolving them the wrong way is
 * precisely the 10.6% overcharge this group closes: the server would apply
 * waste to a figure that already had it.
 *
 * `formulaAppliesWasteItself` is the SAME rule `applyBaselineCatalog` refuses
 * to seed against and `src/modules/estimate/line-pricing.ts` forces the
 * line's waste to zero for — one predicate, three consumers, so a formula
 * cannot be judged waste-bearing at pricing time and waste-free here. An
 * unparseable formula is withheld too: it cannot have produced a quantity, so
 * showing it to the model teaches nothing and risks being copied.
 */
function promptAssemblyItem(item: EstimateDraftAssemblyItem): PromptAssemblyItem {
  let withhold: boolean;
  try {
    withhold = formulaAppliesWasteItself(item.quantityFormula);
  } catch {
    withhold = true;
  }
  return {
    priceBookItemId: item.priceBookItemId,
    quantityFormula: withhold ? null : item.quantityFormula,
    note: withhold ? WITHHELD_FORMULA_NOTE : (item.note ?? null),
  };
}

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
 *
 * IT PROJECTS RATHER THAN PASSES THROUGH (T100). Every catalog row and
 * assembly item is rebuilt field by field here instead of being handed to
 * `JSON.stringify` as it arrived. TypeScript's excess-property check does not
 * survive a variable, so a caller's `.map` that carried `unitCostCents` or
 * `defaultMarkupBps` along would type-check and ship the cost straight into
 * the model's context — which is the thing §5.1 forbids, and which is how the
 * cost got there in the first place. Deciding what the model sees is this
 * function's job, not the caller's.
 */
export function buildEstimateDraftPrompt(params: BuildEstimateDraftPromptParams): EstimateDraftPrompt {
  // Projected ONCE, serialised into the prompt and returned as `sent`, so the
  // governance record and the model's context cannot come apart: they are the
  // same objects.
  const sent: EstimateDraftPromptSent = {
    jobType: params.jobType,
    measurement: promptMeasurement(params.measurement),
    catalog: params.catalog.map((item) => ({
      id: item.id,
      name: item.name,
      kind: item.kind,
      unit: item.unit,
    })),
    assemblies: params.assemblies.map((asm) => ({
      id: asm.id,
      name: asm.name,
      jobType: asm.jobType,
      items: asm.items.map(promptAssemblyItem),
    })),
  };

  const catalogBlockText = JSON.stringify({ priceBook: sent.catalog, assemblies: sent.assemblies });
  const instructionBlockText = JSON.stringify({
    jobType: sent.jobType,
    measurement: sent.measurement,
    instruction: OUTPUT_SCHEMA_INSTRUCTION,
  });

  return {
    system: ESTIMATE_DRAFT_SYSTEM_PROMPT,
    contentBlocks: [
      { text: catalogBlockText, cacheControl: true },
      { text: instructionBlockText },
    ],
    sent,
  };
}
