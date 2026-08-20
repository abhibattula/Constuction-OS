/**
 * T036 / T036a / T036b / T037 / T038 — the pricing path end to end, on real
 * Postgres (pglite, zero env vars): conditions applied and snapshotted, waste
 * applied exactly once, labour hours recorded, and a revision that keeps its
 * multipliers.
 *
 * Every expected cent is hand-derived from the fixture and written out beside
 * it. The stacked labour figure below is the one number in this feature an
 * estimator will actually argue about, so it is spelled out in full rather
 * than compared against a second call to the engine.
 */
import { and, eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { withCompany, withoutTenant } from "@/db";
import { auditLog } from "@/db/schema/audit";
import { company } from "@/db/schema/company";
import { conditionModifier, estimateLineModifier } from "@/db/schema/conditions";
import { customer } from "@/db/schema/customer";
import { estimateLine } from "@/db/schema/estimate";
import { measurementReport } from "@/db/schema/measurement";
import { assembly, assemblyItem, costComponentsForKind, crew, priceBookItem } from "@/db/schema/pricebook";
import { property } from "@/db/schema/property";
import { appUser } from "@/db/schema/user";
import type { Session } from "@/lib/auth";
import { createTestDb, type TestDb } from "@/test/db";
import { createConditionModifier, deleteConditionModifier, updateConditionModifier } from "@/modules/pricebook";
import { editLine, getProposalReadiness } from "./dispositions";
import { getConditionExplanations } from "./explain";
import {
  addLine,
  approve,
  createEstimate,
  getWithLines,
  insertAssembly,
  newRevision,
  updateLine,
  type EstimateLinePatch,
} from "./index";

let testDb: TestDb;
let session: Session;
let companyId: string;
let propertyId: string;
/** 6/12, one storey, one layer — no band fires. */
let shallowReportId: string;
/** 10/12, two storeys, two layers — all three bands fire. */
let steepReportId: string;

/**
 * The three industry bands, in the shape data-model.md §2 specifies. Ordered
 * so pitch compounds first, then height, then layers — the order the trade
 * reasons in, and the order that decides the cents once each step is rounded.
 */
const BANDS = [
  { code: "STEEP_GT", name: "Steep slope 10/12-12/12", category: "pitch", factorBps: 2500, applyOrder: 10, condition: { kind: "between", var: "pitch_rise", lower: 10, upper: 12 } },
  { code: "HIGH_2STORY", name: "Two storeys or more", category: "story", factorBps: 1000, applyOrder: 20, condition: { kind: "compare", var: "stories", op: "gte", value: 2 } },
  { code: "ARMV_2", name: "Tear-off, two layers", category: "layers", factorBps: 1500, applyOrder: 30, condition: { kind: "compare", var: "layer_count", op: "gte", value: 2 } },
] as const;

/**
 * Install Labor at $75.00 a square, run through all three bands:
 *
 *   7500  +2500bps -> +1875 (7500 x 0.25)              =  9375
 *   9375  +1000bps -> + 938 (937.5, half-up)           = 10313
 *  10313  +1500bps -> +1547 (1546.95, half-up)         = 11860
 *
 * 7500 + 1875 + 938 + 1547 = 11860 — the closure invariant, by hand.
 * A 58% labour uplift, which is the whole argument for the feature.
 */
const LABOR_BASE_CENTS = 7500;
const LABOR_STACKED_CENTS = 11_860;
const LABOR_DELTAS = [1875, 938, 1547];
/** At 20 squares: 20 x 7500 = 150000 -> 20 x 11860 = 237200. */
const LABOR_LINE_DELTAS = [37_500, 18_760, 30_940];

const SQUARES = 20;

beforeAll(async () => {
  testDb = await createTestDb();

  companyId = await withoutTenant(async (tx) => {
    const [row] = await tx
      .insert(company)
      .values({ name: "Mike Roofing", slug: "mike-roofing-conditions", taxRateBps: 0 })
      .returning({ id: company.id });
    return row!.id;
  }, testDb.db);

  const setup = await withCompany(
    companyId,
    async (tx) => {
      const [owner] = await tx
        .insert(appUser)
        .values({ companyId, email: "owner@conditions.test", name: "Owner", role: "owner_office" })
        .returning({ id: appUser.id });
      const [cust] = await tx.insert(customer).values({ companyId, primaryName: "Conditions Customer" }).returning({ id: customer.id });
      const [prop] = await tx
        .insert(property)
        .values({ companyId, customerId: cust!.id, addressLine1: "1 Steep Ln", city: "Austin", state: "TX", zip: "78745" })
        .returning({ id: property.id });

      const [shallow] = await tx
        .insert(measurementReport)
        .values({
          companyId,
          propertyId: prop!.id,
          provenance: "manual",
          status: "complete",
          totalAreaSqft: SQUARES * 100,
          squares: SQUARES,
          predominantPitch: "6/12",
          pitchRise: 6,
          stories: 1,
          layerCount: 1,
          eaveFt: 100,
          rakeFt: 80,
          ridgeFt: 40,
          hipFt: 10,
          valleyFt: 12,
          penetrationsCount: 3,
          wasteSuggestedBps: 1000,
          enteredBy: owner!.id,
        })
        .returning({ id: measurementReport.id });

      const [steep] = await tx
        .insert(measurementReport)
        .values({
          companyId,
          propertyId: prop!.id,
          provenance: "manual",
          status: "complete",
          totalAreaSqft: SQUARES * 100,
          squares: SQUARES,
          predominantPitch: "10/12",
          pitchRise: 10,
          stories: 2,
          layerCount: 2,
          eaveFt: 100,
          rakeFt: 80,
          ridgeFt: 40,
          hipFt: 10,
          valleyFt: 12,
          penetrationsCount: 3,
          wasteSuggestedBps: 1000,
          enteredBy: owner!.id,
        })
        .returning({ id: measurementReport.id });

      for (const band of BANDS) {
        await tx.insert(conditionModifier).values({
          companyId,
          code: band.code,
          name: band.name,
          category: band.category,
          target: "labor",
          factorBps: band.factorBps,
          applyOrder: band.applyOrder,
          condition: band.condition,
          // Scoped to labour items: an unrestricted band would write a
          // zero-delta snapshot row against every material line on the
          // estimate, which is noise in a panel that exists to explain.
          appliesToKinds: ["labor"],
          origin: "manual",
        });
      }

      return { userId: owner!.id, propertyId: prop!.id, shallowReportId: shallow!.id, steepReportId: steep!.id };
    },
    testDb.db,
  );

  session = { userId: setup.userId, companyId, role: "owner_office" };
  propertyId = setup.propertyId;
  shallowReportId = setup.shallowReportId;
  steepReportId = setup.steepReportId;
});

afterAll(async () => {
  await testDb.close();
});

// --- Fixture builders ------------------------------------------------------------

interface ItemSpec {
  name: string;
  kind: "material" | "labor" | "other";
  unit: string;
  unitCostCents: number;
  quantityFormula: string;
  wasteApplies?: boolean;
  defaultWasteBps?: number | null;
  condition?: unknown;
  crewId?: string | null;
  crewHoursPerUnit?: number | null;
  /** `assembly_item.optional` — only added when the estimator asks for it (T045, limitation 1.15). */
  optional?: boolean;
  /** `price_book_item.taxable` — FR-022's per-item flag, copied onto the line. */
  taxable?: boolean;
}

async function makeAssembly(name: string, specs: readonly ItemSpec[]): Promise<{ assemblyId: string; itemIds: string[] }> {
  return withCompany(
    companyId,
    async (tx) => {
      const [asm] = await tx
        .insert(assembly)
        .values({ companyId, name, jobType: "replacement" })
        .returning({ id: assembly.id });
      const itemIds: string[] = [];
      let position = 1;
      for (const spec of specs) {
        const [item] = await tx
          .insert(priceBookItem)
          .values({
            companyId,
            kind: spec.kind,
            name: spec.name,
            unit: spec.unit as "sq",
            unitCostCents: spec.unitCostCents,
            ...costComponentsForKind(spec.kind, spec.unitCostCents),
            origin: "manual",
            wasteApplies: spec.wasteApplies ?? false,
            defaultWasteBps: spec.defaultWasteBps ?? null,
            taxable: spec.taxable ?? true,
            ...(spec.crewId
              ? { crewId: spec.crewId, laborBasis: "crew_hours" as const, crewHoursPerUnit: spec.crewHoursPerUnit ?? 1, laborCostSource: "derived" as const }
              : {}),
          })
          .returning({ id: priceBookItem.id });
        await tx.insert(assemblyItem).values({
          companyId,
          assemblyId: asm!.id,
          priceBookItemId: item!.id,
          quantityFormula: spec.quantityFormula,
          position: position++,
          condition: spec.condition ?? null,
          optional: spec.optional ?? false,
        });
        itemIds.push(item!.id);
      }
      return { assemblyId: asm!.id, itemIds };
    },
    testDb.db,
  );
}

async function linesOf(estimateId: string) {
  return withCompany(
    companyId,
    (tx) => tx.select().from(estimateLine).where(eq(estimateLine.estimateId, estimateId)).orderBy(estimateLine.position),
    testDb.db,
  );
}

async function lineById(estimateLineId: string) {
  const [row] = await withCompany(
    companyId,
    (tx) => tx.select().from(estimateLine).where(eq(estimateLine.id, estimateLineId)).limit(1),
    testDb.db,
  );
  return row!;
}

async function modifiersOf(estimateLineId: string) {
  return withCompany(
    companyId,
    (tx) =>
      tx
        .select()
        .from(estimateLineModifier)
        .where(eq(estimateLineModifier.estimateLineId, estimateLineId))
        .orderBy(estimateLineModifier.applyOrder, estimateLineModifier.code),
    testDb.db,
  );
}

// --- T036: conditions on the line ------------------------------------------------

describe("conditions applied at pricing time (T036)", () => {
  it("charges nothing extra on a 6/12 single-storey single-layer roof", async () => {
    const { assemblyId } = await makeAssembly("Shallow Labor", [
      { name: "Install Labor (shallow)", kind: "labor", unit: "sq", unitCostCents: LABOR_BASE_CENTS, quantityFormula: "squares" },
    ]);
    const { id: estimateId } = await createEstimate(
      session,
      { propertyId, jobType: "replacement", measurementReportId: shallowReportId },
      testDb.db,
    );
    await insertAssembly(session, { estimateId, assemblyId }, testDb.db);

    const [line] = await linesOf(estimateId);
    expect(line!.unitCostCents).toBe(LABOR_BASE_CENTS);
    expect(line!.laborCostCents).toBe(LABOR_BASE_CENTS);
    expect(await modifiersOf(line!.id)).toHaveLength(0);
  });

  it("stacks the three bands on a 10/12 two-storey two-layer roof, and the amounts add up", async () => {
    const { assemblyId } = await makeAssembly("Steep Labor", [
      { name: "Install Labor (steep)", kind: "labor", unit: "sq", unitCostCents: LABOR_BASE_CENTS, quantityFormula: "squares" },
    ]);
    const { id: estimateId } = await createEstimate(
      session,
      { propertyId, jobType: "replacement", measurementReportId: steepReportId },
      testDb.db,
    );
    await insertAssembly(session, { estimateId, assemblyId }, testDb.db);

    const [line] = await linesOf(estimateId);
    expect(line!.quantity).toBe(SQUARES);
    expect(line!.laborCostCents).toBe(LABOR_STACKED_CENTS);
    expect(line!.unitCostCents).toBe(LABOR_STACKED_CENTS);

    const rows = await modifiersOf(line!.id);
    expect(rows.map((r) => r.code)).toEqual(["STEEP_GT", "HIGH_2STORY", "ARMV_2"]);
    expect(rows.map((r) => r.deltaCents)).toEqual(LABOR_DELTAS);
    expect(rows.map((r) => r.basisCents)).toEqual([7500, 9375, 10_313]);
    expect(rows.map((r) => r.lineDeltaCents)).toEqual(LABOR_LINE_DELTAS);

    // THE CLOSURE INVARIANT, on the STORED rows rather than in the engine's
    // own return value: the panel reads these columns, so these columns are
    // what has to reconcile.
    expect(LABOR_BASE_CENTS + rows.reduce((sum, r) => sum + r.deltaCents, 0)).toBe(line!.laborCostCents);
    const preLineCost = SQUARES * LABOR_BASE_CENTS;
    const postLineCost = SQUARES * line!.laborCostCents;
    expect(rows.reduce((sum, r) => sum + r.lineDeltaCents, 0)).toBe(postLineCost - preLineCost);

    // Every row carries the sentence that explains it — the panel's whole
    // reason for existing.
    expect(rows[0]!.reason).toContain("pitch rise is 10");
    expect(rows[1]!.reason).toContain("number of stories is 2");
    expect(rows[2]!.reason).toContain("existing layer count is 2");
  });

  it("an INACTIVE band writes no snapshot row and moves no money", async () => {
    // The ruling on report concern 1: `active: false` is the mechanism the
    // whole pitch-band decision rests on, and nothing proved it did anything
    // — `baseline.test.ts` asserted the flag's VALUE in the database and
    // stopped there. `loadLinePricingContext` is the only reader that feeds
    // pricing, and it filters on `active`; this is what says so.
    await withCompany(
      companyId,
      (tx) =>
        tx.insert(conditionModifier).values({
          companyId,
          code: "DORMANT",
          name: "A band nobody switched on",
          category: "complexity",
          target: "labor",
          // Large enough that its absence cannot be a rounding accident.
          factorBps: 9000,
          applyOrder: 1,
          condition: { kind: "always" },
          appliesToKinds: ["labor"],
          origin: "manual",
          active: false,
        }),
      testDb.db,
    );

    const { assemblyId } = await makeAssembly("Dormant Band", [
      { name: "Install Labor (dormant)", kind: "labor", unit: "sq", unitCostCents: LABOR_BASE_CENTS, quantityFormula: "squares" },
    ]);
    const { id: estimateId } = await createEstimate(
      session,
      { propertyId, jobType: "replacement", measurementReportId: shallowReportId },
      testDb.db,
    );
    await insertAssembly(session, { estimateId, assemblyId }, testDb.db);

    const [line] = await linesOf(estimateId);
    // +9000 bps would have taken 7500 to 14250. It did not.
    expect(line!.laborCostCents).toBe(LABOR_BASE_CENTS);
    expect(line!.unitCostCents).toBe(LABOR_BASE_CENTS);
    const rows = await modifiersOf(line!.id);
    expect(rows.map((r) => r.code)).not.toContain("DORMANT");

    // Switched on, the same band on the same roof moves the same line — so
    // the case above is about `active`, not about a predicate that never
    // matched or a scope that never covered it.
    await withCompany(
      companyId,
      (tx) => tx.update(conditionModifier).set({ active: true }).where(eq(conditionModifier.code, "DORMANT")),
      testDb.db,
    );
    const { id: liveEstimateId } = await createEstimate(
      session,
      { propertyId, jobType: "replacement", measurementReportId: shallowReportId },
      testDb.db,
    );
    await insertAssembly(session, { estimateId: liveEstimateId, assemblyId }, testDb.db);
    const [liveLine] = await linesOf(liveEstimateId);
    expect(liveLine!.laborCostCents).toBe(14_250);
    expect((await modifiersOf(liveLine!.id)).map((r) => r.code)).toContain("DORMANT");

    // Switched back off rather than deleted: the live line above now holds
    // a snapshot row referencing this band, and `estimate_line_modifier`
    // deliberately does NOT cascade from the catalog — deleting a band must
    // not erase the record of what it charged.
    await withCompany(
      companyId,
      (tx) => tx.update(conditionModifier).set({ active: false }).where(eq(conditionModifier.code, "DORMANT")),
      testDb.db,
    );
  });

  it("snapshots the factor, so a later catalog change cannot move a priced line (SC-009)", async () => {
    const { assemblyId } = await makeAssembly("Snapshot Labor", [
      { name: "Install Labor (snapshot)", kind: "labor", unit: "sq", unitCostCents: LABOR_BASE_CENTS, quantityFormula: "squares" },
    ]);
    const { id: estimateId } = await createEstimate(
      session,
      { propertyId, jobType: "replacement", measurementReportId: steepReportId },
      testDb.db,
    );
    await insertAssembly(session, { estimateId, assemblyId }, testDb.db);
    const [line] = await linesOf(estimateId);
    const before = await modifiersOf(line!.id);

    // Retune the band in the catalog, hard.
    await withCompany(
      companyId,
      (tx) => tx.update(conditionModifier).set({ factorBps: 9000 }).where(eq(conditionModifier.code, "STEEP_GT")),
      testDb.db,
    );

    const [after] = await linesOf(estimateId);
    expect(after!.laborCostCents).toBe(LABOR_STACKED_CENTS);
    expect((await modifiersOf(line!.id)).map((r) => r.factorBps)).toEqual(before.map((r) => r.factorBps));

    // Put it back for the tests that follow.
    await withCompany(
      companyId,
      (tx) => tx.update(conditionModifier).set({ factorBps: 2500 }).where(eq(conditionModifier.code, "STEEP_GT")),
      testDb.db,
    );
  });

  it("leaves an unattributed cost alone even when a condition would otherwise reach it", async () => {
    // The distinguishing case for the `cost_unclassified` rule. The bands
    // above are scoped to `labor` kinds, so a manual line escapes them by
    // having no kind at all — which would make the rule look load-bearing
    // when it was not. This condition is UNRESTRICTED and targets `other`,
    // which is precisely where an unattributed total sits, so only the rule
    // itself stands between it and the line.
    await withCompany(
      companyId,
      (tx) =>
        tx.insert(conditionModifier).values({
          companyId,
          code: "REMOTE_SITE",
          name: "Remote site",
          category: "region",
          target: "other",
          factorBps: 2000,
          applyOrder: 5,
          condition: { kind: "always" },
          appliesToKinds: null,
          origin: "manual",
        }),
      testDb.db,
    );

    const { id: estimateId } = await createEstimate(
      session,
      { propertyId, jobType: "replacement", measurementReportId: steepReportId },
      testDb.db,
    );
    const { lineId } = await addLine(
      session,
      { estimateId, line: { description: "Unattributed total", quantity: 1, unit: "ea", unitCostCents: 100_000, source: "manual" } },
      testDb.db,
    );

    const [line] = await linesOf(estimateId);
    // `other` here means "not taken apart", not "judged to be other". A
    // condition multiplies a component; applying one to this would assert a
    // split nobody made, and would inflate a number a human typed by hand.
    expect(line!.otherCostCents).toBe(100_000);
    expect(line!.unitCostCents).toBe(100_000);
    expect(line!.unitCostCents).not.toBe(120_000);
    expect(await modifiersOf(lineId)).toHaveLength(0);

    await withCompany(
      companyId,
      (tx) => tx.delete(conditionModifier).where(eq(conditionModifier.code, "REMOTE_SITE")),
      testDb.db,
    );
  });

  it("leaves a line whose cost nobody split alone, and says why", async () => {
    // `addLine` with a typed total: the cost lands in `other`, FLAGGED, and
    // a condition multiplies a COMPONENT — so there is nothing for it to
    // adjust. Applying one anyway would assert a split nobody made.
    const { id: estimateId } = await createEstimate(
      session,
      { propertyId, jobType: "replacement", measurementReportId: steepReportId },
      testDb.db,
    );
    const { lineId } = await addLine(
      session,
      { estimateId, line: { description: "Hand-priced labour", quantity: 20, unit: "sq", unitCostCents: LABOR_BASE_CENTS, source: "manual" } },
      testDb.db,
    );

    const [line] = await linesOf(estimateId);
    expect(line!.unitCostCents).toBe(LABOR_BASE_CENTS);
    expect(line!.costUnclassified).toBe(true);
    expect(line!.otherCostCents).toBe(LABOR_BASE_CENTS);
    expect(await modifiersOf(lineId)).toHaveLength(0);
  });
});

// --- T036: assembly_item.condition ------------------------------------------------

describe("an item that does not belong on this roof (T036, known-limitation 1.13)", () => {
  const STEEP_ADDER: ItemSpec = {
    name: "Steep-Slope Labor Adder (conditioned)",
    kind: "labor",
    unit: "sq",
    unitCostCents: 2500,
    quantityFormula: "squares",
    condition: { kind: "compare", var: "pitch_rise", op: "gte", value: 8 },
  };

  it("is not inserted at all on a shallow roof, and the reason is recorded", async () => {
    const { assemblyId } = await makeAssembly("Conditioned Shallow", [
      { name: "Tear-Off (cs)", kind: "labor", unit: "sq", unitCostCents: 6000, quantityFormula: "squares" },
      STEEP_ADDER,
    ]);
    const { id: estimateId } = await createEstimate(
      session,
      { propertyId, jobType: "replacement", measurementReportId: shallowReportId },
      testDb.db,
    );
    const result = await insertAssembly(session, { estimateId, assemblyId }, testDb.db);

    // Not a line at quantity zero — no line at all. Zero money was the old
    // outcome and the wrong shape: a charge that does not belong on the job
    // should not be on the estimate.
    expect(result.insertedLineIds).toHaveLength(1);
    expect((await linesOf(estimateId)).map((l) => l.description)).toEqual(["Tear-Off (cs)"]);

    expect(result.skipped).toHaveLength(1);
    expect(result.skipped[0]!.name).toBe(STEEP_ADDER.name);
    expect(result.skipped[0]!.reason).toContain("pitch rise is 6");
    expect(result.skipped[0]!.missingVars).toEqual([]);

    // Recorded, not merely returned: "why is there no steep-slope line on
    // this estimate" has to be answerable after the fact.
    const audits = await withCompany(
      companyId,
      (tx) => tx.select().from(auditLog).where(and(eq(auditLog.entityId, estimateId), eq(auditLog.action, "assembly_inserted"))),
      testDb.db,
    );
    expect(JSON.stringify(audits[0]!.newValue)).toContain("pitch rise is 6");
  });

  it("is inserted on a steep roof", async () => {
    const { assemblyId } = await makeAssembly("Conditioned Steep", [
      { name: "Tear-Off (ct)", kind: "labor", unit: "sq", unitCostCents: 6000, quantityFormula: "squares" },
      { ...STEEP_ADDER, name: "Steep-Slope Labor Adder (steep case)" },
    ]);
    const { id: estimateId } = await createEstimate(
      session,
      { propertyId, jobType: "replacement", measurementReportId: steepReportId },
      testDb.db,
    );
    const result = await insertAssembly(session, { estimateId, assemblyId }, testDb.db);
    expect(result.insertedLineIds).toHaveLength(2);
    expect(result.skipped).toEqual([]);
  });

  it("includes an item whose condition cannot be READ, and reports it apart from the skipped ones", async () => {
    // Removing money from an estimate on the strength of bad JSON is the
    // worse failure, so the item is priced. But it must not appear in
    // `skipped` (review M-6): that field means "not on the estimate", and a
    // panel grouping by it would tell an estimator a line is missing while
    // it sits in front of them.
    const { assemblyId } = await makeAssembly("Unreadable Condition", [
      { name: "Tear-Off (unreadable)", kind: "labor", unit: "sq", unitCostCents: 6000, quantityFormula: "squares" },
      {
        name: "Adder (unreadable condition)",
        kind: "labor",
        unit: "sq",
        unitCostCents: 1000,
        quantityFormula: "squares",
        condition: { kind: "compare", var: "pitch_rise" },
      },
    ]);
    const { id: estimateId } = await createEstimate(
      session,
      { propertyId, jobType: "replacement", measurementReportId: shallowReportId },
      testDb.db,
    );
    const result = await insertAssembly(session, { estimateId, assemblyId }, testDb.db);

    expect(result.insertedLineIds).toHaveLength(2);
    expect(result.skipped).toEqual([]);
    expect(result.conditionWarnings.map((w) => w.name)).toEqual(["Adder (unreadable condition)"]);
    expect(result.conditionWarnings[0]!.reason).toContain("could not be read");
    expect((await linesOf(estimateId)).map((l) => l.description)).toContain("Adder (unreadable condition)");
  });

  it("records that a condition could not be CHECKED, distinctly from not applying", async () => {
    // A report with no `access_rating`: data-model.md §7 requires the
    // difference between "does not apply" and "could not be evaluated" to
    // survive, because they are different things to tell an estimator.
    const { assemblyId } = await makeAssembly("Unmeasurable", [
      { name: "Tear-Off (um)", kind: "labor", unit: "sq", unitCostCents: 6000, quantityFormula: "squares" },
      {
        name: "Difficult Access Adder",
        kind: "labor",
        unit: "sq",
        unitCostCents: 1000,
        quantityFormula: "squares",
        condition: { kind: "compare", var: "access_rating", op: "gte", value: 4 },
      },
    ]);
    const { id: estimateId } = await createEstimate(
      session,
      { propertyId, jobType: "replacement", measurementReportId: steepReportId },
      testDb.db,
    );
    const result = await insertAssembly(session, { estimateId, assemblyId }, testDb.db);

    expect(result.skipped).toHaveLength(1);
    expect(result.skipped[0]!.missingVars).toEqual(["access_rating"]);
    expect(result.skipped[0]!.reason).toContain("this report records no access rating");
  });
});

// --- T045: the reader `assembly_item.optional` never had -------------------------

describe("an optional assembly item (T045, known-limitation 1.15)", () => {
  it("is left off the estimate, and says so, while its sibling is inserted", async () => {
    const { assemblyId } = await makeAssembly("With An Optional Extra", [
      { name: "Tear-Off (opt case)", kind: "labor", unit: "sq", unitCostCents: 6000, quantityFormula: "squares" },
      {
        name: "Gutter Guards (optional)",
        kind: "material",
        unit: "sq",
        unitCostCents: 4200,
        quantityFormula: "squares",
        optional: true,
      },
    ]);
    const { id: estimateId } = await createEstimate(
      session,
      { propertyId, jobType: "replacement", measurementReportId: steepReportId },
      testDb.db,
    );
    const result = await insertAssembly(session, { estimateId, assemblyId }, testDb.db);

    // The column has said "not inserted unless the estimator asks for it"
    // since migration 0041 and NOTHING honoured it — inert only while nothing
    // could author a `true`. T045's editor is where that stops being true,
    // and the failure would have been silent in the worst direction: an
    // optional item priced into every estimate at full cost.
    expect(result.insertedLineIds).toHaveLength(1);
    expect((await linesOf(estimateId)).map((l) => l.description)).toEqual(["Tear-Off (opt case)"]);
    expect(result.skipped.map((s) => s.name)).toEqual(["Gutter Guards (optional)"]);
    expect(result.skipped[0]!.reason).toContain("optional");

    // And the estimate's money is the tear-off alone: 20 sq x $60.00, with
    // the storey and layer bands on the labour (7500 is the base in the
    // stacked fixture above; this item is 6000).
    const [line] = await linesOf(estimateId);
    expect(line!.unitCostCents).toBeGreaterThan(0);
    const totals = (await getWithLines(session, estimateId, testDb.db))!.totals;
    expect(totals.lineCount).toBe(1);
  });
});

// --- FR-022: the per-item non-taxable flag ---------------------------------------

describe("a non-taxable catalog item (FR-022, T045)", () => {
  it("puts a non-taxable line on the estimate, and the tax base leaves it out", async () => {
    const { assemblyId } = await makeAssembly("With A Permit", [
      { name: "Install (tax case)", kind: "labor", unit: "sq", unitCostCents: 5000, quantityFormula: "squares" },
      {
        name: "Permit (tax case)",
        kind: "other",
        unit: "ea",
        unitCostCents: 15_000,
        quantityFormula: "1",
        taxable: false,
      },
    ]);
    const { id: estimateId } = await createEstimate(
      session,
      // The shallow report, so no band moves the labour and the arithmetic
      // below is the fixture's own numbers rather than the stack's.
      { propertyId, jobType: "replacement", measurementReportId: shallowReportId },
      testDb.db,
    );
    await insertAssembly(session, { estimateId, assemblyId }, testDb.db);

    const lines = await linesOf(estimateId);
    const permit = lines.find((l) => l.description === "Permit (tax case)")!;
    const install = lines.find((l) => l.description === "Install (tax case)")!;
    // `price_book_item.taxable` has existed since migration 0037 with NOTHING
    // propagating it: an item marked non-taxable was still taxed on every
    // estimate, which made FR-022's flag a setting with no effect.
    expect(permit.taxable).toBe(false);
    expect(install.taxable).toBe(true);

    // 20 sq x $50.00 = $1,000.00 taxable; the $150.00 permit is in the
    // subtotal and out of the base. Asserted on `taxBaseCents` rather than on
    // tax itself, so it holds at this fixture's 0% rate — the base is what
    // the flag actually moves.
    const totals = (await getWithLines(session, estimateId, testDb.db))!.totals;
    expect(totals.subtotalCents).toBe(100_000 + 15_000);
    expect(totals.taxBaseCents).toBe(100_000);
  });

  it("propagates the flag through addLine too, not only through an assembly", async () => {
    // `addLine` is the OTHER writer that knows which catalog row a line is
    // priced from. A flag honoured on one path and not the other is the seam
    // shape every Critical on this project has taken.
    const { itemIds } = await makeAssembly("Permit Direct", [
      {
        name: "Permit (direct)",
        kind: "other",
        unit: "ea",
        unitCostCents: 15_000,
        quantityFormula: "1",
        taxable: false,
      },
    ]);
    const { id: estimateId } = await createEstimate(
      session,
      { propertyId, jobType: "replacement", measurementReportId: shallowReportId },
      testDb.db,
    );

    await addLine(
      session,
      {
        estimateId,
        line: {
          description: "Permit (direct)",
          quantity: 1,
          unit: "ea",
          unitCostCents: 15_000,
          markupBps: 0,
          source: `price_book:${itemIds[0]}`,
          reviewState: "accepted",
          priceBookItemId: itemIds[0],
        },
      },
      testDb.db,
    );

    const [line] = await linesOf(estimateId);
    expect(line!.taxable).toBe(false);
    expect((await getWithLines(session, estimateId, testDb.db))!.totals.taxBaseCents).toBe(0);
  });
});

// --- T038: waste on the line ------------------------------------------------------

describe("waste on the line (T038)", () => {
  it("inflates a waste-taking quantity EXACTLY ONCE", async () => {
    const { assemblyId } = await makeAssembly("Waste Once", [
      // The seeded shingle formula AFTER T038: pre-waste, no `waste_bps`
      // term. `ceil(20 * 3) = 60` bundles, and the line applies the
      // measurement's 1000 bps to bill 66.
      { name: "Shingles (waste once)", kind: "material", unit: "bundle", unitCostCents: 3500, quantityFormula: "ceil(squares * 3)", wasteApplies: true },
      // Measured length: takes no waste, whatever the report suggests.
      { name: "Drip Edge (no waste)", kind: "material", unit: "lf", unitCostCents: 180, quantityFormula: "eave_ft + rake_ft" },
    ]);
    const { id: estimateId } = await createEstimate(
      session,
      { propertyId, jobType: "replacement", measurementReportId: shallowReportId },
      testDb.db,
    );
    await insertAssembly(session, { estimateId, assemblyId }, testDb.db);

    const [shingles, dripEdge] = await linesOf(estimateId);
    expect(shingles!.baseQuantity).toBe(60);
    expect(shingles!.wasteBps).toBe(1000);
    expect(shingles!.quantity).toBe(66);
    // Not 72.6 — which is what 60 x 1.10 x 1.10 would be, and what the
    // seeded formula plus the line's own waste produced before T038.
    expect(shingles!.quantity).not.toBe(72.6);

    // FR-013: starter, ridge cap, drip edge and flashing are separate
    // quantities. False is the important default.
    expect(dripEdge!.baseQuantity).toBe(180);
    expect(dripEdge!.wasteBps).toBe(0);
    expect(dripEdge!.quantity).toBe(180);
  });

  it("rounds a counted unit UP after waste, and leaves a measured unit fractional (review I-5)", async () => {
    // THE ONE BEHAVIOUR T038 DELIBERATELY CHANGED, and it went untested:
    // splitting waste out of the formula separated it from the `ceil(...)`
    // that used to wrap both, and a freshly provisioned company's first
    // estimate billed 5.5 ROLLS of underlayment. Half a roll is not a
    // smaller quote, it is a quote nobody can fulfil.
    const { assemblyId } = await makeAssembly("Fractional Waste", [
      // ceil(20/4) = 5 rolls pre-waste; 5 x 1.10 = 5.5, which must bill 6.
      { name: "Underlayment (fractional)", kind: "material", unit: "roll", unitCostCents: 8500, quantityFormula: "ceil(squares / 4)", wasteApplies: true },
      // A MEASURE at the same waste: 100 x 1.10 = 110 exactly, so pick one
      // that does not land whole — 105 lf x 1.10 = 115.5 squares of nothing
      // wrong. 69.3 squares is an ordinary number and must survive.
      { name: "Ridge Cap (measured waste)", kind: "material", unit: "lf", unitCostCents: 250, quantityFormula: "ridge_ft + valley_ft + 11", wasteApplies: true },
    ]);
    const { id: estimateId } = await createEstimate(
      session,
      { propertyId, jobType: "replacement", measurementReportId: shallowReportId },
      testDb.db,
    );
    await insertAssembly(session, { estimateId, assemblyId }, testDb.db);

    const [rolls, measured] = await linesOf(estimateId);
    // Counted: 5 -> 5.5 -> 6. The pre-002 formula `ceil(squares*1.1/4)` gave
    // 6 too, so the split is invisible in the billed number and visible in
    // the two columns beside it.
    expect(rolls!.baseQuantity).toBe(5);
    expect(rolls!.wasteBps).toBe(1000);
    expect(rolls!.quantity).toBe(6);
    expect(rolls!.quantity).not.toBe(5.5);

    // Measured: 40 + 12 + 11 = 63 lf, x 1.10 = 69.3. Rounded, NOT ceiled —
    // 70 here would be inventing 0.7 lf of ridge cap on every estimate.
    expect(measured!.baseQuantity).toBe(63);
    expect(measured!.quantity).toBe(69.3);
    expect(measured!.quantity).not.toBe(70);
  });

  it("does not round a counted unit up when there is no waste to round", async () => {
    // The ceiling is a consequence of WASTE, not a licence to inflate a
    // quantity a formula or an estimator produced. A fractional base on a
    // counted unit stays exactly as it was.
    const { assemblyId } = await makeAssembly("Counted No Waste", [
      { name: "Boots (fractional base)", kind: "material", unit: "ea", unitCostCents: 1800, quantityFormula: "squares / 8" },
    ]);
    const { id: estimateId } = await createEstimate(
      session,
      { propertyId, jobType: "replacement", measurementReportId: shallowReportId },
      testDb.db,
    );
    await insertAssembly(session, { estimateId, assemblyId }, testDb.db);

    const [line] = await linesOf(estimateId);
    expect(line!.wasteBps).toBe(0);
    expect(line!.baseQuantity).toBe(2.5);
    expect(line!.quantity).toBe(2.5);
  });

  it("refuses to apply waste twice when the formula already applied it", async () => {
    // THE ARMED TRAP. A company whose seeded formula migration 0046 did not
    // rewrite — or a contractor who wrote their own — still carries
    // `ceil(squares * (1 + waste_bps/10000) * 3)` on a `waste_applies` item.
    // The formula gives 66 already; the line must not take it to 72.6.
    const { assemblyId } = await makeAssembly("Waste Twice Guard", [
      {
        name: "Shingles (legacy formula)",
        kind: "material",
        unit: "bundle",
        unitCostCents: 3500,
        quantityFormula: "ceil(squares * (1 + waste_bps/10000) * 3)",
        wasteApplies: true,
      },
    ]);
    const { id: estimateId } = await createEstimate(
      session,
      { propertyId, jobType: "replacement", measurementReportId: shallowReportId },
      testDb.db,
    );
    await insertAssembly(session, { estimateId, assemblyId }, testDb.db);

    const [line] = await linesOf(estimateId);
    expect(line!.baseQuantity).toBe(66);
    expect(line!.wasteBps).toBe(0);
    expect(line!.quantity).toBe(66);
    expect(line!.quantity).not.toBe(72.6);
  });

  it("takes the assembly item's override ahead of the measurement's suggestion", async () => {
    const { assemblyId } = await makeAssembly("Waste Override", [
      { name: "Shingles (override)", kind: "material", unit: "bundle", unitCostCents: 3500, quantityFormula: "ceil(squares * 3)", wasteApplies: true, defaultWasteBps: 1500 },
    ]);
    const { id: estimateId } = await createEstimate(
      session,
      { propertyId, jobType: "replacement", measurementReportId: shallowReportId },
      testDb.db,
    );
    await insertAssembly(session, { estimateId, assemblyId }, testDb.db);

    // The item's own default (1500) outranks the report's suggestion (1000):
    // 60 x 1.15 = 69.
    const [line] = await linesOf(estimateId);
    expect(line!.wasteBps).toBe(1500);
    expect(line!.quantity).toBe(69);
  });

  it("puts no waste on a quantity an estimator typed (FR-014)", async () => {
    const { id: estimateId } = await createEstimate(
      session,
      { propertyId, jobType: "replacement", measurementReportId: shallowReportId },
      testDb.db,
    );
    await addLine(
      session,
      { estimateId, line: { description: "Typed shingles", quantity: 71, unit: "bundle", unitCostCents: 3500, source: "manual" } },
      testDb.db,
    );
    const [line] = await linesOf(estimateId);
    // An estimator who types 71 means 71 billed, not 71 before waste.
    expect(line!.quantity).toBe(71);
    expect(line!.baseQuantity).toBe(71);
    expect(line!.wasteBps).toBe(0);
  });

  it("puts no waste on a typed quantity even for a WASTE-TAKING catalog item", async () => {
    // The distinguishing case. A typed total with no catalog row escapes
    // waste by having no `waste_applies` to read, which makes the manual
    // rule look load-bearing when it is not. Here the line names an item
    // that DOES take waste, against a report suggesting 1000 bps — so only
    // FR-014 itself stands between 71 and 78.1.
    const { itemIds } = await makeAssembly("Typed Waste Item", [
      { name: "Shingles (typed)", kind: "material", unit: "bundle", unitCostCents: 3500, quantityFormula: "ceil(squares * 3)", wasteApplies: true },
    ]);
    const { id: estimateId } = await createEstimate(
      session,
      { propertyId, jobType: "replacement", measurementReportId: shallowReportId },
      testDb.db,
    );
    await addLine(
      session,
      {
        estimateId,
        line: {
          description: "Typed shingles from catalog",
          quantity: 71,
          unit: "bundle",
          unitCostCents: 3500,
          source: "manual",
          priceBookItemId: itemIds[0]!,
        },
      },
      testDb.db,
    );

    const [line] = await linesOf(estimateId);
    expect(line!.priceBookItemId).toBe(itemIds[0]);
    expect(line!.quantity).toBe(71);
    expect(line!.baseQuantity).toBe(71);
    expect(line!.wasteBps).toBe(0);
    // 71 x 1.10 — what an estimator who typed the final number would have
    // been billed for if waste were applied on top of their own arithmetic.
    expect(line!.quantity).not.toBe(78.1);
    // And because it names its catalog item, its cost IS attributed.
    expect(line!.costUnclassified).toBe(false);
    expect(line!.materialCostCents).toBe(3500);
  });
});

// --- T036a / T036b: labour hours --------------------------------------------------

describe("labour hours on the line (T036a, T036b)", () => {
  let crewId: string;

  beforeAll(async () => {
    const [row] = await withCompany(
      companyId,
      (tx) =>
        tx
          .insert(crew)
          .values({ companyId, name: "Hours Crew", size: 4, baseHourlyCents: 3200, burdenBps: 4200, hoursPerDay: 8, origin: "manual" })
          .returning({ id: crew.id }),
      testDb.db,
    );
    crewId = row!.id;
  });

  it("carries non-zero labour hours on a crew-priced line", async () => {
    const { assemblyId } = await makeAssembly("Crew Priced", [
      {
        name: "Install Labor (crew)",
        kind: "labor",
        unit: "sq",
        unitCostCents: 18_176,
        quantityFormula: "squares",
        crewId,
        crewHoursPerUnit: 1.5,
      },
    ]);
    const { id: estimateId } = await createEstimate(
      session,
      { propertyId, jobType: "replacement", measurementReportId: shallowReportId },
      testDb.db,
    );
    await insertAssembly(session, { estimateId, assemblyId }, testDb.db);

    const [line] = await linesOf(estimateId);
    // A LINE TOTAL, not a per-unit rate: 20 squares x 1.5 crew-hours = 30.
    // Storing 1.5 here would recover per-labour-hour overhead on one square
    // of a twenty-square roof.
    expect(line!.laborHours).toBe(30);
    expect(line!.laborHours).not.toBe(1.5);
  });

  it("carries zero labour hours on a materials-only estimate", async () => {
    const { assemblyId } = await makeAssembly("Materials Only", [
      { name: "Shingles (materials only)", kind: "material", unit: "bundle", unitCostCents: 3500, quantityFormula: "ceil(squares * 3)" },
      { name: "Drip Edge (materials only)", kind: "material", unit: "lf", unitCostCents: 180, quantityFormula: "eave_ft + rake_ft" },
    ]);
    const { id: estimateId } = await createEstimate(
      session,
      { propertyId, jobType: "replacement", measurementReportId: shallowReportId },
      testDb.db,
    );
    const result = await insertAssembly(session, { estimateId, assemblyId }, testDb.db);

    const lines = await linesOf(estimateId);
    expect(lines.every((l) => l.laborHours === 0)).toBe(true);
    // The estimate-level sum is the basis per-labour-hour overhead divides
    // by (FR-017). Zero here is the correct answer and has to stay reachable
    // — a materials-only estimate recovers no per-hour overhead.
    expect(result.totals.totalLaborHours).toBe(0);
  });

  it("follows the quantity when the quantity is edited", async () => {
    const { assemblyId } = await makeAssembly("Crew Edited", [
      { name: "Install Labor (edited)", kind: "labor", unit: "sq", unitCostCents: 18_176, quantityFormula: "squares", crewId, crewHoursPerUnit: 1.5 },
    ]);
    const { id: estimateId } = await createEstimate(
      session,
      { propertyId, jobType: "replacement", measurementReportId: shallowReportId },
      testDb.db,
    );
    await insertAssembly(session, { estimateId, assemblyId }, testDb.db);
    const [line] = await linesOf(estimateId);
    expect(line!.laborHours).toBe(30);

    await updateLine(session, { estimateLineId: line!.id, patch: { quantity: 24 } }, testDb.db);
    const [after] = await linesOf(estimateId);
    // 24 x 1.5 = 36.
    expect(after!.laborHours).toBe(36);
    expect(after!.quantity).toBe(24);
  });

  it("reports the same labour hours on the read path as on the write path", async () => {
    // Group B's 27.5-versus-55 divergence, re-checked now that
    // `labor_hours` is derived. IT CANNOT DOUBLE — `computeLineAmounts`
    // copies the column straight through, so `getWithLines` merging the row
    // with its amounts is idempotent, and the `not.toBe(55)` assertion this
    // case used to carry was incapable of failing (review I-1). What is
    // pinned here is the value itself: 20 x 1.375 = 27.5 exactly, written by
    // `insertAssembly`, summed by the totals recompute, and read back by the
    // builder's own query — three paths, one number.
    const { assemblyId } = await makeAssembly("Seam Check", [
      { name: "Install Labor (seam)", kind: "labor", unit: "sq", unitCostCents: 18_176, quantityFormula: "squares", crewId, crewHoursPerUnit: 1.375 },
    ]);
    const { id: estimateId } = await createEstimate(
      session,
      { propertyId, jobType: "replacement", measurementReportId: shallowReportId },
      testDb.db,
    );
    const inserted = await insertAssembly(session, { estimateId, assemblyId }, testDb.db);

    const [line] = await linesOf(estimateId);
    expect(line!.laborHours).toBe(27.5);
    expect(inserted.totals.totalLaborHours).toBe(27.5);

    const view = (await getWithLines(session, estimateId, testDb.db))!;
    expect(view.totals.totalLaborHours).toBe(27.5);
    expect(view.lines[0]!.laborHours).toBe(27.5);
  });
});

// --- T037: a revision keeps its multipliers ---------------------------------------

describe("a revision keeps its conditions (T037)", () => {
  it("clones every estimate_line_modifier onto the new revision's lines", async () => {
    const { assemblyId } = await makeAssembly("Revision Labor", [
      { name: "Install Labor (revision)", kind: "labor", unit: "sq", unitCostCents: LABOR_BASE_CENTS, quantityFormula: "squares" },
      { name: "Shingles (revision)", kind: "material", unit: "bundle", unitCostCents: 3500, quantityFormula: "ceil(squares * 3)", wasteApplies: true },
    ]);
    const { id: estimateId } = await createEstimate(
      session,
      { propertyId, jobType: "replacement", measurementReportId: steepReportId },
      testDb.db,
    );
    await insertAssembly(session, { estimateId, assemblyId }, testDb.db);
    await approve(session, estimateId, testDb.db);

    const originalLines = await linesOf(estimateId);
    const originalModifiers = await modifiersOf(originalLines[0]!.id);
    expect(originalModifiers).toHaveLength(3);

    const { id: revisionId } = await newRevision(session, estimateId, testDb.db);
    const revisionLines = await linesOf(revisionId);
    expect(revisionLines.map((l) => l.description)).toEqual(originalLines.map((l) => l.description));

    const clonedModifiers = await modifiersOf(revisionLines[0]!.id);
    // A revision that silently loses its multipliers produces a lower price
    // with no visible cause and nothing to grep for. The five component
    // columns carry the post-condition cost, so the PRICE would have looked
    // right while the explanation vanished.
    expect(clonedModifiers.map((r) => r.code)).toEqual(["STEEP_GT", "HIGH_2STORY", "ARMV_2"]);
    expect(clonedModifiers.map((r) => r.deltaCents)).toEqual(LABOR_DELTAS);
    expect(clonedModifiers.map((r) => r.basisCents)).toEqual(originalModifiers.map((r) => r.basisCents));
    expect(clonedModifiers.map((r) => r.lineDeltaCents)).toEqual(LABOR_LINE_DELTAS);
    expect(clonedModifiers.map((r) => r.reason)).toEqual(originalModifiers.map((r) => r.reason));
    // Provenance travels too: a revision records the conditions that were
    // applied, not the ones that would apply today.
    expect(clonedModifiers.map((r) => r.conditionModifierId)).toEqual(originalModifiers.map((r) => r.conditionModifierId));

    // And they are attached to the REVISION's lines, not left pointing at
    // the original's — the mispairing that would attach one line's reasons
    // to another line's money.
    expect(clonedModifiers.every((r) => r.estimateLineId === revisionLines[0]!.id)).toBe(true);
    // The material line carried no condition and still carries none.
    expect(await modifiersOf(revisionLines[1]!.id)).toHaveLength(0);
    // The original is untouched.
    expect(await modifiersOf(originalLines[0]!.id)).toHaveLength(3);
  });

  it("closure still holds on the cloned rows", async () => {
    const { assemblyId } = await makeAssembly("Revision Closure", [
      { name: "Install Labor (rev closure)", kind: "labor", unit: "sq", unitCostCents: LABOR_BASE_CENTS, quantityFormula: "squares" },
    ]);
    const { id: estimateId } = await createEstimate(
      session,
      { propertyId, jobType: "replacement", measurementReportId: steepReportId },
      testDb.db,
    );
    await insertAssembly(session, { estimateId, assemblyId }, testDb.db);
    const { id: revisionId } = await newRevision(session, estimateId, testDb.db);

    const [line] = await linesOf(revisionId);
    const rows = await modifiersOf(line!.id);
    expect(LABOR_BASE_CENTS + rows.reduce((sum, r) => sum + r.deltaCents, 0)).toBe(line!.laborCostCents);
    expect(rows.reduce((sum, r) => sum + r.lineDeltaCents, 0)).toBe(
      SQUARES * line!.laborCostCents - SQUARES * LABOR_BASE_CENTS,
    );
  });
});

// --- I-2 / I-3: what a quantity edit does to the snapshot and to the price ---

describe("editing a quantity (review I-2, I-3)", () => {
  async function bandedLine(label: string, unitCostCents = LABOR_BASE_CENTS) {
    const { assemblyId, itemIds } = await makeAssembly(`Quantity Edit ${label}`, [
      { name: `Install Labor (${label})`, kind: "labor", unit: "sq", unitCostCents, quantityFormula: "squares" },
    ]);
    const { id: estimateId } = await createEstimate(
      session,
      { propertyId, jobType: "replacement", measurementReportId: steepReportId },
      testDb.db,
    );
    await insertAssembly(session, { estimateId, assemblyId }, testDb.db);
    const [line] = await linesOf(estimateId);
    return { estimateId, itemId: itemIds[0]!, line: line! };
  }

  it("keeps the closure invariant on the STORED rows after the quantity moves", async () => {
    // THE ONE PLACE THE INVARIANT CAN ACTUALLY BREAK. `line_delta_cents` is
    // the change a condition made to the LINE's cost, so it is a function of
    // the quantity: leave the snapshot rows alone after an edit and Group E's
    // panel shows three contributions summing to the movement of a
    // twenty-square line beside a line that is now twenty-four squares.
    // Proved in the engine over 2000 cases and, until this, unproved on the
    // only mutation path that reaches it.
    const { estimateId, line } = await bandedLine("closure");
    expect((await modifiersOf(line.id)).map((r) => r.lineDeltaCents)).toEqual(LABOR_LINE_DELTAS);

    await updateLine(session, { estimateLineId: line.id, patch: { quantity: 24 } }, testDb.db);

    const [after] = await linesOf(estimateId);
    const rows = await modifiersOf(after!.id);
    expect(after!.quantity).toBe(24);
    // Per-unit closure is quantity-independent and must still hold.
    expect(LABOR_BASE_CENTS + rows.reduce((sum, r) => sum + r.deltaCents, 0)).toBe(after!.laborCostCents);
    // LINE closure, against the NEW quantity — computed here from the
    // quantity and the two per-unit costs, never read back from the rows
    // being checked.
    const pre = 24 * LABOR_BASE_CENTS;
    const post = 24 * after!.laborCostCents;
    expect(rows.reduce((sum, r) => sum + r.lineDeltaCents, 0)).toBe(post - pre);
    // And they genuinely moved: the twenty-square figures would still sum to
    // the twenty-square movement, so an unchanged list is the failure this
    // case exists to catch.
    expect(rows.map((r) => r.lineDeltaCents)).not.toEqual(LABOR_LINE_DELTAS);
  });

  it("reports the unit-cost movement when the catalog has changed underneath the line", async () => {
    // Measured in review: $1,650.00 -> $2,194.50 on a quantity edit, where
    // the quantity alone accounts for $1,732.50. A $462.00 jump, +26.7%,
    // on an act the estimator understood as "change a quantity".
    const { estimateId, itemId, line } = await bandedLine("moved-catalog");
    expect(line.unitCostCents).toBe(LABOR_STACKED_CENTS);

    await withCompany(
      companyId,
      (tx) =>
        tx
          .update(priceBookItem)
          .set({ unitCostCents: 9500, laborCostCents: 9500 })
          .where(eq(priceBookItem.id, itemId)),
      testDb.db,
    );

    // FR-009 first: the catalog moving does NOT move a priced line.
    const [untouched] = await linesOf(estimateId);
    expect(untouched!.unitCostCents).toBe(LABOR_STACKED_CENTS);

    const result = await updateLine(session, { estimateLineId: line.id, patch: { quantity: 21 } }, testDb.db);

    // 9500 through the same three bands: +2375 -> 11875, +1188 -> 13063,
    // +1959 -> 15022.
    const [after] = await linesOf(estimateId);
    expect(after!.unitCostCents).toBe(15_022);
    // The movement is handed back rather than left in an audit row nobody
    // reads. Group E renders it; this is what says it is available.
    expect(result.unitCostChange).toEqual({ fromCents: LABOR_STACKED_CENTS, toCents: 15_022 });
  });

  it("says nothing about a unit cost that did not move", async () => {
    const { line } = await bandedLine("steady-catalog");
    const result = await updateLine(session, { estimateLineId: line.id, patch: { quantity: 21 } }, testDb.db);
    expect(result.unitCostChange).toBeUndefined();
  });

  it("says nothing when the estimator typed the new cost themselves", async () => {
    // An estimator who typed a price does not need telling the price changed.
    const { line } = await bandedLine("typed-cost");
    const result = await updateLine(session, { estimateLineId: line.id, patch: { unitCostCents: 20_000 } }, testDb.db);
    expect(result.unitCostChange).toBeUndefined();
  });

  it("reports the movement through editLine too — the AI review screen (review R-2)", async () => {
    // The review screen is the likeliest place in the whole product for a
    // quantity to get nudged, so it is where a unit price that moved
    // underneath the estimator matters most. `editLine` discarded
    // `unitCostChange`, which left the one surface that most needs to
    // surface the movement unable to — and threading it through was itself
    // untested until a mutation said so.
    const { estimateId, itemId, line } = await bandedLine("edit-line");

    await withCompany(
      companyId,
      (tx) =>
        tx
          .update(priceBookItem)
          .set({ unitCostCents: 9500, laborCostCents: 9500 })
          .where(eq(priceBookItem.id, itemId)),
      testDb.db,
    );

    const result = await editLine(session, { estimateLineId: line.id, patch: { quantity: 21 } }, testDb.db);

    const [after] = await linesOf(estimateId);
    expect(after!.unitCostCents).toBe(15_022);
    expect(result.unitCostChange).toEqual({ fromCents: LABOR_STACKED_CENTS, toCents: 15_022 });
    // And `editLine`'s own job still happens.
    expect(after!.reviewState).toBe("edited");
  });

  it("says nothing through editLine when the price did not move", async () => {
    const { line } = await bandedLine("edit-line-steady");
    const result = await editLine(session, { estimateLineId: line.id, patch: { quantity: 21 } }, testDb.db);
    expect(result.unitCostChange).toBeUndefined();
  });

  it("does not re-derive a line from a catalog row the contractor retired", async () => {
    // `insertAssembly` has always filtered soft-deleted rows; this path did
    // not, and it is reachable through the builder's Save.
    const { estimateId, itemId, line } = await bandedLine("soft-deleted");
    await withCompany(
      companyId,
      (tx) =>
        tx
          .update(priceBookItem)
          .set({ unitCostCents: 9500, laborCostCents: 9500, deletedAt: new Date() })
          .where(eq(priceBookItem.id, itemId)),
      testDb.db,
    );

    const result = await updateLine(session, { estimateLineId: line.id, patch: { quantity: 21 } }, testDb.db);

    const [after] = await linesOf(estimateId);
    expect(after!.quantity).toBe(21);
    // The line keeps the price it was snapshotted at. A deleted row is not a
    // source for a fresh derivation, and it is emphatically not a NEW price.
    expect(after!.unitCostCents).toBe(LABOR_STACKED_CENTS);
    expect(after!.unitCostCents).not.toBe(15_022);
    expect(result.unitCostChange).toBeUndefined();
  });
});

// --- R-5: the audit says what landed, and why the waste is what it is -------------

describe("what the audit row records (review M-1, M-2, R-5)", () => {
  async function auditFor(entityId: string, action: string) {
    const rows = await withCompany(
      companyId,
      (tx) => tx.select().from(auditLog).where(and(eq(auditLog.entityId, entityId), eq(auditLog.action, action))),
      testDb.db,
    );
    return rows[0]!.newValue as Record<string, unknown>;
  }

  it("records the cost that LANDED, keeping the caller's figure beside it", async () => {
    // `addLine` takes a total; conditions then move it. The audit used to
    // report the REQUEST — on a steep roof the row said 11550 and the audit
    // said 7500. Constitution VII's "what" is the write.
    const { assemblyId, itemIds } = await makeAssembly("Audit Landed", [
      { name: "Install Labor (audit)", kind: "labor", unit: "sq", unitCostCents: LABOR_BASE_CENTS, quantityFormula: "squares" },
    ]);
    void assemblyId;
    const { id: estimateId } = await createEstimate(
      session,
      { propertyId, jobType: "replacement", measurementReportId: steepReportId },
      testDb.db,
    );
    const { lineId } = await addLine(
      session,
      {
        estimateId,
        line: {
          description: "Priced from the catalog",
          quantity: 20,
          unit: "sq",
          unitCostCents: LABOR_BASE_CENTS,
          source: "manual",
          priceBookItemId: itemIds[0]!,
        },
      },
      testDb.db,
    );

    const [line] = await linesOf(estimateId);
    expect(line!.unitCostCents).toBe(LABOR_STACKED_CENTS);

    const recorded = await auditFor(lineId, "created");
    expect(recorded.unitCostCents).toBe(LABOR_STACKED_CENTS);
    expect(recorded.unitCostCents).not.toBe(LABOR_BASE_CENTS);
    // The request is not lost — it is named as a request.
    expect(recorded.requestedUnitCostCents).toBe(LABOR_BASE_CENTS);
    expect(recorded.appliedConditions).toEqual(["STEEP_GT", "HIGH_2STORY", "ARMV_2"]);
  });

  it("says WHY a line's waste landed where it did, so a zero is explainable", async () => {
    // A zero in `waste_bps` has at least three different meanings and the
    // column cannot tell them apart. `wasteReason` can.
    const { assemblyId } = await makeAssembly("Audit Waste", [
      { name: "Shingles (audit waste)", kind: "material", unit: "bundle", unitCostCents: 3500, quantityFormula: "ceil(squares * 3)", wasteApplies: true },
      { name: "Drip Edge (audit no waste)", kind: "material", unit: "lf", unitCostCents: 180, quantityFormula: "eave_ft + rake_ft" },
      {
        name: "Shingles (audit legacy formula)",
        kind: "material",
        unit: "bundle",
        unitCostCents: 3500,
        quantityFormula: "ceil(squares * (1 + waste_bps/10000) * 3)",
        wasteApplies: true,
      },
    ]);
    const { id: estimateId } = await createEstimate(
      session,
      { propertyId, jobType: "replacement", measurementReportId: shallowReportId },
      testDb.db,
    );
    await insertAssembly(session, { estimateId, assemblyId }, testDb.db);

    const recorded = await auditFor(estimateId, "assembly_inserted");
    const waste = recorded.waste as { name: string; wasteBps: number; reason: string }[];
    const byName = new Map(waste.map((w) => [w.name, w]));

    expect(byName.get("Shingles (audit waste)")).toMatchObject({ wasteBps: 1000, reason: "measurement" });
    // Not "nobody set one" — this item does not take waste at all (FR-013).
    expect(byName.get("Drip Edge (audit no waste)")).toMatchObject({ wasteBps: 0, reason: "item_does_not_take_waste" });
    // Nor is THIS a zero because nobody set one: the formula applied waste
    // itself, so the line declines to apply it again. Two zeros, two
    // different facts, and the column alone cannot say which.
    expect(byName.get("Shingles (audit legacy formula)")).toMatchObject({ wasteBps: 0, reason: "already_in_formula" });
  });

  it("records the item's own default as the reason when it outranks the measurement", async () => {
    const { assemblyId } = await makeAssembly("Audit Waste Default", [
      { name: "Shingles (audit default)", kind: "material", unit: "bundle", unitCostCents: 3500, quantityFormula: "ceil(squares * 3)", wasteApplies: true, defaultWasteBps: 1500 },
    ]);
    const { id: estimateId } = await createEstimate(
      session,
      { propertyId, jobType: "replacement", measurementReportId: shallowReportId },
      testDb.db,
    );
    await insertAssembly(session, { estimateId, assemblyId }, testDb.db);

    const recorded = await auditFor(estimateId, "assembly_inserted");
    const waste = recorded.waste as { name: string; wasteBps: number; reason: string }[];
    expect(waste[0]).toMatchObject({ wasteBps: 1500, reason: "item_default" });
  });
});

// --- T040: an industry-baseline BAND blocks, like an industry-baseline price ------

describe("the FR-008/FR-010 gate covers conditions too (T040)", () => {
  async function bandedEstimate(label: string) {
    const { assemblyId } = await makeAssembly(`Blocker ${label}`, [
      { name: `Install Labor (${label})`, kind: "labor", unit: "sq", unitCostCents: LABOR_BASE_CENTS, quantityFormula: "squares" },
    ]);
    const { id: estimateId } = await createEstimate(
      session,
      { propertyId, jobType: "replacement", measurementReportId: steepReportId },
      testDb.db,
    );
    await insertAssembly(session, { estimateId, assemblyId }, testDb.db);
    return estimateId;
  }

  it("does not block while every band is the contractor's own", async () => {
    const estimateId = await bandedEstimate("own");
    const readiness = await getProposalReadiness(session, estimateId, testDb.db);
    // The catalog items here are `origin: manual` and unlabelled, so nothing
    // on the PRICE side blocks either — which is what makes the next case
    // attributable to the band alone.
    expect(readiness.blockers).toEqual([]);
    expect(readiness.ready).toBe(true);
  });

  it("blocks a line carrying a baseline-labelled band, naming it separately from a baseline price", async () => {
    await withCompany(
      companyId,
      (tx) => tx.update(conditionModifier).set({ baselineLabeled: true }).where(eq(conditionModifier.code, "STEEP_GT")),
      testDb.db,
    );
    const estimateId = await bandedEstimate("baseline-band");

    const readiness = await getProposalReadiness(session, estimateId, testDb.db);
    expect(readiness.ready).toBe(false);
    expect(readiness.blockers.map((b) => b.reason)).toEqual(["baseline_modifier"]);
    // Its own reason, not folded into `baseline`: what clears this is a
    // human typing their own FACTOR, and telling them to review the price
    // would send them to the wrong settings page.
    expect(readiness.blockers.map((b) => b.reason)).not.toContain("baseline");

    // THE FACTOR-EDIT RULE, exactly as it works for a baseline price: the
    // block clears for the EXISTING line, with no re-pricing, because the
    // gate resolves through the catalog row.
    const [band] = await withCompany(
      companyId,
      (tx) => tx.select().from(conditionModifier).where(eq(conditionModifier.code, "STEEP_GT")).limit(1),
      testDb.db,
    );
    await updateConditionModifier(session, { conditionModifierId: band!.id, factorBps: 2600 }, testDb.db);

    const cleared = await getProposalReadiness(session, estimateId, testDb.db);
    expect(cleared.blockers).toEqual([]);
    expect(cleared.ready).toBe(true);

    // Restore for the cases that follow.
    await withCompany(
      companyId,
      (tx) => tx.update(conditionModifier).set({ factorBps: 2500, baselineLabeled: false }).where(eq(conditionModifier.code, "STEEP_GT")),
      testDb.db,
    );
  });

  it("does NOT clear the label on a rename", async () => {
    const [band] = await withCompany(
      companyId,
      (tx) => tx.select().from(conditionModifier).where(eq(conditionModifier.code, "ARMV_2")).limit(1),
      testDb.db,
    );
    await withCompany(
      companyId,
      (tx) => tx.update(conditionModifier).set({ baselineLabeled: true }).where(eq(conditionModifier.id, band!.id)),
      testDb.db,
    );

    await updateConditionModifier(session, { conditionModifierId: band!.id, name: "Two layers (renamed)" }, testDb.db);

    const [after] = await withCompany(
      companyId,
      (tx) => tx.select().from(conditionModifier).where(eq(conditionModifier.id, band!.id)).limit(1),
      testDb.db,
    );
    // Renaming a band does not make its FACTOR the contractor's own —
    // clearing on a rename is precisely the constitution VI violation the
    // flag exists to prevent.
    expect(after!.name).toBe("Two layers (renamed)");
    expect(after!.baselineLabeled).toBe(true);

    await withCompany(
      companyId,
      (tx) => tx.update(conditionModifier).set({ baselineLabeled: false, name: "Tear-off, two layers" }).where(eq(conditionModifier.id, band!.id)),
      testDb.db,
    );
  });

  /**
   * T042 gave `condition_modifier.deleted_at` its first writer, so this state
   * is producible for the first time. Two things follow, and both are worth
   * pinning because the obvious guess about each is wrong.
   */
  /**
   * A BAND OF ITS OWN for each case below, created and retired inside the
   * test. Retiring one of the three shared fixture bands would silently
   * change what every later case in this file prices — the kind of coupling
   * that makes a suite pass or fail on the order it happens to run in.
   */
  async function ownBand(code: string, options: { factorBps: number; baselineLabeled?: boolean }): Promise<string> {
    const { id } = await createConditionModifier(
      session,
      {
        code,
        name: `Own band ${code}`,
        category: "story",
        target: "labor",
        factorBps: options.factorBps,
        applyOrder: 40,
        condition: { kind: "compare", var: "stories", op: "gte", value: 2 },
        appliesToKinds: ["labor"],
        baselineLabeled: options.baselineLabeled ?? false,
      },
      testDb.db,
    );
    return id;
  }

  it("stops pricing the NEXT line the moment a band is retired, and leaves the priced one alone", async () => {
    const bandId = await ownBand("RETIRE_LIVE", { factorBps: 500 });

    const before = await bandedEstimate("retire-before");
    const [priced] = await linesOf(before);
    const beforeCodes = (await modifiersOf(priced!.id)).map((m) => m.code);
    expect(beforeCodes, "the band was live when this line was priced").toContain("RETIRE_LIVE");

    await deleteConditionModifier(session, bandId, testDb.db);

    // `loadLinePricingContext` filters on `deleted_at` — a filter nothing in
    // the product could exercise until a delete existed.
    const after = await bandedEstimate("retire-after");
    const [freshLine] = await linesOf(after);
    expect((await modifiersOf(freshLine!.id)).map((m) => m.code)).not.toContain("RETIRE_LIVE");
    // And the line priced before the retirement is untouched, snapshot and
    // cost alike: retiring a band is not a re-price.
    expect((await modifiersOf(priced!.id)).map((m) => m.code)).toEqual(beforeCodes);
    expect(freshLine!.unitCostCents).toBeLessThan(priced!.unitCostCents);
  });

  it("keeps blocking a priced line after its baseline band is retired — through the catalog row, not the fallback", async () => {
    // CORRECTING known-limitations 1.20, which lists the FR-010 fallback as
    // the thing a delete makes reachable. It is not: a SOFT delete leaves
    // `estimate_line_modifier.condition_modifier_id` pointing at the retired
    // row, so the readiness join still finds it and reads its still-`true`
    // `baseline_labeled` directly. The block survives without the fallback,
    // which is the stronger outcome — and the one that matters, because a
    // retired band cannot be un-labelled and "Retire" must not become a
    // one-click bypass of the FR-010 gate.
    const bandId = await ownBand("RETIRE_BASELINE", { factorBps: 500, baselineLabeled: true });
    const estimateId = await bandedEstimate("retire-baseline");
    expect((await getProposalReadiness(session, estimateId, testDb.db)).blockers.map((b) => b.reason)).toEqual([
      "baseline_modifier",
    ]);

    await deleteConditionModifier(session, bandId, testDb.db);

    const afterRetirement = await getProposalReadiness(session, estimateId, testDb.db);
    expect(afterRetirement.ready).toBe(false);
    expect(afterRetirement.blockers.map((b) => b.reason)).toEqual(["baseline_modifier"]);
  });

  it("keeps blocking when the band itself has been deleted, on the snapshot's own word", async () => {
    // A deleted band cannot be un-labelled, and the snapshot is then the
    // only surviving statement about whose number priced this line.
    const estimateId = await bandedEstimate("deleted-band");
    const lines = await linesOf(estimateId);
    await withCompany(
      companyId,
      (tx) =>
        tx
          .update(estimateLineModifier)
          .set({ baselineLabeled: true, conditionModifierId: null })
          .where(and(eq(estimateLineModifier.estimateLineId, lines[0]!.id), eq(estimateLineModifier.code, "HIGH_2STORY"))),
      testDb.db,
    );

    const readiness = await getProposalReadiness(session, estimateId, testDb.db);
    expect(readiness.blockers.map((b) => b.reason)).toEqual(["baseline_modifier"]);
  });
});

// --- T043: the line editor's own fields -------------------------------------------

describe("editing a line's detail (T043)", () => {
  /** A steep-roof line priced from a labour item, so it carries a real split AND real conditions. */
  async function editableLine(label: string): Promise<{ estimateId: string; lineId: string }> {
    const { assemblyId } = await makeAssembly(`Editable ${label}`, [
      {
        name: `Install Labor (${label})`,
        kind: "labor",
        unit: "sq",
        unitCostCents: LABOR_BASE_CENTS,
        quantityFormula: "squares",
      },
    ]);
    const { id: estimateId } = await createEstimate(
      session,
      { propertyId, jobType: "replacement", measurementReportId: steepReportId },
      testDb.db,
    );
    const result = await insertAssembly(session, { estimateId, assemblyId }, testDb.db);
    return { estimateId, lineId: result.insertedLineIds[0]! };
  }

  /**
   * THE PAYLOAD THE SHIPPED FORM ACTUALLY SENDS (review C1).
   *
   * `updateLineDetailAction` posts all five components on EVERY submit,
   * exactly as it posts the pre-waste quantity, the waste factor, the line
   * type and the tax flag — there is no "leave the cost alone" submission. A
   * case that omits `components` is therefore driving a patch no browser has
   * ever produced, and that is precisely how the suite stayed green while the
   * drawer deleted a line's whole condition snapshot on any Save.
   *
   * Every case below builds the patch FROM THE ROW and changes one field, so
   * what it drives is what pressing Save looks like.
   */
  async function detailPatchFor(lineId: string, change: EstimateLinePatch): Promise<EstimateLinePatch> {
    const row = await lineById(lineId);
    return {
      baseQuantity: row.baseQuantity,
      wasteBps: row.wasteBps,
      lineType: row.lineType,
      taxable: row.taxable,
      components: {
        materialCostCents: row.materialCostCents,
        laborCostCents: row.laborCostCents,
        equipmentCostCents: row.equipmentCostCents,
        subCostCents: row.subCostCents,
        otherCostCents: row.otherCostCents,
      },
      ...change,
    };
  }

  /** The three shared fixture bands, in `(apply_order, code)` order — what a steep line prices with. */
  const FIXTURE_BANDS = ["STEEP_GT", "HIGH_2STORY", "ARMV_2"];

  /**
   * A baseline-labelled band of this describe's own, live for one case and
   * retired at the end of it. Labelling one of the three shared bands instead
   * would change what every later case in this file blocks on.
   */
  async function ownBaselineBand(code: string): Promise<string> {
    const { id } = await createConditionModifier(
      session,
      {
        code,
        name: `Detail band ${code}`,
        category: "story",
        target: "labor",
        factorBps: 500,
        applyOrder: 40,
        condition: { kind: "compare", var: "stories", op: "gte", value: 2 },
        appliesToKinds: ["labor"],
        baselineLabeled: true,
      },
      testDb.db,
    );
    return id;
  }

  it("keeps the line's conditions — and the FR-010 block — when a Save changes only the line type", async () => {
    // THE CRITICAL (review C1). `authoredCost` keyed on the components key
    // being PRESENT rather than on a component having moved, so changing a
    // line type deleted every `estimate_line_modifier` row on the line. Three
    // things followed from the one expression: the panel then said "no site
    // condition applied … unadjusted" about a line still carrying a 58%
    // steep-slope uplift, the FR-010 baseline-modifier blocker vanished while
    // our industry factor stayed in the price a homeowner is shown, and the
    // provenance was gone with no audit row naming the deletion.
    const bandId = await ownBaselineBand("DETAIL_LINETYPE");
    try {
      const { estimateId, lineId } = await editableLine("save-line-type");
      const before = await lineById(lineId);
      expect((await modifiersOf(lineId)).map((m) => m.code)).toEqual([...FIXTURE_BANDS, "DETAIL_LINETYPE"]);
      expect((await getProposalReadiness(session, estimateId, testDb.db)).blockers.map((b) => b.reason)).toEqual([
        "baseline_modifier",
      ]);

      await updateLine(
        session,
        { estimateLineId: lineId, patch: await detailPatchFor(lineId, { lineType: "alternate" }) },
        testDb.db,
      );

      const after = await lineById(lineId);
      expect(after.lineType, "the edit itself landed").toBe("alternate");
      expect(after.unitCostCents, "and moved no money at all").toBe(before.unitCostCents);
      expect(after.laborCostCents).toBe(before.laborCostCents);
      expect((await modifiersOf(lineId)).map((m) => m.code), "the snapshot survives an edit that is not a cost").toEqual(
        [...FIXTURE_BANDS, "DETAIL_LINETYPE"],
      );

      const readiness = await getProposalReadiness(session, estimateId, testDb.db);
      expect(readiness.ready, "and changing a line type is not a one-click FR-010 bypass").toBe(false);
      expect(readiness.blockers.map((b) => b.reason)).toEqual(["baseline_modifier"]);
    } finally {
      await deleteConditionModifier(session, bandId, testDb.db);
    }
  });

  it("keeps the line's conditions when a Save changes only the tax flag", async () => {
    const { lineId } = await editableLine("save-taxable");
    const before = await lineById(lineId);
    expect(before.taxable).toBe(true);
    expect((await modifiersOf(lineId)).map((m) => m.code)).toEqual(FIXTURE_BANDS);

    await updateLine(session, { estimateLineId: lineId, patch: await detailPatchFor(lineId, { taxable: false }) }, testDb.db);

    const after = await lineById(lineId);
    expect(after.taxable, "the edit itself landed").toBe(false);
    expect(after.unitCostCents).toBe(before.unitCostCents);
    expect((await modifiersOf(lineId)).map((m) => m.code)).toEqual(FIXTURE_BANDS);
  });

  it("re-prices the snapshot, rather than deleting it, when a Save changes only the waste factor", async () => {
    // A waste edit moves the BILLED quantity, so `line_delta_cents` — the
    // change each condition made to the LINE — has to be recomputed. Keyed on
    // presence, this took the authored-cost branch instead and cleared the
    // rows; keyed on movement it falls through to the quantity re-price, which
    // is the behaviour the ledger row's own quantity field already had.
    const { estimateId, lineId } = await editableLine("save-waste");
    const before = await lineById(lineId);
    expect(before.quantity).toBe(SQUARES);
    expect(before.laborCostCents).toBe(LABOR_STACKED_CENTS);

    await updateLine(session, { estimateLineId: lineId, patch: await detailPatchFor(lineId, { wasteBps: 1000 }) }, testDb.db);

    const after = await lineById(lineId);
    expect(after.wasteBps, "the edit itself landed").toBe(1000);
    expect(after.quantity, "20 squares x 1.10, and `sq` is a measured unit so it stays fractional").toBe(22);
    expect(after.unitCostCents, "the catalog did not move, so neither did the per-unit cost").toBe(LABOR_STACKED_CENTS);

    // THE PANEL, through the read the page actually performs. With the rows
    // deleted `applied` was empty and `WhyPanel` printed "No site condition
    // applied to this line. Its cost is the price book's, unadjusted." beside
    // a line charging $118.60 a square against a price book that says $75.00.
    const explanation = (await getConditionExplanations(session, estimateId, testDb.db)).get(lineId)!;
    expect(explanation.applied.map((c) => c.code)).toEqual(FIXTURE_BANDS);
    // Hand-derived at the new quantity: 22 x 11860 adjusted, 22 x 7500 before
    // any band. The panel recovers the base BY SUBTRACTION, so this also says
    // the re-priced deltas sum to exactly the movement.
    expect(explanation.adjustedLineCostCents).toBe(22 * LABOR_STACKED_CENTS);
    expect(explanation.baseLineCostCents).toBe(22 * LABOR_BASE_CENTS);
    expect(explanation.applied.map((c) => c.lineDeltaCents)).toEqual(LABOR_DELTAS.map((d) => 22 * d));
  });

  it("still clears the conditions when the same full payload genuinely moves the split", async () => {
    // THE OTHER HALF OF C1's FIX, and the reason it is not "make
    // `authoredCost` never fire": a split rearranged at a constant total
    // invalidates every recorded condition, because they describe a
    // per-COMPONENT basis. Driven here with the whole form rather than with a
    // bare `components` patch, so the payload is the shipped one.
    const { lineId } = await editableLine("real-move");
    const before = await lineById(lineId);
    expect((await modifiersOf(lineId)).map((m) => m.code)).toEqual(FIXTURE_BANDS);

    await updateLine(
      session,
      {
        estimateLineId: lineId,
        patch: await detailPatchFor(lineId, {
          components: {
            materialCostCents: 5000,
            laborCostCents: before.unitCostCents - 5000,
            equipmentCostCents: 0,
            subCostCents: 0,
            otherCostCents: 0,
          },
        }),
      },
      testDb.db,
    );

    const after = await lineById(lineId);
    expect(after.materialCostCents).toBe(5000);
    expect(after.laborCostCents).toBe(before.unitCostCents - 5000);
    expect(after.unitCostCents, "the total did not move at all").toBe(before.unitCostCents);
    expect(await modifiersOf(lineId), "and the conditions on record are gone").toEqual([]);
  });

  it("does not claim somebody attributed a cost when the Save changed only the line type (L5)", async () => {
    // `cost_unclassified = false` is an ASSERTION that a human took this cost
    // apart, and per-labour-hour overhead (FR-038d) reads it. The drawer
    // pre-fills an unattributed line's whole cost into "Other", so the form
    // posts `otherCostCents = unitCostCents` on every Save — which used to
    // trip `isChanged(existing.costUnclassified, false)` and write the
    // assertion as a side effect of editing the line type.
    const { lineId } = await editableLine("unattributed-line-type");
    await updateLine(session, { estimateLineId: lineId, patch: { unitCostCents: 13_500 } }, testDb.db);
    const before = await lineById(lineId);
    expect(before.costUnclassified, "a typed total is not an attribution").toBe(true);
    expect(before.otherCostCents).toBe(13_500);

    await updateLine(
      session,
      { estimateLineId: lineId, patch: await detailPatchFor(lineId, { lineType: "alternate" }) },
      testDb.db,
    );

    const after = await lineById(lineId);
    expect(after.lineType, "the edit itself landed").toBe("alternate");
    expect(after.costUnclassified, "nobody has said what part of this is labour").toBe(true);
    expect(after.otherCostCents).toBe(13_500);
  });

  it("does record the attribution when the same Save genuinely splits the cost (L5)", async () => {
    const { lineId } = await editableLine("unattributed-split");
    await updateLine(session, { estimateLineId: lineId, patch: { unitCostCents: 13_500 } }, testDb.db);
    expect((await lineById(lineId)).costUnclassified).toBe(true);

    await updateLine(
      session,
      {
        estimateLineId: lineId,
        patch: await detailPatchFor(lineId, {
          components: {
            materialCostCents: 6000,
            laborCostCents: 7500,
            equipmentCostCents: 0,
            subCostCents: 0,
            otherCostCents: 0,
          },
        }),
      },
      testDb.db,
    );

    const after = await lineById(lineId);
    // Saving components a human MOVED is the attribution — "Saving them makes
    // this cost yours", which is what the drawer says on screen.
    expect(after.costUnclassified).toBe(false);
    expect(after.laborCostCents).toBe(7500);
    expect(after.materialCostCents).toBe(6000);
    expect(after.otherCostCents).toBe(0);
  });

  it("writes a supplied split verbatim, makes the unit cost its sum, and stops calling the cost unclassified", async () => {
    const { lineId } = await editableLine("split");
    // A typed total first, which is how a line ends up unattributed at all.
    await updateLine(session, { estimateLineId: lineId, patch: { unitCostCents: 13_500 } }, testDb.db);
    const beforeSplit = await lineById(lineId);
    expect(beforeSplit.costUnclassified, "a typed total is not attributed").toBe(true);
    expect(beforeSplit.otherCostCents).toBe(13_500);

    await updateLine(
      session,
      {
        estimateLineId: lineId,
        patch: {
          components: {
            materialCostCents: 6000,
            laborCostCents: 7500,
            equipmentCostCents: 0,
            subCostCents: 0,
            otherCostCents: 0,
          },
        },
      },
      testDb.db,
    );

    const after = await lineById(lineId);
    expect(after.materialCostCents).toBe(6000);
    expect(after.laborCostCents).toBe(7500);
    expect(after.otherCostCents).toBe(0);
    expect(after.unitCostCents, "the total is the sum, not a second blank").toBe(13_500);
    expect(after.costUnclassified, "somebody has now said what part is labour").toBe(false);
  });

  it("does NOT re-apply conditions to a split the estimator typed, and clears the ones on record", async () => {
    const { lineId } = await editableLine("authored");
    expect((await modifiersOf(lineId)).length, "the fixture priced with bands").toBeGreaterThan(0);

    await updateLine(
      session,
      {
        estimateLineId: lineId,
        patch: {
          components: {
            materialCostCents: 0,
            laborCostCents: 10_000,
            equipmentCostCents: 0,
            subCostCents: 0,
            otherCostCents: 0,
          },
        },
      },
      testDb.db,
    );

    const after = await lineById(lineId);
    // EXACTLY what was typed. A steep-slope band multiplying it afterwards
    // would move a figure the estimator had just entered.
    expect(after.laborCostCents).toBe(10_000);
    expect(after.unitCostCents).toBe(10_000);
    // And the recorded conditions go, because they described a catalog price
    // this line no longer carries — leaving them would show a panel whose
    // contributions no longer sum to the line beside them.
    expect(await modifiersOf(lineId)).toEqual([]);
  });

  it("clears the recorded conditions even when the split is rearranged at a CONSTANT total", async () => {
    // THE CASE A TOTAL-ONLY RULE MISSES, and it is the one that matters most:
    // the recorded conditions describe a per-COMPONENT basis, so moving $50 a
    // square from labour to material invalidates every one of them while the
    // line's total sits exactly where it was. A guard keyed on
    // `unit_cost_cents` alone would leave a steep-slope band on record against
    // a labour figure that is no longer there — and the panel would print
    // contributions that no longer sum to the line beside them.
    const { lineId } = await editableLine("constant-total");
    const before = await lineById(lineId);
    expect((await modifiersOf(lineId)).length, "the fixture priced with bands").toBeGreaterThan(0);

    const total = before.unitCostCents;
    await updateLine(
      session,
      {
        estimateLineId: lineId,
        patch: {
          components: {
            materialCostCents: 5000,
            laborCostCents: total - 5000,
            equipmentCostCents: 0,
            subCostCents: 0,
            otherCostCents: 0,
          },
        },
      },
      testDb.db,
    );

    const after = await lineById(lineId);
    expect(after.unitCostCents, "the total did not move at all").toBe(total);
    expect(after.materialCostCents).toBe(5000);
    expect(after.laborCostCents).toBe(total - 5000);
    expect(await modifiersOf(lineId), "and the conditions on record are gone").toEqual([]);
  });

  it("refuses a split and a total that disagree, rather than choosing one", async () => {
    const { lineId } = await editableLine("disagree");
    await expect(
      updateLine(
        session,
        {
          estimateLineId: lineId,
          patch: {
            unitCostCents: 9999,
            components: {
              materialCostCents: 100,
              laborCostCents: 0,
              equipmentCostCents: 0,
              subCostCents: 0,
              otherCostCents: 0,
            },
          },
        },
        testDb.db,
      ),
    ).rejects.toMatchObject({ code: "invalid_components" });
  });

  it("derives the billed quantity from a pre-waste figure and a factor", async () => {
    const { lineId } = await editableLine("waste");

    await updateLine(session, { estimateLineId: lineId, patch: { baseQuantity: 20, wasteBps: 1000 } }, testDb.db);

    const after = await lineById(lineId);
    expect(after.baseQuantity).toBe(20);
    expect(after.wasteBps).toBe(1000);
    // 20 x 1.10 — measured units stay fractional, and `sq` is a measure.
    expect(after.quantity).toBe(22);
  });

  it("moves the billed quantity when only the FACTOR changes", async () => {
    const { lineId } = await editableLine("factor-only");
    await updateLine(session, { estimateLineId: lineId, patch: { baseQuantity: 20, wasteBps: 1000 } }, testDb.db);

    await updateLine(session, { estimateLineId: lineId, patch: { wasteBps: 1500 } }, testDb.db);

    const after = await lineById(lineId);
    expect(after.baseQuantity, "the pre-waste figure is untouched").toBe(20);
    expect(after.wasteBps).toBe(1500);
    expect(after.quantity).toBe(23);
  });

  it("still treats a directly typed quantity as the BILLED one (FR-014)", async () => {
    const { lineId } = await editableLine("typed-quantity");
    await updateLine(session, { estimateLineId: lineId, patch: { baseQuantity: 20, wasteBps: 1000 } }, testDb.db);

    // Somebody types 71 into the ledger row. They mean 71 billed.
    await updateLine(session, { estimateLineId: lineId, patch: { quantity: 71 } }, testDb.db);

    const after = await lineById(lineId);
    expect(after.quantity).toBe(71);
    expect(after.baseQuantity).toBe(71);
    expect(after.wasteBps).toBe(0);
  });

  it("saves the line type and the tax flag, and the tax base follows", async () => {
    const { estimateId, lineId } = await editableLine("line-type");

    await updateLine(session, { estimateLineId: lineId, patch: { lineType: "alternate", taxable: false } }, testDb.db);

    const after = await lineById(lineId);
    expect(after.lineType).toBe("alternate");
    expect(after.taxable).toBe(false);
    const totals = (await getWithLines(session, estimateId, testDb.db))!.totals;
    // CORRECTED IN GROUP F, AND THE OLD EXPECTATION WAS THE BUG, not a
    // simplification. This case used to assert `subtotalCents > 0` on the
    // grounds that "line-type totals treatment is T057's, not this task's" —
    // which was true of the code at the time and never true of the product.
    // An `alternate` is by definition an add or a deduct OUTSIDE the base
    // bid (FR-016, contracts/api.md §1 step 12), so the moment this Save
    // lands the line leaves the subtotal. It is still PRICED, and its price
    // is reported where a bid form prints it.
    //
    // Do not "fix" this back to `toBeGreaterThan(0)` to make a red run green:
    // that assertion passing again would mean an alternate is being charged
    // inside the base bid.
    expect(totals.subtotalCents).toBe(0);
    expect(totals.alternateTotalCents).toBeGreaterThan(0);
    expect(totals.taxBaseCents).toBe(0);
  });

  it("saves the tax flag, and the tax base follows THAT", async () => {
    // REVIEW L4. The case above is named for the tax flag and stopped being
    // able to fail on it: once the line is an `alternate` it is out of the
    // base group, so `taxBaseCents` is 0 whatever `taxable` says — the same
    // assertion passes with `taxable: true`. Coverage of the flag was not
    // lost (removing the `taxable` filter from the engine still turns this
    // file red elsewhere), but a case that cannot fail on the thing it is
    // named for is the exact category this project keeps paying for.
    //
    // So the flag gets its own case, on a line that STAYS in the base bid:
    // the subtotal is unchanged and the tax base drops to zero, which is
    // what "non-taxable" means and what an `alternate` cannot demonstrate.
    const { estimateId, lineId } = await editableLine("tax-flag");

    const before = (await getWithLines(session, estimateId, testDb.db))!.totals;
    expect(before.taxBaseCents).toBe(before.subtotalCents);
    expect(before.subtotalCents).toBeGreaterThan(0);

    await updateLine(session, { estimateLineId: lineId, patch: { taxable: false } }, testDb.db);

    const after = (await getWithLines(session, estimateId, testDb.db))!.totals;
    expect((await lineById(lineId)).taxable).toBe(false);
    expect(after.subtotalCents).toBe(before.subtotalCents);
    expect(after.taxBaseCents).toBe(0);
  });

  it("re-posting the same detail writes nothing at all", async () => {
    const { lineId } = await editableLine("no-op");
    const before = await lineById(lineId);

    await updateLine(
      session,
      {
        estimateLineId: lineId,
        patch: {
          baseQuantity: before.baseQuantity,
          wasteBps: before.wasteBps,
          lineType: before.lineType,
          taxable: before.taxable,
          components: {
            materialCostCents: before.materialCostCents,
            laborCostCents: before.laborCostCents,
            equipmentCostCents: before.equipmentCostCents,
            subCostCents: before.subCostCents,
            otherCostCents: before.otherCostCents,
          },
        },
      },
      testDb.db,
    );

    const after = await lineById(lineId);
    expect(after.updatedAt.getTime(), "no UPDATE was issued").toBe(before.updatedAt.getTime());
    // And the conditions on record survive — a Save that changed nothing must
    // not clear them, which the authored-cost branch would do if it fired on
    // key presence rather than on a real difference.
    expect((await modifiersOf(lineId)).length).toBeGreaterThan(0);
  });
});

// --- T048: an APPROVED estimate is beyond the catalog's reach --------------------

describe("an approved estimate does not move when a condition is retuned (T048, SC-009)", () => {
  /**
   * Distinct from the snapshot case above, and the difference is the whole
   * point. That one shows a DRAFT line keeping the factor it was priced with.
   * This one shows the state a customer has actually been shown — approved,
   * locked, the figures a proposal is built from — surviving every kind of
   * change to the band that priced it: the magnitude, the scope, the switch,
   * and the row's existence.
   *
   * Asserted on the ESTIMATE'S TOTALS, not on the snapshot rows. A test that
   * only checked `estimate_line_modifier` would stay green if the totals were
   * recomputed from the catalog on read, which is the failure a contractor
   * would actually meet: a number they quoted changing after they quoted it.
   */
  async function approvedBandedEstimate(label: string) {
    const { assemblyId } = await makeAssembly(`Approved ${label}`, [
      {
        name: `Install Labor (${label})`,
        kind: "labor",
        unit: "sq",
        unitCostCents: LABOR_BASE_CENTS,
        quantityFormula: "squares",
      },
    ]);
    const { id: estimateId } = await createEstimate(
      session,
      { propertyId, jobType: "replacement", measurementReportId: steepReportId },
      testDb.db,
    );
    await insertAssembly(session, { estimateId, assemblyId }, testDb.db);
    await approve(session, estimateId, testDb.db);
    return estimateId;
  }

  it("keeps every total after the factor, the scope, the switch and the row itself are changed", async () => {
    const estimateId = await approvedBandedEstimate("retuned");
    const before = (await getWithLines(session, estimateId, testDb.db))!.totals;
    // Non-vacuity: this estimate genuinely carries banded labour, so "nothing
    // moved" is a claim about something rather than about zero.
    expect(before.totalCostCents).toBe(SQUARES * LABOR_STACKED_CENTS);

    const bandId = await withCompany(
      companyId,
      async (tx) => {
        const [row] = await tx
          .select()
          .from(conditionModifier)
          .where(eq(conditionModifier.code, "HIGH_2STORY"))
          .limit(1);
        return row!.id;
      },
      testDb.db,
    );

    // 1. The magnitude, through the real domain writer (which also clears the
    //    baseline label — a full, ordinary retune).
    await updateConditionModifier(session, { conditionModifierId: bandId, factorBps: 9000 }, testDb.db);
    expect((await getWithLines(session, estimateId, testDb.db))!.totals).toEqual(before);

    // 2. What it multiplies, and which items it reaches.
    await updateConditionModifier(
      session,
      { conditionModifierId: bandId, target: "all", appliesToKinds: null },
      testDb.db,
    );
    expect((await getWithLines(session, estimateId, testDb.db))!.totals).toEqual(before);

    // 3. Switched off entirely.
    await updateConditionModifier(session, { conditionModifierId: bandId, active: false }, testDb.db);
    expect((await getWithLines(session, estimateId, testDb.db))!.totals).toEqual(before);

    // 4. Retired outright — the strongest version, and the one T042's delete
    //    made producible at all.
    await deleteConditionModifier(session, bandId, testDb.db);
    const after = (await getWithLines(session, estimateId, testDb.db))!.totals;
    expect(after).toEqual(before);

    // And the line still says WHY it costs what it does, on its own copy of
    // the factor — the explanation survives the catalog row that produced it.
    const [line] = await linesOf(estimateId);
    const snapshot = await modifiersOf(line!.id);
    expect(snapshot.map((row) => row.code)).toContain("HIGH_2STORY");
    expect(snapshot.find((row) => row.code === "HIGH_2STORY")!.factorBps).toBe(1000);
    expect(snapshot.find((row) => row.code === "HIGH_2STORY")!.reason).toBe(
      "number of stories is 2, which is at least 2",
    );

    // Restore the shared fixture for the cases that follow.
    await withCompany(
      companyId,
      (tx) =>
        tx
          .update(conditionModifier)
          .set({
            factorBps: 1000,
            target: "labor",
            appliesToKinds: ["labor"],
            active: true,
            baselineLabeled: false,
            deletedAt: null,
          })
          .where(eq(conditionModifier.id, bandId)),
      testDb.db,
    );
  });

  it("refuses to re-price the locked line at all, so the totals cannot move by that route either", async () => {
    const estimateId = await approvedBandedEstimate("locked");
    const [line] = await linesOf(estimateId);

    await expect(
      updateLine(session, { estimateLineId: line!.id, patch: { quantity: 21 } }, testDb.db),
    ).rejects.toMatchObject({ code: "locked" });
  });
});
