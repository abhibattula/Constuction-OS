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

const { createDepositPaymentIntentMock, retrieveDepositPaymentIntentMock, cancelDepositPaymentIntentMock, mockEnv } = vi.hoisted(() => ({
  createDepositPaymentIntentMock: vi.fn(),
  retrieveDepositPaymentIntentMock: vi.fn(),
  cancelDepositPaymentIntentMock: vi.fn(),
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
vi.mock("@/integrations/stripe", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/integrations/stripe")>();
  return {
    // Keep the REAL error class: pay.ts branches on `instanceof
    // StripeRequestError` (finding 4's 409 mapping), which must work under
    // this mock too.
    StripeRequestError: actual.StripeRequestError,
    createDepositPaymentIntent: createDepositPaymentIntentMock,
    retrieveDepositPaymentIntent: retrieveDepositPaymentIntentMock,
    cancelDepositPaymentIntent: cancelDepositPaymentIntentMock,
  };
});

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
        .values({ companyId, estimateId: est!.id, position: 1, description: "Line", quantity: 1, baseQuantity: 1, unit: "ea", unitCostCents: 100_000, otherCostCents: 100_000, costUnclassified: true, markupBps: 0, source: "manual", reviewState: "accepted", updatedBy: ownerId })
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
});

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

    // Finding 4: the superseded FAILED attempt's Stripe intent is canceled
    // before the new one is created — closes the stale-tab window where
    // both the old and new intent are simultaneously confirmable.
    expect(cancelDepositPaymentIntentMock).toHaveBeenCalledWith("acct_3", "pi_attempt_1");
  });

  it("Finding 4: a cancellation failure is logged but never blocks the retry itself", async () => {
    mockEnv.STRIPE_CONFIGURED = true;
    const companyId = await makeCompany({ stripeAccountId: "acct_cancel_fail", stripeChargesEnabled: true });
    const { shareToken } = await makeSignedProposal(companyId);
    createDepositPaymentIntentMock.mockResolvedValueOnce({ id: "pi_cf_1", clientSecret: "s1", status: "requires_payment_method" });
    await createOrResumeDepositIntent(shareToken, testDb.db);
    await withCompany(companyId, (tx) => tx.update(payment).set({ status: "failed", failureCode: "card_declined" }).where(eq(payment.stripePaymentIntent, "pi_cf_1")), testDb.db);

    cancelDepositPaymentIntentMock.mockRejectedValueOnce(new Error("Stripe responded 409 (intent already canceled)"));
    createDepositPaymentIntentMock.mockResolvedValueOnce({ id: "pi_cf_2", clientSecret: "s2", status: "requires_payment_method" });

    const retryResult = await createOrResumeDepositIntent(shareToken, testDb.db);
    expect(retryResult.clientSecret).toBe("s2"); // retry still succeeds despite the cancel failure
    expect(cancelDepositPaymentIntentMock).toHaveBeenCalledWith("acct_cancel_fail", "pi_cf_1");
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

describe("Finding 1: payment_contract_id_live_unique — DB-enforced, not just check-then-act", () => {
  it("a raw second INSERT of a live (requires_payment) payment row for the SAME contract is rejected at the database layer", async () => {
    const companyId = await makeCompany();
    const { shareToken } = await makeSignedProposal(companyId);
    const [realContractRow] = await withoutTenant(
      (tx) => tx.select({ id: contract.id }).from(contract).innerJoin(proposal, eq(proposal.id, contract.proposalId)).where(eq(proposal.shareToken, shareToken)).limit(1),
      testDb.db,
    );
    const contractId = realContractRow!.id;

    await withCompany(companyId, (tx) => tx.insert(payment).values({ companyId, contractId, kind: "deposit", method: "card", amountCents: 10_000, status: "requires_payment" }), testDb.db);

    let thrown: unknown;
    try {
      await withCompany(companyId, (tx) => tx.insert(payment).values({ companyId, contractId, kind: "deposit", method: "card", amountCents: 10_000, status: "requires_payment" }), testDb.db);
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(Error);
    // Drizzle wraps the driver's raw error with the real Postgres error
    // attached as `.cause` (same pattern src/db/schema/proposal.test.ts's
    // own live-unique-index test asserts on).
    const cause = (thrown as Error).cause;
    expect((cause as { code?: unknown } | undefined)?.code).toBe("23505");
    expect((cause as { constraint?: unknown } | undefined)?.constraint).toBe("payment_contract_id_live_unique");
  });

  it("a second live row is allowed once the first is terminal (processing does NOT collide with a later failed/refunded row)", async () => {
    const companyId = await makeCompany();
    const { shareToken } = await makeSignedProposal(companyId);
    const [realContractRow] = await withoutTenant(
      (tx) => tx.select({ id: contract.id }).from(contract).innerJoin(proposal, eq(proposal.id, contract.proposalId)).where(eq(proposal.shareToken, shareToken)).limit(1),
      testDb.db,
    );
    const contractId = realContractRow!.id;

    const [first] = await withCompany(companyId, (tx) => tx.insert(payment).values({ companyId, contractId, kind: "deposit", method: "card", amountCents: 10_000, status: "requires_payment" }).returning({ id: payment.id }), testDb.db);
    await withCompany(companyId, (tx) => tx.update(payment).set({ status: "failed", failureCode: "card_declined" }).where(eq(payment.id, first!.id)), testDb.db);

    // A NEW live row for the same contract is fine now that the first is terminal.
    await expect(
      withCompany(companyId, (tx) => tx.insert(payment).values({ companyId, contractId, kind: "deposit", method: "card", amountCents: 10_000, status: "requires_payment" }), testDb.db),
    ).resolves.not.toThrow();
  });

  it("concurrent createOrResumeDepositIntent calls for the SAME contract never leave two live rows — the loser's retry resolves cleanly", async () => {
    mockEnv.STRIPE_CONFIGURED = true;
    const companyId = await makeCompany({ stripeAccountId: "acct_race", stripeChargesEnabled: true });
    const { shareToken } = await makeSignedProposal(companyId);
    createDepositPaymentIntentMock.mockResolvedValue({ id: "pi_race_1", clientSecret: "pi_race_1_secret", status: "requires_payment_method" });
    retrieveDepositPaymentIntentMock.mockResolvedValue({ id: "pi_race_1", clientSecret: "pi_race_1_secret", status: "requires_payment_method" });

    // Fired together (not awaited sequentially) so both attempts' "is there
    // a live payment row yet?" read is genuinely in flight at once — same
    // Promise.all pattern src/modules/proposal/index.test.ts uses for its
    // own live-row unique index race.
    const [a, b] = await Promise.all([
      createOrResumeDepositIntent(shareToken, testDb.db),
      createOrResumeDepositIntent(shareToken, testDb.db),
    ]);

    expect(a.clientSecret).toBe("pi_race_1_secret");
    expect(b.clientSecret).toBe("pi_race_1_secret");
    expect(a.paymentId).toBe(b.paymentId); // both resolved to the SAME row

    const rows = await withCompany(companyId, (tx) => tx.select({ id: payment.id, stripePaymentIntent: payment.stripePaymentIntent }).from(payment).where(eq(payment.companyId, companyId)), testDb.db);
    expect(rows).toHaveLength(1); // never two live rows for one contract
    expect(rows[0]!.stripePaymentIntent).toBe("pi_race_1"); // one intent attached, never overwritten

    // No-double-charge mechanism since the I2 three-phase split (Stripe
    // calls run OUTSIDE any transaction): racers that both reach the create
    // phase for the same reserved payment row carry the IDENTICAL
    // deterministic idempotency key `dep_${contractId}_${paymentId}`, so
    // Stripe returns the SAME PaymentIntent to both — a second wire call is
    // possible, a second charge is not. Reviewer ruling (fix round 1): pin
    // that BOTH racers really do reach the create phase — without it the
    // same-key assertions would be vacuous by construction if a future
    // change made the loser resume instead.
    expect(createDepositPaymentIntentMock.mock.calls.length).toBe(2);
    const idempotencyKeys = new Set(createDepositPaymentIntentMock.mock.calls.map((c) => (c[0] as { idempotencyKey: string }).idempotencyKey));
    expect(idempotencyKeys.size).toBe(1);
    expect([...idempotencyKeys][0]).toMatch(/^dep_/);

    // Phase-3 idempotency (fix round 1, review finding 4): the attach-guard
    // rowcount decides who logs — a converged race records exactly ONE
    // payment_started event and ONE payment/created audit row.
    const { auditLog } = await import("@/db/schema/audit");
    const startedEvents = await withCompany(
      companyId,
      (tx) => tx.select({ id: proposalEvent.id }).from(proposalEvent).where(eq(proposalEvent.type, "payment_started")),
      testDb.db,
    );
    expect(startedEvents).toHaveLength(1);
    const createdAudits = await withCompany(
      companyId,
      (tx) => tx.select({ id: auditLog.id }).from(auditLog).where(eq(auditLog.entityId, rows[0]!.id)),
      testDb.db,
    );
    expect(createdAudits).toHaveLength(1);
  });

  it("maps Stripe's idempotency_key_in_use 409 to the retryable concurrent_attempt PayDomainError, never a 500 (fix round 1, review finding 4)", async () => {
    mockEnv.STRIPE_CONFIGURED = true;
    const companyId = await makeCompany({ stripeAccountId: "acct_409", stripeChargesEnabled: true });
    const { shareToken } = await makeSignedProposal(companyId);
    const { StripeRequestError } = await import("@/integrations/stripe");
    createDepositPaymentIntentMock.mockRejectedValueOnce(
      new StripeRequestError("stripeRequest /payment_intents: idempotency key in use", 409, "idempotency_key_in_use"),
    );

    await expect(createOrResumeDepositIntent(shareToken, testDb.db)).rejects.toMatchObject({ code: "concurrent_attempt" });
  });
});

describe("Finding 5: the resume path also counts toward the shared per-proposal rate limit", () => {
  it("logs payment_started on the idempotent-resume path too, not just on a fresh PaymentIntent", async () => {
    mockEnv.STRIPE_CONFIGURED = true;
    const companyId = await makeCompany({ stripeAccountId: "acct_resume_rl", stripeChargesEnabled: true });
    const { shareToken, proposalId } = await makeSignedProposal(companyId);
    createDepositPaymentIntentMock.mockResolvedValue({ id: "pi_resume_rl", clientSecret: "s", status: "requires_payment_method" });
    retrieveDepositPaymentIntentMock.mockResolvedValue({ id: "pi_resume_rl", clientSecret: "s2", status: "requires_payment_method" });

    await createOrResumeDepositIntent(shareToken, testDb.db); // fresh create
    await createOrResumeDepositIntent(shareToken, testDb.db); // resume #1
    await createOrResumeDepositIntent(shareToken, testDb.db); // resume #2

    const events = await withCompany(companyId, (tx) => tx.select({ type: proposalEvent.type }).from(proposalEvent).where(eq(proposalEvent.proposalId, proposalId)), testDb.db);
    const paymentStarted = events.filter((e) => e.type === "payment_started");
    expect(paymentStarted).toHaveLength(3); // every call counted, not just the first
  });

  it("repeated resume-only calls eventually trip the shared rate limiter (POST /pay is genuinely rate-limited)", async () => {
    mockEnv.STRIPE_CONFIGURED = true;
    const companyId = await makeCompany({ stripeAccountId: "acct_resume_trip", stripeChargesEnabled: true });
    const { shareToken } = await makeSignedProposal(companyId);
    createDepositPaymentIntentMock.mockResolvedValue({ id: "pi_trip", clientSecret: "s", status: "requires_payment_method" });
    retrieveDepositPaymentIntentMock.mockResolvedValue({ id: "pi_trip", clientSecret: "s2", status: "requires_payment_method" });

    await createOrResumeDepositIntent(shareToken, testDb.db); // fresh create

    // The shared limiter (src/modules/proposal/share-actions.ts) caps at
    // 20/hour across EVERY counted share-surface event — `makeSignedProposal`'s
    // own setup (option_selected/otp_requested/otp_verified/signed) already
    // spent some of that budget, so don't hardcode an exact trip-count; just
    // prove repeated resume calls DO eventually trip it within a bounded
    // number of attempts (never "unlimited").
    let rateLimited = false;
    for (let i = 0; i < 20 && !rateLimited; i++) {
      try {
        await createOrResumeDepositIntent(shareToken, testDb.db);
      } catch (error) {
        if (error instanceof PayDomainError && error.code === "rate_limited") {
          rateLimited = true;
        } else {
          throw error;
        }
      }
    }
    expect(rateLimited).toBe(true);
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
