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
import type { Session } from "@/lib/auth";
import { createTestDb, type TestDb } from "@/test/db";
import { draftResult, type DraftLineInput, type DraftResultOverrides } from "@/test/ai-draft-fixtures";
import { inngest } from "./client";
import { requestAndEnqueueEstimateDraft, runEstimateDraft } from "./estimate-draft";

let testDb: TestDb;
let companyId: string;
let ownerId: string;
let propertyId: string;
let measurementReportId: string;
let itemAId: string; // has a matching assembly formula: squares * 3 (=60 for squares=20)
let itemBId: string; // no matching assembly item, defaultMarkupBps null (falls back to company default)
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
      const [asm] = await tx.insert(assembly).values({ companyId, name: "Standard Replacement", jobType: "replacement" }).returning({ id: assembly.id });
      await tx.insert(assemblyItem).values({ companyId, assemblyId: asm!.id, priceBookItemId: itemA!.id, quantityFormula: "squares * 3" });

      return { ownerId: owner!.id, propertyId: prop!.id, measurementReportId: mr!.id, itemAId: itemA!.id, itemBId: itemB!.id, deletedItemId: deletedItem!.id };
    },
    testDb.db,
  );

  ownerId = setup.ownerId;
  propertyId = setup.propertyId;
  measurementReportId = setup.measurementReportId;
  itemAId = setup.itemAId;
  itemBId = setup.itemBId;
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
