/**
 * Dropbox Sign webhook intake (contracts/api.md): verify signature ->
 * persist raw payload -> enqueue `webhook/sign.received` -> 200 fast.
 * Public route (src/middleware.ts's PUBLIC_ROUTES) — Dropbox Sign
 * authenticates via the `X-Dropbox-Sign-Signature` header, not a Clerk
 * session.
 *
 * Gated on `DROPBOX_SIGN_WEBHOOK_SECRET` specifically (not the broader
 * `hasIntegration("dropboxSign")`, which only requires the API key + client
 * id needed to CALL the Dropbox Sign API — a distinct capability from
 * verifying ITS webhooks). Contract finalization lands with the e-sign
 * module (a later task, BD-gated per contracts/api.md); this skeleton's
 * job is durable, replay-safe intake only.
 */
import { NextResponse } from "next/server";
import { inngest } from "@/jobs/client";
import { WEBHOOK_EVENTS } from "@/jobs/events";
import { env } from "@/lib/env";
import { captureError } from "@/lib/observability";
import { verifySignSignature } from "@/integrations/webhook-verify";
import { ingestWebhookEvent, markWebhookEventEnqueued } from "@/modules/webhooks";

export async function POST(request: Request): Promise<Response> {
  if (!env.DROPBOX_SIGN_WEBHOOK_SECRET) {
    return NextResponse.json({ error: "sign integration not configured" }, { status: 503 });
  }

  const rawBody = await request.text();
  const signatureValid = verifySignSignature({
    rawBody,
    signature: request.headers.get("x-dropbox-sign-signature"),
    secret: env.DROPBOX_SIGN_WEBHOOK_SECRET,
  });

  let payload: unknown;
  let eventId: string | null = null;
  try {
    payload = JSON.parse(rawBody);
    const candidate = (payload as { event?: { event_hash?: unknown; event_time?: unknown } }).event;
    eventId = typeof candidate?.event_hash === "string" ? candidate.event_hash : null;
  } catch {
    payload = { raw: rawBody };
  }

  if (!signatureValid) {
    // NEVER dedupe on the extracted id here — a misconfigured/rotated
    // secret window must not poison the (source, eventId) slot a later,
    // correctly-signed retry of this same event needs (see
    // src/db/schema/webhook-events.ts).
    await ingestWebhookEvent({ source: "sign", eventId: null, payload, signatureValid: false }).catch(
      (error: unknown) => captureError(error, { source: "sign", stage: "persist-invalid" }),
    );
    return NextResponse.json({ error: "invalid signature" }, { status: 400 });
  }

  const { id, alreadyEnqueued } = await ingestWebhookEvent({
    source: "sign",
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
      await inngest.send({ name: WEBHOOK_EVENTS.signReceived, data: { webhookEventId: id } });
      await markWebhookEventEnqueued(id);
    } catch (error) {
      captureError(error, { source: "sign", stage: "enqueue", webhookEventId: id });
      return NextResponse.json({ error: "failed to enqueue" }, { status: 502 });
    }
  }

  return NextResponse.json({ ok: true }, { status: 200 });
}
