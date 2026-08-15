/**
 * `POST /api/share/[token]/otp/request` route (T048): 503 when database
 * unconfigured, status-code mapping for each `OtpDomainError.code`, and the
 * success shape. `requestOtp` is mocked — domain behavior itself is covered
 * on real Postgres in src/modules/contract/otp.test.ts.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const { requestOtp, mockEnv, mockHasIntegration } = vi.hoisted(() => {
  const env = { DATABASE_CONFIGURED: true };
  return {
    requestOtp: vi.fn(),
    mockEnv: env,
    mockHasIntegration: vi.fn((name: string) => (name === "database" ? mockEnv.DATABASE_CONFIGURED : false)),
  };
});

vi.mock("@/lib/env", () => ({ hasIntegration: mockHasIntegration }));
vi.mock("@/modules/contract/otp", async () => {
  const actual = await vi.importActual<typeof import("@/modules/contract/otp")>("@/modules/contract/otp");
  return { ...actual, requestOtp };
});

import { OtpDomainError } from "@/modules/contract/otp";
import { POST } from "./route";

function req(token: string): Request {
  return new Request(`https://x.test/api/share/${token}/otp/request`, { method: "POST" });
}

function call(token: string) {
  return POST(req(token), { params: Promise.resolve({ token }) });
}

beforeEach(() => {
  vi.clearAllMocks();
  mockEnv.DATABASE_CONFIGURED = true;
});

describe("POST /api/share/[token]/otp/request", () => {
  it("responds 503 when the database is not configured, without calling requestOtp", async () => {
    mockEnv.DATABASE_CONFIGURED = false;
    const res = await call("tok");
    expect(res.status).toBe(503);
    expect(requestOtp).not.toHaveBeenCalled();
  });

  it("responds 200 with the mode on success (stub)", async () => {
    requestOtp.mockResolvedValue({ mode: "stub" });
    const res = await call("tok");
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, mode: "stub" });
    expect(requestOtp).toHaveBeenCalledWith("tok");
  });

  it("responds 200 with deliveryUnavailable for a real mode with no configured delivery channel", async () => {
    requestOtp.mockResolvedValue({ mode: "otp_sms", deliveryUnavailable: true });
    const res = await call("tok");
    expect(await res.json()).toEqual({ ok: true, mode: "otp_sms", deliveryUnavailable: true });
  });

  it("responds 404 for not_found", async () => {
    requestOtp.mockRejectedValue(new OtpDomainError("nope", "not_found"));
    expect((await call("tok")).status).toBe(404);
  });

  it("responds 409 with the resolved state for terminal", async () => {
    requestOtp.mockRejectedValue(new OtpDomainError("no longer active", "terminal", "declined"));
    const res = await call("tok");
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ code: "terminal", state: "declined" });
  });

  it("responds 409 for wrong_state", async () => {
    requestOtp.mockRejectedValue(new OtpDomainError("select an option first", "wrong_state"));
    expect((await call("tok")).status).toBe(409);
  });

  it("responds 429 for rate_limited", async () => {
    requestOtp.mockRejectedValue(new OtpDomainError("slow down", "rate_limited"));
    expect((await call("tok")).status).toBe(429);
  });

  it("re-throws an unexpected error", async () => {
    requestOtp.mockRejectedValue(new Error("boom"));
    await expect(call("tok")).rejects.toThrow("boom");
  });
});
