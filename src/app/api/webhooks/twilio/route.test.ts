/**
 * Twilio webhook route (T018): 503 when unconfigured, signature verify
 * paths, dedupe passthrough, 200-fast on success. See the stripe route
 * test for the mocking rationale (`ingestWebhookEvent`/`inngest.send`
 * mocked; DB/dedupe proven separately in src/modules/webhooks/index.test.ts).
 */
import { createHmac } from "node:crypto";
import { beforeEach, describe, expect, it, vi } from "vitest";

const { ingestWebhookEvent, inngestSend, mockEnv } = vi.hoisted(() => ({
  ingestWebhookEvent: vi.fn(),
  inngestSend: vi.fn(),
  mockEnv: { TWILIO_AUTH_TOKEN: undefined as string | undefined },
}));

vi.mock("@/modules/webhooks", () => ({ ingestWebhookEvent }));
vi.mock("@/jobs/client", () => ({ inngest: { send: inngestSend } }));
vi.mock("@/lib/env", () => ({ env: mockEnv }));

import { POST } from "./route";

const URL = "https://x.test/api/webhooks/twilio";

function sign(authToken: string, url: string, body: string): string {
  const params = new URLSearchParams(body);
  const data = [...params.entries()]
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .reduce((acc, [k, v]) => acc + k + v, url);
  return createHmac("sha1", authToken).update(data, "utf8").digest("base64");
}

beforeEach(() => {
  vi.clearAllMocks();
  mockEnv.TWILIO_AUTH_TOKEN = undefined;
});

describe("POST /api/webhooks/twilio", () => {
  it("responds 503 when TWILIO_AUTH_TOKEN is absent", async () => {
    const res = await POST(new Request(URL, { method: "POST", body: "Body=hi" }));
    expect(res.status).toBe(503);
    expect(ingestWebhookEvent).not.toHaveBeenCalled();
  });

  it("responds 400 on an invalid signature", async () => {
    mockEnv.TWILIO_AUTH_TOKEN = "test-auth-token";
    ingestWebhookEvent.mockResolvedValue({ id: "wh_1", duplicate: false });

    const res = await POST(
      new Request(URL, {
        method: "POST",
        headers: { "x-twilio-signature": "not-a-valid-signature" },
        body: "MessageSid=SM1&Body=hi",
      }),
    );

    expect(res.status).toBe(400);
    expect(ingestWebhookEvent).toHaveBeenCalledWith(
      expect.objectContaining({ source: "twilio", signatureValid: false }),
    );
    expect(inngestSend).not.toHaveBeenCalled();
  });

  it("responds 200 and enqueues on a valid, new event", async () => {
    mockEnv.TWILIO_AUTH_TOKEN = "test-auth-token";
    ingestWebhookEvent.mockResolvedValue({ id: "wh_2", duplicate: false });

    const body = "MessageSid=SM2&Body=STOP&From=%2B15551234567";
    const signature = sign("test-auth-token", URL, body);

    const res = await POST(
      new Request(URL, { method: "POST", headers: { "x-twilio-signature": signature }, body }),
    );

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true });
    expect(ingestWebhookEvent).toHaveBeenCalledWith(
      expect.objectContaining({ source: "twilio", eventId: "SM2", signatureValid: true }),
    );
    expect(inngestSend).toHaveBeenCalledWith(
      expect.objectContaining({ data: { webhookEventId: "wh_2" } }),
    );
  });

  it("responds 200 WITHOUT re-enqueueing on a valid, duplicate event", async () => {
    mockEnv.TWILIO_AUTH_TOKEN = "test-auth-token";
    ingestWebhookEvent.mockResolvedValue({ id: "wh_2", duplicate: true });

    const body = "MessageSid=SM2&Body=STOP";
    const signature = sign("test-auth-token", URL, body);

    const res = await POST(
      new Request(URL, { method: "POST", headers: { "x-twilio-signature": signature }, body }),
    );

    expect(res.status).toBe(200);
    expect(inngestSend).not.toHaveBeenCalled();
  });
});
