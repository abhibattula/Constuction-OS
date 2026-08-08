/**
 * Stripe webhook intake (contracts/api.md): verify signature -> persist
 * raw payload -> enqueue `webhook/stripe.received` -> 200 fast. Public
 * route (src/middleware.ts's PUBLIC_ROUTES) — Stripe authenticates via the
 * `Stripe-Signature` header, not a Clerk session.
 *
 * Handled events land with the payment module (a later task); this
 * skeleton's job is durable, replay-safe intake only.
 */
import { NextResponse } from "next/server";
import { inngest } from "@/jobs/client";
import { WEBHOOK_EVENTS } from "@/jobs/events";
import { env } from "@/lib/env";
import { captureError } from "@/lib/observability";
import { verifyStripeSignature } from "@/integrations/webhook-verify";
import { ingestWebhookEvent } from "@/modules/webhooks";

export async function POST(request: Request): Promise<Response> {
  if (!env.STRIPE_WEBHOOK_SECRET) {
    return NextResponse.json({ error: "stripe integration not configured" }, { status: 503 });
  }

  const rawBody = await request.text();
  const signatureValid = verifyStripeSignature({
    rawBody,
    header: request.headers.get("stripe-signature"),
    secret: env.STRIPE_WEBHOOK_SECRET,
  });

  let payload: unknown;
  let eventId: string | null = null;
  try {
    payload = JSON.parse(rawBody);
    eventId = typeof (payload as { id?: unknown }).id === "string" ? (payload as { id: string }).id : null;
  } catch {
    payload = { raw: rawBody };
  }

  if (!signatureValid) {
    await ingestWebhookEvent({ source: "stripe", eventId, payload, signatureValid: false }).catch(
      (error: unknown) => captureError(error, { source: "stripe", stage: "persist-invalid" }),
    );
    return NextResponse.json({ error: "invalid signature" }, { status: 400 });
  }

  const { id, duplicate } = await ingestWebhookEvent({
    source: "stripe",
    eventId,
    payload,
    signatureValid: true,
  });

  if (!duplicate) {
    await inngest.send({ name: WEBHOOK_EVENTS.stripeReceived, data: { webhookEventId: id } });
  }

  return NextResponse.json({ ok: true }, { status: 200 });
}
