/**
 * estimate domain module (T036 binding decision 6), on real Postgres
 * (pglite, zero env vars): create/line CRUD/assembly insert/revision
 * clone/approve lock, plus the sales-vs-owner visibility scope.
 */
import { eq, inArray } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { withCompany, withoutTenant } from "@/db";
import { aiEvent } from "@/db/schema/ai";
import { auditLog } from "@/db/schema/audit";
import { company } from "@/db/schema/company";
import { customer } from "@/db/schema/customer";
import { estimateLineModifier } from "@/db/schema/conditions";
import { estimate, estimateLine, unclassifiedLineCost } from "@/db/schema/estimate";
import { measurementReport } from "@/db/schema/measurement";
import { costComponentsForKind, assembly, assemblyItem, priceBookItem } from "@/db/schema/pricebook";
import { property } from "@/db/schema/property";
import { appUser } from "@/db/schema/user";
import type { Session } from "@/lib/auth";
import { createTestDb, type TestDb } from "@/test/db";
import { applyBaselineCatalog, STEEP_SLOPE_LABOR_ADDER_NAME } from "@/modules/pricebook/baseline";
import { AI_DRAFT_STALE_THRESHOLD_MS } from "./draft-staleness";
import {
  addLine,
  approve,
  createEstimate,
  deleteLine,
  EstimateDomainError,
  getWithLines,
  insertAssembly,
  listEstimates,
  markAiDraftFailed,
  newRevision,
  requestAiDraft,
  submitForReview,
  updateLine,
} from "./index";

let testDb: TestDb;
let ownerSession: Session;
let salesSession: Session;
/** A SECOND, distinct sales user — needed to test "sales user A cannot see/touch sales user B's estimate" (salesSession alone can't exercise that, since it's always the creator in the other describe blocks). */
let otherSalesSession: Session;
let propertyId: string;
let measurementReportId: string;
let assemblyId: string;
let noFormulaMatchAssemblyId: string;

beforeAll(async () => {
  testDb = await createTestDb();

  const companyId = await withoutTenant(async (tx) => {
    const [row] = await tx
      .insert(company)
      .values({ name: "Mike Roofing", slug: "mike-roofing-estimate", taxRateBps: 825 })
      .returning({ id: company.id });
    return row!.id;
  }, testDb.db);

  const setup = await withCompany(
    companyId,
    async (tx) => {
      const [owner] = await tx
        .insert(appUser)
        .values({ companyId, email: "owner@mike-roofing.test", name: "Owner", role: "owner_office" })
        .returning({ id: appUser.id });
      const [sales] = await tx
        .insert(appUser)
        .values({ companyId, email: "sales@mike-roofing.test", name: "Sales", role: "sales" })
        .returning({ id: appUser.id });
      const [otherSales] = await tx
        .insert(appUser)
        .values({ companyId, email: "other-sales@mike-roofing.test", name: "Other Sales", role: "sales" })
        .returning({ id: appUser.id });
      const [cust] = await tx
        .insert(customer)
        .values({ companyId, primaryName: "Estimate Test Customer" })
        .returning({ id: customer.id });
      const [prop] = await tx
        .insert(property)
        .values({ companyId, customerId: cust!.id, addressLine1: "1 Estimate Ln", city: "Testville", state: "TX", zip: "78700" })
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
          eaveFt: 120,
          rakeFt: 30,
          penetrationsCount: 3,
          wasteSuggestedBps: 1000,
          enteredBy: owner!.id,
        })
        .returning({ id: measurementReport.id });

      const [shingle] = await tx
        .insert(priceBookItem)
        .values({
          companyId,
          kind: "material",
          name: "Test Shingle Bundle",
          unit: "bundle",
          unitCostCents: 3500,
          ...costComponentsForKind("material", 3500),
          defaultMarkupBps: 3000,
          origin: "manual",
        })
        .returning({ id: priceBookItem.id });
      const [labor] = await tx
        .insert(priceBookItem)
        .values({
          companyId,
          kind: "labor",
          name: "Test Install Labor",
          unit: "sq",
          unitCostCents: 7500,
          ...costComponentsForKind("labor", 7500),
          defaultMarkupBps: 2000,
          origin: "manual",
        })
        .returning({ id: priceBookItem.id });

      const [asm] = await tx
        .insert(assembly)
        .values({ companyId, name: "Test Replacement Assembly", jobType: "replacement" })
        .returning({ id: assembly.id });
      await tx.insert(assemblyItem).values([
        // Explicit `position`: migration 0044 refuses a second row at the
        // column default, which is exactly the forgetful-writer shape the
        // index exists to catch.
        { companyId, assemblyId: asm!.id, priceBookItemId: shingle!.id, quantityFormula: "ceil(squares * 3)", position: 1 },
        { companyId, assemblyId: asm!.id, priceBookItemId: labor!.id, quantityFormula: "squares", position: 2 },
      ]);

      const [badAsm] = await tx
        .insert(assembly)
        .values({ companyId, name: "Bad Formula Assembly", jobType: "repair" })
        .returning({ id: assembly.id });
      await tx.insert(assemblyItem).values({
        companyId,
        assemblyId: badAsm!.id,
        priceBookItemId: shingle!.id,
        quantityFormula: "unknown_identifier_xyz",
      });

      return {
        ownerId: owner!.id,
        salesId: sales!.id,
        otherSalesId: otherSales!.id,
        propertyId: prop!.id,
        measurementReportId: mr!.id,
        assemblyId: asm!.id,
        badAsmId: badAsm!.id,
      };
    },
    testDb.db,
  );

  ownerSession = { userId: setup.ownerId, companyId, role: "owner_office" };
  salesSession = { userId: setup.salesId, companyId, role: "sales" };
  otherSalesSession = { userId: setup.otherSalesId, companyId, role: "sales" };
  propertyId = setup.propertyId;
  measurementReportId = setup.measurementReportId;
  assemblyId = setup.assemblyId;
  noFormulaMatchAssemblyId = setup.badAsmId;
});

afterAll(async () => {
  await testDb.close();
});

describe("createEstimate", () => {
  it("copies company.tax_rate_bps and defaults status to draft/revision 1", async () => {
    const { id } = await createEstimate(ownerSession, { propertyId, jobType: "replacement" }, testDb.db);
    const result = await getWithLines(ownerSession, id, testDb.db);
    expect(result?.estimate.status).toBe("draft");
    expect(result?.estimate.revision).toBe(1);
    expect(result?.estimate.taxRateBps).toBe(825);
    expect(result?.estimate.createdBy).toBe(ownerSession.userId);
  });

  it("defaults tax_rate_bps to 0 when the company has none configured", async () => {
    const noTaxCompanyId = await withoutTenant(async (tx) => {
      const [row] = await tx.insert(company).values({ name: "No Tax Co", slug: "no-tax-co" }).returning({ id: company.id });
      return row!.id;
    }, testDb.db);
    const setup = await withCompany(
      noTaxCompanyId,
      async (tx) => {
        const [owner] = await tx
          .insert(appUser)
          .values({ companyId: noTaxCompanyId, email: "owner@no-tax-co.test", name: "Owner", role: "owner_office" })
          .returning({ id: appUser.id });
        const [cust] = await tx
          .insert(customer)
          .values({ companyId: noTaxCompanyId, primaryName: "No Tax Customer" })
          .returning({ id: customer.id });
        const [prop] = await tx
          .insert(property)
          .values({ companyId: noTaxCompanyId, customerId: cust!.id, addressLine1: "2 No Tax Ln", city: "Testville", state: "TX", zip: "78700" })
          .returning({ id: property.id });
        return { ownerId: owner!.id, propertyId: prop!.id };
      },
      testDb.db,
    );
    const noTaxSession: Session = { userId: setup.ownerId, companyId: noTaxCompanyId, role: "owner_office" };
    const { id } = await createEstimate(noTaxSession, { propertyId: setup.propertyId, jobType: "repair" }, testDb.db);
    const result = await getWithLines(noTaxSession, id, testDb.db);
    expect(result?.estimate.taxRateBps).toBe(0);
  });
});

describe("line CRUD", () => {
  it("adds, updates, and deletes lines, recomputing totals each time", async () => {
    const { id: estimateId } = await createEstimate(ownerSession, { propertyId, jobType: "replacement" }, testDb.db);

    const added = await addLine(
      ownerSession,
      { estimateId, line: { description: "Tear-off", quantity: 20, unit: "sq", unitCostCents: 6000, markupBps: 2000, source: "manual" } },
      testDb.db,
    );
    expect(added.totals.subtotalCents).toBe(144000); // 20*6000*1.2

    const updated = await updateLine(
      ownerSession,
      { estimateLineId: added.lineId, patch: { quantity: 10 } },
      testDb.db,
    );
    expect(updated.totals.subtotalCents).toBe(72000); // 10*6000*1.2

    const withLines = await getWithLines(ownerSession, estimateId, testDb.db);
    expect(withLines?.lines).toHaveLength(1);
    expect(withLines?.lines[0]?.updatedBy).toBe(ownerSession.userId);
    expect(withLines?.lines[0]?.costCents).toBe(60000);

    const deleted = await deleteLine(ownerSession, { estimateLineId: added.lineId }, testDb.db);
    expect(deleted.totals.subtotalCents).toBe(0);
    expect(deleted.totals.lineCount).toBe(0);
  });

  it("assigns increasing position values across successive adds", async () => {
    const { id: estimateId } = await createEstimate(ownerSession, { propertyId, jobType: "replacement" }, testDb.db);
    await addLine(ownerSession, { estimateId, line: { description: "A", quantity: 1, unit: "ea", unitCostCents: 100, source: "manual" } }, testDb.db);
    await addLine(ownerSession, { estimateId, line: { description: "B", quantity: 1, unit: "ea", unitCostCents: 100, source: "manual" } }, testDb.db);
    const result = await getWithLines(ownerSession, estimateId, testDb.db);
    const positions = result!.lines.map((l) => l.position);
    expect(positions).toEqual([...positions].sort((a, b) => a - b));
    expect(new Set(positions).size).toBe(2);
  });

  it("an all-undefined patch is a no-op (no audit row, unchanged updatedBy)", async () => {
    // Created (and lined) by salesSession; the no-op call comes from a
    // DIFFERENT-but-still-accessible session (owner_office can touch any
    // estimate) so this can still prove "a different caller's no-op update
    // doesn't clobber attribution" now that per-id access is scoped.
    const { id: estimateId } = await createEstimate(salesSession, { propertyId, jobType: "replacement" }, testDb.db);
    const added = await addLine(
      salesSession,
      { estimateId, line: { description: "Solo", quantity: 1, unit: "ea", unitCostCents: 500, source: "manual" } },
      testDb.db,
    );
    await updateLine(ownerSession, { estimateLineId: added.lineId, patch: {} }, testDb.db);
    const result = await getWithLines(ownerSession, estimateId, testDb.db);
    expect(result?.lines[0]?.updatedBy).toBe(salesSession.userId); // not clobbered by ownerSession's no-op call

    const audits = await withCompany(
      ownerSession.companyId,
      (tx) => tx.select().from(auditLog).where(eq(auditLog.entityId, added.lineId)),
      testDb.db,
    );
    expect(audits.filter((a) => a.action === "updated")).toHaveLength(0);
  });
});

/** One AI draft-run event + one AI-drafted line worth exactly $1,000 (the reviewer's repro shape), overridable per test. */
async function seedAiLine(
  estimateId: string,
  overrides: Partial<typeof estimateLine.$inferInsert> = {},
): Promise<{ lineId: string; aiEventId: string }> {
  return withCompany(
    ownerSession.companyId,
    async (tx) => {
      const [event] = await tx
        .insert(aiEvent)
        .values({
          companyId: ownerSession.companyId,
          kind: "estimate_draft",
          model: "claude-opus-5",
          inputHash: `hash-${Math.random().toString(36).slice(2)}`,
          disposition: "pending",
        })
        .returning({ id: aiEvent.id });
      // The fixture's own defaults, MERGED FIRST, so `base_quantity` and the
      // component split are derived from what the row will actually carry
      // rather than from the defaults an override just replaced. Migration
      // 0048 enforces both — a fixture that names a quantity and a cost and
      // leaves the rest to the column defaults is no longer a row the
      // database will accept, from any writer.
      const values = {
        companyId: ownerSession.companyId,
        estimateId,
        position: 1,
        description: "AI tear-off",
        quantity: 1,
        unit: "ea",
        unitCostCents: 100000,
        markupBps: 0,
        source: "ai_inference",
        reviewState: "unreviewed" as const,
        aiEventId: event!.id,
        updatedBy: ownerSession.userId,
        ...overrides,
      };
      const [line] = await tx
        .insert(estimateLine)
        .values({
          // THE UNATTRIBUTED SPLIT IS A DEFAULT, NOT AN OVERRIDE, and the
          // order says so. Spread AFTER `values` it silently discarded any
          // split a caller supplied through `overrides` — no current caller
          // does, which is exactly the sort of fixture that later makes a case
          // prove something other than what it says. Migration 0048's sum
          // CHECK is what stops a supplied split being wrong.
          ...unclassifiedLineCost(values.unitCostCents),
          ...values,
          baseQuantity: values.baseQuantity ?? values.quantity,
        })
        .returning({ id: estimateLine.id });
      return { lineId: line!.id, aiEventId: event!.id };
    },
    testDb.db,
  );
}

/**
 * Fix round 2 (review N1/N2/N5). An AI-drafted line is SOFT-deleted
 * (`review_state = 'rejected'`) so it stays in the SC-002 denominator — which
 * means "deleted" is now a state a row can be talked out of. These drive the
 * REAL domain functions the builder's Save and Delete buttons call.
 */
describe("a deleted AI line stays deleted", () => {
  it("delete-then-save from the builder does not put the money back (review N1: subtotal 100000 -> 0 -> 0)", async () => {
    const { id: estimateId } = await createEstimate(ownerSession, { propertyId, jobType: "replacement" }, testDb.db);
    const { lineId, aiEventId } = await seedAiLine(estimateId);
    expect((await getWithLines(ownerSession, estimateId, testDb.db))!.totals.subtotalCents).toBe(100000);

    const deleted = await deleteLine(ownerSession, { estimateLineId: lineId }, testDb.db);
    expect(deleted.totals.subtotalCents).toBe(0);

    // Exactly what the builder's Save sends (updateLineAction supplies no
    // reviewState). It used to flip rejected -> edited and restore the full
    // line value to the subtotal — and thence to proposal option prices.
    await expect(
      updateLine(ownerSession, { estimateLineId: lineId, patch: { quantity: 10 } }, testDb.db),
    ).rejects.toMatchObject({ code: "soft_deleted" });

    const after = await getWithLines(ownerSession, estimateId, testDb.db);
    expect(after!.totals.subtotalCents).toBe(0);
    expect(after!.totals.lineCount).toBe(0);
    const line = after!.lines.find((l) => l.id === lineId);
    expect(line?.reviewState).toBe("rejected");
    expect(line?.quantity).toBe(1); // the refused patch wrote nothing at all

    // The event-level record stays rejected too — no silent re-disposition.
    const [event] = await withCompany(
      ownerSession.companyId,
      (tx) => tx.select({ disposition: aiEvent.disposition }).from(aiEvent).where(eq(aiEvent.id, aiEventId)),
      testDb.db,
    );
    expect(event?.disposition).toBe("rejected");
  });

  it("a replayed delete is refused — one `deleted` audit row, not three (review N2)", async () => {
    const { id: estimateId } = await createEstimate(ownerSession, { propertyId, jobType: "replacement" }, testDb.db);
    const { lineId } = await seedAiLine(estimateId);

    await deleteLine(ownerSession, { estimateLineId: lineId }, testDb.db);
    await expect(deleteLine(ownerSession, { estimateLineId: lineId }, testDb.db)).rejects.toMatchObject({
      code: "soft_deleted",
    });
    await expect(deleteLine(ownerSession, { estimateLineId: lineId }, testDb.db)).rejects.toMatchObject({
      code: "soft_deleted",
    });

    const audits = await withCompany(
      ownerSession.companyId,
      (tx) => tx.select().from(auditLog).where(eq(auditLog.entityId, lineId)),
      testDb.db,
    );
    expect(audits.filter((a) => a.action === "deleted")).toHaveLength(1);
  });

  it("restoring it is an explicit, audited act — and only then does the money come back", async () => {
    const { acceptLine } = await import("./dispositions");
    const { id: estimateId } = await createEstimate(ownerSession, { propertyId, jobType: "replacement" }, testDb.db);
    const { lineId } = await seedAiLine(estimateId);

    await deleteLine(ownerSession, { estimateLineId: lineId }, testDb.db);
    const restored = await acceptLine(ownerSession, { estimateLineId: lineId }, testDb.db);
    expect(restored.totals.subtotalCents).toBe(100000);

    const audits = await withCompany(
      ownerSession.companyId,
      (tx) => tx.select().from(auditLog).where(eq(auditLog.entityId, lineId)),
      testDb.db,
    );
    const accepted = audits.filter((a) => a.action === "line_accepted");
    expect(accepted).toHaveLength(1);
    expect(accepted[0]?.previousValue).toMatchObject({ reviewState: "rejected" });
  });

  it("an UNREVIEWED AI line saved from the builder is still promoted to `edited` (review finding 2 stays closed)", async () => {
    const { id: estimateId } = await createEstimate(ownerSession, { propertyId, jobType: "replacement" }, testDb.db);
    const { lineId } = await seedAiLine(estimateId);

    await updateLine(ownerSession, { estimateLineId: lineId, patch: { quantity: 2 } }, testDb.db);
    const after = await getWithLines(ownerSession, estimateId, testDb.db);
    expect(after!.lines[0]?.reviewState).toBe("edited");
  });

  it("newRevision does not clone it forward (review N5: one AI line, counted once per SC-002 denominator)", async () => {
    const { id: estimateId } = await createEstimate(ownerSession, { propertyId, jobType: "replacement" }, testDb.db);
    const { lineId } = await seedAiLine(estimateId);
    await addLine(
      ownerSession,
      { estimateId, line: { description: "Kept manual line", quantity: 1, unit: "ea", unitCostCents: 500, source: "manual" } },
      testDb.db,
    );
    await deleteLine(ownerSession, { estimateLineId: lineId }, testDb.db);
    await approve(ownerSession, estimateId, testDb.db);

    const { id: revisionId } = await newRevision(ownerSession, estimateId, testDb.db);
    const revision = await getWithLines(ownerSession, revisionId, testDb.db);
    expect(revision!.lines.map((l) => l.description)).toEqual(["Kept manual line"]);
    expect(revision!.lines.every((l) => l.aiEventId === null)).toBe(true);
  });
});

/**
 * Fix round 3 (review N7). The builder form posts all five inputs on every
 * Save, and `updateLineInTx` promotes an AI line to `edited` whenever it
 * writes — so unless a patch is compared against the row, opening 20
 * accepted lines and pressing Save without typing anything drove SC-002's
 * acceptance rate from 1.0 to 0.0. A no-op Save must be a no-op.
 */
describe("a Save that changes nothing changes nothing", () => {
  /** Exactly what updateLineAction posts: all five builder fields, re-sent unchanged. */
  function builderPatch(line: { description: string; quantity: number; unit: string; unitCostCents: number; markupBps: number }) {
    return {
      description: line.description,
      quantity: line.quantity,
      unit: line.unit,
      unitCostCents: line.unitCostCents,
      markupBps: line.markupBps,
    };
  }

  it("re-Saving an ACCEPTED AI line with identical values leaves it accepted, writes no audit row, and does not touch the ai_event", async () => {
    const { id: estimateId } = await createEstimate(ownerSession, { propertyId, jobType: "replacement" }, testDb.db);
    const { lineId, aiEventId } = await seedAiLine(estimateId, { reviewState: "accepted", quantity: 12.5, markupBps: 3000 });
    await withCompany(
      ownerSession.companyId,
      (tx) => tx.update(aiEvent).set({ disposition: "accepted" }).where(eq(aiEvent.id, aiEventId)),
      testDb.db,
    );

    const before = (await getWithLines(ownerSession, estimateId, testDb.db))!.lines[0]!;
    await updateLine(ownerSession, { estimateLineId: lineId, patch: builderPatch(before) }, testDb.db);

    const after = (await getWithLines(ownerSession, estimateId, testDb.db))!.lines[0]!;
    expect(after.reviewState).toBe("accepted"); // NOT demoted to `edited`
    expect(after.quantity).toBe(12.5); // the decimal round-trip is not a "change"
    expect(after.updatedAt.getTime()).toBe(before.updatedAt.getTime()); // no write at all

    const [event] = await withCompany(
      ownerSession.companyId,
      (tx) => tx.select({ disposition: aiEvent.disposition }).from(aiEvent).where(eq(aiEvent.id, aiEventId)),
      testDb.db,
    );
    expect(event?.disposition).toBe("accepted");

    const audits = await withCompany(
      ownerSession.companyId,
      (tx) => tx.select().from(auditLog).where(eq(auditLog.entityId, lineId)),
      testDb.db,
    );
    // An audit row whose previousValue equals its newValue is noise in a
    // trail that exists to show what changed.
    expect(audits.filter((a) => a.action === "updated")).toHaveLength(0);
  });

  /**
   * THE TWO `jsonb` CASES THAT USED TO LIVE HERE MOVED, they were not
   * deleted. They exercised `isChanged`'s structural comparison (key order is
   * not a change) and its review-N9 numeric guard (`0 -> null` is a real edit
   * that must not be coerced away) against `estimate_line.cost_breakdown` —
   * a column migration 0049 dropped, because it was research.md D1's dead
   * second representation of the same money.
   *
   * `estimate_line` now has no `jsonb` column at all, so the rule has no
   * subject on this table. Both cases were re-pointed at
   * `condition_modifier.condition` — a `jsonb` column with a guarded update of
   * its own, which a form now authors — in
   * src/modules/pricebook/index.test.ts. The predicate itself is unit-tested
   * in src/lib/patch.test.ts either way.
   */
  it("treats a nullable confidence as unchanged when both sides are null", async () => {
    const { id: estimateId } = await createEstimate(ownerSession, { propertyId, jobType: "replacement" }, testDb.db);
    const { lineId } = await seedAiLine(estimateId, { reviewState: "accepted", confidence: null });

    await updateLine(ownerSession, { estimateLineId: lineId, patch: { confidence: null } }, testDb.db);

    const after = (await getWithLines(ownerSession, estimateId, testDb.db))!.lines[0]!;
    expect(after.reviewState).toBe("accepted");
    const audits = await withCompany(
      ownerSession.companyId,
      (tx) => tx.select().from(auditLog).where(eq(auditLog.entityId, lineId)),
      testDb.db,
    );
    expect(audits.filter((a) => a.action === "updated")).toHaveLength(0);
  });

  it("still promotes and audits when ONE field genuinely differs — the predicate has not been turned off", async () => {
    const { id: estimateId } = await createEstimate(ownerSession, { propertyId, jobType: "replacement" }, testDb.db);
    const { lineId } = await seedAiLine(estimateId, { reviewState: "accepted", quantity: 12.5 });

    const before = (await getWithLines(ownerSession, estimateId, testDb.db))!.lines[0]!;
    await updateLine(
      ownerSession,
      { estimateLineId: lineId, patch: { ...builderPatch(before), quantity: 12.75 } },
      testDb.db,
    );

    const after = (await getWithLines(ownerSession, estimateId, testDb.db))!.lines[0]!;
    expect(after.reviewState).toBe("edited");
    expect(after.quantity).toBe(12.75);
    const audits = await withCompany(
      ownerSession.companyId,
      (tx) => tx.select().from(auditLog).where(eq(auditLog.entityId, lineId)),
      testDb.db,
    );
    const updates = audits.filter((a) => a.action === "updated");
    expect(updates).toHaveLength(1);
    // Only the fields that moved are recorded as new — the others are not
    // restated as if they had been rewritten. `baseQuantity` moves WITH the
    // quantity (contracts/api.md §2: a manually typed quantity sets
    // `base_quantity = quantity, waste_bps = 0`), so the audit naming it is
    // the trail telling the truth. `wasteBps` is absent precisely because it
    // was already 0 — the `isChanged` no-op discipline still holds on the
    // very write that widened this list.
    expect(Object.keys(updates[0]!.newValue as Record<string, unknown>).sort()).toEqual(
      ["quantity", "baseQuantity", "reviewState", "updatedBy"].sort(),
    );
  });
});

describe("approve / lock / newRevision", () => {
  it("approve() locks line editing; addLine/updateLine/deleteLine/insertAssembly all reject with code 'locked'", async () => {
    const { id: estimateId } = await createEstimate(ownerSession, { propertyId, jobType: "replacement", measurementReportId }, testDb.db);
    const added = await addLine(
      ownerSession,
      { estimateId, line: { description: "Locked Line", quantity: 1, unit: "ea", unitCostCents: 100, source: "manual" } },
      testDb.db,
    );

    await approve(ownerSession, estimateId, testDb.db);

    await expect(
      addLine(ownerSession, { estimateId, line: { description: "Too Late", quantity: 1, unit: "ea", unitCostCents: 100, source: "manual" } }, testDb.db),
    ).rejects.toMatchObject({ code: "locked" });
    await expect(
      updateLine(ownerSession, { estimateLineId: added.lineId, patch: { quantity: 2 } }, testDb.db),
    ).rejects.toMatchObject({ code: "locked" });
    await expect(deleteLine(ownerSession, { estimateLineId: added.lineId }, testDb.db)).rejects.toMatchObject({
      code: "locked",
    });
    await expect(insertAssembly(ownerSession, { estimateId, assemblyId }, testDb.db)).rejects.toMatchObject({
      code: "locked",
    });
  });

  it("approve() rejects a sales user who did not create the estimate (not_found — the access gate, not a distinct 'forbidden')", async () => {
    const { id: estimateId } = await createEstimate(ownerSession, { propertyId, jobType: "replacement" }, testDb.db);
    await expect(approve(salesSession, estimateId, testDb.db)).rejects.toMatchObject({ code: "not_found" });
  });

  it("approve() allows the creator even as a sales user", async () => {
    const { id: estimateId } = await createEstimate(salesSession, { propertyId, jobType: "replacement" }, testDb.db);
    await approve(salesSession, estimateId, testDb.db);
    const result = await getWithLines(ownerSession, estimateId, testDb.db);
    expect(result?.estimate.status).toBe("approved");
  });

  it("approve() rejects an already-approved estimate", async () => {
    const { id: estimateId } = await createEstimate(ownerSession, { propertyId, jobType: "replacement" }, testDb.db);
    await approve(ownerSession, estimateId, testDb.db);
    await expect(approve(ownerSession, estimateId, testDb.db)).rejects.toMatchObject({ code: "already_approved" });
  });

  it("newRevision clones lines into a new draft estimate with revision + 1, editable again", async () => {
    const { id: estimateId } = await createEstimate(ownerSession, { propertyId, jobType: "replacement" }, testDb.db);
    await addLine(
      ownerSession,
      { estimateId, line: { description: "Rev 1 Line", quantity: 5, unit: "sq", unitCostCents: 1000, markupBps: 1000, source: "manual" } },
      testDb.db,
    );
    await approve(ownerSession, estimateId, testDb.db);

    const { id: revisionId } = await newRevision(ownerSession, estimateId, testDb.db);
    const revisionResult = await getWithLines(ownerSession, revisionId, testDb.db);
    expect(revisionResult?.estimate.revision).toBe(2);
    expect(revisionResult?.estimate.status).toBe("draft");
    expect(revisionResult?.lines).toHaveLength(1);
    expect(revisionResult?.lines[0]?.description).toBe("Rev 1 Line");

    // Editable again: no "locked" rejection.
    await addLine(
      ownerSession,
      { estimateId: revisionId, line: { description: "Rev 2 addition", quantity: 1, unit: "ea", unitCostCents: 100, source: "manual" } },
      testDb.db,
    );
    const afterAdd = await getWithLines(ownerSession, revisionId, testDb.db);
    expect(afterAdd?.lines).toHaveLength(2);

    // Original estimate is untouched by the new revision's edits.
    const original = await getWithLines(ownerSession, estimateId, testDb.db);
    expect(original?.lines).toHaveLength(1);
  });
});

describe("insertAssembly", () => {
  it("blocks with 'no_measurement_linked' when the estimate has no measurement", async () => {
    const { id: estimateId } = await createEstimate(ownerSession, { propertyId, jobType: "replacement" }, testDb.db);
    await expect(insertAssembly(ownerSession, { estimateId, assemblyId }, testDb.db)).rejects.toMatchObject({
      code: "no_measurement_linked",
    });
  });

  it("evaluates formulas against the linked measurement and appends lines with source assembly:<id>", async () => {
    const { id: estimateId } = await createEstimate(ownerSession, { propertyId, jobType: "replacement", measurementReportId }, testDb.db);
    const result = await insertAssembly(ownerSession, { estimateId, assemblyId }, testDb.db);
    expect(result.insertedLineIds).toHaveLength(2);

    const withLines = await getWithLines(ownerSession, estimateId, testDb.db);
    const shingleLine = withLines?.lines.find((l) => l.description === "Test Shingle Bundle");
    const laborLine = withLines?.lines.find((l) => l.description === "Test Install Labor");
    expect(shingleLine?.quantity).toBe(60); // ceil(20 squares * 3)
    expect(laborLine?.quantity).toBe(20); // squares
    expect(shingleLine?.source).toBe(`assembly:${assemblyId}`);
    expect(shingleLine?.reviewState).toBe("accepted");
    expect(shingleLine?.confidence).toBeNull();
  });

  it("surfaces a FormulaError as EstimateDomainError('invalid_formula') and commits nothing (transactional)", async () => {
    const { id: estimateId } = await createEstimate(ownerSession, { propertyId, jobType: "replacement", measurementReportId }, testDb.db);
    await expect(
      insertAssembly(ownerSession, { estimateId, assemblyId: noFormulaMatchAssemblyId }, testDb.db),
    ).rejects.toBeInstanceOf(EstimateDomainError);
    await expect(
      insertAssembly(ownerSession, { estimateId, assemblyId: noFormulaMatchAssemblyId }, testDb.db),
    ).rejects.toMatchObject({ code: "invalid_formula" });

    const withLines = await getWithLines(ownerSession, estimateId, testDb.db);
    expect(withLines?.lines).toHaveLength(0); // nothing partially committed
  });
});

describe("per-id access scope (FR-021): a sales user cannot view/edit/delete/clone another user's estimate", () => {
  it("getWithLines returns null for a non-owning sales user, but the data for its creator and for owner_office", async () => {
    const { id: estimateId } = await createEstimate(salesSession, { propertyId, jobType: "replacement" }, testDb.db);

    expect(await getWithLines(otherSalesSession, estimateId, testDb.db)).toBeNull();
    expect(await getWithLines(salesSession, estimateId, testDb.db)).not.toBeNull();
    expect(await getWithLines(ownerSession, estimateId, testDb.db)).not.toBeNull();
  });

  it("addLine rejects a non-owning sales user with 'not_found'; the creator can still add", async () => {
    const { id: estimateId } = await createEstimate(salesSession, { propertyId, jobType: "replacement" }, testDb.db);
    const line = { description: "X", quantity: 1, unit: "ea", unitCostCents: 100, source: "manual" } as const;

    await expect(addLine(otherSalesSession, { estimateId, line }, testDb.db)).rejects.toMatchObject({
      code: "not_found",
    });
    await expect(addLine(salesSession, { estimateId, line }, testDb.db)).resolves.toBeDefined();
  });

  it("updateLine rejects a non-owning sales user with 'not_found'; the creator can still edit", async () => {
    const { id: estimateId } = await createEstimate(salesSession, { propertyId, jobType: "replacement" }, testDb.db);
    const added = await addLine(
      salesSession,
      { estimateId, line: { description: "X", quantity: 1, unit: "ea", unitCostCents: 100, source: "manual" } },
      testDb.db,
    );

    await expect(
      updateLine(otherSalesSession, { estimateLineId: added.lineId, patch: { quantity: 2 } }, testDb.db),
    ).rejects.toMatchObject({ code: "not_found" });
    await expect(
      updateLine(salesSession, { estimateLineId: added.lineId, patch: { quantity: 2 } }, testDb.db),
    ).resolves.toBeDefined();
  });

  it("deleteLine rejects a non-owning sales user with 'not_found'; the creator can still delete", async () => {
    const { id: estimateId } = await createEstimate(salesSession, { propertyId, jobType: "replacement" }, testDb.db);
    const added = await addLine(
      salesSession,
      { estimateId, line: { description: "X", quantity: 1, unit: "ea", unitCostCents: 100, source: "manual" } },
      testDb.db,
    );

    await expect(deleteLine(otherSalesSession, { estimateLineId: added.lineId }, testDb.db)).rejects.toMatchObject({
      code: "not_found",
    });
    await expect(deleteLine(salesSession, { estimateLineId: added.lineId }, testDb.db)).resolves.toBeDefined();
  });

  it("insertAssembly rejects a non-owning sales user with 'not_found'; the creator can still insert", async () => {
    const { id: estimateId } = await createEstimate(
      salesSession,
      { propertyId, jobType: "replacement", measurementReportId },
      testDb.db,
    );

    await expect(insertAssembly(otherSalesSession, { estimateId, assemblyId }, testDb.db)).rejects.toMatchObject({
      code: "not_found",
    });
    await expect(insertAssembly(salesSession, { estimateId, assemblyId }, testDb.db)).resolves.toBeDefined();
  });

  it("newRevision rejects a non-owning sales user with 'not_found'; the creator can still clone", async () => {
    const { id: estimateId } = await createEstimate(salesSession, { propertyId, jobType: "replacement" }, testDb.db);
    await approve(salesSession, estimateId, testDb.db);

    await expect(newRevision(otherSalesSession, estimateId, testDb.db)).rejects.toMatchObject({
      code: "not_found",
    });
    await expect(newRevision(salesSession, estimateId, testDb.db)).resolves.toBeDefined();
  });

  it("approve rejects a non-owning sales user with 'not_found'; owner_office can always approve", async () => {
    const { id: estimateId } = await createEstimate(salesSession, { propertyId, jobType: "replacement" }, testDb.db);

    await expect(approve(otherSalesSession, estimateId, testDb.db)).rejects.toMatchObject({ code: "not_found" });
    await expect(approve(ownerSession, estimateId, testDb.db)).resolves.toBeUndefined();
  });
});

describe("submitForReview (draft -> review, an optional workflow stage)", () => {
  it("transitions draft -> review and audits it", async () => {
    const { id: estimateId } = await createEstimate(ownerSession, { propertyId, jobType: "replacement" }, testDb.db);
    await submitForReview(ownerSession, estimateId, testDb.db);

    const result = await getWithLines(ownerSession, estimateId, testDb.db);
    expect(result?.estimate.status).toBe("review");

    const audits = await withCompany(
      ownerSession.companyId,
      (tx) => tx.select().from(auditLog).where(eq(auditLog.entityId, estimateId)),
      testDb.db,
    );
    expect(audits.some((a) => a.action === "submitted_for_review")).toBe(true);
  });

  it("approve() accepts a 'review' estimate (review -> approved)", async () => {
    const { id: estimateId } = await createEstimate(ownerSession, { propertyId, jobType: "replacement" }, testDb.db);
    await submitForReview(ownerSession, estimateId, testDb.db);
    await approve(ownerSession, estimateId, testDb.db);

    const result = await getWithLines(ownerSession, estimateId, testDb.db);
    expect(result?.estimate.status).toBe("approved");
  });

  it("review does not lock line editing — only approved does", async () => {
    const { id: estimateId } = await createEstimate(ownerSession, { propertyId, jobType: "replacement" }, testDb.db);
    await submitForReview(ownerSession, estimateId, testDb.db);

    await expect(
      addLine(
        ownerSession,
        { estimateId, line: { description: "Still editable in review", quantity: 1, unit: "ea", unitCostCents: 100, source: "manual" } },
        testDb.db,
      ),
    ).resolves.toBeDefined();
  });

  it("rejects submitting an already-in-review estimate again", async () => {
    const { id: estimateId } = await createEstimate(ownerSession, { propertyId, jobType: "replacement" }, testDb.db);
    await submitForReview(ownerSession, estimateId, testDb.db);
    await expect(submitForReview(ownerSession, estimateId, testDb.db)).rejects.toMatchObject({
      code: "invalid_transition",
    });
  });

  it("rejects submitting an approved estimate for review", async () => {
    const { id: estimateId } = await createEstimate(ownerSession, { propertyId, jobType: "replacement" }, testDb.db);
    await approve(ownerSession, estimateId, testDb.db);
    await expect(submitForReview(ownerSession, estimateId, testDb.db)).rejects.toMatchObject({
      code: "invalid_transition",
    });
  });
});

describe("requestAiDraft (T037 binding decision 1: guarded queue transition)", () => {
  it("marks draft_status=queued and audits it, for an eligible replacement estimate with a measurement linked", async () => {
    const { id: estimateId } = await createEstimate(ownerSession, { propertyId, jobType: "replacement", measurementReportId }, testDb.db);

    await requestAiDraft(ownerSession, estimateId, testDb.db);

    const result = await getWithLines(ownerSession, estimateId, testDb.db);
    expect(result?.estimate.draftStatus).toBe("queued");

    const audits = await withCompany(
      ownerSession.companyId,
      (tx) => tx.select().from(auditLog).where(eq(auditLog.entityId, estimateId)),
      testDb.db,
    );
    expect(audits.some((a) => a.action === "ai_draft_requested")).toBe(true);
  });

  it("rejects a repair job with code 'wrong_job_type' (FR-007: AI drafting is replacement-only)", async () => {
    const { id: estimateId } = await createEstimate(ownerSession, { propertyId, jobType: "repair", measurementReportId }, testDb.db);
    await expect(requestAiDraft(ownerSession, estimateId, testDb.db)).rejects.toMatchObject({ code: "wrong_job_type" });
  });

  it("rejects an estimate with no measurement linked with code 'no_measurement_linked'", async () => {
    const { id: estimateId } = await createEstimate(ownerSession, { propertyId, jobType: "replacement" }, testDb.db);
    await expect(requestAiDraft(ownerSession, estimateId, testDb.db)).rejects.toMatchObject({ code: "no_measurement_linked" });
  });

  it("rejects an approved estimate with code 'locked'", async () => {
    const { id: estimateId } = await createEstimate(ownerSession, { propertyId, jobType: "replacement", measurementReportId }, testDb.db);
    await approve(ownerSession, estimateId, testDb.db);
    await expect(requestAiDraft(ownerSession, estimateId, testDb.db)).rejects.toMatchObject({ code: "locked" });
  });

  it("rejects a second request while one is already queued/drafting with code 'draft_in_progress'", async () => {
    const { id: estimateId } = await createEstimate(ownerSession, { propertyId, jobType: "replacement", measurementReportId }, testDb.db);
    await requestAiDraft(ownerSession, estimateId, testDb.db);
    await expect(requestAiDraft(ownerSession, estimateId, testDb.db)).rejects.toMatchObject({ code: "draft_in_progress" });
  });

  it("rejects a non-owning sales user with 'not_found'; the creator can still request it", async () => {
    const { id: estimateId } = await createEstimate(salesSession, { propertyId, jobType: "replacement", measurementReportId }, testDb.db);
    await expect(requestAiDraft(otherSalesSession, estimateId, testDb.db)).rejects.toMatchObject({ code: "not_found" });
    await expect(requestAiDraft(salesSession, estimateId, testDb.db)).resolves.toBeUndefined();
  });

  it(
    "Finding 1b (group-H fix-round-1): allows a re-request once a queued/drafting draft is stale " +
      "(updated_at older than AI_DRAFT_STALE_THRESHOLD_MS) — recovers a stuck draft instead of " +
      "rejecting forever",
    async () => {
      const { id: estimateId } = await createEstimate(ownerSession, { propertyId, jobType: "replacement", measurementReportId }, testDb.db);
      await requestAiDraft(ownerSession, estimateId, testDb.db);

      // Still fresh: a second request is rejected.
      await expect(requestAiDraft(ownerSession, estimateId, testDb.db)).rejects.toMatchObject({ code: "draft_in_progress" });

      // Simulate the draft having sat `queued` past the staleness window
      // (a stuck job: the Inngest event never arrived, or the worker
      // crashed without reaching a terminal status).
      const staleUpdatedAt = new Date(Date.now() - AI_DRAFT_STALE_THRESHOLD_MS - 1000);
      await withCompany(
        ownerSession.companyId,
        (tx) => tx.update(estimate).set({ updatedAt: staleUpdatedAt }).where(eq(estimate.id, estimateId)),
        testDb.db,
      );

      await expect(requestAiDraft(ownerSession, estimateId, testDb.db)).resolves.toBeUndefined();
      const result = await getWithLines(ownerSession, estimateId, testDb.db);
      expect(result?.estimate.draftStatus).toBe("queued"); // re-queued successfully
    },
  );
});

describe("markAiDraftFailed (Finding 1a: an inngest.send failure must never leave a draft silently 'queued')", () => {
  it("marks draft_status=failed with draft_error and audits it, regardless of the estimate's current draft_status", async () => {
    const { id: estimateId } = await createEstimate(ownerSession, { propertyId, jobType: "replacement", measurementReportId }, testDb.db);
    await requestAiDraft(ownerSession, estimateId, testDb.db); // -> queued

    await markAiDraftFailed(ownerSession, estimateId, "Could not start the AI draft.", testDb.db);

    const result = await getWithLines(ownerSession, estimateId, testDb.db);
    expect(result?.estimate.draftStatus).toBe("failed");
    expect(result?.estimate.draftError).toBe("Could not start the AI draft.");

    const audits = await withCompany(
      ownerSession.companyId,
      (tx) => tx.select().from(auditLog).where(eq(auditLog.entityId, estimateId)),
      testDb.db,
    );
    expect(audits.some((a) => a.action === "ai_draft_failed")).toBe(true);
  });
});

describe("listEstimates visibility scope (FR-021)", () => {
  it("a sales user sees only estimates they created; owner sees all", async () => {
    const ownerEstimate = await createEstimate(ownerSession, { propertyId, jobType: "replacement" }, testDb.db);
    const salesEstimate = await createEstimate(salesSession, { propertyId, jobType: "repair" }, testDb.db);

    const salesView = await listEstimates(salesSession, testDb.db);
    expect(salesView.some((e) => e.id === salesEstimate.id)).toBe(true);
    expect(salesView.some((e) => e.id === ownerEstimate.id)).toBe(false);

    const ownerView = await listEstimates(ownerSession, testDb.db);
    expect(ownerView.some((e) => e.id === salesEstimate.id)).toBe(true);
    expect(ownerView.some((e) => e.id === ownerEstimate.id)).toBe(true);
  });
});

/**
 * T047 (SC-001) — THE SEED, PRICED ON TWO REAL ROOFS.
 *
 * Every other pricing case in this repo builds its own catalog, which proves
 * the engine and says nothing about what a freshly provisioned contractor
 * actually gets. This one runs `applyBaselineCatalog` — the same function
 * `scripts/provision-company.ts` and `seedInto` call — and prices the shipped
 * assembly against a 6/12 single-storey single-layer roof and a 10/12
 * two-storey two-layer one.
 *
 * WHAT THE EXPECTED SET IS, AND WHY IT IS NOT WHAT THE TASK ORIGINALLY SAID.
 * tasks.md asked for `{STEEP_GT, HIGH_2STORY, ARMV_2}`, and that set is no
 * longer producible from the seed:
 *
 *   - `STEEP_GT` was REMOVED outright. The seed already charges for pitch as a
 *     line item — `Steep-Slope Labor Adder`, $25.00 a square above 8/12 — and
 *     a pitch MULTIPLIER beside it charges the same physical fact twice
 *     (known-limitations 1.21). Two mechanisms for one charge, with a boolean
 *     between them and a double charge, is a trap with a longer fuse than a
 *     flat rate.
 *   - `ARMV_2` ships `active: false`, because `applies_to_kinds` scopes by
 *     `price_book_item.kind` and that is the wrong axis for "which work does
 *     the layer count drive": scoped to `labor` it lands on INSTALL labour and
 *     on the steep adder, and misses `Tear-Off Disposal` entirely because that
 *     row is `kind = 'disposal'` (1.22, task T042b).
 *
 * So the assertion is `{HIGH_2STORY}` — the one band the seed ships live —
 * PLUS the steep-slope LINE, which is the mechanism that actually prices pitch
 * here. Both halves matter: a set assertion alone would pass on a seed that
 * had quietly lost the adder.
 */
describe("the shipped seed, priced on a shallow roof and a steep two-storey one (T047, SC-001)", () => {
  let seedCompanyId: string;
  let seedSession: Session;
  let seedPropertyId: string;
  let seedAssemblyId: string;
  let shallowReportId: string;
  let steepReportId: string;

  const SQUARES = 20;

  /** The measurement columns both reports share, so the only difference between them is the job. */
  const SHARED_MEASUREMENT = {
    provenance: "manual" as const,
    status: "complete" as const,
    totalAreaSqft: SQUARES * 100,
    squares: SQUARES,
    ridgeFt: 40,
    hipFt: 0,
    valleyFt: 0,
    eaveFt: 100,
    rakeFt: 80,
    penetrationsCount: 3,
    wasteSuggestedBps: 1000,
  };

  beforeAll(async () => {
    seedCompanyId = await withoutTenant(async (tx) => {
      const [row] = await tx
        .insert(company)
        .values({ name: "Seeded Roofing", slug: "seeded-roofing-t047", taxRateBps: 0 })
        .returning({ id: company.id });
      return row!.id;
    }, testDb.db);

    const setup = await withCompany(
      seedCompanyId,
      async (tx) => {
        const [owner] = await tx
          .insert(appUser)
          .values({ companyId: seedCompanyId, email: "owner@seeded-t047.test", name: "Owner", role: "owner_office" })
          .returning({ id: appUser.id });
        const [cust] = await tx
          .insert(customer)
          .values({ companyId: seedCompanyId, primaryName: "Seed Customer" })
          .returning({ id: customer.id });
        const [prop] = await tx
          .insert(property)
          .values({
            companyId: seedCompanyId,
            customerId: cust!.id,
            addressLine1: "1 Seeded Way",
            city: "Austin",
            state: "TX",
            zip: "78745",
          })
          .returning({ id: property.id });
        const [shallow] = await tx
          .insert(measurementReport)
          .values({
            companyId: seedCompanyId,
            propertyId: prop!.id,
            enteredBy: owner!.id,
            ...SHARED_MEASUREMENT,
            predominantPitch: "6/12",
            pitchRise: 6,
            stories: 1,
            layerCount: 1,
          })
          .returning({ id: measurementReport.id });
        const [steep] = await tx
          .insert(measurementReport)
          .values({
            companyId: seedCompanyId,
            propertyId: prop!.id,
            enteredBy: owner!.id,
            ...SHARED_MEASUREMENT,
            predominantPitch: "10/12",
            pitchRise: 10,
            stories: 2,
            layerCount: 2,
          })
          .returning({ id: measurementReport.id });
        return {
          ownerId: owner!.id,
          propertyId: prop!.id,
          shallowReportId: shallow!.id,
          steepReportId: steep!.id,
        };
      },
      testDb.db,
    );

    seedSession = { userId: setup.ownerId, companyId: seedCompanyId, role: "owner_office" };
    seedPropertyId = setup.propertyId;
    shallowReportId = setup.shallowReportId;
    steepReportId = setup.steepReportId;

    // THE REAL PROVISIONING PATH, on the bare handle — the same
    // system context `scripts/provision-company.ts` runs in.
    const applied = await applyBaselineCatalog(testDb.db, seedCompanyId);
    expect(applied.applied, "the baseline catalog was written").toBe(true);
    expect(applied.assemblyId).not.toBeNull();
    seedAssemblyId = applied.assemblyId!;
  });

  async function priceAgainst(reportId: string) {
    const { id: estimateId } = await createEstimate(
      seedSession,
      { propertyId: seedPropertyId, jobType: "replacement", measurementReportId: reportId },
      testDb.db,
    );
    const result = await insertAssembly(seedSession, { estimateId, assemblyId: seedAssemblyId }, testDb.db);
    const lines = await withCompany(
      seedCompanyId,
      (tx) => tx.select().from(estimateLine).where(eq(estimateLine.estimateId, estimateId)).orderBy(estimateLine.position),
      testDb.db,
    );
    const modifiers = await withCompany(
      seedCompanyId,
      (tx) =>
        tx
          .select()
          .from(estimateLineModifier)
          .where(
            inArray(
              estimateLineModifier.estimateLineId,
              lines.map((line) => line.id),
            ),
          ),
      testDb.db,
    );
    return { estimateId, result, lines, modifiers };
  }

  it("a 6/12 single-storey single-layer roof carries NO steep-slope charge at all", async () => {
    const { result, lines, modifiers } = await priceAgainst(shallowReportId);

    // NOT a line at quantity zero, which is what shipped before the adder
    // carried `assembly_item.condition`: a charge that does not belong on the
    // job should not be on the estimate.
    expect(lines.map((line) => line.description)).not.toContain(STEEP_SLOPE_LABOR_ADDER_NAME);
    expect(result.skipped.map((item) => item.name)).toContain(STEEP_SLOPE_LABOR_ADDER_NAME);
    expect(result.skipped.find((item) => item.name === STEEP_SLOPE_LABOR_ADDER_NAME)!.reason).toContain("pitch rise is 6");

    // And no band fires either: the seeded height band needs two storeys.
    expect(modifiers.map((row) => row.code)).toEqual([]);
  });

  it("a 10/12 two-storey two-layer roof carries exactly {HIGH_2STORY}, plus the steep-slope LINE", async () => {
    const { lines, modifiers } = await priceAgainst(steepReportId);

    // THE LINE — the mechanism the seed actually prices pitch with.
    const adder = lines.find((line) => line.description === STEEP_SLOPE_LABOR_ADDER_NAME);
    expect(adder, "the steep-slope adder is on the estimate").toBeDefined();
    expect(adder!.quantity, "at every square of the roof").toBe(SQUARES);

    // THE BAND SET — exactly one code, and it is the height band.
    expect([...new Set(modifiers.map((row) => row.code))]).toEqual(["HIGH_2STORY"]);
    // `ARMV_2` ships switched off and MUST NOT have fired on a two-layer
    // roof — which is the only thing standing between this seed and a
    // surcharge on work the layer count does not drive (1.22).
    expect(modifiers.map((row) => row.code)).not.toContain("ARMV_2");
    // `STEEP_GT` is not in the catalog at all; a band beside the adder would
    // charge for pitch twice (1.21).
    expect(modifiers.map((row) => row.code)).not.toContain("STEEP_GT");

    // The band reached the LABOUR lines and nothing else — `applies_to_kinds`
    // is `['labor']`, and a material line with a zero-delta snapshot row would
    // be noise in a panel whose job is to explain.
    const bandedLineIds = new Set(modifiers.map((row) => row.estimateLineId));
    const bandedDescriptions = lines.filter((line) => bandedLineIds.has(line.id)).map((line) => line.description).sort();
    expect(bandedDescriptions).toEqual(["Install Labor", "Steep-Slope Labor Adder", "Tear-Off Labor"]);

    // Every applied row carries its reason and its own arithmetic, which is
    // what the "why is this number" panel prints.
    for (const row of modifiers) {
      expect(row.reason).toBe("number of stories is 2, which is at least 2");
      expect(row.baselineLabeled, "the seeded band is ours until a human retunes it").toBe(true);
      expect(row.deltaCents).toBe(Math.round((row.basisCents * row.factorBps) / 10_000));
    }
  });

  it("the two roofs differ in the money, not just in the rows", async () => {
    // The feature's whole claim, in dollars. Both estimates are the same
    // assembly over the same 20 squares; only the job differs.
    const shallow = await priceAgainst(shallowReportId);
    const steep = await priceAgainst(steepReportId);

    const shallowTotals = (await getWithLines(seedSession, shallow.estimateId, testDb.db))!.totals;
    const steepTotals = (await getWithLines(seedSession, steep.estimateId, testDb.db))!.totals;

    expect(steepTotals.totalCostCents).toBeGreaterThan(shallowTotals.totalCostCents);
    // The steep roof's extra cost is the adder LINE plus the height band on
    // the labour lines — both, not one dressed as the other.
    expect(steep.lines.length).toBe(shallow.lines.length + 1);
    expect(steep.modifiers.length).toBeGreaterThan(0);
    expect(shallow.modifiers.length).toBe(0);
  });
});
