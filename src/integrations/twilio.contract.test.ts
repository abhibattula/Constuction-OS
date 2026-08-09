/**
 * Twilio contract tests (T086). No live Twilio sandbox is reachable with
 * zero env vars, so — same construction group-J-brief.md sanctions for
 * src/integrations/stripe.contract.test.ts — these are locally-signed
 * fixtures shaped exactly like Twilio's REAL webhook payloads (form-
 * encoded, every field a real inbound-SMS/status-callback request carries,
 * not the minimal 3-4 field shapes src/integrations/webhook-verify.test.ts's
 * unit tests use).
 *
 * Covers the three families group-M-brief.md/T086 names:
 *   - inbound message (with MMS media attachments)
 *   - the STOP keyword (a realistic full inbound-message payload whose Body
 *     happens to be a carrier-mandated opt-out keyword — signature
 *     verification treats it no differently than any other inbound body;
 *     the STOP-specific BEHAVIOR — flipping `customer.sms_opt_out` — is a
 *     job-level concern, covered on real Postgres in src/jobs/sms.test.ts)
 *   - delivery status callbacks (`sent`/`delivered`/`failed` with
 *     `ErrorCode`)
 *
 * Deep processing behavior (thread creation, unknown-number auto-lead,
 * status transitions) is covered in src/jobs/sms.test.ts — this file's job
 * is verification + durable intake, matching src/integrations/
 * stripe.contract.test.ts's own scope exactly (its own docstring: proves
 * "the verifier + the EXISTING intake module ... classify/dedupe/enqueue
 * them correctly end to end").
 */
import { createHmac } from "node:crypto";
import { beforeAll, afterAll, describe, expect, it } from "vitest";
import { withoutTenant } from "@/db/tenancy";
import { webhookEvent } from "@/db/schema/webhook-events";
import { eq } from "drizzle-orm";
import { ingestWebhookEvent, isWebhookEventEnqueued, markWebhookEventEnqueued } from "@/modules/webhooks";
import { createTestDb, type TestDb } from "@/test/db";
import { verifyTwilioSignature } from "./webhook-verify";

const AUTH_TOKEN = "twilio_contract_test_auth_token";
const URL = "https://app.construction-os.test/api/webhooks/twilio";

function sign(body: URLSearchParams, url = URL, authToken = AUTH_TOKEN): string {
  const data = [...body.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)).reduce((acc, [k, v]) => acc + k + v, url);
  return createHmac("sha1", authToken).update(data, "utf8").digest("base64");
}

/** A realistic inbound MMS message — matches Twilio's documented inbound-message webhook param set. */
function inboundMmsFixture(messageSid: string): URLSearchParams {
  return new URLSearchParams({
    MessageSid: messageSid,
    SmsSid: messageSid,
    SmsMessageSid: messageSid,
    AccountSid: "AC_contract_test",
    From: "+15125550142",
    To: "+15125559000",
    Body: "Here's a photo of the leak",
    NumMedia: "1",
    MediaUrl0: "https://api.twilio.com/2010-04-01/Accounts/AC_contract_test/Messages/MM1/Media/ME1",
    MediaContentType0: "image/jpeg",
    NumSegments: "1",
    SmsStatus: "received",
    ApiVersion: "2010-04-01",
  });
}

/** A realistic inbound message whose entire body is the carrier-mandated STOP keyword — same param shape, different Body. */
function inboundStopFixture(messageSid: string): URLSearchParams {
  return new URLSearchParams({
    MessageSid: messageSid,
    SmsSid: messageSid,
    SmsMessageSid: messageSid,
    AccountSid: "AC_contract_test",
    From: "+15125550142",
    To: "+15125559000",
    Body: "STOP",
    NumMedia: "0",
    NumSegments: "1",
    SmsStatus: "received",
    ApiVersion: "2010-04-01",
  });
}

/** A realistic delivery-status callback — matches Twilio's documented status-callback param set. */
function statusCallbackFixture(messageSid: string, status: "sent" | "delivered" | "failed", errorCode?: string): URLSearchParams {
  const params: Record<string, string> = {
    MessageSid: messageSid,
    MessageStatus: status,
    AccountSid: "AC_contract_test",
    From: "+15125559000",
    To: "+15125550142",
    ApiVersion: "2010-04-01",
  };
  if (errorCode) {
    params.ErrorCode = errorCode;
    params.ErrorMessage = "Landline or unreachable carrier";
  }
  return new URLSearchParams(params);
}

describe("verifyTwilioSignature against realistic inbound/status-callback payload shapes", () => {
  it("verifies a signed inbound MMS message", () => {
    const body = inboundMmsFixture("SM_contract_mms_1");
    expect(verifyTwilioSignature({ url: URL, rawBody: body.toString(), signature: sign(body), authToken: AUTH_TOKEN })).toBe(true);
  });

  it("verifies a signed inbound STOP message", () => {
    const body = inboundStopFixture("SM_contract_stop_1");
    expect(verifyTwilioSignature({ url: URL, rawBody: body.toString(), signature: sign(body), authToken: AUTH_TOKEN })).toBe(true);
  });

  it("verifies signed delivery-status callbacks across the sent -> delivered and sent -> failed lifecycles", () => {
    const sent = statusCallbackFixture("SM_contract_status_1", "sent");
    expect(verifyTwilioSignature({ url: URL, rawBody: sent.toString(), signature: sign(sent), authToken: AUTH_TOKEN })).toBe(true);

    const delivered = statusCallbackFixture("SM_contract_status_1", "delivered");
    expect(verifyTwilioSignature({ url: URL, rawBody: delivered.toString(), signature: sign(delivered), authToken: AUTH_TOKEN })).toBe(true);

    const failed = statusCallbackFixture("SM_contract_status_2", "failed", "30006");
    expect(verifyTwilioSignature({ url: URL, rawBody: failed.toString(), signature: sign(failed), authToken: AUTH_TOKEN })).toBe(true);
  });

  it("rejects a tampered Body even with an otherwise-valid signature", () => {
    const body = inboundMmsFixture("SM_contract_tamper_1");
    const signature = sign(body);
    const tampered = new URLSearchParams(body);
    tampered.set("Body", "something else entirely");
    expect(verifyTwilioSignature({ url: URL, rawBody: tampered.toString(), signature, authToken: AUTH_TOKEN })).toBe(false);
  });
});

let testDb: TestDb;

beforeAll(async () => {
  testDb = await createTestDb();
}, 60_000);

afterAll(async () => {
  await testDb.close();
});

describe("intake module: classify/dedupe/enqueue realistic Twilio payload fixtures (pglite)", () => {
  it("persists an inbound MMS message, deduped by MessageSid on a provider retry", async () => {
    const body = inboundMmsFixture("SM_intake_mms_1");
    const payload = Object.fromEntries(body.entries());

    const first = await ingestWebhookEvent({ source: "twilio", eventId: "SM_intake_mms_1", payload, signatureValid: true }, testDb.db);
    expect(first.alreadyEnqueued).toBe(false);
    await markWebhookEventEnqueued(first.id, testDb.db);

    const retry = await ingestWebhookEvent({ source: "twilio", eventId: "SM_intake_mms_1", payload, signatureValid: true }, testDb.db);
    expect(retry.id).toBe(first.id);
    expect(retry.alreadyEnqueued).toBe(true);
    expect(await isWebhookEventEnqueued(first.id, testDb.db)).toBe(true);
  });

  it("persists an inbound STOP message independently of a regular inbound message sharing no id", async () => {
    const body = inboundStopFixture("SM_intake_stop_1");
    const payload = Object.fromEntries(body.entries());
    const result = await ingestWebhookEvent({ source: "twilio", eventId: "SM_intake_stop_1", payload, signatureValid: true }, testDb.db);
    expect(result.alreadyEnqueued).toBe(false);

    const [row] = await withoutTenant((tx) => tx.select().from(webhookEvent).where(eq(webhookEvent.id, result.id)).limit(1), testDb.db);
    expect((row!.payload as Record<string, string>).Body).toBe("STOP");
  });

  it("persists the sent -> delivered and sent -> failed status-callback lifecycles as independently-dedupable rows sharing one MessageSid", async () => {
    const messageSid = "SM_intake_status_1";
    const sent = statusCallbackFixture(messageSid, "sent");
    const delivered = statusCallbackFixture(messageSid, "delivered");

    // Twilio does not send a distinct event id per status callback the way
    // Stripe's `evt_...` ids work — MessageSid is shared across every
    // callback for the SAME message. This app's own dedupe key is therefore
    // (source, MessageSid + MessageStatus) at the route layer in practice;
    // here, proving each status transition persists as its own row when
    // given distinct keys is the relevant intake-layer property.
    const sentResult = await ingestWebhookEvent(
      { source: "twilio", eventId: `${messageSid}:sent`, payload: Object.fromEntries(sent.entries()), signatureValid: true },
      testDb.db,
    );
    const deliveredResult = await ingestWebhookEvent(
      { source: "twilio", eventId: `${messageSid}:delivered`, payload: Object.fromEntries(delivered.entries()), signatureValid: true },
      testDb.db,
    );
    expect(sentResult.id).not.toBe(deliveredResult.id);
    expect(sentResult.alreadyEnqueued).toBe(false);
    expect(deliveredResult.alreadyEnqueued).toBe(false);

    const failed = statusCallbackFixture("SM_intake_status_2", "failed", "30006");
    const failedResult = await ingestWebhookEvent(
      { source: "twilio", eventId: "SM_intake_status_2:failed", payload: Object.fromEntries(failed.entries()), signatureValid: true },
      testDb.db,
    );
    expect(failedResult.alreadyEnqueued).toBe(false);
    const [row] = await withoutTenant((tx) => tx.select().from(webhookEvent).where(eq(webhookEvent.id, failedResult.id)).limit(1), testDb.db);
    expect((row!.payload as Record<string, string>).ErrorCode).toBe("30006");
  });

  it("an invalid-signature attempt is persisted with eventId:null and never blocks a later valid delivery of the same id", async () => {
    const body = inboundMmsFixture("SM_intake_shared");
    const payload = Object.fromEntries(body.entries());

    const invalidResult = await ingestWebhookEvent({ source: "twilio", eventId: null, payload: { tampered: true }, signatureValid: false }, testDb.db);
    const validResult = await ingestWebhookEvent({ source: "twilio", eventId: "SM_intake_shared", payload, signatureValid: true }, testDb.db);

    expect(validResult.id).not.toBe(invalidResult.id);
    expect(validResult.alreadyEnqueued).toBe(false);
  });
});
