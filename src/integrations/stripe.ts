// SERVER-ONLY MODULE: reads STRIPE_SECRET_KEY (a secret) via
// src/lib/env.ts. Under plain Vitest/Node the `server-only` specifier is
// aliased to an empty stub — see vitest.config.ts.
import "server-only";

import { env, hasIntegration } from "@/lib/env";

/**
 * Stripe REST wrapper (T050/T051, research.md D-series: direct charges on a
 * Stripe Connect Standard account — the platform NEVER touches funds,
 * constitution binding). Fetch-based, no `stripe` SDK dependency — same
 * convention src/integrations/{maps,sign}.ts already establish for
 * single-purpose third-party REST coupling in this codebase.
 *
 * Every export throws `StripeUnavailableError` when `STRIPE_SECRET_KEY` is
 * absent (mirrors src/integrations/sign.ts's `SignUnavailableError`
 * pattern) — callers treat that as "render/route the honest
 * not-configured state", never as a crash. Money is NEVER simulated when
 * Stripe is unconfigured (constitution): unlike src/modules/contract/sign.ts's
 * native-fallback signing path, there is no local fallback here at all — see
 * src/modules/payment/pay.ts's docstring.
 */

const API_BASE = "https://api.stripe.com/v1";
const TIMEOUT_MS = 10_000;

/** A non-2xx Stripe API response, carrying the HTTP status and Stripe's own `error.code` so callers can branch on machine-readable outcomes (fix round 1, review finding 4). */
export class StripeRequestError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly stripeCode: string | null,
  ) {
    super(message);
    this.name = "StripeRequestError";
  }
}

export class StripeUnavailableError extends Error {
  constructor(message = "Stripe is not configured (STRIPE_SECRET_KEY absent).") {
    super(message);
    this.name = "StripeUnavailableError";
  }
}

function assertConfigured(): void {
  if (!hasIntegration("stripe")) {
    throw new StripeUnavailableError();
  }
}

function authHeader(): string {
  return `Bearer ${env.STRIPE_SECRET_KEY}`;
}

interface StripeRequestOptions {
  /** Present for every direct-charge call on a connected account (Connect Standard's own funds flow — never the platform's). */
  stripeAccount?: string;
  idempotencyKey?: string;
}

async function stripeRequest<T>(
  path: string,
  body: URLSearchParams | undefined,
  options: StripeRequestOptions = {},
): Promise<T> {
  assertConfigured();

  const headers: Record<string, string> = { Authorization: authHeader() };
  if (body) {
    headers["Content-Type"] = "application/x-www-form-urlencoded";
  }
  if (options.stripeAccount) {
    headers["Stripe-Account"] = options.stripeAccount;
  }
  if (options.idempotencyKey) {
    headers["Idempotency-Key"] = options.idempotencyKey;
  }

  const response = await fetch(`${API_BASE}${path}`, {
    method: body ? "POST" : "GET",
    headers,
    body: body?.toString(),
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });

  const payload = (await response.json().catch(() => null)) as (T & { error?: { message?: string; code?: string } }) | null;
  if (!response.ok) {
    const message = payload?.error?.message ?? `Stripe responded ${response.status}`;
    // Structured (fix round 1, review finding 4): callers need Stripe's
    // machine-readable error code — `idempotency_key_in_use` (HTTP 409,
    // two requests carrying the same in-flight idempotency key) is an
    // ORDINARY concurrency outcome on the deposit path, not a bug, and
    // must be distinguishable from a genuine failure.
    throw new StripeRequestError(`stripeRequest ${path}: ${message}`, response.status, payload?.error?.code ?? null);
  }
  if (payload === null) {
    throw new Error(`stripeRequest ${path}: malformed (non-JSON) Stripe response`);
  }
  return payload;
}

// --- Connect Standard onboarding (T050) -------------------------------------------------

export interface CreateConnectAccountResult {
  accountId: string;
}

/** `POST /v1/accounts` `{type: "standard"}` — one connected account per company, created once. */
export async function createConnectAccount(): Promise<CreateConnectAccountResult> {
  const body = new URLSearchParams();
  body.set("type", "standard");
  const result = await stripeRequest<{ id: string }>("/accounts", body);
  return { accountId: result.id };
}

export interface CreateAccountLinkInput {
  accountId: string;
  refreshUrl: string;
  returnUrl: string;
}

export interface CreateAccountLinkResult {
  url: string;
}

/** `POST /v1/account_links` — a short-lived onboarding URL for `accountId`; `refresh_url` is hit if the link expires mid-flow, `return_url` once onboarding steps are submitted (status still needs a fresh Account retrieve / `account.updated` webhook — an Account Link return does not itself mean `charges_enabled`). */
export async function createAccountLink(input: CreateAccountLinkInput): Promise<CreateAccountLinkResult> {
  const body = new URLSearchParams();
  body.set("account", input.accountId);
  body.set("refresh_url", input.refreshUrl);
  body.set("return_url", input.returnUrl);
  body.set("type", "account_onboarding");
  const result = await stripeRequest<{ url: string }>("/account_links", body);
  return { url: result.url };
}

export interface ConnectAccountStatus {
  chargesEnabled: boolean;
  detailsSubmitted: boolean;
}

/** `GET /v1/accounts/{id}` — the live status Account Links themselves don't carry; called from the settings "refresh status" action and from `account.updated` webhook processing (src/jobs/payments.ts) as the re-fetch-don't-trust-the-callback-body check, same discipline src/integrations/sign.ts's `getSignatureRequestState` documents. */
export async function retrieveAccount(accountId: string): Promise<ConnectAccountStatus> {
  const result = await stripeRequest<{ charges_enabled?: boolean; details_submitted?: boolean }>(
    `/accounts/${encodeURIComponent(accountId)}`,
    undefined,
  );
  return { chargesEnabled: Boolean(result.charges_enabled), detailsSubmitted: Boolean(result.details_submitted) };
}

// --- Deposit PaymentIntents (T051) — direct charge on the connected account -------------

export const PAYMENT_INTENT_METHOD_TYPES = ["card", "us_bank_account"] as const;

export interface CreateDepositPaymentIntentInput {
  /** The company's connected Stripe account (`stripe_account_id`) — every call here is a DIRECT CHARGE (`Stripe-Account` header), never a platform-account charge (constitution: the platform never touches funds). */
  accountId: string;
  amountCents: number;
  /** `application_fee_amount` — the platform's cut, computed by src/modules/payment/deposit.ts's `computeApplicationFeeCents` (0 during the founding cohort). Omitted entirely (not sent as 0) when zero — harmless either way, but keeps the request body honest about what a non-founding-cohort company's request actually looks like. */
  applicationFeeCents: number;
  idempotencyKey: string;
  metadata: Record<string, string>;
}

export interface DepositPaymentIntentResult {
  id: string;
  clientSecret: string;
  status: string;
}

/**
 * `POST /v1/payment_intents` on the connected account (`Stripe-Account`
 * header) — `payment_method_types: [card, us_bank_account]` per T051's
 * binding decision, `Idempotency-Key` set to the caller-supplied key (see
 * src/modules/payment/pay.ts's docstring for why that key is scoped to the
 * specific payment attempt, not the bare contract id).
 */
export async function createDepositPaymentIntent(
  input: CreateDepositPaymentIntentInput,
): Promise<DepositPaymentIntentResult> {
  const body = new URLSearchParams();
  body.set("amount", String(input.amountCents));
  body.set("currency", "usd");
  for (const type of PAYMENT_INTENT_METHOD_TYPES) {
    body.append("payment_method_types[]", type);
  }
  if (input.applicationFeeCents > 0) {
    body.set("application_fee_amount", String(input.applicationFeeCents));
  }
  for (const [key, value] of Object.entries(input.metadata)) {
    body.set(`metadata[${key}]`, value);
  }

  const result = await stripeRequest<{ id: string; client_secret: string; status: string }>(
    "/payment_intents",
    body,
    { stripeAccount: input.accountId, idempotencyKey: input.idempotencyKey },
  );
  return { id: result.id, clientSecret: result.client_secret, status: result.status };
}

/** `GET /v1/payment_intents/{id}` on the connected account — re-fetches `client_secret` for an already-created, still-live PaymentIntent (the idempotent-resume path in src/modules/payment/pay.ts; a PaymentIntent's `client_secret` is returned on retrieve, not only on create). */
export async function retrieveDepositPaymentIntent(accountId: string, paymentIntentId: string): Promise<DepositPaymentIntentResult> {
  const result = await stripeRequest<{ id: string; client_secret: string; status: string }>(
    `/payment_intents/${encodeURIComponent(paymentIntentId)}`,
    undefined,
    { stripeAccount: accountId },
  );
  return { id: result.id, clientSecret: result.client_secret, status: result.status };
}

/** `GET /v1/charges/{id}` on the connected account — a `payment_intent.succeeded` event's `data.object.latest_charge` is only a charge ID; the hosted receipt page URL (`charge.receipt_url`) requires this follow-up call (src/jobs/payments.ts). Best-effort from the caller's perspective — a failure here must never block recording the payment as succeeded (the status transition is the money-critical fact; the receipt link is a convenience). */
export async function retrieveCharge(accountId: string, chargeId: string): Promise<{ receiptUrl: string | null }> {
  const result = await stripeRequest<{ receipt_url?: string | null }>(`/charges/${encodeURIComponent(chargeId)}`, undefined, {
    stripeAccount: accountId,
  });
  return { receiptUrl: result.receipt_url ?? null };
}

/**
 * `POST /v1/payment_intents/{id}/cancel` on the connected account — closes
 * a SUPERSEDED failed attempt's PaymentIntent when a retry creates a new
 * one (code review fix round 1, Finding 4). Without this, a `failed`
 * PaymentIntent stays confirmable (Stripe does not auto-cancel a
 * `requires_payment_method` intent), so a stale browser tab still showing
 * the OLD Payment Element could confirm it after a fresh retry's NEW intent
 * has already been confirmed — two live, confirmable intents for the same
 * deposit. Callers (src/modules/payment/pay.ts) treat this as best-effort:
 * a cancel failure (e.g. the intent already moved to a state Stripe refuses
 * to cancel from) is logged and swallowed, never blocking the retry itself.
 */
export async function cancelDepositPaymentIntent(accountId: string, paymentIntentId: string): Promise<void> {
  await stripeRequest<{ id: string }>(`/payment_intents/${encodeURIComponent(paymentIntentId)}/cancel`, new URLSearchParams(), {
    stripeAccount: accountId,
  });
}
