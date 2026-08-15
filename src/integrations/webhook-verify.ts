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
 *
 * TRUST BOUNDARY WARNING for T049 (deferred here — logged, no behavior
 * change in this task): a valid `verifySignSignature` result proves the
 * CALLBACK BODY was authentically produced by Dropbox Sign at some point —
 * it says nothing about whether the signature request it describes is
 * STILL in that state right now (a stale retry, an out-of-order delivery,
 * or a payload describing a signature request that has since been
 * superseded/voided are all still validly-signed). T049's contract-
 * finalization logic must treat this callback as a "go check" trigger, not
 * as the source of truth for what happened: re-fetch the signature
 * request's current state from the Dropbox Sign API before writing
 * `signature_record`/finalizing `contract`, rather than trusting
 * `is_complete`/`is_declined`/etc. straight out of the callback body.
 */
export function verifySignSignature(params: VerifySignSignatureParams): boolean {
  const { eventHash, eventTime, eventType, apiKey } = params;
  if (!eventHash || !eventTime || !eventType) return false;

  const expected = createHmac("sha256", apiKey).update(eventTime + eventType, "utf8").digest("hex");
  return safeEqual(eventHash, expected);
}

export interface SignWebhookEventIdFields {
  eventHash: string | null | undefined;
  /** `signature_request.signature_request_id` from the callback payload. */
  signatureRequestId: string | null | undefined;
}

/**
 * Derives the `(source, eventId)` dedupe key for a VALIDLY-signed Dropbox
 * Sign event (code review fix round 1, Finding 1). `event_hash` ALONE is
 * NOT a safe dedupe key: it is `HMAC(api_key, event_time + event_type)` (see
 * `verifySignSignature` above) — deterministic on second-granularity time +
 * event type under one API key, so two GENUINE, DIFFERENT signature-request
 * events of the same type landing in the same second produce the IDENTICAL
 * `event_hash`. Deduping on `event_hash` alone would silently drop the
 * second event forever (`ingestWebhookEvent`'s `ON CONFLICT DO NOTHING`
 * would treat it as a replay of the first).
 *
 * Fix: fold in `signature_request.signature_request_id` — Dropbox Sign's
 * own per-request identifier, which differs between two distinct signature
 * requests even when their `event_hash` collides. The combined key is
 * `${event_hash}:${signature_request_id}`. When `signature_request_id` is
 * absent from the payload (should not happen for a real Dropbox Sign
 * callback, but a caller must not assume the shape), this returns `null` —
 * the SAME "never dedupe on an incomplete key" discipline the invalid-
 * signature path already follows (src/db/schema/webhook-events.ts): a null
 * event id is never deduped, so an under-identified event is simply
 * persisted as its own row rather than risking a false collision.
 *
 * Lives here, next to `verifySignSignature`, rather than in
 * src/app/api/webhooks/sign/route.ts: Next's App Router route-module type
 * contract only permits a fixed set of named exports (HTTP method handlers
 * + a few config values) from a `route.ts` file — this is application logic
 * the route calls, not a route export.
 */
export function deriveSignWebhookEventId(fields: SignWebhookEventIdFields): string | null {
  if (!fields.eventHash || !fields.signatureRequestId) {
    return null;
  }
  return `${fields.eventHash}:${fields.signatureRequestId}`;
}

export interface SignEventFields {
  eventHash: string | null;
  eventTime: string | null;
  eventType: string | null;
  /** `signature_request.signature_request_id` — see `deriveSignWebhookEventId`'s docstring for why this is folded into the dedupe key. */
  signatureRequestId: string | null;
}

/**
 * Extracts the fields Dropbox Sign's callback-verification scheme (+ dedupe
 * key, `deriveSignWebhookEventId`) needs from a parsed callback payload,
 * tolerating either a numeric or string `event_time` (Dropbox Sign
 * documents it as a string; being lenient here costs nothing and avoids a
 * spurious verification failure over a JSON-number payload).
 *
 * Lives here, next to `verifySignSignature`/`deriveSignWebhookEventId`,
 * rather than in src/app/api/webhooks/sign/route.ts (which uses it) or
 * src/jobs/signing.ts (T049, which ALSO uses it — re-parsing the same
 * persisted `webhook_events.payload` to get `event_type`/
 * `signature_request_id` when deciding signed vs declined): Next's App
 * Router route-module type contract only permits a fixed set of named
 * exports from a `route.ts` file, and this is application logic two
 * different callers share, not a route export.
 */
export function extractSignEventFields(payload: unknown): SignEventFields {
  const candidate = (payload as { event?: { event_hash?: unknown; event_time?: unknown; event_type?: unknown } })
    .event;
  const eventHash = typeof candidate?.event_hash === "string" ? candidate.event_hash : null;
  const eventTime =
    typeof candidate?.event_time === "string"
      ? candidate.event_time
      : typeof candidate?.event_time === "number"
        ? String(candidate.event_time)
        : null;
  const eventType = typeof candidate?.event_type === "string" ? candidate.event_type : null;

  const signatureRequestCandidate = (
    payload as { signature_request?: { signature_request_id?: unknown } }
  ).signature_request;
  const signatureRequestId =
    typeof signatureRequestCandidate?.signature_request_id === "string"
      ? signatureRequestCandidate.signature_request_id
      : null;

  return { eventHash, eventTime, eventType, signatureRequestId };
}
