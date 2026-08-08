/**
 * Stripe webhook route (T018): 503 when unconfigured, signature verify
 * paths, dedupe passthrough, 200-fast on success. `ingestWebhookEvent` and
 * `inngest.send` are mocked — the DB/dedupe behavior itself is proven
 * against real Postgres in src/modules/webhooks/index.test.ts; this file
 * is about the route's control flow.
 */
import { createHmac } from "node:crypto";
import { beforeEach, describe, expect, it, vi } from "vitest";

const { ingestWebhookEvent, inngestSend, mockEnv } = vi.hoisted(() => ({
  ingestWebhookEvent: vi.fn(),
  inngestSend: vi.fn(),
  mockEnv: { STRIPE_WEBHOOK_SECRET: undefined as string | undefined },
}));

vi.mock("@/modules/webhooks", () => ({ ingestWebhookEvent }));
vi.mock("@/jobs/client", () => ({ inngest: { send: inngestSend } }));
vi.mock("@/lib/env", () => ({ env: mockEnv }));

import { POST } from "./route";

function sign(secret: string, timestamp: number, body: string): string {
  return createHmac("sha256", secret).update(`${timestamp}.${body}`).digest("hex");
}

beforeEach(() => {
  vi.clearAllMocks();
  mockEnv.STRIPE_WEBHOOK_SECRET = undefined;
});

describe("POST /api/webhooks/stripe", () => {
  it("responds 503 when STRIPE_WEBHOOK_SECRET is absent", async () => {
    const res = await POST(new Request("https://x.test/api/webhooks/stripe", { method: "POST", body: "{}" }));
    expect(res.status).toBe(503);
    const body = await res.json();
    expect(body.error).toMatch(/not configured/);
    expect(ingestWebhookEvent).not.toHaveBeenCalled();
  });

  it("responds 400 and persists signatureValid:false on an invalid signature", async () => {
    mockEnv.STRIPE_WEBHOOK_SECRET = "whsec_test";
    ingestWebhookEvent.mockResolvedValue({ id: "wh_1", duplicate: false });

    const res = await POST(
      new Request("https://x.test/api/webhooks/stripe", {
        method: "POST",
        headers: { "stripe-signature": "t=1,v1=deadbeef" },
        body: JSON.stringify({ id: "evt_1" }),
      }),
    );

    expect(res.status).toBe(400);
    expect(ingestWebhookEvent).toHaveBeenCalledWith(
      expect.objectContaining({ source: "stripe", signatureValid: false }),
    );
    expect(inngestSend).not.toHaveBeenCalled();
  });

  it("responds 200 and enqueues on a valid, new event", async () => {
    mockEnv.STRIPE_WEBHOOK_SECRET = "whsec_test";
    ingestWebhookEvent.mockResolvedValue({ id: "wh_2", duplicate: false });

    const body = JSON.stringify({ id: "evt_2", type: "payment_intent.succeeded" });
    const timestamp = Math.floor(Date.now() / 1000);
    const signature = `t=${timestamp},v1=${sign("whsec_test", timestamp, body)}`;

    const res = await POST(
      new Request("https://x.test/api/webhooks/stripe", {
        method: "POST",
        headers: { "stripe-signature": signature },
        body,
      }),
    );

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true });
    expect(ingestWebhookEvent).toHaveBeenCalledWith(
      expect.objectContaining({ source: "stripe", eventId: "evt_2", signatureValid: true }),
    );
    expect(inngestSend).toHaveBeenCalledWith(
      expect.objectContaining({ data: { webhookEventId: "wh_2" } }),
    );
  });

  it("responds 200 WITHOUT re-enqueueing on a valid, duplicate event", async () => {
    mockEnv.STRIPE_WEBHOOK_SECRET = "whsec_test";
    ingestWebhookEvent.mockResolvedValue({ id: "wh_2", duplicate: true });

    const body = JSON.stringify({ id: "evt_2" });
    const timestamp = Math.floor(Date.now() / 1000);
    const signature = `t=${timestamp},v1=${sign("whsec_test", timestamp, body)}`;

    const res = await POST(
      new Request("https://x.test/api/webhooks/stripe", {
        method: "POST",
        headers: { "stripe-signature": signature },
        body,
      }),
    );

    expect(res.status).toBe(200);
    expect(inngestSend).not.toHaveBeenCalled();
  });
});
