// SERVER-ONLY MODULE: reads WISETACK_MERCHANT_ID via src/lib/env.ts. Under
// plain Vitest/Node the `server-only` specifier is aliased to an empty
// stub — see vitest.config.ts.
import "server-only";

import { env, hasIntegration } from "@/lib/env";

/**
 * Wisetack referral embed (T054, research.md D9): "prequalification
 * link/widget embedded in the proposal page when the company enables it;
 * referral posture only (no lending, no brokering); graceful absence when
 * not enabled or not approved." This module makes NO API calls and holds NO
 * Wisetack secret — the merchant id is not sensitive (it is embedded
 * directly in a link homeowners click) and pure string construction cannot
 * fail at runtime the way a network call could, so every export here is a
 * plain synchronous function, never async, never throwing.
 *
 * NEVER a lending decision or a real quote: this app has no lending license
 * and makes no brokering representation — every dollar figure this module
 * produces is explicitly illustrative ("as low as," a marketing teaser),
 * and the actual rate/term/approval is entirely Wisetack's, determined only
 * after the homeowner clicks through and completes their own soft-pull
 * prequalification on Wisetack's site.
 */

const PREQUAL_BASE_URL = "https://www.wisetack.com/apply";

/** `company.financing_enabled` AND `WISETACK_MERCHANT_ID` both gate the section — see src/app/share/[token]/financing-section.tsx. */
export function isWisetackConfigured(): boolean {
  return hasIntegration("wisetack");
}

export interface PrequalLinkInput {
  /** Contract/option price in cents — optional; passed through as Wisetack's own widget "requested amount" pre-fill (a convenience, not a commitment). */
  amountCents?: number;
}

/**
 * Wisetack's standard merchant referral link pattern (research.md D9):
 * `https://www.wisetack.com/apply/{merchantId}[?amount=<dollars>]`. Returns
 * `null` when unconfigured so every caller composes gracefully (no
 * try/catch needed) — a company with financing not set up simply never
 * sees the section, and nothing else in the app is affected (zero impact
 * when absent, per the binding decision).
 */
export function generatePrequalLink(input: PrequalLinkInput = {}): string | null {
  if (!hasIntegration("wisetack")) return null;

  const url = new URL(`${PREQUAL_BASE_URL}/${encodeURIComponent(env.WISETACK_MERCHANT_ID as string)}`);
  if (input.amountCents !== undefined && input.amountCents > 0) {
    url.searchParams.set("amount", String(Math.round(input.amountCents / 100)));
  }
  return url.toString();
}

/**
 * A conservative "as low as $X/mo" illustrative figure ONLY — assumes
 * Wisetack's longest commonly-offered consumer term (60 months) to produce
 * the smallest honest "starting at" number, exactly how this kind of
 * marketing teaser is conventionally framed elsewhere in the industry (the
 * REAL rate/term always comes from Wisetack's own prequalification, never
 * from this app). Never call this anything but an estimate in UI copy.
 */
const ILLUSTRATIVE_TERM_MONTHS = 60;

export function estimateMonthlyPaymentCents(priceCents: number): number {
  return Math.ceil(priceCents / ILLUSTRATIVE_TERM_MONTHS);
}
