// SERVER-ONLY MODULE: reads the line's snapshot rows and the company's live
// conditions. Under plain Vitest/Node the `server-only` specifier is aliased
// to an empty stub — see vitest.config.ts.
import "server-only";

import { and, asc, eq, inArray, isNull } from "drizzle-orm";
import type { Database } from "@/db";
import { withCompany } from "@/db";
import { conditionModifier, estimateLineModifier } from "@/db/schema/conditions";
import { estimate, estimateLine } from "@/db/schema/estimate";
import { COST_COMPONENTS, priceBookItem, type CostComponentCents } from "@/db/schema/pricebook";
import { measurementReport } from "@/db/schema/measurement";
import type { Session } from "@/lib/auth";
import { quantityToMilliBigInt, roundHalfUpDiv } from "@/lib/money";
import { isAccessible } from "./index";
import { measurementFormulaValues, selectConditions, type UnappliedCondition } from "./line-pricing";

/**
 * "WHY IS THIS NUMBER WHAT IT IS" (T044, SC-003) — the read behind the panel.
 *
 * THE PANEL IS THE TRUST SURFACE OF THE WHOLE FEATURE, and its only claim to
 * being an explanation rather than a decoration is that the amounts ADD UP.
 * An estimator reads four contributions beside a line total; if they do not
 * sum to it, the panel is an invitation to an argument with a customer that
 * nobody can win.
 *
 * They do add up, by construction rather than by care. `estimate_line_modifier`
 * stores `line_delta_cents` — the change each condition made to the LINE's
 * component cost, rounded against the running basis at pricing time — and
 * src/modules/estimate/modifiers.ts guarantees
 *
 *     Σ line_delta_cents == post_line_component_cost - pre_line_component_cost
 *
 * over a property test of 1000+ generated cases. So the pre-condition cost is
 * RECOVERABLE here by subtraction, exactly, and this module recovers it rather
 * than re-deriving anything: re-reading the catalog would answer a different
 * question (what the line would cost today) and would silently disagree with
 * the snapshot the moment a price moved.
 *
 * WHY THE FIGURE IS THE COMPONENT-WISE LINE COST and not `cost_cents`. The
 * invariant is stated over `Σ_components round(quantity x component)`, which
 * is not always identical to `round(quantity x Σ components)` — the two can
 * differ by a cent or two on a fractional quantity, because five roundings are
 * not one rounding. The panel therefore reconciles against the figure the
 * invariant is about, and says so on screen, rather than against a
 * near-identical number the arithmetic does not actually promise.
 *
 * THE UNAPPLIED HALF IS EVALUATED FRESH, and is a different kind of statement.
 * Nothing stores "conditions that did not fire" — there is no row for a thing
 * that did not happen — so it is computed now, against the company's current
 * live conditions and the estimate's current measurement. It answers "what
 * would apply to this line today", which is what an estimator wants when a
 * charge is missing, and the panel labels it as such so it is not mistaken for
 * the snapshot beside it.
 */

export interface ConditionContribution {
  code: string;
  name: string;
  /** The sentence `evaluateCondition` wrote at pricing time — why it applied to THIS roof. */
  reason: string;
  target: string;
  factorBps: number;
  applyOrder: number;
  /** The running per-unit cost this condition multiplied. */
  basisCents: number;
  /** What it added per unit. */
  deltaCents: number;
  /** What it added to the LINE — the column that makes the panel reconcile exactly. */
  lineDeltaCents: number;
  source: string;
  /** True means the FACTOR is ours, not the contractor's — FR-010 blocks on it. */
  baselineLabeled: boolean;
}

export interface LineConditionExplanation {
  estimateLineId: string;
  /** `Σ_components round(quantity x component)` as the line stands, conditions included. */
  adjustedLineCostCents: number;
  /** The same figure before any condition, recovered by subtracting the stored deltas. Exact. */
  baseLineCostCents: number;
  /** In application order — every condition that moved this line, with what it moved. */
  applied: ConditionContribution[];
  /**
   * What would NOT apply to this line today, and why. Evaluated fresh (see the
   * module docstring), and never overlapping `applied`.
   */
  unapplied: UnappliedCondition[];
  /** True when nobody split this line's cost, so no condition could reach it. */
  costUnclassified: boolean;
}

/**
 * `Σ_components round_half_up(quantity x component)` — the same per-component
 * line cost src/modules/estimate/modifiers.ts computes, in the same BigInt
 * arithmetic, because the closure invariant is stated over exactly this
 * figure. Restating it in floats here would produce a panel that reconciles
 * everywhere except the cases rounding actually bites.
 */
export function lineComponentCostCents(quantity: number, components: CostComponentCents): number {
  const quantityMilli = quantityToMilliBigInt(quantity);
  let total = 0;
  for (const component of COST_COMPONENTS) {
    total += Number(roundHalfUpDiv(quantityMilli * BigInt(components[`${component}CostCents`]), 1000n));
  }
  return total;
}

/** A stored `estimate_line_modifier` row, in the shape the panel reads. */
export type StoredLineModifier = typeof estimateLineModifier.$inferSelect;

export interface ExplainLineInput {
  estimateLineId: string;
  quantity: number;
  components: CostComponentCents;
  costUnclassified: boolean;
}

/**
 * Pure: the applied half of the panel, from the line's own columns and its
 * snapshot rows. No database, no clock — so the reconciliation can be tested
 * against a hand-derived base rather than against a second call to itself.
 */
export function explainLine(
  line: ExplainLineInput,
  modifiers: readonly StoredLineModifier[],
  unapplied: readonly UnappliedCondition[] = [],
): LineConditionExplanation {
  const ordered = [...modifiers].sort((a, b) =>
    a.applyOrder !== b.applyOrder ? a.applyOrder - b.applyOrder : a.code < b.code ? -1 : a.code > b.code ? 1 : 0,
  );
  const adjustedLineCostCents = lineComponentCostCents(line.quantity, line.components);
  const totalLineDelta = ordered.reduce((sum, modifier) => sum + modifier.lineDeltaCents, 0);

  return {
    estimateLineId: line.estimateLineId,
    adjustedLineCostCents,
    // BY SUBTRACTION, not by re-deriving. The closure invariant says the
    // stored deltas sum to exactly this difference, so this recovers the
    // pre-condition figure rather than computing a second opinion about it.
    baseLineCostCents: adjustedLineCostCents - totalLineDelta,
    applied: ordered.map((modifier) => ({
      code: modifier.code,
      name: modifier.name,
      reason: modifier.reason,
      target: modifier.target,
      factorBps: modifier.factorBps,
      applyOrder: modifier.applyOrder,
      basisCents: modifier.basisCents,
      deltaCents: modifier.deltaCents,
      lineDeltaCents: modifier.lineDeltaCents,
      source: modifier.source,
      baselineLabeled: modifier.baselineLabeled,
    })),
    unapplied: [...unapplied],
    costUnclassified: line.costUnclassified,
  };
}

/**
 * Every line's explanation for one estimate, in ONE pass rather than a query
 * per line — the builder renders this for the whole ledger.
 *
 * Returns an empty map (never throws) for an estimate this session cannot
 * see, the same shape `getWithLines` uses, so the page's existing
 * `if (!result) notFound()` remains the only authorization branch it needs.
 */
export async function getConditionExplanations(
  session: Session,
  estimateId: string,
  db?: Database,
): Promise<Map<string, LineConditionExplanation>> {
  return withCompany(
    session.companyId,
    async (tx) => {
      const [estimateRow] = await tx.select().from(estimate).where(eq(estimate.id, estimateId)).limit(1);
      if (!estimateRow || !isAccessible(session, estimateRow)) {
        return new Map<string, LineConditionExplanation>();
      }

      const lines = await tx
        .select()
        .from(estimateLine)
        .where(eq(estimateLine.estimateId, estimateId))
        .orderBy(estimateLine.position);
      if (lines.length === 0) return new Map<string, LineConditionExplanation>();

      const modifierRows = await tx
        .select()
        .from(estimateLineModifier)
        .where(
          inArray(
            estimateLineModifier.estimateLineId,
            lines.map((line) => line.id),
          ),
        );
      const modifiersByLineId = new Map<string, StoredLineModifier[]>();
      for (const row of modifierRows) {
        modifiersByLineId.set(row.estimateLineId, [...(modifiersByLineId.get(row.estimateLineId) ?? []), row]);
      }

      // The live conditions and the measurement, for the unapplied half.
      // Same query shape and same ordering the pricing path uses, so the two
      // halves of the panel cannot come to disagree about what "live" means.
      const liveConditions = await tx
        .select()
        .from(conditionModifier)
        .where(and(isNull(conditionModifier.deletedAt), eq(conditionModifier.active, true)))
        .orderBy(asc(conditionModifier.applyOrder), asc(conditionModifier.code));

      let values = {};
      if (estimateRow.measurementReportId) {
        const [report] = await tx
          .select()
          .from(measurementReport)
          .where(eq(measurementReport.id, estimateRow.measurementReportId))
          .limit(1);
        if (report) values = measurementFormulaValues(report);
      }

      // The `kind` of each line's catalog row, which is what a condition's
      // `applies_to_kinds` is matched against. NOT filtered on `deleted_at`:
      // the kind is a fact a human recorded, and it stays true after the row
      // is retired — the same reasoning migration 0039 records for its own
      // resolve step.
      const itemIds = [...new Set(lines.map((line) => line.priceBookItemId).filter((id): id is string => id !== null))];
      const kindByItemId = new Map<string, string>();
      if (itemIds.length > 0) {
        const items = await tx
          .select({ id: priceBookItem.id, kind: priceBookItem.kind })
          .from(priceBookItem)
          .where(inArray(priceBookItem.id, itemIds));
        for (const item of items) kindByItemId.set(item.id, item.kind);
      }

      const explanations = new Map<string, LineConditionExplanation>();
      for (const line of lines) {
        const applied = modifiersByLineId.get(line.id) ?? [];
        const appliedCodes = new Set(applied.map((row) => row.code));

        // A COST NOBODY ATTRIBUTED TAKES NO CONDITION, and the panel says so
        // in the same words the pricing path uses — a condition multiplies a
        // COMPONENT, so applying one to an unattributed total would assert a
        // split nobody made.
        const unapplied: UnappliedCondition[] = line.costUnclassified
          ? liveConditions.map((row) => ({
              code: row.code,
              name: row.name,
              reason: "this line's cost has not been split into components, so there is nothing for a condition to adjust",
              about: "line" as const,
              missingVars: [] as readonly string[],
            }))
          : selectConditions(liveConditions, values, kindByItemId.get(line.priceBookItemId ?? "") ?? null).unapplied;

        explanations.set(
          line.id,
          explainLine(
            {
              estimateLineId: line.id,
              quantity: line.quantity,
              components: {
                materialCostCents: line.materialCostCents,
                laborCostCents: line.laborCostCents,
                equipmentCostCents: line.equipmentCostCents,
                subCostCents: line.subCostCents,
                otherCostCents: line.otherCostCents,
              },
              costUnclassified: line.costUnclassified,
            },
            applied,
            // A condition that IS on the line must never also be listed as
            // one that did not apply. It can genuinely be both — applied at
            // pricing time, and no longer matching today — and printing it
            // twice would tell an estimator their steep charge is both there
            // and absent.
            unapplied.filter((row) => !appliedCodes.has(row.code)),
          ),
        );
      }

      return explanations;
    },
    db,
  );
}
