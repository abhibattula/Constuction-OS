/**
 * `POST /api/share/[token]/request-refresh` route (T090): 503 when database
 * unconfigured, status-code mapping for each `ShareActionError.code`, and
 * the success shape. `requestRefresh` is mocked — domain behavior is
 * covered on real Postgres in src/modules/proposal/share-actions.test.ts.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const { requestRefresh, mockEnv, mockHasIntegration } = vi.hoisted(() => {
  const env = { DATABASE_CONFIGURED: true };
  return {
    requestRefresh: vi.fn(),
    mockEnv: env,
    mockHasIntegration: vi.fn((name: string) => (name === "database" ? mockEnv.DATABASE_CONFIGURED : false)),
  };
});

vi.mock("@/lib/env", () => ({ hasIntegration: mockHasIntegration }));
vi.mock("@/modules/proposal/share-actions", async () => {
  const actual = await vi.importActual<typeof import("@/modules/proposal/share-actions")>("@/modules/proposal/share-actions");
  return { ...actual, requestRefresh };
});

import { ShareActionError } from "@/modules/proposal/share-actions";
import { POST } from "./route";

function req(token: string): Request {
  return new Request(`https://x.test/api/share/${token}/request-refresh`, { method: "POST" });
}

function call(token: string) {
  return POST(req(token), { params: Promise.resolve({ token }) });
}

beforeEach(() => {
  vi.clearAllMocks();
  mockEnv.DATABASE_CONFIGURED = true;
});

describe("POST /api/share/[token]/request-refresh", () => {
  it("responds 503 when the database is not configured, without calling requestRefresh", async () => {
    mockEnv.DATABASE_CONFIGURED = false;
    const res = await call("tok");
    expect(res.status).toBe(503);
    expect(requestRefresh).not.toHaveBeenCalled();
  });

  it("responds 200 on success", async () => {
    requestRefresh.mockResolvedValue({ proposalId: "p1" });
    const res = await call("tok");
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, proposalId: "p1" });
    expect(requestRefresh).toHaveBeenCalledWith("tok");
  });

  it("responds 404 for not_found", async () => {
    requestRefresh.mockRejectedValue(new ShareActionError("nope", "not_found"));
    expect((await call("tok")).status).toBe(404);
  });

  it("responds 409 with the resolved state for terminal (e.g. not actually expired)", async () => {
    requestRefresh.mockRejectedValue(new ShareActionError("not expired", "terminal", "active"));
    const res = await call("tok");
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ code: "terminal", state: "active" });
  });

  it("responds 429 for rate_limited", async () => {
    requestRefresh.mockRejectedValue(new ShareActionError("slow down", "rate_limited"));
    expect((await call("tok")).status).toBe(429);
  });

  it("re-throws an unexpected error", async () => {
    requestRefresh.mockRejectedValue(new Error("boom"));
    await expect(call("tok")).rejects.toThrow("boom");
  });
});
