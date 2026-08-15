/**
 * Deposit / platform-fee money math (T083 test file makes this pass).
 * Pure functions only — no Stripe calls, no database — src/app/api/share/
 * [token]/pay/route.ts (T051, a later task) is the only caller that turns
 * these numbers into a real Stripe PaymentIntent. Same money convention as
 * src/modules/estimate/totals.ts: integer cents in/out, half-up rounding via
 * BigInt (never a float `Math.round` on a money value), and negative inputs
 * are REJECTED (zod), not silently clamped — a negative deposit value,
 * contract price, or fee configuration is a programming/config bug, not a
 * legitimate edge case to paper over.
 */
import { z } from "zod";

/**
 * Round `numerator / denominator` half-up, entirely in BigInt so money
 * values never pass through a lossy float multiply. Simplified restatement
 * of src/modules/estimate/totals.ts's `roundHalfUpDiv` for the non-negative
 * case: every caller in this module has already zod-validated both operands
 * as >= 0, so unlike totals.ts's version this never needs to handle a
 * negative numerator.
 */
function roundHalfUpDivNonNegative(numerator: bigint, denominator: bigint): number {
  return Number((numerator * 2n + denominator) / (denominator * 2n));
}

/** `company.deposit_type` (data-model.md). */
export const DEPOSIT_TYPES = ["flat", "percent"] as const;
export type DepositType = (typeof DEPOSIT_TYPES)[number];

export const computeDepositInputSchema = z.object({
  depositType: z.enum(DEPOSIT_TYPES),
  /**
   * Integer cents when `depositType: "flat"`; integer basis points of
   * `contractPriceCents` when `"percent"` — mirrors `company.deposit_value`'s
   * dual-purpose convention (data-model.md).
   */
  depositValue: z.number().int().min(0),
  contractPriceCents: z.number().int().min(0),
});
export type ComputeDepositInput = z.infer<typeof computeDepositInputSchema>;

/**
 * data-model.md `company.deposit_type`/`deposit_value`: either a flat cents
 * amount, or a basis-point percentage of the contract's total price —
 * rounded half-up to the nearest cent. `depositType: "flat"` ignores
 * `contractPriceCents` entirely (the configured amount IS the deposit,
 * whatever the contract total is).
 */
export function computeDepositCents(input: ComputeDepositInput): number {
  const { depositType, depositValue, contractPriceCents } = computeDepositInputSchema.parse(input);
  if (depositType === "flat") {
    return depositValue;
  }
  return roundHalfUpDivNonNegative(BigInt(contractPriceCents) * BigInt(depositValue), 10_000n);
}

export const computeApplicationFeeInputSchema = z.object({
  amountCents: z.number().int().min(0),
  /**
   * Basis points of `amountCents` the platform retains — the Stripe
   * direct-charge `application_fee_amount` (data-model.md payment rules:
   * "0 during founding cohort").
   */
  applicationFeeBps: z.number().int().min(0),
});
export type ComputeApplicationFeeInput = z.infer<typeof computeApplicationFeeInputSchema>;

/**
 * Stripe direct-charge `application_fee_amount`: a configurable basis-point
 * cut of the payment amount, half-up rounded to the nearest cent. Every
 * input is zod-validated non-negative, so the result is floored at 0 by
 * construction (the founding-cohort default `applicationFeeBps: 0` always
 * yields 0) — no separate runtime clamp is needed or reachable.
 */
export function computeApplicationFeeCents(input: ComputeApplicationFeeInput): number {
  const { amountCents, applicationFeeBps } = computeApplicationFeeInputSchema.parse(input);
  return roundHalfUpDivNonNegative(BigInt(amountCents) * BigInt(applicationFeeBps), 10_000n);
}
