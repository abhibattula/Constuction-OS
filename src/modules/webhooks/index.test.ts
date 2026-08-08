/**
 * webhook_events persistence (T018 + fix round 1), on real Postgres
 * (pglite, zero env vars): inserts succeed, `(source, event_id)` dedupe is
 * replay-safe, payloads with no extractable event id are never deduped,
 * and — the property fix round 1 adds — "persisted" and "enqueued" are
 * tracked separately: a duplicate row that was never successfully
 * enqueued must still report `alreadyEnqueued: false` so the caller
 * retries the enqueue instead of silently dropping the event.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createTestDb, type TestDb } from "@/test/db";
import { ingestWebhookEvent, isWebhookEventEnqueued, markWebhookEventEnqueued } from "./index";

let testDb: TestDb;

beforeAll(async () => {
  testDb = await createTestDb();
}, 60_000);

afterAll(async () => {
  await testDb.close();
});

describe("ingestWebhookEvent", () => {
  it("inserts a new row and reports alreadyEnqueued:false", async () => {
    const result = await ingestWebhookEvent(
      { source: "stripe", eventId: "evt_1", payload: { id: "evt_1" }, signatureValid: true },
      testDb.db,
    );
    expect(result.alreadyEnqueued).toBe(false);
    expect(result.id).toBeTruthy();
  });

  it("dedupes a replayed (source, eventId): same id, no new row", async () => {
    const first = await ingestWebhookEvent(
      { source: "twilio", eventId: "SM_replay_1", payload: { MessageSid: "SM_replay_1" }, signatureValid: true },
      testDb.db,
    );
    await markWebhookEventEnqueued(first.id, testDb.db);

    const second = await ingestWebhookEvent(
      {
        source: "twilio",
        eventId: "SM_replay_1",
        payload: { MessageSid: "SM_replay_1", extra: "ignored-on-replay" },
        signatureValid: true,
      },
      testDb.db,
    );
    expect(second.id).toBe(first.id);
    expect(second.alreadyEnqueued).toBe(true);
  });

  it("does not dedupe across different sources sharing the same eventId", async () => {
    const a = await ingestWebhookEvent(
      { source: "stripe", eventId: "shared-id", payload: {}, signatureValid: true },
      testDb.db,
    );
    const b = await ingestWebhookEvent(
      { source: "sign", eventId: "shared-id", payload: {}, signatureValid: true },
      testDb.db,
    );
    expect(a.alreadyEnqueued).toBe(false);
    expect(b.alreadyEnqueued).toBe(false);
    expect(a.id).not.toBe(b.id);
  });

  it("never dedupes payloads with no extractable event id", async () => {
    const a = await ingestWebhookEvent(
      { source: "sign", eventId: null, payload: { note: "no id here" }, signatureValid: true },
      testDb.db,
    );
    const b = await ingestWebhookEvent(
      { source: "sign", eventId: null, payload: { note: "no id here either" }, signatureValid: true },
      testDb.db,
    );
    expect(a.alreadyEnqueued).toBe(false);
    expect(b.alreadyEnqueued).toBe(false);
    expect(a.id).not.toBe(b.id);
  });

  it("persists signatureValid:false rows too (invalid-signature attempts are still recorded)", async () => {
    const result = await ingestWebhookEvent(
      { source: "stripe", eventId: null, payload: { id: "evt_bad_sig" }, signatureValid: false },
      testDb.db,
    );
    expect(result.alreadyEnqueued).toBe(false);
  });

  it("an invalid-signature row (eventId null) never blocks a later valid delivery with the real event id", async () => {
    // The route always passes eventId:null for invalid attempts (fix round
    // 1, finding 1) — simulate that here directly against the module, then
    // prove the SAME event id, correctly signed, still inserts cleanly.
    await ingestWebhookEvent(
      { source: "stripe", eventId: null, payload: { id: "evt_after_bad_sig" }, signatureValid: false },
      testDb.db,
    );
    const valid = await ingestWebhookEvent(
      { source: "stripe", eventId: "evt_after_bad_sig", payload: { id: "evt_after_bad_sig" }, signatureValid: true },
      testDb.db,
    );
    expect(valid.alreadyEnqueued).toBe(false);
  });
});

describe("markWebhookEventEnqueued / isWebhookEventEnqueued", () => {
  it("a fresh row is not enqueued until explicitly marked", async () => {
    const { id } = await ingestWebhookEvent(
      { source: "stripe", eventId: "evt_mark_1", payload: {}, signatureValid: true },
      testDb.db,
    );
    expect(await isWebhookEventEnqueued(id, testDb.db)).toBe(false);

    await markWebhookEventEnqueued(id, testDb.db);
    expect(await isWebhookEventEnqueued(id, testDb.db)).toBe(true);
  });

  it("a duplicate insert after marking reports alreadyEnqueued:true (true duplicate — no re-enqueue)", async () => {
    const first = await ingestWebhookEvent(
      { source: "twilio", eventId: "SM_mark_2", payload: {}, signatureValid: true },
      testDb.db,
    );
    await markWebhookEventEnqueued(first.id, testDb.db);

    const second = await ingestWebhookEvent(
      { source: "twilio", eventId: "SM_mark_2", payload: {}, signatureValid: true },
      testDb.db,
    );
    expect(second.alreadyEnqueued).toBe(true);
  });

  it("a duplicate insert BEFORE marking reports alreadyEnqueued:false (retry must re-attempt enqueue)", async () => {
    const first = await ingestWebhookEvent(
      { source: "sign", eventId: "evt_mark_3", payload: {}, signatureValid: true },
      testDb.db,
    );
    // Simulate: persisted, but the process crashed before inngest.send
    // resolved — enqueued_at was never set.
    expect(await isWebhookEventEnqueued(first.id, testDb.db)).toBe(false);

    const retry = await ingestWebhookEvent(
      { source: "sign", eventId: "evt_mark_3", payload: {}, signatureValid: true },
      testDb.db,
    );
    expect(retry.id).toBe(first.id);
    expect(retry.alreadyEnqueued).toBe(false);
  });
});
