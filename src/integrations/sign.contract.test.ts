/**
 * Dropbox Sign contract tests (T085), failing-first per the TDD order in
 * .superpowers/sdd/tasks/group-J-brief.md: written against Dropbox Sign's
 * REAL callback-verification scheme — `event_hash = HMAC-SHA256(api_key,
 * event_time + event_type)`, computed over fields carried INSIDE the JSON
 * payload itself (there is no signature header at all) — see
 * src/integrations/webhook-verify.ts's docstring for the scheme source.
 * This file is committed BEFORE `verifySignSignature` is reworked to match:
 * the OLD implementation (raw-body HMAC compared against a header) returns
 * `false` for every "accepts..." case below, since it reads a `rawBody`/
 * `signature` shape this file never passes. A later commit reworks
 * webhook-verify.ts + the sign webhook route to make this green — closing
 * the parked Group D minor ("confirm against Dropbox Sign's actual
 * event-callback signing scheme when the live integration lands").
 *
 * Exercises realistic Dropbox Sign callback payload SHAPES (nested `event`/
 * `signature_request` objects, `event_metadata`) — not just the bare
 * `{event: {event_type, event_hash}}` stub the route's own unit test uses —
 * and proves the verifier + the EXISTING intake module (src/modules/
 * webhooks, real Postgres via pglite) classify/dedupe/enqueue them
 * correctly end to end, for both `signature_request_signed` and
 * `signature_request_declined`.
 *
 * The "intake module" describe block below dedupes on
 * `deriveSignWebhookEventId(...)` — the REAL route's `event_hash:
 * signature_request_id` combined key (code review fix round 1, Finding 1),
 * imported directly from webhook-verify.ts (where the route itself imports
 * it from — Next's App Router route-module type contract forbids extra
 * named exports from route.ts) rather than re-derived here: unlike
 * `referenceEventHash` (an independent re-implementation of Dropbox Sign's
 * own public HMAC formula, used to build fixtures), the dedupe-key shape is
 * OUR OWN application decision, not a spec to verify independently against —
 * importing it is what makes this a genuine end-to-end proof of the route's
 * actual dedupe behavior, not a copy that could silently drift from it.
 */
import { createHmac } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ingestWebhookEvent, isWebhookEventEnqueued, markWebhookEventEnqueued } from "@/modules/webhooks";
import { createTestDb, type TestDb } from "@/test/db";
import { deriveSignWebhookEventId, verifySignSignature } from "./webhook-verify";

const API_KEY = "sign-test-api-key";

/** Independent reference implementation of Dropbox Sign's own event_hash formula — used to construct fixtures, never imported from the module under test. */
function referenceEventHash(apiKey: string, eventTime: string, eventType: string): string {
  return createHmac("sha256", apiKey).update(eventTime + eventType, "utf8").digest("hex");
}

/** A realistic Dropbox Sign event callback payload shape. `signatureRequestId` defaults to a fixed value but is a real parameter — the Finding 1 collision test below constructs two fixtures sharing everything EXCEPT this. */
function fixture(
  eventType: string,
  eventTime: string,
  signatureRequestFields: Record<string, unknown> = {},
  signatureRequestId = "sr_abc123def456",
) {
  return {
    event: {
      event_type: eventType,
      event_time: eventTime,
      event_hash: referenceEventHash(API_KEY, eventTime, eventType),
      event_metadata: {
        related_signature_id: "sig_abc123def456",
        reported_for_account_id: "acct_xyz789",
        reported_for_app_id: null,
        event_message: null,
      },
    },
    signature_request: {
      signature_request_id: signatureRequestId,
      test_mode: true,
      ...signatureRequestFields,
    },
  };
}

/** Derives the same dedupe key the real route would for a fixture built above. */
function eventIdFor(f: ReturnType<typeof fixture>): string | null {
  return deriveSignWebhookEventId({
    eventHash: f.event.event_hash,
    signatureRequestId: f.signature_request.signature_request_id,
  });
}

let testDb: TestDb;

beforeAll(async () => {
  testDb = await createTestDb();
}, 60_000);

afterAll(async () => {
  await testDb.close();
});

describe("verifySignSignature (real Dropbox Sign event_hash scheme)", () => {
  it("accepts a correctly-computed event_hash for signature_request_signed", () => {
    const f = fixture("signature_request_signed", "1700000000", { is_complete: true });
    expect(
      verifySignSignature({
        eventHash: f.event.event_hash,
        eventTime: f.event.event_time,
        eventType: f.event.event_type,
        apiKey: API_KEY,
      }),
    ).toBe(true);
  });

  it("accepts a correctly-computed event_hash for signature_request_declined", () => {
    const f = fixture("signature_request_declined", "1700000100", {
      is_declined: true,
      decline_reason: "Not ready to sign yet.",
    });
    expect(
      verifySignSignature({
        eventHash: f.event.event_hash,
        eventTime: f.event.event_time,
        eventType: f.event.event_type,
        apiKey: API_KEY,
      }),
    ).toBe(true);
  });

  it("rejects when event_type is tampered after the hash was computed", () => {
    const f = fixture("signature_request_signed", "1700000000");
    expect(
      verifySignSignature({
        eventHash: f.event.event_hash,
        eventTime: f.event.event_time,
        eventType: "signature_request_declined", // does not match what was hashed
        apiKey: API_KEY,
      }),
    ).toBe(false);
  });

  it("rejects when event_time is tampered after the hash was computed", () => {
    const f = fixture("signature_request_signed", "1700000000");
    expect(
      verifySignSignature({
        eventHash: f.event.event_hash,
        eventTime: "1700000001", // does not match what was hashed
        eventType: f.event.event_type,
        apiKey: API_KEY,
      }),
    ).toBe(false);
  });

  it("rejects a hash computed with the wrong api key", () => {
    const eventTime = "1700000200";
    const eventType = "signature_request_signed";
    const wrongHash = referenceEventHash("wrong-api-key", eventTime, eventType);
    expect(verifySignSignature({ eventHash: wrongHash, eventTime, eventType, apiKey: API_KEY })).toBe(false);
  });

  it("rejects a garbage/invalid hash outright", () => {
    expect(
      verifySignSignature({
        eventHash: "0".repeat(64),
        eventTime: "1700000300",
        eventType: "signature_request_signed",
        apiKey: API_KEY,
      }),
    ).toBe(false);
  });

  it("rejects when event_hash, event_time, or event_type is missing", () => {
    expect(
      verifySignSignature({ eventHash: null, eventTime: "1700000000", eventType: "signature_request_signed", apiKey: API_KEY }),
    ).toBe(false);
    expect(
      verifySignSignature({ eventHash: "abc", eventTime: null, eventType: "signature_request_signed", apiKey: API_KEY }),
    ).toBe(false);
    expect(verifySignSignature({ eventHash: "abc", eventTime: "1700000000", eventType: null, apiKey: API_KEY })).toBe(
      false,
    );
  });
});

describe("intake module: classify/dedupe/enqueue real-shaped signed/declined fixtures (pglite)", () => {
  it("persists a valid signature_request_signed event, deduped by event_hash:signature_request_id on a retried delivery", async () => {
    const f = fixture("signature_request_signed", "1700000400", { is_complete: true });
    const valid = verifySignSignature({
      eventHash: f.event.event_hash,
      eventTime: f.event.event_time,
      eventType: f.event.event_type,
      apiKey: API_KEY,
    });
    expect(valid).toBe(true);

    const first = await ingestWebhookEvent(
      { source: "sign", eventId: eventIdFor(f), payload: f, signatureValid: true },
      testDb.db,
    );
    expect(first.alreadyEnqueued).toBe(false);
    await markWebhookEventEnqueued(first.id, testDb.db);

    // A provider retry of the EXACT same event (same event_hash AND same
    // signature_request_id) dedupes to the same row and is already
    // enqueued — no double-processing.
    const retry = await ingestWebhookEvent(
      { source: "sign", eventId: eventIdFor(f), payload: f, signatureValid: true },
      testDb.db,
    );
    expect(retry.id).toBe(first.id);
    expect(retry.alreadyEnqueued).toBe(true);
    expect(await isWebhookEventEnqueued(first.id, testDb.db)).toBe(true);
  });

  it("persists a valid signature_request_declined event as its own distinct row (closes the Group I deferred minor: declined is intake-durable, not just signed)", async () => {
    const f = fixture("signature_request_declined", "1700000500", {
      is_declined: true,
      decline_reason: "Wrong document.",
    });
    const valid = verifySignSignature({
      eventHash: f.event.event_hash,
      eventTime: f.event.event_time,
      eventType: f.event.event_type,
      apiKey: API_KEY,
    });
    expect(valid).toBe(true);

    const result = await ingestWebhookEvent(
      { source: "sign", eventId: eventIdFor(f), payload: f, signatureValid: true },
      testDb.db,
    );
    expect(result.alreadyEnqueued).toBe(false);
  });

  it(
    "code review fix round 1, Finding 1: two GENUINELY DIFFERENT signature requests of the same type landing in the " +
      "same second (identical event_hash) both persist and enqueue as separate rows; an identical replay of either " +
      "one still dedupes correctly",
    async () => {
      const eventTime = "1700000550";
      const eventType = "signature_request_signed";
      const alpha = fixture(eventType, eventTime, { is_complete: true }, "sr_alpha");
      const beta = fixture(eventType, eventTime, { is_complete: true }, "sr_beta");

      // Same event_hash (deterministic on time + type alone) — the exact
      // collision Finding 1 describes.
      expect(alpha.event.event_hash).toBe(beta.event.event_hash);
      // ...but DIFFERENT dedupe keys, because signature_request_id differs.
      expect(eventIdFor(alpha)).not.toBe(eventIdFor(beta));

      const alphaResult = await ingestWebhookEvent(
        { source: "sign", eventId: eventIdFor(alpha), payload: alpha, signatureValid: true },
        testDb.db,
      );
      const betaResult = await ingestWebhookEvent(
        { source: "sign", eventId: eventIdFor(beta), payload: beta, signatureValid: true },
        testDb.db,
      );

      // BOTH persisted as distinct rows and BOTH need enqueueing — beta was
      // NOT silently dropped as a "duplicate" of alpha.
      expect(alphaResult.id).not.toBe(betaResult.id);
      expect(alphaResult.alreadyEnqueued).toBe(false);
      expect(betaResult.alreadyEnqueued).toBe(false);

      await markWebhookEventEnqueued(alphaResult.id, testDb.db);
      await markWebhookEventEnqueued(betaResult.id, testDb.db);

      // An identical replay of EITHER event still dedupes correctly against
      // its own row (not the other one).
      const alphaReplay = await ingestWebhookEvent(
        { source: "sign", eventId: eventIdFor(alpha), payload: alpha, signatureValid: true },
        testDb.db,
      );
      expect(alphaReplay.id).toBe(alphaResult.id);
      expect(alphaReplay.alreadyEnqueued).toBe(true);

      const betaReplay = await ingestWebhookEvent(
        { source: "sign", eventId: eventIdFor(beta), payload: beta, signatureValid: true },
        testDb.db,
      );
      expect(betaReplay.id).toBe(betaResult.id);
      expect(betaReplay.alreadyEnqueued).toBe(true);
    },
  );

  it("an invalid hash is NEVER persisted under the payload's real event_hash — so it can't poison the dedupe slot a later, correctly-signed retry needs", async () => {
    const eventTime = "1700000600";
    const eventType = "signature_request_signed";
    const badHash = "0".repeat(64);
    const invalidPayload = {
      event: { event_type: eventType, event_time: eventTime, event_hash: badHash },
      signature_request: { signature_request_id: "sr_bad" },
    };

    expect(verifySignSignature({ eventHash: badHash, eventTime, eventType, apiKey: API_KEY })).toBe(false);

    // Route convention (mirrors src/app/api/webhooks/sign/route.ts): an
    // invalid-signature attempt is ALWAYS persisted with eventId: null.
    const invalidResult = await ingestWebhookEvent(
      { source: "sign", eventId: null, payload: invalidPayload, signatureValid: false },
      testDb.db,
    );

    // A later, correctly-signed delivery sharing the real event_hash still
    // succeeds and enqueues fresh — proving the invalid attempt above never
    // occupied that (source, eventId) dedupe slot.
    const correctHash = referenceEventHash(API_KEY, eventTime, eventType);
    const validPayload = {
      event: { event_type: eventType, event_time: eventTime, event_hash: correctHash },
      signature_request: { signature_request_id: "sr_bad" },
    };
    const validEventId = deriveSignWebhookEventId({ eventHash: correctHash, signatureRequestId: "sr_bad" });
    const validResult = await ingestWebhookEvent(
      { source: "sign", eventId: validEventId, payload: validPayload, signatureValid: true },
      testDb.db,
    );
    expect(validResult.id).not.toBe(invalidResult.id);
    expect(validResult.alreadyEnqueued).toBe(false);
  });
});
