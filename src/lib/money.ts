/**
 * The one money-rounding primitive (T001). Lifted out of
 * src/modules/estimate/totals.ts, where it began life as a private helper
 * with one caller; feature 002 gives it many — per-modifier deltas against a
 * running basis, per-labour-hour overhead, markup-vs-margin profit, the
 * largest-remainder allocation, and the tax base (contracts/api.md §1 is the
 * normative order). Every one of those is a `round(x * bps / 10000)` and each
 * would otherwise restate the rule, which is how two representations of the
 * same money diverge (research.md D1).
 *
 * The rule, stated once: money is integer cents held in BigInt, every rate is
 * basis points, and rounding is HALF-UP with ties going toward +Infinity —
 * the direction `Math.round` uses for both signs, so `2.5 -> 3` and
 * `-2.5 -> -2`. Nothing here ever converts to `Number`: the whole point is
 * that a value past `Number.MAX_SAFE_INTEGER` (or a numerator that only
 * exceeds it transiently, mid-multiply) survives the arithmetic exactly. A
 * caller that needs a `number` at the boundary converts at the boundary, once,
 * after the rounding has already happened.
 *
 * Pure module — no env, no DB, and deliberately NO `import "server-only"` —
 * so evals/runner.ts, which runs standalone under `tsx` (outside Next's
 * `react-server` condition, where the real `server-only` package throws
 * unconditionally), can import anything that composes it. Same constraint
 * src/modules/pricebook/formula.ts already carries; see its docstring.
 */

/**
 * Floor division for BigInt: rounds the quotient toward -Infinity, unlike
 * native `/`, which truncates toward zero (`-7n / 2n` is `-3n`, but the floor
 * is `-4n`). That distinction is the whole reason `roundHalfUpDiv` below is
 * correct for a negative numerator rather than accidentally rounding it the
 * wrong way at the .5 boundary.
 *
 * `divisor` must be positive — with a negative one the floor flips direction
 * and every caller's reasoning inverts silently, so it throws rather than
 * quietly returning a differently-rounded number.
 */
export function floorDivBigInt(dividend: bigint, divisor: bigint): bigint {
  if (divisor <= 0n) {
    throw new Error("floorDivBigInt: divisor must be positive");
  }
  const quotient = dividend / divisor;
  const remainder = dividend % divisor;
  return remainder < 0n ? quotient - 1n : quotient;
}

/**
 * Round `numerator / denominator` half-up (ties toward +Infinity), entirely
 * in BigInt so arbitrarily large money values never pass through a lossy
 * float multiply. `denominator` must be positive; `numerator` may be negative
 * — needed for `grossProfitCents`, which is negative on a loss-making
 * estimate, and for any modifier delta that reduces a cost.
 *
 * The identity it implements: `floor((n + d/2) / d)`, computed as
 * `floor((2n + d) / 2d)` so the halving never leaves integer arithmetic.
 */
export function roundHalfUpDiv(numerator: bigint, denominator: bigint): bigint {
  if (denominator <= 0n) {
    throw new Error("roundHalfUpDiv: denominator must be positive");
  }
  const doubledNumerator = numerator * 2n + denominator;
  const doubledDenominator = denominator * 2n;
  return floorDivBigInt(doubledNumerator, doubledDenominator);
}

/**
 * Convert a quantity (up to 3 decimal places — matches `estimate_line`'s
 * `numeric(12,3)` column) to an exact integer count of thousandths.
 *
 * MOVED HERE FROM src/modules/estimate/totals.ts (T112), unchanged, for the
 * reason T111 gives about `roundHalfUpDivNonNegative`: feature 002 gave it a
 * second caller. `src/modules/estimate/modifiers.ts` has to convert exactly
 * the same column to exactly the same scale in order to round each per-step
 * line delta against the running basis, and totals.ts carries
 * `import "server-only"` — so reaching it through that module is unusable
 * from a pure one. Restating the conversion would be the same mistake one
 * layer down: two spellings of "a quantity is thousandths" is how they come
 * to disagree at the third decimal place.
 *
 * This is the ONLY floating-point operation in the whole computation: safe
 * because `quantity * 1000` stays far below `Number.MAX_SAFE_INTEGER` at any
 * quantity this product actually deals in, so the float error introduced is
 * always far smaller than the 0.5 needed to flip `Math.round`'s outcome.
 */
export function quantityToMilliBigInt(quantity: number): bigint {
  return BigInt(Math.round(quantity * 1000));
}

/**
 * Convert crew hours (up to 2 decimal places — matches `estimate_line.
 * labor_hours`, `numeric(10,2)`) to an exact integer count of hundredths.
 *
 * IT EXISTS BECAUSE THE FLOAT SUM IS NOT SAFE AS A MULTIPLICAND. Per-labour-
 * hour overhead is `total_labor_hours x overhead_rate_cents_per_hour`
 * (contracts/api.md §1 step 15), and `total_labor_hours` is a sum of many
 * two-decimal values: `0.1 + 0.2` is `0.30000000000000004` in IEEE-754, and
 * at a $95/hour rate a thousand such lines can land the product on the wrong
 * side of a half-cent. Each line's hours are converted here FIRST and summed
 * in BigInt, so the basis the rate multiplies is exact.
 *
 * Same float caveat as `quantityToMilliBigInt`, and safe for the same
 * reason: `hours * 100` stays far below `Number.MAX_SAFE_INTEGER`, so the
 * error is orders of magnitude below the 0.5 that would flip `Math.round`.
 */
export function laborHoursToCentiBigInt(hours: number): bigint {
  return BigInt(Math.round(hours * 100));
}

/**
 * Distribute `totalCents` across `weights` so the parts sum to EXACTLY
 * `totalCents` — the largest-remainder (Hamilton) method, and the reason a
 * bid form's line prices add up to the number on the bid (SC-004,
 * contracts/api.md §1 step 18).
 *
 * THE NAIVE SPLIT IS WRONG, AND QUIETLY. Rounding each share independently
 * — `round(total x w_i / W)` — loses or gains cents against the total: three
 * equal lines against a subtotal of 100 give 33 + 33 + 33 = 99, and a
 * customer who adds up the column does not get the number at the bottom.
 * Here every share takes its FLOOR, and the leftover cents (always fewer
 * than there are shares) go one each to the largest fractional remainders.
 *
 * Ties break on the lower index, so the result depends only on the inputs
 * and their order — never on a sort implementation's stability.
 *
 * A ZERO WEIGHT SUM STILL ALLOCATES. Every line can legitimately cost
 * nothing while the estimate still has a subtotal: per-labour-hour overhead
 * charges against crew hours, and a line can carry hours at no material or
 * subcontract cost. Proportional-to-nothing has no answer, so the shares
 * become equal — stated here rather than left to a division by zero, because
 * the alternative is an exception on a real estimate.
 *
 * Handles a negative total (the floor is toward -Infinity, so the leftover is
 * still in `[0, n)`), though the callers in this product never produce one.
 */
export function allocateLargestRemainder(totalCents: bigint, weights: bigint[]): bigint[] {
  if (weights.some((weight) => weight < 0n)) {
    throw new Error("allocateLargestRemainder: weights must be non-negative");
  }
  if (weights.length === 0) {
    if (totalCents !== 0n) {
      throw new Error(`allocateLargestRemainder: cannot allocate ${totalCents} cents across zero shares`);
    }
    return [];
  }

  const naturalSum = weights.reduce((sum, weight) => sum + weight, 0n);
  const effective = naturalSum === 0n ? weights.map(() => 1n) : weights;
  const weightSum = naturalSum === 0n ? BigInt(weights.length) : naturalSum;

  const floors = effective.map((weight) => floorDivBigInt(totalCents * weight, weightSum));
  const remainders = effective.map((weight, index) => totalCents * weight - floors[index]! * weightSum);

  let leftover = totalCents - floors.reduce((sum, share) => sum + share, 0n);
  const byRemainder = remainders
    .map((remainder, index) => ({ remainder, index }))
    .sort((a, b) => (a.remainder === b.remainder ? a.index - b.index : a.remainder > b.remainder ? -1 : 1));

  const allocated = floors.slice();
  for (const { index } of byRemainder) {
    if (leftover <= 0n) break;
    allocated[index]! += 1n;
    leftover -= 1n;
  }
  if (leftover !== 0n) {
    // Unreachable by construction (the fractional loss is strictly less than
    // the number of shares), and thrown rather than returned quietly because
    // a silent shortfall here is money missing from a bid.
    throw new Error(`allocateLargestRemainder: ${leftover} cents left unallocated`);
  }
  return allocated;
}
