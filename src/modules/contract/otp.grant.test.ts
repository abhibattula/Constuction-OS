/**
 * Signing-grant secret production guard (fix round 2, Finding 2), isolated
 * from otp.test.ts's real-zero-env pglite coverage: `@/lib/env` is mocked
 * here so this file can drive `NODE_ENV` directly without touching the
 * process-wide env singleton (real production is never exercised by the
 * test process). Proves the dev-only fallback constant is used outside
 * production, and that `issueSigningGrant`/`verifySigningGrant` both THROW
 * — never silently forge/accept a grant signed with the public constant —
 * when `NODE_ENV=production` and `APP_SECRET` is unset.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const { mockEnv } = vi.hoisted(() => ({
  mockEnv: { APP_SECRET: undefined as string | undefined, NODE_ENV: "test" as string | undefined },
}));

vi.mock("@/lib/env", () => ({ env: mockEnv, hasIntegration: vi.fn(() => false) }));

import { issueSigningGrant, verifySigningGrant } from "./otp";

beforeEach(() => {
  mockEnv.APP_SECRET = undefined;
  mockEnv.NODE_ENV = "test";
});

describe("signingSecret — production guard", () => {
  it("falls back to the dev-only constant outside production when APP_SECRET is unset", () => {
    mockEnv.NODE_ENV = "development";
    const grant = issueSigningGrant("prop-1", "stub");
    expect(verifySigningGrant(grant, "prop-1")).toMatchObject({ proposalId: "prop-1", mode: "stub" });
  });

  it("also falls back under NODE_ENV=test (this test process itself)", () => {
    mockEnv.NODE_ENV = "test";
    const grant = issueSigningGrant("prop-1", "stub");
    expect(verifySigningGrant(grant, "prop-1")).toMatchObject({ proposalId: "prop-1" });
  });

  it("issueSigningGrant throws rather than using the public dev-only constant when NODE_ENV=production and APP_SECRET is unset", () => {
    mockEnv.NODE_ENV = "production";
    expect(() => issueSigningGrant("prop-1", "stub")).toThrow(/APP_SECRET/);
  });

  it("verifySigningGrant ALSO throws in that state (fails loudly, never silently accepts a constant-signed grant)", () => {
    mockEnv.NODE_ENV = "production";
    // A grant that WOULD be valid under the public dev constant — proves
    // the guard fires before any HMAC comparison happens, not just that
    // verification "fails closed" to null.
    const forgedUnderDevConstant = (() => {
      mockEnv.NODE_ENV = "development";
      const grant = issueSigningGrant("prop-1", "stub");
      mockEnv.NODE_ENV = "production";
      return grant;
    })();

    expect(() => verifySigningGrant(forgedUnderDevConstant, "prop-1")).toThrow(/APP_SECRET/);
  });

  it("uses the configured APP_SECRET in production when one is set, round-tripping normally", () => {
    mockEnv.NODE_ENV = "production";
    mockEnv.APP_SECRET = "a-real-random-production-secret";
    const grant = issueSigningGrant("prop-1", "stub");
    expect(verifySigningGrant(grant, "prop-1")).toMatchObject({ proposalId: "prop-1", mode: "stub" });
  });

  it("a grant issued under one APP_SECRET does not verify under a different one (sanity: the configured secret is actually used)", () => {
    mockEnv.APP_SECRET = "secret-a";
    const grant = issueSigningGrant("prop-1", "stub");
    mockEnv.APP_SECRET = "secret-b";
    expect(verifySigningGrant(grant, "prop-1")).toBeNull();
  });
});
