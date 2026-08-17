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
import { estimate, estimateLine } from "@/db/schema/estimate";
import { measurementReport } from "@/db/schema/measurement";
import { assembly, assemblyItem, costComponentsForKind, crew, priceBookItem } from "@/db/schema/pricebook";
import { property } from "@/db/schema/property";
import { appUser } from "@/db/schema/user";
import type { Session } from "@/lib/auth";
import { createTestDb, type TestDb } from "@/test/db";
import { updateConditionModifier } from "@/modules/pricebook";
import { getProposalReadiness } from "./dispositions";
import { addLine, approve, createEstimate, insertAssembly, newRevision, updateLine } from "./index";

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
  kind: "material" | "labor";
  unit: string;
  unitCostCents: number;
  quantityFormula: string;
  wasteApplies?: boolean;
  defaultWasteBps?: number | null;
  condition?: unknown;
  crewId?: string | null;
  crewHoursPerUnit?: number | null;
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

  it("keeps the mutation path and the read path agreeing about labour hours", async () => {
    // Group B proved these two diverge 27.5 versus 55 unless the remap is
    // right: `getWithLines` merges the row with its computed amounts, and
    // feeding the merged object back through `lineAmountsFromRow` would
    // double a derived `laborHours`. Re-run here now that the column IS
    // derived.
    const { assemblyId } = await makeAssembly("Seam Check", [
      { name: "Install Labor (seam)", kind: "labor", unit: "sq", unitCostCents: 18_176, quantityFormula: "squares", crewId, crewHoursPerUnit: 1.375 },
    ]);
    const { id: estimateId } = await createEstimate(
      session,
      { propertyId, jobType: "replacement", measurementReportId: shallowReportId },
      testDb.db,
    );
    const inserted = await insertAssembly(session, { estimateId, assemblyId }, testDb.db);

    // 20 x 1.375 = 27.5 exactly — the very figure that diverged.
    const [line] = await linesOf(estimateId);
    expect(line!.laborHours).toBe(27.5);
    expect(inserted.totals.totalLaborHours).toBe(27.5);

    const read = await withCompany(
      companyId,
      async (tx) => {
        const [est] = await tx.select().from(estimate).where(eq(estimate.id, estimateId)).limit(1);
        return est;
      },
      testDb.db,
    );
    expect(read).toBeDefined();
    const { getWithLines } = await import("./index");
    const view = await getWithLines(session, estimateId, testDb.db);
    expect(view!.totals.totalLaborHours).toBe(27.5);
    expect(view!.totals.totalLaborHours).not.toBe(55);
    expect(view!.lines[0]!.laborHours).toBe(27.5);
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
