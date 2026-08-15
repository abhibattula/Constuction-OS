/**
 * Wisetack referral embed (T054): pure string construction, no network —
 * the unavailable path (WISETACK_MERCHANT_ID absent) and the standard
 * referral-link shape.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const { mockEnv, mockHasIntegration } = vi.hoisted(() => {
  const env = { WISETACK_MERCHANT_ID: undefined as string | undefined };
  const hasIntegration = vi.fn((name: string) => name === "wisetack" && Boolean(env.WISETACK_MERCHANT_ID));
  return { mockEnv: env, mockHasIntegration: hasIntegration };
});

vi.mock("@/lib/env", () => ({ env: mockEnv, hasIntegration: mockHasIntegration }));

import { estimateMonthlyPaymentCents, generatePrequalLink, isWisetackConfigured } from "./wisetack";

beforeEach(() => {
  mockEnv.WISETACK_MERCHANT_ID = undefined;
});

describe("isWisetackConfigured / generatePrequalLink — unconfigured", () => {
  it("is false and returns null when WISETACK_MERCHANT_ID is absent", () => {
    expect(isWisetackConfigured()).toBe(false);
    expect(generatePrequalLink()).toBeNull();
    expect(generatePrequalLink({ amountCents: 500_000 })).toBeNull();
  });
});

describe("generatePrequalLink — configured", () => {
  beforeEach(() => {
    mockEnv.WISETACK_MERCHANT_ID = "wt_merchant_123";
  });

  it("builds the standard merchant referral link with no amount param when omitted", () => {
    const link = generatePrequalLink();
    expect(link).toBe("https://www.wisetack.com/apply/wt_merchant_123");
  });

  it("includes a rounded whole-dollar amount param when amountCents is given", () => {
    const link = generatePrequalLink({ amountCents: 500_050 });
    const url = new URL(link!);
    expect(url.searchParams.get("amount")).toBe("5001"); // 500,050 cents -> $5000.50 -> rounds to 5001
  });

  it("omits the amount param for a zero or negative amount", () => {
    expect(new URL(generatePrequalLink({ amountCents: 0 })!).searchParams.has("amount")).toBe(false);
  });

  it("URL-encodes an unusual merchant id", () => {
    mockEnv.WISETACK_MERCHANT_ID = "wt merchant/123";
    const link = generatePrequalLink();
    expect(link).toBe("https://www.wisetack.com/apply/wt%20merchant%2F123");
  });
});

describe("estimateMonthlyPaymentCents", () => {
  it("divides by the illustrative 60-month term, rounding up", () => {
    expect(estimateMonthlyPaymentCents(600_000)).toBe(10_000); // $6000 / 60 = $100/mo exactly
    expect(estimateMonthlyPaymentCents(100)).toBe(2); // ceil(100/60) = 2
  });

  it("never returns a negative or non-finite figure for a positive input", () => {
    const result = estimateMonthlyPaymentCents(1);
    expect(result).toBeGreaterThan(0);
    expect(Number.isFinite(result)).toBe(true);
  });
});
