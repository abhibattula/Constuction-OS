/**
 * Proposal domain module (T042), on real Postgres (pglite, zero env vars).
 * Constitutional gates under direct test, per group-I-brief.md: FR-008 (via
 * getProposalReadiness — unreviewed/baseline lines block CREATION, not just
 * send) and the UPL terms gate (empty/whitespace terms_text blocks
 * creation, and by extension every downstream send since a proposal that
 * can never be created can never be sent). FR-016 (the human approve/send
 * gate) is covered in send.test.ts, alongside this file's proof that
 * `createProposal` itself NEVER sets `approved_by`/`sent_at` — creating a
 * proposal is not sending one.
 */
import { and, eq, notInArray } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { company } from "@/db/schema/company";
import { customer } from "@/db/schema/customer";
import { estimate, estimateLine, unclassifiedLineCost, type EstimateLineType } from "@/db/schema/estimate";
import { proposal, proposalOption } from "@/db/schema/proposal";
import { property } from "@/db/schema/property";
import { appUser } from "@/db/schema/user";
import { withCompany, withoutTenant } from "@/db/tenancy";
import type { Session } from "@/lib/auth";
import { updateLine } from "@/modules/estimate";
import { createTestDb, type TestDb } from "@/test/db";
import { createProposal, getProposalBuilderData, listProposals, ProposalDomainError, updateProposalOptions } from "./index";
import { approveAndSend } from "./send";
import { CONTRACTED_PROPOSAL_STATUSES } from "./versions";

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

interface LineSpec {
  quantity?: number;
  unitCostCents?: number;
  markupBps?: number;
  source?: string;
  reviewState?: "unreviewed" | "accepted" | "edited" | "rejected";
  lineType?: EstimateLineType;
}

/** Insert an estimate with the given lines (as raw rows — bypasses the estimate domain module's own review-state defaults so FR-008 fixtures are exact), approved by default. */
async function makeEstimate(
  session: Session,
  lines: LineSpec[],
  status: "draft" | "review" | "approved" = "approved",
): Promise<{ estimateId: string; lineIds: string[] }> {
  return withCompany(
    companyId,
    async (tx) => {
      const [est] = await tx
        .insert(estimate)
        .values({ companyId, propertyId, createdBy: session.userId, jobType: "replacement", revision: 1, status, taxRateBps: 1000 })
        .returning({ id: estimate.id });
      const lineIds: string[] = [];
      let position = 1;
      for (const spec of lines) {
        const [row] = await tx
          .insert(estimateLine)
          .values({
            companyId,
            estimateId: est!.id,
            position: position++,
            description: "Line",
            quantity: spec.quantity ?? 10,
            // Migration 0048 enforces the pre-waste quantity and the
            // component sum on every row. `unclassifiedLineCost` is exactly
            // what `addLine` writes for a typed total.
            baseQuantity: spec.quantity ?? 10,
            unit: "sq",
            unitCostCents: spec.unitCostCents ?? 10_000,
            ...unclassifiedLineCost(spec.unitCostCents ?? 10_000),
            markupBps: spec.markupBps ?? 2000,
            lineType: spec.lineType ?? "standard",
            source: spec.source ?? "manual",
            reviewState: spec.reviewState ?? "accepted",
            updatedBy: session.userId,
          })
          .returning({ id: estimateLine.id });
        lineIds.push(row!.id);
      }
      return { estimateId: est!.id, lineIds };
    },
    testDb.db,
  );
}

async function setCompanyTermsText(text: string | null): Promise<void> {
  await withoutTenant((tx) => tx.update(company).set({ termsText: text }).where(eq(company.id, companyId)), testDb.db);
}

beforeAll(async () => {
  testDb = await createTestDb();

  companyId = await withoutTenant(async (tx) => {
    const [row] = await tx
      .insert(company)
      .values({ name: "Proposal Test Co", slug: "proposal-test-co", termsText: "Standard attorney-approved terms.", proposalExpiryDays: 14 })
      .returning({ id: company.id });
    return row!.id;
  }, testDb.db);

  const setup = await withCompany(
    companyId,
    async (tx) => {
      const [owner] = await tx
        .insert(appUser)
        .values({ companyId, email: "owner@proposal-test.co", name: "Owner", role: "owner_office" })
        .returning({ id: appUser.id });
      const [sales] = await tx
        .insert(appUser)
        .values({ companyId, email: "sales@proposal-test.co", name: "Sales", role: "sales" })
        .returning({ id: appUser.id });
      const [cust] = await tx.insert(customer).values({ companyId, primaryName: "Proposal Test Customer" }).returning({ id: customer.id });
      const [prop] = await tx
        .insert(property)
        .values({ companyId, customerId: cust!.id, addressLine1: "1 Proposal Ln", city: "Testville", state: "TX", zip: "78700" })
        .returning({ id: property.id });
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

describe("createProposal", () => {
  it("creates a draft proposal with a server-computed total, a share token, and NO approved_by/sent_at (creating is not sending)", async () => {
    const session = await ownerSession();
    const { estimateId, lineIds } = await makeEstimate(session, [{ quantity: 10, unitCostCents: 10_000, markupBps: 2500 }]);

    const created = await createProposal(
      session,
      estimateId,
      {
        options: [{ tier: "good", title: "Good", includedLineIds: lineIds, upgradeLineIds: [] }],
        paymentSchedule: [{ label: "Due on completion", percentBps: 10_000 }],
      },
      testDb.db,
    );

    expect(created.shareToken).toMatch(/^[A-Za-z0-9_-]{40,}$/);

    const [row] = await withCompany(companyId, (tx) => tx.select().from(proposal).where(eq(proposal.id, created.id)), testDb.db);
    expect(row).toMatchObject({ status: "draft", version: 1, approvedBy: null, sentAt: null, termsSnapshot: "Standard attorney-approved terms." });

    const options = await withCompany(companyId, (tx) => tx.select().from(proposalOption).where(eq(proposalOption.proposalId, created.id)), testDb.db);
    expect(options).toHaveLength(1);
    // 10 * 10000 cents = 100000 cost; price = 100000 * 1.25 = 125000; tax 10% -> 12500; total 137500.
    expect(options[0]).toMatchObject({ tier: "good", totalPriceCents: 137_500 });
  });

  it("blocks creation when the estimate is not approved", async () => {
    const session = await ownerSession();
    const { estimateId, lineIds } = await makeEstimate(session, [{}], "draft");

    await expect(
      createProposal(
        session,
        estimateId,
        { options: [{ tier: "good", title: "Good", includedLineIds: lineIds, upgradeLineIds: [] }], paymentSchedule: [{ label: "Due", percentBps: 10_000 }] },
        testDb.db,
      ),
    ).rejects.toMatchObject({ code: "estimate_not_approved" });
  });

  it("FR-008: blocks creation when a line is still unreviewed", async () => {
    const session = await ownerSession();
    const { estimateId, lineIds } = await makeEstimate(session, [{ reviewState: "unreviewed" }]);

    let thrown: unknown;
    try {
      await createProposal(
        session,
        estimateId,
        { options: [{ tier: "good", title: "Good", includedLineIds: lineIds, upgradeLineIds: [] }], paymentSchedule: [{ label: "Due", percentBps: 10_000 }] },
        testDb.db,
      );
    } catch (err) {
      thrown = err;
    }
    expect(thrown).toBeInstanceOf(ProposalDomainError);
    expect((thrown as ProposalDomainError).code).toBe("not_ready");
    expect((thrown as ProposalDomainError).blockers).toEqual([{ lineId: lineIds[0], reason: "unreviewed" }]);
  });

  it("FR-008: blocks creation when a line is baseline-sourced, even though it's already accepted", async () => {
    const session = await ownerSession();
    const { estimateId, lineIds } = await makeEstimate(session, [
      { source: "baseline:00000000-0000-4000-8000-000000000000", reviewState: "accepted" },
    ]);

    let thrown: unknown;
    try {
      await createProposal(
        session,
        estimateId,
        { options: [{ tier: "good", title: "Good", includedLineIds: lineIds, upgradeLineIds: [] }], paymentSchedule: [{ label: "Due", percentBps: 10_000 }] },
        testDb.db,
      );
    } catch (err) {
      thrown = err;
    }
    expect(thrown).toBeInstanceOf(ProposalDomainError);
    expect((thrown as ProposalDomainError).code).toBe("not_ready");
    expect((thrown as ProposalDomainError).blockers).toEqual([{ lineId: lineIds[0], reason: "baseline" }]);
  });

  it("UPL guardrail: blocks creation when company.terms_text is empty", async () => {
    await setCompanyTermsText(null);
    try {
      const session = await ownerSession();
      const { estimateId, lineIds } = await makeEstimate(session, [{}]);

      await expect(
        createProposal(
          session,
          estimateId,
          { options: [{ tier: "good", title: "Good", includedLineIds: lineIds, upgradeLineIds: [] }], paymentSchedule: [{ label: "Due", percentBps: 10_000 }] },
          testDb.db,
        ),
      ).rejects.toMatchObject({ code: "terms_not_configured" });
    } finally {
      await setCompanyTermsText("Standard attorney-approved terms.");
    }
  });

  it("UPL guardrail: whitespace-only terms_text counts as not configured", async () => {
    await setCompanyTermsText("   \n\t  ");
    try {
      const session = await ownerSession();
      const { estimateId, lineIds } = await makeEstimate(session, [{}]);

      await expect(
        createProposal(
          session,
          estimateId,
          { options: [{ tier: "good", title: "Good", includedLineIds: lineIds, upgradeLineIds: [] }], paymentSchedule: [{ label: "Due", percentBps: 10_000 }] },
          testDb.db,
        ),
      ).rejects.toMatchObject({ code: "terms_not_configured" });
    } finally {
      await setCompanyTermsText("Standard attorney-approved terms.");
    }
  });

  it("rejects a line id that does not belong to this estimate", async () => {
    const session = await ownerSession();
    const { estimateId } = await makeEstimate(session, [{}]);
    const { lineIds: otherLineIds } = await makeEstimate(session, [{}]);

    await expect(
      createProposal(
        session,
        estimateId,
        { options: [{ tier: "good", title: "Good", includedLineIds: otherLineIds, upgradeLineIds: [] }], paymentSchedule: [{ label: "Due", percentBps: 10_000 }] },
        testDb.db,
      ),
    ).rejects.toMatchObject({ code: "invalid_options" });
  });

  /**
   * C1 — A TIER'S TOTAL IS THE SUM OF THE LINES IT CONTAINS, OR THE LINE IS
   * REFUSED BY NAME.
   *
   * Reproduced on the SHIPPED residential path: default `line_markup` mode,
   * no pricing settings, one tier with both lines checked into it. The
   * builder's matrix printed $1,000.00 + $500.00 and the tier the homeowner
   * signs read $1,000.00 — $500.00 of scope in the contract and in none of
   * the money, because `computeEstimateTotals(...).totalCents` is the BASE
   * group only and `alternate` is not in it.
   *
   * Every figure below is arithmetic on the fixture, not a captured run:
   * the standard line is 10 x $100.00 at no markup = $1,000.00, the
   * alternate is 10 x $50.00 = $500.00, and `makeEstimate`'s tax rate is
   * 1000 bps, so a tier holding only the standard line is 100 000 + 10 000
   * = 110 000 cents.
   */
  describe("a proposal tier may contain only base-bid lines", () => {
    async function estimateWithAnAlternate(session: Session): Promise<{ estimateId: string; standardId: string; alternateId: string }> {
      const { estimateId, lineIds } = await makeEstimate(session, [
        { quantity: 10, unitCostCents: 10_000, markupBps: 0 },
        { quantity: 10, unitCostCents: 5_000, markupBps: 0, lineType: "alternate" },
      ]);
      return { estimateId, standardId: lineIds[0]!, alternateId: lineIds[1]! };
    }

    it("refuses an option that includes an alternate, naming the line and what it is", async () => {
      const session = await ownerSession();
      const { estimateId, standardId, alternateId } = await estimateWithAnAlternate(session);

      const rejection = createProposal(
        session,
        estimateId,
        {
          options: [{ tier: "good", title: "Everything", includedLineIds: [standardId, alternateId], upgradeLineIds: [] }],
          paymentSchedule: [{ label: "Due", percentBps: 10_000 }],
        },
        testDb.db,
      );

      await expect(rejection).rejects.toMatchObject({ code: "invalid_options" });
      // The refusal names the line the way an estimator would find it —
      // position and description — and says what it is, per §2's error
      // contract. A bare "invalid_options" would leave them clicking.
      await expect(rejection).rejects.toThrow(/Line 2 "Line" is an alternate/);
      await expect(rejection).rejects.toThrow(/cannot be part of a proposal option/);
    });

    it("refuses it as an UPGRADE line too — an upgrade is offered on the same document with no price of its own", async () => {
      const session = await ownerSession();
      const { estimateId, standardId, alternateId } = await estimateWithAnAlternate(session);

      await expect(
        createProposal(
          session,
          estimateId,
          {
            options: [{ tier: "good", title: "Good", includedLineIds: [standardId], upgradeLineIds: [alternateId] }],
            paymentSchedule: [{ label: "Due", percentBps: 10_000 }],
          },
          testDb.db,
        ),
      ).rejects.toMatchObject({ code: "invalid_options" });
    });

    it("refuses a note as well — it carries no cost, no price and no tax, so a tier holding it would charge nothing for it", async () => {
      const session = await ownerSession();
      const { estimateId, lineIds } = await makeEstimate(session, [
        { quantity: 10, unitCostCents: 10_000, markupBps: 0 },
        { quantity: 1, unitCostCents: 0, markupBps: 0, lineType: "note" },
      ]);

      await expect(
        createProposal(
          session,
          estimateId,
          {
            options: [{ tier: "good", title: "Good", includedLineIds: lineIds, upgradeLineIds: [] }],
            paymentSchedule: [{ label: "Due", percentBps: 10_000 }],
          },
          testDb.db,
        ),
      ).rejects.toThrow(/is a note/);
    });

    it("prices a tier over the base line at the sum of the lines it contains, and the builder offers no checkbox for the alternate", async () => {
      const session = await ownerSession();
      const { estimateId, standardId, alternateId } = await estimateWithAnAlternate(session);

      const created = await createProposal(
        session,
        estimateId,
        {
          options: [{ tier: "good", title: "Good", includedLineIds: [standardId], upgradeLineIds: [] }],
          paymentSchedule: [{ label: "Due", percentBps: 10_000 }],
        },
        testDb.db,
      );

      const builder = await getProposalBuilderData(session, created.id, testDb.db);
      const byId = new Map(builder!.lines.map((line) => [line.id, line]));
      // The tier: $1,000.00 of line plus $100.00 of tax.
      expect(builder!.options[0]!.totalPriceCents).toBe(110_000);
      // Under `line_markup` the matrix's money column is a PRICE, and it is
      // the line's own — which is why it composes (see the case below).
      expect(builder!.lineFigure).toBe("price");
      expect(byId.get(standardId)).toMatchObject({ figureCents: 100_000, eligibleForOption: true, lineType: "standard" });
      // The alternate is still listed, with its own price — it is on the
      // estimate and it is priced on the bid form — and it is marked as one
      // no tier may contain, so the matrix draws no checkbox for it.
      expect(byId.get(alternateId)).toMatchObject({ figureCents: 50_000, eligibleForOption: false, lineType: "alternate" });
      // And the tier's price is the sum of the lines it actually contains,
      // plus their tax — never a line included at zero.
      const includedSum = builder!.lines
        .filter((line) => builder!.options[0]!.includedLineIds.includes(line.id))
        .reduce((sum, line) => sum + line.figureCents, 0);
      expect(includedSum).toBe(100_000);
      expect(builder!.options[0]!.totalPriceCents).toBe(includedSum + 10_000);
    });

    it("and the identity holds for a PROPER SUBSET of the base bid too, which is what Good/Better/Best is", async () => {
      /**
       * H-1's positive half. The sentence this module used to assert — "a
       * tier's total is the sum of the prices of the lines it contains" —
       * was tested only over a tier holding EVERY base line, the one shape
       * where it cannot fail. It fails under `cost_plus` on a subset, which
       * is why the matrix prints costs there (call-site-agreement.test.ts).
       * Under `line_markup` it holds for ANY subset, because a line's
       * allocated price IS its own `customerPriceCents` — and that is the
       * mode every shipped residential proposal is in, so it is worth
       * pinning on a subset rather than on the whole.
       *
       * Three standard lines at 10 x $100, 10 x $50 and 10 x $25, each at the
       * fixture's 2000 bps markup, tax 1000 bps. The markup is what makes
       * this case able to fail on the price/cost distinction at all: prices
       * are 120 000 / 60 000 / 30 000 against costs of 100 000 / 50 000 /
       * 25 000. Good takes the first and the third — 120 000 + 30 000 =
       * 150 000, plus 15 000 of tax = 165 000. The estimate's own base bid is
       * 210 000, so this is emphatically a subset.
       */
      const session = await ownerSession();
      const { estimateId, lineIds } = await makeEstimate(session, [
        { quantity: 10, unitCostCents: 10_000 },
        { quantity: 10, unitCostCents: 5_000 },
        { quantity: 10, unitCostCents: 2_500 },
      ]);

      const created = await createProposal(
        session,
        estimateId,
        {
          options: [
            { tier: "good", title: "Good", includedLineIds: [lineIds[0]!, lineIds[2]!], upgradeLineIds: [] },
            { tier: "best", title: "Best", includedLineIds: lineIds, upgradeLineIds: [] },
          ],
          paymentSchedule: [{ label: "Due", percentBps: 10_000 }],
        },
        testDb.db,
      );

      const builder = await getProposalBuilderData(session, created.id, testDb.db);
      const good = builder!.options.find((option) => option.tier === "good")!;
      const best = builder!.options.find((option) => option.tier === "best")!;
      const printedSum = (option: { includedLineIds: string[] }): number =>
        builder!.lines
          .filter((line) => option.includedLineIds.includes(line.id))
          .reduce((sum, line) => sum + line.figureCents, 0);

      expect(printedSum(good)).toBe(150_000);
      // ...and NOT the cost of those two lines, which is what the matrix
      // prints under `cost_plus` and must not print here.
      expect(printedSum(good)).not.toBe(125_000);
      expect(good.totalPriceCents).toBe(165_000);
      expect(good.totalPriceCents).toBe(printedSum(good) + 15_000);
      // The middle line is in Best and not in Good, and the two tiers differ
      // by exactly it plus its tax — nothing else moves when the scope does.
      expect(printedSum(best)).toBe(210_000);
      expect(best.totalPriceCents).toBe(231_000);
      expect(best.totalPriceCents - good.totalPriceCents).toBe(66_000);
    });

    it("admits a base-bid line as an UPGRADE — the residential idiom for an add, driven rather than only refused", async () => {
      /**
       * Review L-4: the only non-empty `upgradeLineIds` anywhere in `src/`
       * asserted a REFUSAL, so "another tier, or an upgrade line" — the
       * recovery known-limitation 1.28 names — had never been driven
       * successfully by anything. An upgrade is an offer, so it is on the
       * document and NOT in the tier's price.
       */
      const session = await ownerSession();
      const { estimateId, lineIds } = await makeEstimate(session, [
        { quantity: 10, unitCostCents: 10_000, markupBps: 0 },
        { quantity: 10, unitCostCents: 5_000, markupBps: 0 },
      ]);

      const created = await createProposal(
        session,
        estimateId,
        {
          options: [{ tier: "good", title: "Good", includedLineIds: [lineIds[0]!], upgradeLineIds: [lineIds[1]!] }],
          paymentSchedule: [{ label: "Due", percentBps: 10_000 }],
        },
        testDb.db,
      );

      const builder = await getProposalBuilderData(session, created.id, testDb.db);
      const good = builder!.options[0]!;
      expect(good.upgradeLineIds).toEqual([lineIds[1]!]);
      // 100 000 of included line plus its 10 000 of tax. The upgrade's
      // 50 000 is offered, not sold: it is in neither figure.
      expect(good.totalPriceCents).toBe(110_000);
      expect(good.ineligibleLineIds).toEqual([]);

      // And the builder's Save round-trips it, so the checkbox that offers an
      // upgrade is not a checkbox that silently drops one.
      await updateProposalOptions(
        session,
        created.id,
        {
          options: [{ tier: "good", title: "Good", includedLineIds: [lineIds[0]!], upgradeLineIds: [lineIds[1]!] }],
          paymentSchedule: [{ label: "Due", percentBps: 10_000 }],
        },
        testDb.db,
      );
      const saved = await getProposalBuilderData(session, created.id, testDb.db);
      expect(saved!.options[0]!.upgradeLineIds).toEqual([lineIds[1]!]);
      expect(saved!.options[0]!.totalPriceCents).toBe(110_000);
    });

    it("a line already inside a tier cannot BECOME an alternate — and the only thing stopping it lives in another module", async () => {
      /**
       * Review L-1, written down as a tripwire rather than as a comment.
       *
       * Nothing in this module re-validates a stored option when a line's
       * type changes underneath it. Nothing needs to TODAY, and the reason
       * is a chain neither module states: a proposal exists only over an
       * `approved` estimate (`createProposal`), an approved estimate's lines
       * cannot be edited (`assertEditable` in src/modules/estimate/index.ts,
       * `code: "locked"`), and there is no transition out of `approved`.
       *
       * T119 — "re-apply the company pricing defaults to this estimate" — is
       * the nearest thing on the board to letting an approved estimate move,
       * and its own task text already says it must REFUSE on an approved
       * one. This case is what holds if that ever relaxes: it goes red the
       * moment an approved estimate's `line_type` becomes editable, which is
       * the first thing that would silently re-open C1.
       */
      const session = await ownerSession();
      const { estimateId, standardId } = await estimateWithAnAlternate(session);
      await createProposal(
        session,
        estimateId,
        {
          options: [{ tier: "good", title: "Good", includedLineIds: [standardId], upgradeLineIds: [] }],
          paymentSchedule: [{ label: "Due", percentBps: 10_000 }],
        },
        testDb.db,
      );

      await expect(
        updateLine(session, { estimateLineId: standardId, patch: { lineType: "alternate" } }, testDb.db),
      ).rejects.toMatchObject({ code: "locked" });

      const [stored] = await withCompany(
        companyId,
        (tx) => tx.select({ lineType: estimateLine.lineType }).from(estimateLine).where(eq(estimateLine.id, standardId)),
        testDb.db,
      );
      expect(stored!.lineType).toBe("standard");
    });

    it("names a STORED tier that already holds a line no tier may contain — the row written before the refusal existed", async () => {
      /**
       * Review L-2. Both writers refuse such a line now, so this row can only
       * arrive from before the refusal landed (or from a future writer that
       * skips the domain) — written here exactly as the old code would have.
       *
       * The trap it makes: the matrix draws no checkbox for an ineligible
       * line, so the tier LOOKS like it holds one line; `render.ts` still
       * lists both in the signed document's scope; and the stored price
       * charges for neither more nor less than it did. Nothing detected it.
       * `ineligibleLineIds` is that detection, and the builder page prints it
       * by name.
       */
      const session = await ownerSession();
      const { estimateId, standardId, alternateId } = await estimateWithAnAlternate(session);
      const created = await createProposal(
        session,
        estimateId,
        {
          options: [{ tier: "good", title: "Good", includedLineIds: [standardId], upgradeLineIds: [] }],
          paymentSchedule: [{ label: "Due", percentBps: 10_000 }],
        },
        testDb.db,
      );
      await withCompany(
        companyId,
        (tx) =>
          tx
            .update(proposalOption)
            .set({ includedLineIds: [standardId, alternateId] })
            .where(eq(proposalOption.proposalId, created.id)),
        testDb.db,
      );

      const builder = await getProposalBuilderData(session, created.id, testDb.db);
      expect(builder!.options[0]!.ineligibleLineIds).toEqual([alternateId]);
      // The stored price is untouched by the read — detecting it must not
      // silently re-price a document a homeowner may already be looking at.
      expect(builder!.options[0]!.totalPriceCents).toBe(110_000);
      // A tier written through the domain reports nothing.
      const clean = await createProposal(
        session,
        estimateId,
        {
          options: [{ tier: "good", title: "Good", includedLineIds: [standardId], upgradeLineIds: [] }],
          paymentSchedule: [{ label: "Due", percentBps: 10_000 }],
        },
        testDb.db,
      );
      const cleanBuilder = await getProposalBuilderData(session, clean.id, testDb.db);
      expect(cleanBuilder!.options[0]!.ineligibleLineIds).toEqual([]);
    });

    it("the builder's Save path refuses the same tier — the refusal is in the domain, not in the page", async () => {
      const session = await ownerSession();
      const { estimateId, standardId, alternateId } = await estimateWithAnAlternate(session);
      const created = await createProposal(
        session,
        estimateId,
        {
          options: [{ tier: "good", title: "Good", includedLineIds: [standardId], upgradeLineIds: [] }],
          paymentSchedule: [{ label: "Due", percentBps: 10_000 }],
        },
        testDb.db,
      );

      await expect(
        updateProposalOptions(
          session,
          created.id,
          {
            options: [{ tier: "good", title: "Good", includedLineIds: [standardId, alternateId], upgradeLineIds: [] }],
            paymentSchedule: [{ label: "Due", percentBps: 10_000 }],
          },
          testDb.db,
        ),
      ).rejects.toMatchObject({ code: "invalid_options" });
    });
  });

  it("rejects a payment schedule whose percentages don't total 100%", async () => {
    const session = await ownerSession();
    const { estimateId, lineIds } = await makeEstimate(session, [{}]);

    await expect(
      createProposal(
        session,
        estimateId,
        {
          options: [{ tier: "good", title: "Good", includedLineIds: lineIds, upgradeLineIds: [] }],
          paymentSchedule: [{ label: "Deposit", percentBps: 5000 }],
        },
        testDb.db,
      ),
    ).rejects.toMatchObject({ code: "invalid_payment_schedule" });
  });

  it("supersedes the previous live proposal when creating a new one for the same estimate", async () => {
    const session = await ownerSession();
    const { estimateId, lineIds } = await makeEstimate(session, [{}]);
    const optionsParam = { options: [{ tier: "good" as const, title: "Good", includedLineIds: lineIds, upgradeLineIds: [] }], paymentSchedule: [{ label: "Due", percentBps: 10_000 }] };

    const first = await createProposal(session, estimateId, optionsParam, testDb.db);
    const second = await createProposal(session, estimateId, optionsParam, testDb.db);

    const [firstRow] = await withCompany(companyId, (tx) => tx.select().from(proposal).where(eq(proposal.id, first.id)), testDb.db);
    const [secondRow] = await withCompany(companyId, (tx) => tx.select().from(proposal).where(eq(proposal.id, second.id)), testDb.db);
    expect(firstRow).toMatchObject({ status: "superseded", supersededBy: second.id });
    expect(secondRow).toMatchObject({ status: "draft", version: 2 });
  });

  it(
    "code review fix round 1, Finding 2: concurrent createProposal calls for the SAME estimate never leave " +
      "two live proposals — the loser's retry recovers cleanly",
    async () => {
      const session = await ownerSession();
      const { estimateId, lineIds } = await makeEstimate(session, [{}]);
      const optionsParam = {
        options: [{ tier: "good" as const, title: "Good", includedLineIds: lineIds, upgradeLineIds: [] }],
        paymentSchedule: [{ label: "Due", percentBps: 10_000 }],
      };

      // Fired together (not awaited sequentially) so both attempts' "is
      // there a live proposal yet?" read is genuinely in flight at once —
      // whichever ordering the driver actually interleaves at, this proves
      // the OUTCOME the partial unique index + retry loop guarantee: no
      // unhandled rejection, and never two live rows.
      const [a, b] = await Promise.all([
        createProposal(session, estimateId, optionsParam, testDb.db),
        createProposal(session, estimateId, optionsParam, testDb.db),
      ]);

      const rows = await withCompany(companyId, (tx) => tx.select().from(proposal).where(eq(proposal.estimateId, estimateId)), testDb.db);
      expect(rows).toHaveLength(2);
      const liveRows = rows.filter((r) => r.status !== "superseded");
      const supersededRows = rows.filter((r) => r.status === "superseded");
      expect(liveRows).toHaveLength(1); // never two live proposals for one estimate
      expect(supersededRows).toHaveLength(1);
      expect(supersededRows[0]!.supersededBy).toBe(liveRows[0]!.id);
      expect(new Set(rows.map((r) => r.version))).toEqual(new Set([1, 2])); // distinct, sequential versions
      expect(new Set([a.id, b.id])).toEqual(new Set(rows.map((r) => r.id)));
    },
  );

  it("a sales session cannot create a proposal on an estimate they did not create (FR-021, same 'not found' shape as a missing id)", async () => {
    const { estimateId, lineIds } = await makeEstimate(await ownerSession(), [{}]);

    await expect(
      createProposal(
        await salesSession(),
        estimateId,
        { options: [{ tier: "good", title: "Good", includedLineIds: lineIds, upgradeLineIds: [] }], paymentSchedule: [{ label: "Due", percentBps: 10_000 }] },
        testDb.db,
      ),
    ).rejects.toMatchObject({ code: "not_found" });
  });
});

describe("T055 version guard: signed/deposit_paid live proposals can never be superseded", () => {
  it("blocks createProposal with 'already_contracted' when the live proposal is signed", async () => {
    const session = await ownerSession();
    const { estimateId, lineIds } = await makeEstimate(session, [{}]);
    const optionsParam = { options: [{ tier: "good" as const, title: "Good", includedLineIds: lineIds, upgradeLineIds: [] }], paymentSchedule: [{ label: "Due", percentBps: 10_000 }] };
    const first = await createProposal(session, estimateId, optionsParam, testDb.db);
    await withoutTenant((tx) => tx.update(proposal).set({ status: "signed" }).where(eq(proposal.id, first.id)), testDb.db);

    await expect(createProposal(session, estimateId, optionsParam, testDb.db)).rejects.toMatchObject({ code: "already_contracted" });

    // The signed proposal itself is untouched — still 'signed', not superseded.
    const [row] = await withCompany(companyId, (tx) => tx.select({ status: proposal.status, supersededBy: proposal.supersededBy }).from(proposal).where(eq(proposal.id, first.id)), testDb.db);
    expect(row).toEqual({ status: "signed", supersededBy: null });
  });

  it("blocks createProposal with 'already_contracted' when the live proposal is deposit_paid", async () => {
    const session = await ownerSession();
    const { estimateId, lineIds } = await makeEstimate(session, [{}]);
    const optionsParam = { options: [{ tier: "good" as const, title: "Good", includedLineIds: lineIds, upgradeLineIds: [] }], paymentSchedule: [{ label: "Due", percentBps: 10_000 }] };
    const first = await createProposal(session, estimateId, optionsParam, testDb.db);
    await withoutTenant((tx) => tx.update(proposal).set({ status: "deposit_paid" }).where(eq(proposal.id, first.id)), testDb.db);

    await expect(createProposal(session, estimateId, optionsParam, testDb.db)).rejects.toMatchObject({ code: "already_contracted" });
  });

  it("words the refusal in English rather than interpolating the column value", async () => {
    const session = await ownerSession();
    const { estimateId, lineIds } = await makeEstimate(session, [{}]);
    const optionsParam = { options: [{ tier: "good" as const, title: "Good", includedLineIds: lineIds, upgradeLineIds: [] }], paymentSchedule: [{ label: "Due", percentBps: 10_000 }] };
    const first = await createProposal(session, estimateId, optionsParam, testDb.db);
    await withoutTenant((tx) => tx.update(proposal).set({ status: "deposit_paid" }).where(eq(proposal.id, first.id)), testDb.db);

    // It used to read "already has a deposit_paid contract" — the raw enum,
    // underscore and all, in front of the user.
    const error = await createProposal(session, estimateId, optionsParam, testDb.db).then(
      () => new Error("createProposal resolved; expected it to refuse"),
      (e: unknown) => e as Error,
    );
    expect(error.message).toMatch(/already has a signed contract with its deposit paid/);
    expect(error.message).not.toMatch(/deposit_paid/);
  });

  it.each(["expired", "declined"] as const)(
    "still allows createProposal to supersede a live proposal that is %s (the 'request a fresh link' path)",
    async (status) => {
      const session = await ownerSession();
      const { estimateId, lineIds } = await makeEstimate(session, [{}]);
      const optionsParam = { options: [{ tier: "good" as const, title: "Good", includedLineIds: lineIds, upgradeLineIds: [] }], paymentSchedule: [{ label: "Due", percentBps: 10_000 }] };
      const first = await createProposal(session, estimateId, optionsParam, testDb.db);
      await withoutTenant((tx) => tx.update(proposal).set({ status }).where(eq(proposal.id, first.id)), testDb.db);

      const second = await createProposal(session, estimateId, optionsParam, testDb.db);

      const [firstRow] = await withCompany(companyId, (tx) => tx.select({ status: proposal.status, supersededBy: proposal.supersededBy }).from(proposal).where(eq(proposal.id, first.id)), testDb.db);
      expect(firstRow).toEqual({ status: "superseded", supersededBy: second.id });

      // Superseded tokens keep resolving to their own distinct state — not
      // silently reachable/actionable as if they were the new live version.
      const [secondRow] = await withCompany(companyId, (tx) => tx.select({ status: proposal.status, version: proposal.version }).from(proposal).where(eq(proposal.id, second.id)), testDb.db);
      expect(secondRow).toMatchObject({ status: "draft", version: 2 });
    },
  );

  it("still allows createProposal to supersede a live 'sent'/'viewed'/'option_selected' proposal (unchanged prior behavior)", async () => {
    const session = await ownerSession();
    const { estimateId, lineIds } = await makeEstimate(session, [{}]);
    const optionsParam = { options: [{ tier: "good" as const, title: "Good", includedLineIds: lineIds, upgradeLineIds: [] }], paymentSchedule: [{ label: "Due", percentBps: 10_000 }] };
    const first = await createProposal(session, estimateId, optionsParam, testDb.db);
    await withoutTenant((tx) => tx.update(proposal).set({ status: "option_selected" }).where(eq(proposal.id, first.id)), testDb.db);

    const second = await createProposal(session, estimateId, optionsParam, testDb.db);
    const [firstRow] = await withCompany(companyId, (tx) => tx.select({ status: proposal.status }).from(proposal).where(eq(proposal.id, first.id)), testDb.db);
    expect(firstRow).toEqual({ status: "superseded" });
    expect(second.id).not.toBe(first.id);
  });

  /**
   * Fix round 2, Finding 3: the upfront `findContractedProposal` check
   * above reads a SNAPSHOT — under READ COMMITTED, a concurrent
   * `finalizeSignature` could commit `status = 'signed'` on the row in the
   * window between that SELECT and the supersede UPDATE. The production
   * fix guards that UPDATE with `notInArray(status, CONTRACTED_PROPOSAL_
   * STATUSES)` + a `.returning()` rowcount check (src/modules/proposal/
   * index.ts). pglite is a SINGLE, non-concurrent connection (src/test/
   * db.ts's own documented limitation — same one migration 0019's lock-
   * trigger test lives with), so the actual concurrent interleaving can't
   * be reproduced here. What IS provable in-process: the EXACT guarded
   * query shape production code runs — `UPDATE ... WHERE id = ? AND status
   * NOT IN ('signed','deposit_paid') RETURNING id` — correctly matches
   * zero rows against an already-contracted row (proving the guard would
   * catch the race if it landed in that order) and still matches normally
   * against a freely-supersedable one (proving it doesn't over-block the
   * happy path already exercised above).
   */
  it("the guarded supersede UPDATE's exact query shape matches zero rows against an already-signed row, and matches normally otherwise", async () => {
    const session = await ownerSession();
    const { estimateId: signedEstimateId, lineIds: signedLineIds } = await makeEstimate(session, [{}]);
    const optionsParam = (lineIds: string[]) => ({ options: [{ tier: "good" as const, title: "Good", includedLineIds: lineIds, upgradeLineIds: [] }], paymentSchedule: [{ label: "Due", percentBps: 10_000 }] });
    const signedProposal = await createProposal(session, signedEstimateId, optionsParam(signedLineIds), testDb.db);
    await withoutTenant((tx) => tx.update(proposal).set({ status: "signed" }).where(eq(proposal.id, signedProposal.id)), testDb.db);

    const { estimateId: sentEstimateId, lineIds: sentLineIds } = await makeEstimate(session, [{}]);
    const sentProposal = await createProposal(session, sentEstimateId, optionsParam(sentLineIds), testDb.db);

    const guardedUpdate = (id: string) =>
      withCompany(
        companyId,
        (tx) =>
          tx
            .update(proposal)
            .set({ status: "superseded" })
            .where(and(eq(proposal.id, id), notInArray(proposal.status, [...CONTRACTED_PROPOSAL_STATUSES])))
            .returning({ id: proposal.id }),
        testDb.db,
      );

    await expect(guardedUpdate(signedProposal.id)).resolves.toHaveLength(0);
    await expect(guardedUpdate(sentProposal.id)).resolves.toHaveLength(1);

    // The signed row is provably untouched by the zero-row guarded update.
    const [signedRow] = await withCompany(companyId, (tx) => tx.select({ status: proposal.status }).from(proposal).where(eq(proposal.id, signedProposal.id)), testDb.db);
    expect(signedRow).toEqual({ status: "signed" });
  });
});

describe("updateProposalOptions", () => {
  it("replaces a draft proposal's options and payment schedule", async () => {
    const session = await ownerSession();
    const { estimateId, lineIds } = await makeEstimate(session, [{ quantity: 5 }, { quantity: 3 }]);
    const created = await createProposal(
      session,
      estimateId,
      { options: [{ tier: "good", title: "Good", includedLineIds: [lineIds[0]!], upgradeLineIds: [] }], paymentSchedule: [{ label: "Due", percentBps: 10_000 }] },
      testDb.db,
    );

    await updateProposalOptions(
      session,
      created.id,
      {
        options: [
          { tier: "good", title: "Good", includedLineIds: [lineIds[0]!], upgradeLineIds: [] },
          { tier: "better", title: "Better", includedLineIds: lineIds, upgradeLineIds: [] },
        ],
        paymentSchedule: [
          { label: "Deposit", percentBps: 5000 },
          { label: "Balance", percentBps: 5000 },
        ],
      },
      testDb.db,
    );

    const options = await withCompany(companyId, (tx) => tx.select().from(proposalOption).where(eq(proposalOption.proposalId, created.id)), testDb.db);
    expect(options.map((o) => o.tier).sort()).toEqual(["better", "good"]);

    const [row] = await withCompany(companyId, (tx) => tx.select({ paymentSchedule: proposal.paymentSchedule }).from(proposal).where(eq(proposal.id, created.id)), testDb.db);
    expect(row!.paymentSchedule).toEqual([
      { label: "Deposit", percentBps: 5000 },
      { label: "Balance", percentBps: 5000 },
    ]);
  });

  it(
    "code review fix round 1, Finding 3: saving the exact schedule read back from storage (what the fixed " +
      "builder page now does by pre-filling the editor) round-trips to an identical schedule — a mixed " +
      "percent/amount-across-rows-forbidden schedule stays intact, order and all",
    async () => {
      const session = await ownerSession();
      const { estimateId, lineIds } = await makeEstimate(session, [{ quantity: 5 }, { quantity: 3 }, { quantity: 1 }]);
      const originalSchedule = [
        { label: "Deposit", percentBps: 3000 },
        { label: "Progress", percentBps: 3000 },
        { label: "Final", percentBps: 4000 },
      ];
      const created = await createProposal(
        session,
        estimateId,
        { options: [{ tier: "good", title: "Good", includedLineIds: lineIds, upgradeLineIds: [] }], paymentSchedule: originalSchedule },
        testDb.db,
      );

      // Read back exactly what's stored (the same jsonb round-trip the
      // builder page's `parseStoredSchedule` performs from `proposal.
      // payment_schedule`), then feed it straight back in unchanged — this
      // is what "Save" now does when a human edits the option matrix but
      // never touches the payment schedule fields at all.
      const [storedRow] = await withCompany(companyId, (tx) => tx.select({ paymentSchedule: proposal.paymentSchedule }).from(proposal).where(eq(proposal.id, created.id)), testDb.db);
      const readBackSchedule = storedRow!.paymentSchedule as typeof originalSchedule;
      expect(readBackSchedule).toEqual(originalSchedule); // sanity: nothing mutated it between create and read

      await updateProposalOptions(
        session,
        created.id,
        { options: [{ tier: "good", title: "Good", includedLineIds: lineIds, upgradeLineIds: [] }], paymentSchedule: readBackSchedule },
        testDb.db,
      );

      const [afterRow] = await withCompany(companyId, (tx) => tx.select({ paymentSchedule: proposal.paymentSchedule }).from(proposal).where(eq(proposal.id, created.id)), testDb.db);
      expect(afterRow!.paymentSchedule).toEqual(originalSchedule);
    },
  );

  it("blocks editing once the proposal has been sent (not_draft)", async () => {
    const session = await ownerSession();
    const { estimateId, lineIds } = await makeEstimate(session, [{}]);
    const created = await createProposal(
      session,
      estimateId,
      { options: [{ tier: "good", title: "Good", includedLineIds: lineIds, upgradeLineIds: [] }], paymentSchedule: [{ label: "Due", percentBps: 10_000 }] },
      testDb.db,
    );
    await approveAndSend(session, created.id, testDb.db);

    await expect(
      updateProposalOptions(
        session,
        created.id,
        { options: [{ tier: "good", title: "Good", includedLineIds: lineIds, upgradeLineIds: [] }], paymentSchedule: [{ label: "Due", percentBps: 10_000 }] },
        testDb.db,
      ),
    ).rejects.toMatchObject({ code: "not_draft" });
  });
});

describe("getProposalBuilderData / listProposals — FR-021 scope", () => {
  it("returns null for a sales session viewing a proposal on an estimate they don't own", async () => {
    const { estimateId, lineIds } = await makeEstimate(await ownerSession(), [{}]);
    const created = await createProposal(
      await ownerSession(),
      estimateId,
      { options: [{ tier: "good", title: "Good", includedLineIds: lineIds, upgradeLineIds: [] }], paymentSchedule: [{ label: "Due", percentBps: 10_000 }] },
      testDb.db,
    );

    await expect(getProposalBuilderData(await salesSession(), created.id, testDb.db)).resolves.toBeNull();
  });

  it("listProposals: a sales session sees only proposals on estimates they created", async () => {
    const ownerEst = await makeEstimate(await ownerSession(), [{}]);
    await createProposal(
      await ownerSession(),
      ownerEst.estimateId,
      { options: [{ tier: "good", title: "Good", includedLineIds: ownerEst.lineIds, upgradeLineIds: [] }], paymentSchedule: [{ label: "Due", percentBps: 10_000 }] },
      testDb.db,
    );
    const salesEst = await makeEstimate(await salesSession(), [{}]);
    await createProposal(
      await salesSession(),
      salesEst.estimateId,
      { options: [{ tier: "good", title: "Good", includedLineIds: salesEst.lineIds, upgradeLineIds: [] }], paymentSchedule: [{ label: "Due", percentBps: 10_000 }] },
      testDb.db,
    );

    const salesView = await listProposals(await salesSession(), testDb.db);
    expect(salesView.every((p) => p.estimateId !== ownerEst.estimateId || p.estimateId === salesEst.estimateId)).toBe(true);
    expect(salesView.some((p) => p.estimateId === salesEst.estimateId)).toBe(true);
    expect(salesView.some((p) => p.estimateId === ownerEst.estimateId)).toBe(false);

    const ownerView = await listProposals(await ownerSession(), testDb.db);
    expect(ownerView.some((p) => p.estimateId === ownerEst.estimateId)).toBe(true);
    expect(ownerView.some((p) => p.estimateId === salesEst.estimateId)).toBe(true);
  });
});
