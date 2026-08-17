/**
 * Condition predicates — "does this adjustment apply to THIS roof?" as
 * structured data rather than as a string expression (research.md D6,
 * data-model.md §2).
 *
 * WHY NOT A MINI-LANGUAGE, when this repo already has one. Which modifier
 * fires has to be three things a string expression makes hard: renderable
 * as a FORM (a non-programmer picks a field, an operator and a number),
 * explainable AFTER THE FACT (the "why is this number what it is" panel has
 * to say why each condition did or did not apply), and answerable about
 * MISSING DATA. The formula grammar next door is the right tool for "how
 * much"; this is the right tool for "whether".
 *
 * THREE-VALUED LOGIC, and it is the whole point of the module. A predicate
 * evaluates to true, false, or UNKNOWN — the third arising whenever a
 * measurement field the predicate reads has no value. data-model.md §7:
 * "a NULL field means the condition does not apply AND records that it
 * could not be evaluated." Unknown is not false, because `not(unknown)`
 * must not be true: without that rule a roof nobody measured could ACQUIRE
 * a labor multiplier by having a field left blank, which is the exact
 * failure mode FR-041 exists to prevent.
 *
 * Every evaluation returns the human sentence alongside the verdict. That
 * sentence is not decoration — "steep-slope did not apply because this
 * report records no story count" is what turns a silently absent charge
 * into an explainable one, and there is nowhere else it could come from:
 * only the evaluator knows which branch decided the answer.
 *
 * Pure module. No env, no DB, no `server-only` — importable from the eval
 * harness under `tsx`, like formula.ts beside it.
 */
import { z } from "zod";
import { MEASUREMENT_FORMULA_KEYS, type FormulaValues } from "./formula";

/** The comparison operators a predicate may use. Named rather than symbolic: this shape is authored by a form and stored as JSON. */
export const CONDITION_COMPARE_OPS = ["lt", "lte", "gt", "gte", "eq", "neq"] as const;
export type ConditionCompareOp = (typeof CONDITION_COMPARE_OPS)[number];

/**
 * data-model.md §2's predicate shape, exactly:
 * `always | all[] | any[] | not | compare{var, op, value} | between{var, lower, upper}`.
 *
 * `between` is INCLUSIVE at both ends, because the industry bands it exists
 * to express are: Xactimate's `RFG STEEP` is 7/12 through 9/12 and a 9/12
 * roof is in it.
 */
export type ConditionPredicate =
  | { readonly kind: "always" }
  | { readonly kind: "all"; readonly of: readonly ConditionPredicate[] }
  | { readonly kind: "any"; readonly of: readonly ConditionPredicate[] }
  | { readonly kind: "not"; readonly of: ConditionPredicate }
  | { readonly kind: "compare"; readonly var: string; readonly op: ConditionCompareOp; readonly value: number }
  | { readonly kind: "between"; readonly var: string; readonly lower: number; readonly upper: number };

/** The always-applies predicate. `assembly_item.condition` / `condition_modifier.condition` NULL means this. */
export const ALWAYS: ConditionPredicate = { kind: "always" };

export class ConditionError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ConditionError";
  }
}

// --- Parsing (the column is jsonb, so its contents are unknown) ----------------

const compareSchema = z.object({
  kind: z.literal("compare"),
  var: z.string().min(1),
  op: z.enum(CONDITION_COMPARE_OPS),
  value: z.number().finite(),
});

const betweenSchema = z
  .object({
    kind: z.literal("between"),
    var: z.string().min(1),
    lower: z.number().finite(),
    upper: z.number().finite(),
  })
  // An inverted band matches nothing, ever. Refusing it here means a
  // contractor who types 9 and 7 the wrong way round is told so, instead of
  // wondering for a month why their steep band never fires.
  .refine((value) => value.lower <= value.upper, { message: "`lower` must not exceed `upper`" });

export const conditionPredicateSchema: z.ZodType<ConditionPredicate> = z.lazy(() =>
  z.union([
    z.object({ kind: z.literal("always") }),
    z.object({ kind: z.literal("all"), of: z.array(conditionPredicateSchema).min(1) }),
    z.object({ kind: z.literal("any"), of: z.array(conditionPredicateSchema).min(1) }),
    z.object({ kind: z.literal("not"), of: conditionPredicateSchema }),
    compareSchema,
    betweenSchema,
  ]),
);

export type ConditionValidation =
  | { readonly valid: true; readonly predicate: ConditionPredicate }
  | { readonly valid: false; readonly error: string };

/**
 * Read a predicate out of a `jsonb` column. Returns a result rather than
 * throwing — an invalid stored predicate is a thing the editor has to
 * report, not an exception the pricing path should die on.
 *
 * An EMPTY `all`/`any` is refused. `all: []` is vacuously true and
 * `any: []` vacuously false in formal logic, and neither is what a
 * contractor who deleted the last row of a form meant; a predicate that
 * silently changed meaning when its last clause was removed would be a
 * modifier that starts firing on every job.
 */
export function parseConditionPredicate(value: unknown): ConditionValidation {
  const result = conditionPredicateSchema.safeParse(value);
  if (result.success) {
    return { valid: true, predicate: result.data };
  }
  return { valid: false, error: result.error.issues.map((issue) => issue.message).join("; ") };
}

/** Throwing variant, for callers that have already validated and treat a failure as a bug. */
export function requireConditionPredicate(value: unknown): ConditionPredicate {
  const parsed = parseConditionPredicate(value);
  if (!parsed.valid) {
    throw new ConditionError(`Invalid condition predicate: ${parsed.error}`);
  }
  return parsed.predicate;
}

// --- Human labels --------------------------------------------------------------

/**
 * How each measurement identifier is named in a sentence a contractor
 * reads. Anything absent falls back to the identifier with its underscores
 * opened out, which is always readable if not always graceful — so a
 * variable this map has never heard of still produces a usable reason
 * rather than a bare snake_case token.
 */
const VARIABLE_LABELS: Readonly<Record<string, string>> = {
  total_area_sqft: "total roof area",
  squares: "roof area in squares",
  ridge_ft: "ridge length",
  hip_ft: "hip length",
  valley_ft: "valley length",
  eave_ft: "eave length",
  rake_ft: "rake length",
  penetrations_count: "penetration count",
  waste_bps: "waste factor",
  pitch_rise: "pitch rise",
  pitch_multiplier: "pitch multiplier",
  stories: "number of stories",
  layer_count: "existing layer count",
  field_squares: "field area in squares",
  steep_sqft: "steep-slope area",
  low_slope_sqft: "low-slope area",
  decking_sqft: "decking area",
  flashing_ft: "flashing length",
  step_flashing_ft: "step flashing length",
  gutter_ft: "gutter length",
  downspout_ft: "downspout length",
  skylight_count: "skylight count",
  chimney_count: "chimney count",
  access_rating: "access rating",
};

export function variableLabel(name: string): string {
  return VARIABLE_LABELS[name] ?? name.replace(/_/g, " ");
}

const OP_PHRASES: Readonly<Record<ConditionCompareOp, string>> = {
  lt: "less than",
  lte: "at most",
  gt: "more than",
  gte: "at least",
  eq: "exactly",
  neq: "anything but",
};

/** Whether the identifier is one this product measures — used only to word "this report records no X" correctly. */
const MEASUREMENT_KEYS: ReadonlySet<string> = new Set<string>(MEASUREMENT_FORMULA_KEYS);

function missingPhrase(name: string): string {
  return MEASUREMENT_KEYS.has(name)
    ? `this report records no ${variableLabel(name)}`
    : `no value was supplied for ${variableLabel(name)}`;
}

// --- Evaluation ----------------------------------------------------------------

type Verdict = "true" | "false" | "unknown";

interface Outcome {
  verdict: Verdict;
  reason: string;
}

export interface ConditionEvaluation {
  /** True ONLY when the predicate definitely held. An unknown is never a match. */
  readonly matched: boolean;
  /** One sentence, written for a contractor, saying why. Always non-empty. */
  readonly reason: string;
  /**
   * Every variable the predicate could not read, deduplicated and in order
   * of first appearance — and EMPTY whenever the verdict was definite.
   *
   * Non-empty means "could not be evaluated"; empty means the answer is
   * settled. That biconditional is the contract, and it was briefly a lie
   * (review finding 8): `all` evaluates every clause, so a predicate with
   * one definite false and one unreadable clause returned a definite "does
   * not apply" carrying a non-empty `missingVars`, and a caller keying on
   * `missingVars.length` would have shown a "could not check" badge beside
   * a sentence saying exactly why it did not apply.
   *
   * Dropping them on a definite verdict loses nothing that matters: when
   * one clause of an `all` is definitely false, no value for the others
   * could change the answer, so there is no field the estimator could fill
   * in to move it. `all` still evaluates every clause — so when the verdict
   * IS unknown the list is complete rather than truncated by a short
   * circuit, which is the property that made the eager walk worth having.
   */
  readonly missingVars: readonly string[];
}

function readValue(name: string, values: FormulaValues, missing: string[]): number | undefined {
  const value = values[name];
  if (value === undefined || value === null || !Number.isFinite(value)) {
    if (!missing.includes(name)) missing.push(name);
    return undefined;
  }
  return value;
}

function compareValues(op: ConditionCompareOp, left: number, right: number): boolean {
  switch (op) {
    case "lt":
      return left < right;
    case "lte":
      return left <= right;
    case "gt":
      return left > right;
    case "gte":
      return left >= right;
    case "eq":
      return left === right;
    case "neq":
      return left !== right;
  }
}

/** Formats a number the way a contractor wrote it: no trailing `.0`, no exponent. */
function num(value: number): string {
  return Number.isInteger(value) ? String(value) : String(Number(value.toFixed(4)));
}

function evaluate(predicate: ConditionPredicate, values: FormulaValues, missing: string[]): Outcome {
  switch (predicate.kind) {
    case "always":
      return { verdict: "true", reason: "it applies to every job" };

    case "compare": {
      const actual = readValue(predicate.var, values, missing);
      if (actual === undefined) {
        return { verdict: "unknown", reason: missingPhrase(predicate.var) };
      }
      const held = compareValues(predicate.op, actual, predicate.value);
      const phrase = `${variableLabel(predicate.var)} is ${num(actual)}`;
      return {
        verdict: held ? "true" : "false",
        reason: held
          ? `${phrase}, which is ${OP_PHRASES[predicate.op]} ${num(predicate.value)}`
          : `${phrase}, which is not ${OP_PHRASES[predicate.op]} ${num(predicate.value)}`,
      };
    }

    case "between": {
      const actual = readValue(predicate.var, values, missing);
      if (actual === undefined) {
        return { verdict: "unknown", reason: missingPhrase(predicate.var) };
      }
      const held = actual >= predicate.lower && actual <= predicate.upper;
      const band = `${num(predicate.lower)} and ${num(predicate.upper)}`;
      const phrase = `${variableLabel(predicate.var)} is ${num(actual)}`;
      return {
        verdict: held ? "true" : "false",
        reason: held ? `${phrase}, which is between ${band}` : `${phrase}, which is not between ${band}`,
      };
    }

    case "not": {
      const inner = evaluate(predicate.of, values, missing);
      if (inner.verdict === "unknown") {
        // NOT of unknown is unknown, never true. This single line is what
        // stops a blank measurement field from CONFERRING a multiplier.
        return inner;
      }
      return {
        verdict: inner.verdict === "true" ? "false" : "true",
        reason: `it is not the case that ${inner.reason}`,
      };
    }

    case "all": {
      // Every child is evaluated, deliberately: short-circuiting on the
      // first false would hide the other fields the contractor still needs
      // to record, and `missingVars` is meant to be a complete answer.
      const outcomes = predicate.of.map((child) => evaluate(child, values, missing));
      const decisive = outcomes.find((o) => o.verdict === "false") ?? outcomes.find((o) => o.verdict === "unknown");
      if (decisive) {
        return { verdict: decisive.verdict, reason: decisive.reason };
      }
      return { verdict: "true", reason: outcomes.map((o) => o.reason).join(" and ") };
    }

    case "any": {
      const outcomes = predicate.of.map((child) => evaluate(child, values, missing));
      const held = outcomes.find((o) => o.verdict === "true");
      if (held) {
        return { verdict: "true", reason: held.reason };
      }
      const unknown = outcomes.find((o) => o.verdict === "unknown");
      if (unknown) {
        return { verdict: "unknown", reason: unknown.reason };
      }
      return { verdict: "false", reason: `none of these held: ${outcomes.map((o) => o.reason).join("; ")}` };
    }
  }
}

// --- The predicate as a FORM (T042, research.md D6) -----------------------------

/**
 * WHY THIS SECTION EXISTS AT ALL. D6's whole argument for structured JSON over
 * a string expression was that a condition has to be three things: renderable
 * as a FORM, explainable after the fact, and answerable about missing data.
 * `evaluateCondition` above is the second and third. This is the first — and
 * without it the settings page would have shipped a `<textarea>` full of JSON,
 * which is a mini-language with worse ergonomics and no validation, i.e. the
 * thing D6 rejected wearing a different hat.
 *
 * The form covers ONE clause: always, manual-only, a comparison, or a band.
 * That is deliberate rather than a first cut — every band the industry
 * actually uses is one clause (Xactimate's `RFG STEEP` is 7/12-9/12; `RFG
 * HIGH` is storeys >= 2; `ARMV` is layers = 2), and a form that could express
 * arbitrary nesting would be a visual programming language a roofer has to
 * learn. A stored predicate the form cannot represent is shown READ-ONLY with
 * its own sentence rather than silently flattened, so an imported or
 * hand-written nested predicate is never destroyed by opening its editor.
 */
export const CONDITION_FORM_KINDS = ["always", "manual", "compare", "between"] as const;
export type ConditionFormKind = (typeof CONDITION_FORM_KINDS)[number];

/** The one-clause shape a form round-trips. `manual` is a NULL predicate — deliberately not `always`. */
export interface ConditionForm {
  kind: ConditionFormKind;
  var?: string;
  op?: ConditionCompareOp;
  value?: number;
  lower?: number;
  upper?: number;
}

/**
 * The stored predicate as form fields, or `null` when the form cannot
 * represent it (`all`, `any`, `not`, or anything nested).
 *
 * `null` INPUT is `{kind: "manual"}`, not `{kind: "always"}`. The column's
 * NULL means "only applied by hand", and a form that offered "applies to every
 * job" for it would turn a dormant band into one that fires on every estimate
 * the first time somebody pressed Save.
 */
export function conditionFormOf(value: unknown): ConditionForm | null {
  if (value === null || value === undefined) return { kind: "manual" };
  const parsed = parseConditionPredicate(value);
  if (!parsed.valid) return null;
  const predicate = parsed.predicate;
  switch (predicate.kind) {
    case "always":
      return { kind: "always" };
    case "compare":
      return { kind: "compare", var: predicate.var, op: predicate.op, value: predicate.value };
    case "between":
      return { kind: "between", var: predicate.var, lower: predicate.lower, upper: predicate.upper };
    default:
      return null;
  }
}

/**
 * Form fields back to a predicate — `null` meaning MANUAL ONLY, which is what
 * the column stores for a band a human attaches deliberately.
 *
 * Throws `ConditionError` on a clause that cannot be built, naming the field,
 * because the caller is a form and the message goes beside an input.
 */
export function predicateFromForm(form: ConditionForm): ConditionPredicate | null {
  switch (form.kind) {
    case "manual":
      return null;
    case "always":
      return ALWAYS;
    case "compare": {
      if (!form.var) throw new ConditionError("Choose which measurement this condition looks at.");
      if (!form.op) throw new ConditionError("Choose how to compare it.");
      if (form.value === undefined || !Number.isFinite(form.value)) {
        throw new ConditionError("Enter the number to compare against.");
      }
      return { kind: "compare", var: form.var, op: form.op, value: form.value };
    }
    case "between": {
      if (!form.var) throw new ConditionError("Choose which measurement this band looks at.");
      if (form.lower === undefined || !Number.isFinite(form.lower) || form.upper === undefined || !Number.isFinite(form.upper)) {
        throw new ConditionError("Enter both ends of the band.");
      }
      if (form.lower > form.upper) {
        // Refused here as well as in the schema, so the message a contractor
        // sees names the two fields rather than a zod path. An inverted band
        // matches nothing, ever — and somebody who typed 9 and 7 the wrong way
        // round would otherwise wonder for a month why their steep band never
        // fires.
        throw new ConditionError("The low end of a band cannot be above the high end.");
      }
      return { kind: "between", var: form.var, lower: form.lower, upper: form.upper };
    }
  }
}

/**
 * WHAT A BAND DOES, in one sentence, WITHOUT a measurement to evaluate it
 * against — the settings page's job, where there is no roof in hand.
 *
 * Distinct from `evaluateCondition`'s `reason`, which says what happened on a
 * PARTICULAR roof ("pitch rise is 10, which is between 10 and 12"). This says
 * what the rule IS ("applies when pitch rise is between 10 and 12"), and it
 * handles the nested shapes the form cannot author, so a predicate that
 * arrived some other way is still readable rather than printed as JSON.
 */
export function describeCondition(value: unknown): string {
  if (value === null || value === undefined) return "applied by hand only";
  const parsed = parseConditionPredicate(value);
  if (!parsed.valid) return `cannot be read (${parsed.error})`;
  return `applies when ${describePredicate(parsed.predicate)}`;
}

function describePredicate(predicate: ConditionPredicate): string {
  switch (predicate.kind) {
    case "always":
      return "every job";
    case "compare":
      return `${variableLabel(predicate.var)} is ${OP_PHRASES[predicate.op]} ${num(predicate.value)}`;
    case "between":
      return `${variableLabel(predicate.var)} is between ${num(predicate.lower)} and ${num(predicate.upper)}`;
    case "not":
      return `it is not the case that ${describePredicate(predicate.of)}`;
    case "all":
      return predicate.of.map(describePredicate).join(" and ");
    case "any":
      return predicate.of.map(describePredicate).join(" or ");
  }
}

/**
 * Does this predicate hold for this measurement?
 *
 * `matched` is true ONLY on a definite yes. A predicate that could not be
 * evaluated returns `matched: false` with a non-empty `missingVars`, and
 * the caller is expected to show those two states differently: "does not
 * apply" and "could not be checked" are different things to tell an
 * estimator about a charge that is not on their estimate.
 *
 * Pure and total: it reads no clock, no database and no environment, and
 * every branch returns.
 */
export function evaluateCondition(predicate: ConditionPredicate, values: FormulaValues): ConditionEvaluation {
  const missing: string[] = [];
  const outcome = evaluate(predicate, values, missing);
  return {
    matched: outcome.verdict === "true",
    reason: outcome.reason,
    // Reported ONLY when the verdict is genuinely unknown — see the field's
    // docstring. A definite yes or no is an answer no missing field could
    // have changed, and saying otherwise contradicts `reason` in the same
    // object.
    missingVars: outcome.verdict === "unknown" ? missing : [],
  };
}
