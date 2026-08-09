/**
 * Stripe Connect Standard onboarding domain logic (T050), on real Postgres
 * (pglite, zero env vars), with src/integrations/stripe.ts MOCKED (no live
 * Stripe account). Covers: account creation is idempotent (one company,
 * one connected account, ever), Account Link generation, the explicit
 * "refresh status" path, and the `account.updated` webhook consumer path
 * (`updateConnectStatusFromAccountEvent`) — including the guard that a
 * status update never lands on a DIFFERENT company's row.
 */
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const { createConnectAccountMock, createAccountLinkMock, retrieveAccountMock } = vi.hoisted(() => ({
  createConnectAccountMock: vi.fn(),
  createAccountLinkMock: vi.fn(),
  retrieveAccountMock: vi.fn(),
}));
vi.mock("@/integrations/stripe", () => ({
  createConnectAccount: createConnectAccountMock,
  createAccountLink: createAccountLinkMock,
  retrieveAccount: retrieveAccountMock,
}));

import { company } from "@/db/schema/company";
import { appUser } from "@/db/schema/user";
import { withCompany, withoutTenant } from "@/db/tenancy";
import type { Session } from "@/lib/auth";
import { createTestDb, type TestDb } from "@/test/db";
import { getConnectStatus, refreshConnectStatus, startConnectOnboarding, updateConnectStatusFromAccountEvent } from "./connect";

let testDb: TestDb;

/** Company + a real owner user (writeAudit's `actor_user_id` FK requires a real app_user row). */
async function makeCompany(overrides: Partial<typeof company.$inferInsert> = {}): Promise<{ companyId: string; ownerId: string }> {
  return withoutTenant(async (tx) => {
    const [row] = await tx
      .insert(company)
      .values({ name: "Connect Test Co", slug: `connect-test-co-${Math.random().toString(36).slice(2, 10)}`, ...overrides })
      .returning({ id: company.id });
    const companyId = row!.id;
    const [owner] = await tx.insert(appUser).values({ companyId, email: `owner-${Math.random().toString(36).slice(2, 8)}@connect-test.test`, name: "Owner", role: "owner_office" }).returning({ id: appUser.id });
    return { companyId, ownerId: owner!.id };
  }, testDb.db);
}

function session(companyId: string, userId: string): Session {
  return { userId, companyId, role: "owner_office" };
}

beforeAll(async () => {
  testDb = await createTestDb();
}, 60_000);

afterAll(async () => {
  await testDb.close();
});

beforeEach(() => {
  vi.clearAllMocks();
});

describe("startConnectOnboarding", () => {
  it("creates a connected account on first call and persists it, then returns an Account Link URL", async () => {
    const { companyId, ownerId } = await makeCompany();
    createConnectAccountMock.mockResolvedValue({ accountId: "acct_new_1" });
    createAccountLinkMock.mockResolvedValue({ url: "https://connect.stripe.com/setup/acct_new_1" });

    const result = await startConnectOnboarding(session(companyId, ownerId), { refreshUrl: "https://x/refresh", returnUrl: "https://x/return" }, testDb.db);
    expect(result).toEqual({ url: "https://connect.stripe.com/setup/acct_new_1" });
    expect(createConnectAccountMock).toHaveBeenCalledTimes(1);
    expect(createAccountLinkMock).toHaveBeenCalledWith({ accountId: "acct_new_1", refreshUrl: "https://x/refresh", returnUrl: "https://x/return" });

    const status = await getConnectStatus(session(companyId, ownerId), testDb.db);
    expect(status.stripeAccountId).toBe("acct_new_1");
  });

  it("is idempotent: a second call reuses the SAME account (never creates a second one)", async () => {
    const { companyId, ownerId } = await makeCompany();
    createConnectAccountMock.mockResolvedValue({ accountId: "acct_reuse_1" });
    createAccountLinkMock.mockResolvedValue({ url: "https://connect.stripe.com/setup/first" });
    await startConnectOnboarding(session(companyId, ownerId), { refreshUrl: "https://x/r", returnUrl: "https://x/ret" }, testDb.db);

    createAccountLinkMock.mockResolvedValue({ url: "https://connect.stripe.com/setup/second" });
    const second = await startConnectOnboarding(session(companyId, ownerId), { refreshUrl: "https://x/r", returnUrl: "https://x/ret" }, testDb.db);

    expect(createConnectAccountMock).toHaveBeenCalledTimes(1); // NOT called again
    expect(createAccountLinkMock).toHaveBeenCalledTimes(2); // a fresh link IS minted each time (links expire)
    expect(second.url).toBe("https://connect.stripe.com/setup/second");
    expect(createAccountLinkMock).toHaveBeenLastCalledWith(expect.objectContaining({ accountId: "acct_reuse_1" }));
  });
});

describe("refreshConnectStatus", () => {
  it("throws when onboarding was never started", async () => {
    const { companyId, ownerId } = await makeCompany();
    await expect(refreshConnectStatus(session(companyId, ownerId), testDb.db)).rejects.toThrow(/has not been started/);
    expect(retrieveAccountMock).not.toHaveBeenCalled();
  });

  it("re-fetches from Stripe and writes the cached status columns", async () => {
    const { companyId, ownerId } = await makeCompany({ stripeAccountId: "acct_refresh_1" });
    retrieveAccountMock.mockResolvedValue({ chargesEnabled: true, detailsSubmitted: true });

    const result = await refreshConnectStatus(session(companyId, ownerId), testDb.db);
    expect(result).toMatchObject({ stripeAccountId: "acct_refresh_1", chargesEnabled: true, detailsSubmitted: true });
    expect(retrieveAccountMock).toHaveBeenCalledWith("acct_refresh_1");

    const status = await getConnectStatus(session(companyId, ownerId), testDb.db);
    expect(status).toMatchObject({ chargesEnabled: true, detailsSubmitted: true });
    expect(status.refreshedAt).not.toBeNull();
  });
});

describe("updateConnectStatusFromAccountEvent (account.updated webhook path)", () => {
  it("writes the status for the company matching the account id", async () => {
    const { companyId } = await makeCompany({ stripeAccountId: "acct_event_1" });
    const result = await updateConnectStatusFromAccountEvent("acct_event_1", { chargesEnabled: true, detailsSubmitted: false }, testDb.db);
    expect(result).toMatchObject({ stripeAccountId: "acct_event_1", chargesEnabled: true, detailsSubmitted: false });

    const [row] = await withCompany(companyId, (tx) => tx.select({ chargesEnabled: company.stripeChargesEnabled }).from(company).where(eq(company.id, companyId)), testDb.db);
    expect(row).toEqual({ chargesEnabled: true });
  });

  it("returns null (no-op) for an account id no company has", async () => {
    const result = await updateConnectStatusFromAccountEvent("acct_unknown", { chargesEnabled: true, detailsSubmitted: true }, testDb.db);
    expect(result).toBeNull();
  });

  it("never writes onto a DIFFERENT company's row even if two companies share a stale/duplicate lookup window", async () => {
    const { companyId: companyA } = await makeCompany({ stripeAccountId: "acct_a" });
    const { companyId: companyB } = await makeCompany({ stripeAccountId: "acct_b" });

    await updateConnectStatusFromAccountEvent("acct_a", { chargesEnabled: true, detailsSubmitted: true }, testDb.db);

    const [rowA] = await withCompany(companyA, (tx) => tx.select({ chargesEnabled: company.stripeChargesEnabled }).from(company).where(eq(company.id, companyA)), testDb.db);
    const [rowB] = await withCompany(companyB, (tx) => tx.select({ chargesEnabled: company.stripeChargesEnabled }).from(company).where(eq(company.id, companyB)), testDb.db);
    expect(rowA).toEqual({ chargesEnabled: true });
    expect(rowB).toEqual({ chargesEnabled: false });
  });
});
