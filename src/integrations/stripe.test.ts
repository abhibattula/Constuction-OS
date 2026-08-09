/**
 * Stripe integration (T050/T051): request-shape + control-flow tests
 * entirely mocked (no network, no live Stripe key) — mirrors
 * src/integrations/{maps,sign}.test.ts's convention. Contract-level
 * verification against realistic webhook Event fixtures already exists
 * (src/integrations/stripe.contract.test.ts, T084); this file is about
 * THIS module's own request construction (direct-charge headers,
 * idempotency keys, error surfacing), not Stripe's wire format.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const { mockEnv, mockHasIntegration, fetchMock } = vi.hoisted(() => {
  const env = { STRIPE_SECRET_KEY: undefined as string | undefined };
  const hasIntegration = vi.fn((name: string) => name === "stripe" && Boolean(env.STRIPE_SECRET_KEY));
  return { mockEnv: env, mockHasIntegration: hasIntegration, fetchMock: vi.fn() };
});

vi.mock("@/lib/env", () => ({ env: mockEnv, hasIntegration: mockHasIntegration }));
vi.stubGlobal("fetch", fetchMock);

import {
  cancelDepositPaymentIntent,
  createAccountLink,
  createConnectAccount,
  createDepositPaymentIntent,
  retrieveAccount,
  retrieveCharge,
  retrieveDepositPaymentIntent,
  StripeUnavailableError,
} from "./stripe";

beforeEach(() => {
  vi.clearAllMocks();
  mockEnv.STRIPE_SECRET_KEY = undefined;
});

describe("unavailable path", () => {
  it("every export throws StripeUnavailableError when STRIPE_SECRET_KEY is absent, without calling fetch", async () => {
    await expect(createConnectAccount()).rejects.toBeInstanceOf(StripeUnavailableError);
    await expect(createAccountLink({ accountId: "acct_1", refreshUrl: "https://x/r", returnUrl: "https://x/ret" })).rejects.toBeInstanceOf(
      StripeUnavailableError,
    );
    await expect(retrieveAccount("acct_1")).rejects.toBeInstanceOf(StripeUnavailableError);
    await expect(
      createDepositPaymentIntent({ accountId: "acct_1", amountCents: 100, applicationFeeCents: 0, idempotencyKey: "k", metadata: {} }),
    ).rejects.toBeInstanceOf(StripeUnavailableError);
    await expect(retrieveDepositPaymentIntent("acct_1", "pi_1")).rejects.toBeInstanceOf(StripeUnavailableError);
    await expect(retrieveCharge("acct_1", "ch_1")).rejects.toBeInstanceOf(StripeUnavailableError);
    await expect(cancelDepositPaymentIntent("acct_1", "pi_1")).rejects.toBeInstanceOf(StripeUnavailableError);
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe("configured", () => {
  beforeEach(() => {
    mockEnv.STRIPE_SECRET_KEY = "sk_test_x";
  });

  it("createConnectAccount POSTs type=standard with Bearer auth", async () => {
    fetchMock.mockResolvedValue({ ok: true, json: async () => ({ id: "acct_new" }) });
    const result = await createConnectAccount();
    expect(result).toEqual({ accountId: "acct_new" });

    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe("https://api.stripe.com/v1/accounts");
    expect(init.method).toBe("POST");
    expect((init.headers as Record<string, string>).Authorization).toBe("Bearer sk_test_x");
    expect(new URLSearchParams(init.body as string).get("type")).toBe("standard");
  });

  it("createAccountLink posts account/refresh_url/return_url/type=account_onboarding", async () => {
    fetchMock.mockResolvedValue({ ok: true, json: async () => ({ url: "https://connect.stripe.com/setup/x" }) });
    const result = await createAccountLink({ accountId: "acct_1", refreshUrl: "https://x/r", returnUrl: "https://x/ret" });
    expect(result).toEqual({ url: "https://connect.stripe.com/setup/x" });

    const [, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    const body = new URLSearchParams(init.body as string);
    expect(body.get("account")).toBe("acct_1");
    expect(body.get("refresh_url")).toBe("https://x/r");
    expect(body.get("return_url")).toBe("https://x/ret");
    expect(body.get("type")).toBe("account_onboarding");
  });

  it("retrieveAccount GETs /accounts/{id} and coerces missing flags to false", async () => {
    fetchMock.mockResolvedValue({ ok: true, json: async () => ({ id: "acct_1" }) });
    const result = await retrieveAccount("acct_1");
    expect(result).toEqual({ chargesEnabled: false, detailsSubmitted: false });

    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe("https://api.stripe.com/v1/accounts/acct_1");
    expect(init.method).toBe("GET");
  });

  it("retrieveAccount reports true flags from a fully onboarded account", async () => {
    fetchMock.mockResolvedValue({ ok: true, json: async () => ({ id: "acct_1", charges_enabled: true, details_submitted: true }) });
    const result = await retrieveAccount("acct_1");
    expect(result).toEqual({ chargesEnabled: true, detailsSubmitted: true });
  });

  it("createDepositPaymentIntent sends a Stripe-Account header (direct charge), both payment method types, Idempotency-Key, and omits application_fee_amount when zero", async () => {
    fetchMock.mockResolvedValue({ ok: true, json: async () => ({ id: "pi_1", client_secret: "pi_1_secret_x", status: "requires_payment_method" }) });
    const result = await createDepositPaymentIntent({
      accountId: "acct_1",
      amountCents: 50_000,
      applicationFeeCents: 0,
      idempotencyKey: "dep_c1_p1",
      metadata: { proposalId: "prop1" },
    });
    expect(result).toEqual({ id: "pi_1", clientSecret: "pi_1_secret_x", status: "requires_payment_method" });

    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe("https://api.stripe.com/v1/payment_intents");
    const headers = init.headers as Record<string, string>;
    expect(headers["Stripe-Account"]).toBe("acct_1");
    expect(headers["Idempotency-Key"]).toBe("dep_c1_p1");

    const body = new URLSearchParams(init.body as string);
    expect(body.get("amount")).toBe("50000");
    expect(body.get("currency")).toBe("usd");
    expect(body.getAll("payment_method_types[]")).toEqual(["card", "us_bank_account"]);
    expect(body.has("application_fee_amount")).toBe(false);
    expect(body.get("metadata[proposalId]")).toBe("prop1");
  });

  it("createDepositPaymentIntent includes application_fee_amount when non-zero", async () => {
    fetchMock.mockResolvedValue({ ok: true, json: async () => ({ id: "pi_2", client_secret: "s", status: "requires_payment_method" }) });
    await createDepositPaymentIntent({ accountId: "acct_1", amountCents: 50_000, applicationFeeCents: 750, idempotencyKey: "k", metadata: {} });
    const [, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(new URLSearchParams(init.body as string).get("application_fee_amount")).toBe("750");
  });

  it("retrieveDepositPaymentIntent GETs with the Stripe-Account header and returns the client secret", async () => {
    fetchMock.mockResolvedValue({ ok: true, json: async () => ({ id: "pi_1", client_secret: "pi_1_secret_x", status: "processing" }) });
    const result = await retrieveDepositPaymentIntent("acct_1", "pi_1");
    expect(result).toEqual({ id: "pi_1", clientSecret: "pi_1_secret_x", status: "processing" });
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe("https://api.stripe.com/v1/payment_intents/pi_1");
    expect((init.headers as Record<string, string>)["Stripe-Account"]).toBe("acct_1");
  });

  it("retrieveCharge returns the receipt_url, or null when absent", async () => {
    fetchMock.mockResolvedValue({ ok: true, json: async () => ({ id: "ch_1", receipt_url: "https://pay.stripe.com/receipts/x" }) });
    expect(await retrieveCharge("acct_1", "ch_1")).toEqual({ receiptUrl: "https://pay.stripe.com/receipts/x" });

    fetchMock.mockResolvedValue({ ok: true, json: async () => ({ id: "ch_2" }) });
    expect(await retrieveCharge("acct_1", "ch_2")).toEqual({ receiptUrl: null });
  });

  it("cancelDepositPaymentIntent POSTs to /payment_intents/{id}/cancel with the Stripe-Account header (Finding 4)", async () => {
    fetchMock.mockResolvedValue({ ok: true, json: async () => ({ id: "pi_1", status: "canceled" }) });
    await cancelDepositPaymentIntent("acct_1", "pi_1");

    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe("https://api.stripe.com/v1/payment_intents/pi_1/cancel");
    expect(init.method).toBe("POST");
    expect((init.headers as Record<string, string>)["Stripe-Account"]).toBe("acct_1");
  });

  it("cancelDepositPaymentIntent propagates a non-OK response as an error (caller treats this as best-effort)", async () => {
    fetchMock.mockResolvedValue({ ok: false, status: 400, json: async () => ({ error: { message: "This PaymentIntent could not be canceled." } }) });
    await expect(cancelDepositPaymentIntent("acct_1", "pi_1")).rejects.toThrow("This PaymentIntent could not be canceled.");
  });

  it("throws with Stripe's own error message on a non-OK response", async () => {
    fetchMock.mockResolvedValue({ ok: false, status: 402, json: async () => ({ error: { message: "Your card was declined." } }) });
    await expect(retrieveAccount("acct_1")).rejects.toThrow("Your card was declined.");
  });

  it("throws a generic error on a non-OK response with no parseable body", async () => {
    fetchMock.mockResolvedValue({ ok: false, status: 500, json: async () => { throw new Error("not json"); } });
    await expect(retrieveAccount("acct_1")).rejects.toThrow(/500/);
  });
});
