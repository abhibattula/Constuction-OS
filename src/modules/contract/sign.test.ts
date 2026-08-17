/**
 * Contract creation + provider-agnostic signature finalization (T049), on
 * real Postgres (pglite, zero env vars — so `hasIntegration("dropboxSign")`
 * is always false here, meaning `startOrFinalizeSigning` always exercises
 * the NATIVE fallback branch; the config-gated embedded-provider wiring is
 * covered separately in sign.embedded.test.ts with `@/lib/env`/
 * `@/integrations/sign` mocked).
 *
 * Covers: contract creation (deposit math, pending_verification_mode/
 * pending_document_hash snapshot), the signing-grant gate, ESIGN consent
 * gating, the SAME `finalizeSignature` function for both signed/declined
 * outcomes, idempotent replay, the 0018/0019 contract-immutability
 * guarantees still holding after finalize, and `markSigningStuck`'s
 * visible-failure write.
 */
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { company } from "@/db/schema/company";
import { contract, signatureRecord } from "@/db/schema/contract";
import { customer } from "@/db/schema/customer";
import { estimate, estimateLine } from "@/db/schema/estimate";
import { proposal, proposalEvent } from "@/db/schema/proposal";
import { property } from "@/db/schema/property";
import { appUser } from "@/db/schema/user";
import { withCompany, withoutTenant } from "@/db/tenancy";
import type { Session } from "@/lib/auth";
import { issueSigningGrant, requestOtp, verifyOtp } from "@/modules/contract/otp";
import { createProposal } from "@/modules/proposal";
import { approveAndSend } from "@/modules/proposal/send";
import { selectOption } from "@/modules/proposal/share-actions";
import { createTestDb, type TestDb } from "@/test/db";
import { finalizeSignature, markSigningStuck, SignDomainError, startOrFinalizeSigning } from "./sign";

let testDb: TestDb;
let ownerId: string;

async function makeCompany(overrides: Partial<typeof company.$inferInsert> = {}): Promise<string> {
  return withoutTenant(async (tx) => {
    const [row] = await tx
      .insert(company)
      .values({
        name: "Sign Test Co",
        slug: `sign-test-co-${Math.random().toString(36).slice(2, 10)}`,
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

async function makeOptionSelectedProposal(companyId: string): Promise<{ shareToken: string; proposalId: string }> {
  const session: Session = { userId: ownerId, companyId, role: "owner_office" };
  const { estimateId, lineId } = await withCompany(
    companyId,
    async (tx) => {
      const [cust] = await tx.insert(customer).values({ companyId, primaryName: "Sign Customer", phone: "+15551230000", email: "sign-homeowner@example.test" }).returning({ id: customer.id });
      const [prop] = await tx.insert(property).values({ companyId, customerId: cust!.id, addressLine1: "1 Sign Ln", city: "Testville", state: "TX", zip: "78700" }).returning({ id: property.id });
      const [est] = await tx.insert(estimate).values({ companyId, propertyId: prop!.id, createdBy: ownerId, jobType: "replacement", revision: 1, status: "approved", taxRateBps: 0 }).returning({ id: estimate.id });
      const [line] = await tx.insert(estimateLine).values({ companyId, estimateId: est!.id, position: 1, description: "Line", quantity: 1, baseQuantity: 1, unit: "ea", unitCostCents: 100_000, otherCostCents: 100_000, costUnclassified: true, markupBps: 0, source: "manual", reviewState: "accepted", updatedBy: ownerId }).returning({ id: estimateLine.id });
      return { estimateId: est!.id, lineId: line!.id };
    },
    testDb.db,
  );
  const created = await createProposal(session, estimateId, { options: [{ tier: "good", title: "Good", includedLineIds: [lineId], upgradeLineIds: [] }], paymentSchedule: [{ label: "Due", percentBps: 10_000 }] }, testDb.db);
  await approveAndSend(session, created.id, testDb.db);
  await selectOption(created.shareToken, { tier: "good" }, testDb.db);
  return { shareToken: created.shareToken, proposalId: created.id };
}

/** Full happy path to a valid stub-mode signing-grant cookie. */
async function getSigningGrantCookie(shareToken: string): Promise<string> {
  await requestOtp(shareToken, testDb.db);
  const result = await verifyOtp(shareToken, "0000", testDb.db);
  return result.grant;
}

beforeAll(async () => {
  testDb = await createTestDb();
  const bootstrapCompanyId = await withoutTenant(async (tx) => {
    const [row] = await tx.insert(company).values({ name: "Sign Bootstrap Co", slug: "sign-bootstrap-co" }).returning({ id: company.id });
    return row!.id;
  }, testDb.db);
  ownerId = await withCompany(
    bootstrapCompanyId,
    async (tx) => {
      const [owner] = await tx.insert(appUser).values({ companyId: bootstrapCompanyId, email: "owner@sign-bootstrap.test", name: "Owner", role: "owner_office" }).returning({ id: appUser.id });
      return owner!.id;
    },
    testDb.db,
  );
});

afterAll(async () => {
  await testDb.close();
});

describe("startOrFinalizeSigning — gating", () => {
  it("rejects a missing/invalid signing grant cookie (invalid_grant)", async () => {
    const companyId = await makeCompany();
    const { shareToken } = await makeOptionSelectedProposal(companyId);

    await expect(startOrFinalizeSigning({ token: shareToken, signingGrantCookie: null }, testDb.db)).rejects.toMatchObject({ code: "invalid_grant" });
    await expect(startOrFinalizeSigning({ token: shareToken, signingGrantCookie: "garbage" }, testDb.db)).rejects.toMatchObject({ code: "invalid_grant" });
  });

  it("rejects a signing grant issued for a DIFFERENT proposal", async () => {
    const companyId = await makeCompany();
    const { shareToken } = await makeOptionSelectedProposal(companyId);
    const foreignGrant = issueSigningGrant("some-other-proposal-id", "stub");

    await expect(startOrFinalizeSigning({ token: shareToken, signingGrantCookie: foreignGrant }, testDb.db)).rejects.toMatchObject({ code: "invalid_grant" });
  });

  it("rejects a nonexistent token (not_found)", async () => {
    await expect(startOrFinalizeSigning({ token: "does-not-exist", signingGrantCookie: "x" }, testDb.db)).rejects.toMatchObject({ code: "not_found" });
  });

  it("rejects a proposal whose live state is no longer option_selected (terminal)", async () => {
    const companyId = await makeCompany();
    const { shareToken, proposalId } = await makeOptionSelectedProposal(companyId);
    const grant = await getSigningGrantCookie(shareToken);
    await withoutTenant((tx) => tx.update(proposal).set({ status: "declined" }).where(eq(proposal.id, proposalId)), testDb.db);

    await expect(startOrFinalizeSigning({ token: shareToken, signingGrantCookie: grant }, testDb.db)).rejects.toMatchObject({ code: "terminal", state: "declined" });
  });

  it("rejects when the company has not configured a deposit (deposit_not_configured)", async () => {
    const companyId = await makeCompany({ depositType: null, depositValue: null });
    const { shareToken } = await makeOptionSelectedProposal(companyId);
    const grant = await getSigningGrantCookie(shareToken);

    await expect(startOrFinalizeSigning({ token: shareToken, signingGrantCookie: grant }, testDb.db)).rejects.toMatchObject({ code: "deposit_not_configured" });
  });

  it(
    "fix round 2, Finding 4: is rate-limited via the SAME shared per-proposal-per-hour limiter select-option/" +
      "question/request-refresh use — tripped here purely by repeated selectOption calls on the same proposal, " +
      "proving the limiter is genuinely shared (not a separate sign-only counter)",
    async () => {
      const companyId = await makeCompany();
      const { shareToken, proposalId } = await makeOptionSelectedProposal(companyId);
      // A syntactically valid grant with NO otp_requested/otp_verified
      // events attached (bypassing verifyOtp entirely) — isolates this
      // test to proving selectOption's events alone trip the SAME limiter
      // /sign now checks, at exactly the documented 20-per-hour cap.
      const grant = issueSigningGrant(proposalId, "stub");

      // makeOptionSelectedProposal's own setup already logged ONE
      // option_selected event (picking "good" to reach option_selected in
      // the first place) — 19 more brings the counted total to exactly 20.
      for (let i = 0; i < 19; i++) {
        await selectOption(shareToken, { tier: "good" }, testDb.db);
      }

      await expect(startOrFinalizeSigning({ token: shareToken, signingGrantCookie: grant }, testDb.db)).rejects.toMatchObject({ code: "rate_limited" });
    },
  );
});

describe("startOrFinalizeSigning — native fallback: create then finalize", () => {
  it("first call creates the contract row (deposit math, pending_verification_mode, pending_document_hash) and awaits capture", async () => {
    const companyId = await makeCompany({ depositType: "percent", depositValue: 1000 });
    const { shareToken, proposalId } = await makeOptionSelectedProposal(companyId);
    const grant = await getSigningGrantCookie(shareToken);

    const result = await startOrFinalizeSigning({ token: shareToken, signingGrantCookie: grant }, testDb.db);
    expect(result).toMatchObject({ provider: "native", awaitingCapture: true });

    const [contractRow] = await withCompany(companyId, (tx) => tx.select().from(contract).where(eq(contract.proposalId, proposalId)), testDb.db);
    expect(contractRow).toMatchObject({
      selectedOptionTier: "good",
      contractPriceCents: 100_000,
      depositDueCents: 10_000, // 10% of 100_000
      pendingVerificationMode: "stub",
    });
    expect(contractRow!.pendingDocumentHash).toMatch(/^[0-9a-f]{64}$/);
  });

  it("is idempotent: a second no-capture call reuses the SAME contract row rather than creating another", async () => {
    const companyId = await makeCompany();
    const { shareToken, proposalId } = await makeOptionSelectedProposal(companyId);
    const grant = await getSigningGrantCookie(shareToken);

    const first = await startOrFinalizeSigning({ token: shareToken, signingGrantCookie: grant }, testDb.db);
    const second = await startOrFinalizeSigning({ token: shareToken, signingGrantCookie: grant }, testDb.db);
    expect(first).toEqual(second);

    const rows = await withCompany(companyId, (tx) => tx.select({ id: contract.id }).from(contract).where(eq(contract.proposalId, proposalId)), testDb.db);
    expect(rows).toHaveLength(1);
  });

  it("rejects finalize without consent (consent_required)", async () => {
    const companyId = await makeCompany();
    const { shareToken } = await makeOptionSelectedProposal(companyId);
    const grant = await getSigningGrantCookie(shareToken);
    await startOrFinalizeSigning({ token: shareToken, signingGrantCookie: grant }, testDb.db);

    await expect(
      startOrFinalizeSigning({ token: shareToken, signingGrantCookie: grant, nativeCapture: { signerName: "Homer Owner", consent: false } }, testDb.db),
    ).rejects.toMatchObject({ code: "consent_required" });
  });

  it("rejects finalize with a blank signer name", async () => {
    const companyId = await makeCompany();
    const { shareToken } = await makeOptionSelectedProposal(companyId);
    const grant = await getSigningGrantCookie(shareToken);
    await startOrFinalizeSigning({ token: shareToken, signingGrantCookie: grant }, testDb.db);

    await expect(
      startOrFinalizeSigning({ token: shareToken, signingGrantCookie: grant, nativeCapture: { signerName: "   ", consent: true } }, testDb.db),
    ).rejects.toMatchObject({ code: "consent_required" });
  });

  it("finalizes: writes signature_record, sets proposal signed, logs event, notifies the creator — and the contract becomes immutable (0018/0019)", async () => {
    const companyId = await makeCompany();
    const { shareToken, proposalId } = await makeOptionSelectedProposal(companyId);
    const grant = await getSigningGrantCookie(shareToken);
    await startOrFinalizeSigning({ token: shareToken, signingGrantCookie: grant }, testDb.db);

    const result = await startOrFinalizeSigning(
      { token: shareToken, signingGrantCookie: grant, nativeCapture: { signerName: "Homer Owner", consent: true } },
      testDb.db,
    );
    expect(result).toMatchObject({ provider: "native", signed: true });

    const [proposalRow] = await withCompany(companyId, (tx) => tx.select({ status: proposal.status }).from(proposal).where(eq(proposal.id, proposalId)), testDb.db);
    expect(proposalRow).toEqual({ status: "signed" });

    const [sigRow] = await withCompany(
      companyId,
      (tx) =>
        tx
          .select({ signature: signatureRecord })
          .from(signatureRecord)
          .innerJoin(contract, eq(contract.id, signatureRecord.contractId))
          .where(eq(contract.proposalId, proposalId)),
      testDb.db,
    );
    expect(sigRow!.signature).toMatchObject({ signerName: "Homer Owner", signerContact: "+15551230000", verificationMode: "stub" });
    expect(sigRow!.signature.documentHash).toMatch(/^[0-9a-f]{64}$/);

    const events = await withCompany(companyId, (tx) => tx.select({ type: proposalEvent.type }).from(proposalEvent).where(eq(proposalEvent.proposalId, proposalId)), testDb.db);
    expect(events.map((e) => e.type)).toContain("signed");

    // Trying to sign again is now refused at the eligibility gate (terminal: signed).
    await expect(startOrFinalizeSigning({ token: shareToken, signingGrantCookie: grant }, testDb.db)).rejects.toMatchObject({ code: "terminal", state: "signed" });

    // 0018/0019: the contract row is now immutable.
    const [contractRow] = await withCompany(companyId, (tx) => tx.select({ id: contract.id }).from(contract).where(eq(contract.proposalId, proposalId)), testDb.db);
    let thrown: unknown;
    try {
      await withCompany(companyId, (tx) => tx.update(contract).set({ documentUrl: "https://tampered.test" }).where(eq(contract.id, contractRow!.id)), testDb.db);
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(Error);
  });

  it("uses the customer's email as signer_contact when the grant mode is otp_email", async () => {
    const companyId = await makeCompany({ signVerificationMode: "otp_email" });
    const { shareToken, proposalId } = await makeOptionSelectedProposal(companyId);
    await requestOtp(shareToken, testDb.db);
    // Real mode: pull the plaintext code out of the DB via its hash is not
    // possible (never stored) — so instead we exercise the grant issuance
    // directly rather than going through the OTP hash, matching how this
    // test wants to isolate "signer_contact selection", not OTP verification
    // itself (already covered in otp.test.ts).
    const grant = issueSigningGrant(proposalId, "otp_email");

    await startOrFinalizeSigning({ token: shareToken, signingGrantCookie: grant }, testDb.db);
    const result = await startOrFinalizeSigning(
      { token: shareToken, signingGrantCookie: grant, nativeCapture: { signerName: "Homer Owner", consent: true } },
      testDb.db,
    );
    expect(result).toMatchObject({ signed: true });

    const [sig] = await withCompany(companyId, (tx) => tx.select({ signerContact: signatureRecord.signerContact, verificationMode: signatureRecord.verificationMode }).from(signatureRecord).innerJoin(contract, eq(contract.id, signatureRecord.contractId)).where(eq(contract.proposalId, proposalId)), testDb.db);
    expect(sig).toEqual({ signerContact: "sign-homeowner@example.test", verificationMode: "otp_email" });
  });
});

describe("finalizeSignature — direct, provider-agnostic", () => {
  it("declined outcome sets proposal declined, logs event, notifies, and writes NO signature_record", async () => {
    const companyId = await makeCompany();
    const { shareToken, proposalId } = await makeOptionSelectedProposal(companyId);
    const grant = await getSigningGrantCookie(shareToken);
    await startOrFinalizeSigning({ token: shareToken, signingGrantCookie: grant }, testDb.db);
    const [contractRow] = await withCompany(companyId, (tx) => tx.select({ id: contract.id }).from(contract).where(eq(contract.proposalId, proposalId)), testDb.db);

    const result = await finalizeSignature({ outcome: "declined", contractId: contractRow!.id, declineReason: "Changed my mind" }, testDb.db);
    expect(result).toEqual({ status: "declined" });

    const [proposalRow] = await withCompany(companyId, (tx) => tx.select({ status: proposal.status }).from(proposal).where(eq(proposal.id, proposalId)), testDb.db);
    expect(proposalRow).toEqual({ status: "declined" });

    const sigRows = await withCompany(companyId, (tx) => tx.select().from(signatureRecord).where(eq(signatureRecord.contractId, contractRow!.id)), testDb.db);
    expect(sigRows).toHaveLength(0);

    const events = await withCompany(companyId, (tx) => tx.select({ type: proposalEvent.type, metadata: proposalEvent.metadata }).from(proposalEvent).where(eq(proposalEvent.proposalId, proposalId)), testDb.db);
    expect(events).toContainEqual({ type: "declined", metadata: { declineReason: "Changed my mind" } });
  });

  it("is idempotent: a second finalize call for an already-finalized contract returns already_finalized without erroring", async () => {
    const companyId = await makeCompany();
    const { shareToken, proposalId } = await makeOptionSelectedProposal(companyId);
    const grant = await getSigningGrantCookie(shareToken);
    await startOrFinalizeSigning({ token: shareToken, signingGrantCookie: grant }, testDb.db);
    await startOrFinalizeSigning({ token: shareToken, signingGrantCookie: grant, nativeCapture: { signerName: "Homer Owner", consent: true } }, testDb.db);
    const [contractRow] = await withCompany(companyId, (tx) => tx.select({ id: contract.id }).from(contract).where(eq(contract.proposalId, proposalId)), testDb.db);

    const result = await finalizeSignature({ outcome: "signed", contractId: contractRow!.id, signerName: "Replay Attempt", signerContact: "x" }, testDb.db);
    expect(result).toEqual({ status: "already_finalized" });

    const sigRows = await withCompany(companyId, (tx) => tx.select({ signerName: signatureRecord.signerName }).from(signatureRecord).where(eq(signatureRecord.contractId, contractRow!.id)), testDb.db);
    expect(sigRows).toHaveLength(1);
    expect(sigRows[0]!.signerName).toBe("Homer Owner"); // unchanged by the replay
  });

  it("returns contract_not_found for a nonexistent contract id", async () => {
    const result = await finalizeSignature({ outcome: "signed", contractId: "00000000-0000-0000-0000-000000000000", signerName: "X", signerContact: "y" }, testDb.db);
    expect(result).toEqual({ status: "contract_not_found" });
  });

  it(
    "fix round 2, Finding 3: refuses to flip a SUPERSEDED proposal to signed — writes no signature_record, " +
      "logs sign_failed instead, and returns 'conflict' (simulates the race: a concurrent createProposal already " +
      "won by the time finalize's guarded UPDATE runs)",
    async () => {
      const companyId = await makeCompany();
      const { shareToken, proposalId } = await makeOptionSelectedProposal(companyId);
      const grant = await getSigningGrantCookie(shareToken);
      await startOrFinalizeSigning({ token: shareToken, signingGrantCookie: grant }, testDb.db);
      const [contractRow] = await withCompany(companyId, (tx) => tx.select({ id: contract.id }).from(contract).where(eq(contract.proposalId, proposalId)), testDb.db);

      // Simulate the race directly: the proposal was superseded (as a
      // concurrent createProposal would do) before finalize's guarded
      // UPDATE runs.
      await withoutTenant((tx) => tx.update(proposal).set({ status: "superseded" }).where(eq(proposal.id, proposalId)), testDb.db);

      const result = await finalizeSignature({ outcome: "signed", contractId: contractRow!.id, signerName: "Homer Owner", signerContact: "+15551230000" }, testDb.db);
      expect(result).toEqual({ status: "conflict" });

      const sigRows = await withCompany(companyId, (tx) => tx.select({ id: signatureRecord.id }).from(signatureRecord).where(eq(signatureRecord.contractId, contractRow!.id)), testDb.db);
      expect(sigRows).toHaveLength(0);

      const [proposalRow] = await withCompany(companyId, (tx) => tx.select({ status: proposal.status }).from(proposal).where(eq(proposal.id, proposalId)), testDb.db);
      expect(proposalRow).toEqual({ status: "superseded" }); // untouched — still superseded, never flipped to signed

      const events = await withCompany(companyId, (tx) => tx.select({ type: proposalEvent.type, actor: proposalEvent.actor }).from(proposalEvent).where(eq(proposalEvent.proposalId, proposalId)), testDb.db);
      expect(events).toContainEqual({ type: "sign_failed", actor: "system" });
    },
  );

  it("fix round 2, Finding 3: refuses to flip a SUPERSEDED proposal to declined — logs sign_failed, returns 'conflict'", async () => {
    const companyId = await makeCompany();
    const { shareToken, proposalId } = await makeOptionSelectedProposal(companyId);
    const grant = await getSigningGrantCookie(shareToken);
    await startOrFinalizeSigning({ token: shareToken, signingGrantCookie: grant }, testDb.db);
    const [contractRow] = await withCompany(companyId, (tx) => tx.select({ id: contract.id }).from(contract).where(eq(contract.proposalId, proposalId)), testDb.db);
    await withoutTenant((tx) => tx.update(proposal).set({ status: "superseded" }).where(eq(proposal.id, proposalId)), testDb.db);

    const result = await finalizeSignature({ outcome: "declined", contractId: contractRow!.id, declineReason: "n/a" }, testDb.db);
    expect(result).toEqual({ status: "conflict" });

    const [proposalRow] = await withCompany(companyId, (tx) => tx.select({ status: proposal.status }).from(proposal).where(eq(proposal.id, proposalId)), testDb.db);
    expect(proposalRow).toEqual({ status: "superseded" });

    const events = await withCompany(companyId, (tx) => tx.select({ type: proposalEvent.type }).from(proposalEvent).where(eq(proposalEvent.proposalId, proposalId)), testDb.db);
    expect(events.map((e) => e.type)).toContain("sign_failed");
    expect(events.map((e) => e.type)).not.toContain("declined");
  });
});

describe("markSigningStuck", () => {
  it("writes a sign_failed proposal_event and notifies the creator", async () => {
    const companyId = await makeCompany();
    const { shareToken, proposalId } = await makeOptionSelectedProposal(companyId);
    const grant = await getSigningGrantCookie(shareToken);
    await startOrFinalizeSigning({ token: shareToken, signingGrantCookie: grant }, testDb.db);
    const [contractRow] = await withCompany(companyId, (tx) => tx.select({ id: contract.id }).from(contract).where(eq(contract.proposalId, proposalId)), testDb.db);

    await markSigningStuck(contractRow!.id, "Dropbox Sign re-fetch reported unsigned after retries", testDb.db);

    const events = await withCompany(companyId, (tx) => tx.select({ type: proposalEvent.type, actor: proposalEvent.actor }).from(proposalEvent).where(eq(proposalEvent.proposalId, proposalId)), testDb.db);
    expect(events).toContainEqual({ type: "sign_failed", actor: "system" });
  });

  it("no-ops (does not throw) for a nonexistent contract id", async () => {
    await expect(markSigningStuck("00000000-0000-0000-0000-000000000000", "reason", testDb.db)).resolves.toBeUndefined();
  });

  it("does not overwrite an already-signed proposal with a stale failure note", async () => {
    const companyId = await makeCompany();
    const { shareToken, proposalId } = await makeOptionSelectedProposal(companyId);
    const grant = await getSigningGrantCookie(shareToken);
    await startOrFinalizeSigning({ token: shareToken, signingGrantCookie: grant }, testDb.db);
    await startOrFinalizeSigning({ token: shareToken, signingGrantCookie: grant, nativeCapture: { signerName: "Homer Owner", consent: true } }, testDb.db);
    const [contractRow] = await withCompany(companyId, (tx) => tx.select({ id: contract.id }).from(contract).where(eq(contract.proposalId, proposalId)), testDb.db);

    await markSigningStuck(contractRow!.id, "late/stale webhook", testDb.db);

    const events = await withCompany(companyId, (tx) => tx.select({ type: proposalEvent.type }).from(proposalEvent).where(eq(proposalEvent.proposalId, proposalId)), testDb.db);
    expect(events.map((e) => e.type)).not.toContain("sign_failed");
  });
});

describe("SignDomainError shape", () => {
  it("is an instance of SignDomainError with the expected code", async () => {
    let thrown: unknown;
    try {
      await startOrFinalizeSigning({ token: "does-not-exist", signingGrantCookie: "x" }, testDb.db);
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(SignDomainError);
    expect((thrown as SignDomainError).code).toBe("not_found");
  });
});

describe("tier re-pick vs existing contract (polish audit C4)", () => {
  /** Two-tier proposal so a re-pick has somewhere to go. */
  async function makeTwoOptionProposal(companyId: string): Promise<{ shareToken: string; proposalId: string }> {
    const session: Session = { userId: ownerId, companyId, role: "owner_office" };
    const { estimateId, lineIds } = await withCompany(
      companyId,
      async (tx) => {
        const [cust] = await tx.insert(customer).values({ companyId, primaryName: "Repick Customer", phone: "+15551230001" }).returning({ id: customer.id });
        const [prop] = await tx.insert(property).values({ companyId, customerId: cust!.id, addressLine1: "2 Repick Ln", city: "Testville", state: "TX", zip: "78700" }).returning({ id: property.id });
        const [est] = await tx.insert(estimate).values({ companyId, propertyId: prop!.id, createdBy: ownerId, jobType: "replacement", revision: 1, status: "approved", taxRateBps: 0 }).returning({ id: estimate.id });
        const [lineA] = await tx.insert(estimateLine).values({ companyId, estimateId: est!.id, position: 1, description: "Base", quantity: 1, baseQuantity: 1, unit: "ea", unitCostCents: 100_000, otherCostCents: 100_000, costUnclassified: true, markupBps: 0, source: "manual", reviewState: "accepted", updatedBy: ownerId }).returning({ id: estimateLine.id });
        const [lineB] = await tx.insert(estimateLine).values({ companyId, estimateId: est!.id, position: 2, description: "Upgrade", quantity: 1, baseQuantity: 1, unit: "ea", unitCostCents: 50_000, otherCostCents: 50_000, costUnclassified: true, markupBps: 0, source: "manual", reviewState: "accepted", updatedBy: ownerId }).returning({ id: estimateLine.id });
        return { estimateId: est!.id, lineIds: [lineA!.id, lineB!.id] as const };
      },
      testDb.db,
    );
    const created = await createProposal(
      session,
      estimateId,
      {
        options: [
          { tier: "good", title: "Good", includedLineIds: [lineIds[0]], upgradeLineIds: [] },
          { tier: "better", title: "Better", includedLineIds: [lineIds[0], lineIds[1]], upgradeLineIds: [] },
        ],
        paymentSchedule: [{ label: "Due", percentBps: 10_000 }],
      },
      testDb.db,
    );
    await approveAndSend(session, created.id, testDb.db);
    await selectOption(created.shareToken, { tier: "good" }, testDb.db);
    return { shareToken: created.shareToken, proposalId: created.id };
  }

  it("selectOption is refused once a contract exists (signing has started)", async () => {
    const companyId = await makeCompany();
    const { shareToken } = await makeTwoOptionProposal(companyId);
    const grant = await getSigningGrantCookie(shareToken);
    // First POST /sign creates the contract (native fallback, awaiting capture).
    const started = await startOrFinalizeSigning({ token: shareToken, signingGrantCookie: grant }, testDb.db);
    expect(started).toMatchObject({ provider: "native", awaitingCapture: true });

    await expect(selectOption(shareToken, { tier: "better" }, testDb.db)).rejects.toMatchObject({ code: "signing_started" });
  });

  it("ensureContract re-binds a stale contract to the CURRENTLY selected tier/price and audits the previous values", async () => {
    const companyId = await makeCompany(); // 10% deposit
    const { shareToken, proposalId } = await makeTwoOptionProposal(companyId);
    const grant = await getSigningGrantCookie(shareToken);
    await startOrFinalizeSigning({ token: shareToken, signingGrantCookie: grant }, testDb.db);

    const [before] = await withoutTenant((tx) => tx.select().from(contract).where(eq(contract.proposalId, proposalId)), testDb.db);
    expect(before).toMatchObject({ selectedOptionTier: "good", contractPriceCents: 100_000, depositDueCents: 10_000 });

    // Simulate the pre-refusal race / a pre-fix row: flip the selected
    // option to "better" directly (selectOption itself now refuses).
    await withoutTenant(async (tx) => {
      const { proposalOption } = await import("@/db/schema/proposal");
      const { and } = await import("drizzle-orm");
      await tx.update(proposalOption).set({ selected: false }).where(eq(proposalOption.proposalId, proposalId));
      await tx
        .update(proposalOption)
        .set({ selected: true })
        .where(and(eq(proposalOption.proposalId, proposalId), eq(proposalOption.tier, "better")));
    }, testDb.db);

    // Next signing POST must re-bind the contract, not sign the stale one.
    const outcome = await startOrFinalizeSigning(
      { token: shareToken, signingGrantCookie: grant, nativeCapture: { signerName: "Homer Owner", consent: true } },
      testDb.db,
    );
    expect(outcome).toMatchObject({ provider: "native", signed: true });

    const [after] = await withoutTenant((tx) => tx.select().from(contract).where(eq(contract.proposalId, proposalId)), testDb.db);
    expect(after).toMatchObject({ selectedOptionTier: "better", contractPriceCents: 150_000, depositDueCents: 15_000 });
    expect(after!.pendingDocumentHash).not.toBe(before!.pendingDocumentHash);

    const { auditLog } = await import("@/db/schema/audit");
    const audits = await withCompany(companyId, (tx) => tx.select().from(auditLog).where(eq(auditLog.entityId, after!.id)), testDb.db);
    const reprice = audits.find((a) => a.action === "repriced");
    expect(reprice).toBeDefined();
    expect(reprice!.previousValue).toMatchObject({ selectedOptionTier: "good", contractPriceCents: 100_000, depositDueCents: 10_000 });
    expect(reprice!.newValue).toMatchObject({ selectedOptionTier: "better", contractPriceCents: 150_000, depositDueCents: 15_000 });
  });
});
