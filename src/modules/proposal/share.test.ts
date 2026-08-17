/**
 * Share-token resolution (T040 — completes the T021 stub; T046 extends the
 * state ladder), on real Postgres (pglite, zero env vars): proves the
 * token-only lookup (no session), per-state resolution
 * (not_found/draft-not-yet-sent/superseded/expired/declined/signed/paid/
 * active), that the assembled document never leaks another tenant's data
 * even when two companies coexist in the same database, and the T046
 * `viewed` event dedupe (deduped per calendar day, opt-in via
 * `recordView`).
 */
import { and, eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { company } from "@/db/schema/company";
import { customer } from "@/db/schema/customer";
import { estimate, estimateLine } from "@/db/schema/estimate";
import { proposal, proposalEvent, proposalOption } from "@/db/schema/proposal";
import { property } from "@/db/schema/property";
import { appUser } from "@/db/schema/user";
import { withCompany, withoutTenant } from "@/db/tenancy";
import type { Session } from "@/lib/auth";
import { createTestDb, type TestDb } from "@/test/db";
import { createProposal, generateShareToken } from "./index";
import { approveAndSend } from "./send";
import { resolveShareToken } from "./share";

let testDb: TestDb;
let companyId: string;
let ownerId: string;
let propertyId: string;

async function ownerSession(): Promise<Session> {
  return { userId: ownerId, companyId, role: "owner_office" };
}

async function createReadyEstimate(): Promise<{ estimateId: string; lineId: string }> {
  return withCompany(
    companyId,
    async (tx) => {
      const [est] = await tx
        .insert(estimate)
        .values({ companyId, propertyId, createdBy: ownerId, jobType: "replacement", revision: 1, status: "approved", taxRateBps: 0 })
        .returning({ id: estimate.id });
      const [line] = await tx
        .insert(estimateLine)
        .values({
          companyId,
          estimateId: est!.id,
          position: 1,
          description: "Tear-off + install",
          quantity: 20,
          baseQuantity: 20,
          unit: "sq",
          unitCostCents: 10_000,
          otherCostCents: 10_000,
          costUnclassified: true,
          markupBps: 2000,
          source: "manual",
          reviewState: "accepted",
          updatedBy: ownerId,
        })
        .returning({ id: estimateLine.id });
      return { estimateId: est!.id, lineId: line!.id };
    },
    testDb.db,
  );
}

async function createSentProposal(): Promise<{ shareToken: string; proposalId: string }> {
  const { estimateId, lineId } = await createReadyEstimate();
  const session = await ownerSession();
  const { id } = await createProposal(
    session,
    estimateId,
    {
      options: [{ tier: "good", title: "Good", includedLineIds: [lineId], upgradeLineIds: [] }],
      paymentSchedule: [{ label: "Due on completion", percentBps: 10_000 }],
    },
    testDb.db,
  );
  await approveAndSend(session, id, testDb.db);
  const [row] = await withCompany(companyId, (tx) => tx.select({ shareToken: proposal.shareToken }).from(proposal).where(eq(proposal.id, id)), testDb.db);
  return { shareToken: row!.shareToken, proposalId: id };
}

beforeAll(async () => {
  testDb = await createTestDb();

  companyId = await withoutTenant(async (tx) => {
    const [row] = await tx
      .insert(company)
      .values({ name: "Share Test Co", slug: "share-test-co", termsText: "Standard terms.", proposalExpiryDays: 30 })
      .returning({ id: company.id });
    return row!.id;
  }, testDb.db);

  const setup = await withCompany(
    companyId,
    async (tx) => {
      const [owner] = await tx
        .insert(appUser)
        .values({ companyId, email: "owner@share-test.co", name: "Owner", role: "owner_office" })
        .returning({ id: appUser.id });
      const [cust] = await tx.insert(customer).values({ companyId, primaryName: "Share Test Customer" }).returning({ id: customer.id });
      const [prop] = await tx
        .insert(property)
        .values({ companyId, customerId: cust!.id, addressLine1: "1 Share Ln", city: "Testville", state: "TX", zip: "78700" })
        .returning({ id: property.id });
      return { ownerId: owner!.id, propertyId: prop!.id };
    },
    testDb.db,
  );
  ownerId = setup.ownerId;
  propertyId = setup.propertyId;
});

afterAll(async () => {
  await testDb.close();
});

describe("resolveShareToken", () => {
  it("resolves not_found for a token that never existed", async () => {
    await expect(resolveShareToken("this-token-does-not-exist", testDb.db)).resolves.toEqual({ state: "not_found" });
  });

  it("resolves not_found for an empty token and for SQL-injection-shaped input, without throwing", async () => {
    await expect(resolveShareToken("", testDb.db)).resolves.toEqual({ state: "not_found" });
    await expect(resolveShareToken("' OR 1=1 --", testDb.db)).resolves.toEqual({ state: "not_found" });
  });

  it("resolves not_found for a draft proposal's token (never sent — FR-016: not a live capability yet)", async () => {
    const { estimateId, lineId } = await createReadyEstimate();
    const { shareToken } = await createProposal(
      await ownerSession(),
      estimateId,
      {
        options: [{ tier: "good", title: "Good", includedLineIds: [lineId], upgradeLineIds: [] }],
        paymentSchedule: [{ label: "Due on completion", percentBps: 10_000 }],
      },
      testDb.db,
    );
    await expect(resolveShareToken(shareToken, testDb.db)).resolves.toEqual({ state: "not_found" });
  });

  it("resolves active with the assembled document for a sent proposal", async () => {
    const { shareToken } = await createSentProposal();
    const resolved = await resolveShareToken(shareToken, testDb.db);
    expect(resolved.state).toBe("active");
    if (resolved.state !== "active") throw new Error("expected active");
    expect(resolved.document.company.name).toBe("Share Test Co");
    expect(resolved.document.options).toHaveLength(1);
    expect(resolved.document.options[0]!.totalPriceCents).toBeGreaterThan(0);
    expect(resolved.document.termsSnapshot).toBe("Standard terms.");
  });

  it("resolves superseded for a proposal a newer version replaced", async () => {
    const { estimateId, lineId } = await createReadyEstimate();
    const session = await ownerSession();
    const first = await createProposal(
      session,
      estimateId,
      {
        options: [{ tier: "good", title: "Good", includedLineIds: [lineId], upgradeLineIds: [] }],
        paymentSchedule: [{ label: "Due on completion", percentBps: 10_000 }],
      },
      testDb.db,
    );
    // A second createProposal call for the SAME estimate supersedes the first.
    await createProposal(
      session,
      estimateId,
      {
        options: [{ tier: "good", title: "Good", includedLineIds: [lineId], upgradeLineIds: [] }],
        paymentSchedule: [{ label: "Due on completion", percentBps: 10_000 }],
      },
      testDb.db,
    );
    await expect(resolveShareToken(first.shareToken, testDb.db)).resolves.toEqual({ state: "superseded" });
  });

  it("resolves expired once past expires_at, even though the stored status is still 'sent' (no cron has run yet)", async () => {
    const { proposalId } = await createSentProposal();
    await withoutTenant((tx) => tx.update(proposal).set({ expiresAt: new Date(Date.now() - 1000) }).where(eq(proposal.id, proposalId)), testDb.db);
    const [row] = await withCompany(companyId, (tx) => tx.select({ shareToken: proposal.shareToken }).from(proposal).where(eq(proposal.id, proposalId)), testDb.db);
    await expect(resolveShareToken(row!.shareToken, testDb.db)).resolves.toEqual({ state: "expired" });
  });

  it("never returns another tenant's data for a fresh, unrelated random token", async () => {
    await createSentProposal(); // proves data exists in the DB at all
    const unrelatedToken = generateShareToken();
    await expect(resolveShareToken(unrelatedToken, testDb.db)).resolves.toEqual({ state: "not_found" });
  });

  it(
    "code review fix round 1, Finding 1: a smuggled cross-tenant line id in included_line_ids renders " +
      "as removed, never the other tenant's real line data",
    async () => {
      // A second, unrelated tenant with a real line carrying distinctive
      // content that must NEVER appear in the first company's document.
      const otherCompanyId = await withoutTenant(async (tx) => {
        const [row] = await tx.insert(company).values({ name: "Other Tenant Co", slug: "other-tenant-co-share-test" }).returning({ id: company.id });
        return row!.id;
      }, testDb.db);
      const otherLineId = await withCompany(
        otherCompanyId,
        async (tx) => {
          const [owner] = await tx.insert(appUser).values({ companyId: otherCompanyId, email: "owner@other-tenant.test", name: "Other Owner", role: "owner_office" }).returning({ id: appUser.id });
          const [cust] = await tx.insert(customer).values({ companyId: otherCompanyId, primaryName: "Other Tenant Customer" }).returning({ id: customer.id });
          const [prop] = await tx.insert(property).values({ companyId: otherCompanyId, customerId: cust!.id, addressLine1: "1 Other Ln", city: "Otherville", state: "TX", zip: "78700" }).returning({ id: property.id });
          const [est] = await tx.insert(estimate).values({ companyId: otherCompanyId, propertyId: prop!.id, createdBy: owner!.id, jobType: "replacement", revision: 1, status: "approved", taxRateBps: 0 }).returning({ id: estimate.id });
          const [line] = await tx
            .insert(estimateLine)
            .values({
              companyId: otherCompanyId,
              estimateId: est!.id,
              position: 1,
              description: "OTHER TENANT SECRET LINE — must never leak",
              quantity: 1,
              baseQuantity: 1,
              unit: "ea",
              unitCostCents: 99_999,
              otherCostCents: 99_999,
              costUnclassified: true,
              markupBps: 0,
              source: "manual",
              reviewState: "accepted",
              updatedBy: owner!.id,
            })
            .returning({ id: estimateLine.id });
          return line!.id;
        },
        testDb.db,
      );

      const { shareToken, proposalId } = await createSentProposal();
      // Simulate a smuggled/corrupted id (never possible via the validated
      // write path — validateOptionLines rejects any id outside the
      // estimate's own lines) by appending it directly at the DB layer, to
      // exercise the READ-time defense in depth (Finding 1) in isolation.
      await withoutTenant(async (tx) => {
        const [optionRow] = await tx.select({ id: proposalOption.id, includedLineIds: proposalOption.includedLineIds }).from(proposalOption).where(eq(proposalOption.proposalId, proposalId));
        await tx
          .update(proposalOption)
          .set({ includedLineIds: [...optionRow!.includedLineIds, otherLineId] })
          .where(eq(proposalOption.id, optionRow!.id));
      }, testDb.db);

      const resolved = await resolveShareToken(shareToken, testDb.db);
      expect(resolved.state).toBe("active");
      if (resolved.state !== "active") throw new Error("expected active");

      const includedDescriptions = resolved.document.options[0]!.includedLines.map((l) => l.description);
      expect(includedDescriptions).not.toContain("OTHER TENANT SECRET LINE — must never leak");
      expect(includedDescriptions).toContain("(line removed)");
    },
  );
});

/**
 * T046: the three states data-model.md's proposal status machine defines
 * beyond draft/sent/viewed/option_selected/expired/superseded — each must
 * render its OWN distinct, correct state (closing the Group I deferred
 * minor for `declined`, which previously fell through to the generic
 * "active" branch and rendered as if still actionable).
 */
describe("resolveShareToken: declined / signed / paid states", () => {
  it("resolves declined (with no document) for a proposal whose status is 'declined' — never 'active'", async () => {
    const { shareToken, proposalId } = await createSentProposal();
    await withoutTenant((tx) => tx.update(proposal).set({ status: "declined" }).where(eq(proposal.id, proposalId)), testDb.db);

    await expect(resolveShareToken(shareToken, testDb.db)).resolves.toEqual({ state: "declined" });
  });

  it("resolves signed WITH the assembled document for a proposal whose status is 'signed'", async () => {
    const { shareToken, proposalId } = await createSentProposal();
    await withoutTenant((tx) => tx.update(proposal).set({ status: "signed" }).where(eq(proposal.id, proposalId)), testDb.db);

    const resolved = await resolveShareToken(shareToken, testDb.db);
    expect(resolved.state).toBe("signed");
    if (resolved.state !== "signed") throw new Error("expected signed");
    expect(resolved.document.options).toHaveLength(1);
  });

  it("resolves paid WITH the assembled document for a proposal whose status is 'deposit_paid'", async () => {
    const { shareToken, proposalId } = await createSentProposal();
    await withoutTenant((tx) => tx.update(proposal).set({ status: "deposit_paid" }).where(eq(proposal.id, proposalId)), testDb.db);

    const resolved = await resolveShareToken(shareToken, testDb.db);
    expect(resolved.state).toBe("paid");
    if (resolved.state !== "paid") throw new Error("expected paid");
    expect(resolved.document.options).toHaveLength(1);
  });

  it("a declined proposal past its expires_at still resolves declined, not expired — declined is checked first", async () => {
    const { shareToken, proposalId } = await createSentProposal();
    await withoutTenant(
      (tx) => tx.update(proposal).set({ status: "declined", expiresAt: new Date(Date.now() - 1000) }).where(eq(proposal.id, proposalId)),
      testDb.db,
    );

    await expect(resolveShareToken(shareToken, testDb.db)).resolves.toEqual({ state: "declined" });
  });

  it(
    "fix round 2, Finding 1: a signed proposal past its expires_at still resolves signed, not expired — a signed " +
      "contract's link must keep rendering the signed state forever (expires_at is set once at send time and never " +
      "cleared on signing)",
    async () => {
      const { shareToken, proposalId } = await createSentProposal();
      await withoutTenant(
        (tx) => tx.update(proposal).set({ status: "signed", expiresAt: new Date(Date.now() - 1000) }).where(eq(proposal.id, proposalId)),
        testDb.db,
      );

      const resolved = await resolveShareToken(shareToken, testDb.db);
      expect(resolved.state).toBe("signed");
    },
  );

  it("fix round 2, Finding 1: a deposit_paid proposal past its expires_at still resolves paid, not expired", async () => {
    const { shareToken, proposalId } = await createSentProposal();
    await withoutTenant(
      (tx) => tx.update(proposal).set({ status: "deposit_paid", expiresAt: new Date(Date.now() - 1000) }).where(eq(proposal.id, proposalId)),
      testDb.db,
    );

    const resolved = await resolveShareToken(shareToken, testDb.db);
    expect(resolved.state).toBe("paid");
  });
});

/**
 * T046 binding decision 4: "'viewed' proposal_event logged server-side on
 * active render, deduped per day per token (not per session — no sessions
 * exist)". Only the `recordView: true` call site (the share page itself)
 * should ever log — verified separately here at the module level so a
 * future route/mutation that calls `resolveShareToken` for a pure
 * capability check can never accidentally start logging views too.
 */
describe("resolveShareToken: viewed event logging (recordView option)", () => {
  it("logs NO viewed event by default (recordView omitted)", async () => {
    const { shareToken, proposalId } = await createSentProposal();
    await resolveShareToken(shareToken, testDb.db);

    const rows = await withoutTenant(
      (tx) => tx.select({ id: proposalEvent.id }).from(proposalEvent).where(and(eq(proposalEvent.proposalId, proposalId), eq(proposalEvent.type, "viewed"))),
      testDb.db,
    );
    expect(rows).toHaveLength(0);
  });

  it("logs exactly one viewed event across repeated calls with recordView:true on the same day (deduped)", async () => {
    const { shareToken, proposalId } = await createSentProposal();

    await resolveShareToken(shareToken, testDb.db, { recordView: true });
    await resolveShareToken(shareToken, testDb.db, { recordView: true });
    await resolveShareToken(shareToken, testDb.db, { recordView: true });

    const rows = await withoutTenant(
      (tx) => tx.select({ actor: proposalEvent.actor }).from(proposalEvent).where(and(eq(proposalEvent.proposalId, proposalId), eq(proposalEvent.type, "viewed"))),
      testDb.db,
    );
    expect(rows).toEqual([{ actor: "homeowner" }]);
  });

  it("does not log a viewed event for non-active states (e.g. superseded)", async () => {
    const { estimateId, lineId } = await createReadyEstimate();
    const session = await ownerSession();
    const first = await createProposal(
      session,
      estimateId,
      { options: [{ tier: "good", title: "Good", includedLineIds: [lineId], upgradeLineIds: [] }], paymentSchedule: [{ label: "Due on completion", percentBps: 10_000 }] },
      testDb.db,
    );
    await createProposal(
      session,
      estimateId,
      { options: [{ tier: "good", title: "Good", includedLineIds: [lineId], upgradeLineIds: [] }], paymentSchedule: [{ label: "Due on completion", percentBps: 10_000 }] },
      testDb.db,
    );

    const resolved = await resolveShareToken(first.shareToken, testDb.db, { recordView: true });
    expect(resolved.state).toBe("superseded");

    const rows = await withoutTenant(
      (tx) => tx.select({ id: proposalEvent.id }).from(proposalEvent).where(and(eq(proposalEvent.proposalId, first.id), eq(proposalEvent.type, "viewed"))),
      testDb.db,
    );
    expect(rows).toHaveLength(0);
  });
});

/**
 * Code review fix round 1, Finding 3: `recordView` also advances
 * `proposal.status` `sent` -> `viewed` (nothing else in the app ever did
 * this, so the office status chip was stuck on `sent` forever). Guarded
 * `WHERE status = 'sent'`, so it fires exactly once and never regresses a
 * LATER status back toward `viewed`.
 */
describe("resolveShareToken: recordView advances proposal.status sent -> viewed exactly once", () => {
  it("the first view flips a sent proposal to viewed, and the returned document reflects it immediately", async () => {
    const { shareToken, proposalId } = await createSentProposal();

    const [before] = await withoutTenant((tx) => tx.select({ status: proposal.status }).from(proposal).where(eq(proposal.id, proposalId)), testDb.db);
    expect(before).toEqual({ status: "sent" });

    const resolved = await resolveShareToken(shareToken, testDb.db, { recordView: true });
    expect(resolved.state).toBe("active");
    if (resolved.state !== "active") throw new Error("expected active");
    expect(resolved.document.status).toBe("viewed"); // reflects the transition from THIS same call, no stale read

    const [after] = await withoutTenant((tx) => tx.select({ status: proposal.status }).from(proposal).where(eq(proposal.id, proposalId)), testDb.db);
    expect(after).toEqual({ status: "viewed" });
  });

  it("a second same-day view (deduped event) leaves status at 'viewed' — the transition is idempotent, not repeated", async () => {
    const { shareToken, proposalId } = await createSentProposal();
    await resolveShareToken(shareToken, testDb.db, { recordView: true });

    await resolveShareToken(shareToken, testDb.db, { recordView: true });

    const [row] = await withoutTenant((tx) => tx.select({ status: proposal.status }).from(proposal).where(eq(proposal.id, proposalId)), testDb.db);
    expect(row).toEqual({ status: "viewed" });
  });

  it("does NOT regress option_selected back to viewed on a later view", async () => {
    const { shareToken, proposalId } = await createSentProposal();
    // Simulate the homeowner having already selected an option (T047's
    // selectOption sets this) before this particular view happens.
    await withoutTenant((tx) => tx.update(proposal).set({ status: "option_selected" }).where(eq(proposal.id, proposalId)), testDb.db);

    const resolved = await resolveShareToken(shareToken, testDb.db, { recordView: true });
    expect(resolved.state).toBe("active");
    if (resolved.state !== "active") throw new Error("expected active");
    expect(resolved.document.status).toBe("option_selected"); // untouched by the sent->viewed guard

    const [row] = await withoutTenant((tx) => tx.select({ status: proposal.status }).from(proposal).where(eq(proposal.id, proposalId)), testDb.db);
    expect(row).toEqual({ status: "option_selected" });
  });

  it("does NOT touch status for a signed (terminal) proposal even with recordView:true", async () => {
    const { shareToken, proposalId } = await createSentProposal();
    await withoutTenant((tx) => tx.update(proposal).set({ status: "signed" }).where(eq(proposal.id, proposalId)), testDb.db);

    const resolved = await resolveShareToken(shareToken, testDb.db, { recordView: true });
    expect(resolved.state).toBe("signed");

    const [row] = await withoutTenant((tx) => tx.select({ status: proposal.status }).from(proposal).where(eq(proposal.id, proposalId)), testDb.db);
    expect(row).toEqual({ status: "signed" });
  });
});
