/**
 * `POST /api/share/[token]/question` route (T047): 503 when database
 * unconfigured, status-code mapping for each `ShareActionError.code`
 * (not_found -> 404, terminal -> 409, invalid_message -> 400,
 * rate_limited -> 429), zod-thrown validation -> 400, and the success
 * shape. `askQuestion` is mocked — the domain behavior itself (lead
 * threading, notification, rate limiting) is covered on real Postgres in
 * src/modules/proposal/share-actions.test.ts; this file is about the
 * route's own control flow.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";

const { askQuestion, mockEnv, mockHasIntegration } = vi.hoisted(() => {
  const env = { DATABASE_CONFIGURED: true };
  return {
    askQuestion: vi.fn(),
    mockEnv: env,
    mockHasIntegration: vi.fn((name: string) => (name === "database" ? mockEnv.DATABASE_CONFIGURED : false)),
  };
});

vi.mock("@/lib/env", () => ({ hasIntegration: mockHasIntegration }));
vi.mock("@/modules/proposal/share-actions", async () => {
  const actual = await vi.importActual<typeof import("@/modules/proposal/share-actions")>("@/modules/proposal/share-actions");
  return { ...actual, askQuestion };
});

import { ShareActionError } from "@/modules/proposal/share-actions";
import { POST } from "./route";

function req(token: string, body: unknown): Request {
  return new Request(`https://x.test/api/share/${token}/question`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}

function call(token: string, body: unknown) {
  return POST(req(token, body), { params: Promise.resolve({ token }) });
}

beforeEach(() => {
  vi.clearAllMocks();
  mockEnv.DATABASE_CONFIGURED = true;
});

describe("POST /api/share/[token]/question", () => {
  it("responds 503 when the database is not configured, without calling askQuestion", async () => {
    mockEnv.DATABASE_CONFIGURED = false;
    const res = await call("tok", { message: "Hi" });
    expect(res.status).toBe(503);
    expect(askQuestion).not.toHaveBeenCalled();
  });

  it("responds 200 on success", async () => {
    askQuestion.mockResolvedValue({ proposalId: "p1" });
    const res = await call("tok", { message: "Can we move the start date?" });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true });
    expect(askQuestion).toHaveBeenCalledWith("tok", { message: "Can we move the start date?" });
  });

  it("responds 404 for not_found", async () => {
    askQuestion.mockRejectedValue(new ShareActionError("nope", "not_found"));
    const res = await call("tok", { message: "Hi" });
    expect(res.status).toBe(404);
  });

  it("responds 409 with the terminal state for terminal", async () => {
    askQuestion.mockRejectedValue(new ShareActionError("no longer active", "terminal", "declined"));
    const res = await call("tok", { message: "Hi" });
    expect(res.status).toBe(409);
    const body = await res.json();
    expect(body).toMatchObject({ code: "terminal", state: "declined" });
  });

  it("responds 400 for invalid_message", async () => {
    askQuestion.mockRejectedValue(new ShareActionError("no lead to thread into", "invalid_message"));
    const res = await call("tok", { message: "Hi" });
    expect(res.status).toBe(400);
  });

  it("responds 429 for rate_limited", async () => {
    askQuestion.mockRejectedValue(new ShareActionError("slow down", "rate_limited"));
    const res = await call("tok", { message: "Hi" });
    expect(res.status).toBe(429);
  });

  it("responds 400 for a ZodError thrown by the domain call (e.g. empty message)", async () => {
    askQuestion.mockRejectedValue(new z.ZodError([]));
    const res = await call("tok", { message: "" });
    expect(res.status).toBe(400);
  });

  it("re-throws an unexpected error", async () => {
    askQuestion.mockRejectedValue(new Error("boom"));
    await expect(call("tok", { message: "Hi" })).rejects.toThrow("boom");
  });
});
