/**
 * webhook_events persistence (T018), on real Postgres (pglite, zero env
 * vars): inserts succeed, `(source, event_id)` dedupe is replay-safe, and
 * payloads with no extractable event id are never deduped.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createTestDb, type TestDb } from "@/test/db";
import { ingestWebhookEvent } from "./index";

let testDb: TestDb;

beforeAll(async () => {
  testDb = await createTestDb();
}, 60_000);

afterAll(async () => {
  await testDb.close();
});

describe("ingestWebhookEvent", () => {
  it("inserts a new row and reports duplicate:false", async () => {
    const result = await ingestWebhookEvent(
      { source: "stripe", eventId: "evt_1", payload: { id: "evt_1" }, signatureValid: true },
      testDb.db,
    );
    expect(result.duplicate).toBe(false);
    expect(result.id).toBeTruthy();
  });

  it("dedupes a replayed (source, eventId): same id, duplicate:true, no new row", async () => {
    const first = await ingestWebhookEvent(
      { source: "twilio", eventId: "SM_replay_1", payload: { MessageSid: "SM_replay_1" }, signatureValid: true },
      testDb.db,
    );
    const second = await ingestWebhookEvent(
      {
        source: "twilio",
        eventId: "SM_replay_1",
        payload: { MessageSid: "SM_replay_1", extra: "ignored-on-replay" },
        signatureValid: true,
      },
      testDb.db,
    );
    expect(second.duplicate).toBe(true);
    expect(second.id).toBe(first.id);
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
    expect(a.duplicate).toBe(false);
    expect(b.duplicate).toBe(false);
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
    expect(a.duplicate).toBe(false);
    expect(b.duplicate).toBe(false);
    expect(a.id).not.toBe(b.id);
  });

  it("persists signatureValid:false rows too (invalid-signature attempts are still recorded)", async () => {
    const result = await ingestWebhookEvent(
      { source: "stripe", eventId: "evt_bad_sig", payload: { id: "evt_bad_sig" }, signatureValid: false },
      testDb.db,
    );
    expect(result.duplicate).toBe(false);
  });
});
