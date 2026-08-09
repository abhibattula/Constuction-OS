/**
 * Proposal expiry cron (T090), on real Postgres (pglite, zero env vars):
 * the "expiring soon" notify sweep (3-day window, one-time dedupe flag)
 * and the "mark expired" sweep (guarded UPDATE, `expired` proposal_event),
 * run as their directly-testable core functions (no Inngest wrapper).
 */
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { company } from "@/db/schema/company";
import { customer } from "@/db/schema/customer";
import { estimate } from "@/db/schema/estimate";
import { notification } from "@/db/schema/notification";
import { proposal, proposalEvent, type ProposalStatus } from "@/db/schema/proposal";
import { property } from "@/db/schema/property";
import { appUser } from "@/db/schema/user";
import { withCompany, withoutTenant } from "@/db/tenancy";
import { createTestDb, type TestDb } from "@/test/db";
import { runExpireProposals, runNotifyExpiringSoon } from "./proposal-expiry";

let testDb: TestDb;
let companyId: string;
let ownerId: string;
let propertyId: string;

const DAY_MS = 24 * 60 * 60 * 1000;
const NOW = new Date("2026-06-15T12:00:00Z");

async function makeProposal(opts: { status: ProposalStatus; expiresAt: Date | null; expiringSoonNotifiedAt?: Date | null }): Promise<string> {
  return withCompany(
    companyId,
    async (tx) => {
      const [est] = await tx.insert(estimate).values({ companyId, propertyId, createdBy: ownerId, jobType: "replacement", revision: 1, status: "approved", taxRateBps: 0 }).returning({ id: estimate.id });
      const [row] = await tx
        .insert(proposal)
        .values({
          companyId,
          estimateId: est!.id,
          version: 1,
          status: opts.status,
          shareToken: `expiry-token-${Math.random().toString(36).slice(2)}`,
          termsSnapshot: "t",
          paymentSchedule: [],
          expiresAt: opts.expiresAt,
          expiringSoonNotifiedAt: opts.expiringSoonNotifiedAt ?? null,
        })
        .returning({ id: proposal.id });
      return row!.id;
    },
    testDb.db,
  );
}

beforeAll(async () => {
  testDb = await createTestDb();
  companyId = await withoutTenant(async (tx) => {
    const [row] = await tx.insert(company).values({ name: "Expiry Test Co", slug: "expiry-test-co" }).returning({ id: company.id });
    return row!.id;
  }, testDb.db);
  const setup = await withCompany(
    companyId,
    async (tx) => {
      const [owner] = await tx.insert(appUser).values({ companyId, email: "owner@expiry-test.co", name: "Owner", role: "owner_office" }).returning({ id: appUser.id });
      const [cust] = await tx.insert(customer).values({ companyId, primaryName: "Bootstrap Customer" }).returning({ id: customer.id });
      const [prop] = await tx.insert(property).values({ companyId, customerId: cust!.id, addressLine1: "0 Bootstrap Ln", city: "Testville", state: "TX", zip: "78700" }).returning({ id: property.id });
      return { ownerId: owner!.id, propertyId: prop!.id };
    },
    testDb.db,
  );
  ownerId = setup.ownerId;
  propertyId = setup.propertyId;
}, 60_000);

afterAll(async () => {
  await testDb.close();
});

describe("runNotifyExpiringSoon", () => {
  it("notifies the creator for a live proposal expiring within 3 days, and sets the dedupe flag", async () => {
    const proposalId = await makeProposal({ status: "sent", expiresAt: new Date(NOW.getTime() + 2 * DAY_MS) });

    const result = await runNotifyExpiringSoon(testDb.db, () => NOW);
    expect(result.notifiedProposalIds).toContain(proposalId);

    const [row] = await withCompany(companyId, (tx) => tx.select({ expiringSoonNotifiedAt: proposal.expiringSoonNotifiedAt }).from(proposal).where(eq(proposal.id, proposalId)), testDb.db);
    expect(row!.expiringSoonNotifiedAt).not.toBeNull();

    const notifications = await withCompany(companyId, (tx) => tx.select({ kind: notification.kind, href: notification.href }).from(notification).where(eq(notification.userId, ownerId)), testDb.db);
    expect(notifications).toContainEqual({ kind: "proposal_expiring_soon", href: `/proposals/${proposalId}` });
  });

  it("does not re-notify a proposal that was already flagged (dedupe)", async () => {
    const proposalId = await makeProposal({ status: "viewed", expiresAt: new Date(NOW.getTime() + 1 * DAY_MS), expiringSoonNotifiedAt: new Date(NOW.getTime() - DAY_MS) });

    const result = await runNotifyExpiringSoon(testDb.db, () => NOW);
    expect(result.notifiedProposalIds).not.toContain(proposalId);
  });

  it("does not notify a proposal expiring beyond the 3-day window", async () => {
    const proposalId = await makeProposal({ status: "option_selected", expiresAt: new Date(NOW.getTime() + 10 * DAY_MS) });

    const result = await runNotifyExpiringSoon(testDb.db, () => NOW);
    expect(result.notifiedProposalIds).not.toContain(proposalId);
  });

  it("does not notify a proposal that already expired (that's sweep 2's job)", async () => {
    const proposalId = await makeProposal({ status: "sent", expiresAt: new Date(NOW.getTime() - DAY_MS) });

    const result = await runNotifyExpiringSoon(testDb.db, () => NOW);
    expect(result.notifiedProposalIds).not.toContain(proposalId);
  });

  it("does not notify a proposal outside the live bucket (e.g. already signed)", async () => {
    const proposalId = await makeProposal({ status: "signed", expiresAt: new Date(NOW.getTime() + DAY_MS) });

    const result = await runNotifyExpiringSoon(testDb.db, () => NOW);
    expect(result.notifiedProposalIds).not.toContain(proposalId);
  });

  it("does not notify a draft (never sent, no expires_at)", async () => {
    const proposalId = await makeProposal({ status: "draft", expiresAt: null });

    const result = await runNotifyExpiringSoon(testDb.db, () => NOW);
    expect(result.notifiedProposalIds).not.toContain(proposalId);
  });
});

describe("runExpireProposals", () => {
  it("marks a live proposal past its expires_at as expired and logs an event", async () => {
    const proposalId = await makeProposal({ status: "sent", expiresAt: new Date(NOW.getTime() - DAY_MS) });

    const result = await runExpireProposals(testDb.db, () => NOW);
    expect(result.expiredProposalIds).toContain(proposalId);

    const [row] = await withCompany(companyId, (tx) => tx.select({ status: proposal.status }).from(proposal).where(eq(proposal.id, proposalId)), testDb.db);
    expect(row).toEqual({ status: "expired" });

    const events = await withCompany(companyId, (tx) => tx.select({ type: proposalEvent.type, actor: proposalEvent.actor }).from(proposalEvent).where(eq(proposalEvent.proposalId, proposalId)), testDb.db);
    expect(events).toContainEqual({ type: "expired", actor: "system" });
  });

  it("does not touch a live proposal whose expires_at has not yet passed", async () => {
    const proposalId = await makeProposal({ status: "sent", expiresAt: new Date(NOW.getTime() + DAY_MS) });

    const result = await runExpireProposals(testDb.db, () => NOW);
    expect(result.expiredProposalIds).not.toContain(proposalId);

    const [row] = await withCompany(companyId, (tx) => tx.select({ status: proposal.status }).from(proposal).where(eq(proposal.id, proposalId)), testDb.db);
    expect(row).toEqual({ status: "sent" });
  });

  it("never regresses an already-resolved proposal (e.g. signed) back to expired, even if expires_at has passed", async () => {
    const proposalId = await makeProposal({ status: "signed", expiresAt: new Date(NOW.getTime() - DAY_MS) });

    await runExpireProposals(testDb.db, () => NOW);

    const [row] = await withCompany(companyId, (tx) => tx.select({ status: proposal.status }).from(proposal).where(eq(proposal.id, proposalId)), testDb.db);
    expect(row).toEqual({ status: "signed" });
  });

  it("is idempotent: running twice does not double-log the expired event", async () => {
    const proposalId = await makeProposal({ status: "viewed", expiresAt: new Date(NOW.getTime() - DAY_MS) });

    await runExpireProposals(testDb.db, () => NOW);
    await runExpireProposals(testDb.db, () => NOW);

    const events = await withCompany(companyId, (tx) => tx.select({ type: proposalEvent.type }).from(proposalEvent).where(eq(proposalEvent.proposalId, proposalId)), testDb.db);
    expect(events.filter((e) => e.type === "expired")).toHaveLength(1);
  });
});
