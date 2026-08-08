/**
 * Dropbox Sign webhook route (T018 + fix round 1): 503 when unconfigured,
 * signature verify paths, dedupe passthrough, 200-fast on success, and the
 * two fix-round-1 properties (invalid attempts never dedupe under the real
 * event id; enqueue failures return 5xx without marking the row enqueued).
 * See the stripe route test for the full mocking rationale.
 */
import { createHmac } from "node:crypto";
import { beforeEach, describe, expect, it, vi } from "vitest";

const { ingestWebhookEvent, markWebhookEventEnqueued, inngestSend, captureError, mockEnv } = vi.hoisted(
  () => ({
    ingestWebhookEvent: vi.fn(),
    markWebhookEventEnqueued: vi.fn(),
    inngestSend: vi.fn(),
    captureError: vi.fn(),
    mockEnv: { DROPBOX_SIGN_WEBHOOK_SECRET: undefined as string | undefined },
  }),
);

vi.mock("@/modules/webhooks", () => ({ ingestWebhookEvent, markWebhookEventEnqueued }));
vi.mock("@/jobs/client", () => ({ inngest: { send: inngestSend } }));
vi.mock("@/lib/env", () => ({ env: mockEnv }));
vi.mock("@/lib/observability", () => ({ captureError }));

import { POST } from "./route";

const URL = "https://x.test/api/webhooks/sign";

function sign(secret: string, body: string): string {
  return createHmac("sha256", secret).update(body, "utf8").digest("hex");
}

function validRequest(body: string, secret = "sign-secret"): Request {
  const signature = sign(secret, body);
  return new Request(URL, { method: "POST", headers: { "x-dropbox-sign-signature": signature }, body });
}

beforeEach(() => {
  vi.clearAllMocks();
  mockEnv.DROPBOX_SIGN_WEBHOOK_SECRET = undefined;
  markWebhookEventEnqueued.mockResolvedValue(undefined);
  inngestSend.mockResolvedValue(undefined);
});

describe("POST /api/webhooks/sign", () => {
  it("responds 503 when DROPBOX_SIGN_WEBHOOK_SECRET is absent", async () => {
    const res = await POST(new Request(URL, { method: "POST", body: "{}" }));
    expect(res.status).toBe(503);
    expect(ingestWebhookEvent).not.toHaveBeenCalled();
  });

  it("responds 400 and persists with eventId:null on an invalid signature (never the real id)", async () => {
    mockEnv.DROPBOX_SIGN_WEBHOOK_SECRET = "sign-secret";
    ingestWebhookEvent.mockResolvedValue({ id: "wh_1", alreadyEnqueued: false });

    const res = await POST(
      new Request(URL, {
        method: "POST",
        headers: { "x-dropbox-sign-signature": "deadbeef" },
        body: JSON.stringify({ event: { event_type: "signature_request_signed", event_hash: "hash_1" } }),
      }),
    );

    expect(res.status).toBe(400);
    expect(ingestWebhookEvent).toHaveBeenCalledWith(
      expect.objectContaining({ source: "sign", eventId: null, signatureValid: false }),
    );
    expect(inngestSend).not.toHaveBeenCalled();
  });

  it("responds 200 and enqueues on a valid, new event", async () => {
    mockEnv.DROPBOX_SIGN_WEBHOOK_SECRET = "sign-secret";
    ingestWebhookEvent.mockResolvedValue({ id: "wh_2", alreadyEnqueued: false });

    const body = JSON.stringify({ event: { event_type: "signature_request_signed", event_hash: "hash_1" } });
    const res = await POST(validRequest(body));

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true });
    expect(ingestWebhookEvent).toHaveBeenCalledWith(
      expect.objectContaining({ source: "sign", eventId: "hash_1", signatureValid: true }),
    );
    expect(inngestSend).toHaveBeenCalledWith(
      expect.objectContaining({ data: { webhookEventId: "wh_2" } }),
    );
    expect(markWebhookEventEnqueued).toHaveBeenCalledWith("wh_2");
  });

  it("responds 200 WITHOUT re-enqueueing a true duplicate (already marked enqueued)", async () => {
    mockEnv.DROPBOX_SIGN_WEBHOOK_SECRET = "sign-secret";
    ingestWebhookEvent.mockResolvedValue({ id: "wh_2", alreadyEnqueued: true });

    const body = JSON.stringify({ event: { event_type: "signature_request_signed", event_hash: "hash_1" } });
    const res = await POST(validRequest(body));

    expect(res.status).toBe(200);
    expect(inngestSend).not.toHaveBeenCalled();
    expect(markWebhookEventEnqueued).not.toHaveBeenCalled();
  });

  it("an invalid attempt does not block a later valid delivery of the same event id", async () => {
    mockEnv.DROPBOX_SIGN_WEBHOOK_SECRET = "sign-secret";
    const sharedBody = JSON.stringify({ event: { event_type: "signature_request_signed", event_hash: "hash_shared" } });

    ingestWebhookEvent.mockResolvedValueOnce({ id: "wh_invalid", alreadyEnqueued: false });
    const badRes = await POST(
      new Request(URL, { method: "POST", headers: { "x-dropbox-sign-signature": "bad" }, body: sharedBody }),
    );
    expect(badRes.status).toBe(400);
    expect(ingestWebhookEvent).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({ eventId: null, signatureValid: false }),
    );

    ingestWebhookEvent.mockResolvedValueOnce({ id: "wh_valid", alreadyEnqueued: false });
    const goodRes = await POST(validRequest(sharedBody));

    expect(goodRes.status).toBe(200);
    expect(ingestWebhookEvent).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({ eventId: "hash_shared", signatureValid: true }),
    );
    expect(inngestSend).toHaveBeenCalledWith(
      expect.objectContaining({ data: { webhookEventId: "wh_valid" } }),
    );
  });

  it("responds 502 when the enqueue fails, and does NOT mark the row enqueued", async () => {
    mockEnv.DROPBOX_SIGN_WEBHOOK_SECRET = "sign-secret";
    ingestWebhookEvent.mockResolvedValue({ id: "wh_3", alreadyEnqueued: false });
    inngestSend.mockRejectedValue(new Error("inngest is down"));

    const res = await POST(validRequest(JSON.stringify({ event: { event_hash: "hash_3" } })));

    expect(res.status).toBe(502);
    expect(ingestWebhookEvent).toHaveBeenCalledTimes(1);
    expect(markWebhookEventEnqueued).not.toHaveBeenCalled();
    expect(captureError).toHaveBeenCalled();
  });

  it("a retry that finds a persisted-but-unmarked duplicate re-attempts the enqueue and marks it, 200", async () => {
    mockEnv.DROPBOX_SIGN_WEBHOOK_SECRET = "sign-secret";
    ingestWebhookEvent.mockResolvedValue({ id: "wh_3", alreadyEnqueued: false });

    const res = await POST(validRequest(JSON.stringify({ event: { event_hash: "hash_3" } })));

    expect(res.status).toBe(200);
    expect(inngestSend).toHaveBeenCalledTimes(1);
    expect(markWebhookEventEnqueued).toHaveBeenCalledWith("wh_3");
  });
});
