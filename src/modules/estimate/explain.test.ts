/**
 * T044 / T049 — the "why is this number what it is" panel's data, on real
 * Postgres (pglite, zero env vars).
 *
 * THE ONE CLAIM WORTH TESTING is that the amounts ADD UP. An estimator reads
 * four contributions beside a line total; if they do not sum to it, the panel
 * is not an explanation, it is an invitation to an argument with a customer
 * that nobody can win. So the base figure the panel prints is checked against
 * a HAND-DERIVED pre-condition cost — the fixture's own catalog numbers,
 * written out below — and never against a second call to the code that
 * produces it. Recovering the base by subtracting the stored deltas is exactly
 * the step that would be silently wrong if the closure invariant did not hold,
 * so an independent expectation is the whole point.
 *
 * T049's case is here too: a missing measurement field must record WHY a
 * condition could not be evaluated, distinctly from one that simply did not
 * apply. A charge that is absent looks identical either way, and they are
 * different things to tell an estimator.
 */
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { withCompany, withoutTenant } from "@/db";
import { company } from "@/db/schema/company";
import { conditionModifier } from "@/db/schema/conditions";
import { customer } from "@/db/schema/customer";
import { estimateLine } from "@/db/schema/estimate";
import { measurementReport } from "@/db/schema/measurement";
import { assembly, assemblyItem, costComponentsForKind, priceBookItem } from "@/db/schema/pricebook";
import { property } from "@/db/schema/property";
import { appUser } from "@/db/schema/user";
import type { Session } from "@/lib/auth";
import { createTestDb, type TestDb } from "@/test/db";
import { explainLine, getConditionExplanations, lineComponentCostCents } from "./explain";
import { createEstimate, insertAssembly, updateLine } from "./index";

let testDb: TestDb;
let session: Session;
let companyId: string;
let propertyId: string;
/** 10/12, two storeys — the height band fires, the access band cannot be evaluated. */
let steepReportId: string;

/**
 * THE FIXTURE, IN FULL, so every expectation below is arithmetic somebody can
 * check on paper.
 *
 *   Install Labor      $80.00 a square, kind `labor`   -> labor component 8000
 *   Architectural      $35.00 a bundle, kind `material`
 *
 * One band applies to labour items on a two-storey roof:
 *
 *   HEIGHT  +12.5%  ->  round(8000 x 0.125) = 1000     -> 9000 a square
 *
 * At 20 squares the LINE's labour cost goes 20 x 8000 = 160000 to
 * 20 x 9000 = 180000, a movement of 20000 — which is what the band's stored
 * `line_delta_cents` must be, and what the panel must reconcile.
 */
const LABOR_BASE_CENTS = 8000;
const HEIGHT_FACTOR_BPS = 1250;
const LABOR_AFTER_BAND_CENTS = 9000;
const SQUARES = 20;
const EXPECTED_BASE_LINE_COST = SQUARES * LABOR_BASE_CENTS;
const EXPECTED_ADJUSTED_LINE_COST = SQUARES * LABOR_AFTER_BAND_CENTS;

beforeAll(async () => {
  testDb = await createTestDb();

  companyId = await withoutTenant(async (tx) => {
    const [row] = await tx
      .insert(company)
      .values({ name: "Why Roofing", slug: "why-roofing-explain", taxRateBps: 0 })
      .returning({ id: company.id });
    return row!.id;
  }, testDb.db);

  const setup = await withCompany(
    companyId,
    async (tx) => {
      const [owner] = await tx
        .insert(appUser)
        .values({ companyId, email: "owner@why.test", name: "Owner", role: "owner_office" })
        .returning({ id: appUser.id });
      const [cust] = await tx.insert(customer).values({ companyId, primaryName: "Why Customer" }).returning({ id: customer.id });
      const [prop] = await tx
        .insert(property)
        .values({ companyId, customerId: cust!.id, addressLine1: "1 Why Ln", city: "Austin", state: "TX", zip: "78745" })
        .returning({ id: property.id });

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
          // `layer_count` and `access_rating` are DELIBERATELY absent: they are
          // what T049's "could not be checked" case rests on.
          enteredBy: owner!.id,
        })
        .returning({ id: measurementReport.id });

      await tx.insert(conditionModifier).values([
        {
          companyId,
          code: "HEIGHT",
          name: "Two storeys or more",
          category: "story",
          target: "labor",
          factorBps: HEIGHT_FACTOR_BPS,
          applyOrder: 20,
          condition: { kind: "compare", var: "stories", op: "gte", value: 2 },
          appliesToKinds: ["labor"],
          origin: "manual",
        },
        {
          companyId,
          code: "ACCESS",
          name: "Difficult access",
          category: "access",
          target: "labor",
          factorBps: 1500,
          applyOrder: 30,
          condition: { kind: "compare", var: "access_rating", op: "gte", value: 4 },
          appliesToKinds: ["labor"],
          origin: "manual",
        },
        {
          companyId,
          code: "LAYERS3",
          name: "Three or more layers",
          category: "layers",
          target: "labor",
          factorBps: 2000,
          applyOrder: 30,
          // Reads a field the report DOES record as absent in a different
          // sense — see the case below; both are unknown, and both must say so.
          condition: { kind: "compare", var: "layer_count", op: "gte", value: 3 },
          appliesToKinds: ["labor"],
          origin: "manual",
        },
        {
          companyId,
          code: "MATERIAL_ONLY",
          name: "A band that cannot reach a labour line",
          category: "other",
          target: "material",
          factorBps: 1000,
          applyOrder: 40,
          condition: { kind: "always" },
          appliesToKinds: ["material"],
          origin: "manual",
        },
      ]);

      return { userId: owner!.id, propertyId: prop!.id, steepReportId: steep!.id };
    },
    testDb.db,
  );

  session = { userId: setup.userId, companyId, role: "owner_office" };
  propertyId = setup.propertyId;
  steepReportId = setup.steepReportId;
});

afterAll(async () => {
  await testDb.close();
});

async function bandedEstimate(label: string): Promise<{ estimateId: string; lineId: string }> {
  const { assemblyId } = await withCompany(
    companyId,
    async (tx) => {
      const [asm] = await tx
        .insert(assembly)
        .values({ companyId, name: `Why ${label}`, jobType: "replacement" })
        .returning({ id: assembly.id });
      const [item] = await tx
        .insert(priceBookItem)
        .values({
          companyId,
          kind: "labor",
          name: `Install Labor (${label})`,
          unit: "sq",
          unitCostCents: LABOR_BASE_CENTS,
          ...costComponentsForKind("labor", LABOR_BASE_CENTS),
          origin: "manual",
        })
        .returning({ id: priceBookItem.id });
      await tx.insert(assemblyItem).values({
        companyId,
        assemblyId: asm!.id,
        priceBookItemId: item!.id,
        quantityFormula: "squares",
        position: 1,
      });
      return { assemblyId: asm!.id };
    },
    testDb.db,
  );

  const { id: estimateId } = await createEstimate(
    session,
    { propertyId, jobType: "replacement", measurementReportId: steepReportId },
    testDb.db,
  );
  const result = await insertAssembly(session, { estimateId, assemblyId }, testDb.db);
  return { estimateId, lineId: result.insertedLineIds[0]! };
}

describe("the panel's arithmetic (T044)", () => {
  it("recovers the pre-condition line cost EXACTLY, against a hand-derived figure", async () => {
    const { estimateId, lineId } = await bandedEstimate("exact");
    const explanations = await getConditionExplanations(session, estimateId, testDb.db);
    const explanation = explanations.get(lineId)!;

    expect(explanation).toBeDefined();
    // 20 x 9000 — the line as it stands.
    expect(explanation.adjustedLineCostCents).toBe(EXPECTED_ADJUSTED_LINE_COST);
    // 20 x 8000 — the catalog's own number, written out at the top of this
    // file rather than asked of the code under test.
    expect(explanation.baseLineCostCents).toBe(EXPECTED_BASE_LINE_COST);
  });

  it("prints contributions that sum to the movement, to the cent", async () => {
    const { estimateId, lineId } = await bandedEstimate("sums");
    const explanation = (await getConditionExplanations(session, estimateId, testDb.db)).get(lineId)!;

    expect(explanation.applied.map((c) => c.code)).toEqual(["HEIGHT"]);
    const summed = explanation.applied.reduce((total, c) => total + c.lineDeltaCents, 0);
    expect(summed).toBe(EXPECTED_ADJUSTED_LINE_COST - EXPECTED_BASE_LINE_COST);
    // 20 squares x (9000 - 8000).
    expect(summed).toBe(20_000);
  });

  it("carries the reason the condition applied to THIS roof, and the per-unit figures behind it", async () => {
    const { estimateId, lineId } = await bandedEstimate("reason");
    const explanation = (await getConditionExplanations(session, estimateId, testDb.db)).get(lineId)!;
    const [height] = explanation.applied;

    expect(height!.name).toBe("Two storeys or more");
    // The sentence the evaluator wrote at PRICING time, not one re-derived now.
    expect(height!.reason).toBe("number of stories is 2, which is at least 2");
    expect(height!.basisCents).toBe(LABOR_BASE_CENTS);
    expect(height!.deltaCents).toBe(LABOR_AFTER_BAND_CENTS - LABOR_BASE_CENTS);
    expect(height!.factorBps).toBe(HEIGHT_FACTOR_BPS);
    expect(height!.target).toBe("labor");
  });

  it("lists what did NOT apply, and never lists an applied condition twice", async () => {
    const { estimateId, lineId } = await bandedEstimate("unapplied");
    const explanation = (await getConditionExplanations(session, estimateId, testDb.db)).get(lineId)!;

    const codes = explanation.unapplied.map((c) => c.code).sort();
    expect(codes).toEqual(["ACCESS", "LAYERS3", "MATERIAL_ONLY"]);
    expect(codes).not.toContain("HEIGHT");
  });

  it("keeps a band that applied OFF the not-applied list even once it stops matching", async () => {
    // THE CASE THAT MAKES THE PREVIOUS ONE NON-VACUOUS. While the catalog and
    // the line agree, a code cannot be in both halves anyway. The two halves
    // answer DIFFERENT QUESTIONS — the snapshot says what happened, the
    // unapplied list says what would apply today — so they come apart the
    // moment the catalog moves, and that is when a missing de-duplication
    // would tell an estimator their storey charge is both on the line and
    // absent from it.
    const { estimateId, lineId } = await bandedEstimate("diverged");
    const before = (await getConditionExplanations(session, estimateId, testDb.db)).get(lineId)!;
    expect(before.applied.map((c) => c.code)).toEqual(["HEIGHT"]);

    // Retune the band so it no longer matches this roof. The line keeps its
    // snapshot — an approved price does not move when the catalog does.
    await withCompany(
      companyId,
      (tx) =>
        tx
          .update(conditionModifier)
          .set({ condition: { kind: "compare", var: "stories", op: "gte", value: 3 } })
          .where(eq(conditionModifier.code, "HEIGHT")),
      testDb.db,
    );

    const after = (await getConditionExplanations(session, estimateId, testDb.db)).get(lineId)!;
    expect(after.applied.map((c) => c.code), "still on the line, with what it did").toEqual(["HEIGHT"]);
    expect(after.unapplied.map((c) => c.code), "and NOT also listed as absent").not.toContain("HEIGHT");

    // Put the shared fixture back for the cases that follow.
    await withCompany(
      companyId,
      (tx) =>
        tx
          .update(conditionModifier)
          .set({ condition: { kind: "compare", var: "stories", op: "gte", value: 2 } })
          .where(eq(conditionModifier.code, "HEIGHT")),
      testDb.db,
    );
  });

  /**
   * T049. `evaluateCondition` returns a non-empty `missingVars` EXACTLY when
   * the verdict was unknown, so the panel can say "could not be checked"
   * rather than "does not apply". Both look like an absent charge, and they
   * ask the estimator for different things.
   */
  it("records WHY a condition could not be evaluated, distinctly from one that did not apply", async () => {
    const { estimateId, lineId } = await bandedEstimate("missing");
    const explanation = (await getConditionExplanations(session, estimateId, testDb.db)).get(lineId)!;
    const byCode = new Map(explanation.unapplied.map((c) => [c.code, c]));

    // COULD NOT BE CHECKED: the report records no access rating.
    const access = byCode.get("ACCESS")!;
    expect(access.missingVars).toEqual(["access_rating"]);
    expect(access.reason).toBe("this report records no access rating");

    const layers = byCode.get("LAYERS3")!;
    expect(layers.missingVars).toEqual(["layer_count"]);
    expect(layers.reason).toBe("this report records no existing layer count");

    // DID NOT APPLY, definitely: this band is scoped to material items and
    // the line is priced from a labour one. Nothing is missing.
    const material = byCode.get("MATERIAL_ONLY")!;
    expect(material.missingVars).toEqual([]);
    expect(material.reason).toContain("material");
  });

  it("says an unattributed cost has nothing for a condition to adjust", async () => {
    const { estimateId, lineId } = await bandedEstimate("unattributed");
    // A human types a total over it: the split is gone, and so is any basis a
    // condition could multiply.
    await updateLine(session, { estimateLineId: lineId, patch: { unitCostCents: 12_345 } }, testDb.db);

    const explanation = (await getConditionExplanations(session, estimateId, testDb.db)).get(lineId)!;
    expect(explanation.costUnclassified).toBe(true);
    expect(explanation.applied).toEqual([]);
    // EVERY live condition is reported, each saying the same true thing —
    // the panel shows the gap instead of hiding it.
    expect(explanation.unapplied.map((c) => c.code).sort()).toEqual(["ACCESS", "HEIGHT", "LAYERS3", "MATERIAL_ONLY"]);
    for (const condition of explanation.unapplied) {
      expect(condition.reason).toContain("has not been split into components");
    }
  });

  it("returns nothing for an estimate this session cannot see", async () => {
    const { estimateId } = await bandedEstimate("scoped");
    const stranger: Session = { userId: session.userId, companyId, role: "sales" };
    // A sales session that did not create this estimate gets the same empty
    // answer a nonexistent id would give — the shape `getWithLines` uses, so
    // the page needs no second authorization branch.
    const foreign: Session = { ...stranger, userId: "00000000-0000-4000-8000-000000000000" };
    expect((await getConditionExplanations(foreign, estimateId, testDb.db)).size).toBe(0);
  });
});

describe("the panel's pure arithmetic", () => {
  it("sums the per-component line costs the way the engine does — five roundings, not one", () => {
    // The distinction the panel's own copy has to be honest about. At a
    // fractional quantity, `Σ round(q x component)` and `round(q x Σ)` differ:
    // 0.333 x 100 rounds to 33 five times over (165), while 0.333 x 500
    // rounds to 167. The invariant is stated over the FIRST figure, so this is
    // the one the panel reconciles against.
    const components = {
      materialCostCents: 100,
      laborCostCents: 100,
      equipmentCostCents: 100,
      subCostCents: 100,
      otherCostCents: 100,
    };
    expect(lineComponentCostCents(0.333, components)).toBe(165);
    expect(lineComponentCostCents(20, components)).toBe(10_000);
    expect(lineComponentCostCents(0, components)).toBe(0);
  });

  it("keeps a contribution that moved no money — the ROW SET is a claim, not just the sums", () => {
    // REVIEW M4. Every other assertion in this file is about the amounts
    // adding up, and a zero-delta row adds zero: drop it and the
    // reconciliation still holds to the cent. So dropping one SURVIVED —
    // `[...modifiers].filter((m) => m.lineDeltaCents !== 0)` passed
    // `explain.test.ts` + `conditions.test.ts` outright. The panel's list of
    // rows has to be pinned separately from its arithmetic, or "the amounts
    // add up" silently permits a shorter list.
    //
    // Zero-delta rows are real, and one of them decides a gate. An
    // unrestricted band writes a zero-cent row against every material line
    // (index.test.ts's T047 case says so), and any band whose
    // `round(basis x factorBps / 10000)` floors to zero writes one too. A
    // `baseline_labeled` band still blocks the proposal under FR-010 whatever
    // its delta — so hiding it would tell the estimator "no site condition
    // applied to this line" while the readiness gate told them the line is
    // priced with an industry baseline factor, with nothing connecting them.
    const stored = [
      { applyOrder: 10, code: "MOVED", lineDeltaCents: 400, baselineLabeled: false },
      { applyOrder: 20, code: "ZERO_BASELINE", lineDeltaCents: 0, baselineLabeled: true },
      { applyOrder: 30, code: "ALSO_MOVED", lineDeltaCents: 100, baselineLabeled: false },
    ].map((row, index) => ({
      id: `id-${index}`,
      companyId: "c",
      createdAt: new Date(),
      updatedAt: new Date(),
      estimateLineId: "line",
      conditionModifierId: null,
      code: row.code,
      name: row.code,
      target: "labor" as const,
      factorBps: 1000,
      applyOrder: row.applyOrder,
      basisCents: 1000,
      deltaCents: 0,
      lineDeltaCents: row.lineDeltaCents,
      reason: "because",
      source: "auto" as const,
      baselineLabeled: row.baselineLabeled,
    }));

    const explanation = explainLine(
      {
        estimateLineId: "line",
        quantity: 1,
        components: {
          materialCostCents: 0,
          laborCostCents: 1000,
          equipmentCostCents: 0,
          subCostCents: 0,
          otherCostCents: 0,
        },
        costUnclassified: false,
      },
      stored,
    );

    expect(explanation.applied.map((c) => c.code)).toEqual(["MOVED", "ZERO_BASELINE", "ALSO_MOVED"]);
    expect(explanation.applied.map((c) => c.lineDeltaCents)).toEqual([400, 0, 100]);
    // The zero row carries the flag the panel prints "Industry baseline" from
    // and the flag FR-010 blocks on. Losing the row loses both.
    expect(explanation.applied.find((c) => c.code === "ZERO_BASELINE")?.baselineLabeled).toBe(true);
    // And the sums are untouched by its presence — 1000 as it stands, less the
    // 500 the three of them added between them — which is exactly why the
    // reconciliation cases cannot catch its absence.
    expect(explanation.adjustedLineCostCents).toBe(1000);
    expect(explanation.baseLineCostCents).toBe(500);
  });

  it("orders contributions the way the engine applied them, not the way they were stored", async () => {
    // `(apply_order, code)`, the same tie-break FR-006 requires of the engine.
    // A panel in a different order tells a story the money did not follow.
    const stored = [
      { applyOrder: 30, code: "B", lineDeltaCents: 10 },
      { applyOrder: 10, code: "Z", lineDeltaCents: 20 },
      { applyOrder: 30, code: "A", lineDeltaCents: 30 },
    ].map((row, index) => ({
      id: `id-${index}`,
      companyId: "c",
      createdAt: new Date(),
      updatedAt: new Date(),
      estimateLineId: "line",
      conditionModifierId: null,
      code: row.code,
      name: row.code,
      target: "labor" as const,
      factorBps: 1000,
      applyOrder: row.applyOrder,
      basisCents: 100,
      deltaCents: 10,
      lineDeltaCents: row.lineDeltaCents,
      reason: "because",
      source: "auto" as const,
      baselineLabeled: false,
    }));

    const explanation = explainLine(
      {
        estimateLineId: "line",
        quantity: 1,
        components: {
          materialCostCents: 0,
          laborCostCents: 1000,
          equipmentCostCents: 0,
          subCostCents: 0,
          otherCostCents: 0,
        },
        costUnclassified: false,
      },
      stored,
    );

    expect(explanation.applied.map((c) => c.code)).toEqual(["Z", "A", "B"]);
    // 1000 as it stands, less the 60 the three of them added.
    expect(explanation.baseLineCostCents).toBe(940);
  });
});

describe("a line the panel explains after the estimator has edited it", () => {
  it("still reconciles after a quantity change re-prices the snapshot", async () => {
    const { estimateId, lineId } = await bandedEstimate("requantified");
    await updateLine(session, { estimateLineId: lineId, patch: { quantity: 21 } }, testDb.db);

    const explanation = (await getConditionExplanations(session, estimateId, testDb.db)).get(lineId)!;
    const [row] = await withCompany(
      companyId,
      (tx) => tx.select().from(estimateLine).where(eq(estimateLine.id, lineId)).limit(1),
      testDb.db,
    );

    expect(row!.quantity).toBe(21);
    // 21 x 9000 and 21 x 8000 — hand-derived at the new quantity, which is
    // the whole reason the snapshot rows are rewritten on a quantity edit.
    expect(explanation.adjustedLineCostCents).toBe(21 * LABOR_AFTER_BAND_CENTS);
    expect(explanation.baseLineCostCents).toBe(21 * LABOR_BASE_CENTS);
    expect(explanation.applied.reduce((total, c) => total + c.lineDeltaCents, 0)).toBe(
      21 * (LABOR_AFTER_BAND_CENTS - LABOR_BASE_CENTS),
    );
  });
});
