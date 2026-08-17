/**
 * WHICH LINES COUNT, AND WHAT EACH TYPE DOES TO THE MONEY (T052 — FR-015,
 * FR-016; contracts/api.md §1 step 12).
 *
 * THIS FILE CLOSES A LIVE DEFECT, not a gap in a new feature.
 * `estimate_line.line_type` has carried all six values since migration 0041;
 * Group E's line-detail drawer renders every one of them in a `<select>`; and
 * `src/modules/estimate/totals.ts` contained the string `lineType` zero times
 * until this commit. Every one of the four cases below therefore describes
 * something the shipped branch got WRONG:
 *
 *   - a `note` — which carries no money at all — charged the customer;
 *   - an `alternate`, explicitly outside the base bid, was inside it;
 *   - a `unit_price` line, which bills at actual against the GC's own
 *     measured quantity, moved the total;
 *   - an `optional` item was priced into the job.
 *
 * The contract is normative on the base group:
 *
 *   > PER ESTIMATE (standard + allowance lines only; rejected, unit_price,
 *   > alternate, optional excluded)
 *
 * `note` is not in that exclusion list, and the absence is the point: a note
 * was never a priced thing that had to be excluded from a sum.
 *
 * BOTH HALVES ARE TESTED — the pure math AND the database. A line type that
 * the arithmetic honours but the query never selects is the same bug with a
 * longer stack trace, so the second half drives `recomputeEstimateTotals`
 * over real rows through the real migration folder.
 */
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { withCompany, withoutTenant } from "@/db";
import { company } from "@/db/schema/company";
import { customer } from "@/db/schema/customer";
import { estimate, estimateLine, ESTIMATE_LINE_TYPES, type EstimateLineType } from "@/db/schema/estimate";
import { property } from "@/db/schema/property";
import { appUser } from "@/db/schema/user";
import type { Session } from "@/lib/auth";
import { createTestDb, type TestDb } from "@/test/db";
import { getWithLines } from "./index";
import {
  computeEstimateTotals,
  computeLineAmounts,
  LINE_TYPE_GROUP,
  recomputeEstimateTotals,
  type LineAmounts,
} from "./totals";

// --- The table itself ---------------------------------------------------------------

describe("every line type has a stated treatment", () => {
  it("covers all six, enumerated from the schema rather than from a list written here", () => {
    // If a seventh type is added to `ESTIMATE_LINE_TYPES` and nobody decides
    // what it does to the money, this fails — which is the whole reason the
    // enumeration comes from the enum and not from a literal below.
    expect(Object.keys(LINE_TYPE_GROUP).sort()).toEqual([...ESTIMATE_LINE_TYPES].sort());
  });

  it("puts exactly `standard` and `allowance` in the base bid", () => {
    const base = ESTIMATE_LINE_TYPES.filter((type) => LINE_TYPE_GROUP[type] === "base");
    expect([...base].sort()).toEqual(["allowance", "standard"]);
  });

  it("marks exactly `note` as carrying no money", () => {
    const unpriced = ESTIMATE_LINE_TYPES.filter((type) => LINE_TYPE_GROUP[type] === "unpriced");
    expect(unpriced).toEqual(["note"]);
  });
});

// --- The line level -----------------------------------------------------------------

describe("a note carries no money at the line, not merely at the total", () => {
  const INPUT = { quantity: 10, unitCostCents: 5000, markupBps: 2000 } as const;

  it("prices a note at zero cost and zero customer price", () => {
    const note = computeLineAmounts({ ...INPUT, lineType: "note" });
    expect(note.costCents).toBe(0);
    expect(note.customerPriceCents).toBe(0);
  });

  it("prices the identical line at 50000 / 60000 under every OTHER type", () => {
    // The control for the case above: without it, "the note is zero" would
    // also pass on an implementation that returned zero for everything.
    for (const lineType of ESTIMATE_LINE_TYPES.filter((type) => type !== "note")) {
      const priced = computeLineAmounts({ ...INPUT, lineType });
      expect(priced.costCents, lineType).toBe(50_000);
      expect(priced.customerPriceCents, lineType).toBe(60_000);
    }
  });

  it("zeroes a note's labour cost and its material tax share too", () => {
    const note = computeLineAmounts({
      quantity: 10,
      unitCostCents: 5000,
      markupBps: 0,
      components: { materialCents: 3000, laborCents: 2000, equipmentCents: 0, subCents: 0, otherCents: 0 },
      laborHours: 4,
      lineType: "note",
    });
    expect(note.lineLaborCostCents).toBe(0);
    expect(note.materialPriceCents).toBe(0);
  });

  it("still returns exactly two keys when no line type is supplied at all", () => {
    // The neutral case, and the reason every existing caller is unaffected:
    // a `LineAmounts` built without a type is a `standard` line and carries
    // no `lineType` key to leak into a merge or an equality assertion.
    expect(computeLineAmounts(INPUT)).toEqual({ costCents: 50_000, customerPriceCents: 60_000 });
  });
});

// --- The estimate level -------------------------------------------------------------

/** A $1,000.00 line at a 30% markup: cost 100000, price 130000. */
function line(lineType: EstimateLineType, costCents = 100_000, priceCents = 130_000): LineAmounts {
  return { costCents, customerPriceCents: priceCents, lineType, laborHours: 5 };
}

describe("line-type totals treatment", () => {
  const STANDARD_ONLY = [line("standard")];
  const BASELINE = computeEstimateTotals(STANDARD_ONLY, 1000);

  it("the baseline this whole block is measured against", () => {
    // Hand-derived so nothing below compares the code to itself: one line,
    // cost 100000, price 130000, tax 10% of 130000 = 13000, total 143000.
    expect(BASELINE.totalCostCents).toBe(100_000);
    expect(BASELINE.subtotalCents).toBe(130_000);
    expect(BASELINE.taxBaseCents).toBe(130_000);
    expect(BASELINE.taxCents).toBe(13_000);
    expect(BASELINE.totalCents).toBe(143_000);
    expect(BASELINE.totalLaborHours).toBe(5);
  });

  it("a `unit_price` line changes NO total — it bills at actual", () => {
    const totals = computeEstimateTotals([...STANDARD_ONLY, line("unit_price")], 1000);
    expect(totals.subtotalCents).toBe(130_000);
    expect(totals.totalCostCents).toBe(100_000);
    expect(totals.taxBaseCents).toBe(130_000);
    expect(totals.taxCents).toBe(13_000);
    expect(totals.totalCents).toBe(143_000);
    // Its own hours are out of the overhead basis as well — the GC's crew
    // hours on work that has not been quantified are not this bid's hours.
    expect(totals.totalLaborHours).toBe(5);
    // But it IS priced, and reported where a schedule can print it.
    expect(totals.unitPriceTotalCents).toBe(130_000);
    expect(totals.linePriceCents).toEqual([130_000, 130_000]);
  });

  it("an `allowance` changes the total by EXACTLY its own amount", () => {
    // The distinction that matters: an allowance is a dollar figure the sub
    // carries IN the base bid; a unit price is a rate that is not.
    const allowance = line("allowance", 40_000, 52_000);
    const totals = computeEstimateTotals([...STANDARD_ONLY, allowance], 1000);
    expect(totals.subtotalCents).toBe(130_000 + 52_000);
    expect(totals.totalCostCents).toBe(100_000 + 40_000);
    expect(totals.taxBaseCents).toBe(182_000);
    expect(totals.taxCents).toBe(18_200);
    expect(totals.totalCents).toBe(200_200);
    expect(totals.totalLaborHours).toBe(10);
  });

  it("an `alternate` is PRICED but out of the base", () => {
    const totals = computeEstimateTotals([...STANDARD_ONLY, line("alternate", 40_000, 52_000)], 1000);
    // Nothing about the base bid moved...
    expect(totals.subtotalCents).toBe(130_000);
    expect(totals.totalCostCents).toBe(100_000);
    expect(totals.totalCents).toBe(143_000);
    // ...and the alternate still has a price, which is what a GC levels
    // against every other sub's alternate (FR-016, FR-024).
    expect(totals.alternateTotalCents).toBe(52_000);
    expect(totals.linePriceCents).toEqual([130_000, 52_000]);
  });

  it("an `optional` item is priced and out of the base, the same way", () => {
    const totals = computeEstimateTotals([...STANDARD_ONLY, line("optional", 40_000, 52_000)], 1000);
    expect(totals.subtotalCents).toBe(130_000);
    expect(totals.totalCents).toBe(143_000);
    expect(totals.optionalTotalCents).toBe(52_000);
  });

  it("a `note` carries nothing into any figure at all", () => {
    const totals = computeEstimateTotals([...STANDARD_ONLY, line("note", 40_000, 52_000)], 1000);
    expect(totals.subtotalCents).toBe(130_000);
    expect(totals.totalCostCents).toBe(100_000);
    expect(totals.taxBaseCents).toBe(130_000);
    expect(totals.totalCents).toBe(143_000);
    expect(totals.totalLaborHours).toBe(5);
    // Not in the alternate group, not in the optional group, not in the
    // unit-price schedule. Nowhere.
    expect(totals.alternateTotalCents).toBe(0);
    expect(totals.optionalTotalCents).toBe(0);
    expect(totals.unitPriceTotalCents).toBe(0);
    expect(totals.linePriceCents).toEqual([130_000, 0]);
  });

  it("all four excluded types at once leave the base bid exactly where it started", () => {
    // The composite case, because each of the four above could be satisfied
    // by an implementation that got one type right and the rest by accident.
    const totals = computeEstimateTotals(
      [
        ...STANDARD_ONLY,
        line("unit_price", 11_100, 14_430),
        line("alternate", 22_200, 28_860),
        line("optional", 33_300, 43_290),
        line("note", 44_400, 57_720),
      ],
      1000,
    );
    expect({
      subtotalCents: totals.subtotalCents,
      totalCostCents: totals.totalCostCents,
      taxBaseCents: totals.taxBaseCents,
      taxCents: totals.taxCents,
      totalCents: totals.totalCents,
      totalLaborHours: totals.totalLaborHours,
    }).toEqual({
      subtotalCents: 130_000,
      totalCostCents: 100_000,
      taxBaseCents: 130_000,
      taxCents: 13_000,
      totalCents: 143_000,
      totalLaborHours: 5,
    });
    expect(totals.unitPriceTotalCents).toBe(14_430);
    expect(totals.alternateTotalCents).toBe(28_860);
    expect(totals.optionalTotalCents).toBe(43_290);
  });

  it("an estimate of nothing but notes has no money in it", () => {
    const totals = computeEstimateTotals([line("note"), line("note")], 1000);
    expect(totals.subtotalCents).toBe(0);
    expect(totals.totalCents).toBe(0);
    expect(totals.marginBps).toBe(0);
    expect(totals.linePriceCents).toEqual([0, 0]);
  });
});

// --- Through the database, on the real column ----------------------------------------

let testDb: TestDb;
let session: Session;
let estimateId: string;
let lineIds: Record<EstimateLineType, string>;

beforeAll(async () => {
  testDb = await createTestDb();

  const companyId = await withoutTenant(async (tx) => {
    const [row] = await tx
      .insert(company)
      .values({ name: "Line Types Co", slug: "line-types-co", termsText: "Terms." })
      .returning({ id: company.id });
    return row!.id;
  }, testDb.db);

  const setup = await withCompany(
    companyId,
    async (tx) => {
      const [owner] = await tx
        .insert(appUser)
        .values({ companyId, email: "owner@line-types.test", name: "Owner", role: "owner_office" })
        .returning({ id: appUser.id });
      const [cust] = await tx
        .insert(customer)
        .values({ companyId, primaryName: "Types" })
        .returning({ id: customer.id });
      const [prop] = await tx
        .insert(property)
        .values({ companyId, customerId: cust!.id, addressLine1: "6 Type Way", city: "Austin", state: "TX", zip: "78745" })
        .returning({ id: property.id });
      const [est] = await tx
        .insert(estimate)
        .values({ companyId, propertyId: prop!.id, createdBy: owner!.id, jobType: "replacement", taxRateBps: 1000 })
        .returning({ id: estimate.id });

      // One line per type, all identical apart from the type, so any
      // difference in the totals is attributable to the column and nothing
      // else. Cost 100000, price 130000 each.
      const inserted = await tx
        .insert(estimateLine)
        .values(
          ESTIMATE_LINE_TYPES.map((lineType, index) => ({
            companyId,
            estimateId: est!.id,
            position: index + 1,
            description: `A ${lineType} line`,
            quantity: 10,
            baseQuantity: 10,
            unit: "ea",
            unitCostCents: 10_000,
            markupBps: 3000,
            otherCostCents: 10_000,
            costUnclassified: true,
            laborHours: 5,
            lineType,
            source: "manual" as const,
            reviewState: "accepted" as const,
            updatedBy: owner!.id,
          })),
        )
        .returning({ id: estimateLine.id, lineType: estimateLine.lineType });

      return {
        session: { userId: owner!.id, companyId, role: "owner_office" } satisfies Session,
        estimateId: est!.id,
        lineIds: Object.fromEntries(inserted.map((row) => [row.lineType, row.id])) as Record<EstimateLineType, string>,
      };
    },
    testDb.db,
  );

  session = setup.session;
  estimateId = setup.estimateId;
  lineIds = setup.lineIds;
});

afterAll(async () => {
  await testDb.close();
});

describe("the column reaches the money, not just the type", () => {
  it("prices only the standard and allowance lines into the base bid", async () => {
    const totals = await recomputeEstimateTotals(session, estimateId, testDb.db);
    // Two base lines (standard, allowance) at cost 100000 / price 130000.
    expect(totals.totalCostCents).toBe(200_000);
    expect(totals.subtotalCents).toBe(260_000);
    expect(totals.taxBaseCents).toBe(260_000);
    expect(totals.taxCents).toBe(26_000);
    expect(totals.totalCents).toBe(286_000);
    // Two base lines at 5 h each; the other four contribute nothing.
    expect(totals.totalLaborHours).toBe(10);
    expect(totals.alternateTotalCents).toBe(130_000);
    expect(totals.optionalTotalCents).toBe(130_000);
    expect(totals.unitPriceTotalCents).toBe(130_000);
    // Six rows are still on the estimate; `lineCount` counts what is not
    // rejected, which is a different question from what is in the base bid.
    expect(totals.lineCount).toBe(6);
  });

  it("HEAD's answer would have been 780000, and that is the defect this closes", async () => {
    // Six identical lines at 130000 each is what the shipped engine summed:
    // 780000 subtotal, 600000 cost, 858000 total, 30 labour hours. Stated as
    // an explicit `not.toBe` because the number is the historical bug and a
    // reader deserves to see it named rather than inferred from an absence.
    const totals = await recomputeEstimateTotals(session, estimateId, testDb.db);
    expect(totals.subtotalCents).not.toBe(780_000);
    expect(totals.totalCostCents).not.toBe(600_000);
    expect(totals.totalLaborHours).not.toBe(30);
  });

  it("the builder's read path gives every line the price its type earns it", async () => {
    const read = await getWithLines(session, estimateId, testDb.db);
    const byId = new Map(read!.lines.map((row) => [row.id, row]));

    // A note is drawn with no money against it...
    expect(byId.get(lineIds.note)).toMatchObject({ costCents: 0, customerPriceCents: 0, allocatedPriceCents: 0 });
    // ...while the four priced types each carry their own 130000, whether or
    // not they are in the base bid.
    for (const lineType of ["standard", "allowance", "alternate", "optional", "unit_price"] as const) {
      expect(byId.get(lineIds[lineType]), lineType).toMatchObject({
        customerPriceCents: 130_000,
        allocatedPriceCents: 130_000,
      });
    }
    // And the read path's totals are the writer's totals, field for field —
    // the agreement `call-site-agreement.test.ts` guards in general, asserted
    // here for the specific thing this file changed.
    expect(read!.totals).toEqual(await recomputeEstimateTotals(session, estimateId, testDb.db));
  });

  it("changing one line's type moves the total by exactly that line's price", async () => {
    // The end-to-end statement of FR-015: the type is not decoration, it is
    // what decides inclusion, and flipping it is a money event.
    const before = await recomputeEstimateTotals(session, estimateId, testDb.db);
    await withCompany(
      session.companyId,
      (tx) => tx.update(estimateLine).set({ lineType: "standard" }).where(eq(estimateLine.id, lineIds.alternate)),
      testDb.db,
    );
    const after = await recomputeEstimateTotals(session, estimateId, testDb.db);
    expect(after.subtotalCents - before.subtotalCents).toBe(130_000);
    expect(after.alternateTotalCents).toBe(0);
    // Put back, so this case does not depend on running last.
    await withCompany(
      session.companyId,
      (tx) => tx.update(estimateLine).set({ lineType: "alternate" }).where(eq(estimateLine.id, lineIds.alternate)),
      testDb.db,
    );
  });
});
