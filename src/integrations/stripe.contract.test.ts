/**
 * Stripe contract tests (T084). Unlike T085's Dropbox Sign counterpart,
 * `verifyStripeSignature` already implements Stripe's real webhook-signing
 * scheme correctly (`t=<unix seconds>,v1=<hex hmac-sha256 of "t.rawBody">` —
 * see src/integrations/webhook-verify.test.ts's "matches Stripe's own
 * documented example"-style coverage there), so this file needs no
 * companion rework commit: it is written straight to green against
 * REALISTIC Stripe Event object shapes (not the bare `{id: "evt_1"}` stub
 * the route's own unit test uses), proving the verifier + the EXISTING
 * intake module (src/modules/webhooks, real Postgres via pglite)
 * classify/dedupe/enqueue them correctly end to end — no live Stripe
 * sandbox is reachable with zero env vars, so these are locally-signed
 * fixtures shaped exactly like Stripe's real payloads (group-J-brief.md
 * binding decision 2 explicitly sanctions this construction).
 *
 * Covers the three event families group-J-brief.md/T084 name:
 *   - payment_intent.succeeded (card)
 *   - payment_intent.payment_failed, INCLUDING the ACH-style delayed
 *     failure: a `payment_intent.processing` event (the ACH debit was
 *     initiated) followed, days later in provider time, by a
 *     `payment_intent.payment_failed` event for the SAME PaymentIntent
 *     (the ACH debit bounced) — two distinct webhook deliveries that must
 *     both persist/dedupe independently by their own event ids.
 *   - charge.refunded
 */
import { createHmac } from "node:crypto";
import { inArray } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { withoutTenant } from "@/db/tenancy";
import { webhookEvent } from "@/db/schema/webhook-events";
import { ingestWebhookEvent, isWebhookEventEnqueued, markWebhookEventEnqueued } from "@/modules/webhooks";
import { createTestDb, type TestDb } from "@/test/db";
import { verifyStripeSignature } from "./webhook-verify";

const SECRET = "whsec_stripe_contract_test";

function signedHeader(timestamp: number, rawBody: string, secret = SECRET): string {
  const v1 = createHmac("sha256", secret).update(`${timestamp}.${rawBody}`).digest("hex");
  return `t=${timestamp},v1=${v1}`;
}

/** A realistic Stripe `payment_intent.succeeded` event — a card deposit. */
function paymentIntentSucceededFixture(eventId: string, paymentIntentId: string) {
  return {
    id: eventId,
    object: "event",
    api_version: "2024-06-20",
    created: 1_700_000_000,
    type: "payment_intent.succeeded",
    livemode: false,
    pending_webhooks: 1,
    data: {
      object: {
        id: paymentIntentId,
        object: "payment_intent",
        amount: 229_168,
        currency: "usd",
        status: "succeeded",
        payment_method_types: ["card"],
        application_fee_amount: 0,
        latest_charge: "ch_contract_test_1",
      },
    },
  };
}

/** A realistic Stripe `payment_intent.processing` event — an ACH debit was just initiated (settles asynchronously over days). */
function paymentIntentProcessingAchFixture(eventId: string, paymentIntentId: string) {
  return {
    id: eventId,
    object: "event",
    api_version: "2024-06-20",
    created: 1_700_100_000,
    type: "payment_intent.processing",
    livemode: false,
    pending_webhooks: 1,
    data: {
      object: {
        id: paymentIntentId,
        object: "payment_intent",
        amount: 229_168,
        currency: "usd",
        status: "processing",
        payment_method_types: ["us_bank_account"],
        application_fee_amount: 0,
      },
    },
  };
}

/** The SAME PaymentIntent's ACH debit bouncing days later — a delayed failure, distinct event id, still `payment_method_types: ["us_bank_account"]`. */
function paymentIntentPaymentFailedAchFixture(eventId: string, paymentIntentId: string) {
  return {
    id: eventId,
    object: "event",
    api_version: "2024-06-20",
    created: 1_700_400_000, // days after the "processing" event above
    type: "payment_intent.payment_failed",
    livemode: false,
    pending_webhooks: 1,
    data: {
      object: {
        id: paymentIntentId,
        object: "payment_intent",
        amount: 229_168,
        currency: "usd",
        status: "requires_payment_method",
        payment_method_types: ["us_bank_account"],
        last_payment_error: {
          code: "bank_account_unusable",
          message: "Your bank account could not be used for this payment.",
          payment_method: { type: "us_bank_account" },
        },
      },
    },
  };
}

/** A realistic Stripe `charge.refunded` event. */
function chargeRefundedFixture(eventId: string, chargeId: string, paymentIntentId: string) {
  return {
    id: eventId,
    object: "event",
    api_version: "2024-06-20",
    created: 1_700_500_000,
    type: "charge.refunded",
    livemode: false,
    pending_webhooks: 1,
    data: {
      object: {
        id: chargeId,
        object: "charge",
        amount: 229_168,
        amount_refunded: 229_168,
        currency: "usd",
        refunded: true,
        payment_intent: paymentIntentId,
      },
    },
  };
}

let testDb: TestDb;

beforeAll(async () => {
  testDb = await createTestDb();
}, 60_000);

afterAll(async () => {
  await testDb.close();
});

describe("verifyStripeSignature against realistic payment_intent/charge event shapes", () => {
  it("verifies a signed payment_intent.succeeded payload", () => {
    const fixture = paymentIntentSucceededFixture("evt_pi_succeeded_1", "pi_contract_test_1");
    const rawBody = JSON.stringify(fixture);
    const timestamp = fixture.created;
    const header = signedHeader(timestamp, rawBody);
    expect(verifyStripeSignature({ rawBody, header, secret: SECRET, now: () => timestamp * 1000 })).toBe(true);
  });

  it("verifies signed payment_intent.processing and payment_intent.payment_failed payloads for an ACH delayed failure", () => {
    const processing = paymentIntentProcessingAchFixture("evt_pi_processing_1", "pi_contract_test_ach");
    const processingRawBody = JSON.stringify(processing);
    expect(
      verifyStripeSignature({
        rawBody: processingRawBody,
        header: signedHeader(processing.created, processingRawBody),
        secret: SECRET,
        now: () => processing.created * 1000,
      }),
    ).toBe(true);

    const failed = paymentIntentPaymentFailedAchFixture("evt_pi_failed_1", "pi_contract_test_ach");
    const failedRawBody = JSON.stringify(failed);
    expect(
      verifyStripeSignature({
        rawBody: failedRawBody,
        header: signedHeader(failed.created, failedRawBody),
        secret: SECRET,
        now: () => failed.created * 1000,
      }),
    ).toBe(true);

    // Same PaymentIntent, two DISTINCT events — proves the fixtures model a
    // lifecycle, not a single event replayed.
    expect(processing.data.object.id).toBe(failed.data.object.id);
    expect(processing.id).not.toBe(failed.id);
  });

  it("verifies a signed charge.refunded payload", () => {
    const fixture = chargeRefundedFixture("evt_charge_refunded_1", "ch_contract_test_1", "pi_contract_test_1");
    const rawBody = JSON.stringify(fixture);
    expect(
      verifyStripeSignature({
        rawBody,
        header: signedHeader(fixture.created, rawBody),
        secret: SECRET,
        now: () => fixture.created * 1000,
      }),
    ).toBe(true);
  });

  it("rejects a tampered amount even with an otherwise-valid signature header", () => {
    const fixture = paymentIntentSucceededFixture("evt_pi_tampered", "pi_contract_test_tampered");
    const rawBody = JSON.stringify(fixture);
    const header = signedHeader(fixture.created, rawBody);
    const tamperedBody = JSON.stringify({ ...fixture, data: { object: { ...fixture.data.object, amount: 1 } } });
    expect(verifyStripeSignature({ rawBody: tamperedBody, header, secret: SECRET, now: () => fixture.created * 1000 })).toBe(
      false,
    );
  });
});

describe("intake module: classify/dedupe/enqueue realistic Stripe event fixtures (pglite)", () => {
  it("persists payment_intent.succeeded, deduped by event id on a provider retry", async () => {
    const fixture = paymentIntentSucceededFixture("evt_intake_succeeded_1", "pi_intake_1");
    const first = await ingestWebhookEvent(
      { source: "stripe", eventId: fixture.id, payload: fixture, signatureValid: true },
      testDb.db,
    );
    expect(first.alreadyEnqueued).toBe(false);
    await markWebhookEventEnqueued(first.id, testDb.db);

    // Stripe retries the SAME event id on a delivery failure/timeout —
    // dedupes to the same row and is already enqueued.
    const retry = await ingestWebhookEvent(
      { source: "stripe", eventId: fixture.id, payload: fixture, signatureValid: true },
      testDb.db,
    );
    expect(retry.id).toBe(first.id);
    expect(retry.alreadyEnqueued).toBe(true);
    expect(await isWebhookEventEnqueued(first.id, testDb.db)).toBe(true);
  });

  it("persists the ACH processing -> payment_failed lifecycle as two independently-dedupable rows sharing one payment_intent id", async () => {
    const paymentIntentId = "pi_intake_ach_1";
    const processing = paymentIntentProcessingAchFixture("evt_intake_processing_1", paymentIntentId);
    const failed = paymentIntentPaymentFailedAchFixture("evt_intake_failed_1", paymentIntentId);

    const processingResult = await ingestWebhookEvent(
      { source: "stripe", eventId: processing.id, payload: processing, signatureValid: true },
      testDb.db,
    );
    const failedResult = await ingestWebhookEvent(
      { source: "stripe", eventId: failed.id, payload: failed, signatureValid: true },
      testDb.db,
    );

    expect(processingResult.id).not.toBe(failedResult.id); // distinct rows...
    expect(processingResult.alreadyEnqueued).toBe(false);
    expect(failedResult.alreadyEnqueued).toBe(false);

    // ...both readable back as two rows, and both payloads still reference
    // the same underlying PaymentIntent id (webhook_events is not a tenant
    // table — src/db/schema/webhook-events.ts — so this reads via the
    // sanctioned withoutTenant escape hatch, same as ingestWebhookEvent
    // itself does internally).
    const rows = await withoutTenant(
      (tx) =>
        tx
          .select({ eventId: webhookEvent.eventId, payload: webhookEvent.payload })
          .from(webhookEvent)
          .where(inArray(webhookEvent.eventId, [processing.id, failed.id])),
      testDb.db,
    );
    expect(rows).toHaveLength(2);
    for (const row of rows) {
      const payload = row.payload as { data: { object: { id: string } } };
      expect(payload.data.object.id).toBe(paymentIntentId);
    }
  });

  it("persists charge.refunded independently of the payment_intent events for the same underlying charge", async () => {
    const fixture = chargeRefundedFixture("evt_intake_refunded_1", "ch_intake_1", "pi_intake_refund_source");
    const result = await ingestWebhookEvent(
      { source: "stripe", eventId: fixture.id, payload: fixture, signatureValid: true },
      testDb.db,
    );
    expect(result.alreadyEnqueued).toBe(false);
  });

  it("an invalid-signature attempt is persisted with eventId:null (mirrors the route's own convention) and never blocks a later valid delivery of the same event id", async () => {
    const fixture = paymentIntentSucceededFixture("evt_intake_shared", "pi_intake_shared");

    const invalidResult = await ingestWebhookEvent(
      { source: "stripe", eventId: null, payload: { tampered: true }, signatureValid: false },
      testDb.db,
    );

    const validResult = await ingestWebhookEvent(
      { source: "stripe", eventId: fixture.id, payload: fixture, signatureValid: true },
      testDb.db,
    );
    expect(validResult.id).not.toBe(invalidResult.id);
    expect(validResult.alreadyEnqueued).toBe(false);
  });
});
