/**
 * Stub-mode production guard (polish audit C3), isolated from otp.test.ts's
 * real-zero-env coverage the same way otp.grant.test.ts isolates the
 * signing-secret guard: `@/lib/env` is mocked so this file can drive
 * NODE_ENV / SIGN_VERIFICATION_MODE directly. Proves that stub-mode OTP
 * (accepts exactly "0000" and mints a signing grant — the identity step on
 * a legally binding, money-bearing signature) FAILS CLOSED in production:
 * both `requestOtp` and `verifyOtp` throw unless the deploy explicitly
 * opted in with SIGN_VERIFICATION_MODE=stub.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const { mockEnv } = vi.hoisted(() => ({
  mockEnv: {
    APP_SECRET: "stub-guard-test-secret" as string | undefined,
    NODE_ENV: "test" as string | undefined,
    SIGN_VERIFICATION_MODE: undefined as string | undefined,
  },
}));

vi.mock("@/lib/env", () => ({ env: mockEnv, hasIntegration: vi.fn(() => false) }));

import { company } from "@/db/schema/company";
import { customer } from "@/db/schema/customer";
import { estimate } from "@/db/schema/estimate";
import { property } from "@/db/schema/property";
import { proposal } from "@/db/schema/proposal";
import { appUser } from "@/db/schema/user";
import { withCompany, withoutTenant } from "@/db/tenancy";
import { createTestDb, type TestDb } from "@/test/db";
import { requestOtp, verifyOtp } from "./otp";

let testDb: TestDb;
let shareToken: string;

beforeAll(async () => {
  testDb = await createTestDb();

  const companyId = await withoutTenant(async (tx) => {
    const [row] = await tx
      .insert(company)
      .values({ name: "Stub Guard Co", slug: "stub-guard-co", signVerificationMode: "stub" })
      .returning({ id: company.id });
    return row!.id;
  }, testDb.db);

  shareToken = await withCompany(
    companyId,
    async (tx) => {
      const [owner] = await tx.insert(appUser).values({ companyId, email: "owner@stub-guard.test", name: "Owner", role: "owner_office" }).returning({ id: appUser.id });
      const [cust] = await tx.insert(customer).values({ companyId, primaryName: "Homer Owner", phone: "+15125550100" }).returning({ id: customer.id });
      const [prop] = await tx
        .insert(property)
        .values({ companyId, customerId: cust!.id, addressLine1: "1 Stub Ln", city: "Testville", state: "TX", zip: "78700" })
        .returning({ id: property.id });
      const [est] = await tx
        .insert(estimate)
        .values({ companyId, propertyId: prop!.id, createdBy: owner!.id, jobType: "replacement", revision: 1, status: "approved", taxRateBps: 0 })
        .returning({ id: estimate.id });
      const token = `stub-guard-token-${Math.random().toString(36).slice(2)}`;
      await tx.insert(proposal).values({
        companyId,
        estimateId: est!.id,
        version: 1,
        status: "option_selected",
        shareToken: token,
        termsSnapshot: "Terms.",
        paymentSchedule: [],
      });
      return token;
    },
    testDb.db,
  );
}, 60_000);

afterAll(async () => {
  await testDb.close();
});

beforeEach(() => {
  mockEnv.NODE_ENV = "test";
  mockEnv.SIGN_VERIFICATION_MODE = undefined;
  mockEnv.APP_SECRET = "stub-guard-test-secret";
});

describe("stub-mode production guard (polish audit C3)", () => {
  it("requestOtp works in non-production with no opt-in (beta default)", async () => {
    const result = await requestOtp(shareToken, testDb.db);
    expect(result).toEqual({ mode: "stub" });
  });

  it("verifyOtp accepts 0000 in non-production (beta default)", async () => {
    const { mode } = await verifyOtp(shareToken, "0000", testDb.db);
    expect(mode).toBe("stub");
  });

  it("requestOtp REFUSES stub mode in production without the explicit opt-in", async () => {
    mockEnv.NODE_ENV = "production";
    await expect(requestOtp(shareToken, testDb.db)).rejects.toThrow(/SIGN_VERIFICATION_MODE/);
  });

  it("verifyOtp REFUSES stub mode in production without the explicit opt-in — even with the correct 0000", async () => {
    mockEnv.NODE_ENV = "production";
    await expect(verifyOtp(shareToken, "0000", testDb.db)).rejects.toThrow(/SIGN_VERIFICATION_MODE/);
  });

  it("the explicit SIGN_VERIFICATION_MODE=stub opt-in re-enables stub mode in production", async () => {
    mockEnv.NODE_ENV = "production";
    mockEnv.SIGN_VERIFICATION_MODE = "stub";
    const result = await requestOtp(shareToken, testDb.db);
    expect(result).toEqual({ mode: "stub" });
    const { mode } = await verifyOtp(shareToken, "0000", testDb.db);
    expect(mode).toBe("stub");
  });

  it("a non-stub SIGN_VERIFICATION_MODE value is NOT an opt-in (only 'stub' is)", async () => {
    mockEnv.NODE_ENV = "production";
    mockEnv.SIGN_VERIFICATION_MODE = "otp_sms";
    await expect(verifyOtp(shareToken, "0000", testDb.db)).rejects.toThrow(/SIGN_VERIFICATION_MODE/);
  });
});
