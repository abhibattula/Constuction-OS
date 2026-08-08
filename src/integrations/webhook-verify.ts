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
  /** `event.event_hash` from the callback payload — the value being verified, not a header. */
  eventHash: string | null | undefined;
  /** `event.event_time` from the callback payload (Dropbox Sign sends this as a numeric-string Unix timestamp). */
  eventTime: string | null | undefined;
  /** `event.event_type` from the callback payload, e.g. `signature_request_signed`. */
  eventType: string | null | undefined;
  /** The company/account's Dropbox Sign API key (`DROPBOX_SIGN_API_KEY`) — the HMAC key for this scheme. */
  apiKey: string;
}

/**
 * Dropbox Sign (formerly HelloSign) event-callback verification — the REAL
 * scheme (closes the parked Group D minor: T018's skeleton originally
 * implemented a generic raw-body HMAC compared against an
 * `X-Dropbox-Sign-Signature` header, which is NOT how Dropbox Sign actually
 * signs callbacks).
 *
 * Scheme source: Dropbox Sign's API docs, "Event Callback" / callback
 * authenticity verification (developers.hellosign.com — Dropbox Sign kept
 * the HelloSign API surface after the rebrand). There is NO signature
 * header at all: the callback payload carries its own proof inline, as
 * `event.event_hash` — a hex HMAC-SHA256 digest of `event_time + event_type`
 * (the two fields concatenated as strings, no delimiter), keyed by the
 * account's own Dropbox Sign **API key** (not a separate "webhook secret" —
 * Dropbox Sign has no such thing; verifying a callback and calling the API
 * both use the same `DROPBOX_SIGN_API_KEY`). Verifying means recomputing
 * that same HMAC from the payload's own `event_time`/`event_type` and
 * comparing to the payload's own `event_hash` — this function does exactly
 * that; the caller (src/app/api/webhooks/sign/route.ts) is responsible for
 * extracting those three fields from the parsed JSON body first.
 */
export function verifySignSignature(params: VerifySignSignatureParams): boolean {
  const { eventHash, eventTime, eventType, apiKey } = params;
  if (!eventHash || !eventTime || !eventType) return false;

  const expected = createHmac("sha256", apiKey).update(eventTime + eventType, "utf8").digest("hex");
  return safeEqual(eventHash, expected);
}
