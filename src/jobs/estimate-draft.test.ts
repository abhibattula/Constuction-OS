/**
 * AI drafting pipeline (T037), on real Postgres (pglite, zero env vars),
 * with src/modules/ai/draft-estimate.ts's `draftEstimateLines` MOCKED
 * (per group-H-brief.md: "mock the gateway/SDK — zero env"). Proves:
 * server-side pricing authority (a model output can never carry a trusted
 * price; unknown/deleted items are dropped; quantity-sanity clamping),
 * unreviewed-only line replacement (accepted/edited/manual lines are never
 * touched), and every failure path (AI unavailable, invalid identity,
 * ineligible estimate) resolves to `failed` + `draft_error` with the
 * estimate left fully manually editable — never a thrown exception.
 */
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const { draftEstimateLinesMock } = vi.hoisted(() => ({ draftEstimateLinesMock: vi.fn() }));
vi.mock("@/modules/ai/draft-estimate", () => ({ draftEstimateLines: draftEstimateLinesMock }));

import { aiEvent } from "@/db/schema/ai";
import { auditLog } from "@/db/schema/audit";
import { company } from "@/db/schema/company";
import { customer } from "@/db/schema/customer";
import { estimate, estimateLine } from "@/db/schema/estimate";
import { measurementReport } from "@/db/schema/measurement";
import { notification } from "@/db/schema/notification";
import { conditionModifier, estimateLineModifier } from "@/db/schema/conditions";
import { costComponentsForKind, assembly, assemblyItem, crew, priceBookItem } from "@/db/schema/pricebook";
import { property } from "@/db/schema/property";
import { appUser } from "@/db/schema/user";
import { withCompany, withoutTenant } from "@/db";
import { AiUnavailableError } from "@/modules/ai/client";
import { createEstimate, insertAssembly, setPricingMode } from "@/modules/estimate";
import { updateMeasurementQuantities, verifyMeasurementReport } from "@/modules/measurement";
import type { Session } from "@/lib/auth";
import { createTestDb, type TestDb } from "@/test/db";
import { draftResult, type DraftLineInput, type DraftResultOverrides } from "@/test/ai-draft-fixtures";
import { inngest } from "./client";
import { requestAndEnqueueEstimateDraft, runEstimateDraft, type AiSuggestionReview } from "./estimate-draft";

let testDb: TestDb;
let companyId: string;
let ownerId: string;
let propertyId: string;
let measurementReportId: string;
let itemAId: string; // has a matching assembly formula: squares * 3 (=60 for squares=20)
let itemBId: string; // no matching assembly item, defaultMarkupBps null (falls back to company default)
let itemCId: string; // matching assembly formula that STILL applies waste itself (review J LOW 1)
let deletedItemId: string;

async function insertAiEventRow(output: unknown): Promise<string> {
  return withCompany(
    companyId,
    async (tx) => {
      const [row] = await tx
        .insert(aiEvent)
        .values({ companyId, kind: "estimate_draft", model: "claude-opus-5", inputHash: "test", output, disposition: "pending" })
        .returning({ id: aiEvent.id });
      return row!.id;
    },
    testDb.db,
  );
}

/**
 * Wire the mock to resolve with `lines`, backed by a real ai_event row
 * (estimate_line.ai_event_id has a real FK). `advisory` carries the two
 * channels the server READS BUT DOES NOT OBEY (T101/T102) — the suggested
 * condition codes and the model's claimed observations.
 */
async function mockDraftResolvesWith(
  lines: DraftLineInput[],
  advisory: DraftResultOverrides = {},
): Promise<string> {
  const result = draftResult("pending", lines, advisory);
  const aiEventId = await insertAiEventRow({ lines: result.lines });
  draftEstimateLinesMock.mockResolvedValueOnce({ ...result, aiEventId });
  return aiEventId;
}

async function ownerSession(): Promise<Session> {
  return { userId: ownerId, companyId, role: "owner_office" };
}

async function createDraftableEstimate(): Promise<string> {
  const { id } = await createEstimate(
    await ownerSession(),
    { propertyId, jobType: "replacement", measurementReportId },
    testDb.db,
  );
  return id;
}

async function getEstimateRow(estimateId: string) {
  const [row] = await withCompany(companyId, (tx) => tx.select().from(estimate).where(eq(estimate.id, estimateId)), testDb.db);
  return row!;
}

async function getLines(estimateId: string) {
  return withCompany(companyId, (tx) => tx.select().from(estimateLine).where(eq(estimateLine.estimateId, estimateId)), testDb.db);
}

async function getNotifications(userId: string) {
  return withCompany(companyId, (tx) => tx.select().from(notification).where(eq(notification.userId, userId)), testDb.db);
}

beforeAll(async () => {
  testDb = await createTestDb();

  companyId = await withoutTenant(async (tx) => {
    const [row] = await tx
      .insert(company)
      .values({ name: "Estimate Draft Test Co", slug: "estimate-draft-test-co", defaultMarkupBps: 2500 })
      .returning({ id: company.id });
    return row!.id;
  }, testDb.db);

  const setup = await withCompany(
    companyId,
    async (tx) => {
      const [owner] = await tx
        .insert(appUser)
        .values({ companyId, email: "owner@estimate-draft-test.co", name: "Owner", role: "owner_office" })
        .returning({ id: appUser.id });
      const [cust] = await tx.insert(customer).values({ companyId, primaryName: "Draft Test Customer" }).returning({ id: customer.id });
      const [prop] = await tx
        .insert(property)
        .values({ companyId, customerId: cust!.id, addressLine1: "1 Draft Ln", city: "Testville", state: "TX", zip: "78700" })
        .returning({ id: property.id });
      const [mr] = await tx
        .insert(measurementReport)
        .values({
          companyId,
          propertyId: prop!.id,
          provenance: "manual",
          status: "complete",
          squares: 20,
          ridgeFt: 40,
          hipFt: 0,
          valleyFt: 0,
          eaveFt: 100,
          rakeFt: 80,
          penetrationsCount: 2,
          wasteSuggestedBps: 750,
          enteredBy: owner!.id,
        })
        .returning({ id: measurementReport.id });
      const [itemA] = await tx
        .insert(priceBookItem)
        .values({ companyId, kind: "material", name: "Shingle Bundle", unit: "bundle", unitCostCents: 3500, ...costComponentsForKind("material", 3500), defaultMarkupBps: 3000, origin: "manual" })
        .returning({ id: priceBookItem.id });
      const [itemB] = await tx
        .insert(priceBookItem)
        .values({ companyId, kind: "material", name: "Ridge Cap", unit: "bundle", unitCostCents: 1200, ...costComponentsForKind("material", 1200), defaultMarkupBps: null, origin: "manual" })
        .returning({ id: priceBookItem.id });
      const [deletedItem] = await tx
        .insert(priceBookItem)
        .values({
          companyId,
          kind: "material",
          name: "Discontinued Item",
          unit: "ea",
          unitCostCents: 999,
          ...costComponentsForKind("material", 999),
          origin: "manual",
          deletedAt: new Date(),
        })
        .returning({ id: priceBookItem.id });
      // REVIEW J LOW 1 — the un-migrated company. Its own `quantity_formula`
      // still multiplies waste in, which is the state migration 0046
      // deliberately declines to rewrite and `formulaAppliesWaste` exists for.
      const [itemC] = await tx
        .insert(priceBookItem)
        .values({ companyId, kind: "material", name: "Legacy Formula Shingle", unit: "bundle", unitCostCents: 3500, ...costComponentsForKind("material", 3500), defaultMarkupBps: 3000, wasteApplies: true, origin: "manual" })
        .returning({ id: priceBookItem.id });

      const [asm] = await tx.insert(assembly).values({ companyId, name: "Standard Replacement", jobType: "replacement" }).returning({ id: assembly.id });
      await tx.insert(assemblyItem).values({ companyId, assemblyId: asm!.id, priceBookItemId: itemA!.id, quantityFormula: "squares * 3" });
      // Its own assembly, so "Insert assembly" on the one above is untouched.
      const [legacyAsm] = await tx
        .insert(assembly)
        .values({ companyId, name: "Legacy Replacement", jobType: "replacement" })
        .returning({ id: assembly.id });
      await tx.insert(assemblyItem).values({
        companyId,
        assemblyId: legacyAsm!.id,
        priceBookItemId: itemC!.id,
        quantityFormula: "ceil(squares * (1 + waste_bps/10000) * 3)",
      });

      return { ownerId: owner!.id, propertyId: prop!.id, measurementReportId: mr!.id, itemAId: itemA!.id, itemBId: itemB!.id, itemCId: itemC!.id, deletedItemId: deletedItem!.id };
    },
    testDb.db,
  );

  ownerId = setup.ownerId;
  propertyId = setup.propertyId;
  measurementReportId = setup.measurementReportId;
  itemAId = setup.itemAId;
  itemBId = setup.itemBId;
  itemCId = setup.itemCId;
  deletedItemId = setup.deletedItemId;
});

afterAll(async () => {
  await testDb.close();
});

beforeEach(() => {
  vi.clearAllMocks();
});

describe("runEstimateDraft — happy path", () => {
  it("prices lines server-side (ignoring any client-trusted price), falls back to company default markup, marks ready, and notifies", async () => {
    const estimateId = await createDraftableEstimate();
    await mockDraftResolvesWith([
      { price_book_item_id: itemAId, base_quantity: 63, rationale: "20 sq x 3 bundles/sq", confidence: "high" },
      { price_book_item_id: itemBId, base_quantity: 5, rationale: "one per hip/ridge run", confidence: "medium" },
    ]);

    const result = await runEstimateDraft(
      { companyId, estimateId, requestedBy: { userId: ownerId, role: "owner_office" } },
      testDb.db,
    );

    expect(result.status).toBe("ready");
    expect(result.insertedLineIds).toHaveLength(2);
    expect(result.droppedItems).toEqual([]);

    const row = await getEstimateRow(estimateId);
    expect(row.draftStatus).toBe("ready");
    expect(row.draftError).toBeNull();

    const lines = await getLines(estimateId);
    const lineA = lines.find((l) => l.source === `price_book:${itemAId}`);
    const lineB = lines.find((l) => l.source === `price_book:${itemBId}`);
    expect(lineA).toMatchObject({ quantity: 63, unitCostCents: 3500, markupBps: 3000, confidence: "high", reviewState: "unreviewed" });
    // itemB has no defaultMarkupBps -> falls back to company.defaultMarkupBps (2500).
    expect(lineB).toMatchObject({ quantity: 5, unitCostCents: 1200, markupBps: 2500, confidence: "medium", reviewState: "unreviewed" });

    const notifications = await getNotifications(ownerId);
    expect(notifications.some((n) => n.kind === "estimate_draft_ready")).toBe(true);
  });

  it("writes NO line markup on a cost-plus estimate — the catalog default is a margin nobody typed (FR-021)", async () => {
    // Review M1: `addLine` refuses a markup on a cost-plus estimate and this
    // path wrote `price_book_item.default_markup_bps` (3000 here, or the
    // company's 2500) straight onto the row. Under `cost_plus` the margin is
    // recovered at the estimate, so the stored 3000 was the state FR-021
    // declares impossible — `setPricingMode` would refuse the estimate it is
    // already on, and a switch back to `line_markup` would charge a margin
    // nobody typed. Zero moves no money here: the allocation ignores line
    // markup under `cost_plus` (contracts/api.md §1 step 18).
    const estimateId = await createDraftableEstimate();
    await setPricingMode(await ownerSession(), { estimateId, pricingMode: "cost_plus" }, testDb.db);
    await mockDraftResolvesWith([
      { price_book_item_id: itemAId, base_quantity: 63, rationale: "20 sq x 3 bundles/sq", confidence: "high" },
      { price_book_item_id: itemBId, base_quantity: 5, rationale: "one per hip/ridge run", confidence: "medium" },
    ]);

    const result = await runEstimateDraft(
      { companyId, estimateId, requestedBy: { userId: ownerId, role: "owner_office" } },
      testDb.db,
    );

    expect(result.status).toBe("ready");
    const lines = await getLines(estimateId);
    expect(lines).toHaveLength(2);
    // The catalog figures the line_markup case above asserts — 3000 and 2500
    // — are exactly what this must NOT write.
    expect(lines.map((line) => line.markupBps)).toEqual([0, 0]);
    // ...and the cost itself is untouched: this zeroes a margin, not a price.
    expect(lines.find((l) => l.source === `price_book:${itemAId}`)!.unitCostCents).toBe(3500);
  });

  it("attributes each drafted line's cost to the catalog row's own components, and records the item (review N1)", async () => {
    // THE HIGHEST-VOLUME WRITER OF `estimate_line`, and until this test the
    // only one of the six with no guard on its attribution. Deleting
    // `...line.attribution` from src/jobs/estimate-draft.ts left the whole
    // suite green, which would have returned every AI-drafted line to the
    // state FR-038d exists to prevent: five zero components against a real
    // unit cost, and `cost_unclassified = false` asserting that split was
    // attributed.
    //
    // The model supplies neither the price nor the split — both come from
    // the company's own price book, which is the point (constitution II).
    const estimateId = await createDraftableEstimate();
    await mockDraftResolvesWith([
      { price_book_item_id: itemAId, base_quantity: 63, rationale: "20 sq x 3 bundles/sq", confidence: "high" },
    ]);

    await runEstimateDraft({ companyId, estimateId, requestedBy: { userId: ownerId, role: "owner_office" } }, testDb.db);

    const [line] = await getLines(estimateId);
    // itemA is `kind: material` at 3500 — so the whole cost lands in
    // material, classified, and the line points back at the item it was
    // priced from.
    expect(line).toMatchObject({
      materialCostCents: 3500,
      laborCostCents: 0,
      equipmentCostCents: 0,
      subCostCents: 0,
      otherCostCents: 0,
      costUnclassified: false,
      priceBookItemId: itemAId,
      baseQuantity: 63,
      wasteBps: 0,
    });
    expect(
      line!.materialCostCents + line!.laborCostCents + line!.equipmentCostCents + line!.subCostCents + line!.otherCostCents,
    ).toBe(line!.unitCostCents);
  });

  it("drops lines referencing unknown or soft-deleted price_book_item ids, recording the reason, without dropping valid lines", async () => {
    const estimateId = await createDraftableEstimate();
    await mockDraftResolvesWith([
      { price_book_item_id: itemAId, base_quantity: 60, rationale: "valid", confidence: "high" },
      { price_book_item_id: deletedItemId, base_quantity: 1, rationale: "deleted item", confidence: "medium" },
      { price_book_item_id: "00000000-0000-4000-8000-000000000000", base_quantity: 1, rationale: "never existed", confidence: "low" },
    ]);

    const result = await runEstimateDraft({ companyId, estimateId, requestedBy: { userId: ownerId, role: "owner_office" } }, testDb.db);

    expect(result.status).toBe("ready");
    expect(result.insertedLineIds).toHaveLength(1);
    expect(result.droppedItems).toEqual(
      expect.arrayContaining([
        { priceBookItemId: deletedItemId, reason: "unknown_item" },
        { priceBookItemId: "00000000-0000-4000-8000-000000000000", reason: "unknown_item" },
      ]),
    );
  });

  it("drops lines with a non-finite, zero, or negative quantity", async () => {
    const estimateId = await createDraftableEstimate();
    await mockDraftResolvesWith([
      { price_book_item_id: itemAId, base_quantity: 0, rationale: "zero", confidence: "high" },
      { price_book_item_id: itemBId, base_quantity: -5, rationale: "negative", confidence: "high" },
    ]);

    const result = await runEstimateDraft({ companyId, estimateId, requestedBy: { userId: ownerId, role: "owner_office" } }, testDb.db);

    expect(result.status).toBe("ready");
    expect(result.insertedLineIds).toEqual([]);
    expect(result.droppedItems).toEqual(
      expect.arrayContaining([
        { priceBookItemId: itemAId, reason: "invalid_quantity" },
        { priceBookItemId: itemBId, reason: "invalid_quantity" },
      ]),
    );
  });

  it("clamps confidence to 'low' when quantity exceeds 10x the matching assembly's formula-derived value (keeping the line, not dropping it)", async () => {
    const estimateId = await createDraftableEstimate();
    // Matching assembly formula for itemA: squares * 3 = 20 * 3 = 60. 10x = 600. 700 > 600 -> clamp.
    await mockDraftResolvesWith([{ price_book_item_id: itemAId, base_quantity: 700, rationale: "way too many", confidence: "high" }]);

    const result = await runEstimateDraft({ companyId, estimateId, requestedBy: { userId: ownerId, role: "owner_office" } }, testDb.db);

    expect(result.status).toBe("ready");
    expect(result.clampedLineCount).toBe(1);
    const lines = await getLines(estimateId);
    expect(lines[0]).toMatchObject({ quantity: 700, confidence: "low" });
  });

  /**
   * REVIEW J LOW 1 — BOTH SIDES OF THE CLAMP ARE PRE-WASTE, INCLUDING ON A
   * COMPANY WHOSE FORMULA HAS NOT MIGRATED.
   *
   * The comment beside this clamp asserted both sides were pre-waste. The
   * model's side was; the BASELINE was not, on a contractor's own
   * waste-bearing formula — `evaluateFormula` returned the post-waste figure,
   * so the threshold was inflated by the waste factor and the clamp was looser
   * on exactly those companies. The mirror of the bug this group closed, in
   * the same expression.
   *
   * This roof: 20 squares at 750 bps. `ceil(20 * 3) = 60` pre-waste, so the
   * threshold is 600; the raw formula gives `ceil(20 * 1.075 * 3) = 65`, so it
   * used to be 650. 630 falls between them and is the only quantity that can
   * tell the two apart.
   */
  it("clamps against the PRE-waste baseline even when the contractor's own formula still applies waste", async () => {
    await mockDraftResolvesWith([{ price_book_item_id: itemCId, base_quantity: 630, confidence: "high" }]);
    const estimateId = await createDraftableEstimate();
    const result = await runEstimateDraft(
      { companyId, estimateId, requestedBy: { userId: ownerId, role: "owner_office" } },
      testDb.db,
    );

    expect(result.clampedLineCount).toBe(1);
    expect((await getLines(estimateId))[0]!.confidence).toBe("low");
  });

  it("leaves a quantity under the pre-waste threshold alone — the case above is a threshold, not a blanket", async () => {
    await mockDraftResolvesWith([{ price_book_item_id: itemCId, base_quantity: 590, confidence: "high" }]);
    const estimateId = await createDraftableEstimate();
    const result = await runEstimateDraft(
      { companyId, estimateId, requestedBy: { userId: ownerId, role: "owner_office" } },
      testDb.db,
    );

    expect(result.clampedLineCount).toBe(0);
    expect((await getLines(estimateId))[0]!.confidence).toBe("high");
  });

  it("does NOT clamp a large quantity for an item with no matching assembly formula, but caps its confidence at 'medium' (Finding 4b)", async () => {
    const estimateId = await createDraftableEstimate();
    await mockDraftResolvesWith([{ price_book_item_id: itemBId, base_quantity: 700, rationale: "no formula to compare against", confidence: "high" }]);

    const result = await runEstimateDraft({ companyId, estimateId, requestedBy: { userId: ownerId, role: "owner_office" } }, testDb.db);

    expect(result.clampedLineCount).toBe(0); // not clamped (no formula to clamp against)
    const lines = await getLines(estimateId);
    expect(lines[0]).toMatchObject({ confidence: "medium" }); // but never 'high' either
  });

  it("leaves a formula-less item's 'medium'/'low' confidence untouched (the cap only ever pulls 'high' down)", async () => {
    const estimateId = await createDraftableEstimate();
    await mockDraftResolvesWith([{ price_book_item_id: itemBId, base_quantity: 5, rationale: "no formula", confidence: "low" }]);

    await runEstimateDraft({ companyId, estimateId, requestedBy: { userId: ownerId, role: "owner_office" } }, testDb.db);

    const lines = await getLines(estimateId);
    expect(lines[0]).toMatchObject({ confidence: "low" });
  });

  it("drops a line whose quantity exceeds the absolute hard cap (Finding 4a), even for an item WITH a matching formula", async () => {
    const estimateId = await createDraftableEstimate();
    await mockDraftResolvesWith([{ price_book_item_id: itemAId, base_quantity: 1001, rationale: "way too many", confidence: "high" }]);

    const result = await runEstimateDraft({ companyId, estimateId, requestedBy: { userId: ownerId, role: "owner_office" } }, testDb.db);

    expect(result.status).toBe("ready");
    expect(result.insertedLineIds).toEqual([]);
    expect(result.droppedItems).toEqual([{ priceBookItemId: itemAId, reason: "quantity_exceeds_cap" }]);
  });

  it("keeps a quantity exactly AT the hard cap", async () => {
    const estimateId = await createDraftableEstimate();
    await mockDraftResolvesWith([{ price_book_item_id: itemBId, base_quantity: 1000, rationale: "at the cap", confidence: "medium" }]);

    const result = await runEstimateDraft({ companyId, estimateId, requestedBy: { userId: ownerId, role: "owner_office" } }, testDb.db);

    expect(result.insertedLineIds).toHaveLength(1);
    expect(result.droppedItems).toEqual([]);
  });
});

describe("runEstimateDraft — unreviewed-only replacement", () => {
  it("replaces prior UNREVIEWED ai lines, but never touches accepted, edited, or manual lines", async () => {
    const estimateId = await createDraftableEstimate();
    const firstAiEventId = await mockDraftResolvesWith([{ price_book_item_id: itemAId, base_quantity: 60, rationale: "first draft", confidence: "high" }]);
    await runEstimateDraft({ companyId, estimateId, requestedBy: { userId: ownerId, role: "owner_office" } }, testDb.db);
    const afterFirst = await getLines(estimateId);
    expect(afterFirst).toHaveLength(1);
    const firstLineId = afterFirst[0]!.id;

    // Accept it — it must survive the next draft run.
    await withCompany(companyId, (tx) => tx.update(estimateLine).set({ reviewState: "accepted" }).where(eq(estimateLine.id, firstLineId)), testDb.db);
    // Add a manual line too — must also survive.
    const [manualLine] = await withCompany(
      companyId,
      (tx) =>
        tx
          .insert(estimateLine)
          .values({
            companyId,
            estimateId,
            position: 99,
            description: "Manual add",
            quantity: 1,
            baseQuantity: 1,
            unit: "ea",
            unitCostCents: 100,
            otherCostCents: 100,
            costUnclassified: true,
            markupBps: 0,
            source: "manual",
            reviewState: "accepted",
            updatedBy: ownerId,
          })
          .returning({ id: estimateLine.id }),
      testDb.db,
    );

    await mockDraftResolvesWith([{ price_book_item_id: itemBId, base_quantity: 5, rationale: "second draft", confidence: "medium" }]);
    const result = await runEstimateDraft({ companyId, estimateId, requestedBy: { userId: ownerId, role: "owner_office" } }, testDb.db);

    expect(result.status).toBe("ready");
    const finalLines = await getLines(estimateId);
    const ids = finalLines.map((l) => l.id);
    expect(ids).toContain(firstLineId); // accepted line survives
    expect(ids).toContain(manualLine!.id); // manual line survives
    expect(finalLines.find((l) => l.source === `price_book:${itemBId}`)).toBeDefined(); // new unreviewed line landed
    expect(finalLines.find((l) => l.source === `price_book:${itemAId}` && l.id !== firstLineId)).toBeUndefined();
    void firstAiEventId;
  });

  it("a prior run's still-UNREVIEWED ai line is SOFT-rejected on re-draft, never hard-deleted (fix round 1, review finding 2 — the SC-002 denominator must keep it)", async () => {
    const estimateId = await createDraftableEstimate();
    await mockDraftResolvesWith([{ price_book_item_id: itemAId, base_quantity: 60, rationale: "first draft", confidence: "high" }]);
    await runEstimateDraft({ companyId, estimateId, requestedBy: { userId: ownerId, role: "owner_office" } }, testDb.db);
    const afterFirst = await getLines(estimateId);
    expect(afterFirst).toHaveLength(1);
    const staleLineId = afterFirst[0]!.id;
    expect(afterFirst[0]!.reviewState).toBe("unreviewed");

    await mockDraftResolvesWith([{ price_book_item_id: itemBId, base_quantity: 5, rationale: "second draft", confidence: "medium" }]);
    const result = await runEstimateDraft({ companyId, estimateId, requestedBy: { userId: ownerId, role: "owner_office" } }, testDb.db);
    expect(result.status).toBe("ready");

    const finalLines = await getLines(estimateId);
    const stale = finalLines.find((l) => l.id === staleLineId);
    expect(stale).toBeDefined(); // still present —
    expect(stale!.reviewState).toBe("rejected"); // — as a soft rejection
    expect(finalLines.find((l) => l.source === `price_book:${itemBId}`)?.reviewState).toBe("unreviewed");
  });

  it(
    "Finding 2 (group-H fix-round-1): a MANUAL line explicitly carrying review_state='unreviewed' " +
      "(ai_event_id null) survives a re-draft — only ai_event_id IS NOT NULL lines are ever replaced",
    async () => {
      const estimateId = await createDraftableEstimate();
      const [manualUnreviewedLine] = await withCompany(
        companyId,
        (tx) =>
          tx
            .insert(estimateLine)
            .values({
              companyId,
              estimateId,
              position: 1,
              description: "Manual, not-yet-reviewed line",
              quantity: 2,
              baseQuantity: 2,
              unit: "ea",
              unitCostCents: 500,
              otherCostCents: 500,
              costUnclassified: true,
              markupBps: 0,
              source: "manual",
              reviewState: "unreviewed",
              aiEventId: null,
              updatedBy: ownerId,
            })
            .returning({ id: estimateLine.id }),
        testDb.db,
      );

      await mockDraftResolvesWith([{ price_book_item_id: itemAId, base_quantity: 60, rationale: "draft", confidence: "high" }]);
      const result = await runEstimateDraft({ companyId, estimateId, requestedBy: { userId: ownerId, role: "owner_office" } }, testDb.db);

      expect(result.status).toBe("ready");
      const finalLines = await getLines(estimateId);
      expect(finalLines.map((l) => l.id)).toContain(manualUnreviewedLine!.id);
      expect(finalLines.find((l) => l.id === manualUnreviewedLine!.id)?.reviewState).toBe("unreviewed");
    },
  );
});

describe("requestAndEnqueueEstimateDraft (Finding 1a: an enqueue failure must never leave the estimate silently 'queued')", () => {
  it("marks the estimate failed (with a draft_error) when inngest.send throws, and does not itself throw", async () => {
    const estimateId = await createDraftableEstimate();
    const sendSpy = vi.spyOn(inngest, "send").mockRejectedValueOnce(new Error("network blip"));

    await expect(
      requestAndEnqueueEstimateDraft({ userId: ownerId, companyId, role: "owner_office" }, estimateId, testDb.db),
    ).resolves.toBeUndefined();

    const row = await getEstimateRow(estimateId);
    expect(row.draftStatus).toBe("failed");
    expect(row.draftError).toBeTruthy();

    sendSpy.mockRestore();
  });

  it("marks the estimate queued (and calls inngest.send) when the send succeeds", async () => {
    const estimateId = await createDraftableEstimate();
    const sendSpy = vi.spyOn(inngest, "send").mockResolvedValueOnce({ ids: ["evt_1"] });

    await requestAndEnqueueEstimateDraft({ userId: ownerId, companyId, role: "owner_office" }, estimateId, testDb.db);

    expect(sendSpy).toHaveBeenCalledTimes(1);
    const row = await getEstimateRow(estimateId);
    expect(row.draftStatus).toBe("queued");

    sendSpy.mockRestore();
  });
});

describe("runEstimateDraft — failure paths (estimate stays manually editable)", () => {
  it("marks failed + draft_error and notifies on AiUnavailableError, without throwing", async () => {
    const estimateId = await createDraftableEstimate();
    draftEstimateLinesMock.mockRejectedValueOnce(new AiUnavailableError());

    const result = await runEstimateDraft({ companyId, estimateId, requestedBy: { userId: ownerId, role: "owner_office" } }, testDb.db);

    expect(result.status).toBe("failed");
    const row = await getEstimateRow(estimateId);
    expect(row.draftStatus).toBe("failed");
    expect(row.draftError).toBeTruthy();
    expect(row.status).toBe("draft"); // estimate itself is untouched/still editable (FR-009)

    const notifications = await getNotifications(ownerId);
    expect(notifications.some((n) => n.kind === "estimate_draft_failed")).toBe(true);
  });

  it("marks failed on any other draftEstimateLines error too", async () => {
    const estimateId = await createDraftableEstimate();
    draftEstimateLinesMock.mockRejectedValueOnce(new Error("network blip"));

    const result = await runEstimateDraft({ companyId, estimateId, requestedBy: { userId: ownerId, role: "owner_office" } }, testDb.db);

    expect(result.status).toBe("failed");
    expect((await getEstimateRow(estimateId)).draftStatus).toBe("failed");
  });

  it("marks failed (no notify) when the requesting user no longer exists", async () => {
    const estimateId = await createDraftableEstimate();
    const bogusUserId = "00000000-0000-4000-8000-000000000000";

    const result = await runEstimateDraft({ companyId, estimateId, requestedBy: { userId: bogusUserId, role: "owner_office" } }, testDb.db);

    expect(result.status).toBe("failed");
    expect((await getEstimateRow(estimateId)).draftStatus).toBe("failed");
    expect(draftEstimateLinesMock).not.toHaveBeenCalled();
  });

  it("returns skipped-not-found for a nonexistent estimate, without throwing", async () => {
    const bogusEstimateId = "00000000-0000-4000-8000-000000000000";
    const result = await runEstimateDraft({ companyId, estimateId: bogusEstimateId, requestedBy: { userId: ownerId, role: "owner_office" } }, testDb.db);
    expect(result.status).toBe("skipped-not-found");
    expect(draftEstimateLinesMock).not.toHaveBeenCalled();
  });

  it("marks failed when the estimate has no measurement linked (defensive re-check)", async () => {
    const { id: estimateId } = await createEstimate(await ownerSession(), { propertyId, jobType: "replacement" }, testDb.db);
    const result = await runEstimateDraft({ companyId, estimateId, requestedBy: { userId: ownerId, role: "owner_office" } }, testDb.db);
    expect(result.status).toBe("failed");
    expect(draftEstimateLinesMock).not.toHaveBeenCalled();
  });

  it("marks failed when the estimate is a repair job (defensive re-check — FR-007)", async () => {
    const { id: estimateId } = await createEstimate(await ownerSession(), { propertyId, jobType: "repair", measurementReportId }, testDb.db);
    const result = await runEstimateDraft({ companyId, estimateId, requestedBy: { userId: ownerId, role: "owner_office" } }, testDb.db);
    expect(result.status).toBe("failed");
    expect(draftEstimateLinesMock).not.toHaveBeenCalled();
  });
});

/**
 * REVIEW I-6 — the AI draft path is the FOURTH `estimate_line` writer, and
 * until this round it followed none of contracts/api.md §1 steps 2, 3, 5, 6
 * or 10. Two prices for one roof, decided by which button the estimator
 * pressed: "Insert assembly" carried banded labour and real labour hours,
 * "Draft with AI" carried neither.
 *
 * The fixture is deliberately its own company, so the shared one above keeps
 * proving what it already proved (a model output can never carry a price)
 * without a condition or a waste factor in the way.
 */
describe("runEstimateDraft — the pricing contract applies here too (review I-6)", () => {
  let bandedCompanyId: string;
  let bandedSession: Session;
  let bandedPropertyId: string;
  let bandedReportId: string;
  let laborItemId: string;
  let shingleItemId: string;

  beforeAll(async () => {
    bandedCompanyId = await withoutTenant(async (tx) => {
      const [row] = await tx
        .insert(company)
        .values({ name: "Banded AI Co", slug: "banded-ai-co", defaultMarkupBps: 2000 })
        .returning({ id: company.id });
      return row!.id;
    }, testDb.db);

    const setup = await withCompany(
      bandedCompanyId,
      async (tx) => {
        const [owner] = await tx
          .insert(appUser)
          .values({ companyId: bandedCompanyId, email: "owner@banded-ai.co", name: "Owner", role: "owner_office" })
          .returning({ id: appUser.id });
        const [cust] = await tx
          .insert(customer)
          .values({ companyId: bandedCompanyId, primaryName: "Banded Customer" })
          .returning({ id: customer.id });
        const [prop] = await tx
          .insert(property)
          .values({ companyId: bandedCompanyId, customerId: cust!.id, addressLine1: "1 Banded Way", city: "Austin", state: "TX", zip: "78745" })
          .returning({ id: property.id });
        // 10/12, two storeys — the storey band fires against the report the
        // server reads, not against anything the model said.
        const [mr] = await tx
          .insert(measurementReport)
          .values({
            companyId: bandedCompanyId,
            propertyId: prop!.id,
            provenance: "manual",
            status: "complete",
            squares: 20,
            predominantPitch: "10/12",
            pitchRise: 10,
            stories: 2,
            layerCount: 1,
            eaveFt: 100,
            rakeFt: 80,
            wasteSuggestedBps: 1000,
            enteredBy: owner!.id,
          })
          .returning({ id: measurementReport.id });

        const [crewRow] = await tx
          .insert(crew)
          .values({ companyId: bandedCompanyId, name: "AI Crew", size: 4, baseHourlyCents: 3200, burdenBps: 4200, hoursPerDay: 8, origin: "manual" })
          .returning({ id: crew.id });

        const [labor] = await tx
          .insert(priceBookItem)
          .values({
            companyId: bandedCompanyId,
            kind: "labor",
            name: "Install Labor (AI)",
            unit: "sq",
            unitCostCents: 7500,
            ...costComponentsForKind("labor", 7500),
            origin: "manual",
            crewId: crewRow!.id,
            laborBasis: "crew_hours",
            crewHoursPerUnit: 1.5,
            laborCostSource: "derived",
          })
          .returning({ id: priceBookItem.id });

        const [shingle] = await tx
          .insert(priceBookItem)
          .values({
            companyId: bandedCompanyId,
            kind: "material",
            name: "Shingles (AI)",
            unit: "bundle",
            unitCostCents: 3500,
            ...costComponentsForKind("material", 3500),
            origin: "manual",
            wasteApplies: true,
          })
          .returning({ id: priceBookItem.id });

        await tx.insert(conditionModifier).values({
          companyId: bandedCompanyId,
          code: "HIGH_2STORY",
          name: "Two storeys or more",
          category: "story",
          target: "labor",
          factorBps: 1000,
          applyOrder: 20,
          condition: { kind: "compare", var: "stories", op: "gte", value: 2 },
          appliesToKinds: ["labor"],
          origin: "manual",
        });

        return { ownerId: owner!.id, propertyId: prop!.id, reportId: mr!.id, laborItemId: labor!.id, shingleItemId: shingle!.id };
      },
      testDb.db,
    );

    bandedSession = { userId: setup.ownerId, companyId: bandedCompanyId, role: "owner_office" };
    bandedPropertyId = setup.propertyId;
    bandedReportId = setup.reportId;
    laborItemId = setup.laborItemId;
    shingleItemId = setup.shingleItemId;
  });

  async function draftBanded(lines: DraftLineInput[], advisory: DraftResultOverrides = {}) {
    const { id: estimateId } = await createEstimate(
      bandedSession,
      { propertyId: bandedPropertyId, jobType: "replacement", measurementReportId: bandedReportId },
      testDb.db,
    );
    const built = draftResult("pending", lines, advisory);
    const aiEventId = await withCompany(
      bandedCompanyId,
      async (tx) => {
        const [row] = await tx
          .insert(aiEvent)
          .values({ companyId: bandedCompanyId, kind: "estimate_draft", model: "claude-opus-5", inputHash: "banded", output: { lines: built.lines }, disposition: "pending" })
          .returning({ id: aiEvent.id });
        return row!.id;
      },
      testDb.db,
    );
    draftEstimateLinesMock.mockResolvedValueOnce({ ...built, aiEventId });

    const result = await runEstimateDraft(
      { companyId: bandedCompanyId, estimateId, requestedBy: { userId: bandedSession.userId, role: "owner_office" } },
      testDb.db,
    );
    expect(result.status).toBe("ready");

    const rows = await withCompany(
      bandedCompanyId,
      (tx) => tx.select().from(estimateLine).where(eq(estimateLine.estimateId, estimateId)).orderBy(estimateLine.position),
      testDb.db,
    );
    return { estimateId, aiEventId, rows, result };
  }

  it("applies the conditions the measurement earns, and snapshots them", async () => {
    const { rows } = await draftBanded([{ price_book_item_id: laborItemId, base_quantity: 20 }]);
    const line = rows[0]!;

    // 7500 +1000bps = +750 -> 8250. The band is the server's own reading of
    // the report; the model said nothing about storeys.
    expect(line.laborCostCents).toBe(8250);
    expect(line.unitCostCents).toBe(8250);

    const modifiers = await withCompany(
      bandedCompanyId,
      (tx) => tx.select().from(estimateLineModifier).where(eq(estimateLineModifier.estimateLineId, line.id)),
      testDb.db,
    );
    expect(modifiers.map((m) => m.code)).toEqual(["HIGH_2STORY"]);
    expect(modifiers[0]!.deltaCents).toBe(750);
    // Closure on the stored rows: 20 x 7500 = 150000 -> 20 x 8250 = 165000.
    expect(modifiers[0]!.lineDeltaCents).toBe(15_000);
    expect(7500 + modifiers[0]!.deltaCents).toBe(line.laborCostCents);
  });

  it("records the labour hours per-labour-hour overhead divides by", async () => {
    const { rows } = await draftBanded([{ price_book_item_id: laborItemId, base_quantity: 20 }]);
    // 20 x 1.5 crew-hours = 30. Zero here is what FR-005/FR-017 would have
    // divided by on the highest-volume path into an estimate.
    expect(rows[0]!.laborHours).toBe(30);
    expect(rows[0]!.laborHours).not.toBe(0);
  });

  it("applies waste ONCE to the model's pre-waste base_quantity, and lands on the hand-built figure", async () => {
    // THIS CASE HAS NOW PINNED BOTH READINGS, AND THAT HISTORY IS THE POINT.
    //
    // It first asserted `baseQuantity: 60, wasteBps: 1000, quantity: 66` —
    // contracts/api.md §5's pre-waste contract — against a prompt that asked
    // the model for a POST-waste number in five places. Waste was applied
    // twice and a 20-square roof billed 73 bundles where 66 is correct:
    // T038's armed-trap number verbatim, $245.00 over on the largest material
    // line. So it was inverted (review R-1) to pin the post-waste reading the
    // prompt actually produced, with a comment saying the real fix was T099.
    //
    // T099 is this group. The prompt now asks for `base_quantity` and says
    // PRE-waste in the rule that used to say the opposite, the schema renamed
    // the field, `buildEstimateDraftPrompt` withholds any formula that
    // multiplies waste in, and all ten goldens carry pre-waste formulas and
    // pre-waste expectations. So the original assertion is correct again —
    // for the first time, because the thing it describes is now true.
    //
    // BOTH FAILURE DIRECTIONS ARE ASSERTED BELOW. 60 would mean waste was
    // never applied (an under-bill, and `base_quantity` treated as final);
    // 73 would mean it was applied twice.
    const { rows } = await draftBanded([{ price_book_item_id: shingleItemId, base_quantity: 60 }]);
    const line = rows[0]!;
    expect(line.baseQuantity).toBe(60);
    expect(line.wasteBps).toBe(1000);
    // 60 x 1.10 = 66 exactly, on a counted unit.
    expect(line.quantity).toBe(66);
    expect(line.quantity).not.toBe(60);
    expect(line.quantity).not.toBe(73);
  });

  it("leaves a non-waste-taking item's quantity exactly as proposed", async () => {
    const { rows } = await draftBanded([{ price_book_item_id: laborItemId, base_quantity: 20 }]);
    expect(rows[0]!.baseQuantity).toBe(20);
    expect(rows[0]!.wasteBps).toBe(0);
    expect(rows[0]!.quantity).toBe(20);
  });

  it("prices an AI-drafted roof the same as the same roof built by hand", async () => {
    // The property the whole finding is about: two prices for one roof,
    // decided by which button was pressed. They must agree.
    //
    // BOTH PATHS NOW SPEAK THE SAME NUMBER (T099). The assembly's formula
    // produces `ceil(squares * 3) = 60` and the model is asked for the same
    // pre-waste 60; the line applies the contractor's 1000 bps once, on both
    // paths, and both bill 66. The AI path used to have to be handed 66 — the
    // hand-built line's OUTPUT — to make the two agree, which is what a
    // post-waste prompt costs: the two paths agreed only because the test fed
    // the model's side the answer.
    const { rows: aiRows } = await draftBanded([
      { price_book_item_id: laborItemId, base_quantity: 20 },
      { price_book_item_id: shingleItemId, base_quantity: 60 },
    ]);

    const { id: manualEstimateId } = await createEstimate(
      bandedSession,
      { propertyId: bandedPropertyId, jobType: "replacement", measurementReportId: bandedReportId },
      testDb.db,
    );
    const asmId = await withCompany(
      bandedCompanyId,
      async (tx) => {
        const [asm] = await tx
          .insert(assembly)
          .values({ companyId: bandedCompanyId, name: "Banded By Hand", jobType: "replacement" })
          .returning({ id: assembly.id });
        await tx
          .insert(assemblyItem)
          .values({ companyId: bandedCompanyId, assemblyId: asm!.id, priceBookItemId: laborItemId, quantityFormula: "squares", position: 1 });
        await tx
          .insert(assemblyItem)
          .values({ companyId: bandedCompanyId, assemblyId: asm!.id, priceBookItemId: shingleItemId, quantityFormula: "ceil(squares * 3)", position: 2 });
        return asm!.id;
      },
      testDb.db,
    );
    await insertAssembly(bandedSession, { estimateId: manualEstimateId, assemblyId: asmId }, testDb.db);
    const manualRows = await withCompany(
      bandedCompanyId,
      (tx) => tx.select().from(estimateLine).where(eq(estimateLine.estimateId, manualEstimateId)).orderBy(estimateLine.position),
      testDb.db,
    );

    // EVERY COLUMN AGREES NOW, NOT ONLY THE BILLED ONE. Under the post-waste
    // prompt this comparison had to be narrowed to `quantity` alone, because
    // the hand-built line recorded 60 pre-waste at 1000 bps while the AI line
    // recorded 66 at zero — the same billed figure reached by two different
    // stories about where it came from, and only one of them true. With a
    // pre-waste `base_quantity` the provenance matches too, so the wider
    // comparison is the one worth making: an estimator opening the two lines
    // side by side sees the same base, the same waste and the same total.
    const billed = (rows: typeof manualRows) =>
      rows.map((r) => ({
        unitCostCents: r.unitCostCents,
        quantity: r.quantity,
        baseQuantity: r.baseQuantity,
        wasteBps: r.wasteBps,
        laborHours: r.laborHours,
      }));
    expect(billed(aiRows)).toEqual(billed(manualRows));
    // And the shingle line really is the one that could have diverged.
    expect(aiRows.find((r) => r.description.startsWith("Shingles"))!.quantity).toBe(66);
    expect(manualRows.find((r) => r.description.startsWith("Shingles"))!.quantity).toBe(66);
  });
});

/**
 * THE ADVISORY CHANNELS THE SERVER DOES NOT OBEY (T101, T102, T104).
 *
 * contracts/api.md §5.2-§5.3 and FR-040/FR-041/FR-042, on a company built to
 * put every case on one roof at once:
 *
 *   * `STEEP_GT` reads `pitch_rise >= 8` and the report says 6/12, so a
 *     predicate DEFINITELY fails;
 *   * `HIGH_2STORY` reads `stories >= 2` and the report says 2, so a
 *     predicate DEFINITELY holds — whether or not the model mentions it;
 *   * `LAYERS_2` reads `layer_count` and the report RECORDS NOTHING, so the
 *     predicate is unevaluable — which is the only state a model-supplied
 *     value could ever change, and therefore the only one worth guarding.
 *
 * SC-008 lives in the third. A model returning `layer_count: 2` on a company
 * carrying a two-layer band adds a fifth to the labour on every tear-off
 * line. No price was returned, no schema was violated, and the resulting line
 * is indistinguishable from one the server priced off the contractor's own
 * report — which is exactly why "the AI must not return a price" (FR-039) is
 * not the whole rule.
 */
describe("server authority over the model's advisory output (T101/T102, contracts/api.md §5.2-§5.3)", () => {
  let authCompanyId: string;
  let authSession: Session;
  let authPropertyId: string;
  let authReportId: string;
  let authLaborItemId: string;
  let authMaterialItemId: string;

  beforeAll(async () => {
    authCompanyId = await withoutTenant(async (tx) => {
      const [row] = await tx
        .insert(company)
        .values({ name: "AI Authority Co", slug: "ai-authority-co", defaultMarkupBps: 2000 })
        .returning({ id: company.id });
      return row!.id;
    }, testDb.db);

    const setup = await withCompany(
      authCompanyId,
      async (tx) => {
        const [owner] = await tx
          .insert(appUser)
          .values({ companyId: authCompanyId, email: "owner@ai-authority.co", name: "Owner", role: "owner_office" })
          .returning({ id: appUser.id });
        const [cust] = await tx
          .insert(customer)
          .values({ companyId: authCompanyId, primaryName: "Authority Customer" })
          .returning({ id: customer.id });
        const [prop] = await tx
          .insert(property)
          .values({ companyId: authCompanyId, customerId: cust!.id, addressLine1: "1 Authority Rd", city: "Austin", state: "TX", zip: "78704" })
          .returning({ id: property.id });
        // 6/12, two storeys, AND NO LAYER COUNT AT ALL. The last of those is
        // the fixture's whole point: `layer_count` is left NULL so the layers
        // band is UNEVALUABLE rather than merely unmatched, which is the only
        // state a model-supplied value could ever change.
        const [mr] = await tx
          .insert(measurementReport)
          .values({
            companyId: authCompanyId,
            propertyId: prop!.id,
            provenance: "manual",
            status: "complete",
            squares: 20,
            predominantPitch: "6/12",
            pitchRise: 6,
            stories: 2,
            eaveFt: 100,
            rakeFt: 80,
            enteredBy: owner!.id,
          })
          .returning({ id: measurementReport.id });

        const [labor] = await tx
          .insert(priceBookItem)
          .values({
            companyId: authCompanyId,
            kind: "labor",
            name: "Install Labor (authority)",
            unit: "sq",
            unitCostCents: 10_000,
            ...costComponentsForKind("labor", 10_000),
            origin: "manual",
          })
          .returning({ id: priceBookItem.id });
        const [material] = await tx
          .insert(priceBookItem)
          .values({
            companyId: authCompanyId,
            kind: "material",
            name: "Shingles (authority)",
            unit: "bundle",
            unitCostCents: 3500,
            ...costComponentsForKind("material", 3500),
            origin: "manual",
          })
          .returning({ id: priceBookItem.id });

        await tx.insert(conditionModifier).values([
          {
            companyId: authCompanyId,
            code: "STEEP_GT",
            name: "Steep slope, 8/12 and above",
            category: "pitch",
            target: "labor",
            factorBps: 2500,
            applyOrder: 10,
            condition: { kind: "compare", var: "pitch_rise", op: "gte", value: 8 },
            appliesToKinds: ["labor"],
            origin: "manual",
          },
          {
            companyId: authCompanyId,
            code: "HIGH_2STORY",
            name: "Two storeys or more",
            category: "story",
            target: "labor",
            factorBps: 1000,
            applyOrder: 20,
            condition: { kind: "compare", var: "stories", op: "gte", value: 2 },
            appliesToKinds: ["labor"],
            origin: "manual",
          },
          {
            companyId: authCompanyId,
            code: "LAYERS_2",
            name: "Tear-off, two existing layers",
            category: "layers",
            target: "labor",
            factorBps: 2000,
            applyOrder: 30,
            condition: { kind: "compare", var: "layer_count", op: "gte", value: 2 },
            appliesToKinds: ["labor"],
            origin: "manual",
          },
          {
            // A SECOND band reading the SAME unrecorded field. One line, one
            // hold — `heldLineCount` counts lines held, not predicates that
            // could not be read, and with a single layers band the two
            // numbers coincided and nothing could tell them apart.
            companyId: authCompanyId,
            code: "LAYERS_3",
            name: "Tear-off, three existing layers",
            category: "layers",
            target: "labor",
            factorBps: 3500,
            applyOrder: 40,
            condition: { kind: "compare", var: "layer_count", op: "gte", value: 3 },
            appliesToKinds: ["labor"],
            origin: "manual",
          },
          {
            // A BAND ON A VARIABLE THIS PRODUCT HAS NO COLUMN FOR.
            // `condition_modifier.condition` is jsonb and its schema declares
            // `var: z.string().min(1)` — no whitelist — so this is a state a
            // contractor's own catalog can reach. It can never be evaluated,
            // so it never prices anything; what it CAN do is put a word in a
            // `missingVars` list, which is what the case below is for.
            companyId: authCompanyId,
            code: "VIBE_CHECK",
            name: "A band naming a field this product does not record",
            category: "other",
            target: "labor",
            factorBps: 500,
            applyOrder: 50,
            condition: { kind: "compare", var: "roof_vibe", op: "gte", value: 5 },
            appliesToKinds: ["labor"],
            origin: "manual",
          },
        ]);

        return { ownerId: owner!.id, propertyId: prop!.id, reportId: mr!.id, laborItemId: labor!.id, materialItemId: material!.id };
      },
      testDb.db,
    );

    authSession = { userId: setup.ownerId, companyId: authCompanyId, role: "owner_office" };
    authPropertyId = setup.propertyId;
    authReportId = setup.reportId;
    authLaborItemId = setup.laborItemId;
    authMaterialItemId = setup.materialItemId;
  });

  async function draftAuthority(lines: DraftLineInput[], advisory: DraftResultOverrides = {}) {
    const { id: estimateId } = await createEstimate(
      authSession,
      { propertyId: authPropertyId, jobType: "replacement", measurementReportId: authReportId },
      testDb.db,
    );
    const built = draftResult("pending", lines, advisory);
    const aiEventId = await withCompany(
      authCompanyId,
      async (tx) => {
        const [row] = await tx
          .insert(aiEvent)
          .values({
            companyId: authCompanyId,
            kind: "estimate_draft",
            model: "claude-opus-5",
            inputHash: "authority",
            output: { lines: built.lines },
            disposition: "pending",
          })
          .returning({ id: aiEvent.id });
        return row!.id;
      },
      testDb.db,
    );
    draftEstimateLinesMock.mockResolvedValueOnce({ ...built, aiEventId });

    const result = await runEstimateDraft(
      { companyId: authCompanyId, estimateId, requestedBy: { userId: authSession.userId, role: "owner_office" } },
      testDb.db,
    );
    expect(result.status).toBe("ready");

    const loaded = await withCompany(
      authCompanyId,
      async (tx) => {
        const lineRows = await tx
          .select()
          .from(estimateLine)
          .where(eq(estimateLine.estimateId, estimateId))
          .orderBy(estimateLine.position);
        const modifierRows = await tx
          .select()
          .from(estimateLineModifier)
          .where(eq(estimateLineModifier.companyId, authCompanyId));
        const [event] = await tx.select().from(aiEvent).where(eq(aiEvent.id, aiEventId));
        return {
          rows: lineRows,
          modifiers: modifierRows.filter((m) => lineRows.some((l) => l.id === m.estimateLineId)),
          review: event!.suggestionReview as AiSuggestionReview,
        };
      },
      testDb.db,
    );
    return { estimateId, aiEventId, result, ...loaded };
  }

  it("evaluates every predicate itself: a suggested code whose predicate FAILS is recorded as rejected and applied to nothing", async () => {
    const { rows, modifiers, review } = await draftAuthority(
      [{ price_book_item_id: authLaborItemId, base_quantity: 20 }],
      { modifierCodesSuggested: ["STEEP_GT"] },
    );

    // Not applied: no snapshot row, and the labour cost carries the storey
    // band ONLY (10000 + 10% = 11000). With STEEP_GT's 2500 bps obeyed on top
    // it would be 13750.
    expect(modifiers.map((m) => m.code)).toEqual(["HIGH_2STORY"]);
    expect(rows[0]!.laborCostCents).toBe(11_000);
    expect(rows[0]!.laborCostCents).not.toBe(13_750);

    // Recorded, with the SERVER's own reason rather than a generic refusal.
    expect(review.modifierCodes.suggested).toEqual(["STEEP_GT"]);
    expect(review.modifierCodes.accepted).toEqual([]);
    expect(review.modifierCodes.rejected).toHaveLength(1);
    expect(review.modifierCodes.rejected[0]!.code).toBe("STEEP_GT");
    expect(review.modifierCodes.rejected[0]!.reason).toMatch(/pitch/i);
  });

  it("applies a matching condition the model never suggested — the model is advisory in BOTH directions (§5.2)", async () => {
    const { rows, modifiers, review } = await draftAuthority([
      { price_book_item_id: authLaborItemId, base_quantity: 20 },
    ]);

    expect(modifiers.map((m) => m.code)).toEqual(["HIGH_2STORY"]);
    expect(rows[0]!.laborCostCents).toBe(11_000);
    // ...and the record says so, rather than leaving the model's suggestions
    // looking like the universe of conditions considered.
    expect(review.modifierCodes.appliedUnsuggested).toEqual(["HIGH_2STORY"]);
    expect(review.modifierCodes.suggested).toEqual([]);
  });

  it("records a suggestion the report DOES support as accepted, not merely as silence", async () => {
    const { review } = await draftAuthority(
      [{ price_book_item_id: authLaborItemId, base_quantity: 20 }],
      { modifierCodesSuggested: ["HIGH_2STORY"] },
    );

    expect(review.modifierCodes.accepted.map((entry) => entry.code)).toEqual(["HIGH_2STORY"]);
    expect(review.modifierCodes.rejected).toEqual([]);
    expect(review.modifierCodes.appliedUnsuggested).toEqual([]);
    // REVIEW J, R18 — and the sentence matters as much as the verdict. This
    // reason is what a contractor reads for WHY a band the model named was
    // applied, and it says the REPORT satisfied the predicate. Replacing it
    // with "the model suggested it" — the assertion the whole of §5.2 exists
    // to deny — used to leave the suite green.
    expect(review.modifierCodes.accepted[0]!.reason).toBe(
      "the measurement report's own values satisfy this condition",
    );
  });

  /**
   * REVIEW J, R3 — the suggestion list is deduplicated, and nothing pinned it.
   * A model naming the same code twice must not produce two rejections of one
   * judgement, or a `suggested` list that disagrees with its own partition.
   */
  it("counts a code the model named twice as one suggestion", async () => {
    const { review } = await draftAuthority(
      [{ price_book_item_id: authLaborItemId, base_quantity: 20 }],
      { modifierCodesSuggested: ["STEEP_GT", "STEEP_GT", "HIGH_2STORY"] },
    );

    expect(review.modifierCodes.suggested).toEqual(["STEEP_GT", "HIGH_2STORY"]);
    expect(review.modifierCodes.rejected.map((entry) => entry.code)).toEqual(["STEEP_GT"]);
    expect(review.modifierCodes.accepted.map((entry) => entry.code)).toEqual(["HIGH_2STORY"]);
  });

  /**
   * REVIEW J, R12 — WHAT THE MODEL IS SHOWN, AND THE WIDENING THAT MAKES §5.2
   * AND §5.3 WORTH COMPLYING WITH.
   *
   * T099 widened the measurement the loader builds from a narrow prompt object
   * to the whole vocabulary, including the condition fields. That is what makes
   * `modifier_codes_suggested` worth reading (the model can see `stories` for
   * itself) and `conditions_observed` possible to mean anything (it reports what
   * the report does NOT record, which a model cannot identify while the
   * recorded fields are hidden from it — it would report `layer_count` on every
   * roof, including the ones that already have it).
   *
   * Narrowing it back left the whole suite green.
   */
  it("shows the model the whole measurement vocabulary, condition fields included", async () => {
    await draftAuthority([{ price_book_item_id: authLaborItemId, base_quantity: 20 }]);

    const shown = draftEstimateLinesMock.mock.calls.at(-1)![0].measurement as Record<string, unknown>;
    // The condition fields, which the pre-T099 object did not carry.
    expect(shown.stories).toBe(2);
    expect(shown.pitch_rise).toBe(6);
    expect(shown.access_rating).toBeNull();
    // NULL is the fact worth showing: "nobody measured this" is exactly what
    // an observation is supposed to be about.
    expect(shown).toHaveProperty("layer_count");
    expect(shown.layer_count).toBeNull();
    // ...and no private storage key rode along with them.
    expect(shown).not.toHaveProperty("report_document_url");
    expect(shown).not.toHaveProperty("reportDocumentUrl");
  });

  it("rejects a suggested code this company has no condition for, saying that is why (FR-042)", async () => {
    const { modifiers, review } = await draftAuthority(
      [{ price_book_item_id: authLaborItemId, base_quantity: 20 }],
      { modifierCodesSuggested: ["NO_SUCH_BAND"] },
    );

    expect(modifiers.map((m) => m.code)).toEqual(["HIGH_2STORY"]);
    expect(review.modifierCodes.rejected).toHaveLength(1);
    expect(review.modifierCodes.rejected[0]!.code).toBe("NO_SUCH_BAND");
    expect(review.modifierCodes.rejected[0]!.reason).toMatch(/no active condition with this code/i);
    // AND NOT ALSO ACCEPTED. A code with no condition behind it was never
    // evaluated, and a governance record that lists it as accepted claims a
    // judgement the server did not make. Asserting only the rejection let a
    // mutation record it in both lists at once.
    expect(review.modifierCodes.accepted).toEqual([]);
  });

  it("every suggested code lands in exactly one of accepted or rejected — the record has no gaps and no double-counting", async () => {
    // The invariant behind FR-042's "with the reason, alongside those that
    // were accepted": the two lists PARTITION what the model suggested. A
    // code in neither is a suggestion the record forgot; a code in both is a
    // record that says two things about one judgement.
    const { review } = await draftAuthority(
      [{ price_book_item_id: authLaborItemId, base_quantity: 20 }],
      { modifierCodesSuggested: ["HIGH_2STORY", "STEEP_GT", "NO_SUCH_BAND"] },
    );

    const accepted = review.modifierCodes.accepted.map((entry) => entry.code);
    const rejected = review.modifierCodes.rejected.map((entry) => entry.code);
    expect([...accepted, ...rejected].sort()).toEqual([...review.modifierCodes.suggested].sort());
    expect(accepted.filter((code) => rejected.includes(code))).toEqual([]);
    // Non-vacuity: this case really does exercise both sides.
    expect(accepted).toEqual(["HIGH_2STORY"]);
    expect(rejected.sort()).toEqual(["NO_SUCH_BAND", "STEEP_GT"]);
  });

  it("SC-008: a model-supplied layer_count NEVER produces an applied modifier, and never touches the report", async () => {
    const before = await withCompany(
      authCompanyId,
      (tx) => tx.select().from(measurementReport).where(eq(measurementReport.id, authReportId)),
      testDb.db,
    );
    expect(before[0]!.layerCount).toBeNull(); // non-vacuity: the field really is empty

    const { rows, modifiers, review } = await draftAuthority(
      [{ price_book_item_id: authLaborItemId, base_quantity: 20 }],
      { conditionsObserved: { layer_count: 2 } },
    );

    // THE ASSERTION THIS WHOLE GROUP IS FOR. LAYERS_2 is 2000 bps of labour:
    // obeying the model would price this tear-off at 13200 a square instead
    // of 11000, on a fact no human ever entered, through a channel that
    // carries no price and violates no schema.
    expect(modifiers.map((m) => m.code)).toEqual(["HIGH_2STORY"]);
    expect(modifiers.map((m) => m.code)).not.toContain("LAYERS_2");
    expect(modifiers.map((m) => m.code)).not.toContain("LAYERS_3");
    expect(rows[0]!.laborCostCents).toBe(11_000);
    expect(rows[0]!.laborCostCents).not.toBe(13_200);

    // ...and the report is untouched, which is what keeps the confirmation
    // path (below) the only way a value like this can ever move money.
    const after = await withCompany(
      authCompanyId,
      (tx) => tx.select().from(measurementReport).where(eq(measurementReport.id, authReportId)),
      testDb.db,
    );
    expect(after[0]!.layerCount).toBeNull();
    expect(after[0]!.updatedAt).toEqual(before[0]!.updatedAt);

    // FR-041's second half: it is presented for confirmation, and the lines
    // it would have affected are held at low confidence until it is.
    //
    // ONE line, ONE hold — and that is worth asserting, because TWO bands
    // (`LAYERS_2` and `LAYERS_3`) failed to read `layer_count` on this single
    // line. `heldLineCount` counts lines held; counting unreadable predicates
    // instead would say 2 here, and an estimator reading "2 lines held" on an
    // estimate with one line has been told something false.
    expect(review.measurementSuggestions).toEqual([
      { field: "layer_count", value: 2, status: "awaiting_confirmation", heldLineCount: 1, recordedValue: null },
    ]);
    expect(rows[0]!.confidence).toBe("low");
  });

  it("holds ONLY the lines whose conditions actually turn on the observed field", async () => {
    const { rows, review } = await draftAuthority(
      [
        { price_book_item_id: authLaborItemId, base_quantity: 20, confidence: "medium" },
        { price_book_item_id: authMaterialItemId, base_quantity: 60, confidence: "medium" },
      ],
      { conditionsObserved: { layer_count: 2 } },
    );

    const labour = rows.find((r) => r.priceBookItemId === authLaborItemId)!;
    const material = rows.find((r) => r.priceBookItemId === authMaterialItemId)!;
    // LAYERS_2 is scoped to `labor` kinds, so on the material line it failed
    // for a reason that has nothing to do with `layer_count` — its price
    // could not have moved, so holding it would be noise in the one signal
    // "Accept all high-confidence" reads.
    expect(labour.confidence).toBe("low");
    expect(material.confidence).toBe("medium");
    expect(review.measurementSuggestions[0]!.heldLineCount).toBe(1);
  });

  it("changes nothing, and holds nothing, when no measurement was observed at all", async () => {
    const { rows, review } = await draftAuthority([
      { price_book_item_id: authLaborItemId, base_quantity: 20, confidence: "medium" },
    ]);

    expect(rows[0]!.confidence).toBe("medium");
    expect(review.measurementSuggestions).toEqual([]);
  });

  it("does not offer to replace a value the report already records (§5.3 is for the NULL field)", async () => {
    const { rows, review } = await draftAuthority(
      [{ price_book_item_id: authLaborItemId, base_quantity: 20, confidence: "medium" }],
      { conditionsObserved: { stories: 5 } },
    );

    // `stories` is 2 on the report and the band already fired on it. The
    // model's 5 is recorded and does nothing — offering an estimator a choice
    // between the number they entered and the number the model guessed, on a
    // screen headed "the AI observed", is how a verified measurement gets
    // quietly replaced.
    //
    // AND `recordedValue` SAYS WHICH OF TWO FACTS THIS IS (review J, the §5
    // ruling). `already_recorded` flattened "the AI agrees with you" and "the
    // AI thinks your report is wrong" into one word, and the second is the
    // single most useful thing this channel can tell an estimator. Nothing is
    // offered as a swap either way; the disagreement is only said.
    expect(review.measurementSuggestions).toEqual([
      { field: "stories", value: 5, status: "already_recorded", heldLineCount: 0, recordedValue: 2 },
    ]);
    expect(rows[0]!.confidence).toBe("medium");
    expect(rows[0]!.laborCostCents).toBe(11_000);
  });

  it("records the report's own number beside an observation that AGREES with it too", async () => {
    // The other half of the same pair — and the non-vacuity for the case
    // above, which would pass on a field that simply always echoed the model.
    const { rows, review } = await draftAuthority(
      [{ price_book_item_id: authLaborItemId, base_quantity: 20, confidence: "medium" }],
      { conditionsObserved: { stories: 2 } },
    );

    expect(review.measurementSuggestions).toEqual([
      { field: "stories", value: 2, status: "already_recorded", heldLineCount: 0, recordedValue: 2 },
    ]);
    // Same price either way: neither agreement nor contradiction moves a cent.
    expect(rows[0]!.laborCostCents).toBe(11_000);
  });

  it("does not credit a hold to an observation that could not have caused it", async () => {
    // `VIBE_CHECK` cannot be evaluated for want of `roof_vibe`, and the model
    // claims to have observed exactly that word. But `roof_vibe` is not a
    // measurement field, so confirming it is not a thing a human could do and
    // it can hold nothing — the hold on this line is `layer_count`'s. A count
    // that walked every `missingVars` entry on a held line would credit both,
    // and an estimator would be told a word the product does not record is
    // keeping a line at low confidence.
    const { rows, review } = await draftAuthority(
      [{ price_book_item_id: authLaborItemId, base_quantity: 20 }],
      { conditionsObserved: { layer_count: 2, roof_vibe: 7 } },
    );

    expect(rows[0]!.confidence).toBe("low"); // held — by layer_count
    const byField = new Map(review.measurementSuggestions.map((entry) => [entry.field, entry]));
    expect(byField.get("layer_count")).toEqual({
      field: "layer_count",
      value: 2,
      status: "awaiting_confirmation",
      heldLineCount: 1,
      recordedValue: null,
    });
    expect(byField.get("roof_vibe")).toEqual({
      field: "roof_vibe",
      value: 7,
      status: "not_a_measurement_field",
      heldLineCount: 0,
      recordedValue: null,
    });
  });

  it("records an observation that is not a measurement field at all, rather than dropping it (FR-042)", async () => {
    const { review } = await draftAuthority(
      [{ price_book_item_id: authLaborItemId, base_quantity: 20 }],
      { conditionsObserved: { roof_vibe: 7 } },
    );

    expect(review.measurementSuggestions).toEqual([
      { field: "roof_vibe", value: 7, status: "not_a_measurement_field", heldLineCount: 0, recordedValue: null },
    ]);
  });

  it("the ONLY way an observation moves money is a human confirming it, through the path that clears verification", async () => {
    // A separate property and report, so the shared fixture above keeps its
    // NULL `layer_count` for every other case in this block.
    const { propertyId: confirmPropertyId, reportId: confirmReportId } = await withCompany(
      authCompanyId,
      async (tx) => {
        const [cust] = await tx
          .insert(customer)
          .values({ companyId: authCompanyId, primaryName: "Confirming Customer" })
          .returning({ id: customer.id });
        const [prop] = await tx
          .insert(property)
          .values({ companyId: authCompanyId, customerId: cust!.id, addressLine1: "2 Authority Rd", city: "Austin", state: "TX", zip: "78704" })
          .returning({ id: property.id });
        const [mr] = await tx
          .insert(measurementReport)
          .values({
            companyId: authCompanyId,
            propertyId: prop!.id,
            provenance: "manual",
            status: "complete",
            squares: 20,
            predominantPitch: "6/12",
            pitchRise: 6,
            stories: 2,
            eaveFt: 100,
            rakeFt: 80,
            enteredBy: authSession.userId,
          })
          .returning({ id: measurementReport.id });
        return { propertyId: prop!.id, reportId: mr!.id };
      },
      testDb.db,
    );

    // Someone signed off on these numbers.
    await verifyMeasurementReport(authSession, confirmReportId, testDb.db);

    async function draftAgainstConfirmable(advisory: DraftResultOverrides) {
      const { id: estimateId } = await createEstimate(
        authSession,
        { propertyId: confirmPropertyId, jobType: "replacement", measurementReportId: confirmReportId },
        testDb.db,
      );
      const built = draftResult("pending", [{ price_book_item_id: authLaborItemId, base_quantity: 20 }], advisory);
      const aiEventId = await withCompany(
        authCompanyId,
        async (tx) => {
          const [row] = await tx
            .insert(aiEvent)
            .values({
              companyId: authCompanyId,
              kind: "estimate_draft",
              model: "claude-opus-5",
              inputHash: "confirmable",
              output: { lines: built.lines },
              disposition: "pending",
            })
            .returning({ id: aiEvent.id });
          return row!.id;
        },
        testDb.db,
      );
      draftEstimateLinesMock.mockResolvedValueOnce({ ...built, aiEventId });
      const result = await runEstimateDraft(
        { companyId: authCompanyId, estimateId, requestedBy: { userId: authSession.userId, role: "owner_office" } },
        testDb.db,
      );
      expect(result.status).toBe("ready");
      return withCompany(
        authCompanyId,
        async (tx) => {
          const lineRows = await tx.select().from(estimateLine).where(eq(estimateLine.estimateId, estimateId));
          const modifierRows = await tx
            .select()
            .from(estimateLineModifier)
            .where(eq(estimateLineModifier.estimateLineId, lineRows[0]!.id));
          return { line: lineRows[0]!, codes: modifierRows.map((m) => m.code).sort() };
        },
        testDb.db,
      );
    }

    // 1. The model asserts it. Nothing moves, and the sign-off survives — the
    //    AI path writes no measurement column, so there is nothing here that
    //    could clear a verifier's name behind their back.
    const asserted = await draftAgainstConfirmable({ conditionsObserved: { layer_count: 2 } });
    expect(asserted.codes).toEqual(["HIGH_2STORY"]);
    expect(asserted.line.laborCostCents).toBe(11_000);
    const stillVerified = await withCompany(
      authCompanyId,
      (tx) => tx.select().from(measurementReport).where(eq(measurementReport.id, confirmReportId)),
      testDb.db,
    );
    expect(stillVerified[0]!.verifiedBy).toBe(authSession.userId);

    // 2. A human confirms it, through the existing path — which clears the
    //    verification, because the numbers are no longer the ones signed off.
    await updateMeasurementQuantities(
      authSession,
      { measurementReportId: confirmReportId, quantities: { layerCount: 2 } },
      testDb.db,
    );
    const afterConfirm = await withCompany(
      authCompanyId,
      (tx) => tx.select().from(measurementReport).where(eq(measurementReport.id, confirmReportId)),
      testDb.db,
    );
    expect(afterConfirm[0]!.layerCount).toBe(2);
    expect(afterConfirm[0]!.verifiedBy).toBeNull();

    // 3. NOW the band applies — on the report's own value, and with the model
    //    saying nothing at all this time.
    const confirmed = await draftAgainstConfirmable({});
    expect(confirmed.codes).toEqual(["HIGH_2STORY", "LAYERS_2"]);
    // 10000 -> +10% -> 11000 -> +20% -> 13200.
    expect(confirmed.line.laborCostCents).toBe(13_200);
  });

  it("refuses a line type the model may not assign, rather than repricing an allowance as ordinary work (§5.5)", async () => {
    const { rows, result } = await draftAuthority([
      { price_book_item_id: authLaborItemId, base_quantity: 20 },
      // `line_type` is typed to the three permitted values, so a fourth can
      // only arrive from something that is not the schema — a replayed event,
      // an older payload, a future pipeline. That boundary is what this check
      // guards, and the cast is how the test reaches it.
      { price_book_item_id: authMaterialItemId, base_quantity: 60, line_type: "allowance" as never },
    ]);

    expect(rows).toHaveLength(1);
    expect(rows[0]!.priceBookItemId).toBe(authLaborItemId);
    expect(result.droppedItems).toEqual([
      { priceBookItemId: authMaterialItemId, reason: "line_type_not_ai_assignable" },
    ]);
  });

  it("writes through the two line types the model MAY assign besides standard", async () => {
    const { rows } = await draftAuthority([
      { price_book_item_id: authLaborItemId, base_quantity: 20, line_type: "unit_price" },
      { price_book_item_id: authMaterialItemId, base_quantity: 60, line_type: "note" },
    ]);

    expect(rows.find((r) => r.priceBookItemId === authLaborItemId)!.lineType).toBe("unit_price");
    expect(rows.find((r) => r.priceBookItemId === authMaterialItemId)!.lineType).toBe("note");
  });

  /**
   * REVIEW J MEDIUM 1 - FR-042'S LOUDEST HALF.
   *
   * "System MUST record every AI suggestion that was rejected, with the reason."
   * The refused CODES had a home from T101. The refused LINES had none: they
   * reached `RunEstimateDraftResult` and then `logger.info` in the Inngest
   * wrapper, and no further. So the model proposed a line, the server would not
   * write it, and nothing durable said which one or why - while "the AI thought
   * this roof was steep and we disagreed" was on a screen.
   */
  it("records the lines it REFUSED to write, with the reason, on the ai_event and in the audit row", async () => {
    const { review, estimateId } = await draftAuthority([
      { price_book_item_id: authLaborItemId, base_quantity: 20 },
      { price_book_item_id: authMaterialItemId, base_quantity: 60, line_type: "allowance" as never },
      { price_book_item_id: "00000000-0000-4000-8000-000000000042", base_quantity: 5 },
    ]);

    expect(review.droppedLines).toEqual([
      { priceBookItemId: authMaterialItemId, reason: "line_type_not_ai_assignable" },
      { priceBookItemId: "00000000-0000-4000-8000-000000000042", reason: "unknown_item" },
    ]);

    // The same facts in the contractor's own trail, which is the record that
    // outlives any `ai_event` retention policy.
    const applied = await withCompany(
      authCompanyId,
      (tx) => tx.select().from(auditLog).where(eq(auditLog.entityId, estimateId)),
      testDb.db,
    );
    const row = applied.find((entry) => entry.action === "ai_draft_applied")!;
    expect((row.newValue as { droppedLines: unknown[] }).droppedLines).toHaveLength(2);
  });

  it("records a zero refusal count as a real answer, not as an absence", async () => {
    // No assembly formula in this company's catalog, so the 10x clamp cannot
    // fire and the zero is a fact rather than an accident.
    const quiet = await draftAuthority([{ price_book_item_id: authLaborItemId, base_quantity: 20 }]);
    expect(quiet.review.clampedLineCount).toBe(0);
    expect(quiet.review.droppedLines).toEqual([]);
  });

  /**
   * REVIEW J MEDIUM 4 - THE RECORDED REASON MUST NOT DEPEND ON WHICH LINE THE
   * MODEL LISTED FIRST.
   *
   * `LAYERS_2` is scoped to `labor` and reads a `layer_count` this report
   * leaves NULL. On the material line `selectConditions` refuses it with "it
   * applies only to labor items"; on the labour line, with the predicate's own
   * verdict about the roof. The reason used to be whichever line came first, so
   * one estimate had two possible answers to "why did you refuse the model's
   * suggestion" - and one of them is true of a LINE and false of the estimate.
   */
  it("records the reason about the ROOF, in either order the model lists its lines", async () => {
    const labourFirst = await draftAuthority(
      [
        { price_book_item_id: authLaborItemId, base_quantity: 20 },
        { price_book_item_id: authMaterialItemId, base_quantity: 60 },
      ],
      { modifierCodesSuggested: ["LAYERS_2"] },
    );
    const materialFirst = await draftAuthority(
      [
        { price_book_item_id: authMaterialItemId, base_quantity: 60 },
        { price_book_item_id: authLaborItemId, base_quantity: 20 },
      ],
      { modifierCodesSuggested: ["LAYERS_2"] },
    );

    const reasonOf = (review: AiSuggestionReview) =>
      review.modifierCodes.rejected.find((verdict) => verdict.code === "LAYERS_2")!.reason;

    expect(reasonOf(labourFirst.review)).toBe(reasonOf(materialFirst.review));
    // Non-vacuity: the kind-scoping sentence really was available on one of the
    // two lines, so this is a choice between two sentences rather than the only
    // one there was.
    expect(reasonOf(materialFirst.review)).not.toContain("labor items");
    expect(reasonOf(materialFirst.review)).toContain("this report records no existing layer count");
  });

  /**
   * REVIEW J MEDIUM 3 and LOW 6 - WHAT AN ESTIMATOR CAN ACTUALLY BE ASKED TO
   * CONFIRM.
   *
   * The observable set was the FORMULA vocabulary, and three of those keys are
   * derived in `buildFormulaValues` rather than stored. `pitch_multiplier` has
   * no column, no key on `updateMeasurementQuantities`, and no way at all for a
   * human to confirm it - and an observation of it held a line at low
   * confidence until they did. `waste_bps` is `waste_suggested_bps` under its
   * formula name, a NOT NULL column, so it was inert by accident of a
   * nullability rather than by design.
   */
  it("refuses to treat a DERIVED formula identifier as a measurement a human could confirm", async () => {
    const { review, rows } = await draftAuthority(
      [{ price_book_item_id: authLaborItemId, base_quantity: 20 }],
      { conditionsObserved: { pitch_multiplier: 1.4, field_squares: 18, waste_bps: 2500 } },
    );

    expect(review.measurementSuggestions.map((entry) => [entry.field, entry.status, entry.heldLineCount])).toEqual([
      ["pitch_multiplier", "not_a_measurement_field", 0],
      ["field_squares", "not_a_measurement_field", 0],
      ["waste_bps", "not_a_measurement_field", 0],
    ]);
    // And nothing is held on any of them: a field nobody can confirm must never
    // hold a line, because the hold would have no way out.
    expect(rows.every((row) => row.confidence !== "low")).toBe(true);
  });

  it("still treats a real, human-editable measurement column as confirmable", async () => {
    // The other side of the same set - non-vacuity for the case above.
    const { review } = await draftAuthority(
      [{ price_book_item_id: authLaborItemId, base_quantity: 20 }],
      { conditionsObserved: { layer_count: 2 } },
    );

    expect(review.measurementSuggestions[0]).toMatchObject({ field: "layer_count", status: "awaiting_confirmation" });
  });

  /**
   * REVIEW J LOW 5 - a value the classifier cannot read is recorded, exactly as
   * a word it cannot read already was. Unreachable from a real model call, whose
   * schema types `conditions_observed` as `Record<string, number>`; reachable
   * from a replayed event, which is the boundary the writer-side `line_type`
   * check exists for.
   */
  it("records an observation whose VALUE could not be read, rather than dropping it", async () => {
    const { review } = await draftAuthority(
      [{ price_book_item_id: authLaborItemId, base_quantity: 20 }],
      { conditionsObserved: { layer_count: Number.POSITIVE_INFINITY } },
    );

    expect(review.measurementSuggestions).toEqual([
      { field: "layer_count", value: null, status: "unreadable_value", heldLineCount: 0, recordedValue: null },
    ]);
  });
});
