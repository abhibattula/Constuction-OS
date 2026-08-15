/**
 * Twilio webhook route (T018 + fix round 1): 503 when unconfigured,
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
    mockEnv: { TWILIO_AUTH_TOKEN: undefined as string | undefined },
  }),
);

vi.mock("@/modules/webhooks", () => ({ ingestWebhookEvent, markWebhookEventEnqueued }));
vi.mock("@/jobs/client", () => ({ inngest: { send: inngestSend } }));
vi.mock("@/lib/env", () => ({ env: mockEnv }));
vi.mock("@/lib/observability", () => ({ captureError }));

import { POST } from "./route";

const URL = "https://x.test/api/webhooks/twilio";

function sign(authToken: string, url: string, body: string): string {
  const params = new URLSearchParams(body);
  const data = [...params.entries()]
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .reduce((acc, [k, v]) => acc + k + v, url);
  return createHmac("sha1", authToken).update(data, "utf8").digest("base64");
}

function validRequest(body: string, authToken = "test-auth-token"): Request {
  const signature = sign(authToken, URL, body);
  return new Request(URL, { method: "POST", headers: { "x-twilio-signature": signature }, body });
}

beforeEach(() => {
  vi.clearAllMocks();
  mockEnv.TWILIO_AUTH_TOKEN = undefined;
  markWebhookEventEnqueued.mockResolvedValue(undefined);
  inngestSend.mockResolvedValue(undefined);
});

describe("POST /api/webhooks/twilio", () => {
  it("responds 503 when TWILIO_AUTH_TOKEN is absent", async () => {
    const res = await POST(new Request(URL, { method: "POST", body: "Body=hi" }));
    expect(res.status).toBe(503);
    expect(ingestWebhookEvent).not.toHaveBeenCalled();
  });

  it("responds 400 and persists with eventId:null on an invalid signature (never the real id)", async () => {
    mockEnv.TWILIO_AUTH_TOKEN = "test-auth-token";
    ingestWebhookEvent.mockResolvedValue({ id: "wh_1", alreadyEnqueued: false });

    const res = await POST(
      new Request(URL, {
        method: "POST",
        headers: { "x-twilio-signature": "not-a-valid-signature" },
        body: "MessageSid=SM1&Body=hi",
      }),
    );

    expect(res.status).toBe(400);
    expect(ingestWebhookEvent).toHaveBeenCalledWith(
      expect.objectContaining({ source: "twilio", eventId: null, signatureValid: false }),
    );
    expect(inngestSend).not.toHaveBeenCalled();
  });

  it("responds 200 and enqueues on a valid, new event", async () => {
    mockEnv.TWILIO_AUTH_TOKEN = "test-auth-token";
    ingestWebhookEvent.mockResolvedValue({ id: "wh_2", alreadyEnqueued: false });

    const res = await POST(validRequest("MessageSid=SM2&Body=STOP&From=%2B15551234567"));

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true });
    expect(ingestWebhookEvent).toHaveBeenCalledWith(
      expect.objectContaining({ source: "twilio", eventId: "SM2", signatureValid: true }),
    );
    expect(inngestSend).toHaveBeenCalledWith(
      expect.objectContaining({ data: { webhookEventId: "wh_2" } }),
    );
    expect(markWebhookEventEnqueued).toHaveBeenCalledWith("wh_2");
  });

  it("hands ingest a key per EVENT, so a second status callback for the same message is not a replay", async () => {
    mockEnv.TWILIO_AUTH_TOKEN = "test-auth-token";
    ingestWebhookEvent.mockResolvedValue({ id: "wh_status", alreadyEnqueued: false });

    await POST(validRequest("MessageSid=SM_status&MessageStatus=sent"));
    await POST(validRequest("MessageSid=SM_status&MessageStatus=delivered"));

    // Keyed on MessageSid alone these were one event, and `delivered` was
    // dropped as a duplicate — see ./event-id.ts and ./status-lifecycle.test.ts.
    expect(ingestWebhookEvent).toHaveBeenNthCalledWith(1, expect.objectContaining({ eventId: "SM_status:sent" }));
    expect(ingestWebhookEvent).toHaveBeenNthCalledWith(2, expect.objectContaining({ eventId: "SM_status:delivered" }));
  });

  it("responds 200 WITHOUT re-enqueueing a true duplicate (already marked enqueued)", async () => {
    mockEnv.TWILIO_AUTH_TOKEN = "test-auth-token";
    ingestWebhookEvent.mockResolvedValue({ id: "wh_2", alreadyEnqueued: true });

    const res = await POST(validRequest("MessageSid=SM2&Body=STOP"));

    expect(res.status).toBe(200);
    expect(inngestSend).not.toHaveBeenCalled();
    expect(markWebhookEventEnqueued).not.toHaveBeenCalled();
  });

  it("an invalid attempt does not block a later valid delivery of the same event id", async () => {
    mockEnv.TWILIO_AUTH_TOKEN = "test-auth-token";
    ingestWebhookEvent.mockResolvedValueOnce({ id: "wh_invalid", alreadyEnqueued: false });

    const badRes = await POST(
      new Request(URL, {
        method: "POST",
        headers: { "x-twilio-signature": "bad" },
        body: "MessageSid=SM_shared&Body=hi",
      }),
    );
    expect(badRes.status).toBe(400);
    expect(ingestWebhookEvent).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({ eventId: null, signatureValid: false }),
    );

    ingestWebhookEvent.mockResolvedValueOnce({ id: "wh_valid", alreadyEnqueued: false });
    const goodRes = await POST(validRequest("MessageSid=SM_shared&Body=hi"));

    expect(goodRes.status).toBe(200);
    expect(ingestWebhookEvent).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({ eventId: "SM_shared", signatureValid: true }),
    );
    expect(inngestSend).toHaveBeenCalledWith(
      expect.objectContaining({ data: { webhookEventId: "wh_valid" } }),
    );
  });

  it("responds 502 when the enqueue fails, and does NOT mark the row enqueued", async () => {
    mockEnv.TWILIO_AUTH_TOKEN = "test-auth-token";
    ingestWebhookEvent.mockResolvedValue({ id: "wh_3", alreadyEnqueued: false });
    inngestSend.mockRejectedValue(new Error("inngest is down"));

    const res = await POST(validRequest("MessageSid=SM3&Body=hi"));

    expect(res.status).toBe(502);
    expect(ingestWebhookEvent).toHaveBeenCalledTimes(1);
    expect(markWebhookEventEnqueued).not.toHaveBeenCalled();
    expect(captureError).toHaveBeenCalled();
  });

  it("a retry that finds a persisted-but-unmarked duplicate re-attempts the enqueue and marks it, 200", async () => {
    mockEnv.TWILIO_AUTH_TOKEN = "test-auth-token";
    ingestWebhookEvent.mockResolvedValue({ id: "wh_3", alreadyEnqueued: false });

    const res = await POST(validRequest("MessageSid=SM3&Body=hi"));

    expect(res.status).toBe(200);
    expect(inngestSend).toHaveBeenCalledTimes(1);
    expect(markWebhookEventEnqueued).toHaveBeenCalledWith("wh_3");
  });
});
