/**
 * `POST /api/share/[token]/select-option` route (T047): 503 when database
 * unconfigured, status-code mapping for each `ShareActionError.code`
 * (not_found -> 404, terminal -> 409, invalid_option -> 400,
 * rate_limited -> 429), zod-thrown validation -> 400, and the success
 * shape. `selectOption` is mocked — the domain behavior itself (single-
 * selected invariant, rate limiting, etc.) is covered on real Postgres in
 * src/modules/proposal/share-actions.test.ts; this file is about the
 * route's own control flow.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";

const { selectOption, mockEnv, mockHasIntegration } = vi.hoisted(() => {
  const env = { DATABASE_CONFIGURED: true };
  return {
    selectOption: vi.fn(),
    mockEnv: env,
    mockHasIntegration: vi.fn((name: string) => (name === "database" ? mockEnv.DATABASE_CONFIGURED : false)),
  };
});

vi.mock("@/lib/env", () => ({ hasIntegration: mockHasIntegration }));
vi.mock("@/modules/proposal/share-actions", async () => {
  const actual = await vi.importActual<typeof import("@/modules/proposal/share-actions")>("@/modules/proposal/share-actions");
  return { ...actual, selectOption };
});

import { ShareActionError } from "@/modules/proposal/share-actions";
import { POST } from "./route";

function req(token: string, body: unknown): Request {
  return new Request(`https://x.test/api/share/${token}/select-option`, {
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

describe("POST /api/share/[token]/select-option", () => {
  it("responds 503 when the database is not configured, without calling selectOption", async () => {
    mockEnv.DATABASE_CONFIGURED = false;
    const res = await call("tok", { tier: "good" });
    expect(res.status).toBe(503);
    expect(selectOption).not.toHaveBeenCalled();
  });

  it("responds 200 with the selected tier on success", async () => {
    selectOption.mockResolvedValue({ proposalId: "p1", selectedTier: "good" });
    const res = await call("tok", { tier: "good" });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, selectedTier: "good" });
    expect(selectOption).toHaveBeenCalledWith("tok", { tier: "good" });
  });

  it("responds 404 for not_found", async () => {
    selectOption.mockRejectedValue(new ShareActionError("nope", "not_found"));
    const res = await call("tok", { tier: "good" });
    expect(res.status).toBe(404);
  });

  it("responds 409 with the terminal state for terminal", async () => {
    selectOption.mockRejectedValue(new ShareActionError("no longer active", "terminal", "signed"));
    const res = await call("tok", { tier: "good" });
    expect(res.status).toBe(409);
    const body = await res.json();
    expect(body).toMatchObject({ code: "terminal", state: "signed" });
  });

  it("responds 400 for invalid_option", async () => {
    selectOption.mockRejectedValue(new ShareActionError("no such tier", "invalid_option"));
    const res = await call("tok", { tier: "good" });
    expect(res.status).toBe(400);
  });

  it("responds 429 for rate_limited", async () => {
    selectOption.mockRejectedValue(new ShareActionError("slow down", "rate_limited"));
    const res = await call("tok", { tier: "good" });
    expect(res.status).toBe(429);
  });

  it("responds 400 for a ZodError thrown by the domain call (invalid tier shape)", async () => {
    selectOption.mockRejectedValue(new z.ZodError([]));
    const res = await call("tok", { tier: "premium" });
    expect(res.status).toBe(400);
  });

  it("re-throws an unexpected error", async () => {
    selectOption.mockRejectedValue(new Error("boom"));
    await expect(call("tok", { tier: "good" })).rejects.toThrow("boom");
  });
});
