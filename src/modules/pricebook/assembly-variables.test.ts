/**
 * T027/T028 — an assembly's named variables, and the ordering that makes
 * them meaningful.
 *
 * research.md D5 rejected cross-line references outright: they put ordering
 * and cycle detection into a module that is currently pure and total. A
 * strictly-ordered list of named expressions, each able to read only the
 * ones before it, covers the motivating cases with neither — a value like
 * `steep_squares` is computed ONCE and read by several items, instead of
 * being restated (and mistyped) in each of their formulas.
 *
 * Three things are under test: the pure resolver's ordering and its two
 * refusals; the writer's validation; and the end-to-end path through
 * `insertAssembly`, which is where a wrong answer would become a wrong
 * price.
 */
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { withCompany, withoutTenant } from "@/db";
import { auditLog } from "@/db/schema/audit";
import { company } from "@/db/schema/company";
import { customer } from "@/db/schema/customer";
import { measurementReport } from "@/db/schema/measurement";
import { assemblyItem, assemblyVariable } from "@/db/schema/pricebook";
import { property } from "@/db/schema/property";
import { appUser } from "@/db/schema/user";
import type { Session } from "@/lib/auth";
import { createTestDb, type TestDb } from "@/test/db";
import { createEstimate, EstimateDomainError, getWithLines, insertAssembly } from "@/modules/estimate";
import { FormulaError } from "./formula";
import {
  addAssemblyItem,
  addAssemblyVariable,
  createAssembly,
  createPriceBookItem,
  listAssemblyItemsWithPricing,
  listAssemblyVariables,
  PriceBookDomainError,
  resolveAssemblyScope,
} from "./index";

// --- The pure resolver ------------------------------------------------------

describe("resolveAssemblyScope", () => {
  const base = { squares: 20, total_area_sqft: 2000, steep_sqft: 600, hip_ft: 10, eave_ft: 120 };

  it("evaluates in position order, and each variable can read the ones before it", () => {
    const scope = resolveAssemblyScope(
      [
        { name: "steep_squares", expression: "steep_sqft / 100", position: 1 },
        { name: "field_only", expression: "squares - steep_squares", position: 2 },
      ],
      base,
    );
    expect(scope.values.steep_squares).toBe(6);
    expect(scope.values.field_only).toBe(14);
    expect(scope.names).toEqual(["steep_squares", "field_only"]);
  });

  it("orders by position, not by the order the caller happened to pass them in", () => {
    const scope = resolveAssemblyScope(
      [
        { name: "second", expression: "first * 2", position: 2 },
        { name: "first", expression: "squares", position: 1 },
      ],
      base,
    );
    expect(scope.values.second).toBe(40);
  });

  it("refuses a FORWARD reference rather than reading an undefined name", () => {
    expect(() =>
      resolveAssemblyScope(
        [
          { name: "early", expression: "later + 1", position: 1 },
          { name: "later", expression: "squares", position: 2 },
        ],
        base,
      ),
    ).toThrow(FormulaError);
  });

  it("refuses a name that SHADOWS a measurement field", () => {
    // Allowing this would silently redefine `squares` for every item
    // formula in the assembly, and nothing downstream could tell.
    expect(() => resolveAssemblyScope([{ name: "squares", expression: "1", position: 1 }], base)).toThrow(
      /shadows a measurement field/,
    );
  });

  it("refuses a duplicate name", () => {
    expect(() =>
      resolveAssemblyScope(
        [
          { name: "x", expression: "1", position: 1 },
          { name: "x", expression: "2", position: 2 },
        ],
        base,
      ),
    ).toThrow(/defined twice/);
  });

  it("allows an intermediate to be zero or NEGATIVE — the line-quantity rules apply to the line, not to a variable", () => {
    const scope = resolveAssemblyScope([{ name: "shortfall", expression: "hip_ft - eave_ft", position: 1 }], base);
    expect(scope.values.shortfall).toBe(-110);
  });

  it("names the variable in its error, so an assembly with six of them is diagnosable", () => {
    expect(() =>
      resolveAssemblyScope([{ name: "needs_ridge", expression: "ridge_ft * 2", position: 1 }], base),
    ).toThrow(/Assembly variable "needs_ridge"/);
  });

  it("returns the base values untouched when there are no variables at all", () => {
    const scope = resolveAssemblyScope([], base);
    expect(scope.names).toEqual([]);
    expect(scope.values).toEqual(base);
  });

  it("does not mutate the caller's value bag", () => {
    const values = { squares: 20 };
    resolveAssemblyScope([{ name: "doubled", expression: "squares * 2", position: 1 }], values);
    expect(values).toEqual({ squares: 20 });
  });
});

// --- The writer and the end-to-end path -------------------------------------

let testDb: TestDb;
let session: Session;
let propertyId: string;
let measurementReportId: string;

beforeAll(async () => {
  testDb = await createTestDb();

  const companyId = await withoutTenant(async (tx) => {
    const [row] = await tx
      .insert(company)
      .values({ name: "Sierra Roofing", slug: "sierra-roofing-assembly-vars" })
      .returning({ id: company.id });
    return row!.id;
  }, testDb.db);

  const setup = await withCompany(
    companyId,
    async (tx) => {
      const [user] = await tx
        .insert(appUser)
        .values({ companyId, email: "owner@sierra.test", name: "Owner", role: "owner_office" })
        .returning({ id: appUser.id });
      const [cust] = await tx.insert(customer).values({ companyId, primaryName: "Var Test" }).returning({ id: customer.id });
      const [prop] = await tx
        .insert(property)
        .values({ companyId, customerId: cust!.id, addressLine1: "9 Variable Way", city: "Austin", state: "TX", zip: "78745" })
        .returning({ id: property.id });
      const [report] = await tx
        .insert(measurementReport)
        .values({
          companyId,
          propertyId: prop!.id,
          provenance: "manual",
          status: "complete",
          totalAreaSqft: 2000,
          squares: 20,
          predominantPitch: "10/12",
          steepSqft: 600,
          eaveFt: 120,
          rakeFt: 40,
          wasteSuggestedBps: 1000,
          enteredBy: user!.id,
        })
        .returning({ id: measurementReport.id });
      return { userId: user!.id, propertyId: prop!.id, measurementReportId: report!.id };
    },
    testDb.db,
  );

  session = { userId: setup.userId, companyId, role: "owner_office" };
  propertyId = setup.propertyId;
  measurementReportId = setup.measurementReportId;
});

afterAll(async () => {
  await testDb.close();
});

describe("addAssemblyVariable", () => {
  async function freshAssembly(name: string): Promise<string> {
    const { id } = await createAssembly(session, { name, jobType: "replacement" }, testDb.db);
    return id;
  }

  it("stores a variable, defaults its position, and audits it", async () => {
    const assemblyId = await freshAssembly("Vars: happy path");
    const { id } = await addAssemblyVariable(
      session,
      { assemblyId, name: "steep_squares", expression: "steep_sqft / 100" },
      testDb.db,
    );

    const stored = await listAssemblyVariables(session, assemblyId, testDb.db);
    expect(stored).toEqual([{ name: "steep_squares", expression: "steep_sqft / 100", position: 1 }]);

    const second = await addAssemblyVariable(
      session,
      { assemblyId, name: "field_squares_here", expression: "squares - steep_squares" },
      testDb.db,
    );
    expect((await listAssemblyVariables(session, assemblyId, testDb.db)).map((v) => v.position)).toEqual([1, 2]);

    const audits = await withCompany(
      session.companyId,
      (tx) => tx.select().from(auditLog).where(eq(auditLog.entityId, id)),
      testDb.db,
    );
    expect(audits).toHaveLength(1);
    expect(audits[0]).toMatchObject({ entityType: "assembly_variable", action: "created" });
    expect(second.id).not.toBe(id);
  });

  it("REFUSES an unparseable expression — unlike a quantity_formula, a broken variable breaks every item in the assembly", async () => {
    const assemblyId = await freshAssembly("Vars: bad expression");
    await expect(
      addAssemblyVariable(session, { assemblyId, name: "broken", expression: "squares +" }, testDb.db),
    ).rejects.toThrow(PriceBookDomainError);
    expect(await listAssemblyVariables(session, assemblyId, testDb.db)).toEqual([]);
  });

  it("refuses a FORWARD reference at write time, not only at evaluation time", async () => {
    const assemblyId = await freshAssembly("Vars: forward reference");
    await addAssemblyVariable(session, { assemblyId, name: "a", expression: "squares", position: 2 }, testDb.db);
    // Position 1 cannot see the variable at position 2.
    await expect(
      addAssemblyVariable(session, { assemblyId, name: "b", expression: "a * 2", position: 1 }, testDb.db),
    ).rejects.toThrow(/invalid expression/);
    // The same expression at position 3 is fine.
    await expect(
      addAssemblyVariable(session, { assemblyId, name: "c", expression: "a * 2", position: 3 }, testDb.db),
    ).resolves.toBeDefined();
  });

  it("refuses a name no formula could spell, and one that shadows a measurement field", async () => {
    const assemblyId = await freshAssembly("Vars: bad names");
    for (const bad of ["2x", "steep squares", "steep-squares", ""]) {
      await expect(
        addAssemblyVariable(session, { assemblyId, name: bad, expression: "1" }, testDb.db),
        bad,
      ).rejects.toThrow(PriceBookDomainError);
    }
    await expect(
      addAssemblyVariable(session, { assemblyId, name: "squares", expression: "1" }, testDb.db),
    ).rejects.toThrow(/measurement field/);
    await expect(
      addAssemblyVariable(session, { assemblyId, name: "pitch_multiplier", expression: "1" }, testDb.db),
    ).rejects.toThrow(/measurement field/);
    expect(await listAssemblyVariables(session, assemblyId, testDb.db)).toEqual([]);
  });
});

describe("insertAssembly with variables and positions", () => {
  it("resolves the variables first, then prices every item formula against them", async () => {
    const { id: assemblyId } = await createAssembly(
      session,
      { name: "Steep-aware replacement", jobType: "replacement" },
      testDb.db,
    );
    const { id: steepLabor } = await createPriceBookItem(
      session,
      { kind: "labor", name: "Steep labor", unit: "sq", unitCostCents: 2500, origin: "manual" },
      testDb.db,
    );
    const { id: fieldLabor } = await createPriceBookItem(
      session,
      { kind: "labor", name: "Field labor", unit: "sq", unitCostCents: 7500, origin: "manual" },
      testDb.db,
    );

    await addAssemblyVariable(session, { assemblyId, name: "steep_squares", expression: "steep_sqft / 100" }, testDb.db);
    // Reads the variable defined before it — the case cross-line references
    // were rejected in favour of.
    await addAssemblyVariable(
      session,
      { assemblyId, name: "flat_squares", expression: "squares - steep_squares" },
      testDb.db,
    );

    await addAssemblyItem(session, { assemblyId, priceBookItemId: fieldLabor, quantityFormula: "flat_squares" }, testDb.db);
    await addAssemblyItem(session, { assemblyId, priceBookItemId: steepLabor, quantityFormula: "steep_squares" }, testDb.db);

    const { id: estimateId } = await createEstimate(
      session,
      { propertyId, jobType: "replacement", measurementReportId },
      testDb.db,
    );
    await insertAssembly(session, { estimateId, assemblyId }, testDb.db);

    const { lines } = (await getWithLines(session, estimateId, testDb.db))!;
    const byDescription = new Map(lines.map((line) => [line.description, Number(line.quantity)]));
    // 600 steep sqft of a 2000 sqft roof: 6 steep squares, 14 flat.
    expect(byDescription.get("Steep labor")).toBe(6);
    expect(byDescription.get("Field labor")).toBe(14);
  });

  it("inserts items in `position` order (T027), which before this column was whatever the planner chose", async () => {
    const { id: assemblyId } = await createAssembly(session, { name: "Ordered", jobType: "replacement" }, testDb.db);
    const names = ["Zulu item", "Alpha item", "Mike item"];
    for (const name of names) {
      const { id } = await createPriceBookItem(
        session,
        { kind: "material", name: `${name} (ordered)`, unit: "ea", unitCostCents: 100, origin: "manual" },
        testDb.db,
      );
      await addAssemblyItem(session, { assemblyId, priceBookItemId: id, quantityFormula: "1" }, testDb.db);
    }

    // Positions are set EXPLICITLY, and to the reverse of creation order.
    // Without that this test would be satisfied by the planner happening to
    // return rows in insertion order — it would pass with the ORDER BY
    // deleted, which is the assertion-that-cannot-fail shape this project
    // keeps finding.
    const created = await withCompany(
      session.companyId,
      (tx) =>
        tx
          .select({ id: assemblyItem.id })
          .from(assemblyItem)
          .where(eq(assemblyItem.assemblyId, assemblyId))
          .orderBy(assemblyItem.position),
      testDb.db,
    );
    expect(created).toHaveLength(3);
    await withCompany(
      session.companyId,
      async (tx) => {
        // TWO PASSES, because `assembly_item_assembly_position_unique`
        // (migration 0044) forbids even a TRANSIENT duplicate: assigning
        // 3, 2, 1 one row at a time collides the moment the first row
        // claims a position a later row still holds. Park them all out of
        // range first, then assign — the shape any real reorder action will
        // need too.
        for (const [index, row] of created.entries()) {
          await tx.update(assemblyItem).set({ position: 100 + index }).where(eq(assemblyItem.id, row.id));
        }
        // "Zulu item" was created first; give it the LAST position.
        for (const [index, row] of created.entries()) {
          await tx.update(assemblyItem).set({ position: 3 - index }).where(eq(assemblyItem.id, row.id));
        }
      },
      testDb.db,
    );

    const expected = (await listAssemblyItemsWithPricing(session, assemblyId, testDb.db)).map(
      (item) => item.priceBookItem.name,
    );
    expect(expected, "the ordered read reflects the positions just set").toEqual([
      "Mike item (ordered)",
      "Alpha item (ordered)",
      "Zulu item (ordered)",
    ]);

    const { id: estimateId } = await createEstimate(
      session,
      { propertyId, jobType: "replacement", measurementReportId },
      testDb.db,
    );
    await insertAssembly(session, { estimateId, assemblyId }, testDb.db);

    const { lines } = (await getWithLines(session, estimateId, testDb.db))!;
    expect(lines.map((line) => line.description)).toEqual(expected);
  });

  it("reports a broken VARIABLE once, naming it, instead of once per item that could not be priced", async () => {
    const { id: assemblyId } = await createAssembly(session, { name: "Broken var", jobType: "replacement" }, testDb.db);
    const { id: itemId } = await createPriceBookItem(
      session,
      { kind: "material", name: "Needs a variable", unit: "ea", unitCostCents: 100, origin: "manual" },
      testDb.db,
    );
    await addAssemblyItem(session, { assemblyId, priceBookItemId: itemId, quantityFormula: "needs_ridge" }, testDb.db);
    // Written straight to the table: `addAssemblyVariable` would have
    // refused this, and the point here is what the EVALUATOR does with a
    // row that got in another way (an import, a fixture, a future editor).
    await withCompany(
      session.companyId,
      (tx) =>
        tx.insert(assemblyVariable).values({
          companyId: session.companyId,
          assemblyId,
          name: "needs_ridge",
          expression: "ridge_ft * 2",
          position: 1,
        }),
      testDb.db,
    );

    const { id: estimateId } = await createEstimate(
      session,
      { propertyId, jobType: "replacement", measurementReportId },
      testDb.db,
    );
    // The measurement has no `ridge_ft`.
    await expect(insertAssembly(session, { estimateId, assemblyId }, testDb.db)).rejects.toThrow(EstimateDomainError);
    await expect(insertAssembly(session, { estimateId, assemblyId }, testDb.db)).rejects.toThrow(
      /Assembly variable "needs_ridge"/,
    );

    const { lines } = (await getWithLines(session, estimateId, testDb.db))!;
    expect(lines, "a failed assembly insert writes no lines at all").toHaveLength(0);
  });
});
