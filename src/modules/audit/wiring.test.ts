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
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

const { createDepositPaymentIntentMock, retrieveDepositPaymentIntentMock, cancelDepositPaymentIntentMock, retrieveChargeMock, mockEnv } = vi.hoisted(
  () => ({
    createDepositPaymentIntentMock: vi.fn(),
    retrieveDepositPaymentIntentMock: vi.fn(),
    cancelDepositPaymentIntentMock: vi.fn(),
    retrieveChargeMock: vi.fn(),
    mockEnv: { STRIPE_CONFIGURED: true },
  }),
);
// Only `hasIntegration("stripe")` is overridden (same pattern as
// pay.test.ts) — everything else stays the real zero-env module, since this
// suite drives real OTP/signing/domain flows.
vi.mock("@/lib/env", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/env")>();
  return {
    ...actual,
    hasIntegration: (name: string, source?: unknown) =>
      name === "stripe" ? mockEnv.STRIPE_CONFIGURED : actual.hasIntegration(name as never, source as never),
  };
});
vi.mock("@/integrations/stripe", () => ({
  createDepositPaymentIntent: createDepositPaymentIntentMock,
  retrieveDepositPaymentIntent: retrieveDepositPaymentIntentMock,
  cancelDepositPaymentIntent: cancelDepositPaymentIntentMock,
  retrieveCharge: retrieveChargeMock,
}));

import { auditLog } from "@/db/schema/audit";
import { company } from "@/db/schema/company";
import { contract } from "@/db/schema/contract";
import { withCompany, withoutTenant } from "@/db/tenancy";
import type { Session } from "@/lib/auth";
import { requestOtp, verifyOtp } from "@/modules/contract/otp";
import { startOrFinalizeSigning } from "@/modules/contract/sign";
import { assignLead } from "@/modules/crm/assignment";
import { mergeCustomers } from "@/modules/crm/dedupe";
import { createLead, recordVerbalConsent, updateLeadStage } from "@/modules/crm/leads";
import { recordPhoneOptOut } from "@/modules/crm/optout";
import { addLine, approve, createEstimate, deleteLine, submitForReview, updateLine } from "@/modules/estimate";
import { createExportJob } from "@/modules/export";
import { applyPriceBookImportBatch, confirmPriceBookMapping, createImportBatch, runPriceBookMapping } from "@/modules/import";
import { createOrResumeDepositIntent } from "@/modules/payment/pay";
import { createPriceBookItem, softDeletePriceBookItem, updatePriceBookItem } from "@/modules/pricebook";
import { createProposal, updateProposalOptions } from "@/modules/proposal";
import { approveAndSend } from "@/modules/proposal/send";
import { resolveShareToken } from "@/modules/proposal/share";
import { selectOption } from "@/modules/proposal/share-actions";
import { ingestWebhookEvent } from "@/modules/webhooks";
import { runPaymentsWebhook } from "@/jobs/payments";
import { updateCompanySettings } from "@/modules/company";
import { createTestDb, type TestDb } from "@/test/db";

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
};

type AuditRow = typeof auditLog.$inferSelect;

async function rowsFor(entityId: string): Promise<AuditRow[]> {
  return withCompany(companyId, (tx) => tx.select().from(auditLog).where(eq(auditLog.entityId, entityId)), testDb.db);
}

function findRow(rows: AuditRow[], entityType: string, action: string): AuditRow | undefined {
  return rows.find((r) => r.entityType === entityType && r.action === action);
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
}, 180_000);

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
    expectAudit(rows, { entityType: "lead", action: "assigned", actor: "system" });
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
    expect(importedItemRows.filter((r) => r.action === "created")).toHaveLength(3); // two manual + one imported
  });

  it("export: the request is audited under the job's id", async () => {
    const rows = await rowsFor(ids.exportJobId);
    expectAudit(rows, { entityType: "export_job", action: "requested", actor: USER_ACTOR });
  });
});

/**
 * Actions that mutate EXISTING state — every audit row this suite produced
 * for one of these MUST carry a non-null previous_value (constitution VII).
 * Creation-shaped actions are deliberately absent (there is no pre-image to
 * record).
 */
const PREVIOUS_VALUE_REQUIRED = new Set([
  "company/settings_updated",
  "customer/merged",
  "customer/merged_into",
  "customer/sms_consent_recorded",
  "estimate/approved",
  "estimate/submitted_for_review",
  "estimate_line/deleted",
  "estimate_line/updated",
  "import_batch/mapping_confirmed",
  "lead/stage_auto_advanced",
  "lead/stage_manually_moved",
  "payment/processing",
  "payment/succeeded",
  "price_book_item/deleted",
  "price_book_item/updated",
  "proposal/deposit_paid",
  "proposal/option_selected",
  "proposal/options_updated",
  "proposal/sent",
  "proposal/signed",
  "proposal/superseded",
  "proposal/viewed",
]);

/**
 * The I8 coverage list: EVERY distinct (entity_type/action) pair the drive
 * above produces, checked in. A driven mutation losing its audit row, or a
 * new pair appearing, is a visible diff to THIS list — never a silent
 * change. (See the file docstring for this formulation's honest limits.)
 */
const EXPECTED_AUDIT_SURFACE = [
  "company/settings_updated",
  "contract/created",
  "contract/signed",
  "customer/created",
  "customer/merged",
  "customer/merged_into",
  "customer/sms_consent_recorded",
  "customer/sms_opted_out",
  "estimate/approved",
  "estimate/created",
  "estimate/submitted_for_review",
  "estimate_line/created",
  "estimate_line/deleted",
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
  "payment/created",
  "payment/processing",
  "payment/succeeded",
  "price_book_item/created",
  "price_book_item/deleted",
  "price_book_item/updated",
  "property/created",
  "proposal/created",
  "proposal/deposit_paid",
  "proposal/option_selected",
  "proposal/options_updated",
  "proposal/sent",
  "proposal/signed",
  "proposal/superseded",
  "proposal/viewed",
  "sms_opt_out_registry/opted_out",
].sort();

describe("I8 — audit-coverage invariant over everything the drive produced", () => {
  it("the distinct (entity_type, action) surface matches the checked-in list exactly", async () => {
    const rows = await withCompany(companyId, (tx) => tx.select({ entityType: auditLog.entityType, action: auditLog.action }).from(auditLog), testDb.db);
    const observed = [...new Set(rows.map((r) => `${r.entityType}/${r.action}`))].sort();
    expect(observed).toEqual(EXPECTED_AUDIT_SURFACE);
  });

  it("every row carries a well-formed actor, and every existing-state mutation carries a pre-image", async () => {
    const rows = await withCompany(companyId, (tx) => tx.select().from(auditLog), testDb.db);
    expect(rows.length).toBeGreaterThan(30); // sanity: the drive really ran
    for (const row of rows) {
      expect(row.actor, `${row.entityType}/${row.action} actor`).toMatch(/^(homeowner|system|user:.+)$/);
      if (PREVIOUS_VALUE_REQUIRED.has(`${row.entityType}/${row.action}`)) {
        expect(row.previousValue, `${row.entityType}/${row.action} previous_value`).not.toBeNull();
      }
    }
  });
});
