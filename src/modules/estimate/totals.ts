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
 * integer-division primitive (`roundHalfUpDiv`, which now lives in
 * src/lib/money.ts) rather than `Math.round(aFloat)`.
 */
import "server-only";

import { and, eq, ne } from "drizzle-orm";
import { z } from "zod";
import type { Database, DatabaseTransaction } from "@/db";
import { withCompany } from "@/db";
import { estimate, estimateLine } from "@/db/schema/estimate";
import type { Session } from "@/lib/auth";
import { roundHalfUpDiv } from "@/lib/money";

// --- Half-up BigInt rounding --------------------------------------------------

/**
 * The half-up rounding rule now lives in src/lib/money.ts (T001) — this
 * module is no longer its only caller, and one rule stated twice is how two
 * representations of the same money diverge. Re-exported here so nothing that
 * knew it by this location has to move.
 *
 * New callers should import from `@/lib/money` directly: this file carries
 * `import "server-only"`, so reaching the primitive through it is unusable
 * from the eval harness and from any other pure module.
 */
export { roundHalfUpDiv };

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

/**
 * The five per-unit cost components (feature 002, research.md D1), in the
 * same order and meaning as the `estimate_line` columns. OPTIONAL on the
 * input below: a line written before the components existed carries none,
 * and must keep pricing exactly as it did.
 */
export interface LineCostComponents {
  materialCents: number;
  laborCents: number;
  equipmentCents: number;
  subCents: number;
  otherCents: number;
}

export const lineCostComponentsSchema = z.object({
  materialCents: z.number().int().min(0),
  laborCents: z.number().int().min(0),
  equipmentCents: z.number().int().min(0),
  subCents: z.number().int().min(0),
  otherCents: z.number().int().min(0),
});

export const lineMoneyInputSchema = z
  .object({
    /** Up to 3 decimal places (numeric(12,3)); must be finite and non-negative. */
    quantity: z.number().finite().min(0),
    /** Integer cents; non-negative. */
    unitCostCents: z.number().int().min(0),
    /** Integer basis points; non-negative. */
    markupBps: z.number().int().min(0),
    /**
     * OPTIONAL (T013). When supplied they MUST sum to `unitCostCents` —
     * the same invariant `price_book_item_components_sum_check` enforces in
     * the database, restated here because `estimate_line`'s CHECK does not
     * arrive until the line writers set components (see
     * src/db/schema/estimate.ts). Handing this function a split that does
     * not add up is a programming error, not a pricing scenario, so it
     * throws rather than silently preferring one number over the other.
     */
    components: lineCostComponentsSchema.optional(),
    /** OPTIONAL: crew-hours this line consumes — the basis per-labor-hour overhead needs (FR-005). */
    laborHours: z.number().finite().min(0).optional(),
    /**
     * OPTIONAL, defaulting to TAXABLE — which is what every line written
     * before FR-022 effectively was, so omitting it reproduces today's
     * behaviour exactly.
     */
    taxable: z.boolean().optional(),
  })
  .refine(
    (input) =>
      input.components === undefined ||
      input.components.materialCents +
        input.components.laborCents +
        input.components.equipmentCents +
        input.components.subCents +
        input.components.otherCents ===
        input.unitCostCents,
    { message: "cost components must sum to unitCostCents", path: ["components"] },
  );
export type LineMoneyInput = z.infer<typeof lineMoneyInputSchema>;

export interface LineAmounts {
  /** round_half_up(quantity * unitCostCents) */
  costCents: number;
  /** round_half_up(quantity * unitCostCents * (1 + markupBps/10000)) */
  customerPriceCents: number;
  /**
   * EVERY FIELD BELOW IS ABSENT unless the corresponding input was supplied.
   * That is deliberate and load-bearing: `computeLineAmounts({quantity,
   * unitCostCents, markupBps})` returns an object with exactly two keys
   * today and must keep returning an object with exactly two keys, or
   * "identical output" is only true of the numbers and not of the value.
   */
  /**
   * contracts/api.md §1 step 9's `line_labor_cents`:
   * round_half_up(quantity * labor component) — the LINE's labour cost, not
   * the per-unit component.
   *
   * Named in full for the same reason `crew_hours_per_unit` is: callers
   * merge these amounts onto the `estimate_line` row they came from
   * (`getWithLines` does exactly that), and the row already has a
   * `laborCostCents` column meaning the PER-UNIT component. Two fields, one
   * name, different magnitudes — the shorter name silently overwrote the
   * column for a split line and was silently overwritten BY it for an
   * unsplit one, so `lineAmountsFromRow` fed back a corrupted component.
   * Caught by call-site-agreement.test.ts before it could reach money.
   */
  lineLaborCostCents?: number;
  /** The taxable share under a `material_only` tax basis: round_half_up(price * material/unitCost). */
  materialPriceCents?: number;
  /** contracts/api.md §1 step 10's result, carried through to the estimate's Σ. */
  laborHours?: number;
  /** Absent means taxable — see `lineMoneyInputSchema`. */
  taxable?: boolean;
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

  const amounts: LineAmounts = { costCents: Number(costCents), customerPriceCents: Number(customerPriceCents) };

  if (parsed.components) {
    // Step 9. Rounded against the quantity in its own right, exactly as the
    // computation order specifies — NOT apportioned out of `costCents`, so
    // the five per-component line amounts need not sum to `costCents` to the
    // cent. That is the contract's choice and it is the right one: a labor
    // figure that is a residual of four other roundings is not a labor
    // figure anyone can defend.
    amounts.lineLaborCostCents = Number(roundHalfUpDiv(quantityMilli * BigInt(parsed.components.laborCents), 1000n));
    // The `material_only` tax base, per contracts/api.md §1 step 19:
    // `round(price x m'/unit_cost)`. A zero unit cost has no material share
    // to take (and the division would be undefined), so it contributes zero.
    amounts.materialPriceCents =
      parsed.unitCostCents === 0
        ? 0
        : Number(
            roundHalfUpDiv(
              BigInt(amounts.customerPriceCents) * BigInt(parsed.components.materialCents),
              unitCostCentsBig,
            ),
          );
  }
  if (parsed.laborHours !== undefined) {
    amounts.laborHours = parsed.laborHours;
  }
  if (parsed.taxable !== undefined) {
    amounts.taxable = parsed.taxable;
  }

  return amounts;
}

// --- Estimate-level totals -------------------------------------------------------

export const estimateTaxRateBpsSchema = z.number().int().min(0);

/**
 * `estimate.tax_basis` (data-model.md §3, contracts/api.md §1 step 19).
 * `full_subtotal` is what the shipped product does and is the default here,
 * so an estimate that opts into nothing is taxed exactly as before.
 *
 * `material_only` exists because several US states tax materials but not
 * installation labor on a real-property improvement — a contractor there is
 * currently over-charging every customer or absorbing the difference.
 */
export const ESTIMATE_TAX_BASES = ["full_subtotal", "material_only", "none"] as const;
export type EstimateTaxBasis = (typeof ESTIMATE_TAX_BASES)[number];

/**
 * Estimate-level pricing inputs (T013). Every field is optional and every
 * default reproduces the shipped behaviour, so
 * `computeEstimateTotals(lines, taxRateBps)` — no context at all — is the
 * neutral case and stays byte-identical (SC-010).
 *
 * Overhead, contingency, profit method and the cost-plus allocation are
 * NOT here yet: they need `estimate` columns that migration 0043 (T058)
 * adds, and they are implemented in T059/T060 against the same seam.
 */
export interface EstimatePricingContext {
  taxBasis?: EstimateTaxBasis;
}

export const estimatePricingContextSchema = z.object({
  taxBasis: z.enum(ESTIMATE_TAX_BASES).optional(),
});

export interface EstimateTotals {
  /** Sum of every line's customerPriceCents. */
  subtotalCents: number;
  /** The amount tax is charged ON, per the tax basis. Equals the taxable lines' price under `full_subtotal`. */
  taxBaseCents: number;
  /** round_half_up(taxBaseCents * taxRateBps / 10000) */
  taxCents: number;
  /** subtotalCents + taxCents */
  totalCents: number;
  /** Sum of every line's costCents. */
  totalCostCents: number;
  /** Sum of every line's labor component cost. Zero for an estimate whose lines carry no component split. */
  totalLaborCostCents: number;
  /** Sum of every line's labor hours — the basis per-labor-hour overhead will divide by (FR-005). */
  totalLaborHours: number;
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
export function computeEstimateTotals(
  lines: LineAmounts[],
  taxRateBps: number,
  context: EstimatePricingContext = {},
): EstimateTotals {
  const parsedTaxRateBps = estimateTaxRateBpsSchema.parse(taxRateBps);
  const taxBasis = estimatePricingContextSchema.parse(context).taxBasis ?? "full_subtotal";

  const subtotalCents = lines.reduce((sum, line) => sum + line.customerPriceCents, 0);
  const totalCostCents = lines.reduce((sum, line) => sum + line.costCents, 0);
  const totalLaborCostCents = lines.reduce((sum, line) => sum + (line.lineLaborCostCents ?? 0), 0);
  const totalLaborHours = lines.reduce((sum, line) => sum + (line.laborHours ?? 0), 0);

  // `taxable` ABSENT means taxable (see `lineMoneyInputSchema`), so under
  // the default basis this sum is the same subtotal it has always been —
  // the per-item non-taxable flag can only ever REMOVE money from the base,
  // and only once a human sets it.
  const taxableLines = lines.filter((line) => line.taxable !== false);
  let taxBaseCents: number;
  switch (taxBasis) {
    case "none":
      taxBaseCents = 0;
      break;
    case "material_only":
      // A line with no component split has no material share to tax. That is
      // the honest reading of an unclassified cost, not a rounding-down
      // convenience: nobody has said what part of it was material.
      taxBaseCents = taxableLines.reduce((sum, line) => sum + (line.materialPriceCents ?? 0), 0);
      break;
    case "full_subtotal":
      taxBaseCents = taxableLines.reduce((sum, line) => sum + line.customerPriceCents, 0);
      break;
  }

  const taxCents = Number(roundHalfUpDiv(BigInt(taxBaseCents) * BigInt(parsedTaxRateBps), 10_000n));
  const totalCents = subtotalCents + taxCents;
  const grossProfitCents = subtotalCents - totalCostCents;
  const marginBps =
    subtotalCents === 0 ? 0 : Number(roundHalfUpDiv(BigInt(grossProfitCents) * 10_000n, BigInt(subtotalCents)));

  return {
    subtotalCents,
    taxBaseCents,
    taxCents,
    totalCents,
    totalCostCents,
    totalLaborCostCents,
    totalLaborHours,
    grossProfitCents,
    marginBps,
  };
}

// --- The one row -> LineAmounts conversion ---------------------------------------

/** The `estimate_line` columns the money math reads. A full row satisfies it. */
export interface EstimateLineMoneyRow {
  quantity: number;
  unitCostCents: number;
  markupBps: number;
  materialCostCents: number;
  laborCostCents: number;
  equipmentCostCents: number;
  subCostCents: number;
  otherCostCents: number;
  laborHours: number;
  taxable: boolean;
}

/**
 * THE SINGLE CONVERSION FROM A STORED LINE TO PRICED AMOUNTS. Every call
 * site that turns `estimate_line` rows into money goes through this —
 * `recomputeEstimateTotalsInTx` below, `getWithLines` (the builder's read
 * path, src/modules/estimate/index.ts) and `priceOptions` (the proposal
 * pricing authority, src/modules/proposal/index.ts).
 *
 * It is one function because the three used to be three: T013 taught only
 * this one to read components, and the other two went on quietly dropping
 * them, so `totalLaborCostCents` was 132,000 down one path and 0 down
 * another for the same estimate. Nothing read it yet, which is the only
 * reason it was not already a wrong number on a document someone signs. Two
 * individually-correct halves with no test across the seam is the shape
 * every Critical in feature 001 took;
 * `src/modules/estimate/call-site-agreement.test.ts` is the test across
 * this one.
 *
 * A LINE MAY LEGITIMATELY HAVE NO SPLIT YET, and this is the one place that
 * has to know it. `estimate_line`'s sum CHECK does not arrive until the
 * enforce migration (see src/db/schema/estimate.ts), so a row written before
 * the writers were taught to attribute costs carries five zeros against a
 * non-zero unit cost. Passing that to `computeLineAmounts` would (correctly)
 * throw on its sum invariant, and a totals call that throws is an estimate
 * nobody can open. So: pass the split only when it IS a split. The line then
 * prices exactly as it did before feature 002 — the required answer.
 */
export function lineAmountsFromRow(row: EstimateLineMoneyRow): LineAmounts {
  const components: LineCostComponents = {
    materialCents: row.materialCostCents,
    laborCents: row.laborCostCents,
    equipmentCents: row.equipmentCostCents,
    subCents: row.subCostCents,
    otherCents: row.otherCostCents,
  };
  const componentsSum =
    components.materialCents +
    components.laborCents +
    components.equipmentCents +
    components.subCents +
    components.otherCents;

  return computeLineAmounts({
    quantity: row.quantity,
    unitCostCents: row.unitCostCents,
    markupBps: row.markupBps,
    ...(componentsSum === row.unitCostCents ? { components } : {}),
    laborHours: row.laborHours,
    taxable: row.taxable,
  });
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
      materialCostCents: estimateLine.materialCostCents,
      laborCostCents: estimateLine.laborCostCents,
      equipmentCostCents: estimateLine.equipmentCostCents,
      subCostCents: estimateLine.subCostCents,
      otherCostCents: estimateLine.otherCostCents,
      laborHours: estimateLine.laborHours,
      taxable: estimateLine.taxable,
    })
    .from(estimateLine)
    .where(and(eq(estimateLine.estimateId, estimateId), ne(estimateLine.reviewState, "rejected")));

  const lineAmounts = lineRows.map(lineAmountsFromRow);
  const totals = computeEstimateTotals(lineAmounts, estimateRow.taxRateBps);

  return { ...totals, lineCount: lineRows.length };
}
