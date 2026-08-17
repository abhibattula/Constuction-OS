/**
 * Config-gated Dropbox Sign embedded-provider wiring (T049), isolated from
 * sign.test.ts's real-zero-env native-fallback coverage: `@/lib/env` and
 * `@/integrations/sign` are mocked here so this file can prove (a) the
 * safety fallback — `hasIntegration("dropboxSign")` alone is NOT enough;
 * `contract.document_url` must also be set, since nothing in this codebase
 * populates it yet (see src/modules/contract/sign.ts's
 * `embeddedPathAvailable` docstring) — and (b) the embedded branch's own
 * wiring (store `sign_provider_ref`, return the embed url) once that
 * prerequisite IS met, without ever hitting a live Dropbox Sign account.
 */
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const { mockHasIntegration, createEmbeddedSignatureRequestMock, getEmbeddedSignUrlMock } = vi.hoisted(() => ({
  mockHasIntegration: vi.fn((name: string) => name === "dropboxSign"),
  createEmbeddedSignatureRequestMock: vi.fn(),
  getEmbeddedSignUrlMock: vi.fn(),
}));

vi.mock("@/lib/env", () => ({
  env: { DROPBOX_SIGN_CLIENT_ID: "test-client-id" },
  hasIntegration: mockHasIntegration,
}));
vi.mock("@/integrations/sign", () => ({
  createEmbeddedSignatureRequest: createEmbeddedSignatureRequestMock,
  getEmbeddedSignUrl: getEmbeddedSignUrlMock,
}));

import { company } from "@/db/schema/company";
import { contract } from "@/db/schema/contract";
import { customer } from "@/db/schema/customer";
import { estimate, estimateLine } from "@/db/schema/estimate";
import { property } from "@/db/schema/property";
import { appUser } from "@/db/schema/user";
import { withCompany, withoutTenant } from "@/db/tenancy";
import type { Session } from "@/lib/auth";
import { issueSigningGrant } from "@/modules/contract/otp";
import { createProposal } from "@/modules/proposal";
import { approveAndSend } from "@/modules/proposal/send";
import { selectOption } from "@/modules/proposal/share-actions";
import { createTestDb, type TestDb } from "@/test/db";
import { startOrFinalizeSigning } from "./sign";

let testDb: TestDb;
let ownerId: string;

async function makeCompany(): Promise<string> {
  return withoutTenant(async (tx) => {
    const [row] = await tx
      .insert(company)
      .values({
        name: "Embedded Sign Test Co",
        slug: `embedded-sign-test-co-${Math.random().toString(36).slice(2, 10)}`,
        termsText: "Standard terms.",
        proposalExpiryDays: 30,
        depositType: "percent",
        depositValue: 1000,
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
      const [cust] = await tx.insert(customer).values({ companyId, primaryName: "Embedded Customer", email: "embedded-homeowner@example.test" }).returning({ id: customer.id });
      const [prop] = await tx.insert(property).values({ companyId, customerId: cust!.id, addressLine1: "1 Embedded Ln", city: "Testville", state: "TX", zip: "78700" }).returning({ id: property.id });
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

beforeAll(async () => {
  testDb = await createTestDb();
  const bootstrapCompanyId = await withoutTenant(async (tx) => {
    const [row] = await tx.insert(company).values({ name: "Embedded Bootstrap Co", slug: "embedded-sign-bootstrap-co" }).returning({ id: company.id });
    return row!.id;
  }, testDb.db);
  ownerId = await withCompany(
    bootstrapCompanyId,
    async (tx) => {
      const [owner] = await tx.insert(appUser).values({ companyId: bootstrapCompanyId, email: "owner@embedded-sign-bootstrap.test", name: "Owner", role: "owner_office" }).returning({ id: appUser.id });
      return owner!.id;
    },
    testDb.db,
  );
});

afterAll(async () => {
  await testDb.close();
});

beforeEach(() => {
  createEmbeddedSignatureRequestMock.mockReset();
  getEmbeddedSignUrlMock.mockReset();
});

describe("embeddedPathAvailable fallback safety", () => {
  it("still takes the NATIVE path when dropboxSign 'looks' configured but contract.document_url is unset", async () => {
    const companyId = await makeCompany();
    const { shareToken, proposalId } = await makeOptionSelectedProposal(companyId);
    const grant = issueSigningGrant(proposalId, "stub");

    const result = await startOrFinalizeSigning({ token: shareToken, signingGrantCookie: grant }, testDb.db);
    expect(result).toMatchObject({ provider: "native", awaitingCapture: true });
    expect(createEmbeddedSignatureRequestMock).not.toHaveBeenCalled();
  });
});

describe("embedded provider wiring (document_url present)", () => {
  it("creates the embedded signature request, stores sign_provider_ref, and returns the embed url", async () => {
    const companyId = await makeCompany();
    const { shareToken, proposalId } = await makeOptionSelectedProposal(companyId);
    const grant = issueSigningGrant(proposalId, "stub");

    // Create the contract row first (native path, since document_url isn't set yet).
    await startOrFinalizeSigning({ token: shareToken, signingGrantCookie: grant }, testDb.db);
    await withoutTenant((tx) => tx.update(contract).set({ documentUrl: "https://r2.example.test/proposals/doc.pdf" }).where(eq(contract.proposalId, proposalId)), testDb.db);

    createEmbeddedSignatureRequestMock.mockResolvedValue({ signatureRequestId: "sr_123", signatureId: "sig_123" });
    getEmbeddedSignUrlMock.mockResolvedValue({ signUrl: "https://embed.hellosign.com/x", expiresAt: 12345 });

    const result = await startOrFinalizeSigning({ token: shareToken, signingGrantCookie: grant }, testDb.db);
    expect(result).toEqual({ provider: "embedded", contractId: expect.any(String), embedUrl: "https://embed.hellosign.com/x", clientId: "test-client-id" });

    expect(createEmbeddedSignatureRequestMock).toHaveBeenCalledWith(
      expect.objectContaining({ documentUrl: "https://r2.example.test/proposals/doc.pdf", signerEmail: "embedded-homeowner@example.test" }),
    );

    const [contractRow] = await withCompany(companyId, (tx) => tx.select({ signProviderRef: contract.signProviderRef }).from(contract).where(eq(contract.proposalId, proposalId)), testDb.db);
    expect(contractRow).toEqual({ signProviderRef: "sr_123" });
  });

  it("a repeat call once sign_provider_ref is set reports awaitingCapture without calling Dropbox Sign again", async () => {
    const companyId = await makeCompany();
    const { shareToken, proposalId } = await makeOptionSelectedProposal(companyId);
    const grant = issueSigningGrant(proposalId, "stub");
    await startOrFinalizeSigning({ token: shareToken, signingGrantCookie: grant }, testDb.db);
    await withoutTenant((tx) => tx.update(contract).set({ documentUrl: "https://r2.example.test/doc.pdf", signProviderRef: "sr_existing" }).where(eq(contract.proposalId, proposalId)), testDb.db);

    const result = await startOrFinalizeSigning({ token: shareToken, signingGrantCookie: grant }, testDb.db);
    expect(result).toEqual({ provider: "embedded", contractId: expect.any(String), awaitingCapture: true });
    expect(createEmbeddedSignatureRequestMock).not.toHaveBeenCalled();
  });
});
