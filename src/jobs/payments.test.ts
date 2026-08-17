/**
 * Stripe webhook processing job (T052), on real Postgres (pglite, zero env
 * vars), with src/integrations/stripe.ts's `retrieveCharge` MOCKED (no live
 * Stripe account — every other handler trusts the already-verified webhook
 * payload directly, per this file's own docstring, so nothing else needs
 * mocking). Proves: guarded/idempotent state transitions for succeeded/
 * processing/failed/refunded, the ACH delayed-failure lifecycle
 * (processing -> failed) restoring the retry path, lead auto-advance to
 * `won`, the deposit-paid/payment-failed notifications (deduped), the
 * `account.updated` Connect status cache, and never-regress-succeeded
 * guards on replay.
 */
import { eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const { retrieveChargeMock, captureErrorMock } = vi.hoisted(() => ({ retrieveChargeMock: vi.fn(), captureErrorMock: vi.fn() }));
vi.mock("@/integrations/stripe", () => ({ retrieveCharge: retrieveChargeMock }));
// Real `captureError`/`trackFunnelEvent` are no-ops under zero-env (no
// SENTRY_DSN/POSTHOG_API_KEY) — mocked here only so Finding 2's
// refund_unmatched anomaly path can assert it was actually reported, not
// silently swallowed.
vi.mock("@/lib/observability", () => ({ captureError: captureErrorMock, trackFunnelEvent: vi.fn() }));

import { auditLog } from "@/db/schema/audit";
import { company } from "@/db/schema/company";
import { contract } from "@/db/schema/contract";
import { customer } from "@/db/schema/customer";
import { estimate, estimateLine } from "@/db/schema/estimate";
import { lead } from "@/db/schema/lead";
import { notification } from "@/db/schema/notification";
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
import { ingestWebhookEvent } from "@/modules/webhooks";
import { createTestDb, type TestDb } from "@/test/db";
import { runPaymentsWebhook } from "./payments";

let testDb: TestDb;
let ownerId: string;

async function makeCompany(overrides: Partial<typeof company.$inferInsert> = {}): Promise<string> {
  return withoutTenant(async (tx) => {
    const [row] = await tx
      .insert(company)
      .values({
        name: "Payments Job Test Co",
        slug: `payments-job-test-co-${Math.random().toString(36).slice(2, 10)}`,
        termsText: "Standard terms.",
        proposalExpiryDays: 30,
        signVerificationMode: "stub",
        depositType: "percent",
        depositValue: 1000, // 10%
        stripeAccountId: `acct_${Math.random().toString(36).slice(2, 10)}`,
        stripeChargesEnabled: true,
        ...overrides,
      })
      .returning({ id: company.id });
    return row!.id;
  }, testDb.db);
}

interface SignedFixture {
  companyId: string;
  contractId: string;
  proposalId: string;
  leadId: string;
  depositDueCents: number;
}

/** Lead -> estimate ($1000 line, 10% deposit -> $100 due) -> proposal -> sent -> option selected -> OTP verified -> NATIVE signed (finalizes synchronously, no Dropbox Sign config). */
async function makeSignedContract(companyId: string): Promise<SignedFixture> {
  const session: Session = { userId: ownerId, companyId, role: "owner_office" };
  const { estimateId, lineId, leadId } = await withCompany(
    companyId,
    async (tx) => {
      const [cust] = await tx.insert(customer).values({ companyId, primaryName: "Payments Customer", phone: "+15551239999", email: "payments-homeowner@example.test" }).returning({ id: customer.id });
      const [prop] = await tx.insert(property).values({ companyId, customerId: cust!.id, addressLine1: "1 Payments Ln", city: "Testville", state: "TX", zip: "78700" }).returning({ id: property.id });
      const [leadRow] = await tx.insert(lead).values({ companyId, customerId: cust!.id, propertyId: prop!.id, source: "manual", stage: "estimating" }).returning({ id: lead.id });
      const [est] = await tx
        .insert(estimate)
        .values({ companyId, propertyId: prop!.id, leadId: leadRow!.id, createdBy: ownerId, jobType: "replacement", revision: 1, status: "approved", taxRateBps: 0 })
        .returning({ id: estimate.id });
      const [line] = await tx
        .insert(estimateLine)
        .values({ companyId, estimateId: est!.id, position: 1, description: "Line", quantity: 1, baseQuantity: 1, unit: "ea", unitCostCents: 100_000, otherCostCents: 100_000, costUnclassified: true, markupBps: 0, source: "manual", reviewState: "accepted", updatedBy: ownerId })
        .returning({ id: estimateLine.id });
      return { estimateId: est!.id, lineId: line!.id, leadId: leadRow!.id };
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

  const [contractRow] = await withoutTenant((tx) => tx.select().from(contract).where(eq(contract.proposalId, created.id)), testDb.db);

  return { companyId, contractId: contractRow!.id, proposalId: created.id, leadId, depositDueCents: contractRow!.depositDueCents };
}

/** A `requires_payment` payment row with a live Stripe intent — what src/modules/payment/pay.ts's `createOrResumeDepositIntent` would have created. */
async function makePaymentRow(fixture: SignedFixture, stripePaymentIntent: string): Promise<string> {
  const [row] = await withCompany(
    fixture.companyId,
    (tx) =>
      tx
        .insert(payment)
        .values({ companyId: fixture.companyId, contractId: fixture.contractId, kind: "deposit", method: "card", amountCents: fixture.depositDueCents, status: "requires_payment", stripePaymentIntent })
        .returning({ id: payment.id }),
    testDb.db,
  );
  return row!.id;
}

async function makeWebhookEvent(eventId: string, type: string, object: Record<string, unknown>): Promise<string> {
  const { id } = await ingestWebhookEvent({ source: "stripe", eventId, payload: { id: eventId, object: "event", type, data: { object } }, signatureValid: true }, testDb.db);
  return id;
}

function paymentIntentEvent(id: string, amountCents: number, status: string, extra: Record<string, unknown> = {}): Record<string, unknown> {
  return { id, object: "payment_intent", amount: amountCents, currency: "usd", status, payment_method_types: ["card"], ...extra };
}

beforeAll(async () => {
  testDb = await createTestDb();
  const bootstrapCompanyId = await withoutTenant(async (tx) => {
    const [row] = await tx.insert(company).values({ name: "Payments Job Bootstrap Co", slug: "payments-job-bootstrap-co" }).returning({ id: company.id });
    return row!.id;
  }, testDb.db);
  ownerId = await withCompany(
    bootstrapCompanyId,
    async (tx) => {
      const [owner] = await tx.insert(appUser).values({ companyId: bootstrapCompanyId, email: "owner@payments-job-bootstrap.test", name: "Owner", role: "owner_office" }).returning({ id: appUser.id });
      return owner!.id;
    },
    testDb.db,
  );
});

afterAll(async () => {
  await testDb.close();
});

beforeEach(() => {
  retrieveChargeMock.mockReset();
  retrieveChargeMock.mockResolvedValue({ receiptUrl: "https://pay.stripe.com/receipts/test" });
  captureErrorMock.mockReset();
});

describe("runPaymentsWebhook — not actionable", () => {
  it("skips a nonexistent webhook_events id", async () => {
    const result = await runPaymentsWebhook({ webhookEventId: "00000000-0000-0000-0000-000000000000" }, testDb.db);
    expect(result).toEqual({ status: "skipped-not-actionable" });
  });

  it("skips an event type this app doesn't handle", async () => {
    const id = await makeWebhookEvent("evt_unhandled", "payment_intent.created", paymentIntentEvent("pi_unhandled", 1000, "requires_payment_method"));
    const result = await runPaymentsWebhook({ webhookEventId: id }, testDb.db);
    expect(result).toEqual({ status: "skipped-not-actionable" });
  });

  it("skips a payment_intent event for an intent this app never created", async () => {
    const id = await makeWebhookEvent("evt_foreign", "payment_intent.succeeded", paymentIntentEvent("pi_foreign", 1000, "succeeded"));
    const result = await runPaymentsWebhook({ webhookEventId: id }, testDb.db);
    expect(result).toEqual({ status: "skipped-not-actionable" });
    expect(retrieveChargeMock).not.toHaveBeenCalled();
  });
});

describe("runPaymentsWebhook — payment_intent.succeeded", () => {
  it("marks the payment succeeded, fetches the receipt, advances the proposal + lead, notifies, and is idempotent on replay", async () => {
    const companyId = await makeCompany();
    const fixture = await makeSignedContract(companyId);
    await makePaymentRow(fixture, "pi_succeeded_1");

    const id = await makeWebhookEvent("evt_succeeded_1", "payment_intent.succeeded", paymentIntentEvent("pi_succeeded_1", fixture.depositDueCents, "succeeded", { latest_charge: "ch_1", payment_method_types: ["card"] }));

    const result = await runPaymentsWebhook({ webhookEventId: id }, testDb.db);
    expect(result).toEqual({ status: "succeeded" });
    expect(retrieveChargeMock).toHaveBeenCalledWith(expect.any(String), "ch_1");

    const [paymentRow] = await withCompany(companyId, (tx) => tx.select().from(payment).where(eq(payment.contractId, fixture.contractId)), testDb.db);
    expect(paymentRow).toMatchObject({ status: "succeeded", method: "card", receiptUrl: "https://pay.stripe.com/receipts/test", failureCode: null });

    const [proposalRow] = await withCompany(companyId, (tx) => tx.select({ status: proposal.status }).from(proposal).where(eq(proposal.id, fixture.proposalId)), testDb.db);
    expect(proposalRow).toEqual({ status: "deposit_paid" });

    const events = await withCompany(companyId, (tx) => tx.select({ type: proposalEvent.type }).from(proposalEvent).where(eq(proposalEvent.proposalId, fixture.proposalId)), testDb.db);
    expect(events.map((e) => e.type)).toContain("payment_succeeded");

    const [leadRow] = await withCompany(companyId, (tx) => tx.select({ stage: lead.stage }).from(lead).where(eq(lead.id, fixture.leadId)), testDb.db);
    expect(leadRow).toEqual({ stage: "won" });

    const notifications = await withCompany(companyId, (tx) => tx.select({ kind: notification.kind }).from(notification).where(eq(notification.userId, ownerId)), testDb.db);
    expect(notifications.map((n) => n.kind)).toContain("deposit_paid");

    const auditRows = await withCompany(companyId, (tx) => tx.select({ action: auditLog.action, entityType: auditLog.entityType, entityId: auditLog.entityId }).from(auditLog).where(eq(auditLog.entityType, "payment")), testDb.db);
    expect(auditRows).toContainEqual({ action: "succeeded", entityType: "payment", entityId: paymentRow!.id });

    // Replay: the SAME event id is already durably persisted -> dedupe means this exact
    // webhookEventId would never be re-delivered to the job in production (ingestWebhookEvent's
    // own idempotency), but a SECOND, distinct event for the same already-succeeded intent
    // (e.g. a duplicate delivery Stripe sends with a different event id) must still be a no-op.
    const replayId = await makeWebhookEvent("evt_succeeded_1_replay", "payment_intent.succeeded", paymentIntentEvent("pi_succeeded_1", fixture.depositDueCents, "succeeded", { latest_charge: "ch_1" }));
    const replayResult = await runPaymentsWebhook({ webhookEventId: replayId }, testDb.db);
    expect(replayResult).toEqual({ status: "already_processed" });

    const notificationsAfterReplay = await withCompany(companyId, (tx) => tx.select({ id: notification.id }).from(notification).where(eq(notification.userId, ownerId)), testDb.db);
    expect(notificationsAfterReplay).toHaveLength(notifications.length); // deduped — no second notification
  });

  it("still marks succeeded when the receipt fetch fails (receipt URL is a convenience, not money-critical)", async () => {
    const companyId = await makeCompany();
    const fixture = await makeSignedContract(companyId);
    await makePaymentRow(fixture, "pi_succeeded_receipt_fail");
    retrieveChargeMock.mockRejectedValue(new Error("Stripe responded 503"));

    const id = await makeWebhookEvent("evt_succeeded_receipt_fail", "payment_intent.succeeded", paymentIntentEvent("pi_succeeded_receipt_fail", fixture.depositDueCents, "succeeded", { latest_charge: "ch_2" }));
    const result = await runPaymentsWebhook({ webhookEventId: id }, testDb.db);
    expect(result).toEqual({ status: "succeeded" });

    const [paymentRow] = await withCompany(companyId, (tx) => tx.select({ status: payment.status, receiptUrl: payment.receiptUrl }).from(payment).where(eq(payment.contractId, fixture.contractId)), testDb.db);
    expect(paymentRow).toEqual({ status: "succeeded", receiptUrl: null });
  });

  it("records a loud, durable anomaly when Stripe's charged amount disagrees with the amount this app recorded — and stays quiet when they agree", async () => {
    const companyId = await makeCompany();
    const fixture = await makeSignedContract(companyId);
    const paymentId = await makePaymentRow(fixture, "pi_amount_mismatch");

    // Stripe reports a DIFFERENT amount than the deposit row holds — the one
    // thing this handler never used to look at.
    const chargedCents = fixture.depositDueCents + 2_500;
    const id = await makeWebhookEvent(
      "evt_amount_mismatch",
      "payment_intent.succeeded",
      paymentIntentEvent("pi_amount_mismatch", chargedCents, "succeeded", { latest_charge: "ch_mismatch" }),
    );
    const result = await runPaymentsWebhook({ webhookEventId: id }, testDb.db);

    // The webhook is NOT thrown away: the money did arrive, so the succeeded
    // transition stands (throwing would grind through Inngest's retries and
    // end up mislabelling a successful payment as stuck).
    expect(result).toEqual({ status: "succeeded" });

    // ...and our own figure is NOT silently reconciled to Stripe's, which
    // would erase the evidence that they ever differed.
    const [paymentRow] = await withCompany(companyId, (tx) => tx.select({ status: payment.status, amountCents: payment.amountCents }).from(payment).where(eq(payment.id, paymentId)), testDb.db);
    expect(paymentRow).toEqual({ status: "succeeded", amountCents: fixture.depositDueCents });

    // Channel 1: a durable audit row carrying BOTH figures.
    const auditRows = await withCompany(
      companyId,
      (tx) => tx.select({ action: auditLog.action, previousValue: auditLog.previousValue, newValue: auditLog.newValue }).from(auditLog).where(eq(auditLog.entityId, paymentId)),
      testDb.db,
    );
    const mismatchAudit = auditRows.find((r) => r.action === "amount_mismatch");
    expect(mismatchAudit).toBeDefined();
    expect(mismatchAudit!.previousValue).toEqual({ amountCents: fixture.depositDueCents });
    expect(mismatchAudit!.newValue).toMatchObject({ chargedAmountCents: chargedCents, paymentIntentId: "pi_amount_mismatch" });

    // Channel 2: Sentry, with both figures on the breadcrumb.
    expect(captureErrorMock).toHaveBeenCalledWith(
      expect.any(Error),
      expect.objectContaining({ stage: "payments-amount-mismatch", paymentId, recordedAmountCents: fixture.depositDueCents, chargedAmountCents: chargedCents }),
    );

    // Channel 3: the in-app notification the responsible user actually sees.
    const notifications = await withCompany(companyId, (tx) => tx.select({ kind: notification.kind }).from(notification).where(eq(notification.userId, ownerId)), testDb.db);
    expect(notifications.map((n) => n.kind)).toContain("payment_amount_mismatch");

    // No false positives: an agreeing amount records nothing extra.
    captureErrorMock.mockClear();
    const matched = await makeSignedContract(companyId);
    const matchedPaymentId = await makePaymentRow(matched, "pi_amount_match");
    const matchedId = await makeWebhookEvent(
      "evt_amount_match",
      "payment_intent.succeeded",
      paymentIntentEvent("pi_amount_match", matched.depositDueCents, "succeeded", { latest_charge: "ch_match" }),
    );
    expect(await runPaymentsWebhook({ webhookEventId: matchedId }, testDb.db)).toEqual({ status: "succeeded" });
    expect(captureErrorMock).not.toHaveBeenCalled();
    const matchedAudits = await withCompany(companyId, (tx) => tx.select({ action: auditLog.action }).from(auditLog).where(eq(auditLog.entityId, matchedPaymentId)), testDb.db);
    expect(matchedAudits.map((r) => r.action)).not.toContain("amount_mismatch");
  });

  it("never regresses an already-refunded payment back to succeeded", async () => {
    const companyId = await makeCompany();
    const fixture = await makeSignedContract(companyId);
    const paymentId = await makePaymentRow(fixture, "pi_already_refunded");
    await withCompany(companyId, (tx) => tx.update(payment).set({ status: "refunded" }).where(eq(payment.id, paymentId)), testDb.db);

    const id = await makeWebhookEvent("evt_late_succeeded", "payment_intent.succeeded", paymentIntentEvent("pi_already_refunded", fixture.depositDueCents, "succeeded", { latest_charge: "ch_3" }));
    const result = await runPaymentsWebhook({ webhookEventId: id }, testDb.db);
    expect(result).toEqual({ status: "already_processed" });

    const [paymentRow] = await withCompany(companyId, (tx) => tx.select({ status: payment.status }).from(payment).where(eq(payment.id, paymentId)), testDb.db);
    expect(paymentRow).toEqual({ status: "refunded" });
  });

  /**
   * FINDING I-1. `docs/architecture.md` states categorically: "Never call an
   * external API inside an open transaction." This handler did exactly
   * that — `retrieveCharge` (a 10 s Stripe client timeout) ran inside the
   * open `withCompany` transaction, BEFORE the guarded status UPDATE, to
   * fetch a receipt link the code itself calls "a convenience, not the
   * money-critical fact". A Stripe incident meant every
   * `payment_intent.succeeded` delivery — plus Inngest's retries of the
   * same events — held a pooled Neon connection and an open tenant
   * transaction for ten seconds. The deposit still recorded; the app
   * stopped answering for every other tenant.
   *
   * `withCompany` sets `SET LOCAL ROLE app_user` and `app.company_id` for
   * the life of its transaction; both revert at COMMIT. pglite is a single
   * connection, so a query issued from inside the mock observes whichever
   * state that connection is in.
   */
  it("calls Stripe with NO tenant transaction open (I-1)", async () => {
    const companyId = await makeCompany();
    const fixture = await makeSignedContract(companyId);
    await makePaymentRow(fixture, "pi_no_open_tx");

    let observed: { role: string; companySetting: string } | null = null;
    retrieveChargeMock.mockImplementation(async () => {
      const result = await testDb.db.execute(
        sql`select current_user::text as role, coalesce(current_setting('app.company_id', true), '') as company_setting`,
      );
      const row = (result.rows as unknown as { role: string; company_setting: string }[])[0]!;
      observed = { role: row.role, companySetting: row.company_setting };
      return { receiptUrl: "https://pay.stripe.com/receipts/split" };
    });

    const id = await makeWebhookEvent("evt_no_open_tx", "payment_intent.succeeded", paymentIntentEvent("pi_no_open_tx", fixture.depositDueCents, "succeeded", { latest_charge: "ch_split" }));
    const result = await runPaymentsWebhook({ webhookEventId: id }, testDb.db);

    expect(result).toEqual({ status: "succeeded" });
    expect(observed).not.toBeNull();
    expect(observed!.role).not.toBe("app_user");
    expect(observed!.companySetting).toBe("");

    // The hoist did not cost the receipt: it is still recorded, by the
    // guarded UPDATE that now runs with the value already in hand.
    const [paymentRow] = await withCompany(companyId, (tx) => tx.select({ receiptUrl: payment.receiptUrl }).from(payment).where(eq(payment.contractId, fixture.contractId)), testDb.db);
    expect(paymentRow).toEqual({ receiptUrl: "https://pay.stripe.com/receipts/split" });
  });
});

describe("runPaymentsWebhook — ACH delayed failure (processing -> failed) restores the retry path", () => {
  it("processing marks the payment processing (visible bank-transfer-processing state)", async () => {
    const companyId = await makeCompany();
    const fixture = await makeSignedContract(companyId);
    await makePaymentRow(fixture, "pi_ach_1");

    const id = await makeWebhookEvent("evt_ach_processing", "payment_intent.processing", paymentIntentEvent("pi_ach_1", fixture.depositDueCents, "processing", { payment_method_types: ["us_bank_account"] }));
    const result = await runPaymentsWebhook({ webhookEventId: id }, testDb.db);
    expect(result).toEqual({ status: "processing" });

    const [paymentRow] = await withCompany(companyId, (tx) => tx.select({ status: payment.status, method: payment.method }).from(payment).where(eq(payment.contractId, fixture.contractId)), testDb.db);
    expect(paymentRow).toEqual({ status: "processing", method: "ach" });
  });

  it("a delayed payment_failed after processing transitions to failed, restoring the retry path, and notifies + logs payment_failed", async () => {
    const companyId = await makeCompany();
    const fixture = await makeSignedContract(companyId);
    await makePaymentRow(fixture, "pi_ach_2");

    const processingId = await makeWebhookEvent("evt_ach2_processing", "payment_intent.processing", paymentIntentEvent("pi_ach_2", fixture.depositDueCents, "processing", { payment_method_types: ["us_bank_account"] }));
    await runPaymentsWebhook({ webhookEventId: processingId }, testDb.db);

    const failedId = await makeWebhookEvent(
      "evt_ach2_failed",
      "payment_intent.payment_failed",
      paymentIntentEvent("pi_ach_2", fixture.depositDueCents, "requires_payment_method", {
        payment_method_types: ["us_bank_account"],
        last_payment_error: { code: "bank_account_unusable", message: "Your bank account could not be used." },
      }),
    );
    const result = await runPaymentsWebhook({ webhookEventId: failedId }, testDb.db);
    expect(result).toEqual({ status: "failed" });

    const [paymentRow] = await withCompany(companyId, (tx) => tx.select({ status: payment.status, failureCode: payment.failureCode }).from(payment).where(eq(payment.contractId, fixture.contractId)), testDb.db);
    expect(paymentRow).toEqual({ status: "failed", failureCode: "bank_account_unusable" });

    // Retry path restored: src/modules/payment/pay.ts's LIVE_PAYMENT_STATUSES
    // only counts requires_payment/processing as "already live" — `failed`
    // is NOT in that set, so a fresh POST /pay would insert a new row. This
    // job's job is only the state transition; the retry INSERT itself is
    // covered in src/modules/payment/pay.test.ts.
    expect(["requires_payment", "processing"]).not.toContain(paymentRow!.status);

    const events = await withCompany(companyId, (tx) => tx.select({ type: proposalEvent.type, metadata: proposalEvent.metadata }).from(proposalEvent).where(eq(proposalEvent.proposalId, fixture.proposalId)), testDb.db);
    expect(events.map((e) => e.type)).toContain("payment_failed");

    const notifications = await withCompany(companyId, (tx) => tx.select({ kind: notification.kind }).from(notification).where(eq(notification.userId, ownerId)), testDb.db);
    expect(notifications.map((n) => n.kind)).toContain("payment_failed");

    const auditRows = await withCompany(companyId, (tx) => tx.select({ action: auditLog.action }).from(auditLog).where(eq(auditLog.entityType, "payment")), testDb.db);
    expect(auditRows.map((r) => r.action)).toContain("failed");
  });

  it("a same-day card decline (requires_payment -> failed, no processing step) also transitions to failed", async () => {
    const companyId = await makeCompany();
    const fixture = await makeSignedContract(companyId);
    await makePaymentRow(fixture, "pi_card_decline");

    const id = await makeWebhookEvent(
      "evt_card_decline",
      "payment_intent.payment_failed",
      paymentIntentEvent("pi_card_decline", fixture.depositDueCents, "requires_payment_method", { last_payment_error: { code: "card_declined" } }),
    );
    const result = await runPaymentsWebhook({ webhookEventId: id }, testDb.db);
    expect(result).toEqual({ status: "failed" });
  });

  it("never regresses an already-succeeded payment on a stale/out-of-order failed event", async () => {
    const companyId = await makeCompany();
    const fixture = await makeSignedContract(companyId);
    const paymentId = await makePaymentRow(fixture, "pi_stale_fail");
    await withCompany(companyId, (tx) => tx.update(payment).set({ status: "succeeded" }).where(eq(payment.id, paymentId)), testDb.db);

    const id = await makeWebhookEvent("evt_stale_fail", "payment_intent.payment_failed", paymentIntentEvent("pi_stale_fail", fixture.depositDueCents, "requires_payment_method", { last_payment_error: { code: "generic_decline" } }));
    const result = await runPaymentsWebhook({ webhookEventId: id }, testDb.db);
    expect(result).toEqual({ status: "already_processed" });

    const [paymentRow] = await withCompany(companyId, (tx) => tx.select({ status: payment.status }).from(payment).where(eq(payment.id, paymentId)), testDb.db);
    expect(paymentRow).toEqual({ status: "succeeded" });
  });
});

describe("runPaymentsWebhook — charge.refunded", () => {
  it("marks a succeeded payment refunded", async () => {
    const companyId = await makeCompany();
    const fixture = await makeSignedContract(companyId);
    const paymentId = await makePaymentRow(fixture, "pi_refund_1");
    await withCompany(companyId, (tx) => tx.update(payment).set({ status: "succeeded" }).where(eq(payment.id, paymentId)), testDb.db);

    const id = await makeWebhookEvent("evt_refunded_1", "charge.refunded", { id: "ch_refund_1", object: "charge", amount: fixture.depositDueCents, amount_refunded: fixture.depositDueCents, currency: "usd", refunded: true, payment_intent: "pi_refund_1" });
    const result = await runPaymentsWebhook({ webhookEventId: id }, testDb.db);
    expect(result).toEqual({ status: "refunded" });

    const [paymentRow] = await withCompany(companyId, (tx) => tx.select({ status: payment.status }).from(payment).where(eq(payment.id, paymentId)), testDb.db);
    expect(paymentRow).toEqual({ status: "refunded" });

    const auditRows = await withCompany(companyId, (tx) => tx.select({ action: auditLog.action, entityId: auditLog.entityId }).from(auditLog).where(eq(auditLog.entityType, "payment")), testDb.db);
    expect(auditRows).toContainEqual({ action: "refunded", entityId: paymentId });
  });

  it("dedupes a genuine replay (already refunded) silently — no captureError, no duplicate audit row", async () => {
    const companyId = await makeCompany();
    const fixture = await makeSignedContract(companyId);
    const paymentId = await makePaymentRow(fixture, "pi_refund_replay");
    await withCompany(companyId, (tx) => tx.update(payment).set({ status: "refunded" }).where(eq(payment.id, paymentId)), testDb.db);

    const id = await makeWebhookEvent("evt_refund_replay", "charge.refunded", { id: "ch_refund_replay", object: "charge", amount: fixture.depositDueCents, amount_refunded: fixture.depositDueCents, currency: "usd", refunded: true, payment_intent: "pi_refund_replay" });
    const result = await runPaymentsWebhook({ webhookEventId: id }, testDb.db);
    expect(result).toEqual({ status: "already_processed" });
    expect(captureErrorMock).not.toHaveBeenCalled();
  });

  it(
    "Finding 2: a refund event for a payment NOT (yet) marked succeeded is never silently dropped — Stripe does not " +
      "guarantee webhook delivery order, so this reports to Sentry + writes a visible refund_unmatched audit row, " +
      "without guessing at payment.status",
    async () => {
      const companyId = await makeCompany();
      const fixture = await makeSignedContract(companyId);
      const paymentId = await makePaymentRow(fixture, "pi_refund_unmatched");
      // Payment is still `requires_payment` — the refund event arrived
      // before the corresponding payment_intent.succeeded event ever did.

      const id = await makeWebhookEvent("evt_refund_unmatched", "charge.refunded", { id: "ch_refund_unmatched", object: "charge", amount: fixture.depositDueCents, amount_refunded: fixture.depositDueCents, currency: "usd", refunded: true, payment_intent: "pi_refund_unmatched" });
      const result = await runPaymentsWebhook({ webhookEventId: id }, testDb.db);
      expect(result).toEqual({ status: "refund_unmatched" });
      expect(captureErrorMock).toHaveBeenCalledTimes(1);

      // payment.status is left untouched — never guessed/mutated from a refund event alone.
      const [paymentRow] = await withCompany(companyId, (tx) => tx.select({ status: payment.status }).from(payment).where(eq(payment.id, paymentId)), testDb.db);
      expect(paymentRow).toEqual({ status: "requires_payment" });

      const auditRows = await withCompany(companyId, (tx) => tx.select({ action: auditLog.action, entityId: auditLog.entityId }).from(auditLog).where(eq(auditLog.entityType, "payment")), testDb.db);
      expect(auditRows).toContainEqual({ action: "refund_unmatched", entityId: paymentId });
    },
  );
});

describe("runPaymentsWebhook — account.updated (Stripe Connect status cache, T050)", () => {
  it("updates the company's cached charges_enabled/details_submitted from the event payload", async () => {
    const companyId = await withoutTenant(async (tx) => {
      const [row] = await tx.insert(company).values({ name: "Connect Webhook Co", slug: `connect-webhook-co-${Math.random().toString(36).slice(2, 10)}`, stripeAccountId: "acct_webhook_1" }).returning({ id: company.id });
      return row!.id;
    }, testDb.db);

    const id = await makeWebhookEvent("evt_account_updated_1", "account.updated", { id: "acct_webhook_1", object: "account", charges_enabled: true, details_submitted: true });
    const result = await runPaymentsWebhook({ webhookEventId: id }, testDb.db);
    expect(result).toEqual({ status: "account_updated" });

    const [companyRow] = await withCompany(companyId, (tx) => tx.select({ chargesEnabled: company.stripeChargesEnabled, detailsSubmitted: company.stripeDetailsSubmitted }).from(company).where(eq(company.id, companyId)), testDb.db);
    expect(companyRow).toEqual({ chargesEnabled: true, detailsSubmitted: true });
  });

  it("skips (no company match) for an account id this app never onboarded", async () => {
    const id = await makeWebhookEvent("evt_account_updated_foreign", "account.updated", { id: "acct_foreign", object: "account", charges_enabled: true, details_submitted: true });
    const result = await runPaymentsWebhook({ webhookEventId: id }, testDb.db);
    expect(result).toEqual({ status: "skipped-not-actionable" });
  });
});
