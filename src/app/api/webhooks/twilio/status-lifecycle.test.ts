/**
 * The Twilio delivery-status lifecycle, end to end across the seam that broke
 * it: the route's dedupe key, the real `ingestWebhookEvent`, and the real
 * `runInboundTwilioEvent`, on real Postgres (pglite, zero env vars).
 *
 * Neither existing suite could catch the defect. `route.test.ts` mocks
 * `ingestWebhookEvent`, so it never sees a conflict; `src/jobs/sms.test.ts`
 * inserts `webhook_events` rows directly with a random per-row event id, so
 * every status callback reaches the handler no matter what the route would
 * have keyed. The bug lived exactly between them: `handleStatusCallback` is
 * correct and was never called twice, because the route keyed on `MessageSid`
 * and every callback for one message carries the same one.
 *
 * So these tests drive the sequence the way Twilio actually sends it — the
 * same `MessageSid` with a changing `MessageStatus` — through the key the
 * route derives, and assert the message row actually arrives at its terminal
 * status. `sent -> failed` is the one that matters most: a text that was never
 * delivered used to read `sent` forever.
 */
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

const { mockHasIntegration } = vi.hoisted(() => ({
  mockHasIntegration: vi.fn((name: string) => name === "twilio"),
}));
vi.mock("@/lib/env", () => ({ env: {}, hasIntegration: mockHasIntegration }));

import { withCompany, withoutTenant } from "@/db";
import { company } from "@/db/schema/company";
import { conversation, message } from "@/db/schema/messaging";
import { customer } from "@/db/schema/customer";
import { lead } from "@/db/schema/lead";
import { property } from "@/db/schema/property";
import { ingestWebhookEvent, markWebhookEventEnqueued } from "@/modules/webhooks";
import { runInboundTwilioEvent } from "@/jobs/sms";
import { createTestDb, type TestDb } from "@/test/db";
import { deriveTwilioWebhookEventId } from "./event-id";

let testDb: TestDb;

beforeAll(async () => {
  testDb = await createTestDb();
}, 60_000);

afterAll(async () => {
  await testDb.close();
});

/** A message row in `queued`, with a Twilio SID the callbacks can find it by. */
async function makeQueuedMessage(twilioSid: string): Promise<{ companyId: string; messageId: string }> {
  const companyId = await withoutTenant(
    async (tx) =>
      (
        await tx
          .insert(company)
          .values({ name: "Status Co", slug: `status-${Math.random().toString(36).slice(2)}` })
          .returning({ id: company.id })
      )[0]!.id,
    testDb.db,
  );

  return withCompany(
    companyId,
    async (tx) => {
      const customerId = (
        await tx.insert(customer).values({ companyId, primaryName: "Jane Doe", phone: "+15125550101" }).returning({ id: customer.id })
      )[0]!.id;
      const propertyId = (
        await tx
          .insert(property)
          .values({ companyId, customerId, addressLine1: "1 Elm", city: "Austin", state: "TX", zip: "78701" })
          .returning({ id: property.id })
      )[0]!.id;
      const leadId = (
        await tx.insert(lead).values({ companyId, customerId, propertyId, source: "web_form" }).returning({ id: lead.id })
      )[0]!.id;
      const conversationId = (
        await tx.insert(conversation).values({ companyId, leadId }).returning({ id: conversation.id })
      )[0]!.id;
      const messageId = (
        await tx
          .insert(message)
          .values({ companyId, conversationId, direction: "out", channel: "sms", body: "hi", status: "queued", twilioSid })
          .returning({ id: message.id })
      )[0]!.id;
      return { companyId, messageId };
    },
    testDb.db,
  );
}

/**
 * One status callback, taken the whole way the route takes it: derive the
 * dedupe key from the posted form, persist through the REAL ingest (which is
 * where a duplicate is dropped), and run the job only when the route would
 * have enqueued it.
 */
async function postStatusCallback(
  messageSid: string,
  status: string,
  extra: Record<string, string> = {},
): Promise<{ id: string; alreadyEnqueued: boolean; eventId: string | null }> {
  const params = new URLSearchParams({ MessageSid: messageSid, SmsSid: messageSid, MessageStatus: status, ...extra });
  const eventId = deriveTwilioWebhookEventId(params);
  const { id, alreadyEnqueued } = await ingestWebhookEvent(
    { source: "twilio", eventId, payload: Object.fromEntries(params.entries()), signatureValid: true },
    testDb.db,
  );
  if (!alreadyEnqueued) {
    await runInboundTwilioEvent({ webhookEventId: id }, testDb.db);
    // The route marks the row enqueued only after the hand-off succeeds, and
    // that mark is what `alreadyEnqueued` reads on the next delivery — skip it
    // and every replay looks like the "persisted but never enqueued" retry.
    await markWebhookEventEnqueued(id, testDb.db);
  }
  return { id, alreadyEnqueued, eventId };
}

async function statusOf(companyId: string, messageId: string): Promise<{ status: string; errorCode: string | null }> {
  const [row] = await withCompany(
    companyId,
    (tx) => tx.select({ status: message.status, errorCode: message.errorCode }).from(message).where(eq(message.id, messageId)),
    testDb.db,
  );
  return { status: row!.status, errorCode: row!.errorCode };
}

describe("Twilio delivery-status callbacks reach the message they are about", () => {
  it("advances queued -> sent -> delivered across three callbacks that share one MessageSid", async () => {
    const sid = "SM_lifecycle_delivered";
    const { companyId, messageId } = await makeQueuedMessage(sid);

    await postStatusCallback(sid, "queued");
    expect((await statusOf(companyId, messageId)).status).toBe("queued");

    await postStatusCallback(sid, "sent");
    expect((await statusOf(companyId, messageId)).status).toBe("sent");

    // The one the old key made unreachable: same MessageSid as both callbacks
    // above, so it was discarded as a replay and the message stopped at `sent`.
    await postStatusCallback(sid, "delivered");
    expect((await statusOf(companyId, messageId)).status).toBe("delivered");
  });

  it("advances queued -> sent -> failed and records the ErrorCode, so an undelivered text never reads as sent", async () => {
    const sid = "SM_lifecycle_failed";
    const { companyId, messageId } = await makeQueuedMessage(sid);

    await postStatusCallback(sid, "sent");
    expect((await statusOf(companyId, messageId)).status).toBe("sent");

    await postStatusCallback(sid, "failed", { ErrorCode: "30006" });
    expect(await statusOf(companyId, messageId)).toEqual({ status: "failed", errorCode: "30006" });
  });

  it("still ignores a genuine replay — the same status delivered twice is the same event", async () => {
    const sid = "SM_lifecycle_replay";
    const { companyId, messageId } = await makeQueuedMessage(sid);

    const first = await postStatusCallback(sid, "sent");
    expect(first.alreadyEnqueued).toBe(false);

    const replay = await postStatusCallback(sid, "sent");
    expect(replay.alreadyEnqueued).toBe(true);
    expect(replay.eventId).toBe(first.eventId);
    // Same webhook_events row: the second delivery was dropped, not stored.
    expect(replay.id).toBe(first.id);
    expect((await statusOf(companyId, messageId)).status).toBe("sent");
  });

  it("keys a status callback per event and an inbound message per message", () => {
    expect(
      deriveTwilioWebhookEventId(new URLSearchParams({ MessageSid: "SM1", MessageStatus: "Delivered" })),
    ).toBe("SM1:delivered");
    expect(deriveTwilioWebhookEventId(new URLSearchParams({ MessageSid: "SM1", MessageStatus: "failed" }))).toBe(
      "SM1:failed",
    );
    // Inbound: no MessageStatus, `SmsStatus=received` instead.
    expect(
      deriveTwilioWebhookEventId(new URLSearchParams({ MessageSid: "SM2", SmsStatus: "received", Body: "hi" })),
    ).toBe("SM2:received");
    // No status at all: the bare sid, exactly as before.
    expect(deriveTwilioWebhookEventId(new URLSearchParams({ MessageSid: "SM3", Body: "hi" }))).toBe("SM3");
    // No sid at all: never deduped.
    expect(deriveTwilioWebhookEventId(new URLSearchParams({ Body: "hi" }))).toBeNull();
  });
});
