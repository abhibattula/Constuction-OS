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
import {
  estimate,
  estimateLine,
  ESTIMATE_LINE_TYPES,
  ESTIMATE_OVERHEAD_METHODS,
  ESTIMATE_PRICING_MODES,
  ESTIMATE_PROFIT_METHODS,
  ESTIMATE_TAX_BASES,
  type EstimateLineType,
  type EstimateOverheadMethod,
  type EstimatePricingMode,
  type EstimateProfitMethod,
  type EstimateTaxBasis,
} from "@/db/schema/estimate";
import type { Session } from "@/lib/auth";
import {
  allocateLargestRemainder,
  laborHoursToCentiBigInt,
  quantityToMilliBigInt,
  roundHalfUpDiv,
} from "@/lib/money";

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
 * The quantity->thousandths conversion now lives in src/lib/money.ts (T112),
 * for the same reason the rounding rule does: `src/modules/estimate/
 * modifiers.ts` needs the identical conversion and cannot reach it through
 * this module's `server-only` import. Re-exported here so nothing that knew
 * it by this location has to move.
 */
export { quantityToMilliBigInt };

// --- What a line type does to the money ------------------------------------------

/**
 * The four groups a priced line can belong to, plus the one that carries no
 * money at all. ONLY `base` FLOWS INTO THE SUBTOTAL, THE TAX AND THE TOTAL.
 */
export const LINE_TYPE_GROUPS = ["base", "alternate", "optional", "unit_price", "unpriced"] as const;
export type LineTypeGroup = (typeof LINE_TYPE_GROUPS)[number];

/**
 * THE ONE TABLE THAT SAYS WHICH LINES COUNT, and the answer to a live defect
 * rather than a new feature.
 *
 * `estimate_line.line_type` has existed since migration 0041 with all six
 * values; Group E's line-detail drawer renders every one of them in a
 * `<select>`; and until this commit `computeEstimateTotals` summed every line
 * regardless of type. So on this branch, today, a line marked `note` charged
 * the customer, a line marked `alternate` sat inside the base bid, a
 * `unit_price` line that bills at actual moved the total, and an `optional`
 * item was priced into the job. None of that was disclosed anywhere.
 *
 * contracts/api.md §1 step 12 is normative on the base group:
 *
 *   > PER ESTIMATE (standard + allowance lines only; rejected, unit_price,
 *   > alternate, optional excluded)
 *
 * `note` is not even in that exclusion list, and that absence is the point: a
 * note is a sentence on a bid form, not a priced thing that has to be
 * excluded from a sum. It is spelled out here as `unpriced` rather than left
 * to fall out of a `switch` by accident.
 *
 * WHY THE OTHER THREE ARE GROUPS AND NOT SIMPLY DROPPED. FR-016 requires
 * unit-price and alternate lines to be "excluded from the base total **while
 * still pricing them for presentation**", and a GC levels a sub's alternates
 * against every other sub's. So each excluded type is priced as its own small
 * bid — the same computation order, over its own lines — rather than being
 * dropped or, worse, presented at bare cost while the base bid carries all
 * the overhead and profit. Their totals are reported separately and are added
 * to nothing.
 *
 * A `Record` over the enum, deliberately: adding a seventh line type to
 * `ESTIMATE_LINE_TYPES` makes this file fail to compile, which is the only
 * kind of reminder that survives a year.
 */
export const LINE_TYPE_GROUP: Record<EstimateLineType, LineTypeGroup> = {
  /** Ordinary work. In the base bid. */
  standard: "base",
  /**
   * A dollar figure the sub carries for scope nobody can quantify yet. It IS
   * in the base bid — that is what distinguishes an allowance from a unit
   * price — and it changes the total by exactly its own amount.
   */
  allowance: "base",
  /**
   * A rate, not an amount: the work bills at actual against the GC's measured
   * quantity after demolition. Out of the base bid entirely, so adding one
   * changes no total (contracts/api.md §3: the schedule states "rate, unit,
   * and that it bills at actual").
   */
  unit_price: "unit_price",
  /** An add or a deduct the GC may or may not take. Priced, outside the base. */
  alternate: "alternate",
  /** Offered, not sold. Priced, outside the base. */
  optional: "optional",
  /** A sentence. No cost, no price, no labour hours, no tax. */
  note: "unpriced",
};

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
    /**
     * OPTIONAL, defaulting to `standard` — the value every line written
     * before feature 002 carries, and the DB default since migration 0041.
     * See `LINE_TYPE_GROUP` for what each type does to the money.
     */
    lineType: z.enum(ESTIMATE_LINE_TYPES).optional(),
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
  /** Absent means `standard` — see `lineMoneyInputSchema` and `LINE_TYPE_GROUP`. */
  lineType?: EstimateLineType;
  /**
   * THE TWO INPUTS THE MATERIAL TAX BASE NEEDS AT THE ESTIMATE LEVEL, carried
   * forward verbatim and present under exactly the same condition
   * `materialPriceCents` is (a supplied component split).
   *
   * `materialPriceCents` is the material share of THIS LINE'S OWN
   * `customerPriceCents`. Under `cost_plus` the line's final price is not its
   * own markup calculation at all — it is a share of the allocated subtotal —
   * so the material tax base has to be taken against that number instead, and
   * re-deriving a ratio out of two already-rounded figures is not the same
   * arithmetic. These two are the ratio's real terms.
   *
   * Both are EXACT passthroughs of the `estimate_line` columns of the same
   * name and the same meaning (a PER-UNIT cost), so `getWithLines`' merge of
   * `{...row, ...amounts}` writes each column back over itself. That is
   * deliberate: the collision that burned this codebase before was
   * `laborCostCents` (per-unit) against a computed LINE total under the same
   * name, and the fix was to name the computed one in full. Here there is no
   * second meaning to collide with.
   */
  unitCostCents?: number;
  materialCostCents?: number;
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

  /**
   * A NOTE CARRIES NO MONEY. ANYWHERE. It is the one line type that is not a
   * priced thing at all — it is a sentence on the bid form, and
   * contracts/api.md §1 step 12 does not so much as list it among the types
   * that are excluded, because a note was never supposed to have been in the
   * arithmetic to be excluded FROM.
   *
   * ZEROED HERE, at the line, rather than only filtered at the estimate. The
   * estimate-level partition below excludes it too — but this is the read
   * path's answer as well, and a note that reports a `customerPriceCents` is
   * a note with a price printed beside it in the builder and a note a
   * proposal option can be built out of. Both were true on this branch until
   * this commit: `estimate_line.line_type` has existed since migration 0041,
   * Group E's line-detail drawer offers all six values in a `<select>`, and
   * the totals engine had never heard of the column.
   *
   * The line's stored `unit_cost_cents` is untouched — a note may well have
   * been typed over a real line — and `laborHours` still passes through, for
   * the reason given where the estimate-level partition drops it.
   */
  const carriesMoney = parsed.lineType === undefined || LINE_TYPE_GROUP[parsed.lineType] !== "unpriced";

  // cost = quantity * unitCostCents = (quantityMilli / 1000) * unitCostCents
  const costCents = carriesMoney ? roundHalfUpDiv(quantityMilli * unitCostCentsBig, 1000n) : 0n;

  // price = cost * (1 + markupBps/10000)
  //       = (quantityMilli * unitCostCents * (10000 + markupBps)) / (1000 * 10000)
  const customerPriceCents = carriesMoney
    ? roundHalfUpDiv(quantityMilli * unitCostCentsBig * (10000n + markupBpsBig), 10_000_000n)
    : 0n;

  const amounts: LineAmounts = { costCents: Number(costCents), customerPriceCents: Number(customerPriceCents) };

  if (parsed.components) {
    // Step 9. Rounded against the quantity in its own right, exactly as the
    // computation order specifies — NOT apportioned out of `costCents`, so
    // the five per-component line amounts need not sum to `costCents` to the
    // cent. That is the contract's choice and it is the right one: a labor
    // figure that is a residual of four other roundings is not a labor
    // figure anyone can defend.
    amounts.lineLaborCostCents = carriesMoney
      ? Number(roundHalfUpDiv(quantityMilli * BigInt(parsed.components.laborCents), 1000n))
      : 0;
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
    // The ratio's real terms, for the estimate level — see `LineAmounts`.
    amounts.unitCostCents = parsed.unitCostCents;
    amounts.materialCostCents = parsed.components.materialCents;
  }
  if (parsed.laborHours !== undefined) {
    amounts.laborHours = parsed.laborHours;
  }
  if (parsed.taxable !== undefined) {
    amounts.taxable = parsed.taxable;
  }
  if (parsed.lineType !== undefined) {
    amounts.lineType = parsed.lineType;
  }

  return amounts;
}

// --- Estimate-level totals -------------------------------------------------------

export const estimateTaxRateBpsSchema = z.number().int().min(0);

/**
 * The estimate-level pricing vocabulary. Declared in
 * `src/db/schema/pricing.ts` (the columns and the math must not hold two
 * spellings of `margin`) and re-exported here, unchanged, so every existing
 * import site keeps working.
 */
export {
  ESTIMATE_OVERHEAD_METHODS,
  ESTIMATE_PRICING_MODES,
  ESTIMATE_PROFIT_METHODS,
  ESTIMATE_TAX_BASES,
};
export type { EstimateOverheadMethod, EstimatePricingMode, EstimateProfitMethod, EstimateTaxBasis };

/**
 * Estimate-level pricing inputs (T013, extended by T059/T060). EVERY FIELD IS
 * OPTIONAL AND EVERY DEFAULT REPRODUCES THE SHIPPED BEHAVIOUR, so
 * `computeEstimateTotals(lines, taxRateBps)` — no context at all — is the
 * neutral case and stays byte-identical (SC-010, FR-038b).
 *
 * Neutral means, precisely: `line_markup` mode, `none` overhead, zero
 * contingency, zero profit, `full_subtotal` tax basis. That is the row every
 * migrated `estimate` carries out of migration 0050.
 */
export interface EstimatePricingContext {
  pricingMode?: EstimatePricingMode;
  overheadMethod?: EstimateOverheadMethod;
  overheadRateCentsPerHour?: number;
  overheadBps?: number;
  profitMethod?: EstimateProfitMethod;
  profitBps?: number;
  contingencyBps?: number;
  taxBasis?: EstimateTaxBasis;
}

export const estimatePricingContextSchema = z
  .object({
    pricingMode: z.enum(ESTIMATE_PRICING_MODES).optional(),
    overheadMethod: z.enum(ESTIMATE_OVERHEAD_METHODS).optional(),
    overheadRateCentsPerHour: z.number().int().min(0).optional(),
    overheadBps: z.number().int().min(0).optional(),
    profitMethod: z.enum(ESTIMATE_PROFIT_METHODS).optional(),
    profitBps: z.number().int().min(0).optional(),
    contingencyBps: z.number().int().min(0).optional(),
    taxBasis: z.enum(ESTIMATE_TAX_BASES).optional(),
  })
  .refine((input) => input.profitMethod !== "margin" || (input.profitBps ?? 0) < 10_000, {
    // A 100% margin is `burdened / (1 - 1)`. Above it the price goes
    // NEGATIVE, quietly, which is worse. `estimate_margin_bound_check`
    // (migration 0050) is the same rule at the database; this is the one
    // that fires before any arithmetic runs.
    message: "a margin of 100% or more has no price — use a markup, or a margin below 10000 bps",
    path: ["profitBps"],
  });

/** The resolved context: every default filled in, so the math below never reads a `??`. */
interface ResolvedPricingContext {
  pricingMode: EstimatePricingMode;
  overheadMethod: EstimateOverheadMethod;
  overheadRateCentsPerHour: number;
  overheadBps: number;
  profitMethod: EstimateProfitMethod;
  profitBps: number;
  contingencyBps: number;
  taxBasis: EstimateTaxBasis;
}

export interface EstimateTotals {
  /**
   * THE BASE BID. Sum of the `standard` and `allowance` lines' prices under
   * `line_markup`; `burdenedCostCents + profitCents` under `cost_plus`.
   * Alternates, unit prices, optional items and notes are NOT in it.
   */
  subtotalCents: number;
  /** The amount tax is charged ON, per the tax basis. Equals the taxable BASE lines' price under `full_subtotal`. */
  taxBaseCents: number;
  /** round_half_up(taxBaseCents * taxRateBps / 10000) */
  taxCents: number;
  /** subtotalCents + taxCents */
  totalCents: number;
  /** contracts/api.md §1 step 12's `direct_cost`: Σ costCents over the BASE lines. */
  totalCostCents: number;
  /** Σ labor component cost over the BASE lines. Zero for an estimate whose lines carry no component split. */
  totalLaborCostCents: number;
  /** Step 13: Σ labor hours over the BASE lines — the basis per-labor-hour overhead multiplies (FR-005). */
  totalLaborHours: number;
  /** subtotalCents - totalCostCents (can be negative on a loss-making estimate). */
  grossProfitCents: number;
  /** round_half_up(grossProfitCents * 10000 / subtotalCents); 0 when subtotalCents is 0. */
  marginBps: number;

  // --- contracts/api.md §1 steps 14-18 (T059/T060) -------------------------
  /** Step 14. Always 0 under `line_markup`. */
  contingencyCents: number;
  /** Step 15. Always 0 under `line_markup`. */
  overheadCents: number;
  /** Step 16: direct + contingency + overhead. Equals `totalCostCents` under `line_markup`. */
  burdenedCostCents: number;
  /** Step 17. Always 0 under `line_markup` — the margin lives on the lines there. */
  profitCents: number;

  // --- Priced, and deliberately part of no total (FR-016) -------------------
  /** Σ price over the `alternate` lines — an add or a deduct the GC may take. */
  alternateTotalCents: number;
  /** Σ price over the `optional` lines. */
  optionalTotalCents: number;
  /**
   * Σ extended price over the `unit_price` lines. REPORTED, NEVER ADDED. A
   * unit price bills at actual against the GC's own measured quantity, so
   * this figure is the schedule's arithmetic at the estimator's assumed
   * quantity and is not money anyone owes.
   */
  unitPriceTotalCents: number;

  /**
   * THE FINAL CUSTOMER PRICE OF EACH INPUT LINE, IN INPUT ORDER (step 18).
   *
   * Under `line_markup` it is each line's own `customerPriceCents`, so this
   * is a restatement and nothing moves. Under `cost_plus` it is the
   * largest-remainder allocation of the group's subtotal, and
   * `Σ linePriceCents` over the base lines equals `subtotalCents` EXACTLY —
   * the invariant `totals.overhead.test.ts` proves over a thousand generated
   * estimates, and the reason a bid form's line prices add up to the number
   * on the bid.
   *
   * An array on a totals object is unusual and is the point: the allocation
   * is not derivable from the totals, and returning it separately is how the
   * builder's read path and the proposal's pricing authority would come to
   * hold two different answers.
   */
  linePriceCents: number[];
}

/**
 * ONE GROUP OF LINES, PRICED AS ITS OWN BID — contracts/api.md §1 steps
 * 12-18, applied to whatever set of lines it is handed. The base bid is one
 * call; alternates, optional items and the unit-price schedule are each
 * another, for the reason `LINE_TYPE_GROUP` gives.
 *
 * THE ORDER IS NORMATIVE AND IS NOT REARRANGED HERE. Contingency is taken on
 * direct cost; overhead is taken on direct + contingency (or on hours);
 * profit is taken on the burdened total. Moving any one of those produces
 * different money on the same inputs.
 */
interface GroupPricing {
  directCostCents: number;
  laborCostCents: number;
  laborHours: number;
  contingencyCents: number;
  overheadCents: number;
  burdenedCostCents: number;
  profitCents: number;
  subtotalCents: number;
  /** Index-aligned to the group's own `lines` argument. */
  allocation: number[];
}

function priceGroup(lines: LineAmounts[], context: ResolvedPricingContext): GroupPricing {
  const directCostCents = lines.reduce((sum, line) => sum + line.costCents, 0);
  const laborCostCents = lines.reduce((sum, line) => sum + (line.lineLaborCostCents ?? 0), 0);
  // The reported figure stays the plain float sum it has always been (it is
  // a display quantity, and changing its arithmetic would move a number on a
  // shipped screen). The OVERHEAD BASIS below is summed in BigInt hundredths
  // instead — see `laborHoursToCentiBigInt`.
  const laborHours = lines.reduce((sum, line) => sum + (line.laborHours ?? 0), 0);

  if (context.pricingMode === "line_markup") {
    // Step 18, second arm: "subtotal = Σ customer_price (overhead,
    // contingency, profit are 0)". Not a shortcut — the contract says the
    // three ARE zero in this mode, because the margin is already on every
    // line and charging it twice is the double-count FR-021 exists to
    // prevent. `setEstimatePricing` refuses to store a non-neutral one here,
    // so this arm cannot silently discard a figure somebody typed.
    return {
      directCostCents,
      laborCostCents,
      laborHours,
      contingencyCents: 0,
      overheadCents: 0,
      burdenedCostCents: directCostCents,
      profitCents: 0,
      subtotalCents: lines.reduce((sum, line) => sum + line.customerPriceCents, 0),
      allocation: lines.map((line) => line.customerPriceCents),
    };
  }

  // --- cost_plus ---------------------------------------------------------
  // Step 14.
  const contingencyCents = Number(
    roundHalfUpDiv(BigInt(directCostCents) * BigInt(context.contingencyBps), 10_000n),
  );

  // Step 15.
  let overheadCents: number;
  switch (context.overheadMethod) {
    case "per_labor_hour": {
      const centiHours = lines.reduce(
        (sum, line) => sum + laborHoursToCentiBigInt(line.laborHours ?? 0),
        0n,
      );
      overheadCents = Number(roundHalfUpDiv(centiHours * BigInt(context.overheadRateCentsPerHour), 100n));
      break;
    }
    case "percent_of_cost":
      overheadCents = Number(
        roundHalfUpDiv(BigInt(directCostCents + contingencyCents) * BigInt(context.overheadBps), 10_000n),
      );
      break;
    case "none":
      overheadCents = 0;
      break;
  }

  // Step 16.
  const burdenedCostCents = directCostCents + contingencyCents + overheadCents;

  // Step 17. The markup/margin distinction is the one contractors lose money
  // on: 20% markup on 100 is 20; 20% margin on 100 is 25.
  const profitCents =
    context.profitMethod === "margin"
      ? Number(
          roundHalfUpDiv(
            BigInt(burdenedCostCents) * BigInt(context.profitBps),
            BigInt(10_000 - context.profitBps),
          ),
        )
      : Number(roundHalfUpDiv(BigInt(burdenedCostCents) * BigInt(context.profitBps), 10_000n));

  const subtotalCents = burdenedCostCents + profitCents;

  // Step 18. Proportional to line cost, LARGEST REMAINDER, so the parts sum
  // to the whole exactly.
  const allocation = allocateLargestRemainder(
    BigInt(subtotalCents),
    lines.map((line) => BigInt(line.costCents)),
  ).map(Number);

  return {
    directCostCents,
    laborCostCents,
    laborHours,
    contingencyCents,
    overheadCents,
    burdenedCostCents,
    profitCents,
    subtotalCents,
    allocation,
  };
}

/**
 * The material share of a line's FINAL price (step 19's `material_only`
 * basis).
 *
 * The first arm is not an optimisation, it is the definition:
 * `materialPriceCents` IS `round(customerPrice x m'/unit_cost)`, computed at
 * the line. When the final price is the line's own price — which is every
 * line under `line_markup`, i.e. every estimate that exists today — the
 * answer is already in hand, and a hand-built `LineAmounts` carrying only
 * `materialPriceCents` (as several unit tests do) behaves exactly as it did.
 *
 * The second arm is `cost_plus`, where the line's price is a share of an
 * allocated subtotal and the ratio has to be taken against THAT number. A
 * line with no component split has no material share to tax — the honest
 * reading of an unclassified cost, not a rounding-down convenience: nobody
 * has said what part of it was material (FR-038d).
 */
function materialShareOf(line: LineAmounts, priceCents: number): number {
  if (priceCents === line.customerPriceCents) {
    return line.materialPriceCents ?? 0;
  }
  if (line.materialCostCents === undefined || !line.unitCostCents) {
    return 0;
  }
  return Number(roundHalfUpDiv(BigInt(priceCents) * BigInt(line.materialCostCents), BigInt(line.unitCostCents)));
}

/**
 * Estimate-level totals, derived entirely from already-rounded line
 * amounts (binding decision 2: rounding happens ONCE, at the line level;
 * aggregation is exact integer addition — the tax, and under `cost_plus` the
 * contingency/overhead/profit steps, are the only further half-up roundings,
 * since none of them is a per-line quantity). Throws `z.ZodError` for an
 * invalid `taxRateBps` or an unusable pricing context.
 *
 * THE LINE-TYPE PARTITION LIVES HERE, not in the callers, and that is the
 * whole architecture of this file. Three call sites turn `estimate_line` rows
 * into money — the writer (`recomputeEstimateTotalsInTx`), the builder's read
 * (`getWithLines`) and the proposal's pricing authority (`priceOptions`) —
 * and they have diverged before. A fourth private notion of "which lines
 * count" is the shape every Critical on this feature has taken;
 * `call-site-agreement.test.ts` is the test across the seam.
 *
 * REJECTED LINES ARE THE CALLERS' FILTER, STILL. Disposition
 * (`review_state`) is a fact about a row's lifecycle and is applied in the
 * query; line type is a fact about what the money means and is applied here.
 * Both exclusions are real; they are simply not the same kind of thing.
 */
export function computeEstimateTotals(
  lines: LineAmounts[],
  taxRateBps: number,
  context: EstimatePricingContext = {},
): EstimateTotals {
  const parsedTaxRateBps = estimateTaxRateBpsSchema.parse(taxRateBps);
  const parsedContext = estimatePricingContextSchema.parse(context);
  const resolved: ResolvedPricingContext = {
    pricingMode: parsedContext.pricingMode ?? "line_markup",
    overheadMethod: parsedContext.overheadMethod ?? "none",
    overheadRateCentsPerHour: parsedContext.overheadRateCentsPerHour ?? 0,
    overheadBps: parsedContext.overheadBps ?? 0,
    profitMethod: parsedContext.profitMethod ?? "markup",
    profitBps: parsedContext.profitBps ?? 0,
    contingencyBps: parsedContext.contingencyBps ?? 0,
    taxBasis: parsedContext.taxBasis ?? "full_subtotal",
  };

  // Partition by line type, keeping each member's index in the ORIGINAL
  // array so the allocation can be scattered back in input order.
  const indicesByGroup: Record<LineTypeGroup, number[]> = {
    base: [],
    alternate: [],
    optional: [],
    unit_price: [],
    unpriced: [],
  };
  for (const [index, line] of lines.entries()) {
    // ABSENT MEANS `standard`. Every line written before feature 002 carries
    // that value in the column, and a hand-built `LineAmounts` in a unit test
    // omits it — both must price as they always have.
    indicesByGroup[LINE_TYPE_GROUP[line.lineType ?? "standard"]].push(index);
  }
  const pick = (group: LineTypeGroup): LineAmounts[] => indicesByGroup[group].map((index) => lines[index]!);

  const base = priceGroup(pick("base"), resolved);
  const alternate = priceGroup(pick("alternate"), resolved);
  const optional = priceGroup(pick("optional"), resolved);
  const unitPrice = priceGroup(pick("unit_price"), resolved);

  // Step 18's result, scattered back into input order. An `unpriced` line
  // keeps the zero it was initialised with — a note has no price, and this is
  // the second of the two places that says so.
  const linePriceCents = new Array<number>(lines.length).fill(0);
  for (const [group, priced] of [
    ["base", base],
    ["alternate", alternate],
    ["optional", optional],
    ["unit_price", unitPrice],
  ] as const) {
    for (const [position, index] of indicesByGroup[group].entries()) {
      linePriceCents[index] = priced.allocation[position]!;
    }
  }

  // Step 19. Over the BASE lines only — tax is charged on the bid, and an
  // alternate the GC did not take is not part of it. `taxable` ABSENT means
  // taxable (see `lineMoneyInputSchema`), so under the default basis this sum
  // is the same subtotal it has always been: the per-item non-taxable flag
  // can only ever REMOVE money from the base, and only once a human sets it.
  const taxableBaseIndices = indicesByGroup.base.filter((index) => lines[index]!.taxable !== false);
  let taxBaseCents: number;
  switch (resolved.taxBasis) {
    case "none":
      taxBaseCents = 0;
      break;
    case "material_only":
      taxBaseCents = taxableBaseIndices.reduce(
        (sum, index) => sum + materialShareOf(lines[index]!, linePriceCents[index]!),
        0,
      );
      break;
    case "full_subtotal":
      taxBaseCents = taxableBaseIndices.reduce((sum, index) => sum + linePriceCents[index]!, 0);
      break;
  }

  // Steps 20-22.
  const taxCents = Number(roundHalfUpDiv(BigInt(taxBaseCents) * BigInt(parsedTaxRateBps), 10_000n));
  const subtotalCents = base.subtotalCents;
  const totalCents = subtotalCents + taxCents;
  const grossProfitCents = subtotalCents - base.directCostCents;
  const marginBps =
    subtotalCents === 0 ? 0 : Number(roundHalfUpDiv(BigInt(grossProfitCents) * 10_000n, BigInt(subtotalCents)));

  return {
    subtotalCents,
    taxBaseCents,
    taxCents,
    totalCents,
    totalCostCents: base.directCostCents,
    totalLaborCostCents: base.laborCostCents,
    totalLaborHours: base.laborHours,
    grossProfitCents,
    marginBps,
    contingencyCents: base.contingencyCents,
    overheadCents: base.overheadCents,
    burdenedCostCents: base.burdenedCostCents,
    profitCents: base.profitCents,
    alternateTotalCents: alternate.subtotalCents,
    optionalTotalCents: optional.subtotalCents,
    unitPriceTotalCents: unitPrice.subtotalCents,
    linePriceCents,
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
  lineType: EstimateLineType;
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
    lineType: row.lineType,
  });
}

/**
 * The estimate's own pricing context, read off the row. ONE FUNCTION,
 * because `recomputeEstimateTotalsInTx`, `getWithLines` and `priceOptions`
 * each hold an `estimate` row and each has to hand the same eight fields to
 * the same math — and "one reader was missed" is this feature's recurring
 * finding.
 *
 * WHAT THE COMPILER ACTUALLY GIVES, STATED EXACTLY (review H3). Two things,
 * and neither used to be true of the sentence that stood here:
 *
 *   * a call site that selects the row and forgets a column cannot call this
 *     at all — `EstimatePricingRow`'s eight fields are all required;
 *   * this function cannot RETURN seven of eight, because its return type is
 *     `Required<EstimatePricingContext>`. Every field of
 *     `EstimatePricingContext` is optional (that is what makes
 *     `computeEstimateTotals(lines, taxRateBps)` the neutral case), so
 *     returning an object missing `taxBasis` typechecked cleanly and every
 *     reader silently fell back to `full_subtotal` — FR-022's
 *     `material_only` basis quietly dead in all four of them, on a
 *     contractor in a materials-only state over-charging every customer.
 *
 * What the compiler does NOT give is a wrong VALUE: `taxBasis: "full_subtotal"`
 * hardcoded here still compiles. `totals.test.ts`'s "copies all eight columns"
 * case is what stands guard over that, and it is a test because it can only
 * be one.
 *
 * READ FROM `estimate`, NEVER FROM `company` (FR-021a). The company's values
 * seed a new estimate at creation and are not consulted again; a settings
 * change that reached back into approved work would be exactly the silent
 * money movement `audit_log` exists to prevent.
 */
export function pricingContextFromEstimate(row: EstimatePricingRow): Required<EstimatePricingContext> {
  return {
    pricingMode: row.pricingMode,
    overheadMethod: row.overheadMethod,
    overheadRateCentsPerHour: row.overheadRateCentsPerHour,
    overheadBps: row.overheadBps,
    profitMethod: row.profitMethod,
    profitBps: row.profitBps,
    contingencyBps: row.contingencyBps,
    taxBasis: row.taxBasis,
  };
}

/** The `estimate` columns the money math reads, beyond `tax_rate_bps`. A full row satisfies it. */
export interface EstimatePricingRow {
  pricingMode: EstimatePricingMode;
  overheadMethod: EstimateOverheadMethod;
  overheadRateCentsPerHour: number;
  overheadBps: number;
  profitMethod: EstimateProfitMethod;
  profitBps: number;
  contingencyBps: number;
  taxBasis: EstimateTaxBasis;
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
    .select({
      taxRateBps: estimate.taxRateBps,
      pricingMode: estimate.pricingMode,
      overheadMethod: estimate.overheadMethod,
      overheadRateCentsPerHour: estimate.overheadRateCentsPerHour,
      overheadBps: estimate.overheadBps,
      profitMethod: estimate.profitMethod,
      profitBps: estimate.profitBps,
      contingencyBps: estimate.contingencyBps,
      taxBasis: estimate.taxBasis,
    })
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
  // NON-rejected lines — which is a count of the rows the builder DRAWS, and
  // deliberately not a count of the lines in the bid (review, report concern
  // 3). Four of the six line types are non-rejected and priced into no total
  // above; `line-types.test.ts` states that distinction explicitly. A surface
  // that prints "N lines · $X" side by side is mixing two populations.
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
      lineType: estimateLine.lineType,
    })
    .from(estimateLine)
    .where(and(eq(estimateLine.estimateId, estimateId), ne(estimateLine.reviewState, "rejected")));

  const lineAmounts = lineRows.map(lineAmountsFromRow);
  const totals = computeEstimateTotals(lineAmounts, estimateRow.taxRateBps, pricingContextFromEstimate(estimateRow));

  return { ...totals, lineCount: lineRows.length };
}
