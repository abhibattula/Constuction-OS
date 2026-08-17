/**
 * Homeowner share-page mutations (T047), on real Postgres (pglite, zero env
 * vars): option selection (single-selected invariant, status advance,
 * event logging), the question form (lead-conversation threading, assigned-
 * user notification, "portal" channel), the distinct terminal-state 4xx
 * shape (expired/superseded/declined/signed/paid all refuse via
 * `ShareActionError`), and the DB-count-based rate limit.
 */
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { z } from "zod";
import { company } from "@/db/schema/company";
import { conversation, message } from "@/db/schema/messaging";
import { customer } from "@/db/schema/customer";
import { estimate, estimateLine } from "@/db/schema/estimate";
import { lead } from "@/db/schema/lead";
import { notification } from "@/db/schema/notification";
import { proposal, proposalEvent, proposalOption } from "@/db/schema/proposal";
import { property } from "@/db/schema/property";
import { appUser } from "@/db/schema/user";
import { withCompany, withoutTenant } from "@/db/tenancy";
import type { Session } from "@/lib/auth";
import { createTestDb, type TestDb } from "@/test/db";
import { createProposal } from "./index";
import { approveAndSend } from "./send";
import { askQuestion, MESSAGE_CHANNEL_PORTAL, requestRefresh, selectOption, ShareActionError } from "./share-actions";

let testDb: TestDb;
let companyId: string;
let ownerId: string;
let salesId: string;

async function ownerSession(): Promise<Session> {
  return { userId: ownerId, companyId, role: "owner_office" };
}

/** A sent, two-option proposal with NO lead attached — the common case for option-selection tests, which don't need a lead. */
async function createSentProposalNoLead(): Promise<{ shareToken: string; proposalId: string }> {
  const session = await ownerSession();
  const { estimateId, lineId } = await withCompany(
    companyId,
    async (tx) => {
      const [cust] = await tx.insert(customer).values({ companyId, primaryName: "No-Lead Customer" }).returning({ id: customer.id });
      const [prop] = await tx.insert(property).values({ companyId, customerId: cust!.id, addressLine1: "1 No-Lead Ln", city: "Testville", state: "TX", zip: "78700" }).returning({ id: property.id });
      const [est] = await tx.insert(estimate).values({ companyId, propertyId: prop!.id, createdBy: ownerId, jobType: "replacement", revision: 1, status: "approved", taxRateBps: 0 }).returning({ id: estimate.id });
      const [line] = await tx
        .insert(estimateLine)
        .values({ companyId, estimateId: est!.id, position: 1, description: "Line", quantity: 1, baseQuantity: 1, unit: "ea", unitCostCents: 50_000, otherCostCents: 50_000, costUnclassified: true, markupBps: 0, source: "manual", reviewState: "accepted", updatedBy: ownerId })
        .returning({ id: estimateLine.id });
      return { estimateId: est!.id, lineId: line!.id };
    },
    testDb.db,
  );
  const created = await createProposal(
    session,
    estimateId,
    {
      options: [
        { tier: "good", title: "Good", includedLineIds: [lineId], upgradeLineIds: [] },
        { tier: "better", title: "Better", includedLineIds: [lineId], upgradeLineIds: [] },
      ],
      paymentSchedule: [{ label: "Due on completion", percentBps: 10_000 }],
    },
    testDb.db,
  );
  await approveAndSend(session, created.id, testDb.db);
  return { shareToken: created.shareToken, proposalId: created.id };
}

/** A sent proposal WITH a lead attached (assigned to `assignedUserId` if given) — for question-form tests. */
async function createSentProposalWithLead(assignedUserId?: string): Promise<{ shareToken: string; proposalId: string; leadId: string }> {
  const session = await ownerSession();
  const { estimateId, lineId, leadId } = await withCompany(
    companyId,
    async (tx) => {
      const [cust] = await tx.insert(customer).values({ companyId, primaryName: "With-Lead Customer" }).returning({ id: customer.id });
      const [prop] = await tx.insert(property).values({ companyId, customerId: cust!.id, addressLine1: "1 With-Lead Ln", city: "Testville", state: "TX", zip: "78700" }).returning({ id: property.id });
      const [leadRow] = await tx
        .insert(lead)
        .values({ companyId, customerId: cust!.id, propertyId: prop!.id, source: "manual", assignedUserId: assignedUserId ?? null })
        .returning({ id: lead.id });
      const [est] = await tx
        .insert(estimate)
        .values({ companyId, propertyId: prop!.id, leadId: leadRow!.id, createdBy: ownerId, jobType: "replacement", revision: 1, status: "approved", taxRateBps: 0 })
        .returning({ id: estimate.id });
      const [line] = await tx
        .insert(estimateLine)
        .values({ companyId, estimateId: est!.id, position: 1, description: "Line", quantity: 1, baseQuantity: 1, unit: "ea", unitCostCents: 50_000, otherCostCents: 50_000, costUnclassified: true, markupBps: 0, source: "manual", reviewState: "accepted", updatedBy: ownerId })
        .returning({ id: estimateLine.id });
      return { estimateId: est!.id, lineId: line!.id, leadId: leadRow!.id };
    },
    testDb.db,
  );
  const created = await createProposal(
    session,
    estimateId,
    { options: [{ tier: "good", title: "Good", includedLineIds: [lineId], upgradeLineIds: [] }], paymentSchedule: [{ label: "Due on completion", percentBps: 10_000 }] },
    testDb.db,
  );
  await approveAndSend(session, created.id, testDb.db);
  return { shareToken: created.shareToken, proposalId: created.id, leadId };
}

beforeAll(async () => {
  testDb = await createTestDb();

  companyId = await withoutTenant(async (tx) => {
    const [row] = await tx.insert(company).values({ name: "Kilo Share Actions Co", slug: "kilo-share-actions-co", termsText: "Standard terms.", proposalExpiryDays: 30 }).returning({ id: company.id });
    return row!.id;
  }, testDb.db);

  const setup = await withCompany(
    companyId,
    async (tx) => {
      const [owner] = await tx.insert(appUser).values({ companyId, email: "owner@kilo-share-actions.test", name: "Owner", role: "owner_office" }).returning({ id: appUser.id });
      const [sales] = await tx.insert(appUser).values({ companyId, email: "sales@kilo-share-actions.test", name: "Sales", role: "sales" }).returning({ id: appUser.id });
      return { ownerId: owner!.id, salesId: sales!.id };
    },
    testDb.db,
  );
  ownerId = setup.ownerId;
  salesId = setup.salesId;
});

afterAll(async () => {
  await testDb.close();
});

describe("selectOption", () => {
  it("sets the single-selected invariant, advances proposal.status to option_selected, and logs an event", async () => {
    const { shareToken, proposalId } = await createSentProposalNoLead();

    const result = await selectOption(shareToken, { tier: "good" }, testDb.db);
    expect(result).toEqual({ proposalId, selectedTier: "good" });

    const options = await withCompany(companyId, (tx) => tx.select({ tier: proposalOption.tier, selected: proposalOption.selected }).from(proposalOption).where(eq(proposalOption.proposalId, proposalId)), testDb.db);
    expect(options).toEqual(expect.arrayContaining([{ tier: "good", selected: true }, { tier: "better", selected: false }]));

    const [row] = await withCompany(companyId, (tx) => tx.select({ status: proposal.status }).from(proposal).where(eq(proposal.id, proposalId)), testDb.db);
    expect(row).toEqual({ status: "option_selected" });

    const events = await withCompany(companyId, (tx) => tx.select({ type: proposalEvent.type, actor: proposalEvent.actor }).from(proposalEvent).where(eq(proposalEvent.proposalId, proposalId)), testDb.db);
    expect(events).toContainEqual({ type: "option_selected", actor: "homeowner" });
  });

  it("re-selecting a DIFFERENT tier flips the single-selected invariant and logs a second event", async () => {
    const { shareToken, proposalId } = await createSentProposalNoLead();
    await selectOption(shareToken, { tier: "good" }, testDb.db);

    await selectOption(shareToken, { tier: "better" }, testDb.db);

    const options = await withCompany(companyId, (tx) => tx.select({ tier: proposalOption.tier, selected: proposalOption.selected }).from(proposalOption).where(eq(proposalOption.proposalId, proposalId)), testDb.db);
    expect(options).toEqual(expect.arrayContaining([{ tier: "good", selected: false }, { tier: "better", selected: true }]));

    const events = await withCompany(companyId, (tx) => tx.select({ type: proposalEvent.type }).from(proposalEvent).where(eq(proposalEvent.proposalId, proposalId)), testDb.db);
    expect(events.filter((e) => e.type === "option_selected")).toHaveLength(2);
  });

  it(
    "code review fix round 1, Finding 3: a proposal already at status 'viewed' (now reachable via share.ts's " +
      "recordView, previously dead) still advances correctly to option_selected",
    async () => {
      const { shareToken, proposalId } = await createSentProposalNoLead();
      await withoutTenant((tx) => tx.update(proposal).set({ status: "viewed" }).where(eq(proposal.id, proposalId)), testDb.db);

      await selectOption(shareToken, { tier: "good" }, testDb.db);

      const [row] = await withCompany(companyId, (tx) => tx.select({ status: proposal.status }).from(proposal).where(eq(proposal.id, proposalId)), testDb.db);
      expect(row).toEqual({ status: "option_selected" });
    },
  );

  it("rejects a tier the proposal has no option for (invalid_option)", async () => {
    const { shareToken } = await createSentProposalNoLead();
    await expect(selectOption(shareToken, { tier: "best" }, testDb.db)).rejects.toMatchObject({ code: "invalid_option" });
  });

  it("rejects a nonexistent token (not_found)", async () => {
    await expect(selectOption("this-token-does-not-exist", { tier: "good" }, testDb.db)).rejects.toMatchObject({ code: "not_found" });
  });

  it("rejects with code 'terminal' and the resolved state for every terminal proposal status", async () => {
    for (const status of ["expired", "superseded", "declined", "signed", "deposit_paid"] as const) {
      const { shareToken, proposalId } = await createSentProposalNoLead();
      await withoutTenant((tx) => tx.update(proposal).set({ status }).where(eq(proposal.id, proposalId)), testDb.db);

      const expectedState = status === "deposit_paid" ? "paid" : status;
      await expect(selectOption(shareToken, { tier: "good" }, testDb.db)).rejects.toMatchObject({
        code: "terminal",
        state: expectedState,
      });
    }
  });

  it("rejects an invalid tier value with a ZodError (route maps this to 400)", async () => {
    const { shareToken } = await createSentProposalNoLead();
    await expect(selectOption(shareToken, { tier: "premium" } as never, testDb.db)).rejects.toThrow(z.ZodError);
  });

  it("rate-limits after 20 mutation events on the same proposal within the trailing hour", async () => {
    const { shareToken } = await createSentProposalNoLead();
    for (let i = 0; i < 20; i++) {
      await selectOption(shareToken, { tier: i % 2 === 0 ? "good" : "better" }, testDb.db);
    }
    await expect(selectOption(shareToken, { tier: "good" }, testDb.db)).rejects.toMatchObject({ code: "rate_limited" });
  });
});

describe("askQuestion", () => {
  it("threads the message into a NEW lead conversation, logs an event, and notifies the assigned user", async () => {
    const { shareToken, proposalId, leadId } = await createSentProposalWithLead(salesId);

    const result = await askQuestion(shareToken, { message: "Can you use a lighter shingle color?" }, testDb.db);
    expect(result).toEqual({ proposalId });

    const messages = await withCompany(
      companyId,
      (tx) => tx.select({ direction: message.direction, channel: message.channel, body: message.body, status: message.status }).from(message).innerJoin(conversation, eq(conversation.id, message.conversationId)).where(eq(conversation.leadId, leadId)),
      testDb.db,
    );
    expect(messages).toEqual([{ direction: "in", channel: MESSAGE_CHANNEL_PORTAL, body: "Can you use a lighter shingle color?", status: "received" }]);

    const events = await withCompany(companyId, (tx) => tx.select({ type: proposalEvent.type, actor: proposalEvent.actor }).from(proposalEvent).where(eq(proposalEvent.proposalId, proposalId)), testDb.db);
    expect(events).toContainEqual({ type: "question_asked", actor: "homeowner" });

    const notifications = await withCompany(companyId, (tx) => tx.select({ kind: notification.kind, body: notification.body }).from(notification).where(eq(notification.userId, salesId)), testDb.db);
    expect(notifications).toContainEqual({ kind: "homeowner_question", body: "Can you use a lighter shingle color?" });
  });

  it("threads into an EXISTING conversation rather than creating a second one", async () => {
    const { shareToken, leadId } = await createSentProposalWithLead();
    const convId = await withCompany(
      companyId,
      async (tx) => {
        const [conv] = await tx.insert(conversation).values({ companyId, leadId }).returning({ id: conversation.id });
        await tx.insert(message).values({ companyId, conversationId: conv!.id, direction: "in", channel: "sms", body: "Hi from SMS", status: "received" });
        return conv!.id;
      },
      testDb.db,
    );

    await askQuestion(shareToken, { message: "Following up via the portal." }, testDb.db);

    const conversations = await withCompany(companyId, (tx) => tx.select({ id: conversation.id }).from(conversation).where(eq(conversation.leadId, leadId)), testDb.db);
    expect(conversations).toHaveLength(1);

    const messages = await withCompany(companyId, (tx) => tx.select({ channel: message.channel }).from(message).where(eq(message.conversationId, convId)), testDb.db);
    expect(messages.map((m) => m.channel).sort()).toEqual(["portal", "sms"]);
  });

  it("does not notify anyone (but still threads the message) when the lead is unassigned", async () => {
    const { shareToken, leadId } = await createSentProposalWithLead(); // no assignedUserId

    await askQuestion(shareToken, { message: "Is Tuesday still good?" }, testDb.db);

    const messages = await withCompany(
      companyId,
      (tx) => tx.select({ body: message.body }).from(message).innerJoin(conversation, eq(conversation.id, message.conversationId)).where(eq(conversation.leadId, leadId)),
      testDb.db,
    );
    expect(messages).toEqual([{ body: "Is Tuesday still good?" }]);
  });

  it("rejects an empty message with a ZodError (route maps this to 400)", async () => {
    const { shareToken } = await createSentProposalWithLead();
    await expect(askQuestion(shareToken, { message: "   " }, testDb.db)).rejects.toThrow(z.ZodError);
  });

  it("rejects a nonexistent token (not_found)", async () => {
    await expect(askQuestion("this-token-does-not-exist", { message: "Hello?" }, testDb.db)).rejects.toMatchObject({ code: "not_found" });
  });

  it("rejects with code 'terminal' for a declined proposal", async () => {
    const { shareToken, proposalId } = await createSentProposalWithLead();
    await withoutTenant((tx) => tx.update(proposal).set({ status: "declined" }).where(eq(proposal.id, proposalId)), testDb.db);

    await expect(askQuestion(shareToken, { message: "Still there?" }, testDb.db)).rejects.toMatchObject({ code: "terminal", state: "declined" });
  });

  it("is an instance of ShareActionError with the expected shape", async () => {
    let thrown: unknown;
    try {
      await askQuestion("this-token-does-not-exist", { message: "Hello?" }, testDb.db);
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(ShareActionError);
    expect((thrown as ShareActionError).code).toBe("not_found");
  });
});

describe("requestRefresh", () => {
  it("logs refresh_requested and notifies the lead's assigned user when one exists", async () => {
    const { shareToken, proposalId } = await createSentProposalWithLead(salesId);
    await withoutTenant((tx) => tx.update(proposal).set({ status: "expired" }).where(eq(proposal.id, proposalId)), testDb.db);

    const result = await requestRefresh(shareToken, testDb.db);
    expect(result).toEqual({ proposalId });

    const events = await withCompany(companyId, (tx) => tx.select({ type: proposalEvent.type, actor: proposalEvent.actor }).from(proposalEvent).where(eq(proposalEvent.proposalId, proposalId)), testDb.db);
    expect(events).toContainEqual({ type: "refresh_requested", actor: "homeowner" });

    const notifications = await withCompany(companyId, (tx) => tx.select({ kind: notification.kind, href: notification.href }).from(notification).where(eq(notification.userId, salesId)), testDb.db);
    expect(notifications).toContainEqual({ kind: "proposal_refresh_requested", href: `/proposals/${proposalId}` });
  });

  it("falls back to notifying the estimate's creator when the lead is unassigned", async () => {
    const { shareToken, proposalId } = await createSentProposalWithLead(); // no assignedUserId
    await withoutTenant((tx) => tx.update(proposal).set({ status: "expired" }).where(eq(proposal.id, proposalId)), testDb.db);

    await requestRefresh(shareToken, testDb.db);

    const notifications = await withCompany(companyId, (tx) => tx.select({ kind: notification.kind }).from(notification).where(eq(notification.userId, ownerId)), testDb.db);
    expect(notifications).toContainEqual({ kind: "proposal_refresh_requested" });
  });

  it("rejects a nonexistent token (not_found)", async () => {
    await expect(requestRefresh("this-token-does-not-exist", testDb.db)).rejects.toMatchObject({ code: "not_found" });
  });

  it("rejects with 'terminal' for a proposal that is NOT expired (e.g. still active)", async () => {
    const { shareToken } = await createSentProposalNoLead();
    await expect(requestRefresh(shareToken, testDb.db)).rejects.toMatchObject({ code: "terminal", state: "active" });
  });

  it("rejects with 'terminal' for a declined (not expired) proposal", async () => {
    const { shareToken, proposalId } = await createSentProposalNoLead();
    await withoutTenant((tx) => tx.update(proposal).set({ status: "declined" }).where(eq(proposal.id, proposalId)), testDb.db);

    await expect(requestRefresh(shareToken, testDb.db)).rejects.toMatchObject({ code: "terminal", state: "declined" });
  });

  it(
    "fix round 2, Finding 1: rejects a signed proposal even with a past expires_at — signed/deposit_paid resolve " +
      "as their own state, never 'expired', so a fresh link can never be requested against a live contract",
    async () => {
      const { shareToken, proposalId } = await createSentProposalNoLead();
      await withoutTenant(
        (tx) => tx.update(proposal).set({ status: "signed", expiresAt: new Date(Date.now() - 1000) }).where(eq(proposal.id, proposalId)),
        testDb.db,
      );

      await expect(requestRefresh(shareToken, testDb.db)).rejects.toMatchObject({ code: "terminal", state: "signed" });
    },
  );

  it("fix round 2, Finding 1: rejects a deposit_paid proposal even with a past expires_at", async () => {
    const { shareToken, proposalId } = await createSentProposalNoLead();
    await withoutTenant(
      (tx) => tx.update(proposal).set({ status: "deposit_paid", expiresAt: new Date(Date.now() - 1000) }).where(eq(proposal.id, proposalId)),
      testDb.db,
    );

    await expect(requestRefresh(shareToken, testDb.db)).rejects.toMatchObject({ code: "terminal", state: "paid" });
  });

  it("is rate-limited (shares the per-proposal-per-hour counter)", async () => {
    const { shareToken, proposalId } = await createSentProposalNoLead();
    await withoutTenant((tx) => tx.update(proposal).set({ status: "expired" }).where(eq(proposal.id, proposalId)), testDb.db);

    for (let i = 0; i < 20; i++) {
      await requestRefresh(shareToken, testDb.db);
    }
    await expect(requestRefresh(shareToken, testDb.db)).rejects.toMatchObject({ code: "rate_limited" });
  });
});
