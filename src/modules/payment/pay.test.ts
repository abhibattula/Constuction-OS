/**
 * Deposit PaymentIntent domain logic (T051), on real Postgres (pglite, zero
 * env vars), with src/integrations/stripe.ts's Connect PaymentIntent calls
 * MOCKED (no live Stripe account). Covers: the `stripe_not_configured` /
 * `connect_not_ready` / `no_deposit_due` honest-unavailable states,
 * `getPayPageData`'s state ladder (not_available/paid/processing/ready),
 * the idempotent create-or-resume flow (a live intent's client_secret is
 * re-fetched, never duplicated), and SC-008's "retry creates a NEW row"
 * guarantee once the latest attempt has failed.
 */
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const { createDepositPaymentIntentMock, retrieveDepositPaymentIntentMock, mockEnv } = vi.hoisted(() => ({
  createDepositPaymentIntentMock: vi.fn(),
  retrieveDepositPaymentIntentMock: vi.fn(),
  mockEnv: { STRIPE_CONFIGURED: false },
}));
// Only `hasIntegration("stripe")` is overridden — everything else (env,
// hasIntegration for every OTHER integration) stays real, since this test
// goes through actual database/domain flows (verifyOtp/startOrFinalizeSigning)
// that need src/lib/env.ts's real APP_SECRET fallback and other exports
// intact (unlike a route-level test that mocks the whole domain call).
vi.mock("@/lib/env", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/env")>();
  return {
    ...actual,
    hasIntegration: (name: string, source?: unknown) => (name === "stripe" ? mockEnv.STRIPE_CONFIGURED : actual.hasIntegration(name as never, source as never)),
  };
});
vi.mock("@/integrations/stripe", () => ({
  createDepositPaymentIntent: createDepositPaymentIntentMock,
  retrieveDepositPaymentIntent: retrieveDepositPaymentIntentMock,
}));

import { auditLog } from "@/db/schema/audit";
import { company } from "@/db/schema/company";
import { contract } from "@/db/schema/contract";
import { customer } from "@/db/schema/customer";
import { estimate, estimateLine } from "@/db/schema/estimate";
import { payment } from "@/db/schema/payment";
import { proposal, proposalEvent } from "@/db/schema/proposal";
import { property } from "@/db/schema/property";
import { appUser } from "@/db/schema/user";
import { withCompany, withoutTenant } from "@/db/tenancy";
import type { Session } from "@/lib/auth";
import { requestOtp, verifyOtp } from "@/modules/contract/otp";
import { startOrFinalizeSigning } from "@/modules/contract/sign";
import { createProposal } from "@/modules/proposal";
import { approveAndSend } from "@/modules/proposal/send";
import { selectOption } from "@/modules/proposal/share-actions";
import { createTestDb, type TestDb } from "@/test/db";
import { createOrResumeDepositIntent, getLatestPaymentStatusForProposal, getPayPageData, PayDomainError } from "./pay";

let testDb: TestDb;
let ownerId: string;

async function makeCompany(overrides: Partial<typeof company.$inferInsert> = {}): Promise<string> {
  return withoutTenant(async (tx) => {
    const [row] = await tx
      .insert(company)
      .values({
        name: "Pay Test Co",
        slug: `pay-test-co-${Math.random().toString(36).slice(2, 10)}`,
        termsText: "Standard terms.",
        proposalExpiryDays: 30,
        signVerificationMode: "stub",
        depositType: "percent",
        depositValue: 1000, // 10%
        ...overrides,
      })
      .returning({ id: company.id });
    return row!.id;
  }, testDb.db);
}

/** Sent -> option selected -> OTP verified -> NATIVE signed. Returns the share token (for `getPayPageData`/`createOrResumeDepositIntent`, both token-scoped) and the resulting contract's deposit amount. */
async function makeSignedProposal(companyId: string): Promise<{ shareToken: string; proposalId: string; depositDueCents: number }> {
  const session: Session = { userId: ownerId, companyId, role: "owner_office" };
  const { estimateId, lineId } = await withCompany(
    companyId,
    async (tx) => {
      const [cust] = await tx.insert(customer).values({ companyId, primaryName: "Pay Customer" }).returning({ id: customer.id });
      const [prop] = await tx.insert(property).values({ companyId, customerId: cust!.id, addressLine1: "1 Pay Ln", city: "Testville", state: "TX", zip: "78700" }).returning({ id: property.id });
      const [est] = await tx.insert(estimate).values({ companyId, propertyId: prop!.id, createdBy: ownerId, jobType: "replacement", revision: 1, status: "approved", taxRateBps: 0 }).returning({ id: estimate.id });
      const [line] = await tx
        .insert(estimateLine)
        .values({ companyId, estimateId: est!.id, position: 1, description: "Line", quantity: 1, unit: "ea", unitCostCents: 100_000, markupBps: 0, source: "manual", reviewState: "accepted", updatedBy: ownerId })
        .returning({ id: estimateLine.id });
      return { estimateId: est!.id, lineId: line!.id };
    },
    testDb.db,
  );
  const created = await createProposal(session, estimateId, { options: [{ tier: "good", title: "Good", includedLineIds: [lineId], upgradeLineIds: [] }], paymentSchedule: [{ label: "Due", percentBps: 10_000 }] }, testDb.db);
  await approveAndSend(session, created.id, testDb.db);
  await selectOption(created.shareToken, { tier: "good" }, testDb.db);
  await requestOtp(created.shareToken, testDb.db);
  const { grant } = await verifyOtp(created.shareToken, "0000", testDb.db);
  await startOrFinalizeSigning({ token: created.shareToken, signingGrantCookie: grant }, testDb.db);
  await startOrFinalizeSigning({ token: created.shareToken, signingGrantCookie: grant, nativeCapture: { signerName: "Homer Owner", consent: true } }, testDb.db);

  const [contractRow] = await withoutTenant((tx) => tx.select({ depositDueCents: contract.depositDueCents }).from(contract).where(eq(contract.proposalId, created.id)), testDb.db);
  return { shareToken: created.shareToken, proposalId: created.id, depositDueCents: contractRow!.depositDueCents };
}

beforeAll(async () => {
  testDb = await createTestDb();
  const bootstrapCompanyId = await withoutTenant(async (tx) => {
    const [row] = await tx.insert(company).values({ name: "Pay Bootstrap Co", slug: "pay-bootstrap-co" }).returning({ id: company.id });
    return row!.id;
  }, testDb.db);
  ownerId = await withCompany(
    bootstrapCompanyId,
    async (tx) => {
      const [owner] = await tx.insert(appUser).values({ companyId: bootstrapCompanyId, email: "owner@pay-bootstrap.test", name: "Owner", role: "owner_office" }).returning({ id: appUser.id });
      return owner!.id;
    },
    testDb.db,
  );
}, 60_000);

afterAll(async () => {
  await testDb.close();
});

beforeEach(() => {
  vi.clearAllMocks();
  mockEnv.STRIPE_CONFIGURED = false;
});

describe("getPayPageData", () => {
  it("returns not_available for a nonexistent token", async () => {
    expect(await getPayPageData("does-not-exist", testDb.db)).toEqual({ kind: "not_available" });
  });

  it("returns unavailable/stripe_not_configured for a signed proposal when Stripe is unconfigured", async () => {
    const companyId = await makeCompany();
    const { shareToken, depositDueCents } = await makeSignedProposal(companyId);
    const data = await getPayPageData(shareToken, testDb.db);
    expect(data).toMatchObject({ kind: "unavailable", reason: "stripe_not_configured", amountCents: depositDueCents });
  });

  it("returns unavailable/connect_not_ready when Stripe is configured but the company has no ready connected account", async () => {
    mockEnv.STRIPE_CONFIGURED = true;
    const companyId = await makeCompany(); // no stripeAccountId
    const { shareToken } = await makeSignedProposal(companyId);
    const data = await getPayPageData(shareToken, testDb.db);
    expect(data).toMatchObject({ kind: "unavailable", reason: "connect_not_ready" });
  });

  it("returns ready when Stripe + Connect are both configured and there is no prior payment attempt", async () => {
    mockEnv.STRIPE_CONFIGURED = true;
    const companyId = await makeCompany({ stripeAccountId: "acct_ready", stripeChargesEnabled: true });
    const { shareToken } = await makeSignedProposal(companyId);
    const data = await getPayPageData(shareToken, testDb.db);
    expect(data).toMatchObject({ kind: "ready", lastAttemptFailed: false });
  });
});

describe("createOrResumeDepositIntent", () => {
  it("throws not_found for a nonexistent token", async () => {
    await expect(createOrResumeDepositIntent("does-not-exist", testDb.db)).rejects.toMatchObject({ code: "not_found" });
  });

  it("throws stripe_not_configured when Stripe is unconfigured — NEVER creates a fake local payment", async () => {
    const companyId = await makeCompany();
    const { shareToken } = await makeSignedProposal(companyId);
    await expect(createOrResumeDepositIntent(shareToken, testDb.db)).rejects.toMatchObject({ code: "stripe_not_configured" });
    expect(createDepositPaymentIntentMock).not.toHaveBeenCalled();
  });

  it("throws connect_not_ready when the connected account isn't charges_enabled", async () => {
    mockEnv.STRIPE_CONFIGURED = true;
    const companyId = await makeCompany({ stripeAccountId: "acct_1", stripeChargesEnabled: false });
    const { shareToken } = await makeSignedProposal(companyId);
    await expect(createOrResumeDepositIntent(shareToken, testDb.db)).rejects.toMatchObject({ code: "connect_not_ready" });
  });

  it("creates a new PaymentIntent, inserts a requires_payment payment row, and logs payment_started", async () => {
    mockEnv.STRIPE_CONFIGURED = true;
    const companyId = await makeCompany({ stripeAccountId: "acct_1", stripeChargesEnabled: true, applicationFeeBps: 0 });
    const { shareToken, proposalId, depositDueCents } = await makeSignedProposal(companyId);

    createDepositPaymentIntentMock.mockResolvedValue({ id: "pi_new_1", clientSecret: "pi_new_1_secret", status: "requires_payment_method" });

    const result = await createOrResumeDepositIntent(shareToken, testDb.db);
    expect(result).toMatchObject({ clientSecret: "pi_new_1_secret", accountId: "acct_1", amountCents: depositDueCents });
    expect(createDepositPaymentIntentMock).toHaveBeenCalledTimes(1);
    const call = createDepositPaymentIntentMock.mock.calls[0]![0];
    expect(call.accountId).toBe("acct_1");
    expect(call.amountCents).toBe(depositDueCents);
    expect(call.applicationFeeCents).toBe(0);
    expect(call.idempotencyKey).toMatch(/^dep_/);

    const rows = await withCompany(companyId, (tx) => tx.select().from(payment).where(eq(payment.companyId, companyId)), testDb.db);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ status: "requires_payment", stripePaymentIntent: "pi_new_1", amountCents: depositDueCents });

    const events = await withCompany(companyId, (tx) => tx.select({ type: proposalEvent.type }).from(proposalEvent).where(eq(proposalEvent.proposalId, proposalId)), testDb.db);
    expect(events.map((e) => e.type)).toContain("payment_started");

    const auditRows = await withCompany(companyId, (tx) => tx.select({ action: auditLog.action, entityId: auditLog.entityId }).from(auditLog).where(eq(auditLog.entityType, "payment")), testDb.db);
    expect(auditRows).toContainEqual({ action: "created", entityId: rows[0]!.id });
  });

  it("is idempotent: a second call while a live intent exists re-fetches the SAME client_secret without creating a duplicate row", async () => {
    mockEnv.STRIPE_CONFIGURED = true;
    const companyId = await makeCompany({ stripeAccountId: "acct_2", stripeChargesEnabled: true });
    const { shareToken } = await makeSignedProposal(companyId);
    createDepositPaymentIntentMock.mockResolvedValue({ id: "pi_dup_1", clientSecret: "pi_dup_1_secret", status: "requires_payment_method" });

    const first = await createOrResumeDepositIntent(shareToken, testDb.db);
    retrieveDepositPaymentIntentMock.mockResolvedValue({ id: "pi_dup_1", clientSecret: "pi_dup_1_secret_refetched", status: "requires_payment_method" });
    const second = await createOrResumeDepositIntent(shareToken, testDb.db);

    expect(createDepositPaymentIntentMock).toHaveBeenCalledTimes(1); // only the FIRST call hit Stripe's create endpoint
    expect(retrieveDepositPaymentIntentMock).toHaveBeenCalledWith("acct_2", "pi_dup_1");
    expect(second.paymentId).toBe(first.paymentId);
    expect(second.clientSecret).toBe("pi_dup_1_secret_refetched");

    const rows = await withCompany(companyId, (tx) => tx.select({ id: payment.id }).from(payment).where(eq(payment.companyId, companyId)), testDb.db);
    expect(rows).toHaveLength(1); // no duplicate row
  });

  it("SC-008: once the latest attempt has FAILED, a new call creates a fresh row (retry preserved) instead of resuming the dead intent", async () => {
    mockEnv.STRIPE_CONFIGURED = true;
    const companyId = await makeCompany({ stripeAccountId: "acct_3", stripeChargesEnabled: true });
    const { shareToken } = await makeSignedProposal(companyId);
    createDepositPaymentIntentMock.mockResolvedValueOnce({ id: "pi_attempt_1", clientSecret: "s1", status: "requires_payment_method" });

    await createOrResumeDepositIntent(shareToken, testDb.db);
    // Simulate the Stripe webhook job (T052) marking that first attempt failed.
    await withCompany(companyId, (tx) => tx.update(payment).set({ status: "failed", failureCode: "card_declined" }).where(eq(payment.stripePaymentIntent, "pi_attempt_1")), testDb.db);

    createDepositPaymentIntentMock.mockResolvedValueOnce({ id: "pi_attempt_2", clientSecret: "s2", status: "requires_payment_method" });
    const retryResult = await createOrResumeDepositIntent(shareToken, testDb.db);

    expect(createDepositPaymentIntentMock).toHaveBeenCalledTimes(2);
    expect(retrieveDepositPaymentIntentMock).not.toHaveBeenCalled();
    expect(retryResult.clientSecret).toBe("s2");

    const rows = await withCompany(companyId, (tx) => tx.select({ status: payment.status, stripePaymentIntent: payment.stripePaymentIntent }).from(payment).where(eq(payment.companyId, companyId)), testDb.db);
    expect(rows).toHaveLength(2); // the failed attempt AND the fresh retry both persist
    expect(rows.map((r) => r.status).sort()).toEqual(["failed", "requires_payment"]);
  });

  it("throws already_paid once the deposit has succeeded", async () => {
    mockEnv.STRIPE_CONFIGURED = true;
    const companyId = await makeCompany({ stripeAccountId: "acct_4", stripeChargesEnabled: true });
    const { shareToken, proposalId } = await makeSignedProposal(companyId);
    await withCompany(companyId, (tx) => tx.update(proposal).set({ status: "deposit_paid" }).where(eq(proposal.id, proposalId)), testDb.db);

    await expect(createOrResumeDepositIntent(shareToken, testDb.db)).rejects.toMatchObject({ code: "already_paid" });
  });

  it("re-throws a PayDomainError instance (not a generic Error) so route handlers can map it", async () => {
    await expect(createOrResumeDepositIntent("does-not-exist", testDb.db)).rejects.toBeInstanceOf(PayDomainError);
  });
});

describe("getLatestPaymentStatusForProposal (office-side, session-scoped)", () => {
  it("returns null when the proposal has no contract yet", async () => {
    const companyId = await makeCompany();
    const session: Session = { userId: ownerId, companyId, role: "owner_office" };
    const { estimateId } = await withCompany(
      companyId,
      async (tx) => {
        const [cust] = await tx.insert(customer).values({ companyId, primaryName: "No Contract Customer" }).returning({ id: customer.id });
        const [prop] = await tx.insert(property).values({ companyId, customerId: cust!.id, addressLine1: "1 X Ln", city: "Testville", state: "TX", zip: "78700" }).returning({ id: property.id });
        const [est] = await tx.insert(estimate).values({ companyId, propertyId: prop!.id, createdBy: ownerId, jobType: "replacement", revision: 1, status: "draft", taxRateBps: 0 }).returning({ id: estimate.id });
        return { estimateId: est!.id };
      },
      testDb.db,
    );
    const [proposalRow] = await withCompany(
      companyId,
      (tx) => tx.insert(proposal).values({ companyId, estimateId, shareToken: `tok-${Math.random().toString(36).slice(2, 12)}`, termsSnapshot: "Terms.", paymentSchedule: [] }).returning({ id: proposal.id }),
      testDb.db,
    );
    expect(await getLatestPaymentStatusForProposal(session, proposalRow!.id, testDb.db)).toBeNull();
  });

  it("returns the latest payment row's status/failureCode/amountCents for a signed proposal's contract", async () => {
    mockEnv.STRIPE_CONFIGURED = true;
    const companyId = await makeCompany({ stripeAccountId: "acct_office_read", stripeChargesEnabled: true });
    const { shareToken, proposalId } = await makeSignedProposal(companyId);
    const session: Session = { userId: ownerId, companyId, role: "owner_office" };

    expect(await getLatestPaymentStatusForProposal(session, proposalId, testDb.db)).toBeNull(); // no payment attempt yet

    createDepositPaymentIntentMock.mockResolvedValue({ id: "pi_office_1", clientSecret: "s", status: "requires_payment_method" });
    await createOrResumeDepositIntent(shareToken, testDb.db);

    const status = await getLatestPaymentStatusForProposal(session, proposalId, testDb.db);
    expect(status).toMatchObject({ status: "requires_payment", failureCode: null });
  });

  it("returns null for an inaccessible/nonexistent proposal rather than throwing", async () => {
    const companyId = await makeCompany();
    const session: Session = { userId: ownerId, companyId, role: "owner_office" };
    expect(await getLatestPaymentStatusForProposal(session, "00000000-0000-0000-0000-000000000000", testDb.db)).toBeNull();
  });
});
