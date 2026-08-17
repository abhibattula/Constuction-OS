/**
 * `line_type` — the scope a general contractor actually reads (research.md
 * D8, data-model.md §1). `standard` is the neutral default every migrated
 * line carries, and the only one that existed before feature 002.
 *
 * The distinction that matters: unknown-until-demolition scope — decking
 * replacement is the canonical case — is handled in every estimating market
 * as a `unit_price` or an `allowance`, never as a base-bid guess.
 *
 * WHY IT LIVES IN ITS OWN MODULE. Two tables now carry this enum:
 * `estimate_line` (the priced line) and `assembly_item` (the template that
 * produces one). `estimate.ts` already imports `price_book_item` from
 * `pricebook.ts`, so declaring it in either of those and importing it from
 * the other makes the two schema modules mutually recursive. A cycle over
 * `const` arrays happens to work under today's module order and is one
 * import away from a temporal-dead-zone crash at schema load — and the
 * alternative, restating six string literals in two files, is how the two
 * come to disagree about what an `alternate` is. A leaf module costs
 * nothing and rules out both.
 *
 * `estimate.ts` re-exports these, so every existing import site is
 * unchanged.
 */
export const ESTIMATE_LINE_TYPES = ["standard", "unit_price", "allowance", "alternate", "optional", "note"] as const;
export type EstimateLineType = (typeof ESTIMATE_LINE_TYPES)[number];
