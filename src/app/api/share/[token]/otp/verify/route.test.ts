/**
 * `POST /api/share/[token]/otp/verify` route (T048): 503 when database
 * unconfigured, zod 400 on a malformed body, status-code mapping for each
 * `OtpDomainError.code`, the success shape, and — the one thing unique to
 * this route versus the others — that a successful verify sets the signing
 * grant as an HttpOnly cookie. `verifyOtp` is mocked — domain behavior is
 * covered on real Postgres in src/modules/contract/otp.test.ts.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const { verifyOtp, mockEnv, mockHasIntegration } = vi.hoisted(() => {
  const env = { DATABASE_CONFIGURED: true, NODE_ENV: "test" };
  return {
    verifyOtp: vi.fn(),
    mockEnv: env,
    mockHasIntegration: vi.fn((name: string) => (name === "database" ? mockEnv.DATABASE_CONFIGURED : false)),
  };
});

vi.mock("@/lib/env", () => ({ env: mockEnv, hasIntegration: mockHasIntegration }));
vi.mock("@/modules/contract/otp", async () => {
  const actual = await vi.importActual<typeof import("@/modules/contract/otp")>("@/modules/contract/otp");
  return { ...actual, verifyOtp };
});

import { OtpDomainError, SIGNING_GRANT_COOKIE_NAME } from "@/modules/contract/otp";
import { POST } from "./route";

function req(token: string, body: unknown): Request {
  return new Request(`https://x.test/api/share/${token}/otp/verify`, {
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

describe("POST /api/share/[token]/otp/verify", () => {
  it("responds 503 when the database is not configured, without calling verifyOtp", async () => {
    mockEnv.DATABASE_CONFIGURED = false;
    const res = await call("tok", { code: "0000" });
    expect(res.status).toBe(503);
    expect(verifyOtp).not.toHaveBeenCalled();
  });

  it("responds 400 for a malformed body (missing code)", async () => {
    const res = await call("tok", {});
    expect(res.status).toBe(400);
    expect(verifyOtp).not.toHaveBeenCalled();
  });

  it("responds 200 and sets the signing grant cookie on success", async () => {
    verifyOtp.mockResolvedValue({ grant: "prop-1.stub.9999999999.deadbeef", mode: "stub" });
    const res = await call("tok", { code: "0000" });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, mode: "stub" });
    expect(verifyOtp).toHaveBeenCalledWith("tok", "0000");

    const setCookie = res.headers.get("set-cookie") ?? "";
    expect(setCookie).toContain(`${SIGNING_GRANT_COOKIE_NAME}=`);
    expect(setCookie.toLowerCase()).toContain("httponly");
  });

  it("responds 404 for not_found", async () => {
    verifyOtp.mockRejectedValue(new OtpDomainError("nope", "not_found"));
    expect((await call("tok", { code: "0000" })).status).toBe(404);
  });

  it("responds 400 for invalid_code", async () => {
    verifyOtp.mockRejectedValue(new OtpDomainError("wrong code", "invalid_code"));
    expect((await call("tok", { code: "1234" })).status).toBe(400);
  });

  it("responds 400 for expired", async () => {
    verifyOtp.mockRejectedValue(new OtpDomainError("expired", "expired"));
    expect((await call("tok", { code: "123456" })).status).toBe(400);
  });

  it("responds 429 for attempts_exceeded", async () => {
    verifyOtp.mockRejectedValue(new OtpDomainError("too many attempts", "attempts_exceeded"));
    expect((await call("tok", { code: "123456" })).status).toBe(429);
  });

  it("responds 409 with the resolved state for terminal", async () => {
    verifyOtp.mockRejectedValue(new OtpDomainError("no longer active", "terminal", "signed"));
    const res = await call("tok", { code: "0000" });
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ code: "terminal", state: "signed" });
  });

  it("re-throws an unexpected error", async () => {
    verifyOtp.mockRejectedValue(new Error("boom"));
    await expect(call("tok", { code: "0000" })).rejects.toThrow("boom");
  });
});
