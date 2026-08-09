/**
 * Stripe webhook intake (contracts/api.md): verify signature -> persist
 * raw payload -> enqueue `webhook/stripe.received` -> 200 fast. Public
 * route (src/middleware.ts's PUBLIC_ROUTES) — Stripe authenticates via the
 * `Stripe-Signature` header, not a Clerk session.
 *
 * DUAL-SECRET VERIFICATION (code review fix round 1, Finding 3): Stripe
 * signs two DIFFERENT event families with two DIFFERENT secrets, both of
 * which can be configured to POST to this SAME route —
 *   - platform account events (`STRIPE_WEBHOOK_SECRET`): today, nothing
 *     this app itself triggers lands here (no platform-level charges — the
 *     platform never touches funds), but Stripe's dashboard-configured
 *     endpoint can still receive platform-scoped events.
 *   - Connect application events (`STRIPE_CONNECT_WEBHOOK_SECRET`): every
 *     direct-charge deposit PaymentIntent event
 *     (payment_intent.{succeeded,processing,payment_failed},
 *     charge.refunded) and every `account.updated` Connect status event —
 *     i.e. EVERY event src/jobs/payments.ts actually processes — is signed
 *     with this secret, not the platform one, because a direct charge lives
 *     on the CONNECTED account.
 * Verifying against `STRIPE_WEBHOOK_SECRET` alone (as this route
 * previously did) means every production payment event fails signature
 * verification and 400s — this app would silently never learn a deposit
 * succeeded. Tries the platform secret first, then the Connect secret;
 * whichever validates is recorded on the persisted row
 * (`webhook_events.verified_secret`) for observability. `hasIntegration`-
 * style: the route 503s only when NEITHER secret is configured (fully
 * unconfigured), same zero-env-boot posture as everywhere else.
 *
 * Handled events land with the payment module; this route's job is
 * durable, replay-safe intake only.
 */
import { NextResponse } from "next/server";
import { inngest } from "@/jobs/client";
import { WEBHOOK_EVENTS } from "@/jobs/events";
import { env } from "@/lib/env";
import { captureError } from "@/lib/observability";
import { verifyStripeSignature } from "@/integrations/webhook-verify";
import { ingestWebhookEvent, markWebhookEventEnqueued } from "@/modules/webhooks";

export async function POST(request: Request): Promise<Response> {
  if (!env.STRIPE_WEBHOOK_SECRET && !env.STRIPE_CONNECT_WEBHOOK_SECRET) {
    return NextResponse.json({ error: "stripe integration not configured" }, { status: 503 });
  }

  const rawBody = await request.text();
  const header = request.headers.get("stripe-signature");

  let verifiedSecret: "platform" | "connect" | null = null;
  if (env.STRIPE_WEBHOOK_SECRET && verifyStripeSignature({ rawBody, header, secret: env.STRIPE_WEBHOOK_SECRET })) {
    verifiedSecret = "platform";
  } else if (env.STRIPE_CONNECT_WEBHOOK_SECRET && verifyStripeSignature({ rawBody, header, secret: env.STRIPE_CONNECT_WEBHOOK_SECRET })) {
    verifiedSecret = "connect";
  }
  const signatureValid = verifiedSecret !== null;

  let payload: unknown;
  let eventId: string | null = null;
  try {
    payload = JSON.parse(rawBody);
    eventId = typeof (payload as { id?: unknown }).id === "string" ? (payload as { id: string }).id : null;
  } catch {
    payload = { raw: rawBody };
  }

  if (!signatureValid) {
    // NEVER dedupe on the extracted id here — a misconfigured/rotated
    // secret window must not poison the (source, eventId) slot a later,
    // correctly-signed retry of this same event needs (see
    // src/db/schema/webhook-events.ts).
    await ingestWebhookEvent({ source: "stripe", eventId: null, payload, signatureValid: false }).catch(
      (error: unknown) => captureError(error, { source: "stripe", stage: "persist-invalid" }),
    );
    return NextResponse.json({ error: "invalid signature" }, { status: 400 });
  }

  const { id, alreadyEnqueued } = await ingestWebhookEvent({
    source: "stripe",
    eventId,
    payload,
    signatureValid: true,
    verifiedSecret,
  });

  if (!alreadyEnqueued) {
    // "Persisted" is not "enqueued": a row that exists here but was never
    // successfully handed to Inngest (this call, or a crashed prior one)
    // must not be treated as done. On failure, respond non-2xx so the
    // provider retries — `enqueued_at` stays null, so the retry re-attempts
    // the enqueue instead of hitting a false "duplicate, skip it".
    try {
      await inngest.send({ name: WEBHOOK_EVENTS.stripeReceived, data: { webhookEventId: id } });
      await markWebhookEventEnqueued(id);
    } catch (error) {
      captureError(error, { source: "stripe", stage: "enqueue", webhookEventId: id });
      return NextResponse.json({ error: "failed to enqueue" }, { status: 502 });
    }
  }

  return NextResponse.json({ ok: true }, { status: 200 });
}
