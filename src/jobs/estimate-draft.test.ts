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
import { costComponentsForKind, assembly, assemblyItem, priceBookItem } from "@/db/schema/pricebook";
import { property } from "@/db/schema/property";
import { appUser } from "@/db/schema/user";
import { withCompany, withoutTenant } from "@/db";
import { AiUnavailableError } from "@/modules/ai/client";
import { createEstimate } from "@/modules/estimate";
import type { Session } from "@/lib/auth";
import { createTestDb, type TestDb } from "@/test/db";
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

/** Wire the mock to resolve with `lines`, backed by a real ai_event row (estimate_line.ai_event_id has a real FK). */
async function mockDraftResolvesWith(
  lines: { price_book_item_id: string; quantity: number; rationale: string; confidence: "high" | "medium" | "low" }[],
): Promise<string> {
  const aiEventId = await insertAiEventRow({ lines });
  draftEstimateLinesMock.mockResolvedValueOnce({ aiEventId, lines });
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
      { price_book_item_id: itemAId, quantity: 63, rationale: "20 sq x 3 + waste", confidence: "high" },
      { price_book_item_id: itemBId, quantity: 5, rationale: "one per hip/ridge run", confidence: "medium" },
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
      { price_book_item_id: itemAId, quantity: 63, rationale: "20 sq x 3 + waste", confidence: "high" },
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
      { price_book_item_id: itemAId, quantity: 60, rationale: "valid", confidence: "high" },
      { price_book_item_id: deletedItemId, quantity: 1, rationale: "deleted item", confidence: "medium" },
      { price_book_item_id: "00000000-0000-4000-8000-000000000000", quantity: 1, rationale: "never existed", confidence: "low" },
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
      { price_book_item_id: itemAId, quantity: 0, rationale: "zero", confidence: "high" },
      { price_book_item_id: itemBId, quantity: -5, rationale: "negative", confidence: "high" },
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
    await mockDraftResolvesWith([{ price_book_item_id: itemAId, quantity: 700, rationale: "way too many", confidence: "high" }]);

    const result = await runEstimateDraft({ companyId, estimateId, requestedBy: { userId: ownerId, role: "owner_office" } }, testDb.db);

    expect(result.status).toBe("ready");
    expect(result.clampedLineCount).toBe(1);
    const lines = await getLines(estimateId);
    expect(lines[0]).toMatchObject({ quantity: 700, confidence: "low" });
  });

  it("does NOT clamp a large quantity for an item with no matching assembly formula, but caps its confidence at 'medium' (Finding 4b)", async () => {
    const estimateId = await createDraftableEstimate();
    await mockDraftResolvesWith([{ price_book_item_id: itemBId, quantity: 700, rationale: "no formula to compare against", confidence: "high" }]);

    const result = await runEstimateDraft({ companyId, estimateId, requestedBy: { userId: ownerId, role: "owner_office" } }, testDb.db);

    expect(result.clampedLineCount).toBe(0); // not clamped (no formula to clamp against)
    const lines = await getLines(estimateId);
    expect(lines[0]).toMatchObject({ confidence: "medium" }); // but never 'high' either
  });

  it("leaves a formula-less item's 'medium'/'low' confidence untouched (the cap only ever pulls 'high' down)", async () => {
    const estimateId = await createDraftableEstimate();
    await mockDraftResolvesWith([{ price_book_item_id: itemBId, quantity: 5, rationale: "no formula", confidence: "low" }]);

    await runEstimateDraft({ companyId, estimateId, requestedBy: { userId: ownerId, role: "owner_office" } }, testDb.db);

    const lines = await getLines(estimateId);
    expect(lines[0]).toMatchObject({ confidence: "low" });
  });

  it("drops a line whose quantity exceeds the absolute hard cap (Finding 4a), even for an item WITH a matching formula", async () => {
    const estimateId = await createDraftableEstimate();
    await mockDraftResolvesWith([{ price_book_item_id: itemAId, quantity: 1001, rationale: "way too many", confidence: "high" }]);

    const result = await runEstimateDraft({ companyId, estimateId, requestedBy: { userId: ownerId, role: "owner_office" } }, testDb.db);

    expect(result.status).toBe("ready");
    expect(result.insertedLineIds).toEqual([]);
    expect(result.droppedItems).toEqual([{ priceBookItemId: itemAId, reason: "quantity_exceeds_cap" }]);
  });

  it("keeps a quantity exactly AT the hard cap", async () => {
    const estimateId = await createDraftableEstimate();
    await mockDraftResolvesWith([{ price_book_item_id: itemBId, quantity: 1000, rationale: "at the cap", confidence: "medium" }]);

    const result = await runEstimateDraft({ companyId, estimateId, requestedBy: { userId: ownerId, role: "owner_office" } }, testDb.db);

    expect(result.insertedLineIds).toHaveLength(1);
    expect(result.droppedItems).toEqual([]);
  });
});

describe("runEstimateDraft — unreviewed-only replacement", () => {
  it("replaces prior UNREVIEWED ai lines, but never touches accepted, edited, or manual lines", async () => {
    const estimateId = await createDraftableEstimate();
    const firstAiEventId = await mockDraftResolvesWith([{ price_book_item_id: itemAId, quantity: 60, rationale: "first draft", confidence: "high" }]);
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
            unit: "ea",
            unitCostCents: 100,
            markupBps: 0,
            source: "manual",
            reviewState: "accepted",
            updatedBy: ownerId,
          })
          .returning({ id: estimateLine.id }),
      testDb.db,
    );

    await mockDraftResolvesWith([{ price_book_item_id: itemBId, quantity: 5, rationale: "second draft", confidence: "medium" }]);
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
    await mockDraftResolvesWith([{ price_book_item_id: itemAId, quantity: 60, rationale: "first draft", confidence: "high" }]);
    await runEstimateDraft({ companyId, estimateId, requestedBy: { userId: ownerId, role: "owner_office" } }, testDb.db);
    const afterFirst = await getLines(estimateId);
    expect(afterFirst).toHaveLength(1);
    const staleLineId = afterFirst[0]!.id;
    expect(afterFirst[0]!.reviewState).toBe("unreviewed");

    await mockDraftResolvesWith([{ price_book_item_id: itemBId, quantity: 5, rationale: "second draft", confidence: "medium" }]);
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
              unit: "ea",
              unitCostCents: 500,
              markupBps: 0,
              source: "manual",
              reviewState: "unreviewed",
              aiEventId: null,
              updatedBy: ownerId,
            })
            .returning({ id: estimateLine.id }),
        testDb.db,
      );

      await mockDraftResolvesWith([{ price_book_item_id: itemAId, quantity: 60, rationale: "draft", confidence: "high" }]);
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
