/**
 * `POST /api/share/[token]/pay` route (T051): 503 when database
 * unconfigured, status-code mapping for each `PayDomainError.code`, and the
 * success shape. `createOrResumeDepositIntent` is mocked — domain behavior
 * itself is covered on real Postgres in src/modules/payment/pay.test.ts.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const { createOrResumeDepositIntent, mockEnv, mockHasIntegration } = vi.hoisted(() => {
  const env = { DATABASE_CONFIGURED: true };
  return {
    createOrResumeDepositIntent: vi.fn(),
    mockEnv: env,
    mockHasIntegration: vi.fn((name: string) => (name === "database" ? mockEnv.DATABASE_CONFIGURED : false)),
  };
});

vi.mock("@/lib/env", () => ({ hasIntegration: mockHasIntegration }));
vi.mock("@/modules/payment/pay", async () => {
  const actual = await vi.importActual<typeof import("@/modules/payment/pay")>("@/modules/payment/pay");
  return { ...actual, createOrResumeDepositIntent };
});

import { PayDomainError } from "@/modules/payment/pay";
import { POST } from "./route";

function call(token: string) {
  return POST(new Request(`https://x.test/api/share/${token}/pay`, { method: "POST" }), { params: Promise.resolve({ token }) });
}

beforeEach(() => {
  vi.clearAllMocks();
  mockEnv.DATABASE_CONFIGURED = true;
});

describe("POST /api/share/[token]/pay", () => {
  it("responds 503 when the database is not configured, without calling createOrResumeDepositIntent", async () => {
    mockEnv.DATABASE_CONFIGURED = false;
    const res = await call("tok");
    expect(res.status).toBe(503);
    expect(createOrResumeDepositIntent).not.toHaveBeenCalled();
  });

  it("responds 200 with the client secret on success", async () => {
    createOrResumeDepositIntent.mockResolvedValue({ clientSecret: "pi_1_secret", accountId: "acct_1", amountCents: 10_000, paymentId: "pay_1" });
    const res = await call("tok");
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, clientSecret: "pi_1_secret", accountId: "acct_1", amountCents: 10_000, paymentId: "pay_1" });
    expect(createOrResumeDepositIntent).toHaveBeenCalledWith("tok");
  });

  it("responds 404 for not_found", async () => {
    createOrResumeDepositIntent.mockRejectedValue(new PayDomainError("nope", "not_found"));
    expect((await call("tok")).status).toBe(404);
  });

  it("responds 409 with the resolved state for wrong_state", async () => {
    createOrResumeDepositIntent.mockRejectedValue(new PayDomainError("not signed yet", "wrong_state", "active"));
    const res = await call("tok");
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ code: "wrong_state", state: "active" });
  });

  it("responds 409 for already_paid", async () => {
    createOrResumeDepositIntent.mockRejectedValue(new PayDomainError("already paid", "already_paid"));
    expect((await call("tok")).status).toBe(409);
  });

  it("responds 503 for stripe_not_configured — never a fake success", async () => {
    createOrResumeDepositIntent.mockRejectedValue(new PayDomainError("payments not configured", "stripe_not_configured"));
    expect((await call("tok")).status).toBe(503);
  });

  it("responds 503 for connect_not_ready", async () => {
    createOrResumeDepositIntent.mockRejectedValue(new PayDomainError("connect not ready", "connect_not_ready"));
    expect((await call("tok")).status).toBe(503);
  });

  it("responds 409 for no_deposit_due", async () => {
    createOrResumeDepositIntent.mockRejectedValue(new PayDomainError("no deposit due", "no_deposit_due"));
    expect((await call("tok")).status).toBe(409);
  });

  it("responds 429 for rate_limited", async () => {
    createOrResumeDepositIntent.mockRejectedValue(new PayDomainError("slow down", "rate_limited"));
    expect((await call("tok")).status).toBe(429);
  });

  it("re-throws an unexpected error", async () => {
    createOrResumeDepositIntent.mockRejectedValue(new Error("boom"));
    await expect(call("tok")).rejects.toThrow("boom");
  });
});
