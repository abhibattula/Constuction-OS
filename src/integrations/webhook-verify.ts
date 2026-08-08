// Pure signature-verification helpers for the webhook skeletons
// (src/app/api/webhooks/{stripe,twilio,sign}/route.ts). No network, no
// database — every function here is a deterministic function of its
// inputs, which is what makes them independently unit-testable against
// computed HMACs (and, for Stripe, a documented worked example) without
// needing a live sandbox.
import { createHmac, timingSafeEqual } from "node:crypto";

/** Constant-time string comparison — avoids leaking timing info about how much of a signature matched. */
function safeEqual(a: string, b: string): boolean {
  const bufA = Buffer.from(a, "utf8");
  const bufB = Buffer.from(b, "utf8");
  if (bufA.length !== bufB.length) return false;
  return timingSafeEqual(bufA, bufB);
}

export interface VerifyStripeSignatureParams {
  /** The exact raw request body bytes/string — never a re-serialized/parsed copy. */
  rawBody: string;
  /** The `Stripe-Signature` header value, e.g. `t=169...,v1=abc...`. */
  header: string | null;
  secret: string;
  /** Reject signatures older than this many seconds (replay protection). Defaults to 300s, matching Stripe's own SDKs. */
  toleranceSeconds?: number;
  /** Injectable for tests; defaults to the real clock. */
  now?: () => number;
}

/**
 * Stripe's webhook signature scheme: `Stripe-Signature: t=<unix seconds>,
 * v1=<hex hmac-sha256 of "t.rawBody">[,v1=...]`. Multiple `v1` values occur
 * during secret rotation — any match is accepted.
 */
export function verifyStripeSignature(params: VerifyStripeSignatureParams): boolean {
  const { rawBody, header, secret, toleranceSeconds = 300, now = Date.now } = params;
  if (!header) return false;

  // Header shape: `t=<unix seconds>,v1=<hex>[,v1=<hex>...]` — split into
  // key/value pairs, keeping every `v1` (secret rotation sends more than
  // one) while `t` is a single required timestamp.
  const pairs = header
    .split(",")
    .map((kv) => kv.trim().split("=", 2))
    .filter((kv): kv is [string, string] => kv.length === 2 && kv[1].length > 0);

  const timestamp = pairs.find(([key]) => key === "t")?.[1];
  const v1Signatures = pairs.filter(([key]) => key === "v1").map(([, value]) => value);

  if (!timestamp || v1Signatures.length === 0) return false;

  const timestampSeconds = Number(timestamp);
  if (!Number.isFinite(timestampSeconds)) return false;
  if (Math.abs(now() / 1000 - timestampSeconds) > toleranceSeconds) return false;

  const expected = createHmac("sha256", secret).update(`${timestamp}.${rawBody}`).digest("hex");
  return v1Signatures.some((sig) => safeEqual(sig, expected));
}

export interface VerifyTwilioSignatureParams {
  /** The exact URL Twilio POSTed to, including protocol/host/query string. */
  url: string;
  /** The raw `application/x-www-form-urlencoded` request body. */
  rawBody: string;
  signature: string | null;
  authToken: string;
}

/**
 * Twilio's request-validation algorithm (unchanged since Twilio's initial
 * release): sort POST parameters alphabetically by name, concatenate each
 * name+value directly onto the full request URL (no delimiters), HMAC-SHA1
 * with the Auth Token, base64-encode, compare to `X-Twilio-Signature`.
 */
export function verifyTwilioSignature(params: VerifyTwilioSignatureParams): boolean {
  const { url, rawBody, signature, authToken } = params;
  if (!signature) return false;

  const searchParams = new URLSearchParams(rawBody);
  const sortedEntries = [...searchParams.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  const data = sortedEntries.reduce((acc, [key, value]) => acc + key + value, url);

  const expected = createHmac("sha1", authToken).update(data, "utf8").digest("base64");
  return safeEqual(signature, expected);
}

export interface VerifySignSignatureParams {
  /** The exact raw request body bytes/string. */
  rawBody: string;
  signature: string | null;
  secret: string;
}

/**
 * Dropbox Sign webhook verification: hex HMAC-SHA256 of the raw request
 * body, keyed by `DROPBOX_SIGN_WEBHOOK_SECRET`, compared against the
 * `X-Dropbox-Sign-Signature` header. This is a skeleton-stage convention
 * (a standard raw-body HMAC, the same shape Stripe/most webhook providers
 * use) — confirm against Dropbox Sign's actual event-callback signing
 * scheme when the live integration lands (BD-gated, contracts/api.md).
 */
export function verifySignSignature(params: VerifySignSignatureParams): boolean {
  const { rawBody, signature, secret } = params;
  if (!signature) return false;

  const expected = createHmac("sha256", secret).update(rawBody, "utf8").digest("hex");
  return safeEqual(signature, expected);
}
