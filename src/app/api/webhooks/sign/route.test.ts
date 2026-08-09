/**
 * Dropbox Sign webhook route (T018 + fix round 1 + T085 rework + fix round
 * 1 Finding 1): 503 when unconfigured, signature verify paths against the
 * REAL Dropbox Sign event_hash scheme (event_time + event_type payload
 * fields, HMAC-keyed by DROPBOX_SIGN_API_KEY — no header), the combined
 * `event_hash:signature_request_id` dedupe key (Finding 1 — `event_hash`
 * alone collides for two genuinely different same-second same-type events),
 * dedupe passthrough, 200-fast on success, and the two earlier fix-round-1
 * properties (invalid attempts never dedupe under the real event id;
 * enqueue failures return 5xx without marking the row enqueued). See the
 * stripe route test for the full mocking rationale;
 * src/integrations/sign.contract.test.ts covers the verifier + intake
 * module (including the Finding 1 collision scenario end to end) against
 * realistic payload shapes on real Postgres.
 */
import { createHmac } from "node:crypto";
import { beforeEach, describe, expect, it, vi } from "vitest";

const { ingestWebhookEvent, markWebhookEventEnqueued, inngestSend, captureError, mockEnv } = vi.hoisted(
  () => ({
    ingestWebhookEvent: vi.fn(),
    markWebhookEventEnqueued: vi.fn(),
    inngestSend: vi.fn(),
    captureError: vi.fn(),
    mockEnv: { DROPBOX_SIGN_API_KEY: undefined as string | undefined },
  }),
);

vi.mock("@/modules/webhooks", () => ({ ingestWebhookEvent, markWebhookEventEnqueued }));
vi.mock("@/jobs/client", () => ({ inngest: { send: inngestSend } }));
vi.mock("@/lib/env", () => ({ env: mockEnv }));
vi.mock("@/lib/observability", () => ({ captureError }));

import { POST } from "./route";

const URL = "https://x.test/api/webhooks/sign";
const API_KEY = "sign-api-key";

function eventHash(eventTime: string, eventType: string, apiKey = API_KEY): string {
  return createHmac("sha256", apiKey).update(eventTime + eventType, "utf8").digest("hex");
}

function body(
  eventType: string,
  eventTime: string,
  hash = eventHash(eventTime, eventType),
  signatureRequestId = "sr_1",
): string {
  return JSON.stringify({
    event: { event_type: eventType, event_time: eventTime, event_hash: hash },
    signature_request: { signature_request_id: signatureRequestId },
  });
}

function validRequest(payloadBody: string): Request {
  return new Request(URL, { method: "POST", body: payloadBody });
}

beforeEach(() => {
  vi.clearAllMocks();
  mockEnv.DROPBOX_SIGN_API_KEY = undefined;
  markWebhookEventEnqueued.mockResolvedValue(undefined);
  inngestSend.mockResolvedValue(undefined);
});

// `deriveSignWebhookEventId` moved to src/integrations/webhook-verify.ts
// (Next's App Router route-module type contract forbids extra named
// exports from a route.ts file) — its own unit tests live in
// webhook-verify.test.ts. This file still exercises it end-to-end via the
// route's actual eventId in every ingestWebhookEvent call below.

describe("POST /api/webhooks/sign", () => {
  it("responds 503 when DROPBOX_SIGN_API_KEY is absent", async () => {
    const res = await POST(new Request(URL, { method: "POST", body: "{}" }));
    expect(res.status).toBe(503);
    expect(ingestWebhookEvent).not.toHaveBeenCalled();
  });

  it("responds 400 and persists with eventId:null on an invalid event_hash (never the real hash)", async () => {
    mockEnv.DROPBOX_SIGN_API_KEY = API_KEY;
    ingestWebhookEvent.mockResolvedValue({ id: "wh_1", alreadyEnqueued: false });

    const res = await POST(validRequest(body("signature_request_signed", "1700000000", "deadbeef")));

    expect(res.status).toBe(400);
    expect(ingestWebhookEvent).toHaveBeenCalledWith(
      expect.objectContaining({ source: "sign", eventId: null, signatureValid: false }),
    );
    expect(inngestSend).not.toHaveBeenCalled();
  });

  it("responds 200 and enqueues on a valid, new signature_request_signed event, keyed by event_hash:signature_request_id", async () => {
    mockEnv.DROPBOX_SIGN_API_KEY = API_KEY;
    ingestWebhookEvent.mockResolvedValue({ id: "wh_2", alreadyEnqueued: false });

    const hash = eventHash("1700000100", "signature_request_signed");
    const res = await POST(validRequest(body("signature_request_signed", "1700000100", hash, "sr_2")));

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true });
    expect(ingestWebhookEvent).toHaveBeenCalledWith(
      expect.objectContaining({ source: "sign", eventId: `${hash}:sr_2`, signatureValid: true }),
    );
    expect(inngestSend).toHaveBeenCalledWith(expect.objectContaining({ data: { webhookEventId: "wh_2" } }));
    expect(markWebhookEventEnqueued).toHaveBeenCalledWith("wh_2");
  });

  it("responds 200 and enqueues on a valid, new signature_request_declined event", async () => {
    mockEnv.DROPBOX_SIGN_API_KEY = API_KEY;
    ingestWebhookEvent.mockResolvedValue({ id: "wh_declined", alreadyEnqueued: false });

    const hash = eventHash("1700000150", "signature_request_declined");
    const res = await POST(validRequest(body("signature_request_declined", "1700000150", hash, "sr_declined")));

    expect(res.status).toBe(200);
    expect(ingestWebhookEvent).toHaveBeenCalledWith(
      expect.objectContaining({ source: "sign", eventId: `${hash}:sr_declined`, signatureValid: true }),
    );
  });

  it("responds 200 with eventId:null (never persisted-and-deduped) when signature_request_id is missing from an otherwise validly-signed payload", async () => {
    mockEnv.DROPBOX_SIGN_API_KEY = API_KEY;
    ingestWebhookEvent.mockResolvedValue({ id: "wh_no_sr", alreadyEnqueued: false });

    const eventTime = "1700000175";
    const eventType = "signature_request_signed";
    const hash = eventHash(eventTime, eventType);
    const noSignatureRequestBody = JSON.stringify({ event: { event_type: eventType, event_time: eventTime, event_hash: hash } });

    const res = await POST(validRequest(noSignatureRequestBody));

    expect(res.status).toBe(200);
    expect(ingestWebhookEvent).toHaveBeenCalledWith(expect.objectContaining({ eventId: null, signatureValid: true }));
  });

  it("Finding 1: two DIFFERENT signature requests of the same type landing in the same second (identical event_hash) each get their OWN dedupe key", async () => {
    mockEnv.DROPBOX_SIGN_API_KEY = API_KEY;
    const eventTime = "1700000180";
    const eventType = "signature_request_signed";
    const sharedHash = eventHash(eventTime, eventType);

    ingestWebhookEvent.mockResolvedValueOnce({ id: "wh_sr_a", alreadyEnqueued: false });
    await POST(validRequest(body(eventType, eventTime, sharedHash, "sr_alpha")));
    expect(ingestWebhookEvent).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({ eventId: `${sharedHash}:sr_alpha`, signatureValid: true }),
    );

    ingestWebhookEvent.mockResolvedValueOnce({ id: "wh_sr_b", alreadyEnqueued: false });
    await POST(validRequest(body(eventType, eventTime, sharedHash, "sr_beta")));
    expect(ingestWebhookEvent).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({ eventId: `${sharedHash}:sr_beta`, signatureValid: true }),
    );

    // Same event_hash, but the two calls carried DISTINCT eventIds — the
    // intake module (proven against real Postgres in sign.contract.test.ts)
    // therefore persists and enqueues BOTH as separate rows instead of the
    // second silently deduping against the first.
    const [firstCall, secondCall] = ingestWebhookEvent.mock.calls as [{ eventId: string }][];
    expect(firstCall![0].eventId).not.toBe(secondCall![0].eventId);
  });

  it("responds 200 WITHOUT re-enqueueing a true duplicate (already marked enqueued)", async () => {
    mockEnv.DROPBOX_SIGN_API_KEY = API_KEY;
    ingestWebhookEvent.mockResolvedValue({ id: "wh_2", alreadyEnqueued: true });

    const res = await POST(validRequest(body("signature_request_signed", "1700000200")));

    expect(res.status).toBe(200);
    expect(inngestSend).not.toHaveBeenCalled();
    expect(markWebhookEventEnqueued).not.toHaveBeenCalled();
  });

  it("an invalid attempt does not block a later valid delivery of the same event_hash + signature_request_id", async () => {
    mockEnv.DROPBOX_SIGN_API_KEY = API_KEY;
    const eventTime = "1700000300";
    const eventType = "signature_request_signed";
    const sharedHash = eventHash(eventTime, eventType);

    ingestWebhookEvent.mockResolvedValueOnce({ id: "wh_invalid", alreadyEnqueued: false });
    const badRes = await POST(validRequest(body(eventType, eventTime, "not-the-real-hash")));
    expect(badRes.status).toBe(400);
    expect(ingestWebhookEvent).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({ eventId: null, signatureValid: false }),
    );

    ingestWebhookEvent.mockResolvedValueOnce({ id: "wh_valid", alreadyEnqueued: false });
    const goodRes = await POST(validRequest(body(eventType, eventTime, sharedHash)));

    expect(goodRes.status).toBe(200);
    expect(ingestWebhookEvent).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({ eventId: `${sharedHash}:sr_1`, signatureValid: true }),
    );
    expect(inngestSend).toHaveBeenCalledWith(expect.objectContaining({ data: { webhookEventId: "wh_valid" } }));
  });

  it("responds 502 when the enqueue fails, and does NOT mark the row enqueued", async () => {
    mockEnv.DROPBOX_SIGN_API_KEY = API_KEY;
    ingestWebhookEvent.mockResolvedValue({ id: "wh_3", alreadyEnqueued: false });
    inngestSend.mockRejectedValue(new Error("inngest is down"));

    const res = await POST(validRequest(body("signature_request_signed", "1700000400")));

    expect(res.status).toBe(502);
    expect(ingestWebhookEvent).toHaveBeenCalledTimes(1);
    expect(markWebhookEventEnqueued).not.toHaveBeenCalled();
    expect(captureError).toHaveBeenCalled();
  });

  it("a retry that finds a persisted-but-unmarked duplicate re-attempts the enqueue and marks it, 200", async () => {
    mockEnv.DROPBOX_SIGN_API_KEY = API_KEY;
    ingestWebhookEvent.mockResolvedValue({ id: "wh_3", alreadyEnqueued: false });

    const res = await POST(validRequest(body("signature_request_signed", "1700000500")));

    expect(res.status).toBe(200);
    expect(inngestSend).toHaveBeenCalledTimes(1);
    expect(markWebhookEventEnqueued).toHaveBeenCalledWith("wh_3");
  });
});
