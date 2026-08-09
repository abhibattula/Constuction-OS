/**
 * Dropbox Sign webhook intake (contracts/api.md): verify signature ->
 * persist raw payload -> enqueue `webhook/sign.received` -> 200 fast.
 * Public route (src/middleware.ts's PUBLIC_ROUTES).
 *
 * Dropbox Sign's REAL callback-verification scheme has no signature header
 * at all (T085/group-J-brief.md binding decision 2 — closes the parked
 * Group D minor): the payload carries its own proof inline as
 * `event.event_hash`, verified by recomputing HMAC-SHA256(api_key,
 * event_time + event_type) — see src/integrations/webhook-verify.ts's
 * `verifySignSignature` docstring for the scheme source. This route
 * therefore extracts `event_hash`/`event_time`/`event_type` from the parsed
 * body BEFORE verifying (there is nothing to read off `request.headers`),
 * and is gated on `DROPBOX_SIGN_API_KEY` specifically — the same key that
 * verifies a callback also calls the Dropbox Sign API; there is no separate
 * "webhook secret" concept for this provider (the old
 * `DROPBOX_SIGN_WEBHOOK_SECRET` variable this route previously gated on has
 * been removed — see src/lib/env.ts).
 *
 * Contract finalization lands with the e-sign module (T049, a later task);
 * this route's job is durable, replay-safe intake only.
 */
import { NextResponse } from "next/server";
import { inngest } from "@/jobs/client";
import { WEBHOOK_EVENTS } from "@/jobs/events";
import { env } from "@/lib/env";
import { captureError } from "@/lib/observability";
import { deriveSignWebhookEventId, verifySignSignature } from "@/integrations/webhook-verify";
import { ingestWebhookEvent, markWebhookEventEnqueued } from "@/modules/webhooks";

interface SignEventFields {
  eventHash: string | null;
  eventTime: string | null;
  eventType: string | null;
  /** `signature_request.signature_request_id` — see `deriveSignWebhookEventId`'s docstring for why this is folded into the dedupe key. */
  signatureRequestId: string | null;
}

/** Extracts the fields the real verification scheme (+ dedupe key, see below) needs, tolerating either a numeric or string `event_time` (Dropbox Sign documents it as a string; being lenient here costs nothing and avoids a spurious verification failure over a JSON-number payload). */
function extractSignEventFields(payload: unknown): SignEventFields {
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

export async function POST(request: Request): Promise<Response> {
  if (!env.DROPBOX_SIGN_API_KEY) {
    return NextResponse.json({ error: "sign integration not configured" }, { status: 503 });
  }

  const rawBody = await request.text();

  let payload: unknown;
  let fields: SignEventFields = { eventHash: null, eventTime: null, eventType: null, signatureRequestId: null };
  try {
    payload = JSON.parse(rawBody);
    fields = extractSignEventFields(payload);
  } catch {
    payload = { raw: rawBody };
  }

  const signatureValid = verifySignSignature({
    eventHash: fields.eventHash,
    eventTime: fields.eventTime,
    eventType: fields.eventType,
    apiKey: env.DROPBOX_SIGN_API_KEY,
  });

  if (!signatureValid) {
    // NEVER dedupe on the extracted id here — a misconfigured API key (or a
    // key rotation window) must not poison the (source, eventId) slot a
    // later, correctly-signed retry of this same event needs (see
    // src/db/schema/webhook-events.ts).
    await ingestWebhookEvent({ source: "sign", eventId: null, payload, signatureValid: false }).catch(
      (error: unknown) => captureError(error, { source: "sign", stage: "persist-invalid" }),
    );
    return NextResponse.json({ error: "invalid signature" }, { status: 400 });
  }

  const { id, alreadyEnqueued } = await ingestWebhookEvent({
    source: "sign",
    eventId: deriveSignWebhookEventId(fields),
    payload,
    signatureValid: true,
  });

  if (!alreadyEnqueued) {
    // "Persisted" is not "enqueued": a row that exists here but was never
    // successfully handed to Inngest (this call, or a crashed prior one)
    // must not be treated as done. On failure, respond non-2xx so the
    // provider retries — `enqueued_at` stays null, so the retry re-attempts
    // the enqueue instead of hitting a false "duplicate, skip it".
    try {
      await inngest.send({ name: WEBHOOK_EVENTS.signReceived, data: { webhookEventId: id } });
      await markWebhookEventEnqueued(id);
    } catch (error) {
      captureError(error, { source: "sign", stage: "enqueue", webhookEventId: id });
      return NextResponse.json({ error: "failed to enqueue" }, { status: 502 });
    }
  }

  return NextResponse.json({ ok: true }, { status: 200 });
}
