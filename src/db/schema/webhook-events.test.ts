/**
 * webhook_events immutability trigger (polish audit M9, migration 0034):
 * 0008's REVOKE ALL only binds app_user, but application writes run
 * through withoutTenant as the CONNECTION'S OWN role — this proves the
 * trigger closes that gap: DELETE always raises, UPDATE raises unless the
 * ONLY changed column is enqueued_at (markWebhookEventEnqueued's flow).
 */
import { eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { webhookEvent } from "./webhook-events";
import { withoutTenant } from "../tenancy";
import { createTestDb, type TestDb } from "@/test/db";

function errorChain(error: unknown): string {
  const parts: string[] = [];
  let current: unknown = error;
  while (current instanceof Error) {
    parts.push(current.message);
    current = current.cause;
  }
  return parts.join(" | ");
}

let testDb: TestDb;
let eventId: string;

beforeAll(async () => {
  testDb = await createTestDb();
  eventId = await withoutTenant(async (tx) => {
    const [row] = await tx
      .insert(webhookEvent)
      .values({ source: "stripe", eventId: "evt_guard_1", payload: { type: "payment_intent.succeeded" }, signatureValid: true })
      .returning({ id: webhookEvent.id });
    return row!.id;
  }, testDb.db);
}, 60_000);

afterAll(async () => {
  await testDb.close();
});

describe("webhook_events immutability (M9)", () => {
  it("still allows the sanctioned enqueued_at update (markWebhookEventEnqueued's flow)", async () => {
    await withoutTenant((tx) => tx.update(webhookEvent).set({ enqueuedAt: new Date() }).where(eq(webhookEvent.id, eventId)), testDb.db);
    const [row] = await withoutTenant((tx) => tx.select({ enqueuedAt: webhookEvent.enqueuedAt }).from(webhookEvent).where(eq(webhookEvent.id, eventId)), testDb.db);
    expect(row?.enqueuedAt).not.toBeNull();
  });

  it("allows the reserved write-once processed_at (finding 11), then refuses revising it", async () => {
    await withoutTenant((tx) => tx.update(webhookEvent).set({ processedAt: new Date("2026-01-01T00:00:00Z") }).where(eq(webhookEvent.id, eventId)), testDb.db);
    const [row] = await withoutTenant((tx) => tx.select({ processedAt: webhookEvent.processedAt }).from(webhookEvent).where(eq(webhookEvent.id, eventId)), testDb.db);
    expect(row?.processedAt).not.toBeNull();

    let thrown: unknown;
    try {
      await withoutTenant((tx) => tx.update(webhookEvent).set({ processedAt: new Date("2026-02-02T00:00:00Z") }).where(eq(webhookEvent.id, eventId)), testDb.db);
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(Error);
    expect(errorChain(thrown)).toMatch(/write-once/i);
  });

  it("rejects mutating the payload even as the privileged connection role", async () => {
    let thrown: unknown;
    try {
      await withoutTenant((tx) => tx.execute(sql`update webhook_events set payload = '{"tampered": true}'::jsonb where id = ${eventId}`), testDb.db);
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(Error);
    expect(errorChain(thrown)).toMatch(/immutable/i);
  });

  it("rejects flipping signature_valid", async () => {
    let thrown: unknown;
    try {
      await withoutTenant((tx) => tx.execute(sql`update webhook_events set signature_valid = false where id = ${eventId}`), testDb.db);
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(Error);
    expect(errorChain(thrown)).toMatch(/immutable/i);
  });

  it("rejects DELETE unconditionally", async () => {
    let thrown: unknown;
    try {
      await withoutTenant((tx) => tx.execute(sql`delete from webhook_events where id = ${eventId}`), testDb.db);
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(Error);
    expect(errorChain(thrown)).toMatch(/cannot be deleted/i);
  });
});
