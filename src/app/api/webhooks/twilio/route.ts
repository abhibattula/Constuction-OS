/**
 * Twilio webhook intake (contracts/api.md): verify signature -> persist
 * raw payload -> enqueue `webhook/twilio.received` -> 200 fast. Public
 * route (src/middleware.ts's PUBLIC_ROUTES) — Twilio authenticates via the
 * `X-Twilio-Signature` header, not a Clerk session.
 *
 * Twilio posts `application/x-www-form-urlencoded`; inbound SMS threading
 * and STOP/opt-out handling land with the messaging module (a later task)
 * — this skeleton's job is durable, replay-safe intake only.
 */
import { NextResponse } from "next/server";
import { inngest } from "@/jobs/client";
import { WEBHOOK_EVENTS } from "@/jobs/events";
import { env } from "@/lib/env";
import { captureError } from "@/lib/observability";
import { verifyTwilioSignature } from "@/integrations/webhook-verify";
import { ingestWebhookEvent, markWebhookEventEnqueued } from "@/modules/webhooks";

export async function POST(request: Request): Promise<Response> {
  if (!env.TWILIO_AUTH_TOKEN) {
    return NextResponse.json({ error: "twilio integration not configured" }, { status: 503 });
  }

  const rawBody = await request.text();
  const signatureValid = verifyTwilioSignature({
    url: request.url,
    rawBody,
    signature: request.headers.get("x-twilio-signature"),
    authToken: env.TWILIO_AUTH_TOKEN,
  });

  const params = new URLSearchParams(rawBody);
  const payload = Object.fromEntries(params.entries());
  const eventId = params.get("MessageSid") ?? params.get("SmsSid") ?? params.get("CallSid") ?? null;

  if (!signatureValid) {
    // NEVER dedupe on the extracted id here — a misconfigured/rotated
    // secret window must not poison the (source, eventId) slot a later,
    // correctly-signed retry of this same event needs (see
    // src/db/schema/webhook-events.ts).
    await ingestWebhookEvent({ source: "twilio", eventId: null, payload, signatureValid: false }).catch(
      (error: unknown) => captureError(error, { source: "twilio", stage: "persist-invalid" }),
    );
    return NextResponse.json({ error: "invalid signature" }, { status: 400 });
  }

  const { id, alreadyEnqueued } = await ingestWebhookEvent({
    source: "twilio",
    eventId,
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
      await inngest.send({ name: WEBHOOK_EVENTS.twilioReceived, data: { webhookEventId: id } });
      await markWebhookEventEnqueued(id);
    } catch (error) {
      captureError(error, { source: "twilio", stage: "enqueue", webhookEventId: id });
      return NextResponse.json({ error: "failed to enqueue" }, { status: 502 });
    }
  }

  return NextResponse.json({ ok: true }, { status: 200 });
}
