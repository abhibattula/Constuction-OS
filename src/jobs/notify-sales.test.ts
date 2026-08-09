/**
 * Consolidated sales-notification subscription point (T056), on real
 * Postgres (pglite, zero env vars): recipient resolution (the estimate's
 * creator), the write, and per-(proposal, kind) dedupe — a second call for
 * the SAME proposal + kind is a no-op, a different kind or a different
 * proposal is not.
 */
import { and, eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { company } from "@/db/schema/company";
import { customer } from "@/db/schema/customer";
import { estimate } from "@/db/schema/estimate";
import { notification } from "@/db/schema/notification";
import { proposal } from "@/db/schema/proposal";
import { property } from "@/db/schema/property";
import { appUser } from "@/db/schema/user";
import { withCompany, withoutTenant } from "@/db/tenancy";
import { createTestDb, type TestDb } from "@/test/db";
import { notifySalesOnProposalEvent, SALES_NOTIFICATION_KINDS } from "./notify-sales";

let testDb: TestDb;
let companyId: string;
let creatorId: string;

async function makeProposal(): Promise<string> {
  return withCompany(
    companyId,
    async (tx) => {
      const [cust] = await tx.insert(customer).values({ companyId, primaryName: "Notify Sales Customer" }).returning({ id: customer.id });
      const [prop] = await tx.insert(property).values({ companyId, customerId: cust!.id, addressLine1: "1 Notify Ln", city: "Testville", state: "TX", zip: "78700" }).returning({ id: property.id });
      const [est] = await tx.insert(estimate).values({ companyId, propertyId: prop!.id, createdBy: creatorId, jobType: "replacement", revision: 1, status: "approved", taxRateBps: 0 }).returning({ id: estimate.id });
      const [prop2] = await tx
        .insert(proposal)
        .values({ companyId, estimateId: est!.id, shareToken: `tok-${Math.random().toString(36).slice(2, 12)}`, termsSnapshot: "Terms.", paymentSchedule: [] })
        .returning({ id: proposal.id });
      return prop2!.id;
    },
    testDb.db,
  );
}

beforeAll(async () => {
  testDb = await createTestDb();
  companyId = await withoutTenant(async (tx) => {
    const [row] = await tx.insert(company).values({ name: "Notify Sales Co", slug: "notify-sales-co" }).returning({ id: company.id });
    return row!.id;
  }, testDb.db);
  creatorId = await withCompany(
    companyId,
    async (tx) => {
      const [owner] = await tx.insert(appUser).values({ companyId, email: "creator@notify-sales.test", name: "Creator", role: "owner_office" }).returning({ id: appUser.id });
      return owner!.id;
    },
    testDb.db,
  );
}, 60_000);

afterAll(async () => {
  await testDb.close();
});

describe("notifySalesOnProposalEvent", () => {
  it("notifies the estimate's creator with the proposal deep link", async () => {
    const proposalId = await makeProposal();
    const wrote = await withCompany(
      companyId,
      (tx) => notifySalesOnProposalEvent(tx, { companyId, proposalId, kind: SALES_NOTIFICATION_KINDS.signed, title: "Proposal signed", body: "Signed." }),
      testDb.db,
    );
    expect(wrote).toBe(true);

    const rows = await withCompany(companyId, (tx) => tx.select().from(notification).where(eq(notification.userId, creatorId)), testDb.db);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ kind: "proposal_signed", title: "Proposal signed", href: `/proposals/${proposalId}` });
  });

  it("dedupes a second call for the SAME proposal + kind", async () => {
    const proposalId = await makeProposal();
    await withCompany(companyId, (tx) => notifySalesOnProposalEvent(tx, { companyId, proposalId, kind: SALES_NOTIFICATION_KINDS.depositPaid, title: "Deposit paid", body: "Paid." }), testDb.db);
    const secondWrote = await withCompany(companyId, (tx) => notifySalesOnProposalEvent(tx, { companyId, proposalId, kind: SALES_NOTIFICATION_KINDS.depositPaid, title: "Deposit paid", body: "Paid again?" }), testDb.db);
    expect(secondWrote).toBe(false);

    const rows = await withCompany(companyId, (tx) => tx.select({ id: notification.id }).from(notification).where(and(eq(notification.userId, creatorId), eq(notification.href, `/proposals/${proposalId}`))), testDb.db);
    expect(rows).toHaveLength(1);
  });

  it("does NOT dedupe a different kind on the same proposal (signed, then separately deposit_paid)", async () => {
    const proposalId = await makeProposal();
    await withCompany(companyId, (tx) => notifySalesOnProposalEvent(tx, { companyId, proposalId, kind: SALES_NOTIFICATION_KINDS.signed, title: "Proposal signed", body: "Signed." }), testDb.db);
    const secondWrote = await withCompany(companyId, (tx) => notifySalesOnProposalEvent(tx, { companyId, proposalId, kind: SALES_NOTIFICATION_KINDS.depositPaid, title: "Deposit paid", body: "Paid." }), testDb.db);
    expect(secondWrote).toBe(true);

    const rows = await withCompany(companyId, (tx) => tx.select({ kind: notification.kind }).from(notification).where(and(eq(notification.userId, creatorId), eq(notification.href, `/proposals/${proposalId}`))), testDb.db);
    expect(rows.map((r) => r.kind).sort()).toEqual(["deposit_paid", "proposal_signed"]);
  });

  it("does NOT dedupe the same kind across two DIFFERENT proposals", async () => {
    const proposalId1 = await makeProposal();
    const proposalId2 = await makeProposal();
    await withCompany(companyId, (tx) => notifySalesOnProposalEvent(tx, { companyId, proposalId: proposalId1, kind: SALES_NOTIFICATION_KINDS.paymentFailed, title: "Payment failed", body: "Failed." }), testDb.db);
    const secondWrote = await withCompany(companyId, (tx) => notifySalesOnProposalEvent(tx, { companyId, proposalId: proposalId2, kind: SALES_NOTIFICATION_KINDS.paymentFailed, title: "Payment failed", body: "Failed." }), testDb.db);
    expect(secondWrote).toBe(true);
  });

  it("is a no-op (returns false, does not throw) for a nonexistent proposal", async () => {
    const wrote = await withCompany(
      companyId,
      (tx) => notifySalesOnProposalEvent(tx, { companyId, proposalId: "00000000-0000-0000-0000-000000000000", kind: SALES_NOTIFICATION_KINDS.signed, title: "x", body: "y" }),
      testDb.db,
    );
    expect(wrote).toBe(false);
  });
});
