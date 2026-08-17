/**
 * THE RESIDENTIAL PATH, END TO END, PINNED (T006a — FR-029c).
 *
 * FR-029c says "existing residential proposal, contract, signature and
 * payment behaviour MUST remain unchanged by this feature." Feature 002
 * rewrites the money model that path stands on — five cost components,
 * waste split out of quantity, conditions that move labor, an overhead and
 * profit layer on the estimate. A sentence in a spec cannot notice when one
 * of those leaks into a homeowner's proposal. This file can.
 *
 * WRITTEN BEFORE THE FIRST COLUMN CHANGED, deliberately, for the same
 * reason as src/modules/estimate/totals.regression.test.ts: it records what
 * the SHIPPED product does, so that everything after it has something to
 * contradict.
 *
 * WHAT IT DRIVES. One estimate through the whole shipped flow, in order,
 * through the real domain modules on real Postgres (pglite, zero env vars):
 *
 *   1. build      createProposal — Good/Better options priced from the
 *                 estimate's own lines, payment schedule validated
 *   2. send       approveAndSend — the FR-016 human gate: approved_by,
 *                 sent_at, status='sent', expires_at, a `sent` event
 *   3. view       resolveShareToken — what the homeowner's browser gets,
 *                 including the recorded `viewed` transition
 *   4. select     selectOption — the tier choice that binds the price
 *   5. sign       requestOtp/verifyOtp (stub mode) -> startOrFinalizeSigning
 *                 -> a contract at the selected tier's price, a
 *                 signature_record, and the document hash the homeowner's
 *                 copy is bound to
 *   6. deposit    getPayPageData — the amount owed, from the same contract
 *
 * Every money figure asserted below is hand-derived from the fixture's
 * inputs (arithmetic written out beside it), never captured from a run.
 *
 * WHAT IT DELIBERATELY DOES NOT DO. Stripe is unconfigured here (zero env
 * vars), so the pay page resolves `unavailable / stripe_not_configured` —
 * and that is the honest assertion to make: the DEPOSIT AMOUNT is computed
 * and carried regardless, which is the part feature 002 could break by
 * moving a total. The Stripe call itself is covered by pay.test.ts.
 *
 * WHEN THIS FILE GOES RED: residential behaviour moved. FR-029c says it may
 * not.
 */
import { and, eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { withCompany, withoutTenant } from "@/db";
import { company } from "@/db/schema/company";
import { contract, signatureRecord } from "@/db/schema/contract";
import { customer } from "@/db/schema/customer";
import { estimate, estimateLine } from "@/db/schema/estimate";
import { proposal, proposalEvent, proposalOption } from "@/db/schema/proposal";
import { property } from "@/db/schema/property";
import { appUser } from "@/db/schema/user";
import type { Session } from "@/lib/auth";
import { requestOtp, verifyOtp } from "@/modules/contract/otp";
import { startOrFinalizeSigning } from "@/modules/contract/sign";
import { getPayPageData } from "@/modules/payment/pay";
import { createTestDb, type TestDb } from "@/test/db";
import { createProposal } from "./index";
import { approveAndSend } from "./send";
import { resolveShareToken } from "./share";
import { selectOption } from "./share-actions";

let testDb: TestDb;
let session: Session;
let estimateId: string;
let lineIds: { shingles: string; tearOff: string; ridgeVent: string };

/**
 * The fixture estimate, and the arithmetic every expectation below rests on.
 * Tax is 8.25% (825 bps), the deposit is 10% (1000 bps of the contract
 * price) — the same figures src/db/seed.ts's demo company uses, so the two
 * fixtures tell the same story.
 *
 *   shingles    70 bundle x 3500 = 245000 cost; x1.35 = 330750 price
 *   tearOff     22 sq     x 6000 = 132000 cost; x1.20 = 158400 price
 *   ridgeVent   45 lf     x  900 =  40500 cost; x1.30 =  52650 price
 *
 * GOOD  = shingles + tearOff
 *   price 330750 + 158400 = 489150
 *   tax   round_half_up(489150 x 825 / 10000) = round(40354.875) = 40355
 *   total 489150 + 40355 = 529505
 *
 * BETTER = shingles + tearOff + ridgeVent
 *   price 489150 + 52650 = 541800
 *   tax   round_half_up(541800 x 825 / 10000) = round(44698.5) = 44699
 *   total 541800 + 44699 = 586499
 *
 * DEPOSIT on the GOOD tier = round_half_up(529505 x 1000 / 10000)
 *                          = round(52950.5) = 52951
 */
const GOOD_TOTAL_CENTS = 529_505;
const BETTER_TOTAL_CENTS = 586_499;
const GOOD_DEPOSIT_CENTS = 52_951;

const TERMS_TEXT = "Residential regression terms. Payment due on completion.";

beforeAll(async () => {
  testDb = await createTestDb();

  const companyId = await withoutTenant(async (tx) => {
    const [row] = await tx
      .insert(company)
      .values({
        name: "Residential Regression Co",
        slug: "residential-regression-co",
        termsText: TERMS_TEXT,
        proposalExpiryDays: 21,
        signVerificationMode: "stub",
        depositType: "percent",
        depositValue: 1000, // 10.00%
        taxRateBps: 825,
        defaultMarkupBps: 3500,
      })
      .returning({ id: company.id });
    return row!.id;
  }, testDb.db);

  const setup = await withCompany(
    companyId,
    async (tx) => {
      const [owner] = await tx
        .insert(appUser)
        .values({ companyId, email: "owner@residential-regression.test", name: "Owner", role: "owner_office" })
        .returning({ id: appUser.id });
      const [cust] = await tx
        .insert(customer)
        .values({
          companyId,
          primaryName: "Robert Homeowner",
          email: "robert@residential-regression.test",
          phone: "+15125550142",
        })
        .returning({ id: customer.id });
      const [prop] = await tx
        .insert(property)
        .values({ companyId, customerId: cust!.id, addressLine1: "4821 Maple Ridge Dr", city: "Austin", state: "TX", zip: "78745" })
        .returning({ id: property.id });
      const [est] = await tx
        .insert(estimate)
        .values({
          companyId,
          propertyId: prop!.id,
          createdBy: owner!.id,
          jobType: "replacement",
          revision: 1,
          status: "approved",
          taxRateBps: 825,
        })
        .returning({ id: estimate.id });

      // Legacy insert shape: only columns that exist before feature 002.
      const inserted = await tx
        .insert(estimateLine)
        .values([
          {
            companyId,
            estimateId: est!.id,
            position: 1,
            description: "Architectural Shingles (bundle)",
            quantity: 70,
            baseQuantity: 70,
            unit: "bundle",
            unitCostCents: 3500,
            otherCostCents: 3500,
            costUnclassified: true,
            markupBps: 3500,
            source: "manual" as const,
            reviewState: "accepted" as const,
            updatedBy: owner!.id,
          },
          {
            companyId,
            estimateId: est!.id,
            position: 2,
            description: "Tear-Off Labor",
            quantity: 22,
            baseQuantity: 22,
            unit: "sq",
            unitCostCents: 6000,
            otherCostCents: 6000,
            costUnclassified: true,
            markupBps: 2000,
            source: "manual" as const,
            reviewState: "accepted" as const,
            updatedBy: owner!.id,
          },
          {
            companyId,
            estimateId: est!.id,
            position: 3,
            description: "Ridge Vent",
            quantity: 45,
            baseQuantity: 45,
            unit: "lf",
            unitCostCents: 900,
            otherCostCents: 900,
            costUnclassified: true,
            markupBps: 3000,
            source: "manual" as const,
            reviewState: "accepted" as const,
            updatedBy: owner!.id,
          },
        ])
        .returning({ id: estimateLine.id, position: estimateLine.position });

      const byPosition = new Map(inserted.map((row) => [row.position, row.id]));
      return {
        session: { userId: owner!.id, companyId, role: "owner_office" } satisfies Session,
        estimateId: est!.id,
        lineIds: {
          shingles: byPosition.get(1)!,
          tearOff: byPosition.get(2)!,
          ridgeVent: byPosition.get(3)!,
        },
      };
    },
    testDb.db,
  );

  session = setup.session;
  estimateId = setup.estimateId;
  lineIds = setup.lineIds;
});

afterAll(async () => {
  await testDb.close();
});

describe("the shipped residential flow, end to end (FR-029c)", () => {
  let proposalId: string;
  let shareToken: string;
  let contractId: string;

  it("1. builds a two-tier proposal priced from the estimate's own lines", async () => {
    const created = await createProposal(
      session,
      estimateId,
      {
        options: [
          { tier: "good", title: "Good", includedLineIds: [lineIds.shingles, lineIds.tearOff], upgradeLineIds: [] },
          {
            tier: "better",
            title: "Better",
            includedLineIds: [lineIds.shingles, lineIds.tearOff, lineIds.ridgeVent],
            upgradeLineIds: [],
          },
        ],
        paymentSchedule: [
          { label: "Deposit", percentBps: 3000 },
          { label: "Due on completion", percentBps: 7000 },
        ],
      },
      testDb.db,
    );
    proposalId = created.id;
    shareToken = created.shareToken;

    const rows = await withCompany(
      session.companyId,
      (tx) =>
        tx
          .select({ tier: proposalOption.tier, totalPriceCents: proposalOption.totalPriceCents })
          .from(proposalOption)
          .where(eq(proposalOption.proposalId, proposalId)),
      testDb.db,
    );
    const totalByTier = new Map(rows.map((r) => [r.tier, r.totalPriceCents]));

    // The prices the homeowner will see, hand-derived at the top of this file.
    expect(totalByTier.get("good")).toBe(GOOD_TOTAL_CENTS);
    expect(totalByTier.get("better")).toBe(BETTER_TOTAL_CENTS);

    // A freshly created proposal is a DRAFT with a real share token that is
    // not yet a live capability (FR-016).
    const [row] = await withCompany(
      session.companyId,
      (tx) =>
        tx
          .select({ status: proposal.status, approvedBy: proposal.approvedBy, sentAt: proposal.sentAt, termsSnapshot: proposal.termsSnapshot })
          .from(proposal)
          .where(eq(proposal.id, proposalId)),
      testDb.db,
    );
    expect(row).toMatchObject({ status: "draft", approvedBy: null, sentAt: null, termsSnapshot: TERMS_TEXT });
    expect(await resolveShareToken(shareToken, testDb.db)).toEqual({ state: "not_found" });
  });

  it("2. approve-and-send records the human gate and opens the share link", async () => {
    const { shareUrl } = await approveAndSend(session, proposalId, testDb.db);
    expect(shareUrl).toBe(`/share/${shareToken}`);

    const [row] = await withCompany(
      session.companyId,
      (tx) =>
        tx
          .select({ status: proposal.status, approvedBy: proposal.approvedBy, sentAt: proposal.sentAt, expiresAt: proposal.expiresAt })
          .from(proposal)
          .where(eq(proposal.id, proposalId)),
      testDb.db,
    );
    expect(row!.status).toBe("sent");
    expect(row!.approvedBy).toBe(session.userId);
    expect(row!.sentAt).toBeInstanceOf(Date);
    // company.proposal_expiry_days = 21
    const days = Math.round((row!.expiresAt!.getTime() - row!.sentAt!.getTime()) / (24 * 60 * 60 * 1000));
    expect(days).toBe(21);

    const events = await withCompany(
      session.companyId,
      (tx) => tx.select({ type: proposalEvent.type }).from(proposalEvent).where(eq(proposalEvent.proposalId, proposalId)),
      testDb.db,
    );
    expect(events.map((e) => e.type)).toContain("sent");
  });

  it("3. the share view renders both priced tiers, the terms snapshot, and nothing else", async () => {
    const resolved = await resolveShareToken(shareToken, testDb.db, { recordView: true });
    expect(resolved.state).toBe("active");
    if (resolved.state !== "active") return;

    expect(resolved.signVerificationMode).toBe("stub");
    expect(resolved.document.termsSnapshot).toBe(TERMS_TEXT);
    expect(resolved.document.company.name).toBe("Residential Regression Co");
    expect(resolved.document.options.map((o) => [o.tier, o.totalPriceCents, o.selected])).toEqual([
      ["good", GOOD_TOTAL_CENTS, false],
      ["better", BETTER_TOTAL_CENTS, false],
    ]);

    // The homeowner sees a description/quantity/unit per line and NOTHING
    // resembling a cost breakdown — the boundary feature 002's component
    // columns must not cross.
    const goodLines = resolved.document.options[0]!.includedLines;
    expect(goodLines.map((l) => [l.description, l.quantity, l.unit])).toEqual([
      ["Architectural Shingles (bundle)", 70, "bundle"],
      ["Tear-Off Labor", 22, "sq"],
    ]);
    for (const line of goodLines) {
      expect(Object.keys(line).sort()).toEqual(["description", "id", "quantity", "unit"]);
    }

    const events = await withCompany(
      session.companyId,
      (tx) => tx.select({ type: proposalEvent.type }).from(proposalEvent).where(eq(proposalEvent.proposalId, proposalId)),
      testDb.db,
    );
    expect(events.map((e) => e.type)).toContain("viewed");
  });

  it("4. selecting the Good tier binds that tier's price", async () => {
    const result = await selectOption(shareToken, { tier: "good" }, testDb.db);
    expect(result).toEqual({ proposalId, selectedTier: "good" });

    const [statusRow] = await withCompany(
      session.companyId,
      (tx) => tx.select({ status: proposal.status }).from(proposal).where(eq(proposal.id, proposalId)),
      testDb.db,
    );
    expect(statusRow!.status).toBe("option_selected");

    const resolved = await resolveShareToken(shareToken, testDb.db);
    expect(resolved.state).toBe("active");
    if (resolved.state !== "active") return;
    expect(resolved.document.options.find((o) => o.tier === "good")!.selected).toBe(true);
    expect(resolved.document.options.find((o) => o.tier === "better")!.selected).toBe(false);
  });

  it("5. signing produces a contract at the selected tier's price and a bound signature record", async () => {
    await requestOtp(shareToken, testDb.db);
    const { grant } = await verifyOtp(shareToken, "0000", testDb.db);

    const started = await startOrFinalizeSigning(
      { token: shareToken, signingGrantCookie: grant, nativeCapture: { signerName: "Robert Homeowner", consent: true } },
      testDb.db,
    );
    expect(started).toMatchObject({ provider: "native", signed: true });
    contractId = started.contractId;

    const [contractRow] = await withCompany(
      session.companyId,
      (tx) =>
        tx
          .select({
            selectedOptionTier: contract.selectedOptionTier,
            contractPriceCents: contract.contractPriceCents,
            depositDueCents: contract.depositDueCents,
            pendingDocumentHash: contract.pendingDocumentHash,
          })
          .from(contract)
          .where(eq(contract.id, contractId)),
      testDb.db,
    );
    expect(contractRow).toMatchObject({
      selectedOptionTier: "good",
      contractPriceCents: GOOD_TOTAL_CENTS,
      depositDueCents: GOOD_DEPOSIT_CENTS,
    });

    const [signature] = await withCompany(
      session.companyId,
      (tx) =>
        tx
          .select({
            signerName: signatureRecord.signerName,
            verificationMode: signatureRecord.verificationMode,
            documentHash: signatureRecord.documentHash,
          })
          .from(signatureRecord)
          .where(eq(signatureRecord.contractId, contractId)),
      testDb.db,
    );
    expect(signature).toMatchObject({ signerName: "Robert Homeowner", verificationMode: "stub" });
    // The signed document's hash is what the homeowner's copy is bound to —
    // FR-038c's subject. It must be the hash recorded at contract creation,
    // never recomputed at signing time.
    expect(signature!.documentHash).toBe(contractRow!.pendingDocumentHash);
    expect(signature!.documentHash).toMatch(/^[0-9a-f]{64}$/);

    const [proposalRow] = await withCompany(
      session.companyId,
      (tx) => tx.select({ status: proposal.status }).from(proposal).where(eq(proposal.id, proposalId)),
      testDb.db,
    );
    expect(proposalRow!.status).toBe("signed");
  });

  it("6. the deposit due is the selected tier's price at the company's configured percentage", async () => {
    const page = await getPayPageData(shareToken, testDb.db);
    // Zero env vars here, so Stripe is unconfigured — the AMOUNT is still
    // carried, and the amount is what feature 002 could move.
    expect(page).toEqual({
      kind: "unavailable",
      companyName: "Residential Regression Co",
      amountCents: GOOD_DEPOSIT_CENTS,
      reason: "stripe_not_configured",
    });
  });

  it("7. the signed contract's document hash still matches what the homeowner signed", async () => {
    // Re-read after the whole flow: migration 0018 makes a contract
    // immutable once a signature_record exists, so this is the assertion
    // that a later increment of feature 002 cannot quietly reprice a
    // document that has already been signed (FR-038c).
    const [row] = await withoutTenant(
      (tx) =>
        tx
          .select({ contractPriceCents: contract.contractPriceCents, depositDueCents: contract.depositDueCents, pendingDocumentHash: contract.pendingDocumentHash })
          .from(contract)
          .where(and(eq(contract.id, contractId), eq(contract.companyId, session.companyId))),
      testDb.db,
    );
    expect(row).toMatchObject({ contractPriceCents: GOOD_TOTAL_CENTS, depositDueCents: GOOD_DEPOSIT_CENTS });

    const [signature] = await withoutTenant(
      (tx) => tx.select({ documentHash: signatureRecord.documentHash }).from(signatureRecord).where(eq(signatureRecord.contractId, contractId)),
      testDb.db,
    );
    expect(signature!.documentHash).toBe(row!.pendingDocumentHash);
  });
});
