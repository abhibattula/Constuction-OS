/**
 * `POST /api/share/[token]/sign` route (T049): 503 when database
 * unconfigured, zod 400 on a malformed body, cookie extraction, the
 * two-shape request body (empty = initiate, {signerName, consent} =
 * native-fallback finalize), status-code mapping for each
 * `SignDomainError.code`, and the success shapes. `startOrFinalizeSigning`
 * is mocked — domain behavior is covered on real Postgres in
 * src/modules/contract/sign.test.ts (+ sign.embedded.test.ts).
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const { startOrFinalizeSigning, mockEnv, mockHasIntegration } = vi.hoisted(() => {
  const env = { DATABASE_CONFIGURED: true };
  return {
    startOrFinalizeSigning: vi.fn(),
    mockEnv: env,
    mockHasIntegration: vi.fn((name: string) => (name === "database" ? mockEnv.DATABASE_CONFIGURED : false)),
  };
});

vi.mock("@/lib/env", () => ({ hasIntegration: mockHasIntegration }));
vi.mock("@/modules/contract/sign", async () => {
  const actual = await vi.importActual<typeof import("@/modules/contract/sign")>("@/modules/contract/sign");
  return { ...actual, startOrFinalizeSigning };
});

import { SIGNING_GRANT_COOKIE_NAME } from "@/modules/contract/otp";
import { SignDomainError } from "@/modules/contract/sign";
import { POST } from "./route";

function req(token: string, body: unknown, cookie?: string): Request {
  const headers: Record<string, string> = { "content-type": "application/json" };
  if (cookie) headers["cookie"] = cookie;
  return new Request(`https://x.test/api/share/${token}/sign`, { method: "POST", headers, body: JSON.stringify(body) });
}

function call(token: string, body: unknown, cookie?: string) {
  return POST(req(token, body, cookie), { params: Promise.resolve({ token }) });
}

beforeEach(() => {
  vi.clearAllMocks();
  mockEnv.DATABASE_CONFIGURED = true;
});

describe("POST /api/share/[token]/sign", () => {
  it("responds 503 when the database is not configured, without calling startOrFinalizeSigning", async () => {
    mockEnv.DATABASE_CONFIGURED = false;
    const res = await call("tok", {});
    expect(res.status).toBe(503);
    expect(startOrFinalizeSigning).not.toHaveBeenCalled();
  });

  it("responds 400 for a malformed body (wrong type)", async () => {
    const res = await call("tok", { consent: "yes" });
    expect(res.status).toBe(400);
    expect(startOrFinalizeSigning).not.toHaveBeenCalled();
  });

  it("passes signingGrantCookie extracted from the Cookie header and no nativeCapture for an empty body (initiate)", async () => {
    startOrFinalizeSigning.mockResolvedValue({ provider: "native", contractId: "c1", awaitingCapture: true });
    const res = await call("tok", {}, `foo=bar; ${SIGNING_GRANT_COOKIE_NAME}=abc.def.123.sig; baz=qux`);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, provider: "native", contractId: "c1", awaitingCapture: true });
    expect(startOrFinalizeSigning).toHaveBeenCalledWith({ token: "tok", signingGrantCookie: "abc.def.123.sig", nativeCapture: undefined });
  });

  it("passes nativeCapture through when signerName/consent are present", async () => {
    startOrFinalizeSigning.mockResolvedValue({ provider: "native", contractId: "c1", signed: true });
    const res = await call("tok", { signerName: "Homer Owner", consent: true });
    expect(res.status).toBe(200);
    expect(startOrFinalizeSigning).toHaveBeenCalledWith({
      token: "tok",
      signingGrantCookie: undefined,
      nativeCapture: { signerName: "Homer Owner", consent: true },
    });
  });

  it("defaults a missing consent/signerName field to a safe empty value rather than dropping nativeCapture entirely", async () => {
    startOrFinalizeSigning.mockRejectedValue(new SignDomainError("consent required", "consent_required"));
    const res = await call("tok", { consent: true });
    expect(startOrFinalizeSigning).toHaveBeenCalledWith({ token: "tok", signingGrantCookie: undefined, nativeCapture: { signerName: "", consent: true } });
    expect(res.status).toBe(400);
  });

  it("responds 401 for invalid_grant", async () => {
    startOrFinalizeSigning.mockRejectedValue(new SignDomainError("expired grant", "invalid_grant"));
    expect((await call("tok", {})).status).toBe(401);
  });

  it("responds 404 for not_found", async () => {
    startOrFinalizeSigning.mockRejectedValue(new SignDomainError("nope", "not_found"));
    expect((await call("tok", {})).status).toBe(404);
  });

  it("responds 409 with the resolved state for terminal", async () => {
    startOrFinalizeSigning.mockRejectedValue(new SignDomainError("already signed", "terminal", "signed"));
    const res = await call("tok", {});
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ code: "terminal", state: "signed" });
  });

  it("responds 409 for deposit_not_configured", async () => {
    startOrFinalizeSigning.mockRejectedValue(new SignDomainError("no deposit configured", "deposit_not_configured"));
    expect((await call("tok", {})).status).toBe(409);
  });

  it("responds 409 for proposal_superseded", async () => {
    startOrFinalizeSigning.mockRejectedValue(new SignDomainError("superseded", "proposal_superseded"));
    expect((await call("tok", {})).status).toBe(409);
  });

  it("responds 429 for rate_limited (fix round 2, Finding 4)", async () => {
    startOrFinalizeSigning.mockRejectedValue(new SignDomainError("slow down", "rate_limited"));
    expect((await call("tok", {})).status).toBe(429);
  });

  it("responds 200 with embed info for the embedded provider path", async () => {
    startOrFinalizeSigning.mockResolvedValue({ provider: "embedded", contractId: "c1", embedUrl: "https://embed.test/x", clientId: "cid" });
    const res = await call("tok", {});
    expect(await res.json()).toEqual({ ok: true, provider: "embedded", contractId: "c1", embedUrl: "https://embed.test/x", clientId: "cid" });
  });

  it("re-throws an unexpected error", async () => {
    startOrFinalizeSigning.mockRejectedValue(new Error("boom"));
    await expect(call("tok", {})).rejects.toThrow("boom");
  });
});
