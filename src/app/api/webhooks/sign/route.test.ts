/**
 * Dropbox Sign webhook route (T018): 503 when unconfigured, signature
 * verify paths, dedupe passthrough, 200-fast on success. See the stripe
 * route test for the mocking rationale (`ingestWebhookEvent`/`inngest.send`
 * mocked; DB/dedupe proven separately in src/modules/webhooks/index.test.ts).
 */
import { createHmac } from "node:crypto";
import { beforeEach, describe, expect, it, vi } from "vitest";

const { ingestWebhookEvent, inngestSend, mockEnv } = vi.hoisted(() => ({
  ingestWebhookEvent: vi.fn(),
  inngestSend: vi.fn(),
  mockEnv: { DROPBOX_SIGN_WEBHOOK_SECRET: undefined as string | undefined },
}));

vi.mock("@/modules/webhooks", () => ({ ingestWebhookEvent }));
vi.mock("@/jobs/client", () => ({ inngest: { send: inngestSend } }));
vi.mock("@/lib/env", () => ({ env: mockEnv }));

import { POST } from "./route";

const URL = "https://x.test/api/webhooks/sign";

function sign(secret: string, body: string): string {
  return createHmac("sha256", secret).update(body, "utf8").digest("hex");
}

beforeEach(() => {
  vi.clearAllMocks();
  mockEnv.DROPBOX_SIGN_WEBHOOK_SECRET = undefined;
});

describe("POST /api/webhooks/sign", () => {
  it("responds 503 when DROPBOX_SIGN_WEBHOOK_SECRET is absent", async () => {
    const res = await POST(new Request(URL, { method: "POST", body: "{}" }));
    expect(res.status).toBe(503);
    expect(ingestWebhookEvent).not.toHaveBeenCalled();
  });

  it("responds 400 on an invalid signature", async () => {
    mockEnv.DROPBOX_SIGN_WEBHOOK_SECRET = "sign-secret";
    ingestWebhookEvent.mockResolvedValue({ id: "wh_1", duplicate: false });

    const res = await POST(
      new Request(URL, {
        method: "POST",
        headers: { "x-dropbox-sign-signature": "deadbeef" },
        body: JSON.stringify({ event: { event_type: "signature_request_signed" } }),
      }),
    );

    expect(res.status).toBe(400);
    expect(ingestWebhookEvent).toHaveBeenCalledWith(
      expect.objectContaining({ source: "sign", signatureValid: false }),
    );
    expect(inngestSend).not.toHaveBeenCalled();
  });

  it("responds 200 and enqueues on a valid, new event", async () => {
    mockEnv.DROPBOX_SIGN_WEBHOOK_SECRET = "sign-secret";
    ingestWebhookEvent.mockResolvedValue({ id: "wh_2", duplicate: false });

    const body = JSON.stringify({ event: { event_type: "signature_request_signed", event_hash: "hash_1" } });
    const signature = sign("sign-secret", body);

    const res = await POST(
      new Request(URL, { method: "POST", headers: { "x-dropbox-sign-signature": signature }, body }),
    );

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true });
    expect(ingestWebhookEvent).toHaveBeenCalledWith(
      expect.objectContaining({ source: "sign", eventId: "hash_1", signatureValid: true }),
    );
    expect(inngestSend).toHaveBeenCalledWith(
      expect.objectContaining({ data: { webhookEventId: "wh_2" } }),
    );
  });

  it("responds 200 WITHOUT re-enqueueing on a valid, duplicate event", async () => {
    mockEnv.DROPBOX_SIGN_WEBHOOK_SECRET = "sign-secret";
    ingestWebhookEvent.mockResolvedValue({ id: "wh_2", duplicate: true });

    const body = JSON.stringify({ event: { event_type: "signature_request_signed", event_hash: "hash_1" } });
    const signature = sign("sign-secret", body);

    const res = await POST(
      new Request(URL, { method: "POST", headers: { "x-dropbox-sign-signature": signature }, body }),
    );

    expect(res.status).toBe(200);
    expect(inngestSend).not.toHaveBeenCalled();
  });
});
