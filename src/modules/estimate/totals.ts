/**
 * Estimate totals money math + recompute engine (T035 — makes T025's
 * src/modules/estimate/totals.test.ts pass). Binding decision 2,
 * group-F-brief.md: ALL money is integer cents, ALL rounding is half-up at
 * the LINE level, and totals are ALWAYS derived from `estimate_line` rows —
 * `estimate` carries no stored totals column (src/db/schema/estimate.ts).
 *
 * `computeLineAmounts`/`computeEstimateTotals` are pure functions — no DB
 * dependency — so the money math itself is trivially unit-testable and
 * float-drift-free: every multiply/divide by a basis-points rate runs on
 * BigInt, never `Number` arithmetic, and rounds via a single half-up
 * integer-division primitive (`roundHalfUpDiv`) rather than
 * `Math.round(aFloat)`.
 */
import "server-only";

import { and, eq, ne } from "drizzle-orm";
import { z } from "zod";
import type { Database, DatabaseTransaction } from "@/db";
import { withCompany } from "@/db";
import { estimate, estimateLine } from "@/db/schema/estimate";
import type { Session } from "@/lib/auth";

// --- Half-up BigInt rounding --------------------------------------------------

/**
 * Round `numerator / denominator` half-up (ties go toward +Infinity — the
 * same direction `Math.round` uses for both signs), entirely in BigInt so
 * arbitrarily large money values never pass through a lossy float multiply.
 * `denominator` must be positive; `numerator` may be negative (needed for
 * `grossProfitCents`, which can be negative on a loss-making estimate).
 */
function roundHalfUpDiv(numerator: bigint, denominator: bigint): bigint {
  if (denominator <= 0n) {
    throw new Error("roundHalfUpDiv: denominator must be positive");
  }
  const doubledNumerator = numerator * 2n + denominator;
  const doubledDenominator = denominator * 2n;
  return floorDivBigInt(doubledNumerator, doubledDenominator);
}

/** Floor division for BigInt (native `/` truncates toward zero, not floor). `b` must be positive. */
function floorDivBigInt(a: bigint, b: bigint): bigint {
  const q = a / b;
  const r = a % b;
  return r !== 0n && r < 0n ? q - 1n : q;
}

/**
 * Convert a quantity (up to 3 decimal places — matches `estimate_line`'s
 * `numeric(12,3)` column) to an exact integer count of thousandths. This is
 * the ONLY floating-point operation in the whole computation: safe because
 * `quantity * 1000` stays far below `Number.MAX_SAFE_INTEGER` at any
 * quantity this product actually deals in, so the float error introduced is
 * always far smaller than the 0.5 needed to flip `Math.round`'s outcome.
 */
function quantityToMilliBigInt(quantity: number): bigint {
  return BigInt(Math.round(quantity * 1000));
}

// --- Line-level math -----------------------------------------------------------

export const lineMoneyInputSchema = z.object({
  /** Up to 3 decimal places (numeric(12,3)); must be finite and non-negative. */
  quantity: z.number().finite().min(0),
  /** Integer cents; non-negative. */
  unitCostCents: z.number().int().min(0),
  /** Integer basis points; non-negative. */
  markupBps: z.number().int().min(0),
});
export type LineMoneyInput = z.infer<typeof lineMoneyInputSchema>;

export interface LineAmounts {
  /** round_half_up(quantity * unitCostCents) */
  costCents: number;
  /** round_half_up(quantity * unitCostCents * (1 + markupBps/10000)) */
  customerPriceCents: number;
}

/**
 * Line-level money math (binding decision 2, group-F-brief.md):
 *   customer_price_cents = round(quantity * unit_cost_cents * (1 + markup_bps/10000))
 *   cost_cents            = round(quantity * unit_cost_cents)
 *
 * Computed via exact BigInt fraction arithmetic (quantity scaled to
 * thousandths, then a single half-up integer division) — never a
 * float multiply/round chain — so large-magnitude lines cannot drift from
 * the mathematically exact answer. Throws `z.ZodError` for negative,
 * non-finite, or non-integer-cents/bps inputs.
 */
export function computeLineAmounts(input: LineMoneyInput): LineAmounts {
  const parsed = lineMoneyInputSchema.parse(input);

  const quantityMilli = quantityToMilliBigInt(parsed.quantity);
  const unitCostCentsBig = BigInt(parsed.unitCostCents);
  const markupBpsBig = BigInt(parsed.markupBps);

  // cost = quantity * unitCostCents = (quantityMilli / 1000) * unitCostCents
  const costCents = roundHalfUpDiv(quantityMilli * unitCostCentsBig, 1000n);

  // price = cost * (1 + markupBps/10000)
  //       = (quantityMilli * unitCostCents * (10000 + markupBps)) / (1000 * 10000)
  const customerPriceCents = roundHalfUpDiv(
    quantityMilli * unitCostCentsBig * (10000n + markupBpsBig),
    10_000_000n,
  );

  return { costCents: Number(costCents), customerPriceCents: Number(customerPriceCents) };
}

// --- Estimate-level totals -------------------------------------------------------

export const estimateTaxRateBpsSchema = z.number().int().min(0);

export interface EstimateTotals {
  /** Sum of every line's customerPriceCents. */
  subtotalCents: number;
  /** round_half_up(subtotalCents * taxRateBps / 10000) */
  taxCents: number;
  /** subtotalCents + taxCents */
  totalCents: number;
  /** Sum of every line's costCents. */
  totalCostCents: number;
  /** subtotalCents - totalCostCents (can be negative on a loss-making estimate). */
  grossProfitCents: number;
  /** round_half_up(grossProfitCents * 10000 / subtotalCents); 0 when subtotalCents is 0. */
  marginBps: number;
}

/**
 * Estimate-level totals, derived entirely from already-rounded line
 * amounts (binding decision 2: rounding happens ONCE, at the line level;
 * aggregation is exact integer addition — only the tax computation
 * introduces a further half-up rounding step, since it is not itself a
 * per-line quantity). Throws `z.ZodError` for an invalid `taxRateBps`.
 */
export function computeEstimateTotals(lines: LineAmounts[], taxRateBps: number): EstimateTotals {
  const parsedTaxRateBps = estimateTaxRateBpsSchema.parse(taxRateBps);

  const subtotalCents = lines.reduce((sum, line) => sum + line.customerPriceCents, 0);
  const totalCostCents = lines.reduce((sum, line) => sum + line.costCents, 0);

  const taxCents = Number(roundHalfUpDiv(BigInt(subtotalCents) * BigInt(parsedTaxRateBps), 10_000n));
  const totalCents = subtotalCents + taxCents;
  const grossProfitCents = subtotalCents - totalCostCents;
  const marginBps =
    subtotalCents === 0 ? 0 : Number(roundHalfUpDiv(BigInt(grossProfitCents) * 10_000n, BigInt(subtotalCents)));

  return { subtotalCents, taxCents, totalCents, totalCostCents, grossProfitCents, marginBps };
}

// --- Persistence: transactional recompute ---------------------------------------

export interface RecomputeEstimateTotalsResult extends EstimateTotals {
  lineCount: number;
}

/**
 * Recompute an estimate's totals from its current `estimate_line` rows,
 * inside ONE `withCompany` transaction (RLS-enforced): reads the estimate's
 * `tax_rate_bps` and every one of its lines, then runs the same pure math
 * above. Returns the totals — there is nowhere on `estimate` to write them
 * back to (binding decision 1: no stored totals column), so "recompute" here
 * means "derive fresh from the current lines," not "persist a cache."
 *
 * Because the read and the math both happen inside the same transaction,
 * concurrent per-line writes can never be observed mid-flight: whichever
 * line writes have already committed by the time this transaction's
 * snapshot is taken are exactly the writes reflected in the result (see
 * totals.test.ts's "recompute under interleaved per-line writes" case).
 */
export async function recomputeEstimateTotals(
  session: Session,
  estimateId: string,
  db?: Database,
): Promise<RecomputeEstimateTotalsResult> {
  return withCompany(session.companyId, (tx) => recomputeEstimateTotalsInTx(tx, estimateId), db);
}

/**
 * Same math as `recomputeEstimateTotals`, but runs directly on an
 * already-open transaction handle instead of opening (and RLS-scoping) its
 * own — the shape src/modules/estimate/index.ts's line-mutation functions
 * need so every add/update/delete/insert-assembly recomputes totals in the
 * SAME transaction as the write it just made (group-G-brief.md binding
 * decision 6), rather than in a separate nested transaction. Callers are
 * responsible for already being inside a `withCompany`-scoped transaction
 * (this function does no RLS setup of its own).
 */
export async function recomputeEstimateTotalsInTx(
  tx: DatabaseTransaction,
  estimateId: string,
): Promise<RecomputeEstimateTotalsResult> {
  const [estimateRow] = await tx
    .select({ taxRateBps: estimate.taxRateBps })
    .from(estimate)
    .where(eq(estimate.id, estimateId))
    .limit(1);
  if (!estimateRow) {
    throw new Error(`recomputeEstimateTotalsInTx: estimate ${estimateId} not found`);
  }

  // Rejected lines are EXCLUDED from totals (group-H-brief.md binding
  // decision 5 — a deliberate, documented semantic): a rejected line stays
  // in the table (soft — `review_state = 'rejected'`, never deleted, so the
  // builder UI can still render it struck-through and the audit trail is
  // preserved), but contributes zero to every total below, same as if it
  // did not exist. `lineCount` therefore also reflects only the
  // NON-rejected lines actually priced into this estimate.
  const lineRows = await tx
    .select({
      quantity: estimateLine.quantity,
      unitCostCents: estimateLine.unitCostCents,
      markupBps: estimateLine.markupBps,
    })
    .from(estimateLine)
    .where(and(eq(estimateLine.estimateId, estimateId), ne(estimateLine.reviewState, "rejected")));

  const lineAmounts = lineRows.map((row) =>
    computeLineAmounts({
      quantity: row.quantity,
      unitCostCents: row.unitCostCents,
      markupBps: row.markupBps,
    }),
  );
  const totals = computeEstimateTotals(lineAmounts, estimateRow.taxRateBps);

  return { ...totals, lineCount: lineRows.length };
}
