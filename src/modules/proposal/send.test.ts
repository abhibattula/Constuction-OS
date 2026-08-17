/**
 * FR-016 (T042, group-I-brief.md): "no proposal reaches a homeowner without
 * an explicit human approve action recording approved_by." `approveAndSend`
 * is the ONLY code path under test here that is ever allowed to touch
 * `approved_by`/`sent_at`/`status='sent'` — on real Postgres (pglite, zero
 * env vars).
 */
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const { trackFunnelEventMock } = vi.hoisted(() => ({ trackFunnelEventMock: vi.fn() }));
vi.mock("@/lib/observability", () => ({ trackFunnelEvent: trackFunnelEventMock, captureError: vi.fn() }));

import { company } from "@/db/schema/company";
import { customer } from "@/db/schema/customer";
import { estimate, estimateLine } from "@/db/schema/estimate";
import { notification } from "@/db/schema/notification";
import { proposal, proposalEvent } from "@/db/schema/proposal";
import { property } from "@/db/schema/property";
import { appUser } from "@/db/schema/user";
import { withCompany, withoutTenant } from "@/db/tenancy";
import type { Session } from "@/lib/auth";
import { createTestDb, type TestDb } from "@/test/db";
import { createProposal, ProposalDomainError } from "./index";
import { approveAndSend } from "./send";

let testDb: TestDb;
let companyId: string;
let ownerId: string;
let salesId: string;
let propertyId: string;

async function ownerSession(): Promise<Session> {
  return { userId: ownerId, companyId, role: "owner_office" };
}
async function salesSession(): Promise<Session> {
  return { userId: salesId, companyId, role: "sales" };
}

async function createDraftProposal(session: Session): Promise<{ proposalId: string; shareToken: string }> {
  const { estimateId, lineId } = await withCompany(
    companyId,
    async (tx) => {
      const [est] = await tx
        .insert(estimate)
        .values({ companyId, propertyId, createdBy: session.userId, jobType: "replacement", revision: 1, status: "approved", taxRateBps: 0 })
        .returning({ id: estimate.id });
      const [line] = await tx
        .insert(estimateLine)
        .values({
          companyId,
          estimateId: est!.id,
          position: 1,
          description: "Line",
          quantity: 1,
          baseQuantity: 1,
          unit: "ea",
          unitCostCents: 50_000,
          otherCostCents: 50_000,
          costUnclassified: true,
          markupBps: 0,
          source: "manual",
          reviewState: "accepted",
          updatedBy: session.userId,
        })
        .returning({ id: estimateLine.id });
      return { estimateId: est!.id, lineId: line!.id };
    },
    testDb.db,
  );
  const created = await createProposal(
    session,
    estimateId,
    { options: [{ tier: "good", title: "Good", includedLineIds: [lineId], upgradeLineIds: [] }], paymentSchedule: [{ label: "Due", percentBps: 10_000 }] },
    testDb.db,
  );
  return { proposalId: created.id, shareToken: created.shareToken };
}

beforeAll(async () => {
  testDb = await createTestDb();

  companyId = await withoutTenant(async (tx) => {
    const [row] = await tx
      .insert(company)
      .values({ name: "Send Test Co", slug: "send-test-co", termsText: "Terms.", proposalExpiryDays: 21 })
      .returning({ id: company.id });
    return row!.id;
  }, testDb.db);

  const setup = await withCompany(
    companyId,
    async (tx) => {
      const [owner] = await tx.insert(appUser).values({ companyId, email: "owner@send-test.co", name: "Owner", role: "owner_office" }).returning({ id: appUser.id });
      const [sales] = await tx.insert(appUser).values({ companyId, email: "sales@send-test.co", name: "Sales", role: "sales" }).returning({ id: appUser.id });
      const [cust] = await tx.insert(customer).values({ companyId, primaryName: "Send Test Customer" }).returning({ id: customer.id });
      const [prop] = await tx.insert(property).values({ companyId, customerId: cust!.id, addressLine1: "1 Send Ln", city: "Testville", state: "TX", zip: "78700" }).returning({ id: property.id });
      return { ownerId: owner!.id, salesId: sales!.id, propertyId: prop!.id };
    },
    testDb.db,
  );
  ownerId = setup.ownerId;
  salesId = setup.salesId;
  propertyId = setup.propertyId;
});

afterAll(async () => {
  await testDb.close();
});

beforeEach(() => {
  vi.clearAllMocks();
});

describe("approveAndSend (FR-016)", () => {
  it("sets approved_by/sent_at/status='sent'/expires_at, writes a 'sent' proposal_event, tracks the funnel finish, notifies the estimate's creator, and returns the share URL", async () => {
    const session = await ownerSession();
    const { proposalId, shareToken } = await createDraftProposal(session);

    const before = await withCompany(companyId, (tx) => tx.select().from(proposal).where(eq(proposal.id, proposalId)), testDb.db);
    expect(before[0]).toMatchObject({ approvedBy: null, sentAt: null, status: "draft" });

    const beforeTs = Date.now();
    const result = await approveAndSend(session, proposalId, testDb.db);
    expect(result.shareUrl).toBe(`/share/${shareToken}`);

    const [after] = await withCompany(companyId, (tx) => tx.select().from(proposal).where(eq(proposal.id, proposalId)), testDb.db);
    expect(after).toMatchObject({ approvedBy: ownerId, status: "sent" });
    expect(after!.sentAt).not.toBeNull();
    expect(after!.expiresAt).not.toBeNull();
    // proposal_expiry_days = 21 on this company.
    const expectedExpiryMs = beforeTs + 21 * 24 * 60 * 60 * 1000;
    expect(Math.abs(after!.expiresAt!.getTime() - expectedExpiryMs)).toBeLessThan(60_000);

    const events = await withCompany(companyId, (tx) => tx.select().from(proposalEvent).where(eq(proposalEvent.proposalId, proposalId)), testDb.db);
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ type: "sent", actor: `user:${ownerId}` });

    expect(trackFunnelEventMock).toHaveBeenCalledWith("sc001_address_to_proposal", "finish", expect.objectContaining({ proposalId }), ownerId);

    const notifications = await withCompany(companyId, (tx) => tx.select().from(notification).where(eq(notification.userId, ownerId)), testDb.db);
    expect(notifications.some((n) => n.kind === "proposal_sent")).toBe(true);
  });

  it("refuses to send twice (already_sent) — the second call changes nothing", async () => {
    const session = await ownerSession();
    const { proposalId } = await createDraftProposal(session);
    await approveAndSend(session, proposalId, testDb.db);

    const [afterFirst] = await withCompany(companyId, (tx) => tx.select().from(proposal).where(eq(proposal.id, proposalId)), testDb.db);

    await expect(approveAndSend(session, proposalId, testDb.db)).rejects.toMatchObject({ code: "already_sent" });

    const [afterSecondAttempt] = await withCompany(companyId, (tx) => tx.select().from(proposal).where(eq(proposal.id, proposalId)), testDb.db);
    expect(afterSecondAttempt).toEqual(afterFirst);

    const events = await withCompany(companyId, (tx) => tx.select().from(proposalEvent).where(eq(proposalEvent.proposalId, proposalId)), testDb.db);
    expect(events).toHaveLength(1); // still just the one 'sent' event from the first call
  });

  it("a sales session cannot approve-and-send a proposal on an estimate they did not create (FR-021 + FR-016 compose: not_found, not forbidden)", async () => {
    const { proposalId } = await createDraftProposal(await ownerSession());

    await expect(approveAndSend(await salesSession(), proposalId, testDb.db)).rejects.toMatchObject({ code: "not_found" });

    const [row] = await withCompany(companyId, (tx) => tx.select().from(proposal).where(eq(proposal.id, proposalId)), testDb.db);
    expect(row).toMatchObject({ status: "draft", approvedBy: null });
  });

  it("the estimate's own sales creator (not owner_office) CAN approve-and-send their own proposal", async () => {
    const session = await salesSession();
    const { proposalId } = await createDraftProposal(session);

    const result = await approveAndSend(session, proposalId, testDb.db);
    expect(result.shareUrl).toMatch(/^\/share\//);

    const [row] = await withCompany(companyId, (tx) => tx.select().from(proposal).where(eq(proposal.id, proposalId)), testDb.db);
    expect(row).toMatchObject({ approvedBy: salesId, status: "sent" });
  });

  it("rejects a nonexistent proposal id the same way as an inaccessible one (not_found)", async () => {
    await expect(approveAndSend(await ownerSession(), "00000000-0000-4000-8000-000000000000", testDb.db)).rejects.toBeInstanceOf(ProposalDomainError);
  });
});
