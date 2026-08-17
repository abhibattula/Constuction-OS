/**
 * Dropbox Sign webhook finalize job (T049), on real Postgres (pglite, zero
 * env vars), with src/integrations/sign.ts's `getSignatureRequestState`
 * MOCKED (no live Dropbox Sign account). Proves: the job re-fetches CURRENT
 * state rather than trusting the callback body (src/integrations/
 * webhook-verify.ts's `verifySignSignature` docstring), routes
 * signed/declined outcomes through the SAME `finalizeSignature` function
 * the native-fallback path uses, and the TWO distinct "stuck" triggers
 * events.md's failure-mode contract calls for: an inconsistent re-fetch
 * result (marked stuck immediately, no retry) and a re-fetch that THROWS
 * (propagates so Inngest's own retries apply — not caught inside
 * `runSigningFinalize`).
 */
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const { getSignatureRequestStateMock } = vi.hoisted(() => ({ getSignatureRequestStateMock: vi.fn() }));
vi.mock("@/integrations/sign", () => ({ getSignatureRequestState: getSignatureRequestStateMock }));

import { company } from "@/db/schema/company";
import { contract, signatureRecord } from "@/db/schema/contract";
import { customer } from "@/db/schema/customer";
import { estimate, estimateLine } from "@/db/schema/estimate";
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
import { runSigningFinalize } from "./signing";

let testDb: TestDb;
let ownerId: string;

async function makeCompany(): Promise<string> {
  return withoutTenant(async (tx) => {
    const [row] = await tx
      .insert(company)
      .values({
        name: "Signing Job Test Co",
        slug: `signing-job-test-co-${Math.random().toString(36).slice(2, 10)}`,
        termsText: "Standard terms.",
        proposalExpiryDays: 30,
        signVerificationMode: "stub",
        depositType: "percent",
        depositValue: 1000,
      })
      .returning({ id: company.id });
    return row!.id;
  }, testDb.db);
}

/** A contract in the `option_selected` -> contract-created (pre-signature) state, with `sign_provider_ref` set as if the embedded Dropbox Sign path had initiated it. */
async function makeInitiatedContract(companyId: string, signatureRequestId: string): Promise<{ contractId: string; proposalId: string }> {
  const session: Session = { userId: ownerId, companyId, role: "owner_office" };
  const { estimateId, lineId } = await withCompany(
    companyId,
    async (tx) => {
      const [cust] = await tx.insert(customer).values({ companyId, primaryName: "Signing Job Customer" }).returning({ id: customer.id });
      const [prop] = await tx.insert(property).values({ companyId, customerId: cust!.id, addressLine1: "1 Signing Job Ln", city: "Testville", state: "TX", zip: "78700" }).returning({ id: property.id });
      const [est] = await tx.insert(estimate).values({ companyId, propertyId: prop!.id, createdBy: ownerId, jobType: "replacement", revision: 1, status: "approved", taxRateBps: 0 }).returning({ id: estimate.id });
      const [line] = await tx.insert(estimateLine).values({ companyId, estimateId: est!.id, position: 1, description: "Line", quantity: 1, baseQuantity: 1, unit: "ea", unitCostCents: 100_000, otherCostCents: 100_000, costUnclassified: true, markupBps: 0, source: "manual", reviewState: "accepted", updatedBy: ownerId }).returning({ id: estimateLine.id });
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

  const [contractRow] = await withoutTenant((tx) => tx.select({ id: contract.id }).from(contract).where(eq(contract.proposalId, created.id)), testDb.db);
  await withoutTenant((tx) => tx.update(contract).set({ signProviderRef: signatureRequestId }).where(eq(contract.id, contractRow!.id)), testDb.db);

  return { contractId: contractRow!.id, proposalId: created.id };
}

/** Persists a realistic Dropbox Sign callback payload as an already-ingested webhook_events row (mirrors src/app/api/webhooks/sign/route.ts's intake) and returns its id. */
async function makeWebhookEvent(eventType: string, signatureRequestId: string): Promise<string> {
  const payload = {
    event: { event_type: eventType, event_time: "1700000000", event_hash: "irrelevant-for-this-job" },
    signature_request: { signature_request_id: signatureRequestId },
  };
  const { id } = await ingestWebhookEvent({ source: "sign", eventId: `${signatureRequestId}:${eventType}`, payload, signatureValid: true }, testDb.db);
  return id;
}

beforeAll(async () => {
  testDb = await createTestDb();
  const bootstrapCompanyId = await withoutTenant(async (tx) => {
    const [row] = await tx.insert(company).values({ name: "Signing Job Bootstrap Co", slug: "signing-job-bootstrap-co" }).returning({ id: company.id });
    return row!.id;
  }, testDb.db);
  ownerId = await withCompany(
    bootstrapCompanyId,
    async (tx) => {
      const [owner] = await tx.insert(appUser).values({ companyId: bootstrapCompanyId, email: "owner@signing-job-bootstrap.test", name: "Owner", role: "owner_office" }).returning({ id: appUser.id });
      return owner!.id;
    },
    testDb.db,
  );
});

afterAll(async () => {
  await testDb.close();
});

beforeEach(() => {
  getSignatureRequestStateMock.mockReset();
});

describe("runSigningFinalize — not actionable", () => {
  it("skips a nonexistent webhook_events id", async () => {
    const result = await runSigningFinalize({ webhookEventId: "00000000-0000-0000-0000-000000000000" }, testDb.db);
    expect(result).toEqual({ status: "skipped-not-actionable" });
    expect(getSignatureRequestStateMock).not.toHaveBeenCalled();
  });

  it("skips an event type this app doesn't finalize on", async () => {
    const webhookEventId = await makeWebhookEvent("signature_request_viewed", "sr_irrelevant");
    const result = await runSigningFinalize({ webhookEventId }, testDb.db);
    expect(result).toEqual({ status: "skipped-not-actionable" });
    expect(getSignatureRequestStateMock).not.toHaveBeenCalled();
  });

  it("skips a signature request with no matching contract", async () => {
    const webhookEventId = await makeWebhookEvent("signature_request_signed", "sr_no_matching_contract");
    const result = await runSigningFinalize({ webhookEventId }, testDb.db);
    expect(result).toEqual({ status: "skipped-not-actionable" });
    expect(getSignatureRequestStateMock).not.toHaveBeenCalled();
  });
});

describe("runSigningFinalize — signed", () => {
  it("re-fetches state, finalizes through the shared finalizeSignature function, and returns signed", async () => {
    const companyId = await makeCompany();
    const { contractId, proposalId } = await makeInitiatedContract(companyId, "sr_signed_1");
    const webhookEventId = await makeWebhookEvent("signature_request_signed", "sr_signed_1");

    getSignatureRequestStateMock.mockResolvedValue({
      status: "signed",
      signedAt: new Date("2026-06-01T00:00:00Z"),
      declineReason: null,
      signer: { name: "Homer Owner", email: "homer@example.test" },
    });

    const result = await runSigningFinalize({ webhookEventId }, testDb.db);
    expect(result).toEqual({ status: "signed" });
    expect(getSignatureRequestStateMock).toHaveBeenCalledWith("sr_signed_1");

    const [proposalRow] = await withCompany(companyId, (tx) => tx.select({ status: proposal.status }).from(proposal).where(eq(proposal.id, proposalId)), testDb.db);
    expect(proposalRow).toEqual({ status: "signed" });

    const [sig] = await withCompany(companyId, (tx) => tx.select({ signerName: signatureRecord.signerName, signerContact: signatureRecord.signerContact, providerAuditRef: signatureRecord.providerAuditRef }).from(signatureRecord).where(eq(signatureRecord.contractId, contractId)), testDb.db);
    expect(sig).toEqual({ signerName: "Homer Owner", signerContact: "homer@example.test", providerAuditRef: "sr_signed_1" });
  });

  it("is idempotent: a retried webhook delivery for an already-finalized contract does not error or double-write", async () => {
    const companyId = await makeCompany();
    const { contractId } = await makeInitiatedContract(companyId, "sr_signed_2");
    const webhookEventId = await makeWebhookEvent("signature_request_signed", "sr_signed_2");
    getSignatureRequestStateMock.mockResolvedValue({ status: "signed", signedAt: new Date(), declineReason: null, signer: { name: "Homer Owner", email: "homer@example.test" } });
    await runSigningFinalize({ webhookEventId }, testDb.db);

    const result = await runSigningFinalize({ webhookEventId }, testDb.db);
    expect(result).toEqual({ status: "already_finalized" });

    const sigs = await withCompany(companyId, (tx) => tx.select({ id: signatureRecord.id }).from(signatureRecord).where(eq(signatureRecord.contractId, contractId)), testDb.db);
    expect(sigs).toHaveLength(1);
  });
});

describe("runSigningFinalize — declined", () => {
  it("re-fetches state and finalizes as declined", async () => {
    const companyId = await makeCompany();
    const { proposalId } = await makeInitiatedContract(companyId, "sr_declined_1");
    const webhookEventId = await makeWebhookEvent("signature_request_declined", "sr_declined_1");

    getSignatureRequestStateMock.mockResolvedValue({ status: "declined", signedAt: null, declineReason: "Changed my mind", signer: null });

    const result = await runSigningFinalize({ webhookEventId }, testDb.db);
    expect(result).toEqual({ status: "declined" });

    const [proposalRow] = await withCompany(companyId, (tx) => tx.select({ status: proposal.status }).from(proposal).where(eq(proposal.id, proposalId)), testDb.db);
    expect(proposalRow).toEqual({ status: "declined" });
  });
});

describe("runSigningFinalize — stuck (re-fetch reports pending after a signed/declined callback)", () => {
  it("marks stuck immediately (no retry) and logs sign_failed", async () => {
    const companyId = await makeCompany();
    const { proposalId } = await makeInitiatedContract(companyId, "sr_pending_1");
    const webhookEventId = await makeWebhookEvent("signature_request_signed", "sr_pending_1");

    getSignatureRequestStateMock.mockResolvedValue({ status: "pending", signedAt: null, declineReason: null, signer: null });

    const result = await runSigningFinalize({ webhookEventId }, testDb.db);
    expect(result.status).toBe("stuck");

    const events = await withCompany(companyId, (tx) => tx.select({ type: proposalEvent.type, actor: proposalEvent.actor }).from(proposalEvent).where(eq(proposalEvent.proposalId, proposalId)), testDb.db);
    expect(events).toContainEqual({ type: "sign_failed", actor: "system" });

    // Still option_selected — NOT resolved as signed/declined.
    const [proposalRow] = await withCompany(companyId, (tx) => tx.select({ status: proposal.status }).from(proposal).where(eq(proposal.id, proposalId)), testDb.db);
    expect(proposalRow).toEqual({ status: "option_selected" });
  });
});

describe("runSigningFinalize — transient API failure propagates (Inngest retries, not caught here)", () => {
  it("rethrows when getSignatureRequestState throws, without writing anything", async () => {
    const companyId = await makeCompany();
    const { proposalId } = await makeInitiatedContract(companyId, "sr_transient_1");
    const webhookEventId = await makeWebhookEvent("signature_request_signed", "sr_transient_1");

    getSignatureRequestStateMock.mockRejectedValue(new Error("Dropbox Sign responded 503"));

    await expect(runSigningFinalize({ webhookEventId }, testDb.db)).rejects.toThrow("Dropbox Sign responded 503");

    const events = await withCompany(companyId, (tx) => tx.select({ type: proposalEvent.type }).from(proposalEvent).where(eq(proposalEvent.proposalId, proposalId)), testDb.db);
    expect(events.map((e) => e.type)).not.toContain("sign_failed");
  });
});
