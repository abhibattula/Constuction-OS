/**
 * Stripe webhook route (T018 + fix round 1): 503 when unconfigured,
 * signature verify paths, dedupe passthrough, 200-fast on success, and the
 * two fix-round-1 properties:
 *   (1) an invalid-signature attempt is NEVER persisted under the
 *       payload's real event id (always eventId:null) — so it can never
 *       block a later, correctly-signed delivery of that same event.
 *   (2) "persisted" != "enqueued" — an enqueue failure returns 5xx (so the
 *       provider retries) without marking the row enqueued; a retry that
 *       finds an unmarked duplicate still re-attempts the enqueue.
 * `ingestWebhookEvent`/`markWebhookEventEnqueued` and `inngest.send` are
 * mocked — the DB/dedupe/marker behavior itself is proven against real
 * Postgres in src/modules/webhooks/index.test.ts; this file is about the
 * route's control flow.
 */
import { createHmac } from "node:crypto";
import { beforeEach, describe, expect, it, vi } from "vitest";

const { ingestWebhookEvent, markWebhookEventEnqueued, inngestSend, captureError, mockEnv } = vi.hoisted(
  () => ({
    ingestWebhookEvent: vi.fn(),
    markWebhookEventEnqueued: vi.fn(),
    inngestSend: vi.fn(),
    captureError: vi.fn(),
    mockEnv: {
      STRIPE_WEBHOOK_SECRET: undefined as string | undefined,
      STRIPE_CONNECT_WEBHOOK_SECRET: undefined as string | undefined,
    },
  }),
);

vi.mock("@/modules/webhooks", () => ({ ingestWebhookEvent, markWebhookEventEnqueued }));
vi.mock("@/jobs/client", () => ({ inngest: { send: inngestSend } }));
vi.mock("@/lib/env", () => ({ env: mockEnv }));
vi.mock("@/lib/observability", () => ({ captureError }));

import { POST } from "./route";

function sign(secret: string, timestamp: number, body: string): string {
  return createHmac("sha256", secret).update(`${timestamp}.${body}`).digest("hex");
}

function validRequest(body: string, secret = "whsec_test"): Request {
  const timestamp = Math.floor(Date.now() / 1000);
  const signature = `t=${timestamp},v1=${sign(secret, timestamp, body)}`;
  return new Request("https://x.test/api/webhooks/stripe", {
    method: "POST",
    headers: { "stripe-signature": signature },
    body,
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  mockEnv.STRIPE_WEBHOOK_SECRET = undefined;
  mockEnv.STRIPE_CONNECT_WEBHOOK_SECRET = undefined;
  markWebhookEventEnqueued.mockResolvedValue(undefined);
  inngestSend.mockResolvedValue(undefined);
});

describe("POST /api/webhooks/stripe", () => {
  it("responds 503 when NEITHER STRIPE_WEBHOOK_SECRET nor STRIPE_CONNECT_WEBHOOK_SECRET is set", async () => {
    const res = await POST(new Request("https://x.test/api/webhooks/stripe", { method: "POST", body: "{}" }));
    expect(res.status).toBe(503);
    const body = await res.json();
    expect(body.error).toMatch(/not configured/);
    expect(ingestWebhookEvent).not.toHaveBeenCalled();
  });

  it("responds 400 and persists signatureValid:false with eventId:null on an invalid signature (never the real id)", async () => {
    mockEnv.STRIPE_WEBHOOK_SECRET = "whsec_test";
    ingestWebhookEvent.mockResolvedValue({ id: "wh_1", alreadyEnqueued: false });

    const res = await POST(
      new Request("https://x.test/api/webhooks/stripe", {
        method: "POST",
        headers: { "stripe-signature": "t=1,v1=deadbeef" },
        body: JSON.stringify({ id: "evt_1" }),
      }),
    );

    expect(res.status).toBe(400);
    expect(ingestWebhookEvent).toHaveBeenCalledWith(
      expect.objectContaining({ source: "stripe", eventId: null, signatureValid: false }),
    );
    expect(inngestSend).not.toHaveBeenCalled();
  });

  it("responds 200 and enqueues on a valid, new event signed with the PLATFORM secret", async () => {
    mockEnv.STRIPE_WEBHOOK_SECRET = "whsec_test";
    ingestWebhookEvent.mockResolvedValue({ id: "wh_2", alreadyEnqueued: false });

    const res = await POST(validRequest(JSON.stringify({ id: "evt_2", type: "payment_intent.succeeded" })));

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true });
    expect(ingestWebhookEvent).toHaveBeenCalledWith(
      expect.objectContaining({ source: "stripe", eventId: "evt_2", signatureValid: true, verifiedSecret: "platform" }),
    );
    expect(inngestSend).toHaveBeenCalledWith(
      expect.objectContaining({ data: { webhookEventId: "wh_2" } }),
    );
    expect(markWebhookEventEnqueued).toHaveBeenCalledWith("wh_2");
  });

  it(
    "code review fix round 1, Finding 3: a direct-charge/account.updated event signed with the CONNECT secret " +
      "verifies (this is how every real payment event actually arrives)",
    async () => {
      mockEnv.STRIPE_WEBHOOK_SECRET = "whsec_platform";
      mockEnv.STRIPE_CONNECT_WEBHOOK_SECRET = "whsec_connect";
      ingestWebhookEvent.mockResolvedValue({ id: "wh_connect", alreadyEnqueued: false });

      const res = await POST(validRequest(JSON.stringify({ id: "evt_connect", type: "payment_intent.succeeded" }), "whsec_connect"));

      expect(res.status).toBe(200);
      expect(ingestWebhookEvent).toHaveBeenCalledWith(
        expect.objectContaining({ source: "stripe", eventId: "evt_connect", signatureValid: true, verifiedSecret: "connect" }),
      );
    },
  );

  it("a signature that matches NEITHER the platform NOR the connect secret still 400s", async () => {
    mockEnv.STRIPE_WEBHOOK_SECRET = "whsec_platform";
    mockEnv.STRIPE_CONNECT_WEBHOOK_SECRET = "whsec_connect";
    ingestWebhookEvent.mockResolvedValue({ id: "wh_wrong", alreadyEnqueued: false });

    const res = await POST(validRequest(JSON.stringify({ id: "evt_wrong" }), "whsec_totally_different"));

    expect(res.status).toBe(400);
    expect(ingestWebhookEvent).toHaveBeenCalledWith(
      expect.objectContaining({ source: "stripe", eventId: null, signatureValid: false }),
    );
  });

  it("responds 200 WITHOUT re-enqueueing a true duplicate (already marked enqueued)", async () => {
    mockEnv.STRIPE_WEBHOOK_SECRET = "whsec_test";
    ingestWebhookEvent.mockResolvedValue({ id: "wh_2", alreadyEnqueued: true });

    const res = await POST(validRequest(JSON.stringify({ id: "evt_2" })));

    expect(res.status).toBe(200);
    expect(inngestSend).not.toHaveBeenCalled();
    expect(markWebhookEventEnqueued).not.toHaveBeenCalled();
  });

  it("an invalid attempt does not block a later valid delivery of the same event id", async () => {
    mockEnv.STRIPE_WEBHOOK_SECRET = "whsec_test";
    ingestWebhookEvent.mockResolvedValueOnce({ id: "wh_invalid", alreadyEnqueued: false });

    const badRes = await POST(
      new Request("https://x.test/api/webhooks/stripe", {
        method: "POST",
        headers: { "stripe-signature": "t=1,v1=deadbeef" },
        body: JSON.stringify({ id: "evt_shared" }),
      }),
    );
    expect(badRes.status).toBe(400);
    expect(ingestWebhookEvent).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({ eventId: null, signatureValid: false }),
    );

    ingestWebhookEvent.mockResolvedValueOnce({ id: "wh_valid", alreadyEnqueued: false });
    const goodRes = await POST(validRequest(JSON.stringify({ id: "evt_shared" })));

    expect(goodRes.status).toBe(200);
    expect(ingestWebhookEvent).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({ eventId: "evt_shared", signatureValid: true }),
    );
    expect(inngestSend).toHaveBeenCalledWith(
      expect.objectContaining({ data: { webhookEventId: "wh_valid" } }),
    );
  });

  it("responds 502 when the enqueue fails, and does NOT mark the row enqueued (row stays persisted-but-unmarked)", async () => {
    mockEnv.STRIPE_WEBHOOK_SECRET = "whsec_test";
    ingestWebhookEvent.mockResolvedValue({ id: "wh_3", alreadyEnqueued: false });
    inngestSend.mockRejectedValue(new Error("inngest is down"));

    const res = await POST(validRequest(JSON.stringify({ id: "evt_3" })));

    expect(res.status).toBe(502);
    expect(ingestWebhookEvent).toHaveBeenCalledTimes(1); // the row IS persisted
    expect(markWebhookEventEnqueued).not.toHaveBeenCalled(); // but never marked enqueued
    expect(captureError).toHaveBeenCalled();
  });

  it("a retry that finds a persisted-but-unmarked duplicate re-attempts the enqueue and marks it, 200", async () => {
    mockEnv.STRIPE_WEBHOOK_SECRET = "whsec_test";
    // alreadyEnqueued:false simulates ingestWebhookEvent finding the SAME
    // (source, eventId) row from a prior failed attempt, still unmarked.
    ingestWebhookEvent.mockResolvedValue({ id: "wh_3", alreadyEnqueued: false });

    const res = await POST(validRequest(JSON.stringify({ id: "evt_3" })));

    expect(res.status).toBe(200);
    expect(inngestSend).toHaveBeenCalledTimes(1);
    expect(markWebhookEventEnqueued).toHaveBeenCalledWith("wh_3");
  });
});
