// SERVER-ONLY MODULE: reads the catalog and the measurement inside the
// caller's transaction. Under plain Vitest/Node the `server-only` specifier
// is aliased to an empty stub — see vitest.config.ts.
import "server-only";

import { and, asc, eq, isNull } from "drizzle-orm";
import type { DatabaseTransaction } from "@/db";
import { conditionModifier, estimateLineModifier } from "@/db/schema/conditions";
import type { CostComponentCents } from "@/db/schema/pricebook";
import { crew, priceBookItem } from "@/db/schema/pricebook";
import { measurementReport } from "@/db/schema/measurement";
import { quantityToMilliBigInt, roundHalfUpDiv } from "@/lib/money";
import { evaluateCondition, parseConditionPredicate } from "@/modules/pricebook/conditions";
import { buildFormulaValues, type FormulaValues } from "@/modules/pricebook/formula";
import { formulaAppliesWasteItself } from "@/modules/pricebook/baseline";
import { itemCrewHoursPerUnit } from "@/modules/pricebook";
import {
  appliesToKind,
  applyConditionModifiers,
  type ApplicableModifier,
  type AppliedModifier,
} from "./modifiers";

/**
 * The seam between a catalog row and a priced estimate line (T036, T036a,
 * T038) — contracts/api.md §1 steps 1-10, in one place so `addLine`,
 * `updateLine` and `insertAssembly` cannot come to disagree about what a
 * line costs.
 *
 * That is not a hypothetical: `lineAmountsFromRow` exists in totals.ts for
 * exactly this reason, after three call sites each grew their own idea of
 * what a stored line meant and one of them reported 132,000 where another
 * reported 0. Two individually-correct halves with no test across the seam is
 * the shape every Critical on this project has taken.
 *
 * WHY THE ARITHMETIC IS NOT HERE. The rounding lives in
 * ./modifiers.ts (pure, property-tested over thousands of cases) and
 * ../pricebook/labor.ts (pure). This module reads the database, decides WHICH
 * conditions apply, and hands the numbers to them. It writes the snapshot
 * rows too, because those must be atomic with the line write that produced
 * them.
 */

// --- Waste (T038, research.md D7) --------------------------------------------------

/**
 * THE DOUBLE-APPLICATION GUARD, and it is load-bearing rather than
 * defensive. Before feature 002 the only way to express waste was inside the
 * formula — the seeded shingle row said
 * `ceil(squares * (1 + waste_bps/10000) * 3)` — and migration 0037 set
 * `waste_applies = true` on precisely those items BECAUSE their formulas did
 * that. So the moment the line applies waste to `base_quantity` per
 * contracts/api.md §1 step 3, every one of those rows takes it twice: at 20
 * squares and 1000 bps, 66 bundles becomes 73. Roughly 10% over on the
 * largest material line on the estimate, on a number nobody would query.
 *
 * Migration 0046 strips the term out of the seeded formulas, and
 * `applyBaselineCatalog` now refuses to seed one that carries it. Neither
 * reaches a contractor who wrote their own waste-bearing formula, or a
 * company whose seeded rows were edited enough that the migration
 * deliberately declined to rewrite them. THIS does: it is computed from the
 * formula in hand, at pricing time, for every line, and it needs no list of
 * the writers or the rows it protects.
 *
 * And it makes the un-migrated case exactly inert: with the line's waste
 * forced to zero, `quantity = base_quantity` = whatever the waste-bearing
 * formula produced, which is the number that company was already being
 * charged. Nothing moves until the formula is fixed.
 *
 * The rule itself lives in ../pricebook/baseline.ts, which owns the seed the
 * hazard came from and is importable from the standalone provisioning
 * scripts. Wrapped here only to make an UNPARSEABLE formula answer `false`:
 * it cannot have applied waste, because it cannot have produced a quantity
 * at all, and the caller has already failed on it by the time this matters.
 */
export function formulaAppliesWaste(quantityFormula: string): boolean {
  try {
    return formulaAppliesWasteItself(quantityFormula);
  } catch {
    return false;
  }
}

export interface WasteResolutionInput {
  /** `price_book_item.waste_applies`. FALSE IS THE IMPORTANT DEFAULT — starter, ridge cap, drip edge and flashing are separate quantities. */
  wasteApplies: boolean;
  /** `assembly_item.waste_bps` — the first step in the resolution order. */
  assemblyWasteBps?: number | null;
  /** `price_book_item.default_waste_bps`. */
  itemDefaultWasteBps?: number | null;
  /** `measurement_report.waste_suggested_bps`. */
  measurementSuggestedBps?: number | null;
  /** True when the quantity formula already multiplied waste in — see `formulaAppliesWasteItself`. */
  formulaAlreadyAppliedWaste?: boolean;
}

export interface WasteResolution {
  wasteBps: number;
  /** Why it landed where it did — carried into the audit row so a zero is explainable rather than merely absent. */
  reason: "item_does_not_take_waste" | "already_in_formula" | "assembly" | "item_default" | "measurement" | "none";
}

/**
 * contracts/api.md §1 step 2, exactly:
 * `assembly_item ?? item.default_waste_bps ?? measurement.waste_suggested_bps ?? 0`,
 * forced to 0 unless `item.waste_applies` — plus the double-application
 * guard above, which outranks all of it.
 *
 * `??`, NOT `||`: a deliberate 0 on the assembly item means "no waste on this
 * one", and must not fall through to the catalog default.
 */
export function resolveWasteBps(input: WasteResolutionInput): WasteResolution {
  if (!input.wasteApplies) {
    return { wasteBps: 0, reason: "item_does_not_take_waste" };
  }
  if (input.formulaAlreadyAppliedWaste) {
    return { wasteBps: 0, reason: "already_in_formula" };
  }
  if (input.assemblyWasteBps !== null && input.assemblyWasteBps !== undefined) {
    return { wasteBps: input.assemblyWasteBps, reason: "assembly" };
  }
  if (input.itemDefaultWasteBps !== null && input.itemDefaultWasteBps !== undefined) {
    return { wasteBps: input.itemDefaultWasteBps, reason: "item_default" };
  }
  if (input.measurementSuggestedBps !== null && input.measurementSuggestedBps !== undefined && input.measurementSuggestedBps !== 0) {
    return { wasteBps: input.measurementSuggestedBps, reason: "measurement" };
  }
  return { wasteBps: 0, reason: "none" };
}

/**
 * Units a roof is bought in WHOLE, and cannot be billed in fractions of.
 *
 * Nobody buys half a roll of underlayment, two-thirds of a pipe boot or 5.5
 * bundles of shingles — they are ordered, delivered and invoiced as counts.
 * Everything else here is a MEASURE (`sq`, `sqft`, `lf`, `hr`), where 69.3
 * squares is a perfectly ordinary number.
 *
 * `other` is deliberately treated as a measure: it is the unit for something
 * nobody classified, and rounding an unknown UP invents money. Erring toward
 * the measure is the safe direction — the worst case is a fractional line an
 * estimator can see and fix, rather than a silent over-order.
 *
 * Matched case-insensitively because `estimate_line.unit` is free text, while
 * `price_book_item.unit` is a closed enum.
 */
const WHOLE_UNITS: ReadonlySet<string> = new Set(["ea", "bundle", "roll"]);

export function isWholeUnit(unit: string | null | undefined): boolean {
  return typeof unit === "string" && WHOLE_UNITS.has(unit.trim().toLowerCase());
}

/**
 * contracts/api.md §1 step 3: `round(base_quantity x (1 + waste_bps/10000), 3)`
 * — three decimal places, matching `estimate_line.quantity`'s
 * `numeric(12,3)`, computed in exact BigInt thousandths so the third decimal
 * is the column's and not a float's.
 *
 * WITH ONE DOCUMENTED DEVIATION, ON COUNTED UNITS ONLY (review I-5). The old
 * seeded formula wrapped the whole thing in `ceil(...)`, so waste and the
 * whole-unit rounding happened together and every material line came out
 * orderable. Splitting waste onto the line separated the two, and the step-3
 * rule alone produced quantities nobody can buy: a freshly provisioned
 * company's first estimate billed **5.5 rolls** of underlayment, where the
 * pre-002 formula billed 6. Half a roll is not a smaller quote, it is a
 * quote that cannot be fulfilled.
 *
 * So a counted unit rounds UP after waste, and a measured unit follows step 3
 * exactly. On the seeded catalog this reproduces the pre-002 quantities to
 * the unit — 20 squares at 1000 bps gives `ceil(20x3)=60` then 66 bundles,
 * and `ceil(20/4)=5` then 6 rolls, which is what
 * `ceil(squares x 1.1 x 3)` and `ceil(squares x 1.1 / 4)` gave — while
 * keeping `base_quantity` and `waste_bps` visible beside the billed figure,
 * which is the whole point of splitting them (research.md D7).
 *
 * It rounds up ONLY because of waste. A base quantity that is already
 * fractional stays fractional: the formula owns that decision (every seeded
 * counted-unit formula already wraps itself in `ceil`), and silently
 * inflating a number the estimator typed or a formula produced would be this
 * function exceeding its remit.
 */
export function applyWasteToQuantity(baseQuantity: number, wasteBps: number, unit?: string | null): number {
  if (wasteBps === 0) return baseQuantity;
  const milli = roundHalfUpDiv(quantityToMilliBigInt(baseQuantity) * BigInt(10_000 + wasteBps), 10_000n);
  const quantity = Number(milli) / 1000;
  return isWholeUnit(unit) ? Math.ceil(quantity) : quantity;
}

// --- Labour hours (T036a) ----------------------------------------------------------

/**
 * contracts/api.md §1 step 10: `round(quantity x crew_hours_per_unit, 2)`.
 *
 * A LINE TOTAL, NOT A PER-UNIT RATE. The column is `numeric(10,2)` on the
 * line and the estimate sums it (`total_labor_hours`) to recover
 * per-labour-hour overhead — so a per-unit figure stored here would recover
 * overhead on one square of a twenty-square roof. A fixture on this project
 * already got that wrong once.
 */
export function lineLaborHours(quantity: number, crewHoursPerUnit: number): number {
  if (crewHoursPerUnit === 0 || quantity === 0) return 0;
  return Math.round(quantity * crewHoursPerUnit * 100) / 100;
}

// --- Which conditions apply --------------------------------------------------------

export type LoadedConditionModifier = typeof conditionModifier.$inferSelect;

/** A condition that did NOT apply, and why — the second half of the "why is this number what it is" panel (SC-003). */
export interface UnappliedCondition {
  code: string;
  name: string;
  reason: string;
  /**
   * WHAT THE REFUSAL IS A FACT ABOUT — the same thing `reason` says, as
   * something a caller can branch on instead of matching a sentence (review J
   * MEDIUM 4).
   *
   *   - `line`      — never evaluated: the condition is scoped to other kinds
   *                   of item, or this line's cost was never split into
   *                   components. Change the line and the answer changes.
   *   - `condition` — the condition itself is manual-only or unreadable.
   *                   Nothing about this roof or this line is involved.
   *   - `roof`      — it WAS evaluated against this estimate's measurement and
   *                   the verdict was no, or unknown (`missingVars` says what
   *                   for). The only one of the three that is a statement
   *                   about the job.
   *
   * `src/jobs/estimate-draft.ts` records the server's reason for refusing a
   * code the model suggested, and that reason has to be the one about the ROOF
   * — "this report records no existing layer count" — rather than whichever
   * line the model happened to list first, which could just as easily produce
   * "it applies only to labor items". The second is true of a line and false
   * of the estimate, and FR-042 records it as the server's own reason.
   */
  about: "line" | "condition" | "roof";
  /**
   * Non-empty means the predicate COULD NOT BE EVALUATED rather than did not
   * hold — data-model.md §7: "a NULL field means the condition does not apply
   * AND records that it could not be evaluated." The two must be shown
   * differently: "does not apply" and "could not be checked" are different
   * things to tell an estimator about a charge that is not on their estimate.
   */
  missingVars: readonly string[];
}

export interface ConditionSelection {
  applicable: ApplicableModifier[];
  unapplied: UnappliedCondition[];
}

/**
 * Decide which of the company's live conditions belong on a line priced from
 * `kind`, against `values`.
 *
 * NEVER CALLABLE WITH A CALLER-SUPPLIED FACTOR (contracts/api.md §2). Every
 * factor here comes off a `condition_modifier` row this company owns; the
 * caller supplies the measurement and the item, and nothing else.
 *
 * A STORED PREDICATE THAT DOES NOT PARSE DOES NOT THROW. Pricing an estimate
 * must not die because one catalog row holds malformed JSON — the condition
 * is reported as unapplied, naming the problem, which is what the editor has
 * to show anyway.
 */
export function selectConditions(
  modifiers: readonly LoadedConditionModifier[],
  values: FormulaValues,
  kind: string | null,
): ConditionSelection {
  const applicable: ApplicableModifier[] = [];
  const unapplied: UnappliedCondition[] = [];

  for (const row of modifiers) {
    if (!appliesToKind(row.appliesToKinds, kind)) {
      unapplied.push({
        code: row.code,
        name: row.name,
        reason:
          kind === null
            ? "it applies only to particular kinds of item, and this line is not priced from the catalog"
            : `it applies only to ${row.appliesToKinds!.join(", ")} items`,
        about: "line",
        missingVars: [],
      });
      continue;
    }

    if (row.condition === null) {
      // NULL means manual only (data-model.md §2), deliberately distinct
      // from `always`: a factor that silently applied to every job because
      // its author left the predicate blank is the failure that
      // nullability exists to avoid.
      unapplied.push({
        code: row.code,
        name: row.name,
        reason: "it is only applied by hand",
        about: "condition",
        missingVars: [],
      });
      continue;
    }

    const parsed = parseConditionPredicate(row.condition);
    if (!parsed.valid) {
      unapplied.push({
        code: row.code,
        name: row.name,
        reason: `its condition could not be read (${parsed.error})`,
        about: "condition",
        missingVars: [],
      });
      continue;
    }

    const evaluation = evaluateCondition(parsed.predicate, values);
    if (!evaluation.matched) {
      unapplied.push({
        code: row.code,
        name: row.name,
        reason: evaluation.reason,
        about: "roof",
        missingVars: evaluation.missingVars,
      });
      continue;
    }

    applicable.push({
      conditionModifierId: row.id,
      code: row.code,
      name: row.name,
      target: row.target,
      factorBps: row.factorBps,
      applyOrder: row.applyOrder,
      reason: evaluation.reason,
      source: "auto",
      baselineLabeled: row.baselineLabeled,
    });
  }

  return { applicable, unapplied };
}

// --- The pricing context -----------------------------------------------------------

export interface LinePricingContext {
  /** This company's live, active conditions, already ordered. */
  modifiers: LoadedConditionModifier[];
  /** The measurement the predicates are evaluated against. Empty when no report is linked. */
  values: FormulaValues;
  /** `measurement_report.waste_suggested_bps`, the last step of the waste resolution order. */
  measurementSuggestedBps: number | null;
  hasMeasurement: boolean;
}

/**
 * Everything the pricing path needs that is the same for every line on one
 * estimate — loaded ONCE per mutation rather than once per line.
 *
 * FR-007: conditions are evaluated against the measurement report's stored
 * values, which are a human's. `measurement_report.entered_by` is NOT NULL
 * and the AI path never writes these columns directly (contracts/api.md §5.3
 * routes a model-supplied value through a human confirmation instead), so
 * "entered or verified" is a property of the table rather than a filter
 * applied here.
 */
export async function loadLinePricingContext(
  tx: DatabaseTransaction,
  measurementReportId: string | null,
): Promise<LinePricingContext> {
  const modifiers = await tx
    .select()
    .from(conditionModifier)
    .where(and(isNull(conditionModifier.deletedAt), eq(conditionModifier.active, true)))
    .orderBy(asc(conditionModifier.applyOrder), asc(conditionModifier.code));

  if (measurementReportId === null) {
    return { modifiers, values: {}, measurementSuggestedBps: null, hasMeasurement: false };
  }

  const [row] = await tx.select().from(measurementReport).where(eq(measurementReport.id, measurementReportId)).limit(1);
  if (!row) {
    return { modifiers, values: {}, measurementSuggestedBps: null, hasMeasurement: false };
  }

  return {
    modifiers,
    values: measurementFormulaValues(row),
    measurementSuggestedBps: row.wasteSuggestedBps,
    hasMeasurement: true,
  };
}

/**
 * A measurement report in the shape the formula evaluator and the condition
 * evaluator both read. ONE projection, so `insertAssembly`'s formula scope
 * and this module's predicate scope cannot come to disagree about what
 * `pitch_rise` means on the same roof.
 */
export function measurementFormulaValues(row: typeof measurementReport.$inferSelect): FormulaValues {
  return buildFormulaValues({
    total_area_sqft: row.totalAreaSqft,
    squares: row.squares,
    ridge_ft: row.ridgeFt,
    hip_ft: row.hipFt,
    valley_ft: row.valleyFt,
    eave_ft: row.eaveFt,
    rake_ft: row.rakeFt,
    penetrations_count: row.penetrationsCount,
    waste_suggested_bps: row.wasteSuggestedBps,
    // `predominant_pitch` travels alongside `pitch_rise` deliberately: it is
    // the fallback a rise is parsed out of, so a report entered before
    // migration 0040 still evaluates a pitch condition instead of reporting
    // it unevaluable.
    predominant_pitch: row.predominantPitch,
    pitch_rise: row.pitchRise,
    stories: row.stories,
    layer_count: row.layerCount,
    steep_sqft: row.steepSqft,
    low_slope_sqft: row.lowSlopeSqft,
    decking_sqft: row.deckingSqft,
    flashing_ft: row.flashingFt,
    step_flashing_ft: row.stepFlashingFt,
    gutter_ft: row.gutterFt,
    downspout_ft: row.downspoutFt,
    skylight_count: row.skylightCount,
    chimney_count: row.chimneyCount,
    access_rating: row.accessRating,
  });
}

// --- Pricing one line --------------------------------------------------------------

export interface PriceLineInput {
  /** The catalog row this line is priced from, or null for a manually typed total. */
  item: (typeof priceBookItem.$inferSelect) | null;
  /** The crew behind a derived labour cost, when there is one — needed for `labor_hours` on the production basis. */
  crewRow: (typeof crew.$inferSelect) | null;
  /** Pre-waste quantity: the formula's result, or what a human typed. */
  baseQuantity: number;
  /** The five per-unit component costs before any condition. */
  base: CostComponentCents;
  /** True when nobody attributed the cost (a supplied total) — carried through unchanged. */
  costUnclassified: boolean;
  /** `assembly_item.waste_bps`, the first step of the resolution order. Absent for a manual line. */
  assemblyWasteBps?: number | null;
  /** The formula this quantity came from, so the double-application guard can read it. Absent for a manual quantity. */
  quantityFormula?: string | null;
  /**
   * A manually typed quantity IS the final quantity (FR-014,
   * contracts/api.md §2): `base_quantity = quantity` and `waste_bps = 0`. An
   * estimator who types 71 means 71 billed, not 71 before waste.
   */
  manualQuantity?: boolean;
  /**
   * The line's unit, for a line with no catalog row behind it — the counted
   * -versus-measured distinction `applyWasteToQuantity` needs. Ignored when
   * `item` is present, because the catalog's own closed enum is better
   * evidence than free text.
   */
  unit?: string | null;
}

export interface PricedLine {
  baseQuantity: number;
  wasteBps: number;
  wasteReason: WasteResolution["reason"];
  quantity: number;
  components: CostComponentCents;
  unitCostCents: number;
  costUnclassified: boolean;
  laborHours: number;
  applied: AppliedModifier[];
  unapplied: UnappliedCondition[];
}

/**
 * contracts/api.md §1 steps 1-10 for one line. Pure with respect to the
 * database: everything it reads was loaded by `loadLinePricingContext`.
 */
export function priceLine(input: PriceLineInput, context: LinePricingContext): PricedLine {
  const waste = input.manualQuantity
    ? ({ wasteBps: 0, reason: "none" } as const)
    : resolveWasteBps({
        wasteApplies: input.item?.wasteApplies ?? false,
        assemblyWasteBps: input.assemblyWasteBps,
        itemDefaultWasteBps: input.item?.defaultWasteBps,
        measurementSuggestedBps: context.measurementSuggestedBps,
        formulaAlreadyAppliedWaste: input.quantityFormula != null && formulaAppliesWaste(input.quantityFormula),
      });

  const quantity = applyWasteToQuantity(input.baseQuantity, waste.wasteBps, input.item?.unit ?? input.unit);

  // A COST NOBODY ATTRIBUTED TAKES NO CONDITION, and that is a rule rather
  // than an omission. `cost_unclassified` means the whole cost sits in
  // `other` because it could not be taken apart, not because it was judged
  // to be other (src/db/schema/estimate.ts). A condition multiplies a
  // COMPONENT — "steep roofs cost 25% more LABOUR" — so applying one to an
  // unattributed total asserts a split nobody made, and would quietly
  // inflate a number a human typed by hand for this specific line. The
  // conditions are still reported, each saying why it did not apply, so the
  // panel shows the gap instead of hiding it.
  const { applicable, unapplied } = input.costUnclassified
    ? {
        applicable: [] as ApplicableModifier[],
        unapplied: context.modifiers.map((row) => ({
          code: row.code,
          name: row.name,
          reason: "this line's cost has not been split into components, so there is nothing for a condition to adjust",
          about: "line" as const,
          missingVars: [] as readonly string[],
        })),
      }
    : selectConditions(context.modifiers, context.values, input.item?.kind ?? null);
  const result = applyConditionModifiers({ base: input.base, quantity, modifiers: applicable });

  const crewHours = input.item ? itemCrewHoursPerUnit(input.item, input.crewRow) : 0;

  return {
    baseQuantity: input.baseQuantity,
    wasteBps: waste.wasteBps,
    wasteReason: waste.reason,
    quantity,
    components: result.final,
    unitCostCents: result.unitCostCents,
    costUnclassified: input.costUnclassified,
    laborHours: lineLaborHours(quantity, crewHours),
    applied: result.applied,
    unapplied,
  };
}

// --- Persisting the snapshot -------------------------------------------------------

/**
 * Replace a line's `estimate_line_modifier` children with the ones just
 * computed, inside the SAME transaction as the line write.
 *
 * DELETE THEN INSERT, not upsert. A re-price is a fresh answer to "what
 * applies to this roof", and a condition that no longer matches has to
 * disappear rather than linger with a stale basis. The unique index on
 * `(estimate_line_id, code)` is what catches a caller that inserts without
 * clearing first — a duplicate code would double-count its own delta and
 * break the closure invariant the panel rests on.
 */
export async function writeLineModifiersInTx(
  tx: DatabaseTransaction,
  companyId: string,
  estimateLineId: string,
  applied: readonly AppliedModifier[],
): Promise<void> {
  await tx.delete(estimateLineModifier).where(eq(estimateLineModifier.estimateLineId, estimateLineId));
  if (applied.length === 0) return;

  await tx.insert(estimateLineModifier).values(
    applied.map((modifier) => ({
      companyId,
      estimateLineId,
      conditionModifierId: modifier.conditionModifierId,
      code: modifier.code,
      name: modifier.name,
      target: modifier.target,
      factorBps: modifier.factorBps,
      applyOrder: modifier.applyOrder,
      basisCents: modifier.basisCents,
      deltaCents: modifier.deltaCents,
      lineDeltaCents: modifier.lineDeltaCents,
      reason: modifier.reason,
      source: modifier.source,
      baselineLabeled: modifier.baselineLabeled,
    })),
  );
}
