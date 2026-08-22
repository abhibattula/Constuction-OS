/**
 * Disposition engine (T039, group-H-brief.md binding decision 4), on real
 * Postgres (pglite, zero env vars): accept/reject/edit/acceptAllHighConfidence
 * each update review_state + the linked ai_event.disposition atomically +
 * audit, plus getProposalReadiness (FR-008).
 */
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { withCompany, withoutTenant } from "@/db";
import { aiEvent } from "@/db/schema/ai";
import { auditLog } from "@/db/schema/audit";
import { company } from "@/db/schema/company";
import { customer } from "@/db/schema/customer";
import { estimateLine, unclassifiedLineCost } from "@/db/schema/estimate";
import { measurementReport } from "@/db/schema/measurement";
import { costComponentsForKind, assembly, assemblyItem, priceBookItem } from "@/db/schema/pricebook";
import { property } from "@/db/schema/property";
import { appUser } from "@/db/schema/user";
import type { Session } from "@/lib/auth";
import { createTestDb, type TestDb } from "@/test/db";
import { approve, createEstimate, EstimateDomainError, getWithLines, insertAssembly } from "./index";
import {
  acceptAllHighConfidence,
  acceptLine,
  editLine,
  getProposalReadiness,
  rejectLine,
  setLineReviewState,
} from "./dispositions";

let testDb: TestDb;
let ownerSession: Session;
let salesSession: Session;
let otherSalesSession: Session;
let propertyId: string;
let measurementReportId: string;
let regularItemId: string;
let baselineItemId: string;
let baselineAssemblyId: string;
let regularAssemblyId: string;

beforeAll(async () => {
  testDb = await createTestDb();

  const companyId = await withoutTenant(async (tx) => {
    const [row] = await tx
      .insert(company)
      .values({ name: "Dispositions Test Co", slug: "dispositions-test-co" })
      .returning({ id: company.id });
    return row!.id;
  }, testDb.db);

  const setup = await withCompany(
    companyId,
    async (tx) => {
      const [owner] = await tx
        .insert(appUser)
        .values({ companyId, email: "owner@dispositions-test.co", name: "Owner", role: "owner_office" })
        .returning({ id: appUser.id });
      const [sales] = await tx
        .insert(appUser)
        .values({ companyId, email: "sales@dispositions-test.co", name: "Sales", role: "sales" })
        .returning({ id: appUser.id });
      const [otherSales] = await tx
        .insert(appUser)
        .values({ companyId, email: "other-sales@dispositions-test.co", name: "Other Sales", role: "sales" })
        .returning({ id: appUser.id });
      const [cust] = await tx
        .insert(customer)
        .values({ companyId, primaryName: "Dispositions Customer" })
        .returning({ id: customer.id });
      const [prop] = await tx
        .insert(property)
        .values({ companyId, customerId: cust!.id, addressLine1: "1 Disposition Ln", city: "Testville", state: "TX", zip: "78700" })
        .returning({ id: property.id });
      const [regularItem] = await tx
        .insert(priceBookItem)
        .values({ companyId, kind: "material", name: "Company Shingle", unit: "bundle", unitCostCents: 3500, ...costComponentsForKind("material", 3500), origin: "manual", baselineLabeled: false })
        .returning({ id: priceBookItem.id });
      const [baselineItem] = await tx
        .insert(priceBookItem)
        .values({ companyId, kind: "material", name: "Baseline Shingle", unit: "bundle", unitCostCents: 3000, ...costComponentsForKind("material", 3000), origin: "baseline", baselineLabeled: true })
        .returning({ id: priceBookItem.id });
      const [mr] = await tx
        .insert(measurementReport)
        .values({ companyId, propertyId: prop!.id, provenance: "manual", status: "complete", squares: 20, enteredBy: owner!.id })
        .returning({ id: measurementReport.id });
      // Finding 3 fixtures: an assembly whose one item IS baseline_labeled,
      // and one whose one item is NOT — insertAssembly writes source
      // `assembly:<id>` (referencing the assembly, not the item), which is
      // exactly the case getProposalReadiness previously could not resolve.
      const [baselineAsm] = await tx
        .insert(assembly)
        .values({ companyId, name: "Baseline Assembly", jobType: "replacement" })
        .returning({ id: assembly.id });
      await tx.insert(assemblyItem).values({ companyId, assemblyId: baselineAsm!.id, priceBookItemId: baselineItem!.id, quantityFormula: "squares" });
      const [regularAsm] = await tx
        .insert(assembly)
        .values({ companyId, name: "Regular Assembly", jobType: "replacement" })
        .returning({ id: assembly.id });
      await tx.insert(assemblyItem).values({ companyId, assemblyId: regularAsm!.id, priceBookItemId: regularItem!.id, quantityFormula: "squares" });

      return {
        ownerId: owner!.id,
        salesId: sales!.id,
        otherSalesId: otherSales!.id,
        propertyId: prop!.id,
        measurementReportId: mr!.id,
        regularItemId: regularItem!.id,
        baselineItemId: baselineItem!.id,
        baselineAssemblyId: baselineAsm!.id,
        regularAssemblyId: regularAsm!.id,
      };
    },
    testDb.db,
  );

  ownerSession = { userId: setup.ownerId, companyId, role: "owner_office" };
  salesSession = { userId: setup.salesId, companyId, role: "sales" };
  otherSalesSession = { userId: setup.otherSalesId, companyId, role: "sales" };
  measurementReportId = setup.measurementReportId;
  baselineAssemblyId = setup.baselineAssemblyId;
  regularAssemblyId = setup.regularAssemblyId;
  propertyId = setup.propertyId;
  regularItemId = setup.regularItemId;
  baselineItemId = setup.baselineItemId;
});

afterAll(async () => {
  await testDb.close();
});

/** Insert a `pending`-then-completed ai_event whose output names every given price_book_item_id, mirroring what src/modules/ai/draft-estimate.ts's aiCall writes. */
async function insertAiEvent(
  session: Session,
  lines: { priceBookItemId: string; baseQuantity: number; rationale: string; confidence: "high" | "medium" | "low" }[],
): Promise<string> {
  return withCompany(
    session.companyId,
    async (tx) => {
      const [row] = await tx
        .insert(aiEvent)
        .values({
          companyId: session.companyId,
          kind: "estimate_draft",
          model: "claude-opus-5",
          inputHash: "test-hash",
          // The shape `estimateDraftOutputSchema` actually produces (T099):
          // a PRE-waste `base_quantity`, never a `quantity`. Nothing reads
          // this blob back, which is exactly why it could go stale quietly.
          output: {
            lines: lines.map((l) => ({
              price_book_item_id: l.priceBookItemId,
              base_quantity: l.baseQuantity,
              rationale: l.rationale,
              confidence: l.confidence,
            })),
          },
          disposition: "pending",
        })
        .returning({ id: aiEvent.id });
      return row!.id;
    },
    testDb.db,
  );
}

interface InsertLineParams {
  estimateId: string;
  session: Session;
  priceBookItemId: string;
  source: string;
  reviewState: "unreviewed" | "accepted" | "edited" | "rejected";
  confidence?: "high" | "medium" | "low" | null;
  aiEventId?: string | null;
  quantity?: number;
  unitCostCents?: number;
}

async function insertLine(params: InsertLineParams): Promise<string> {
  return withCompany(
    params.session.companyId,
    async (tx) => {
      const [row] = await tx
        .insert(estimateLine)
        .values({
          companyId: params.session.companyId,
          estimateId: params.estimateId,
          position: 1,
          description: "Test line",
          quantity: params.quantity ?? 10,
          // Migration 0048 enforces both the pre-waste quantity and the
          // component sum on every row, from every writer — a fixture that
          // names a quantity and a total and leaves the rest to the column
          // defaults is no longer storable. `unclassifiedLineCost` is what
          // `addLine` writes for exactly this shape.
          baseQuantity: params.quantity ?? 10,
          unit: "bundle",
          unitCostCents: params.unitCostCents ?? 3500,
          ...unclassifiedLineCost(params.unitCostCents ?? 3500),
          markupBps: 2000,
          confidence: params.confidence ?? null,
          source: params.source,
          reviewState: params.reviewState,
          aiEventId: params.aiEventId ?? null,
          updatedBy: params.session.userId,
        })
        .returning({ id: estimateLine.id });
      return row!.id;
    },
    testDb.db,
  );
}

async function getLine(lineId: string) {
  const [row] = await withCompany(ownerSession.companyId, (tx) => tx.select().from(estimateLine).where(eq(estimateLine.id, lineId)), testDb.db);
  return row!;
}

async function getAiEvent(id: string) {
  const [row] = await withCompany(ownerSession.companyId, (tx) => tx.select().from(aiEvent).where(eq(aiEvent.id, id)), testDb.db);
  return row!;
}

describe("acceptLine", () => {
  it("sets review_state=accepted, ai_event.disposition=accepted, and writes an audit row", async () => {
    const { id: estimateId } = await createEstimate(ownerSession, { propertyId, jobType: "replacement" }, testDb.db);
    const aiEventId = await insertAiEvent(ownerSession, [{ priceBookItemId: regularItemId, baseQuantity: 60, rationale: "20 sq x 3", confidence: "high" }]);
    const lineId = await insertLine({
      estimateId,
      session: ownerSession,
      priceBookItemId: regularItemId,
      source: `price_book:${regularItemId}`,
      reviewState: "unreviewed",
      confidence: "high",
      aiEventId,
    });

    const result = await acceptLine(ownerSession, { estimateLineId: lineId }, testDb.db);

    expect((await getLine(lineId)).reviewState).toBe("accepted");
    expect((await getAiEvent(aiEventId)).disposition).toBe("accepted");
    expect(result.totals.lineCount).toBe(1);

    const audits = await withCompany(ownerSession.companyId, (tx) => tx.select().from(auditLog).where(eq(auditLog.entityId, lineId)), testDb.db);
    expect(audits.some((a) => a.action === "line_accepted")).toBe(true);
  });

  it("works on a manual line with no ai_event (no-op on the ai_event side)", async () => {
    const { id: estimateId } = await createEstimate(ownerSession, { propertyId, jobType: "replacement" }, testDb.db);
    const lineId = await insertLine({ estimateId, session: ownerSession, priceBookItemId: regularItemId, source: "manual", reviewState: "accepted" });

    await expect(acceptLine(ownerSession, { estimateLineId: lineId }, testDb.db)).resolves.toBeDefined();
  });

  it("rejects with code 'locked' on an approved estimate", async () => {
    const { id: estimateId } = await createEstimate(ownerSession, { propertyId, jobType: "replacement" }, testDb.db);
    const lineId = await insertLine({ estimateId, session: ownerSession, priceBookItemId: regularItemId, source: "manual", reviewState: "accepted" });
    await approve(ownerSession, estimateId, testDb.db);

    await expect(acceptLine(ownerSession, { estimateLineId: lineId }, testDb.db)).rejects.toBeInstanceOf(EstimateDomainError);
    await expect(acceptLine(ownerSession, { estimateLineId: lineId }, testDb.db)).rejects.toMatchObject({ code: "locked" });
  });

  it("rejects a non-owning sales user with 'not_found'", async () => {
    const { id: estimateId } = await createEstimate(salesSession, { propertyId, jobType: "replacement" }, testDb.db);
    const lineId = await insertLine({ estimateId, session: salesSession, priceBookItemId: regularItemId, source: "manual", reviewState: "unreviewed" });

    await expect(acceptLine(otherSalesSession, { estimateLineId: lineId }, testDb.db)).rejects.toMatchObject({ code: "not_found" });
  });
});

describe("rejectLine", () => {
  it("sets review_state=rejected, ai_event.disposition=rejected, and excludes the line from totals", async () => {
    const { id: estimateId } = await createEstimate(ownerSession, { propertyId, jobType: "replacement" }, testDb.db);
    const aiEventId = await insertAiEvent(ownerSession, [{ priceBookItemId: regularItemId, baseQuantity: 60, rationale: "x", confidence: "medium" }]);
    const lineId = await insertLine({
      estimateId,
      session: ownerSession,
      priceBookItemId: regularItemId,
      source: `price_book:${regularItemId}`,
      reviewState: "unreviewed",
      confidence: "medium",
      aiEventId,
      quantity: 60,
      unitCostCents: 3500,
    });

    const result = await rejectLine(ownerSession, { estimateLineId: lineId }, testDb.db);

    expect((await getLine(lineId)).reviewState).toBe("rejected");
    expect((await getAiEvent(aiEventId)).disposition).toBe("rejected");
    // Excluded from totals (group-H-brief.md binding decision 5) — soft:
    // the row itself still exists.
    expect(result.totals.subtotalCents).toBe(0);
    expect(result.totals.lineCount).toBe(0);

    const withLines = await getWithLines(ownerSession, estimateId, testDb.db);
    expect(withLines?.lines).toHaveLength(1); // still visible for strikethrough rendering
    expect(withLines?.lines[0]?.reviewState).toBe("rejected");
  });
});

describe("editLine", () => {
  it("wraps updateLine's patch logic, always forcing review_state=edited, and records ai_event.disposition=edited atomically", async () => {
    const { id: estimateId } = await createEstimate(ownerSession, { propertyId, jobType: "replacement" }, testDb.db);
    const aiEventId = await insertAiEvent(ownerSession, [{ priceBookItemId: regularItemId, baseQuantity: 60, rationale: "x", confidence: "high" }]);
    const lineId = await insertLine({
      estimateId,
      session: ownerSession,
      priceBookItemId: regularItemId,
      source: `price_book:${regularItemId}`,
      reviewState: "unreviewed",
      confidence: "high",
      aiEventId,
      quantity: 60,
      unitCostCents: 3500,
    });

    const result = await editLine(ownerSession, { estimateLineId: lineId, patch: { quantity: 65 } }, testDb.db);

    const line = await getLine(lineId);
    expect(line.reviewState).toBe("edited");
    expect(line.quantity).toBe(65);
    expect((await getAiEvent(aiEventId)).disposition).toBe("edited");
    expect(result.totals.lineCount).toBe(1);
  });

  it("forces review_state=edited even on a manual line with no ai_event", async () => {
    const { id: estimateId } = await createEstimate(ownerSession, { propertyId, jobType: "replacement" }, testDb.db);
    const lineId = await insertLine({ estimateId, session: ownerSession, priceBookItemId: regularItemId, source: "manual", reviewState: "accepted", quantity: 5 });

    await editLine(ownerSession, { estimateLineId: lineId, patch: { quantity: 8 } }, testDb.db);

    const line = await getLine(lineId);
    expect(line.reviewState).toBe("edited");
    expect(line.quantity).toBe(8);
  });
});

describe("acceptAllHighConfidence", () => {
  it("accepts only unreviewed+high lines, leaving medium/low/already-decided lines untouched", async () => {
    const { id: estimateId } = await createEstimate(ownerSession, { propertyId, jobType: "replacement" }, testDb.db);
    const aiEventId = await insertAiEvent(ownerSession, [
      { priceBookItemId: regularItemId, baseQuantity: 60, rationale: "x", confidence: "high" },
    ]);
    const highLine = await insertLine({ estimateId, session: ownerSession, priceBookItemId: regularItemId, source: `price_book:${regularItemId}`, reviewState: "unreviewed", confidence: "high", aiEventId });
    const mediumLine = await insertLine({ estimateId, session: ownerSession, priceBookItemId: regularItemId, source: `price_book:${regularItemId}`, reviewState: "unreviewed", confidence: "medium", aiEventId });
    const alreadyAccepted = await insertLine({ estimateId, session: ownerSession, priceBookItemId: regularItemId, source: "manual", reviewState: "accepted" });

    const result = await acceptAllHighConfidence(ownerSession, { estimateId }, testDb.db);

    expect(result.acceptedLineIds).toEqual([highLine]);
    expect((await getLine(highLine)).reviewState).toBe("accepted");
    expect((await getLine(mediumLine)).reviewState).toBe("unreviewed");
    expect((await getLine(alreadyAccepted)).reviewState).toBe("accepted");
  });

  it("is a no-op (empty result) when there are no matching lines", async () => {
    const { id: estimateId } = await createEstimate(ownerSession, { propertyId, jobType: "replacement" }, testDb.db);
    const result = await acceptAllHighConfidence(ownerSession, { estimateId }, testDb.db);
    expect(result.acceptedLineIds).toEqual([]);
  });
});

describe("getProposalReadiness (FR-008)", () => {
  it("ready=true with no blockers when every line is decided and none is baseline-sourced", async () => {
    const { id: estimateId } = await createEstimate(ownerSession, { propertyId, jobType: "replacement" }, testDb.db);
    await insertLine({ estimateId, session: ownerSession, priceBookItemId: regularItemId, source: "manual", reviewState: "accepted" });
    await insertLine({ estimateId, session: ownerSession, priceBookItemId: regularItemId, source: `price_book:${regularItemId}`, reviewState: "accepted", confidence: "high" });

    const readiness = await getProposalReadiness(ownerSession, estimateId, testDb.db);
    expect(readiness).toEqual({ ready: true, blockers: [] });
  });

  it("blocks on an unreviewed line (reason 'unreviewed')", async () => {
    const { id: estimateId } = await createEstimate(ownerSession, { propertyId, jobType: "replacement" }, testDb.db);
    const lineId = await insertLine({ estimateId, session: ownerSession, priceBookItemId: regularItemId, source: `price_book:${regularItemId}`, reviewState: "unreviewed", confidence: "high" });

    const readiness = await getProposalReadiness(ownerSession, estimateId, testDb.db);
    expect(readiness.ready).toBe(false);
    expect(readiness.blockers).toContainEqual({ lineId, reason: "unreviewed" });
  });

  it("blocks on a price_book-sourced line whose item is baseline_labeled, even when accepted (reason 'baseline')", async () => {
    const { id: estimateId } = await createEstimate(ownerSession, { propertyId, jobType: "replacement" }, testDb.db);
    const lineId = await insertLine({ estimateId, session: ownerSession, priceBookItemId: baselineItemId, source: `price_book:${baselineItemId}`, reviewState: "accepted" });

    const readiness = await getProposalReadiness(ownerSession, estimateId, testDb.db);
    expect(readiness.ready).toBe(false);
    expect(readiness.blockers).toContainEqual({ lineId, reason: "baseline" });
  });

  it("blocks on a literal baseline:<id>-sourced line regardless of the referenced item's own baseline_labeled value", async () => {
    const { id: estimateId } = await createEstimate(ownerSession, { propertyId, jobType: "replacement" }, testDb.db);
    const lineId = await insertLine({ estimateId, session: ownerSession, priceBookItemId: regularItemId, source: `baseline:${regularItemId}`, reviewState: "accepted" });

    const readiness = await getProposalReadiness(ownerSession, estimateId, testDb.db);
    expect(readiness.ready).toBe(false);
    expect(readiness.blockers).toContainEqual({ lineId, reason: "baseline" });
  });

  it("does not block on a non-baseline price_book-sourced, accepted line", async () => {
    const { id: estimateId } = await createEstimate(ownerSession, { propertyId, jobType: "replacement" }, testDb.db);
    await insertLine({ estimateId, session: ownerSession, priceBookItemId: regularItemId, source: `price_book:${regularItemId}`, reviewState: "accepted" });

    const readiness = await getProposalReadiness(ownerSession, estimateId, testDb.db);
    expect(readiness).toEqual({ ready: true, blockers: [] });
  });

  it("never reports a rejected line as a blocker", async () => {
    const { id: estimateId } = await createEstimate(ownerSession, { propertyId, jobType: "replacement" }, testDb.db);
    await insertLine({ estimateId, session: ownerSession, priceBookItemId: baselineItemId, source: `price_book:${baselineItemId}`, reviewState: "rejected" });

    const readiness = await getProposalReadiness(ownerSession, estimateId, testDb.db);
    expect(readiness).toEqual({ ready: true, blockers: [] });
  });

  it("rejects a non-owning sales user with 'not_found'", async () => {
    const { id: estimateId } = await createEstimate(salesSession, { propertyId, jobType: "replacement" }, testDb.db);
    await expect(getProposalReadiness(otherSalesSession, estimateId, testDb.db)).rejects.toMatchObject({ code: "not_found" });
  });

  it(
    "Finding 3 (group-H fix-round-1): blocks a baseline_labeled item that entered via insertAssembly " +
      "(source assembly:<id>, not price_book:<id> — insertAssembly always sets review_state=accepted, " +
      "so only the source-resolution fix makes this block at all)",
    async () => {
      const { id: estimateId } = await createEstimate(ownerSession, { propertyId, jobType: "replacement", measurementReportId }, testDb.db);
      const inserted = await insertAssembly(ownerSession, { estimateId, assemblyId: baselineAssemblyId }, testDb.db);
      const lineId = inserted.insertedLineIds[0]!;

      const line = await withCompany(ownerSession.companyId, (tx) => tx.select().from(estimateLine).where(eq(estimateLine.id, lineId)), testDb.db);
      expect(line[0]?.source).toBe(`assembly:${baselineAssemblyId}`);
      expect(line[0]?.reviewState).toBe("accepted");

      const readiness = await getProposalReadiness(ownerSession, estimateId, testDb.db);
      expect(readiness.ready).toBe(false);
      expect(readiness.blockers).toContainEqual({ lineId, reason: "baseline" });
    },
  );

  it("does not block a non-baseline item that entered via insertAssembly", async () => {
    const { id: estimateId } = await createEstimate(ownerSession, { propertyId, jobType: "replacement", measurementReportId }, testDb.db);
    await insertAssembly(ownerSession, { estimateId, assemblyId: regularAssemblyId }, testDb.db);

    const readiness = await getProposalReadiness(ownerSession, estimateId, testDb.db);
    expect(readiness).toEqual({ ready: true, blockers: [] });
  });
});

describe("race safety (Finding 5, group-H fix-round-1): accept/reject vs. a concurrent re-draft deleting the line", () => {
  it("acceptLine throws EstimateDomainError('not_found') — never a plain Error — for a line a concurrent re-draft already deleted", async () => {
    const { id: estimateId } = await createEstimate(ownerSession, { propertyId, jobType: "replacement" }, testDb.db);
    const lineId = await insertLine({ estimateId, session: ownerSession, priceBookItemId: regularItemId, source: "manual", reviewState: "accepted" });

    await withCompany(ownerSession.companyId, (tx) => tx.delete(estimateLine).where(eq(estimateLine.id, lineId)), testDb.db);

    await expect(acceptLine(ownerSession, { estimateLineId: lineId }, testDb.db)).rejects.toBeInstanceOf(EstimateDomainError);
    await expect(acceptLine(ownerSession, { estimateLineId: lineId }, testDb.db)).rejects.toMatchObject({ code: "not_found" });
  });

  it("rejectLine throws EstimateDomainError('not_found') for the same race", async () => {
    const { id: estimateId } = await createEstimate(ownerSession, { propertyId, jobType: "replacement" }, testDb.db);
    const lineId = await insertLine({ estimateId, session: ownerSession, priceBookItemId: regularItemId, source: "manual", reviewState: "accepted" });

    await withCompany(ownerSession.companyId, (tx) => tx.delete(estimateLine).where(eq(estimateLine.id, lineId)), testDb.db);

    await expect(rejectLine(ownerSession, { estimateLineId: lineId }, testDb.db)).rejects.toMatchObject({ code: "not_found" });
  });

  it("setLineReviewState: bails (returns false) without writing a phantom ai_event disposition or audit row when the row vanishes between read and write", async () => {
    const { id: estimateId } = await createEstimate(ownerSession, { propertyId, jobType: "replacement" }, testDb.db);
    const aiEventId = await insertAiEvent(ownerSession, [{ priceBookItemId: regularItemId, baseQuantity: 10, rationale: "x", confidence: "high" }]);
    const lineId = await insertLine({
      estimateId,
      session: ownerSession,
      priceBookItemId: regularItemId,
      source: `price_book:${regularItemId}`,
      reviewState: "unreviewed",
      confidence: "high",
      aiEventId,
    });
    const line = await getLine(lineId); // the row a caller would have read BEFORE the race

    // Simulate a concurrent re-draft's delete landing between that read and
    // the write below.
    await withCompany(ownerSession.companyId, (tx) => tx.delete(estimateLine).where(eq(estimateLine.id, lineId)), testDb.db);

    const applied = await withCompany(
      ownerSession.companyId,
      (tx) => setLineReviewState(tx, ownerSession, line, "accepted", "line_accepted"),
      testDb.db,
    );
    expect(applied).toBe(false);

    // No phantom writes: the ai_event stays exactly as it was (still pending).
    expect((await getAiEvent(aiEventId)).disposition).toBe("pending");
    const audits = await withCompany(ownerSession.companyId, (tx) => tx.select().from(auditLog).where(eq(auditLog.entityId, lineId)), testDb.db);
    expect(audits.some((a) => a.action === "line_accepted")).toBe(false);
  });

  it("acceptAllHighConfidence silently excludes (rather than fails on) a candidate that vanishes mid-batch", async () => {
    const { id: estimateId } = await createEstimate(ownerSession, { propertyId, jobType: "replacement" }, testDb.db);
    const aiEventId = await insertAiEvent(ownerSession, [{ priceBookItemId: regularItemId, baseQuantity: 10, rationale: "x", confidence: "high" }]);
    const survivingLine = await insertLine({ estimateId, session: ownerSession, priceBookItemId: regularItemId, source: `price_book:${regularItemId}`, reviewState: "unreviewed", confidence: "high", aiEventId });
    const vanishingLine = await insertLine({ estimateId, session: ownerSession, priceBookItemId: regularItemId, source: `price_book:${regularItemId}`, reviewState: "unreviewed", confidence: "high", aiEventId });

    // Delete one candidate before the bulk call runs at all — acceptAllHighConfidence's
    // own SELECT will simply never see it, which is the common-case shape of this race.
    await withCompany(ownerSession.companyId, (tx) => tx.delete(estimateLine).where(eq(estimateLine.id, vanishingLine)), testDb.db);

    const result = await acceptAllHighConfidence(ownerSession, { estimateId }, testDb.db);
    expect(result.acceptedLineIds).toEqual([survivingLine]);
  });
});
