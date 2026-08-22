/**
 * Cross-cutting audit-trail wiring proof (T089) + the audit-coverage
 * invariant (polish audit I8), on real Postgres (pglite, zero env vars).
 *
 * WHAT THIS IS: for each mutation class in the golden estimate-to-cash path
 * — estimate create / line CRUD / status transitions, proposal create /
 * options update / approve-send / supersede / viewed / option-selected,
 * contract create + signature finalize, payment create + webhook
 * transitions, lead create / manual stage / assignment / auto-advance,
 * customer merge / consent, the opt-out registry, import
 * create-map-confirm-apply, and export request — this file calls the REAL
 * domain function and asserts an `audit_log` row exists with the correct
 * entity_type/action/actor, and a NON-NULL previous_value wherever existing
 * state changed (constitution VII: who, what, when, previous value). Where
 * a gap appears, the DOMAIN FUNCTION gets fixed — this test is never
 * weakened to accommodate one (group-O-brief.md, T089 binding decision).
 *
 * THE I8 INVARIANT (the finding's sanctioned "lighter" formulation, chosen
 * deliberately): the final test asserts the EXACT set of distinct
 * (entity_type, action) pairs this suite produced against a checked-in
 * expected list, plus two blanket rules over every row — `actor` always
 * present and well-formed, and `previous_value` non-null for every action
 * in PREVIOUS_VALUE_REQUIRED. Honest limits: this catches (a) an audited
 * mutation silently losing its audit row (missing pair / failing per-class
 * assertion), (b) a driven mutation changing its audit shape (visible list
 * diff), and (c) any driven row regressing actor/previous-value discipline.
 * It CANNOT catch a brand-new mutation path nobody added to this flow —
 * that is a review-time rule: new money/legal mutations get driven here in
 * the same PR that adds them (the same social contract rls-coverage.test.ts
 * relies on for brand-new tables defined outside `tenantTable`).
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

const {
  createDepositPaymentIntentMock,
  retrieveDepositPaymentIntentMock,
  cancelDepositPaymentIntentMock,
  retrieveChargeMock,
  createEmbeddedSignatureRequestMock,
  getEmbeddedSignUrlMock,
  draftEstimateLinesMock,
  mockIntegrations,
} = vi.hoisted(() => ({
  createDepositPaymentIntentMock: vi.fn(),
  retrieveDepositPaymentIntentMock: vi.fn(),
  cancelDepositPaymentIntentMock: vi.fn(),
  retrieveChargeMock: vi.fn(),
  createEmbeddedSignatureRequestMock: vi.fn(),
  getEmbeddedSignUrlMock: vi.fn(),
  draftEstimateLinesMock: vi.fn(),
  mockIntegrations: { enabled: new Set<string>(["stripe"]) },
}));
// Only `hasIntegration` for the two mocked providers is overridden (same
// pattern as pay.test.ts) — everything else stays the real zero-env module,
// since this suite drives real OTP/signing/domain flows. dropboxSign is
// flipped on only for the embedded-branch drive (sign_provider_ref_set).
vi.mock("@/lib/env", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/env")>();
  return {
    ...actual,
    hasIntegration: (name: string, source?: unknown) =>
      name === "stripe" || name === "dropboxSign"
        ? mockIntegrations.enabled.has(name)
        : actual.hasIntegration(name as never, source as never),
  };
});
vi.mock("@/integrations/sign", () => ({
  createEmbeddedSignatureRequest: createEmbeddedSignatureRequestMock,
  getEmbeddedSignUrl: getEmbeddedSignUrlMock,
}));
// The AI gateway itself (aiCall/ai_event bookkeeping) is not under test
// here — the drive inserts the governed ai_event row directly and mocks the
// model call, so runEstimateDraft's audit wiring (ai_draft_requested /
// status changes / applied / lines_replaced) runs for real against pglite.
vi.mock("@/modules/ai/draft-estimate", () => ({ draftEstimateLines: draftEstimateLinesMock }));
vi.mock("@/integrations/stripe", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/integrations/stripe")>();
  return {
    StripeRequestError: actual.StripeRequestError,
    createDepositPaymentIntent: createDepositPaymentIntentMock,
    retrieveDepositPaymentIntent: retrieveDepositPaymentIntentMock,
    cancelDepositPaymentIntent: cancelDepositPaymentIntentMock,
    retrieveCharge: retrieveChargeMock,
  };
});

import { and, eq } from "drizzle-orm";
import { aiEvent } from "@/db/schema/ai";
import { auditLog } from "@/db/schema/audit";
import { company } from "@/db/schema/company";
import { contract } from "@/db/schema/contract";
import { estimateLine } from "@/db/schema/estimate";
import { priceBookItem } from "@/db/schema/pricebook";
import { proposalOption } from "@/db/schema/proposal";
import { withCompany, withoutTenant } from "@/db/tenancy";
import type { Session } from "@/lib/auth";
import { requestOtp, verifyOtp } from "@/modules/contract/otp";
import { startOrFinalizeSigning } from "@/modules/contract/sign";
import { assignLead } from "@/modules/crm/assignment";
import { mergeCustomers } from "@/modules/crm/dedupe";
import { createLead, recordVerbalConsent, updateLeadStage } from "@/modules/crm/leads";
import {
  acknowledgeAddendum,
  addScopeStatement,
  attachEstimate,
  beginBidding,
  createBidPackage,
  markOverdueBidPackagesMissed,
  recordSystemBidDeliveryOutcome,
  reopenMissedBidPackage,
  recordAddendum,
  recordBidDelivery,
  recordBidNoBid,
  recordOutcome,
  recordSubcontract,
  removeScopeStatement,
  reorderScopeStatements,
  submitBid,
  updateScopeStatement,
} from "@/modules/bidding";
import { recordPhoneOptOut } from "@/modules/crm/optout";
import { addLine, approve, createEstimate, deleteLine, setEstimatePricing, setPricingMode, submitForReview, updateLine } from "@/modules/estimate";
import { createExportJob } from "@/modules/export";
import { applyPriceBookImportBatch, confirmPriceBookMapping, createImportBatch, runPriceBookMapping } from "@/modules/import";
import { createOrResumeDepositIntent } from "@/modules/payment/pay";
import { createPriceBookItem, softDeletePriceBookItem, updatePriceBookItem } from "@/modules/pricebook";
import { createProposal, updateProposalOptions } from "@/modules/proposal";
import { approveAndSend } from "@/modules/proposal/send";
import { resolveShareToken } from "@/modules/proposal/share";
import { selectOption } from "@/modules/proposal/share-actions";
import { ingestWebhookEvent } from "@/modules/webhooks";
import { markPaymentProcessingStuck, runPaymentsWebhook } from "@/jobs/payments";
import { runExpireProposals } from "@/jobs/proposal-expiry";
import { runEstimateDraft } from "@/jobs/estimate-draft";
import { requestAiDraft } from "@/modules/estimate";
import { acceptLine } from "@/modules/estimate/dispositions";
import { finalizeSignature } from "@/modules/contract/sign";
import { createMeasurementReport, verifyMeasurementReport } from "@/modules/measurement";
import {
  deleteComplianceDocument,
  fileComplianceDocument,
  setBidRequiredDocumentKinds,
  supersedeComplianceDocument,
  updateComplianceDocument,
} from "@/modules/compliance";
import {
  createConditionModifier,
  createCrew,
  deleteConditionModifier,
  recomputeDerivedLabor,
  setDerivedLabor,
  updateConditionModifier,
  updateCrew,
} from "@/modules/pricebook";
import { updateConnectStatusFromAccountEvent } from "@/modules/payment/connect";
import { runDispositionRollup, setAiDraftingDefaultOn } from "@/modules/ai/rollup";
import { updateCompanySettings } from "@/modules/company";
import { recordOpportunityDecision, refreshOpportunities } from "@/modules/opportunity";
import { opportunity } from "@/db/schema/opportunity";
import { createTestDb, type TestDb } from "@/test/db";
import { draftResult } from "@/test/ai-draft-fixtures";
import { enableApprovedSources, federalExtract, fetchReturning } from "@/test/opportunity-fixtures";

let testDb: TestDb;
let companyId: string;
let session: Session;
let salesUserId: string;

/** Every entity id the golden-path drive produced, for the per-class assertions. */
const ids = {
  priceBookItemId: "",
  deletedPriceBookItemId: "",
  leadId: "",
  customerId: "",
  propertyId: "",
  mergedAwayCustomerId: "",
  optOutCustomerId: "",
  estimateId: "",
  keptLineId: "",
  deletedLineId: "",
  proposalV1Id: "",
  proposalV2Id: "",
  contractId: "",
  paymentId: "",
  importBatchId: "",
  exportJobId: "",
  // Fix round 1 (review finding 7) — the extended drive:
  declinedProposalId: "",
  declinedContractId: "",
  repricedProposalId: "",
  repricedContractId: "",
  failedPaymentId: "",
  refundedPaymentId: "",
  expiredProposalId: "",
  measurementReportId: "",
  draftEstimateId: "",
  draftLineRun2Id: "",
  // G1 review, M5 — the bidding domain's fifteen audited mutations:
  bidPackageId: "",
  noBidPackageId: "",
  sweptThenReopenedBidPackageId: "",
  bidAddendumId: "",
  bidDeliveryId: "",
  systemBidDeliveryId: "",
  scopeStatementId: "",
  // Group H, T090 — a bid/no-bid decision is a record the company reads
  // back next quarter, so it is audited and so it is driven here.
  pursuedDecisionId: "",
  declinedDecisionId: "",
  // T105 — contracts/events.md's "Audit events added" table:
  crewId: "",
  derivedLaborItemId: "",
  componentEditedItemId: "",
  conditionModifierId: "",
  unfiredConditionModifierId: "",
  deactivatedConditionModifierId: "",
  steepMeasurementReportId: "",
  pricingEstimateId: "",
  pricedLineId: "",
  complianceDocumentId: "",
  supersedingComplianceDocumentId: "",
  deletedComplianceDocumentId: "",
};

type AuditRow = typeof auditLog.$inferSelect;

async function rowsFor(entityId: string): Promise<AuditRow[]> {
  return withCompany(companyId, (tx) => tx.select().from(auditLog).where(eq(auditLog.entityId, entityId)), testDb.db);
}

/** Assert exactly-one audit row of this shape exists, with the expected actor and (when required) a non-null previous_value. */
function expectAudit(
  rows: AuditRow[],
  expected: { entityType: string; action: string; actor?: string | RegExp; previousValueNonNull?: boolean },
): AuditRow {
  const matches = rows.filter((r) => r.entityType === expected.entityType && r.action === expected.action);
  expect(matches, `${expected.entityType}/${expected.action} audit row`).toHaveLength(1);
  const row = matches[0]!;
  if (expected.actor instanceof RegExp) {
    expect(row.actor, `${expected.entityType}/${expected.action} actor`).toMatch(expected.actor);
  } else if (expected.actor) {
    expect(row.actor, `${expected.entityType}/${expected.action} actor`).toBe(expected.actor);
  }
  if (expected.previousValueNonNull) {
    expect(row.previousValue, `${expected.entityType}/${expected.action} previous_value`).not.toBeNull();
  }
  return row;
}

const PRICE_BOOK_CSV = "Name,Unit,Cost\nImported Shingle,bundle,42.50\n";

beforeAll(async () => {
  testDb = await createTestDb();

  companyId = await withoutTenant(async (tx) => {
    const [row] = await tx
      .insert(company)
      .values({
        name: "Wiring Proof Co",
        slug: "wiring-proof-co",
        termsText: "Attorney-approved terms.",
        proposalExpiryDays: 30,
        signVerificationMode: "stub",
        depositType: "percent",
        depositValue: 1000, // 10%
        stripeAccountId: "acct_wiring",
        stripeChargesEnabled: true,
      })
      .returning({ id: company.id });
    return row!.id;
  }, testDb.db);

  const users = await withCompany(
    companyId,
    async (tx) => {
      const { appUser } = await import("@/db/schema/user");
      const [owner] = await tx.insert(appUser).values({ companyId, email: "owner@wiring.test", name: "Owner", role: "owner_office" }).returning({ id: appUser.id });
      const [sales] = await tx.insert(appUser).values({ companyId, email: "sales@wiring.test", name: "Sales", role: "sales" }).returning({ id: appUser.id });
      return { ownerId: owner!.id, salesId: sales!.id };
    },
    testDb.db,
  );
  session = { userId: users.ownerId, companyId, role: "owner_office" };
  salesUserId = users.salesId;

  // --- Price book: create / update / soft-delete -------------------------
  ids.priceBookItemId = (await createPriceBookItem(session, { kind: "material", name: "Wiring Shingle", unit: "bundle", unitCostCents: 3200, origin: "manual" }, testDb.db)).id;
  await updatePriceBookItem(session, { priceBookItemId: ids.priceBookItemId, unitCostCents: 3300 }, testDb.db);
  ids.deletedPriceBookItemId = (await createPriceBookItem(session, { kind: "labor", name: "Wiring Tearoff", unit: "hr", unitCostCents: 6500, origin: "manual" }, testDb.db)).id;
  await softDeletePriceBookItem(session, ids.deletedPriceBookItemId, testDb.db);

  // --- Company settings (also configures fixed assignment for assignLead) --
  await updateCompanySettings(session, { assignmentRule: "fixed", defaultAssigneeUserId: salesUserId }, testDb.db);

  // --- Lead create / manual stage / assignment / consent ------------------
  const created = await createLead(
    companyId,
    { source: "web_form", customer: { primaryName: "Wiring Homeowner", phone: "+15125551111", smsConsentBasis: "web_form" }, property: { addressLine1: "1 Wiring Ln", city: "Testville", state: "TX", zip: "78700" } },
    { clientIp: "203.0.113.5" },
    testDb.db,
  );
  ids.leadId = created.leadId;
  ids.customerId = created.customerId;
  ids.propertyId = created.propertyId;

  await updateLeadStage(session, ids.leadId, "contacted", null, testDb.db);
  await withCompany(companyId, (tx) => assignLead(tx, companyId, ids.leadId), testDb.db);
  await recordVerbalConsent(session, ids.leadId, true, testDb.db);

  // --- Customer merge (second lead shares the phone -> merge it away) -----
  const duplicate = await createLead(
    companyId,
    { source: "manual", customer: { primaryName: "Wiring Homeowner Dup", phone: "+15125551111", smsConsentBasis: "none" }, property: { addressLine1: "1 Wiring Ln", city: "Testville", state: "TX", zip: "78700" } },
    { actorUserId: session.userId },
    testDb.db,
  );
  ids.mergedAwayCustomerId = duplicate.customerId;
  await mergeCustomers(session, { primaryCustomerId: ids.customerId, duplicateCustomerId: ids.mergedAwayCustomerId }, testDb.db);

  // --- Opt-out registry (its own customer/number, isolated from the flow) --
  const optOutLead = await createLead(
    companyId,
    { source: "sms", customer: { primaryName: "Stop Sender", phone: "+15125554444", smsConsentBasis: "none" }, property: { addressLine1: "4 Stop St", city: "Testville", state: "TX", zip: "78700" } },
    {},
    testDb.db,
  );
  ids.optOutCustomerId = optOutLead.customerId;
  await withCompany(companyId, (tx) => recordPhoneOptOut(tx, companyId, "5125554444", "stop"), testDb.db);

  // --- Estimate: create / line CRUD / transitions --------------------------
  ids.estimateId = (await createEstimate(session, { propertyId: ids.propertyId, jobType: "replacement", leadId: ids.leadId }, testDb.db)).id;
  ids.keptLineId = (
    await addLine(session, { estimateId: ids.estimateId, line: { description: "Tear-off + install", quantity: 1, unit: "ea", unitCostCents: 100_000, markupBps: 0, source: "manual" } }, testDb.db)
  ).lineId;
  await updateLine(session, { estimateLineId: ids.keptLineId, patch: { unitCostCents: 100_000, description: "Tear-off and install" } }, testDb.db);
  ids.deletedLineId = (
    await addLine(session, { estimateId: ids.estimateId, line: { description: "Scrapped extra", quantity: 1, unit: "ea", unitCostCents: 500, markupBps: 0, source: "manual" } }, testDb.db)
  ).lineId;
  await deleteLine(session, { estimateLineId: ids.deletedLineId }, testDb.db);
  await submitForReview(session, ids.estimateId, testDb.db);
  await approve(session, ids.estimateId, testDb.db);

  // --- Proposal v1: create / options update / approve-send ----------------
  const v1 = await createProposal(
    session,
    ids.estimateId,
    { options: [{ tier: "good", title: "Good", includedLineIds: [ids.keptLineId], upgradeLineIds: [] }], paymentSchedule: [{ label: "Due", percentBps: 10_000 }] },
    testDb.db,
  );
  ids.proposalV1Id = v1.id;
  await updateProposalOptions(
    session,
    ids.proposalV1Id,
    { options: [{ tier: "good", title: "Good (revised)", includedLineIds: [ids.keptLineId], upgradeLineIds: [] }], paymentSchedule: [{ label: "Due", percentBps: 10_000 }] },
    testDb.db,
  );
  await approveAndSend(session, ids.proposalV1Id, testDb.db);

  // --- Supersede: v2 replaces the sent (uncontracted) v1 -------------------
  const v2 = await createProposal(
    session,
    ids.estimateId,
    { options: [{ tier: "good", title: "Good v2", includedLineIds: [ids.keptLineId], upgradeLineIds: [] }], paymentSchedule: [{ label: "Due", percentBps: 10_000 }] },
    testDb.db,
  );
  ids.proposalV2Id = v2.id;
  await approveAndSend(session, ids.proposalV2Id, testDb.db);

  // --- Homeowner surface: viewed / option selected / OTP / native sign -----
  await resolveShareToken(v2.shareToken, testDb.db, { recordView: true });
  await selectOption(v2.shareToken, { tier: "good" }, testDb.db);
  await requestOtp(v2.shareToken, testDb.db);
  const { grant } = await verifyOtp(v2.shareToken, "0000", testDb.db);
  await startOrFinalizeSigning({ token: v2.shareToken, signingGrantCookie: grant }, testDb.db);
  await startOrFinalizeSigning({ token: v2.shareToken, signingGrantCookie: grant, nativeCapture: { signerName: "Wiring Homeowner", consent: true } }, testDb.db);
  const [contractRow] = await withoutTenant((tx) => tx.select().from(contract).where(eq(contract.proposalId, ids.proposalV2Id)), testDb.db);
  ids.contractId = contractRow!.id;

  // --- Payment: create intent, then webhook processing -> succeeded --------
  createDepositPaymentIntentMock.mockResolvedValue({ id: "pi_wiring_1", clientSecret: "pi_wiring_1_secret", status: "requires_payment_method" });
  retrieveDepositPaymentIntentMock.mockResolvedValue({ id: "pi_wiring_1", clientSecret: "pi_wiring_1_secret", status: "requires_payment_method" });
  retrieveChargeMock.mockResolvedValue({ receiptUrl: "https://receipt.example/wiring" });
  ids.paymentId = (await createOrResumeDepositIntent(v2.shareToken, testDb.db)).paymentId;

  const processingEvent = await ingestWebhookEvent(
    { source: "stripe", eventId: "evt_wiring_processing", payload: { id: "evt_wiring_processing", type: "payment_intent.processing", data: { object: { id: "pi_wiring_1", object: "payment_intent", payment_method_types: ["us_bank_account"] } } }, signatureValid: true },
    testDb.db,
  );
  await runPaymentsWebhook({ webhookEventId: processingEvent.id }, testDb.db);

  const succeededEvent = await ingestWebhookEvent(
    { source: "stripe", eventId: "evt_wiring_succeeded", payload: { id: "evt_wiring_succeeded", type: "payment_intent.succeeded", data: { object: { id: "pi_wiring_1", object: "payment_intent", payment_method_types: ["us_bank_account"], latest_charge: "ch_wiring_1" } } }, signatureValid: true },
    testDb.db,
  );
  await runPaymentsWebhook({ webhookEventId: succeededEvent.id }, testDb.db);

  // --- Import: create / map / confirm / apply ------------------------------
  ids.importBatchId = (await createImportBatch(session, { type: "price_book", fileUrl: `${companyId}/import/wiring.csv`, contentType: "text/csv" }, testDb.db)).batchId;
  await runPriceBookMapping(session, ids.importBatchId, testDb.db, async () => PRICE_BOOK_CSV);
  await confirmPriceBookMapping(session, ids.importBatchId, { name: "Name", unit: "Unit", unitCost: "Cost", kind: null, markup: null, sku: null }, testDb.db);
  await applyPriceBookImportBatch(session, ids.importBatchId, undefined, testDb.db, async () => PRICE_BOOK_CSV);

  // --- Export request -------------------------------------------------------
  ids.exportJobId = (await createExportJob(session, testDb.db)).exportJobId;

  // ==== Fix round 1 (review finding 7): extend the drive to the audit ====
  // ==== actions the first cut added but never produced.               ====

  /** estimate -> approved -> proposal (1 or 2 tiers) -> sent. */
  async function makeSentProposal(tiers: 1 | 2): Promise<{ proposalId: string; shareToken: string }> {
    const estimateId = (await createEstimate(session, { propertyId: ids.propertyId, jobType: "replacement" }, testDb.db)).id;
    const lineA = (
      await addLine(session, { estimateId, line: { description: "Base scope", quantity: 1, unit: "ea", unitCostCents: 100_000, markupBps: 0, source: "manual" } }, testDb.db)
    ).lineId;
    const optionInputs: Parameters<typeof createProposal>[2]["options"] = [
      { tier: "good", title: "Good", includedLineIds: [lineA], upgradeLineIds: [] },
    ];
    if (tiers === 2) {
      const lineB = (
        await addLine(session, { estimateId, line: { description: "Upgrade scope", quantity: 1, unit: "ea", unitCostCents: 50_000, markupBps: 0, source: "manual" } }, testDb.db)
      ).lineId;
      optionInputs.push({ tier: "better", title: "Better", includedLineIds: [lineA, lineB], upgradeLineIds: [] });
    }
    await approve(session, estimateId, testDb.db);
    const created = await createProposal(session, estimateId, { options: optionInputs, paymentSchedule: [{ label: "Due", percentBps: 10_000 }] }, testDb.db);
    await approveAndSend(session, created.id, testDb.db);
    return { proposalId: created.id, shareToken: created.shareToken };
  }

  // --- Embedded provider ref + decline (contract/sign_provider_ref_set,
  // --- proposal/declined, contract/declined) -------------------------------
  {
    const fx = await makeSentProposal(1);
    ids.declinedProposalId = fx.proposalId;
    await selectOption(fx.shareToken, { tier: "good" }, testDb.db);
    await requestOtp(fx.shareToken, testDb.db);
    const { grant } = await verifyOtp(fx.shareToken, "0000", testDb.db);
    await startOrFinalizeSigning({ token: fx.shareToken, signingGrantCookie: grant }, testDb.db); // creates the contract (native, awaiting capture)
    const [declinedContract] = await withoutTenant((tx) => tx.select().from(contract).where(eq(contract.proposalId, fx.proposalId)), testDb.db);
    ids.declinedContractId = declinedContract!.id;

    // The embedded branch needs a document URL + the provider flag.
    await withoutTenant(
      (tx) => tx.update(contract).set({ documentUrl: `${companyId}/document/proposal-${fx.proposalId}.pdf` }).where(eq(contract.id, declinedContract!.id)),
      testDb.db,
    );
    createEmbeddedSignatureRequestMock.mockResolvedValue({ signatureRequestId: "sr_wiring_1", signatureId: "sig_wiring_1" });
    getEmbeddedSignUrlMock.mockResolvedValue({ signUrl: "https://sign.example/embed" });
    mockIntegrations.enabled.add("dropboxSign");
    await startOrFinalizeSigning({ token: fx.shareToken, signingGrantCookie: grant }, testDb.db); // -> sign_provider_ref_set
    mockIntegrations.enabled.delete("dropboxSign");

    // Provider webhook reports declined -> the ONE shared finalize path.
    await finalizeSignature({ outcome: "declined", contractId: declinedContract!.id, declineReason: "changed my mind" }, testDb.db);
  }

  // --- Tier re-pick re-bind + the full payment failure lifecycle -----------
  {
    const fx = await makeSentProposal(2);
    ids.repricedProposalId = fx.proposalId;
    await selectOption(fx.shareToken, { tier: "good" }, testDb.db);
    await requestOtp(fx.shareToken, testDb.db);
    const { grant } = await verifyOtp(fx.shareToken, "0000", testDb.db);
    await startOrFinalizeSigning({ token: fx.shareToken, signingGrantCookie: grant }, testDb.db);
    const [repricedContract] = await withoutTenant((tx) => tx.select().from(contract).where(eq(contract.proposalId, fx.proposalId)), testDb.db);
    ids.repricedContractId = repricedContract!.id;

    // Simulate the pre-refusal race: flip the selected option directly
    // (selectOption itself now refuses once a contract exists — C4).
    await withoutTenant(async (tx) => {
      await tx.update(proposalOption).set({ selected: false }).where(eq(proposalOption.proposalId, fx.proposalId));
      await tx.update(proposalOption).set({ selected: true }).where(and(eq(proposalOption.proposalId, fx.proposalId), eq(proposalOption.tier, "better")));
    }, testDb.db);
    await startOrFinalizeSigning(
      { token: fx.shareToken, signingGrantCookie: grant, nativeCapture: { signerName: "Wiring Homeowner", consent: true } },
      testDb.db,
    ); // -> contract/repriced + signed

    // Payment: failed -> processing_stuck -> retry -> succeeded -> refunded.
    createDepositPaymentIntentMock.mockResolvedValueOnce({ id: "pi_wiring_fail", clientSecret: "cs_fail", status: "requires_payment_method" });
    ids.failedPaymentId = (await createOrResumeDepositIntent(fx.shareToken, testDb.db)).paymentId;
    const failedEvent = await ingestWebhookEvent(
      {
        source: "stripe",
        eventId: "evt_wiring_failed",
        payload: {
          id: "evt_wiring_failed",
          type: "payment_intent.payment_failed",
          data: { object: { id: "pi_wiring_fail", object: "payment_intent", payment_method_types: ["card"], last_payment_error: { code: "card_declined" } } },
        },
        signatureValid: true,
      },
      testDb.db,
    );
    await runPaymentsWebhook({ webhookEventId: failedEvent.id }, testDb.db);
    await markPaymentProcessingStuck(failedEvent.id, testDb.db); // -> payment/processing_stuck

    cancelDepositPaymentIntentMock.mockResolvedValue({});
    createDepositPaymentIntentMock.mockResolvedValueOnce({ id: "pi_wiring_retry", clientSecret: "cs_retry", status: "requires_payment_method" });
    ids.refundedPaymentId = (await createOrResumeDepositIntent(fx.shareToken, testDb.db)).paymentId;
    const retrySucceeded = await ingestWebhookEvent(
      {
        source: "stripe",
        eventId: "evt_wiring_retry_succeeded",
        payload: {
          id: "evt_wiring_retry_succeeded",
          type: "payment_intent.succeeded",
          data: { object: { id: "pi_wiring_retry", object: "payment_intent", payment_method_types: ["card"], latest_charge: "ch_wiring_2" } },
        },
        signatureValid: true,
      },
      testDb.db,
    );
    await runPaymentsWebhook({ webhookEventId: retrySucceeded.id }, testDb.db);
    const refunded = await ingestWebhookEvent(
      {
        source: "stripe",
        eventId: "evt_wiring_refunded",
        payload: {
          id: "evt_wiring_refunded",
          type: "charge.refunded",
          data: { object: { id: "ch_wiring_2", object: "charge", payment_intent: "pi_wiring_retry" } },
        },
        signatureValid: true,
      },
      testDb.db,
    );
    await runPaymentsWebhook({ webhookEventId: refunded.id }, testDb.db);
  }

  // --- Connect status flip (AFTER the payment drives — they need charges
  // --- enabled) -------------------------------------------------------------
  await updateConnectStatusFromAccountEvent("acct_wiring", { chargesEnabled: false, detailsSubmitted: true }, testDb.db);

  // --- Repeat STOP: the registry re-confirm path ----------------------------
  await withCompany(companyId, (tx) => recordPhoneOptOut(tx, companyId, "5125554444", "manual"), testDb.db);

  // --- Measurement + the AI drafting pipeline (two runs: the second
  // --- soft-rejects run 1's unreviewed line) --------------------------------
  {
    ids.measurementReportId = (
      await createMeasurementReport(session, { propertyId: ids.propertyId, provenance: "manual", status: "complete", quantities: { totalAreaSqft: 2000, squares: 20 } }, testDb.db)
    ).id;
    await verifyMeasurementReport(session, ids.measurementReportId, testDb.db);

    ids.draftEstimateId = (
      await createEstimate(session, { propertyId: ids.propertyId, jobType: "replacement", measurementReportId: ids.measurementReportId }, testDb.db)
    ).id;
    await requestAiDraft(session, ids.draftEstimateId, testDb.db);

    const insertAiEventRow = async (hash: string): Promise<string> =>
      withCompany(
        companyId,
        async (tx) => {
          const [row] = await tx
            .insert(aiEvent)
            .values({ companyId, kind: "estimate_draft", model: "claude-opus-5", inputHash: hash, disposition: "pending" })
            .returning({ id: aiEvent.id });
          return row!.id;
        },
        testDb.db,
      );

    const run1EventId = await insertAiEventRow("wiring-draft-1");
    draftEstimateLinesMock.mockResolvedValueOnce(
      draftResult(run1EventId, [{ price_book_item_id: ids.priceBookItemId, base_quantity: 3, rationale: "run 1" }]),
    );
    await runEstimateDraft({ companyId, estimateId: ids.draftEstimateId, requestedBy: { userId: session.userId, role: "owner_office" } }, testDb.db);

    const run2EventId = await insertAiEventRow("wiring-draft-2");
    draftEstimateLinesMock.mockResolvedValueOnce(
      draftResult(run2EventId, [{ price_book_item_id: ids.priceBookItemId, base_quantity: 4, rationale: "run 2" }]),
    );
    await runEstimateDraft({ companyId, estimateId: ids.draftEstimateId, requestedBy: { userId: session.userId, role: "owner_office" } }, testDb.db);

    const [run2Line] = await withCompany(
      companyId,
      (tx) =>
        tx
          .select({ id: estimateLine.id })
          .from(estimateLine)
          .where(and(eq(estimateLine.estimateId, ids.draftEstimateId), eq(estimateLine.reviewState, "unreviewed"))),
      testDb.db,
    );
    ids.draftLineRun2Id = run2Line!.id;
    await acceptLine(session, { estimateLineId: ids.draftLineRun2Id }, testDb.db);
  }

  // --- SC-002 rollup + the default-on toggle (gate met: >=20 dispositioned,
  // --- >=80% accepted across ALL this company's AI lines) -------------------
  {
    const gateEventId = await withCompany(
      companyId,
      async (tx) => {
        const [row] = await tx
          .insert(aiEvent)
          .values({ companyId, kind: "estimate_draft", model: "claude-opus-5", inputHash: "wiring-gate", disposition: "accepted" })
          .returning({ id: aiEvent.id });
        return row!.id;
      },
      testDb.db,
    );
    await withCompany(
      companyId,
      async (tx) => {
        for (let i = 0; i < 25; i++) {
          await tx.insert(estimateLine).values({
            companyId,
            estimateId: ids.draftEstimateId,
            position: 100 + i,
            description: `Gate line ${i}`,
            quantity: 1,
            baseQuantity: 1,
            unit: "ea",
            unitCostCents: 1000,
            otherCostCents: 1000,
            costUnclassified: true,
            markupBps: 0,
            source: "ai_inference",
            reviewState: "accepted",
            aiEventId: gateEventId,
            updatedBy: session.userId,
          });
        }
      },
      testDb.db,
    );
    await runDispositionRollup(testDb.db);
    await setAiDraftingDefaultOn(session, true, testDb.db);
  }

  // --- Commercial bid package: the whole lifecycle (G1 review, M5) --------
  // Fifteen audited mutations arrived with the bidding domain, on a record
  // that group's own report calls "a document a general contractor will accept
  // and a subcontractor is bound by", and not one of them was driven here — so
  // EXPECTED_AUDIT_SURFACE and the blanket pre-image rule said nothing about
  // any of them. This file's own header states the rule that was skipped: new
  // money/legal mutations get driven here in the same PR that adds them.
  {
    const dueAt = new Date("2026-12-01T14:00:00.000Z");
    ids.bidPackageId = (
      await createBidPackage(
        session,
        { generalContractorName: "Wiring General Contractors", projectName: "Wiring commercial bid", dueAt },
        testDb.db,
      )
    ).bidPackageId;
    await beginBidding(session, { bidPackageId: ids.bidPackageId }, testDb.db);

    ids.scopeStatementId = (
      await addScopeStatement(
        session,
        { bidPackageId: ids.bidPackageId, kind: "exclusion", body: "Deck replacement excluded" },
        testDb.db,
      )
    ).scopeStatementId;
    const secondScopeId = (
      await addScopeStatement(
        session,
        { bidPackageId: ids.bidPackageId, kind: "exclusion", body: "Temporary protection excluded" },
        testDb.db,
      )
    ).scopeStatementId;
    await updateScopeStatement(
      session,
      { scopeStatementId: ids.scopeStatementId, body: "Roof deck replacement excluded" },
      testDb.db,
    );
    await reorderScopeStatements(
      session,
      { bidPackageId: ids.bidPackageId, kind: "exclusion", orderedIds: [secondScopeId, ids.scopeStatementId] },
      testDb.db,
    );
    await removeScopeStatement(session, { scopeStatementId: secondScopeId }, testDb.db);

    await attachEstimate(session, { bidPackageId: ids.bidPackageId, estimateId: ids.estimateId }, testDb.db);
    ids.bidAddendumId = (
      await recordAddendum(
        session,
        { bidPackageId: ids.bidPackageId, number: "1", summary: "Insulation R-value raised" },
        testDb.db,
      )
    ).addendumId;

    // A second approved estimate: attaching it IS the re-pricing, and that is
    // what brings FR-026's flag back down (bid_addendum/reprice_cleared).
    const repricedEstimateId = (
      await createEstimate(session, { propertyId: ids.propertyId, jobType: "replacement" }, testDb.db)
    ).id;
    await addLine(
      session,
      {
        estimateId: repricedEstimateId,
        line: {
          description: "Repriced scope",
          quantity: 1,
          unit: "ea",
          unitCostCents: 120_000,
          markupBps: 0,
          source: "manual",
        },
      },
      testDb.db,
    );
    await submitForReview(session, repricedEstimateId, testDb.db);
    await approve(session, repricedEstimateId, testDb.db);
    await attachEstimate(session, { bidPackageId: ids.bidPackageId, estimateId: repricedEstimateId }, testDb.db);

    await acknowledgeAddendum(session, { addendumId: ids.bidAddendumId }, testDb.db);
    await submitBid(
      session,
      {
        bidPackageId: ids.bidPackageId,
        method: "email",
        recipient: "estimating@wiring-gc.example",
        documentHash: "sha256:wiring-bid",
      },
      testDb.db,
      // The compliance store is group I's (tasks.md T093); the shipped default
      // refuses, so a gate is injected HERE, in a test, which is the only
      // place src/modules/bidding/submit-gate.test.ts permits one.
      { complianceGate: async () => ({ available: true, expired: [], missing: [] }) },
    );
    ids.bidDeliveryId = (
      await recordBidDelivery(
        session,
        { bidPackageId: ids.bidPackageId, method: "download", documentHash: "sha256:wiring-bid" },
        testDb.db,
      )
    ).bidDeliveryId;
    // The email job's own writer (T074): the provider outcome, recorded by
    // the SYSTEM as a new append-only row — driven here so the system actor
    // on bid_delivery is part of the audited surface from the day it exists.
    const systemOutcome = await recordSystemBidDeliveryOutcome(
      companyId,
      {
        bidPackageId: ids.bidPackageId,
        recipient: "estimating@wiring-gc.example",
        documentHash: "sha256:wiring-bid",
        deliveryStatus: "sent",
        providerRef: "re_wiring",
      },
      testDb.db,
    );
    if (systemOutcome.status !== "recorded") {
      throw new Error("wiring drive: the system delivery outcome was not recorded");
    }
    ids.systemBidDeliveryId = systemOutcome.bidDeliveryId;
    await recordOutcome(session, { bidPackageId: ids.bidPackageId, outcome: "awarded" }, testDb.db);
    await recordSubcontract(
      session,
      { bidPackageId: ids.bidPackageId, valueCents: 1_250_000, executedOn: "2026-12-15" },
      testDb.db,
    );

    // FR-028's two facts that must stay distinguishable: a decision, and a
    // deadline nobody met. The sweep is also this domain's only `system` actor.
    ids.noBidPackageId = (
      await createBidPackage(
        session,
        { generalContractorName: "Wiring General Contractors", projectName: "Wiring declined bid", dueAt },
        testDb.db,
      )
    ).bidPackageId;
    await recordBidNoBid(session, { bidPackageId: ids.noBidPackageId, reason: "Outside our trade" }, testDb.db);

    ids.sweptThenReopenedBidPackageId = (
      await createBidPackage(
        session,
        {
          generalContractorName: "Wiring General Contractors",
          projectName: "Wiring missed bid",
          dueAt: new Date("2026-01-05T14:00:00.000Z"),
        },
        testDb.db,
      )
    ).bidPackageId;
    const sweptBids = await markOverdueBidPackagesMissed(
      companyId,
      new Date("2026-06-01T00:00:00.000Z"),
      testDb.db,
    );
    if (!sweptBids.includes(ids.sweptThenReopenedBidPackageId)) {
      throw new Error("wiring drive: the deadline sweep did not mark the overdue bid package missed");
    }

    // The GC extended the date (T075): the reopen reverses the sweep's
    // automatic decision, so it is audited with the true pre-image and lands
    // in the same drive as the sweep that made it necessary.
    //
    // TWO WARNINGS FOR THE NEXT WRITER (G2 review, L4 / the report's
    // concern 6). First: after this drive the row's status is `invited`,
    // NOT `missed` — the reopen restored it — so a future case asserting
    // this package's terminal state must read the audit rows, never the
    // row's status. Second: the reopened deadline below is deliberately
    // FAR future (2030). It used to be 2026-07-01, already in the real
    // past — valid only against this drive's injected clock — so the first
    // future writer to add a real-clock sweep to this drive would silently
    // have flipped the package back to `missed` while every "reopened"
    // assertion kept passing.
    await reopenMissedBidPackage(
      session,
      {
        bidPackageId: ids.sweptThenReopenedBidPackageId,
        dueAt: new Date("2030-07-01T14:00:00.000Z"),
        reason: "GC extended the bid date",
      },
      testDb.db,
      { now: new Date("2026-06-02T00:00:00.000Z") },
    );
  }

  // --- Public opportunities: the bid/no-bid decision (group H, T090) -----
  // contracts/events.md lists exactly one audited action for this domain,
  // `opportunity_decision/recorded`, and this file's own header states the
  // rule that puts it here: new money/legal mutations get driven in the same
  // change that adds them. A pursue decision ALSO produces a bid package
  // through G1's module, so the `bid_package/created` row below is written by
  // the same code path the bidding block above already covers -- which is the
  // point of going through the module rather than inserting.
  {
    // The company's matching configuration, written directly: it is the
    // premise of the drive rather than the mutation under test, and the
    // settings action that owns it writes a `company/settings_updated` row
    // this block has no business producing a second time.
    await withCompany(
      companyId,
      (tx) =>
        tx
          .update(company)
          .set({ tradeClassificationCodes: ["238160"], serviceAreaStates: ["TX"] })
          .where(eq(company.id, companyId)),
      testDb.db,
    );

    // The approved source is seeded SWITCHED OFF while its endpoint is a
    // documented default rather than a captured one (see `federal.ts`), so a
    // drive that let the refresh seed its own row would retrieve nothing and
    // there would be no opportunity to decide about. This is the operator
    // action that follows the capture, and it is the premise here rather than
    // the mutation under test.
    await enableApprovedSources(companyId, testDb.db);

    await refreshOpportunities(
      session,
      {
        fetchImpl: fetchReturning(
          federalExtract([
            { noticeId: "wiring-pursued", title: "Wiring roof replacement" },
            { noticeId: "wiring-declined", title: "Wiring reroof, other side of the state" },
          ]),
        ),
      },
      testDb.db,
    );

    const retrieved = await withCompany(
      companyId,
      (tx) => tx.select().from(opportunity).where(eq(opportunity.companyId, companyId)),
      testDb.db,
    );
    const byExternalId = Object.fromEntries(retrieved.map((row) => [row.externalId, row.id]));

    ids.pursuedDecisionId = (
      await recordOpportunityDecision(
        session,
        { opportunityId: byExternalId["wiring-pursued"]!, decision: "pursue" },
        testDb.db,
      )
    ).decisionId;
    ids.declinedDecisionId = (
      await recordOpportunityDecision(
        session,
        {
          opportunityId: byExternalId["wiring-declined"]!,
          decision: "no_bid",
          reason: "Outside the crew's travel radius",
        },
        testDb.db,
      )
    ).decisionId;
  }


  // ==== Feature 002's own audited mutations (T105) =======================
  // contracts/events.md's "Audit events added" table, driven for real.
  // Groups A-I shipped every one of these with an audit row nothing in this
  // file produced — which is the gap the same-PR rule in this suite's
  // docstring exists to close, arriving one group late.
  {
    // --- crew: created, then the wage rise (FR-004) --------------------
    ids.crewId = (
      await createCrew(session, { name: "Wiring Crew", size: 4, baseHourlyCents: 2800, burdenBps: 4500, hoursPerDay: 8 }, testDb.db)
    ).id;

    // --- price_book_item: labor_derived, then labor_recomputed after the
    // --- wage rise that made it stale ----------------------------------
    ids.derivedLaborItemId = (
      await createPriceBookItem(
        session,
        { kind: "labor", name: "Wiring Install Labor", unit: "sq", unitCostCents: 7500, origin: "manual" },
        testDb.db,
      )
    ).id;
    await setDerivedLabor(
      session,
      { priceBookItemId: ids.derivedLaborItemId, crewId: ids.crewId, basis: "crew_hours", crewHoursPerUnit: 1.5 },
      testDb.db,
    );
    await updateCrew(session, { crewId: ids.crewId, baseHourlyCents: 3200 }, testDb.db);
    await recomputeDerivedLabor(session, {}, testDb.db);

    // --- price_book_item: a components edit. contracts/events.md calls
    // --- this `components_edited`; the domain writes `updated` carrying
    // --- the split, which the assertion below reads. --------------------
    ids.componentEditedItemId = (
      await createPriceBookItem(
        session,
        { kind: "material", name: "Wiring Membrane", unit: "roll", unitCostCents: 9000, origin: "manual" },
        testDb.db,
      )
    ).id;
    await updatePriceBookItem(
      session,
      {
        priceBookItemId: ids.componentEditedItemId,
        components: { materialCostCents: 6000, laborCostCents: 3000, equipmentCostCents: 0, subCostCents: 0, otherCostCents: 0 },
      },
      testDb.db,
    );

    // --- condition_modifier: created / updated / deactivated ------------
    ids.conditionModifierId = (
      await createConditionModifier(
        session,
        {
          code: "WIRING_STEEP",
          name: "Steep slope, 8/12 and above",
          category: "pitch",
          target: "labor",
          factorBps: 2500,
          applyOrder: 10,
          condition: { kind: "compare", var: "pitch_rise", op: "gte", value: 8 },
          appliesToKinds: ["labor"],
          origin: "manual",
        },
        testDb.db,
      )
    ).id;
    await updateConditionModifier(session, { conditionModifierId: ids.conditionModifierId, factorBps: 3000 }, testDb.db);

    // A SECOND ACTIVE BAND THAT DOES NOT FIRE ON THIS ROOF, and it is not
    // decoration. `appliedConditions` is asserted below to be exactly
    // ["WIRING_STEEP"], and with only one active band in the catalog that
    // assertion could not tell "the conditions that APPLIED" from "every
    // condition CONSIDERED" — the two lists coincided, and a mutation that
    // recorded the second thing passed. This band is considered on the same
    // line and refused, so they no longer coincide.
    ids.unfiredConditionModifierId = (
      await createConditionModifier(
        session,
        {
          code: "WIRING_LOWSLOPE",
          name: "Low slope, 2/12 and below",
          category: "pitch",
          target: "labor",
          factorBps: 1500,
          applyOrder: 15,
          condition: { kind: "compare", var: "pitch_rise", op: "lte", value: 2 },
          appliesToKinds: ["labor"],
          origin: "manual",
        },
        testDb.db,
      )
    ).id;

    ids.deactivatedConditionModifierId = (
      await createConditionModifier(
        session,
        { code: "WIRING_RETIRED", name: "A band this company stopped using", category: "other", target: "all", factorBps: 500, origin: "manual" },
        testDb.db,
      )
    ).id;
    await deleteConditionModifier(session, ids.deactivatedConditionModifierId, testDb.db);

    // --- estimate: pricing_mode_changed, then the overhead/profit rates --
    // A steep roof of its own, so the band above actually fires on the line
    // below and `appliedConditions` is a non-empty list rather than a field
    // that happens to serialise.
    ids.steepMeasurementReportId = (
      await createMeasurementReport(
        session,
        {
          propertyId: ids.propertyId,
          provenance: "manual",
          status: "complete",
          quantities: { totalAreaSqft: 2000, squares: 20, predominantPitch: "10/12", pitchRise: 10 },
        },
        testDb.db,
      )
    ).id;
    ids.pricingEstimateId = (
      await createEstimate(
        session,
        { propertyId: ids.propertyId, jobType: "replacement", measurementReportId: ids.steepMeasurementReportId },
        testDb.db,
      )
    ).id;
    await setPricingMode(session, { estimateId: ids.pricingEstimateId, pricingMode: "cost_plus" }, testDb.db);
    await setEstimatePricing(
      session,
      {
        estimateId: ids.pricingEstimateId,
        patch: { overheadMethod: "percent_of_cost", overheadBps: 1200, profitMethod: "margin", profitBps: 1000, contingencyBps: 300 },
      },
      testDb.db,
    );

    // --- estimate_line: the conditions that applied, the line type and the
    // --- waste factor. contracts/events.md names three actions here; the
    // --- domain writes them into `created`/`updated`. -------------------
    // READ BACK, not hard-coded: `addLine` only inherits the catalog row's
    // COMPONENT SPLIT when the supplied unit cost equals the row's own, and a
    // line whose cost nobody attributed takes no condition at all. Typing the
    // derived figure here would make this fixture depend on the crew
    // arithmetic and quietly stop exercising conditions the day it changed.
    const derivedCostCents = (
      await withCompany(
        companyId,
        (tx) => tx.select({ unitCostCents: priceBookItem.unitCostCents }).from(priceBookItem).where(eq(priceBookItem.id, ids.derivedLaborItemId)),
        testDb.db,
      )
    )[0]!.unitCostCents;
    ids.pricedLineId = (
      await addLine(
        session,
        {
          estimateId: ids.pricingEstimateId,
          line: {
            description: "Wiring Install Labor",
            priceBookItemId: ids.derivedLaborItemId,
            quantity: 20,
            unit: "sq",
            unitCostCents: derivedCostCents,
            markupBps: 0,
            source: `price_book:${ids.derivedLaborItemId}`,
          },
        },
        testDb.db,
      )
    ).lineId;
    await updateLine(session, { estimateLineId: ids.pricedLineId, patch: { lineType: "alternate", wasteBps: 500 } }, testDb.db);

    // --- compliance_document: created / updated / superseded / deleted ---
    ids.complianceDocumentId = (
      await fileComplianceDocument(
        session,
        {
          kind: "insurance_certificate",
          label: "GL 2026-27",
          issuer: "Wiring Mutual",
          reference: "GL-1",
          issuedOn: "2026-07-01",
          expiresOn: "2027-06-30",
          storageKey: `${companyId}/document/wiring-coi.pdf`,
          notes: "Filed by the office.",
        },
        testDb.db,
      )
    ).complianceDocumentId;
    await updateComplianceDocument(session, { complianceDocumentId: ids.complianceDocumentId, notes: "Renewal requested." }, testDb.db);
    ids.supersedingComplianceDocumentId = (
      await supersedeComplianceDocument(
        session,
        {
          supersedesId: ids.complianceDocumentId,
          kind: "insurance_certificate",
          label: "GL 2027-28",
          issuer: "Wiring Mutual",
          reference: "GL-2",
          issuedOn: "2027-07-01",
          expiresOn: "2028-06-30",
          storageKey: `${companyId}/document/wiring-coi-2.pdf`,
        },
        testDb.db,
      )
    ).complianceDocumentId;

    ids.deletedComplianceDocumentId = (
      await fileComplianceDocument(
        session,
        { kind: "w9", label: "W-9 filed by mistake", storageKey: `${companyId}/document/wiring-w9.pdf` },
        testDb.db,
      )
    ).complianceDocumentId;
    await deleteComplianceDocument(session, ids.deletedComplianceDocumentId, testDb.db);

    // --- company: which document kinds a bid requires (FR-030) ----------
    await setBidRequiredDocumentKinds(session, ["insurance_certificate", "w9"], testDb.db);
  }

  // --- Expiry sweep LAST: by now every other proposal is terminal, so the
  // --- injected future clock expires exactly the one live proposal ---------
  {
    const fx = await makeSentProposal(1);
    ids.expiredProposalId = fx.proposalId;
    const swept = await runExpireProposals(testDb.db, () => new Date(Date.now() + 40 * 24 * 60 * 60 * 1000));
    if (!swept.expiredProposalIds.includes(fx.proposalId)) {
      throw new Error("wiring drive: expiry sweep did not expire the fixture proposal");
    }
  }
}, 240_000);

afterAll(async () => {
  await testDb.close();
});

const USER_ACTOR = /^user:/;

describe("T089 — every mutation class writes its audit row", () => {
  it("price book: created / updated (pre-image) / deleted (pre-image)", async () => {
    const kept = await rowsFor(ids.priceBookItemId);
    expectAudit(kept, { entityType: "price_book_item", action: "created", actor: USER_ACTOR });
    expectAudit(kept, { entityType: "price_book_item", action: "updated", actor: USER_ACTOR, previousValueNonNull: true });
    const deleted = await rowsFor(ids.deletedPriceBookItemId);
    expectAudit(deleted, { entityType: "price_book_item", action: "deleted", actor: USER_ACTOR, previousValueNonNull: true });
  });

  it("company settings: settings_updated carries the full pre-image", async () => {
    const rows = await rowsFor(companyId);
    expectAudit(rows, { entityType: "company", action: "settings_updated", actor: USER_ACTOR, previousValueNonNull: true });
  });

  it("lead intake: lead AND customer AND property (with the TCPA consent basis) each get a created row (I5)", async () => {
    const leadRows = await rowsFor(ids.leadId);
    expectAudit(leadRows, { entityType: "lead", action: "created", actor: "system" }); // public form — no human actor
    const customerRows = await rowsFor(ids.customerId);
    const customerCreated = expectAudit(customerRows, { entityType: "customer", action: "created", actor: "system" });
    expect(customerCreated.newValue).toMatchObject({ smsConsentBasis: "web_form", phone: "+15125551111" });
    const propertyRows = await rowsFor(ids.propertyId);
    expectAudit(propertyRows, { entityType: "property", action: "created", actor: "system" });
  });

  it("lead transitions: manual stage move (pre-image), assignment, and forward-only auto-advances (pre-images)", async () => {
    const rows = await rowsFor(ids.leadId);
    expectAudit(rows, { entityType: "lead", action: "stage_manually_moved", actor: USER_ACTOR, previousValueNonNull: true });
    expectAudit(rows, { entityType: "lead", action: "assigned", actor: "system", previousValueNonNull: true });
    // proposal_sent (approveAndSend), negotiation (signature), won (deposit).
    const autoAdvances = rows.filter((r) => r.action === "stage_auto_advanced");
    expect(autoAdvances.length).toBeGreaterThanOrEqual(3);
    for (const advance of autoAdvances) {
      expect(advance.previousValue, "stage_auto_advanced previous_value").not.toBeNull();
    }
    expect(autoAdvances.map((a) => (a.newValue as { stage: string }).stage)).toEqual(expect.arrayContaining(["proposal_sent", "negotiation", "won"]));
  });

  it("consent + merge: sms_consent_recorded (previous basis), merged (primary) and merged_into (duplicate) with snapshots", async () => {
    const customerRows = await rowsFor(ids.customerId);
    expectAudit(customerRows, { entityType: "customer", action: "sms_consent_recorded", actor: USER_ACTOR, previousValueNonNull: true });
    expectAudit(customerRows, { entityType: "customer", action: "merged", actor: USER_ACTOR, previousValueNonNull: true });
    const duplicateRows = await rowsFor(ids.mergedAwayCustomerId);
    expectAudit(duplicateRows, { entityType: "customer", action: "merged_into", actor: USER_ACTOR, previousValueNonNull: true });
  });

  it("opt-out: the registry row itself is audited AND every flipped customer row is (M10)", async () => {
    const registryRows = await withCompany(
      companyId,
      (tx) => tx.select().from(auditLog).where(eq(auditLog.entityType, "sms_opt_out_registry")),
      testDb.db,
    );
    expect(registryRows.length).toBeGreaterThanOrEqual(1);
    expect(registryRows.some((r) => r.action === "opted_out")).toBe(true);
    const flipped = await rowsFor(ids.optOutCustomerId);
    expectAudit(flipped, { entityType: "customer", action: "sms_opted_out", actor: "system" });
  });

  it("estimate: created, line created/updated/deleted (pre-images), review + approval transitions (pre-images)", async () => {
    const estimateRows = await rowsFor(ids.estimateId);
    expectAudit(estimateRows, { entityType: "estimate", action: "created", actor: USER_ACTOR });
    expectAudit(estimateRows, { entityType: "estimate", action: "submitted_for_review", actor: USER_ACTOR, previousValueNonNull: true });
    expectAudit(estimateRows, { entityType: "estimate", action: "approved", actor: USER_ACTOR, previousValueNonNull: true });

    const keptLineRows = await rowsFor(ids.keptLineId);
    expectAudit(keptLineRows, { entityType: "estimate_line", action: "created", actor: USER_ACTOR });
    expectAudit(keptLineRows, { entityType: "estimate_line", action: "updated", actor: USER_ACTOR, previousValueNonNull: true });
    const deletedLineRows = await rowsFor(ids.deletedLineId);
    expectAudit(deletedLineRows, { entityType: "estimate_line", action: "deleted", actor: USER_ACTOR, previousValueNonNull: true });
  });

  it("proposal v1: created, options_updated with the FULL previous option prices (C5), sent (pre-image), superseded under ITS OWN id (I4)", async () => {
    const rows = await rowsFor(ids.proposalV1Id);
    expectAudit(rows, { entityType: "proposal", action: "created", actor: USER_ACTOR });
    const optionsUpdated = expectAudit(rows, { entityType: "proposal", action: "options_updated", actor: USER_ACTOR, previousValueNonNull: true });
    expect((optionsUpdated.previousValue as { options: { tier: string; totalPriceCents: number }[] }).options[0]).toMatchObject({ tier: "good", totalPriceCents: 100_000 });
    expectAudit(rows, { entityType: "proposal", action: "sent", actor: USER_ACTOR, previousValueNonNull: true });
    const superseded = expectAudit(rows, { entityType: "proposal", action: "superseded", actor: USER_ACTOR, previousValueNonNull: true });
    expect(superseded.previousValue).toMatchObject({ status: "sent" });
    expect(superseded.newValue).toMatchObject({ supersededBy: ids.proposalV2Id });
  });

  it("proposal v2 homeowner lifecycle: viewed / option_selected / signed / deposit_paid, all with pre-images and honest actors (I4, M8)", async () => {
    const rows = await rowsFor(ids.proposalV2Id);
    expectAudit(rows, { entityType: "proposal", action: "viewed", actor: "homeowner", previousValueNonNull: true });
    expectAudit(rows, { entityType: "proposal", action: "option_selected", actor: "homeowner", previousValueNonNull: true });
    expectAudit(rows, { entityType: "proposal", action: "signed", actor: "homeowner", previousValueNonNull: true });
    const depositPaid = expectAudit(rows, { entityType: "proposal", action: "deposit_paid", actor: "system", previousValueNonNull: true });
    expect(depositPaid.previousValue).toMatchObject({ status: "signed" });
  });

  it("contract: created + signed, as the homeowner", async () => {
    const rows = await rowsFor(ids.contractId);
    expectAudit(rows, { entityType: "contract", action: "created", actor: "homeowner" });
    expectAudit(rows, { entityType: "contract", action: "signed", actor: "homeowner" });
  });

  it("payment: created (homeowner), processing (pre-image, I3), succeeded (pre-image) — the full webhook lifecycle", async () => {
    const rows = await rowsFor(ids.paymentId);
    expectAudit(rows, { entityType: "payment", action: "created", actor: "homeowner" });
    const processing = expectAudit(rows, { entityType: "payment", action: "processing", actor: "system", previousValueNonNull: true });
    expect(processing.previousValue).toMatchObject({ status: "requires_payment" });
    expectAudit(rows, { entityType: "payment", action: "succeeded", actor: "system", previousValueNonNull: true });
  });

  it("import: created / mapping_proposed / mapping_confirmed (previous mapping) / applied, plus the imported item's own created row", async () => {
    const rows = await rowsFor(ids.importBatchId);
    expectAudit(rows, { entityType: "import_batch", action: "created", actor: USER_ACTOR });
    expectAudit(rows, { entityType: "import_batch", action: "mapping_proposed", actor: "system" });
    expectAudit(rows, { entityType: "import_batch", action: "mapping_confirmed", actor: USER_ACTOR, previousValueNonNull: true });
    const applied = expectAudit(rows, { entityType: "import_batch", action: "applied", actor: USER_ACTOR });
    expect(applied.newValue).toMatchObject({ appliedCount: 1, unmatchedCount: 0 });

    const importedItemRows = await withCompany(
      companyId,
      (tx) => tx.select().from(auditLog).where(eq(auditLog.entityType, "price_book_item")),
      testDb.db,
    );
    expect(importedItemRows.filter((r) => r.action === "created")).toHaveLength(5); // four manual + one imported
  });

  it("export: the request is audited under the job's id", async () => {
    const rows = await rowsFor(ids.exportJobId);
    expectAudit(rows, { entityType: "export_job", action: "requested", actor: USER_ACTOR });
  });
});

describe("fix round 1 (review finding 7) — the drive now covers what the change set added", () => {
  it("decline lifecycle: sign_provider_ref_set (pre-image), contract/declined, proposal/declined (pre-image)", async () => {
    const contractRows = await rowsFor(ids.declinedContractId);
    expectAudit(contractRows, { entityType: "contract", action: "created", actor: "homeowner" });
    expectAudit(contractRows, { entityType: "contract", action: "sign_provider_ref_set", actor: "system", previousValueNonNull: true });
    expectAudit(contractRows, { entityType: "contract", action: "declined", actor: "homeowner" });
    const proposalRows = await rowsFor(ids.declinedProposalId);
    const declined = expectAudit(proposalRows, { entityType: "proposal", action: "declined", actor: "homeowner", previousValueNonNull: true });
    expect(declined.previousValue).toMatchObject({ status: "option_selected" });
  });

  it("tier re-pick: contract/repriced carries the OLD tier/price/deposit (C4)", async () => {
    const rows = await rowsFor(ids.repricedContractId);
    const repriced = expectAudit(rows, { entityType: "contract", action: "repriced", actor: "homeowner", previousValueNonNull: true });
    expect(repriced.previousValue).toMatchObject({ selectedOptionTier: "good", contractPriceCents: 100_000 });
    expect(repriced.newValue).toMatchObject({ selectedOptionTier: "better", contractPriceCents: 150_000 });
  });

  it("payment failure lifecycle: failed (pre-image), processing_stuck (pre-image), refunded (pre-image)", async () => {
    const failedRows = await rowsFor(ids.failedPaymentId);
    const failed = expectAudit(failedRows, { entityType: "payment", action: "failed", actor: "system", previousValueNonNull: true });
    expect(failed.previousValue).toMatchObject({ status: "requires_payment" });
    const stuck = expectAudit(failedRows, { entityType: "payment", action: "processing_stuck", actor: "system", previousValueNonNull: true });
    expect(stuck.previousValue).toHaveProperty("failureCode");

    const refundedRows = await rowsFor(ids.refundedPaymentId);
    expectAudit(refundedRows, { entityType: "payment", action: "succeeded", actor: "system", previousValueNonNull: true });
    const refunded = expectAudit(refundedRows, { entityType: "payment", action: "refunded", actor: "system", previousValueNonNull: true });
    expect(refunded.previousValue).toMatchObject({ status: "succeeded" });
  });

  it("expiry sweep: proposal/expired with the live-bucket pre-image", async () => {
    const rows = await rowsFor(ids.expiredProposalId);
    const expired = expectAudit(rows, { entityType: "proposal", action: "expired", actor: "system", previousValueNonNull: true });
    expect(expired.previousValue).toMatchObject({ status: "sent" });
  });

  it("measurement: created + verified (previous verifier recorded, M7)", async () => {
    const rows = await rowsFor(ids.measurementReportId);
    expectAudit(rows, { entityType: "measurement_report", action: "created", actor: USER_ACTOR });
    const verified = expectAudit(rows, { entityType: "measurement_report", action: "verified", actor: USER_ACTOR, previousValueNonNull: true });
    expect(verified.previousValue).toMatchObject({ verifiedBy: null });
  });

  it("AI drafting: requested (pre-image), every status change (pre-images), applied, run-2 replacement (pre-image), review-screen accept (pre-image)", async () => {
    const rows = await rowsFor(ids.draftEstimateId);
    expectAudit(rows, { entityType: "estimate", action: "ai_draft_requested", actor: USER_ACTOR, previousValueNonNull: true });

    const statusChanges = rows.filter((r) => r.action === "ai_draft_status_changed");
    expect(statusChanges.length).toBeGreaterThanOrEqual(4); // queued->drafting, drafting->ready, twice
    for (const change of statusChanges) {
      expect(change.previousValue, "ai_draft_status_changed previous_value").not.toBeNull();
    }

    const applied = rows.filter((r) => r.action === "ai_draft_applied");
    expect(applied).toHaveLength(2);

    const replaced = expectAudit(rows, { entityType: "estimate", action: "ai_draft_lines_replaced", actor: USER_ACTOR, previousValueNonNull: true });
    expect((replaced.previousValue as { replacedLineIds: string[] }).replacedLineIds).toHaveLength(1);

    const lineRows = await rowsFor(ids.draftLineRun2Id);
    expectAudit(lineRows, { entityType: "estimate_line", action: "line_accepted", actor: USER_ACTOR, previousValueNonNull: true });
  });

  it("Connect status flip: audited with the flag pre-image (M10)", async () => {
    const rows = await rowsFor(companyId);
    const flipped = expectAudit(rows, { entityType: "company", action: "stripe_connect_status_changed", actor: "system", previousValueNonNull: true });
    expect(flipped.previousValue).toMatchObject({ stripeChargesEnabled: true });
  });

  it("repeat STOP: opt_out_re_confirmed with the prior source AND the preserved original opted_out_at", async () => {
    const rows = await withCompany(
      companyId,
      (tx) => tx.select().from(auditLog).where(eq(auditLog.entityType, "sms_opt_out_registry")),
      testDb.db,
    );
    const reconfirmed = rows.filter((r) => r.action === "opt_out_re_confirmed");
    expect(reconfirmed).toHaveLength(1);
    expect(reconfirmed[0]!.previousValue).toMatchObject({ source: "stop" });
    const original = rows.find((r) => r.action === "opted_out")!;
    expect((reconfirmed[0]!.newValue as { optedOutAt: string }).optedOutAt).toBe((original.newValue as { optedOutAt: string }).optedOutAt);
  });

  it("SC-002 toggle: ai_drafting_default_on_changed with pre-image and gate evidence (T078)", async () => {
    const rows = await rowsFor(companyId);
    const toggled = expectAudit(rows, { entityType: "company", action: "ai_drafting_default_on_changed", actor: USER_ACTOR, previousValueNonNull: true });
    expect(toggled.previousValue).toMatchObject({ aiDraftingDefaultOn: false });
    expect((toggled.newValue as { gateEvidence: { acceptanceRate: number } }).gateEvidence.acceptanceRate).toBeGreaterThanOrEqual(0.8);
  });
});

/**
 * THE PRE-IMAGE RULE (fix round 1, review finding 7): instead of a
 * hand-curated allowlist of actions that need `previous_value`, the rule
 * is inverted — EVERY observed audit row must carry a non-null
 * previous_value UNLESS its action is creation-shaped
 * (`CREATION_ACTIONS`: brand-new state, no pre-image exists) or sits in
 * the small, individually-justified `NO_PRE_IMAGE_EXEMPT` set. A new
 * mutating action added to the drive without a pre-image now FAILS this
 * suite by default; exempting it is a visible diff to one of these two
 * lists, never an implicit omission.
 */
const CREATION_ACTIONS = new Set([
  "created", // every entity's insert action
  "imported", // import-path inserts (customer/property/price_book_item)
  "requested", // export_job request — the row IS the new state
  "opted_out", // first registry insert for a number
  "ai_draft_applied", // records the freshly inserted line ids of a run
]);

const NO_PRE_IMAGE_EXEMPT = new Set([
  // finalizeSignature never UPDATEs the contract row (0018's invariant —
  // the mutation is the signature_record INSERT / the decline event); the
  // pre-image-bearing transition is audited on the PROPOSAL row instead.
  "contract/signed",
  "contract/declined",
  // A `bid_addendum` row IS the arrival of the addendum, and a `bid_delivery`
  // row IS one delivery ATTEMPT — both are inserts with nothing before them.
  // `bid_delivery` is append-only at the database (migration 0051's REVOKE and
  // trigger), so a pre-image is not merely absent here, it is impossible by
  // construction: a delivery that later fails is a NEW row.
  "bid_addendum/recorded",
  "bid_delivery/recorded",
  // An `opportunity_decision` row IS the decision. There is no earlier state
  // of it: the unique index on `opportunity_id` means a company decides once,
  // so a pre-image would always be the same absence.
  "opportunity_decision/recorded",
]);

/**
 * The I8 coverage list: EVERY distinct (entity_type/action) pair the drive
 * above produces, checked in. A driven mutation losing its audit row, or a
 * new pair appearing, is a visible diff to THIS list — never a silent
 * change. (See the file docstring for this formulation's honest limits.)
 */
const EXPECTED_AUDIT_SURFACE = [
  "bid_addendum/acknowledged",
  "bid_addendum/recorded",
  "bid_addendum/reprice_cleared",
  "bid_delivery/recorded",
  "bid_package/bidding_started",
  "bid_package/created",
  "bid_package/estimate_attached",
  "bid_package/missed",
  "bid_package/no_bid_recorded",
  "bid_package/outcome_recorded",
  "bid_package/reopened",
  "bid_package/scope_reordered",
  "bid_package/subcontract_recorded",
  "bid_package/submitted",
  "company/ai_drafting_default_on_changed",
  "company/settings_updated",
  "company/stripe_connect_status_changed",
  "contract/created",
  "contract/declined",
  "contract/repriced",
  "contract/sign_provider_ref_set",
  "contract/signed",
  "customer/created",
  "customer/merged",
  "customer/merged_into",
  "customer/sms_consent_recorded",
  "customer/sms_opted_out",
  "estimate/ai_draft_applied",
  "estimate/ai_draft_lines_replaced",
  "estimate/ai_draft_requested",
  "estimate/ai_draft_status_changed",
  "estimate/approved",
  "estimate/created",
  "estimate/submitted_for_review",
  "estimate_line/created",
  "estimate_line/deleted",
  "estimate_line/line_accepted",
  "estimate_line/updated",
  "export_job/requested",
  "import_batch/applied",
  "import_batch/created",
  "import_batch/mapping_confirmed",
  "import_batch/mapping_proposed",
  "lead/assigned",
  "lead/created",
  "lead/stage_auto_advanced",
  "lead/stage_manually_moved",
  "measurement_report/created",
  "measurement_report/verified",
  "opportunity_decision/recorded",
  "payment/created",
  "payment/failed",
  "payment/processing",
  "payment/processing_stuck",
  "payment/refunded",
  "payment/succeeded",
  "price_book_item/created",
  "price_book_item/deleted",
  "price_book_item/updated",
  "property/created",
  "proposal/created",
  "proposal/declined",
  "proposal/deposit_paid",
  "proposal/expired",
  "proposal/option_selected",
  "proposal/options_updated",
  "proposal/sent",
  "proposal/signed",
  "proposal/superseded",
  "proposal/viewed",
  "scope_statement/created",
  "scope_statement/deleted",
  "scope_statement/updated",
  "sms_opt_out_registry/opt_out_re_confirmed",
  "sms_opt_out_registry/opted_out",
  "company/bid_required_document_kinds_changed",
  "compliance_document/created",
  "compliance_document/deleted",
  "compliance_document/superseded",
  "compliance_document/updated",
  "condition_modifier/created",
  "condition_modifier/deleted",
  "condition_modifier/updated",
  "crew/created",
  "crew/updated",
  "estimate/pricing_changed",
  "estimate/pricing_mode_changed",
  "price_book_item/labor_derived",
  "price_book_item/labor_recomputed",
].sort();

describe("the commercial bid package: every audited mutation of the bidding domain (G1 review, M5)", () => {
  it("the package's own lifecycle, each transition carrying the status it moved FROM", async () => {
    const rows = await rowsFor(ids.bidPackageId);
    expectAudit(rows, { entityType: "bid_package", action: "created", actor: USER_ACTOR });
    const started = expectAudit(rows, { entityType: "bid_package", action: "bidding_started", actor: USER_ACTOR, previousValueNonNull: true });
    expect(started.previousValue).toMatchObject({ status: "invited" });
    // TWO attachments: the first pricing, and the re-pricing after the
    // addendum arrived. Both carry a pre-image, and they carry DIFFERENT ones
    // — which is the fact that makes a re-price legible in the trail at all.
    const attachments = rows.filter((r) => r.entityType === "bid_package" && r.action === "estimate_attached");
    expect(attachments).toHaveLength(2);
    for (const row of attachments) expect(row.previousValue, "estimate_attached previous_value").not.toBeNull();
    const attachedFrom = attachments.map((r) => (r.previousValue as { status: string }).status).sort();
    expect(attachedFrom).toEqual(["bidding", "priced"]);
    const submitted = expectAudit(rows, { entityType: "bid_package", action: "submitted", actor: USER_ACTOR, previousValueNonNull: true });
    expect(submitted.previousValue).toMatchObject({ status: "priced" });
    // FR-029: the permanent record pins WHICH document went, not merely that
    // one did.
    expect(submitted.newValue).toMatchObject({ method: "email", documentHash: "sha256:wiring-bid" });
    const outcome = expectAudit(rows, { entityType: "bid_package", action: "outcome_recorded", actor: USER_ACTOR, previousValueNonNull: true });
    expect(outcome.previousValue).toMatchObject({ status: "submitted", outcome: null });
    const subcontract = expectAudit(rows, { entityType: "bid_package", action: "subcontract_recorded", actor: USER_ACTOR, previousValueNonNull: true });
    expect(subcontract.previousValue).toMatchObject({ subcontractValueCents: null, subcontractExecutedOn: null });
    expect(subcontract.newValue).toMatchObject({ subcontractValueCents: 1_250_000, subcontractExecutedOn: "2026-12-15" });
    // The reorder is audited on the PACKAGE, carrying the order it replaced.
    const reordered = expectAudit(rows, { entityType: "bid_package", action: "scope_reordered", actor: USER_ACTOR, previousValueNonNull: true });
    expect((reordered.previousValue as { order: string[] }).order).toHaveLength(2);
  });

  it("a declined invitation and a missed deadline are different rows, and only one of them has a person behind it", async () => {
    const declined = await rowsFor(ids.noBidPackageId);
    const noBid = expectAudit(declined, { entityType: "bid_package", action: "no_bid_recorded", actor: USER_ACTOR, previousValueNonNull: true });
    expect(noBid.newValue).toMatchObject({ status: "no_bid", bidNoBidReason: "Outside our trade" });

    const missed = await rowsFor(ids.sweptThenReopenedBidPackageId);
    // `system`, because no person did this — FR-028's "without waiting for a
    // person to notice" is exactly what the actor column has to say.
    const swept = expectAudit(missed, { entityType: "bid_package", action: "missed", actor: "system", previousValueNonNull: true });
    expect(swept.previousValue).toMatchObject({ status: "invited" });

    // ...and the reopen is a PERSON's act again, restoring the status the
    // sweep recorded and moving `due_at` in the same update (T075).
    const reopened = expectAudit(missed, { entityType: "bid_package", action: "reopened", actor: USER_ACTOR, previousValueNonNull: true });
    expect(reopened.previousValue).toMatchObject({ status: "missed", dueAt: "2026-01-05T14:00:00.000Z" });
    expect(reopened.newValue).toMatchObject({
      status: "invited",
      dueAt: "2030-07-01T14:00:00.000Z",
      reason: "GC extended the bid date",
    });
  });

  it("scope statements: created / updated (pre-image) / deleted (pre-image)", async () => {
    const rows = await rowsFor(ids.scopeStatementId);
    expectAudit(rows, { entityType: "scope_statement", action: "created", actor: USER_ACTOR });
    const updated = expectAudit(rows, { entityType: "scope_statement", action: "updated", actor: USER_ACTOR, previousValueNonNull: true });
    expect(updated.previousValue).toMatchObject({ body: "Deck replacement excluded" });

    const deleted = await withCompany(
      companyId,
      (tx) => tx.select().from(auditLog).where(and(eq(auditLog.entityType, "scope_statement"), eq(auditLog.action, "deleted"))),
      testDb.db,
    );
    expect(deleted).toHaveLength(1);
    expect(deleted[0]!.previousValue).toMatchObject({ kind: "exclusion", body: "Temporary protection excluded" });
  });

  it("the addendum: recorded, re-priced, acknowledged — three rows on one legal fact", async () => {
    const rows = await rowsFor(ids.bidAddendumId);
    const recorded = expectAudit(rows, { entityType: "bid_addendum", action: "recorded", actor: USER_ACTOR });
    expect(recorded.newValue).toMatchObject({ number: "1", requiresReprice: true, recordedAfterSubmission: false });
    // FR-026's flag came back down when the new approved estimate landed, and
    // the fact it used to carry for ever is in this row's pre-image.
    const cleared = expectAudit(rows, { entityType: "bid_addendum", action: "reprice_cleared", actor: USER_ACTOR, previousValueNonNull: true });
    expect(cleared.previousValue).toMatchObject({ requiresReprice: true });
    const acknowledged = expectAudit(rows, { entityType: "bid_addendum", action: "acknowledged", actor: USER_ACTOR, previousValueNonNull: true });
    expect(acknowledged.previousValue).toMatchObject({ acknowledgedAt: null, acknowledgedBy: null });
  });

  it("the bid/no-bid decision: one row per decision, carrying the solicitation as it stood", async () => {
    const pursued = await rowsFor(ids.pursuedDecisionId);
    const pursue = expectAudit(pursued, {
      entityType: "opportunity_decision",
      action: "recorded",
      actor: USER_ACTOR,
    });
    expect(pursue.newValue).toMatchObject({
      decision: "pursue",
      title: "Wiring roof replacement",
      officialUrl: "https://sam.gov/opp/wiring-pursued/view",
    });
    // The package the decision produced is named on the row, and exists.
    const pursuedPackageId = (pursue.newValue as { bidPackageId: string }).bidPackageId;
    expect(pursuedPackageId).toBeTruthy();
    expectAudit(await rowsFor(pursuedPackageId), {
      entityType: "bid_package",
      action: "created",
      actor: USER_ACTOR,
    });

    const declined = await rowsFor(ids.declinedDecisionId);
    const noBid = expectAudit(declined, {
      entityType: "opportunity_decision",
      action: "recorded",
      actor: USER_ACTOR,
    });
    expect(noBid.newValue).toMatchObject({
      decision: "no_bid",
      reason: "Outside the crew's travel radius",
      bidPackageId: null,
    });
  });

  it("the re-delivery is its own row, because bid_delivery is append-only", async () => {
    const rows = await rowsFor(ids.bidDeliveryId);
    const delivery = expectAudit(rows, { entityType: "bid_delivery", action: "recorded", actor: USER_ACTOR });
    expect(delivery.newValue).toMatchObject({ bidPackageId: ids.bidPackageId, method: "download" });
  });

  it("the provider outcome is the SYSTEM's row — no person acted, and the actor column says so (T074)", async () => {
    const rows = await rowsFor(ids.systemBidDeliveryId);
    const outcome = expectAudit(rows, { entityType: "bid_delivery", action: "recorded", actor: "system" });
    expect(outcome.newValue).toMatchObject({
      bidPackageId: ids.bidPackageId,
      method: "email",
      deliveryStatus: "sent",
      providerRef: "re_wiring",
    });
  });
});

/**
 * T105 — contracts/events.md's "Audit events added" table, asserted.
 *
 * WHERE THE TABLE AND THE CODE DISAGREE, THE CODE IS DESCRIBED AND THE
 * CONTRACT IS CORRECTED, not the other way round and not silently. Three of
 * the table's names were never implemented under those names, and each
 * disagreement is a real decision the domain made:
 *
 *   * `price_book_item/components_edited` is written as `updated` carrying
 *     the five components — the same row a reprice writes, because a
 *     component split IS a reprice (`unit_cost_cents` becomes their sum);
 *   * `condition_modifier/deactivated` is `deleted`, a soft delete, which is
 *     the vocabulary every other catalog row uses;
 *   * `estimate/overhead_changed` and `profit_changed` are one
 *     `pricing_changed` row, because `setEstimatePricing` sets overhead,
 *     profit, contingency and tax basis in one guarded write and splitting
 *     the audit row would claim four separate acts where there was one;
 *   * `estimate_line/conditions_applied`, `line_type_changed` and
 *     `waste_changed` are fields inside the `created`/`updated` rows the line
 *     writers already produce, which is why the assertions below read the
 *     PAYLOAD rather than looking for three more actions.
 *
 * Two rows of that table name mutations that do not exist at all —
 * `crew/deleted` and `condition_modifier/baseline_cleared` — and no test can
 * drive a function nobody wrote. contracts/events.md now says so.
 */
describe("T105 — feature 002's audited mutations (contracts/events.md)", () => {
  it("the crew: created, and the wage rise that makes every derived cost stale (FR-004)", async () => {
    const rows = await rowsFor(ids.crewId);
    expectAudit(rows, { entityType: "crew", action: "created", actor: USER_ACTOR });
    const updated = expectAudit(rows, { entityType: "crew", action: "updated", actor: USER_ACTOR, previousValueNonNull: true });
    expect(updated.previousValue).toMatchObject({ baseHourlyCents: 2800 });
    expect(updated.newValue).toMatchObject({ baseHourlyCents: 3200 });
  });

  it("the derived labour cost: pointed at a crew, then recomputed after the wage moved", async () => {
    const rows = await rowsFor(ids.derivedLaborItemId);
    const derived = expectAudit(rows, { entityType: "price_book_item", action: "labor_derived", actor: USER_ACTOR, previousValueNonNull: true });
    expect(derived.newValue).toMatchObject({ crewId: ids.crewId, laborBasis: "crew_hours" });

    // The recompute is the row that has to carry the whole before-and-after:
    // "the shingle labour went from X to Y on the 3rd because the crew's wage
    // moved" is a question asked a year later.
    const recomputed = expectAudit(rows, {
      entityType: "price_book_item",
      action: "labor_recomputed",
      actor: USER_ACTOR,
      previousValueNonNull: true,
    });
    const before = recomputed.previousValue as { laborCostCents: number };
    const after = recomputed.newValue as { laborCostCents: number };
    expect(after.laborCostCents).toBeGreaterThan(before.laborCostCents);
  });

  it("a component split is audited as the reprice it is, carrying the five numbers", async () => {
    const rows = await rowsFor(ids.componentEditedItemId);
    const updated = expectAudit(rows, { entityType: "price_book_item", action: "updated", actor: USER_ACTOR, previousValueNonNull: true });
    // 9000 in `material` before, split 6000/3000 after — and the total is
    // unchanged, which is exactly why the pre-image has to name the split
    // rather than the total.
    expect(updated.previousValue).toMatchObject({ materialCostCents: 9000, laborCostCents: 0 });
    expect(updated.newValue).toMatchObject({ materialCostCents: 6000, laborCostCents: 3000 });
  });

  it("the condition band: created / updated (pre-image carrying the OLD factor) / deactivated", async () => {
    const rows = await rowsFor(ids.conditionModifierId);
    const created = expectAudit(rows, { entityType: "condition_modifier", action: "created", actor: USER_ACTOR });
    expect(created.newValue).toMatchObject({ code: "WIRING_STEEP", factorBps: 2500 });
    const updated = expectAudit(rows, { entityType: "condition_modifier", action: "updated", actor: USER_ACTOR, previousValueNonNull: true });
    // The factor is the number that decides money; a trail that recorded only
    // the new one could not answer what an estimate priced last month.
    expect(updated.previousValue).toMatchObject({ factorBps: 2500 });
    expect(updated.newValue).toMatchObject({ factorBps: 3000 });

    const retired = await rowsFor(ids.deactivatedConditionModifierId);
    const deleted = expectAudit(retired, { entityType: "condition_modifier", action: "deleted", actor: USER_ACTOR, previousValueNonNull: true });
    expect(deleted.previousValue).toMatchObject({ code: "WIRING_RETIRED" });
  });

  it("the estimate's pricing: the MODE and the RATES are two different acts, and two different rows", async () => {
    const rows = await rowsFor(ids.pricingEstimateId);
    const mode = expectAudit(rows, { entityType: "estimate", action: "pricing_mode_changed", actor: USER_ACTOR, previousValueNonNull: true });
    expect(mode.previousValue).toMatchObject({ pricingMode: "line_markup" });
    expect(mode.newValue).toMatchObject({ pricingMode: "cost_plus" });

    const rates = expectAudit(rows, { entityType: "estimate", action: "pricing_changed", actor: USER_ACTOR, previousValueNonNull: true });
    expect(rates.newValue).toMatchObject({ overheadMethod: "percent_of_cost", overheadBps: 1200, profitMethod: "margin", profitBps: 1000 });
    expect(rates.previousValue).toMatchObject({ overheadMethod: "none", profitMethod: "markup", profitBps: 0 });
  });

  it("the priced line records WHICH conditions moved the money, at the moment they applied", async () => {
    const rows = await rowsFor(ids.pricedLineId);
    const created = expectAudit(rows, { entityType: "estimate_line", action: "created", actor: USER_ACTOR });
    // The steep band fired against this estimate's own 10/12 report. The
    // trail names it — combined with the immutable estimate_line_modifier
    // rows, this is what answers a general contractor months later.
    // EXACTLY the band that applied. `WIRING_LOWSLOPE` is active, is scoped
    // to the same `labor` kind, and was CONSIDERED against this very line —
    // it simply does not hold at 10/12. A row that recorded everything
    // considered would name it here, and "which conditions moved the money"
    // would stop being answerable from the trail.
    expect((created.newValue as { appliedConditions: string[] }).appliedConditions).toEqual(["WIRING_STEEP"]);

    const updated = expectAudit(rows, { entityType: "estimate_line", action: "updated", actor: USER_ACTOR, previousValueNonNull: true });
    expect(updated.previousValue).toMatchObject({ lineType: "standard", wasteBps: 0 });
    expect(updated.newValue).toMatchObject({ lineType: "alternate", wasteBps: 500 });
  });

  it("the compliance vault: filed / edited / superseded / deleted, each with what it replaced", async () => {
    const rows = await rowsFor(ids.complianceDocumentId);
    const created = expectAudit(rows, { entityType: "compliance_document", action: "created", actor: USER_ACTOR });
    expect(created.newValue).toMatchObject({ kind: "insurance_certificate", label: "GL 2026-27" });
    const updated = expectAudit(rows, { entityType: "compliance_document", action: "updated", actor: USER_ACTOR, previousValueNonNull: true });
    expect(updated.previousValue).toMatchObject({ notes: "Filed by the office." });
    // The SUPERSEDED row is where "what cover was in force on the day of the
    // loss" is answered, so the pre-image has to show it un-replaced.
    const superseded = expectAudit(rows, { entityType: "compliance_document", action: "superseded", actor: USER_ACTOR, previousValueNonNull: true });
    expect(superseded.previousValue).toMatchObject({ supersededBy: null });
    expect(superseded.newValue).toMatchObject({ supersededBy: ids.supersedingComplianceDocumentId });

    const replacement = await rowsFor(ids.supersedingComplianceDocumentId);
    expectAudit(replacement, { entityType: "compliance_document", action: "created", actor: USER_ACTOR });

    const removed = await rowsFor(ids.deletedComplianceDocumentId);
    const deleted = expectAudit(removed, { entityType: "compliance_document", action: "deleted", actor: USER_ACTOR, previousValueNonNull: true });
    expect(deleted.previousValue).toMatchObject({ label: "W-9 filed by mistake" });
  });

  it("which document kinds a bid requires is a company setting, audited on the company (FR-030)", async () => {
    const rows = await rowsFor(companyId);
    const changed = expectAudit(rows, {
      entityType: "company",
      action: "bid_required_document_kinds_changed",
      actor: USER_ACTOR,
      previousValueNonNull: true,
    });
    expect(changed.newValue).toMatchObject({ bidRequiredDocumentKinds: ["insurance_certificate", "w9"] });
  });
});

describe("I8 — audit-coverage invariant over everything the drive produced", () => {
  it("the distinct (entity_type, action) surface matches the checked-in list exactly", async () => {
    const rows = await withCompany(companyId, (tx) => tx.select({ entityType: auditLog.entityType, action: auditLog.action }).from(auditLog), testDb.db);
    const observed = [...new Set(rows.map((r) => `${r.entityType}/${r.action}`))].sort();
    expect(observed).toEqual(EXPECTED_AUDIT_SURFACE);
  });

  it("every row carries a well-formed actor, and every non-creation row carries a pre-image (rule, not allowlist)", async () => {
    const rows = await withCompany(companyId, (tx) => tx.select().from(auditLog), testDb.db);
    expect(rows.length).toBeGreaterThan(60); // sanity: the extended drive really ran
    for (const row of rows) {
      expect(row.actor, `${row.entityType}/${row.action} actor`).toMatch(/^(homeowner|system|user:.+)$/);
      const pair = `${row.entityType}/${row.action}`;
      if (!CREATION_ACTIONS.has(row.action) && !NO_PRE_IMAGE_EXEMPT.has(pair)) {
        expect(row.previousValue, `${pair} previous_value (add a pre-image to the domain function, or an explicit justified exemption here)`).not.toBeNull();
      }
    }
  });
});
