/**
 * TWO WRITERS OF ONE ROW, DRIVEN OVER ONE ROOF, COMPARED COLUMN BY COLUMN —
 * AND THE COLUMN LIST COMES FROM THE SCHEMA (review J, fix round).
 *
 * "Insert assembly" and "Draft with AI" both turn a `price_book_item` into an
 * `estimate_line`. They are supposed to produce the same row: the same
 * quantity, the same waste, the same markup, the same tax treatment. Nothing
 * held them to it, and they had drifted apart in FOUR columns, each worth real
 * money on the same roof:
 *
 *   - `quantity` — the AI path treated the model's figure as final and applied
 *     no waste (found by group D, fixed by group J; 80 bundles on both paths
 *     now, not 69 and not 92).
 *   - `taxable` — the AI path wrote nothing and took the column default of
 *     `true`, while both other writers propagate `price_book_item.taxable`. On
 *     the fixture below that is **$231.00 of tax on one roof**, charged only
 *     when the estimator pressed the other button.
 *   - `markup_bps` — the AI path fell back to the company default, "Insert
 *     assembly" to zero. One $100.00 item, 14073 versus 10825.
 *   - `waste_bps` — "Insert assembly" passed `assembly_item.waste_bps` into
 *     `resolveWasteBps`; the AI path did not, so an assembly item carrying a
 *     deliberate `waste_bps: 0` billed 69 bundles one way and 80 the other.
 *
 * Each of those four halves was individually pinned by a test of its own. That
 * is the point: mutation kills every one of them in isolation and NOTHING
 * noticed that they disagreed with each other. "One writer was missed" has now
 * been the finding on this feature six times, and this file is that finding one
 * level up.
 *
 * SO THE COLUMN LIST IS NOT MAINTAINED HERE. It is `getTableColumns`, read off
 * the Drizzle table at run time, minus a short list of columns that MUST differ
 * with the reason each one does. A fifth column added to `estimate_line` and
 * written by only one of the two writers turns this red on the day it lands,
 * without anybody remembering to add it — which is the only property that makes
 * this worth more than the four tests it sits beside.
 *
 * Companion to `markup-writers.test.ts`, which enumerates the WRITERS from the
 * source. That one asks "is there a new writer?"; this one asks "do the two
 * catalog-sourced writers still agree?"
 */
import { eq, getTableColumns } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

const { draftEstimateLinesMock } = vi.hoisted(() => ({ draftEstimateLinesMock: vi.fn() }));
vi.mock("@/modules/ai/draft-estimate", () => ({ draftEstimateLines: draftEstimateLinesMock }));

import { withCompany, withoutTenant } from "@/db";
import { aiEvent } from "@/db/schema/ai";
import { company } from "@/db/schema/company";
import { conditionModifier } from "@/db/schema/conditions";
import { customer } from "@/db/schema/customer";
import { estimateLine } from "@/db/schema/estimate";
import { measurementReport } from "@/db/schema/measurement";
import { assembly, assemblyItem, costComponentsForKind, crew, priceBookItem } from "@/db/schema/pricebook";
import { property } from "@/db/schema/property";
import { appUser } from "@/db/schema/user";
import type { Session } from "@/lib/auth";
import { runEstimateDraft } from "@/jobs/estimate-draft";
import { draftResult } from "@/test/ai-draft-fixtures";
import { createTestDb, type TestDb } from "@/test/db";
import { createEstimate, getWithLines, insertAssembly } from "./index";

let testDb: TestDb;
let companyId: string;
let ownerId: string;
let propertyId: string;
let measurementReportId: string;
let assemblyId: string;
let shingleId: string;
let capId: string;
let installId: string;

/** 23 squares, 8/12, 40 ridge ft — the roof both estimates are built against. */
const SQUARES = 23;
const RIDGE_FT = 40;

/**
 * Columns that MUST differ between the two writers, each with the reason.
 *
 * ADDING TO THIS LIST IS THE THING TO BE SUSPICIOUS OF. Every entry here is a
 * column whose value is about the RUN rather than about the catalog row, and
 * there are nine of them; a tenth should have to argue for itself.
 */
const DIFFER_BY_DESIGN = new Map<string, string>([
  ["id", "a row's own identity"],
  ["createdAt", "wall clock"],
  ["updatedAt", "wall clock"],
  ["estimateId", "the two lines are on the two estimates being compared"],
  ["position", "each estimate numbers its own lines; ordering is not a property of the catalog row"],
  ["source", "`assembly:<id>` versus `price_book:<id>` — the record of which path built the line, which is the whole thing under test"],
  ["confidence", "the AI path records the model's own confidence; a hand-inserted assembly line has none"],
  ["reviewState", "`unreviewed` (a human must ink it) versus `accepted` (a human already asked for it)"],
  ["aiEventId", "the governance link back to the model call, which the assembly path has no equivalent of"],
]);

async function ownerSession(): Promise<Session> {
  return { userId: ownerId, companyId, role: "owner_office" };
}

beforeAll(async () => {
  testDb = await createTestDb();

  companyId = await withoutTenant(async (tx) => {
    const [row] = await tx
      .insert(company)
      .values({
        name: "Line Writers Co",
        slug: "line-writers-co",
        // Both live: the markup fallback for a catalog row that has none, and
        // a real tax rate so a dropped `taxable` flag shows up as money.
        defaultMarkupBps: 3000,
        taxRateBps: 825,
      })
      .returning({ id: company.id });
    return row!.id;
  }, testDb.db);

  const setup = await withCompany(
    companyId,
    async (tx) => {
      const [owner] = await tx
        .insert(appUser)
        .values({ companyId, email: "owner@line-writers.test", name: "Owner", role: "owner_office" })
        .returning({ id: appUser.id });
      const [cust] = await tx.insert(customer).values({ companyId, primaryName: "Line Writers Customer" }).returning({ id: customer.id });
      const [prop] = await tx
        .insert(property)
        .values({ companyId, customerId: cust!.id, addressLine1: "1 Seam St", city: "Testville", state: "TX", zip: "78700" })
        .returning({ id: property.id });
      const [mr] = await tx
        .insert(measurementReport)
        .values({
          companyId,
          propertyId: prop!.id,
          provenance: "manual",
          status: "complete",
          squares: SQUARES,
          ridgeFt: RIDGE_FT,
          pitchRise: 8,
          stories: 1,
          // Non-zero, and deliberately NOT the figure either item resolves to
          // — the last step of `resolveWasteBps`, so a writer that reached it
          // by mistake would show a third number rather than agree by luck.
          wasteSuggestedBps: 700,
          enteredBy: owner!.id,
        })
        .returning({ id: measurementReport.id });

      const [crewRow] = await tx
        .insert(crew)
        .values({ companyId, name: "Tear-off crew", size: 3, baseHourlyCents: 4000, burdenBps: 2500, hoursPerDay: 8, origin: "manual" })
        .returning({ id: crew.id });

      // A band that FIRES on this roof, so `unit_cost_cents` on the labour
      // line is post-condition rather than a copy of the catalog figure. Both
      // writers go through `priceLine`, so if one of them ever stopped, the
      // component columns below would part company.
      await tx.insert(conditionModifier).values({
        companyId,
        code: "STEEP_GT",
        name: "Steep slope",
        category: "pitch",
        target: "labor",
        factorBps: 2500,
        applyOrder: 100,
        condition: { kind: "compare", var: "pitch_rise", op: "gte", value: 8 },
        appliesToKinds: ["labor"],
        origin: "manual",
      });

      // FR-022's flag, and NO markup of its own — the two columns the AI path
      // used to decide for itself.
      const [shingle] = await tx
        .insert(priceBookItem)
        .values({
          companyId,
          kind: "material",
          name: "Architectural shingle",
          unit: "bundle",
          unitCostCents: 3500,
          ...costComponentsForKind("material", 3500),
          defaultMarkupBps: null,
          wasteApplies: true,
          defaultWasteBps: 1500,
          taxable: false,
          origin: "manual",
        })
        .returning({ id: priceBookItem.id });

      // Takes waste by the catalog, and the ASSEMBLY ITEM says not on this one.
      const [cap] = await tx
        .insert(priceBookItem)
        .values({
          companyId,
          kind: "material",
          name: "Ridge cap",
          unit: "bundle",
          unitCostCents: 2000,
          ...costComponentsForKind("material", 2000),
          defaultMarkupBps: 2000,
          wasteApplies: true,
          defaultWasteBps: 1500,
          taxable: true,
          origin: "manual",
        })
        .returning({ id: priceBookItem.id });

      // Derives its hours from the crew, so `labor_hours` is a real number on
      // both rows rather than the column default of zero.
      const [install] = await tx
        .insert(priceBookItem)
        .values({
          companyId,
          kind: "labor",
          name: "Install labor",
          unit: "sq",
          unitCostCents: 8250,
          ...costComponentsForKind("labor", 8250),
          defaultMarkupBps: null,
          wasteApplies: false,
          taxable: true,
          laborBasis: "crew_hours",
          crewId: crewRow!.id,
          crewHoursPerUnit: 1.5,
          origin: "manual",
        })
        .returning({ id: priceBookItem.id });

      const [asm] = await tx
        .insert(assembly)
        .values({ companyId, name: "Standard replacement", jobType: "replacement" })
        .returning({ id: assembly.id });
      await tx.insert(assemblyItem).values([
        { companyId, assemblyId: asm!.id, priceBookItemId: shingle!.id, quantityFormula: "ceil(squares * 3)", position: 1 },
        {
          companyId,
          assemblyId: asm!.id,
          priceBookItemId: cap!.id,
          quantityFormula: "ceil(ridge_ft / 20)",
          position: 2,
          // The contractor's explicit instruction about THIS item on THIS
          // assembly. `?? `, not `||`, all the way down: a deliberate 0 means
          // "no waste on this one" and must not fall through to the catalog.
          wasteBps: 0,
          // A second non-default column on the same row, so `line_type` is
          // compared against something other than the shared default.
          lineType: "unit_price",
        },
        { companyId, assemblyId: asm!.id, priceBookItemId: install!.id, quantityFormula: "squares", position: 3 },
      ]);

      return {
        ownerId: owner!.id,
        propertyId: prop!.id,
        measurementReportId: mr!.id,
        assemblyId: asm!.id,
        shingleId: shingle!.id,
        capId: cap!.id,
        installId: install!.id,
      };
    },
    testDb.db,
  );

  ownerId = setup.ownerId;
  propertyId = setup.propertyId;
  measurementReportId = setup.measurementReportId;
  assemblyId = setup.assemblyId;
  shingleId = setup.shingleId;
  capId = setup.capId;
  installId = setup.installId;
});

afterAll(async () => {
  await testDb.close();
});

async function newEstimate(): Promise<string> {
  const { id } = await createEstimate(
    await ownerSession(),
    { propertyId, jobType: "replacement", measurementReportId },
    testDb.db,
  );
  return id;
}

async function linesOf(estimateId: string) {
  return withCompany(
    companyId,
    (tx) => tx.select().from(estimateLine).where(eq(estimateLine.estimateId, estimateId)),
    testDb.db,
  );
}

/**
 * Build the same three lines through "Draft with AI": the model returns the
 * PRE-WASTE figure each assembly formula produces, which is what a model
 * following rule 3 of the prompt returns. Anything the server does to that
 * figure afterwards has to match what `insertAssembly` does to the formula's.
 */
async function draftWithAi(): Promise<string> {
  const estimateId = await newEstimate();
  const lines = [
    { price_book_item_id: shingleId, base_quantity: Math.ceil(SQUARES * 3), confidence: "high" as const },
    { price_book_item_id: capId, base_quantity: Math.ceil(RIDGE_FT / 20), line_type: "unit_price" as const, confidence: "high" as const },
    { price_book_item_id: installId, base_quantity: SQUARES, confidence: "high" as const },
  ];
  const built = draftResult("pending", lines);
  const aiEventId = await withCompany(
    companyId,
    async (tx) => {
      const [row] = await tx
        .insert(aiEvent)
        .values({
          companyId,
          kind: "estimate_draft",
          model: "claude-opus-5",
          inputHash: "line-writers",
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
    { companyId, estimateId, requestedBy: { userId: ownerId, role: "owner_office" } },
    testDb.db,
  );
  expect(result.status, JSON.stringify(result)).toBe("ready");
  return estimateId;
}

async function insertTheAssembly(): Promise<string> {
  const estimateId = await newEstimate();
  await insertAssembly(await ownerSession(), { estimateId, assemblyId }, testDb.db);
  return estimateId;
}

describe("the AI draft and Insert assembly write the same row from the same catalog item", () => {
  it("agrees on every column of estimate_line that is not about the run itself", async () => {
    const [aiEstimateId, asmEstimateId] = [await draftWithAi(), await insertTheAssembly()];
    const byItem = (rows: Awaited<ReturnType<typeof linesOf>>) =>
      new Map(rows.map((row) => [row.priceBookItemId!, row]));
    const ai = byItem(await linesOf(aiEstimateId));
    const asm = byItem(await linesOf(asmEstimateId));

    // Non-vacuity, twice over: three items on both sides, and a column list
    // that is genuinely most of the table.
    expect([...ai.keys()].sort()).toEqual([...asm.keys()].sort());
    expect(ai.size).toBe(3);

    const allColumns = Object.keys(getTableColumns(estimateLine));
    const compared = allColumns.filter((column) => !DIFFER_BY_DESIGN.has(column));
    expect(allColumns.length).toBeGreaterThan(20);
    expect(compared.length).toBeGreaterThan(15);
    // The exemptions cannot outlive the schema that justified them.
    for (const column of DIFFER_BY_DESIGN.keys()) {
      expect(allColumns, `${column} is exempted but is not a column of estimate_line`).toContain(column);
    }

    const disagreements: string[] = [];
    for (const [itemId, aiRow] of ai) {
      const asmRow = asm.get(itemId)!;
      for (const column of compared) {
        const left = (aiRow as Record<string, unknown>)[column];
        const right = (asmRow as Record<string, unknown>)[column];
        if (JSON.stringify(left ?? null) === JSON.stringify(right ?? null)) continue;
        disagreements.push(`${column} on ${aiRow.description}: AI ${JSON.stringify(left)} vs assembly ${JSON.stringify(right)}`);
      }
    }

    expect(
      disagreements.sort(),
      "these columns of `estimate_line` came out differently depending on which button built the line. Both " +
        "paths price from the SAME catalog row against the SAME roof, so a difference here is a different " +
        "number on a customer's estimate for no reason the customer could ever see. Fix the writer that is " +
        "wrong — or, if the difference is genuinely about the run rather than the row, add the column to " +
        "DIFFER_BY_DESIGN with the reason.",
    ).toEqual([]);
  });

  /**
   * The case above compares the two rows to each other and would stay green if
   * BOTH writers were wrong in the same way. These are the values themselves,
   * on the three columns that were actually diverging, so the file still says
   * something if somebody widens `DIFFER_BY_DESIGN`.
   */
  it("carries the catalog's non-taxable flag, the company's markup fallback and the assembly item's waste override — on both paths", async () => {
    for (const estimateId of [await draftWithAi(), await insertTheAssembly()]) {
      const rows = await linesOf(estimateId);
      const shingle = rows.find((row) => row.priceBookItemId === shingleId)!;
      const cap = rows.find((row) => row.priceBookItemId === capId)!;
      const install = rows.find((row) => row.priceBookItemId === installId)!;

      // FR-022. The item is non-taxable and the line says so.
      expect(shingle.taxable).toBe(false);
      expect(cap.taxable).toBe(true);

      // FR-021. Two items carry no markup of their own; the company's 30% is
      // the answer, not zero and not the other item's 20%.
      expect(shingle.markupBps).toBe(3000);
      expect(install.markupBps).toBe(3000);
      expect(cap.markupBps).toBe(2000);

      // ceil(23 x 3) = 69 pre-waste, +1500 bps = 79.35, counted unit -> 80.
      expect(shingle.baseQuantity).toBe(69);
      expect(shingle.wasteBps).toBe(1500);
      expect(shingle.quantity).toBe(80);

      // The assembly item says no waste on this one, so the catalog's 1500
      // never gets a look in and the measurement's 700 never gets one either.
      expect(cap.wasteBps).toBe(0);
      expect(cap.baseQuantity).toBe(2);
      expect(cap.quantity).toBe(2);

      // Not a waste-bearing item at all, and a real derived labour figure.
      expect(install.wasteBps).toBe(0);
      expect(install.quantity).toBe(23);
      expect(install.laborHours).toBeGreaterThan(0);
      expect(install.lineType).toBe("standard");
      expect(cap.lineType).toBe("unit_price");
    }
  });

  /**
   * THE MONEY, WHICH IS WHERE THE REVIEW FOUND IT. The columns above are the
   * mechanism; this is what a homeowner is charged. With `taxable` dropped on
   * one path, the same roof billed $231.00 more tax through "Draft with AI"
   * than through "Insert assembly" — and the direction was always the one that
   * overcharges.
   */
  it("bills the same roof the same money whichever button built it", async () => {
    const aiTotals = (await getWithLines(await ownerSession(), await draftWithAi(), testDb.db))!.totals;
    const asmTotals = (await getWithLines(await ownerSession(), await insertTheAssembly(), testDb.db))!.totals;

    // Non-vacuity: a real bill, with real tax on it.
    expect(aiTotals.subtotalCents).toBeGreaterThan(0);
    expect(aiTotals.taxCents).toBeGreaterThan(0);
    // ...and the non-taxable line really is out of the tax base, so the
    // equality below is between two numbers that had a chance to differ.
    expect(aiTotals.taxBaseCents).toBeLessThan(aiTotals.subtotalCents);

    expect(aiTotals).toEqual(asmTotals);
  });
});
