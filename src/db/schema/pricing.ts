/**
 * The estimate-level pricing vocabulary (data-model.md §3, contracts/api.md
 * §1 steps 14-21). Four small enums, in one leaf module for exactly the
 * reason `line-type.ts` is one: BOTH `estimate` and `company` carry every one
 * of these columns — the company's values are the defaults a new estimate is
 * created under — and `company.ts` is the foundational table nearly
 * everything else references. Declaring them in `estimate.ts` and importing
 * them from `company.ts` would point the foundational module at a downstream
 * domain one; restating four string arrays in two files is how the two come
 * to disagree about what a `margin` is.
 *
 * `estimate.ts` and `company.ts` both re-export what they use, so no import
 * site has to know this file exists.
 *
 * WHY THESE ARE MODES AND NOT KNOBS. `line_markup` and `cost_plus` are
 * mutually exclusive by construction (FR-021): per-line markup and
 * estimate-level overhead-and-profit are two ways of recovering the SAME
 * margin, and an estimate carrying both double-counts it. The enum is what
 * makes that a state the domain layer can refuse rather than a hazard the
 * docs warn about.
 */

/**
 * `estimate.pricing_mode` / `company.pricing_mode`.
 *
 * `line_markup` — every line carries its own `markup_bps`; the subtotal is
 * the sum of the line prices and the estimate-level overhead, contingency and
 * profit are zero. THIS IS WHAT SHIPPED, and it is the default, so an
 * estimate that opts into nothing prices exactly as it did (FR-038b).
 *
 * `cost_plus` — every line's markup is zero (enforced) and margin is
 * recovered at the estimate: contingency, then overhead, then profit, then
 * the result is allocated back across the lines so a bid form's line prices
 * add up to the number on the bid.
 */
export const ESTIMATE_PRICING_MODES = ["line_markup", "cost_plus"] as const;
export type EstimatePricingMode = (typeof ESTIMATE_PRICING_MODES)[number];

/**
 * `estimate.overhead_method` (FR-017 — overhead recovered SEPARATELY from
 * profit).
 *
 * `per_labor_hour` is the one a commercial sub actually uses: annual
 * overhead divided by annual field hours, charged against the hours this job
 * consumes. It is why `estimate_line.labor_hours` exists (FR-005).
 * `percent_of_cost` is the simpler, cruder alternative. `none` is neutral and
 * is the default.
 */
export const ESTIMATE_OVERHEAD_METHODS = ["none", "per_labor_hour", "percent_of_cost"] as const;
export type EstimateOverheadMethod = (typeof ESTIMATE_OVERHEAD_METHODS)[number];

/**
 * `estimate.profit_method`. The distinction is the one contractors lose money
 * on: a 20% MARKUP on a $100 burdened cost is $20 (price $120, margin 16.7%);
 * a 20% MARGIN is $25 (price $125). Same number typed into the same box,
 * different money, and "20%" alone does not say which.
 *
 *   markup -> round_half_up(burdened x profit_bps / 10000)
 *   margin -> round_half_up(burdened x profit_bps / (10000 - profit_bps))
 */
export const ESTIMATE_PROFIT_METHODS = ["markup", "margin"] as const;
export type EstimateProfitMethod = (typeof ESTIMATE_PROFIT_METHODS)[number];

/**
 * `estimate.tax_basis` (FR-022, contracts/api.md §1 step 19).
 * `full_subtotal` is what the shipped product does and is the default here,
 * so an estimate that opts into nothing is taxed exactly as before.
 *
 * `material_only` exists because several US states tax materials but not
 * installation labor on a real-property improvement — a contractor there is
 * currently over-charging every customer or absorbing the difference.
 *
 * DECLARED HERE RATHER THAN IN `src/modules/estimate/totals.ts`, where it
 * used to live: that module carries `import "server-only"`, so a schema file
 * cannot reach it, and a column enum restated beside the one the math uses is
 * two vocabularies one rename away from disagreeing. totals.ts re-exports it.
 */
export const ESTIMATE_TAX_BASES = ["full_subtotal", "material_only", "none"] as const;
export type EstimateTaxBasis = (typeof ESTIMATE_TAX_BASES)[number];
