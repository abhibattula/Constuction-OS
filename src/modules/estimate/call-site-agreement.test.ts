/**
 * EVERY PATH THAT PRICES THE SAME ESTIMATE MUST AGREE.
 *
 * `estimate_line` rows are turned into money in four places — enumerated by
 * grepping `lineAmountsFromRow` and `computeEstimateTotals` outside the
 * tests, never from a list somebody wrote down:
 *
 *   1. `recomputeEstimateTotalsInTx` — every mutation (add/update/delete a
 *      line, insert an assembly) returns totals from here;
 *   2. `getWithLines` — the builder page's read path, which recomputes from
 *      the rows it already has rather than re-querying;
 *   3. `priceOptions` — the server-side pricing authority that decides what
 *      a proposal option costs, i.e. the number a homeowner signs;
 *   4. `getProposalBuilderData` — the proposal builder's own line list, the
 *      price printed beside every line in the line-by-tier matrix. It was
 *      three until Group F; this one is the reader that would have been
 *      missed, and the last block in this file is what covers it.
 *
 * They were three separate calls to `computeLineAmounts`, and T013 taught
 * only the first one to read cost components. The other two went on dropping
 * the row's components, labour hours and taxable flag on the floor. Nothing
 * read the affected fields yet, which is the only reason it was not already
 * a wrong number on a contract — on a labour-bearing line,
 * `recomputeEstimateTotals(...).totalLaborCostCents` was 132,000 while
 * `getWithLines(...).totals.totalLaborCostCents` was 0, for the same
 * estimate, from the same module.
 *
 * Two individually-correct halves with no test across the seam is the shape
 * every Critical in feature 001 took. All three now route through
 * `lineAmountsFromRow`, and this file is the test that says so — it fails if
 * a future call site starts computing money its own way again.
 *
 * The fixture is chosen so the three CAN disagree: an attributed
 * labour-bearing line, an unattributed legacy line with no split, a
 * non-taxable line, a rejected line that must be excluded everywhere, and a
 * non-zero tax rate. Every one of those is a field a projected-down
 * `LineAmounts` would silently lose.
 */
import { and, eq, ne } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { withCompany, withoutTenant } from "@/db";
import { company } from "@/db/schema/company";
import { customer } from "@/db/schema/customer";
import { estimate, estimateLine } from "@/db/schema/estimate";
import { measurementReport } from "@/db/schema/measurement";
import { assembly, assemblyItem, costComponentsForKind, priceBookItem } from "@/db/schema/pricebook";
import { property } from "@/db/schema/property";
import { appUser } from "@/db/schema/user";
import type { Session } from "@/lib/auth";
import { createProposal, getProposalBuilderData } from "@/modules/proposal";
import { createTestDb, type TestDb } from "@/test/db";
import { addLine, approve, getWithLines, insertAssembly, newRevision, updateLine } from "./index";
import { recomputeEstimateTotals } from "./totals";

/** The invariant the enforce migration will make a CHECK. */
function componentSum(row: {
  materialCostCents: number;
  laborCostCents: number;
  equipmentCostCents: number;
  subCostCents: number;
  otherCostCents: number;
}): number {
  return row.materialCostCents + row.laborCostCents + row.equipmentCostCents + row.subCostCents + row.otherCostCents;
}

let testDb: TestDb;
let session: Session;
let estimateId: string;
let draftEstimateId: string;
let assemblyEstimateId: string;
let revisionEstimateId: string;
let assemblyId: string;
let laborItemId: string;
let materialItemId: string;
let lineIds: { crewPriced: string; unattributed: string; nonTaxable: string; rejected: string };

beforeAll(async () => {
  testDb = await createTestDb();

  const companyId = await withoutTenant(async (tx) => {
    const [row] = await tx
      .insert(company)
      .values({ name: "Call Site Agreement Co", slug: "call-site-agreement-co", termsText: "Terms." })
      .returning({ id: company.id });
    return row!.id;
  }, testDb.db);

  const setup = await withCompany(
    companyId,
    async (tx) => {
      const [owner] = await tx
        .insert(appUser)
        .values({ companyId, email: "owner@call-site.test", name: "Owner", role: "owner_office" })
        .returning({ id: appUser.id });
      const [cust] = await tx.insert(customer).values({ companyId, primaryName: "Agreement" }).returning({ id: customer.id });
      const [prop] = await tx
        .insert(property)
        .values({ companyId, customerId: cust!.id, addressLine1: "1 Agreement Way", city: "Austin", state: "TX", zip: "78745" })
        .returning({ id: property.id });
      const [est] = await tx
        .insert(estimate)
        .values({
          companyId,
          propertyId: prop!.id,
          createdBy: owner!.id,
          jobType: "replacement",
          revision: 1,
          status: "approved",
          taxRateBps: 825,
        })
        .returning({ id: estimate.id });

      const inserted = await tx
        .insert(estimateLine)
        .values([
          {
            companyId,
            estimateId: est!.id,
            position: 1,
            description: "Crew-priced install",
            quantity: 22,
            baseQuantity: 22,
            unit: "sq",
            unitCostCents: 10_000,
            markupBps: 2000,
            materialCostCents: 4000,
            laborCostCents: 6000,
            laborHours: 27.5,
            source: "manual" as const,
            reviewState: "accepted" as const,
            updatedBy: owner!.id,
          },
          {
            // A cost nobody took apart. It used to be spelled here as five
            // zero components against a non-zero unit cost — the shape a
            // pre-attribution writer left behind — and migration 0048's CHECK
            // makes that unstorable by any writer, which is what the
            // constraint is for. The property under test is unchanged: a line
            // whose cost was never attributed must price identically down
            // every call site and contribute nothing to the labour
            // aggregates.
            companyId,
            estimateId: est!.id,
            position: 2,
            description: "Total, never taken apart",
            quantity: 1,
            baseQuantity: 1,
            unit: "ea",
            unitCostCents: 420_000,
            otherCostCents: 420_000,
            costUnclassified: true,
            markupBps: 0,
            source: "manual" as const,
            reviewState: "accepted" as const,
            updatedBy: owner!.id,
          },
          {
            companyId,
            estimateId: est!.id,
            position: 3,
            description: "Permit (not taxable)",
            quantity: 1,
            baseQuantity: 1,
            unit: "ea",
            unitCostCents: 15_000,
            markupBps: 0,
            otherCostCents: 15_000,
            costUnclassified: true,
            taxable: false,
            source: "manual" as const,
            reviewState: "accepted" as const,
            updatedBy: owner!.id,
          },
          {
            companyId,
            estimateId: est!.id,
            position: 4,
            description: "Rejected upsell",
            quantity: 10,
            baseQuantity: 10,
            unit: "ea",
            unitCostCents: 100_000,
            markupBps: 5000,
            otherCostCents: 100_000,
            costUnclassified: true,
            source: "manual" as const,
            reviewState: "rejected" as const,
            updatedBy: owner!.id,
          },
        ])
        .returning({ id: estimateLine.id, position: estimateLine.position });

      // --- Fixtures for the writer cases below ---------------------------
      const [draftEst] = await tx
        .insert(estimate)
        .values({ companyId, propertyId: prop!.id, createdBy: owner!.id, jobType: "replacement", revision: 1, taxRateBps: 0 })
        .returning({ id: estimate.id });

      const [mr] = await tx
        .insert(measurementReport)
        .values({ companyId, propertyId: prop!.id, provenance: "manual", status: "complete", squares: 20, enteredBy: owner!.id })
        .returning({ id: measurementReport.id });
      const makeAssemblyEstimate = async (): Promise<string> => {
        const [est] = await tx
          .insert(estimate)
          .values({
            companyId,
            propertyId: prop!.id,
            createdBy: owner!.id,
            jobType: "replacement",
            revision: 1,
            taxRateBps: 0,
            measurementReportId: mr!.id,
          })
          .returning({ id: estimate.id });
        return est!.id;
      };
      const assemblyEstId = await makeAssemblyEstimate();
      // A SECOND, IDENTICAL estimate for the revision case. It used to reuse
      // the one above, which meant `approve()` in that test mutated a
      // fixture the `insertAssembly` test asserts on — the tests only agreed
      // because they happen to be declared in the order that hides it. A
      // guard whose result depends on its neighbours is not a guard; forcing
      // vitest's `--sequence.shuffle` made it fail, which is how this was
      // found.
      const revisionEstId = await makeAssemblyEstimate();

      const [laborItem] = await tx
        .insert(priceBookItem)
        .values({
          companyId,
          kind: "labor",
          name: "Assembly Labor",
          unit: "sq",
          unitCostCents: 6000,
          ...costComponentsForKind("labor", 6000),
          origin: "manual",
        })
        .returning({ id: priceBookItem.id });
      const [materialItem] = await tx
        .insert(priceBookItem)
        .values({
          companyId,
          kind: "material",
          name: "Assembly Material",
          unit: "bundle",
          unitCostCents: 3500,
          ...costComponentsForKind("material", 3500),
          origin: "manual",
        })
        .returning({ id: priceBookItem.id });
      const [asm] = await tx
        .insert(assembly)
        .values({ companyId, name: "Agreement Assembly", jobType: "replacement" })
        .returning({ id: assembly.id });
      await tx.insert(assemblyItem).values([
        // `position` is explicit: `assembly_item_assembly_position_unique`
        // (migration 0044) refuses a second row at the column default, which
        // is the point of it — a fixture that omits it is the same forgetful
        // writer the index exists to catch.
        { companyId, assemblyId: asm!.id, priceBookItemId: laborItem!.id, quantityFormula: "squares", position: 1 },
        { companyId, assemblyId: asm!.id, priceBookItemId: materialItem!.id, quantityFormula: "squares * 3", position: 2 },
      ]);

      const byPosition = new Map(inserted.map((row) => [row.position, row.id]));
      return {
        session: { userId: owner!.id, companyId, role: "owner_office" } satisfies Session,
        estimateId: est!.id,
        draftEstimateId: draftEst!.id,
        assemblyEstimateId: assemblyEstId,
        revisionEstimateId: revisionEstId,
        assemblyId: asm!.id,
        laborItemId: laborItem!.id,
        materialItemId: materialItem!.id,
        lineIds: {
          crewPriced: byPosition.get(1)!,
          unattributed: byPosition.get(2)!,
          nonTaxable: byPosition.get(3)!,
          rejected: byPosition.get(4)!,
        },
      };
    },
    testDb.db,
  );

  session = setup.session;
  estimateId = setup.estimateId;
  draftEstimateId = setup.draftEstimateId;
  assemblyEstimateId = setup.assemblyEstimateId;
  revisionEstimateId = setup.revisionEstimateId;
  assemblyId = setup.assemblyId;
  laborItemId = setup.laborItemId;
  materialItemId = setup.materialItemId;
  lineIds = setup.lineIds;
});

afterAll(async () => {
  await testDb.close();
});

describe("every path that prices an estimate produces the same numbers", () => {
  it("getWithLines' totals equal recomputeEstimateTotals', field for field", async () => {
    const recomputed = await recomputeEstimateTotals(session, estimateId, testDb.db);
    const read = await getWithLines(session, estimateId, testDb.db);
    expect(read).not.toBeNull();
    expect(read!.totals).toEqual(recomputed);
  });

  it("and the fixture actually exercises the fields a projection would lose", async () => {
    // Without this, the agreement above could hold trivially — two paths
    // agreeing that everything is zero proves nothing.
    const totals = await recomputeEstimateTotals(session, estimateId, testDb.db);
    // 22 x 6000 labour cents
    expect(totals.totalLaborCostCents).toBe(132_000);
    expect(totals.totalLaborHours).toBe(27.5);
    // The non-taxable permit is in the subtotal and out of the tax base;
    // the rejected line is out of both.
    expect(totals.subtotalCents).toBe(264_000 + 420_000 + 15_000);
    expect(totals.taxBaseCents).toBe(264_000 + 420_000);
    expect(totals.taxCents).toBe(Math.round((684_000 * 825) / 10_000));
  });

  it("each line's own amounts on the read path match the pure math over the same row", async () => {
    const read = await getWithLines(session, estimateId, testDb.db);
    const byId = new Map(read!.lines.map((line) => [line.id, line]));

    // The attributed line carries its labour share; the unsplit one carries
    // none rather than an invented figure.
    // `laborCostCents` is the row's PER-UNIT component (6000); the line's
    // labour cost is `lineLaborCostCents` (22 x 6000). Both survive the
    // merge, which is the whole reason the computed field is named in full.
    expect(byId.get(lineIds.crewPriced)).toMatchObject({
      costCents: 220_000,
      laborCostCents: 6000,
      lineLaborCostCents: 132_000,
      laborHours: 27.5,
    });
    // ZERO, NOT ABSENT, and the difference is the enforce migration. This
    // used to be `undefined`, because a row whose components did not sum was
    // passed to the money math WITHOUT them (`lineAmountsFromRow`'s tolerance
    // branch) and the labour field was therefore never produced. Migration
    // 0048 makes that row unstorable: an unattributed cost now sits wholly in
    // `other`, which is a real split, so the labour share is computed and it
    // is genuinely 0. The claim the case makes is unchanged — a line nobody
    // attributed reports no labour rather than an invented figure.
    expect(byId.get(lineIds.unattributed)!.lineLaborCostCents).toBe(0);
    expect(byId.get(lineIds.nonTaxable)).toMatchObject({ taxable: false, materialPriceCents: 0 });
    // A rejected line still renders (struck through in the builder) and
    // still contributes nothing.
    expect(byId.get(lineIds.rejected)).toBeDefined();
    expect(read!.totals.lineCount).toBe(3);
  });

  it("a proposal option priced over every counted line matches the estimate's own total", async () => {
    const created = await createProposal(
      session,
      estimateId,
      {
        options: [
          {
            tier: "good",
            title: "Good",
            includedLineIds: [lineIds.crewPriced, lineIds.unattributed, lineIds.nonTaxable],
            upgradeLineIds: [],
          },
        ],
        paymentSchedule: [{ label: "Due", percentBps: 10_000 }],
      },
      testDb.db,
    );

    const recomputed = await recomputeEstimateTotals(session, estimateId, testDb.db);
    const builder = await getProposalBuilderData(session, created.id, testDb.db);
    // `priceOptions` runs the same totals engine over the option's own
    // lines. With every counted line included, its total IS the estimate's —
    // which only holds if both paths agree about the non-taxable line.
    expect(builder!.options[0]!.totalPriceCents).toBe(recomputed.totalCents);
  });
});

/**
 * THE SAME SEAM, UNDER COST-PLUS AND WITH LINE TYPES (Group F).
 *
 * Everything above runs on a `line_markup` estimate whose lines are all
 * `standard`, which is every estimate that existed before this group. Two
 * things changed underneath it, and each gives the three readers a fresh way
 * to disagree:
 *
 *   1. LINE TYPE decides whether a line is in the base bid at all. A reader
 *      that has not been told about the partition prices an `alternate` into
 *      the base and charges the customer for a `note`.
 *   2. UNDER `cost_plus` a line's price is no longer its own arithmetic. Its
 *      `customerPriceCents` is bare cost; what it actually costs the customer
 *      is its share of an allocated subtotal (contracts/api.md §1 step 18).
 *      A reader that goes on printing `customerPriceCents` shows a number
 *      that is not on the bid — silently, and in the customer's favour.
 *
 * So this block enumerates the readers FROM THE CODE — `grep
 * lineAmountsFromRow`/`computeEstimateTotals` finds four call sites outside
 * the tests: `recomputeEstimateTotalsInTx`, `getWithLines`, `priceOptions`
 * and `getProposalBuilderData` — and drives every one of them over the same
 * cost-plus estimate. "One WRITER was missed" has been the finding three
 * times on this feature; the fourth of those readers is the one that would
 * have been missed here.
 */
describe("every reader agrees about a cost-plus estimate with real line types", () => {
  let costPlusEstimateId: string;
  let costPlusLineIds: { standard: string; rejected: string; alternate: string; note: string; unitPrice: string };

  beforeAll(async () => {
    const setup = await withCompany(
      session.companyId,
      async (tx) => {
        const [source] = await tx
          .select({ propertyId: estimate.propertyId })
          .from(estimate)
          .where(eq(estimate.id, estimateId))
          .limit(1);
        const [est] = await tx
          .insert(estimate)
          .values({
            companyId: session.companyId,
            propertyId: source!.propertyId,
            createdBy: session.userId,
            jobType: "replacement",
            revision: 1,
            status: "approved",
            taxRateBps: 825,
            // Cost-plus, with all three burdens non-zero so a reader that
            // dropped the context would produce a visibly different number
            // rather than the same one by luck.
            pricingMode: "cost_plus",
            overheadMethod: "per_labor_hour",
            overheadRateCentsPerHour: 9550,
            contingencyBps: 500,
            profitMethod: "margin",
            profitBps: 1500,
          })
          .returning({ id: estimate.id });

        const inserted = await tx
          .insert(estimateLine)
          .values([
            {
              companyId: session.companyId,
              estimateId: est!.id,
              position: 1,
              description: "Base install",
              quantity: 17,
              baseQuantity: 17,
              unit: "sq",
              unitCostCents: 9_133,
              markupBps: 0,
              materialCostCents: 4_133,
              laborCostCents: 5_000,
              laborHours: 21.5,
              lineType: "standard" as const,
              source: "manual" as const,
              reviewState: "accepted" as const,
              updatedBy: session.userId,
            },
            {
              // REJECTED, AND DELIBERATELY NOT LAST. `getWithLines` computes
              // the allocation over the NON-rejected lines and then has to put
              // each share back on the right row; a rejected line sitting in
              // the middle is what makes an index-aligned scatter visibly
              // wrong instead of accidentally right.
              companyId: session.companyId,
              estimateId: est!.id,
              position: 2,
              description: "Rejected: copper valley upgrade",
              quantity: 3,
              baseQuantity: 3,
              unit: "ea",
              unitCostCents: 77_777,
              markupBps: 0,
              otherCostCents: 77_777,
              costUnclassified: true,
              laborHours: 12,
              lineType: "standard" as const,
              source: "manual" as const,
              reviewState: "rejected" as const,
              updatedBy: session.userId,
            },
            {
              companyId: session.companyId,
              estimateId: est!.id,
              position: 3,
              description: "Base tear-off",
              quantity: 17,
              baseQuantity: 17,
              unit: "sq",
              unitCostCents: 3_777,
              markupBps: 0,
              otherCostCents: 3_777,
              costUnclassified: true,
              laborHours: 6.25,
              lineType: "standard" as const,
              source: "manual" as const,
              reviewState: "accepted" as const,
              updatedBy: session.userId,
            },
            {
              companyId: session.companyId,
              estimateId: est!.id,
              position: 4,
              description: "ALTERNATE: synthetic underlayment",
              quantity: 17,
              baseQuantity: 17,
              unit: "sq",
              unitCostCents: 1_111,
              markupBps: 0,
              otherCostCents: 1_111,
              costUnclassified: true,
              laborHours: 2,
              lineType: "alternate" as const,
              source: "manual" as const,
              reviewState: "accepted" as const,
              updatedBy: session.userId,
            },
            {
              companyId: session.companyId,
              estimateId: est!.id,
              position: 5,
              description: "UNIT PRICE: decking replacement per sheet",
              quantity: 10,
              baseQuantity: 10,
              unit: "sheet",
              unitCostCents: 8_800,
              markupBps: 0,
              otherCostCents: 8_800,
              costUnclassified: true,
              laborHours: 4,
              lineType: "unit_price" as const,
              source: "manual" as const,
              reviewState: "accepted" as const,
              updatedBy: session.userId,
            },
            {
              companyId: session.companyId,
              estimateId: est!.id,
              position: 6,
              description: "NOTE: staging area is the north driveway",
              quantity: 1,
              baseQuantity: 1,
              unit: "ea",
              // A real unit cost on a note, deliberately: the row can carry
              // one (a line is often retyped as a note) and it must still
              // contribute nothing.
              unitCostCents: 50_000,
              markupBps: 0,
              otherCostCents: 50_000,
              costUnclassified: true,
              laborHours: 9,
              lineType: "note" as const,
              source: "manual" as const,
              reviewState: "accepted" as const,
              updatedBy: session.userId,
            },
          ])
          .returning({ id: estimateLine.id, position: estimateLine.position });

        const byPosition = new Map(inserted.map((row) => [row.position, row.id]));
        return {
          estimateId: est!.id,
          lineIds: {
            standard: byPosition.get(1)!,
            rejected: byPosition.get(2)!,
            alternate: byPosition.get(4)!,
            unitPrice: byPosition.get(5)!,
            note: byPosition.get(6)!,
          },
        };
      },
      testDb.db,
    );
    costPlusEstimateId = setup.estimateId;
    costPlusLineIds = setup.lineIds;
  });

  it("the fixture prices to the figures derived by hand, so the agreements below are not agreements about zero", () => {
    /**
     * Hand-derived, per contracts/api.md §1 steps 12-22. Base group only:
     * the two `standard` lines.
     *
     *   cost  install   round_half_up(17 x 9133)  = 155261
     *   cost  tear-off  round_half_up(17 x 3777)  =  64209
     *   12 direct                                  = 219470
     *   13 hours       21.5 + 6.25                 =  27.75
     *   14 contingency round_half_up(219470 x 500/10000)
     *                  = round_half_up(10973.5)    =  10974
     *   15 overhead    2775 centi-h x 9550 / 100
     *                  = 26501250/100 = 265012.5   = 265013
     *   16 burdened    219470 + 10974 + 265013     = 495457
     *   17 profit      margin 1500 bps:
     *                  round_half_up(495457 x 1500 / 8500)
     *                  = round_half_up(87433.588..)=  87434
     *      subtotal    495457 + 87434              = 582891
     *   18 allocation  155261 : 64209 of 582891
     *                  floor(582891 x 155261/219470) = 412358 (rem  29 291)
     *                  floor(582891 x  64209/219470) = 170532 (rem 190 179)
     *                  floors 582890, one cent to the larger remainder
     *                  -> 412358 / 170533
     *   19 tax_base    582891   (both base lines taxable, full subtotal)
     *   20 tax         round_half_up(582891 x 825/10000)
     *                  = round_half_up(48088.5075) =  48089
     *   21 total       582891 + 48089              = 630980
     *   22 gross       582891 - 219470             = 363421
     *                  = 10974 + 265013 + 87434    ok
     */
    return recomputeEstimateTotals(session, costPlusEstimateId, testDb.db).then((totals) => {
      expect(totals.totalCostCents).toBe(219_470);
      expect(totals.totalLaborHours).toBe(27.75);
      expect(totals.contingencyCents).toBe(10_974);
      expect(totals.overheadCents).toBe(265_013);
      expect(totals.burdenedCostCents).toBe(495_457);
      expect(totals.profitCents).toBe(87_434);
      expect(totals.subtotalCents).toBe(582_891);
      expect(totals.taxCents).toBe(48_089);
      expect(totals.totalCents).toBe(630_980);
      expect(totals.grossProfitCents).toBe(363_421);
      // 22 margin_bps  round_half_up(363421 x 10000/582891)   =   6235
      //
      // AND NOT 1500, WHICH IS THE POINT OF STATING IT. `gross_profit` is
      // `subtotal - direct_cost` (step 22), so on a cost-plus estimate it is
      // the contingency plus the overhead plus the profit — a contractor's
      // gross margin, out of which overhead is recovered. The 15% that was
      // asked for is the PROFIT against the subtotal, and that identity is
      // what a margin implementation satisfies and a markup one cannot:
      // round_half_up(87434 x 10000 / 582891) = 1500.
      expect(totals.marginBps).toBe(6235);
      expect(Math.round((totals.profitCents * 10_000) / totals.subtotalCents)).toBe(1500);
      // The excluded types are priced, each as its own small bid, and are
      // part of no total above.
      expect(totals.alternateTotalCents).toBeGreaterThan(0);
      expect(totals.unitPriceTotalCents).toBeGreaterThan(0);
    });
  });

  it("getWithLines' totals equal recomputeEstimateTotals', field for field — allocation included", async () => {
    const recomputed = await recomputeEstimateTotals(session, costPlusEstimateId, testDb.db);
    const read = await getWithLines(session, costPlusEstimateId, testDb.db);
    expect(read!.totals).toEqual(recomputed);
    // `linePriceCents` is an ARRAY on the totals object, so `toEqual` above
    // already compares it — which is the point of putting it there rather
    // than returning it beside them.
    expect(read!.totals.linePriceCents).toEqual(recomputed.linePriceCents);
  });

  it("each line's allocated price on the read path is its share of the subtotal, not its own markup arithmetic", async () => {
    const read = await getWithLines(session, costPlusEstimateId, testDb.db);
    const byId = new Map(read!.lines.map((line) => [line.id, line]));

    // The base install line: cost 155261, allocated 412358. Its own
    // `customerPriceCents` is BARE COST, because a cost-plus line's markup is
    // zero — so a reader that printed that field would under-charge by
    // $2,570.97 on this one line.
    expect(byId.get(costPlusLineIds.standard)).toMatchObject({
      costCents: 155_261,
      customerPriceCents: 155_261,
      allocatedPriceCents: 412_358,
    });
    // The note carries nothing anywhere.
    expect(byId.get(costPlusLineIds.note)).toMatchObject({
      costCents: 0,
      customerPriceCents: 0,
      allocatedPriceCents: 0,
    });
    // The REJECTED line is still drawn (the builder strikes it through) and
    // carries no share of the bid. It sits at position 2, between the two
    // lines that DO carry a share, so an allocation scattered back by array
    // index rather than by id would hand this row the tear-off's money and
    // the tear-off nothing.
    expect(byId.get(costPlusLineIds.rejected)).toMatchObject({ allocatedPriceCents: 0 });
    expect(byId.get(costPlusLineIds.rejected)!.costCents).toBe(233_331);
    // The two base lines' allocations sum to the subtotal EXACTLY.
    const baseSum = read!.lines
      .filter((line) => line.lineType === "standard")
      .reduce((sum, line) => sum + line.allocatedPriceCents, 0);
    expect(baseSum).toBe(read!.totals.subtotalCents);
  });

  it("a proposal option over the base lines matches the estimate's own total", async () => {
    const created = await createProposal(
      session,
      costPlusEstimateId,
      {
        options: [
          {
            tier: "good",
            title: "Base bid",
            includedLineIds: await baseLineIdsFor(costPlusEstimateId),
            upgradeLineIds: [],
          },
        ],
        paymentSchedule: [{ label: "Due", percentBps: 10_000 }],
      },
      testDb.db,
    );

    const recomputed = await recomputeEstimateTotals(session, costPlusEstimateId, testDb.db);
    const builder = await getProposalBuilderData(session, created.id, testDb.db);
    // `priceOptions` runs the same engine over the option's own lines with
    // the ESTIMATE's pricing context. Handing it the default context instead
    // would price this option at bare cost — $3,634.21 of contingency,
    // overhead and profit missing from a number a homeowner signs.
    expect(builder!.options[0]!.totalPriceCents).toBe(recomputed.totalCents);
  });

  it("the proposal BUILDER's matrix prints a figure that does not change with the tier a line is put in", async () => {
    // THE FOURTH READER, revisited (fix round 2, H-1). It used to read
    // `lineAmountsFromRow(line).customerPriceCents` — bare cost printed as a
    // price. Round 1 made it `linePriceCents`, the line's share of the WHOLE
    // estimate's subtotal. That is a real number, and it is this line's price
    // in a bid nobody is being offered: a tier is priced over its own lines,
    // so under `cost_plus` the same line is worth different money in Good
    // than in Better, and a line can be in both.
    //
    // So the matrix prints the line's COST here, which is the same figure
    // whichever tier holds it, and `lineFigure` says so on the page.
    const created = await createProposal(
      session,
      costPlusEstimateId,
      {
        options: [
          { tier: "better", title: "Base bid", includedLineIds: [costPlusLineIds.standard], upgradeLineIds: [] },
        ],
        paymentSchedule: [{ label: "Due", percentBps: 10_000 }],
      },
      testDb.db,
    );
    const builder = await getProposalBuilderData(session, created.id, testDb.db);
    const byId = new Map(builder!.lines.map((line) => [line.id, line]));

    expect(builder!.lineFigure).toBe("cost");
    // round_half_up(17 x 9133) = 155261, the fixture's own step-12 figure.
    expect(byId.get(costPlusLineIds.standard)!.figureCents).toBe(155_261);
    // NOT the whole estimate's allocation. Stated as a number rather than as
    // a comment: 412 358 is what this matrix printed beside a Good tier that
    // charged 469 104.
    expect(byId.get(costPlusLineIds.standard)!.figureCents).not.toBe(412_358);
    // A note carries no money anywhere — cost included.
    expect(byId.get(costPlusLineIds.note)!.figureCents).toBe(0);
    // The alternate keeps its own cost: 17 x 1111 = 18887.
    expect(byId.get(costPlusLineIds.alternate)!.figureCents).toBe(18_887);
    // ...and every figure is the same one the estimate's own read path holds
    // for that line, so the two surfaces still cannot drift apart.
    const read = await getWithLines(session, costPlusEstimateId, testDb.db);
    for (const line of builder!.lines) {
      const onEstimate = read!.lines.find((row) => row.id === line.id)!;
      expect(line.figureCents, line.description).toBe(onEstimate.costCents);
    }
  });

  it("a tier over a PROPER SUBSET of the base bid is priced for its own scope, and the matrix claims nothing that would add up to it", async () => {
    /**
     * H-1. Good/Better/Best is exactly a proper subset of the base bid, and
     * under `cost_plus` a subset does not take a proportional share of the
     * burden: `per_labor_hour` overhead follows the group's OWN hours, so
     * the same line carries different overhead in a one-line tier than in a
     * two-line one.
     *
     * GOOD — the install line alone, hand-derived per §1 steps 12-21:
     *   12 direct       155261
     *   13 hours        21.5
     *   14 contingency  round_half_up(155261 x 500/10000)
     *                   = round_half_up(7763.05)          =   7763
     *   15 overhead     2150 centi-h x 9550 / 100         = 205325
     *   16 burdened     155261 + 7763 + 205325            = 368349
     *   17 profit       margin 1500 bps:
     *                   round_half_up(368349 x 1500/8500) =  65003
     *      subtotal     368349 + 65003                    = 433352
     *   20 tax          round_half_up(433352 x 825/10000)
     *                   = round_half_up(35751.54)         =  35752
     *   21 total        433352 + 35752                    = 469104
     *
     * BEST — both base lines, which is the whole base bid: 630980, the
     * estimate's own total (the fixture's derivation at the top of this
     * block).
     *
     * The number that must never be printed as this line's price: the
     * estimate-wide allocation is 412 358, and 412 358 + its own 8.25% tax
     * (34 020) is 446 378 — $2.27 per hundred dollars of scope short of what
     * the Good tier actually charges.
     */
    const created = await createProposal(
      session,
      costPlusEstimateId,
      {
        options: [
          { tier: "good", title: "Install only", includedLineIds: [costPlusLineIds.standard], upgradeLineIds: [] },
          { tier: "best", title: "Base bid", includedLineIds: await baseLineIdsFor(costPlusEstimateId), upgradeLineIds: [] },
        ],
        paymentSchedule: [{ label: "Due", percentBps: 10_000 }],
      },
      testDb.db,
    );
    const builder = await getProposalBuilderData(session, created.id, testDb.db);
    const good = builder!.options.find((option) => option.tier === "good")!;
    const best = builder!.options.find((option) => option.tier === "best")!;

    expect(good.totalPriceCents).toBe(469_104);
    expect(best.totalPriceCents).toBe(630_980);
    // The whole base bid IS the estimate, so that one reconciles; the subset
    // is a different bid.
    const recomputed = await recomputeEstimateTotals(session, costPlusEstimateId, testDb.db);
    expect(best.totalPriceCents).toBe(recomputed.totalCents);
    expect(good.totalPriceCents).not.toBe(446_378);

    // And what the matrix prints for the lines in each tier adds up to that
    // tier's DIRECT COST — a column of costs, which is what the heading says
    // it is. 155 261 for Good; 155 261 + 64 209 = 219 470 for Best, the
    // fixture's step-12 direct cost.
    const figureSum = (option: { includedLineIds: string[] }): number =>
      builder!.lines
        .filter((line) => option.includedLineIds.includes(line.id))
        .reduce((sum, line) => sum + line.figureCents, 0);
    expect(figureSum(good)).toBe(155_261);
    expect(figureSum(best)).toBe(219_470);
  });

  it("refuses a tier that includes an alternate, naming the line — rather than pricing it at zero", async () => {
    // C1, on the cost-plus fixture: the alternate is priced (its own group's
    // small bid) and is part of no total the tier reports, so a tier holding
    // it would print its price in the matrix and charge nothing for it.
    await expect(
      createProposal(
        session,
        costPlusEstimateId,
        {
          options: [
            {
              tier: "good",
              title: "Base bid plus the alternate",
              includedLineIds: [costPlusLineIds.standard, costPlusLineIds.alternate],
              upgradeLineIds: [],
            },
          ],
          paymentSchedule: [{ label: "Due", percentBps: 10_000 }],
        },
        testDb.db,
      ),
    ).rejects.toThrow(/is an alternate .* cannot be part of a proposal option/s);

    // And the builder does not offer it in the first place: the line is
    // listed, with its own figure, and marked as one no tier may contain.
    const existing = await createProposal(
      session,
      costPlusEstimateId,
      {
        options: [
          { tier: "good", title: "Base bid", includedLineIds: [costPlusLineIds.standard], upgradeLineIds: [] },
        ],
        paymentSchedule: [{ label: "Due", percentBps: 10_000 }],
      },
      testDb.db,
    );
    const builder = await getProposalBuilderData(session, existing.id, testDb.db);
    const byId = new Map(builder!.lines.map((line) => [line.id, line]));
    expect(byId.get(costPlusLineIds.alternate)).toMatchObject({ eligibleForOption: false, lineType: "alternate" });
    expect(byId.get(costPlusLineIds.alternate)!.figureCents).toBeGreaterThan(0);
    expect(byId.get(costPlusLineIds.standard)).toMatchObject({ eligibleForOption: true });
  });
});

/** The `standard` line ids on an estimate — its base bid, which is what an option is priced over here. */
async function baseLineIdsFor(targetEstimateId: string): Promise<string[]> {
  const rows = await withCompany(
    session.companyId,
    (tx) =>
      tx
        .select({ id: estimateLine.id })
        .from(estimateLine)
        .where(
          and(
            eq(estimateLine.estimateId, targetEstimateId),
            eq(estimateLine.lineType, "standard"),
            // The fixture's rejected line is `standard` too — it has to be,
            // for the index-scatter case above to mean anything — and a
            // rejected line is not eligible for a proposal option.
            ne(estimateLine.reviewState, "rejected"),
          ),
        ),
    testDb.db,
  );
  return rows.map((row) => row.id);
}

/**
 * F1 — WHAT EACH WRITER LEAVES BEHIND.
 *
 * `cost_unclassified = false` is an assertion, not an absence: it says the
 * split was attributed, and per-labour-hour overhead and the builder's
 * uncategorised-cost panel both read it. Between migration 0038 and this
 * commit, every line the shipped writers created carried five zeros against
 * a non-zero unit cost AND that flag at `false` — an affirmative false
 * claim, which is the same distortion FR-038d exists to prevent arriving
 * from the writer side instead of the backfill side.
 *
 * So: every writer of `estimate_line` produces a row whose components sum,
 * and whose flag is true exactly when nothing attributed them. Asserted per
 * writer, because the enforce migration's job is now only to add a
 * constraint that is already satisfied.
 */
describe("every writer leaves a line whose components sum and whose flag is honest", () => {
  it("addLine attributes a supplied total to `other` and says it is unclassified", async () => {
    const { lineId } = await addLine(
      session,
      {
        estimateId: draftEstimateId,
        line: { description: "Typed total", quantity: 3, unit: "ea", unitCostCents: 12_345, markupBps: 0, source: "manual" },
      },
      testDb.db,
    );

    const [row] = await withCompany(
      session.companyId,
      (tx) => tx.select().from(estimateLine).where(eq(estimateLine.id, lineId)),
      testDb.db,
    );
    expect(row).toMatchObject({
      materialCostCents: 0,
      laborCostCents: 0,
      equipmentCostCents: 0,
      subCostCents: 0,
      otherCostCents: 12_345,
      costUnclassified: true,
      // A manually typed quantity IS the pre-waste quantity.
      baseQuantity: 3,
      wasteBps: 0,
    });
    expect(componentSum(row!)).toBe(row!.unitCostCents);
  });

  it("updateLine re-attributes when a human types over the cost, and moves base_quantity with the quantity", async () => {
    const { lineId } = await addLine(
      session,
      {
        estimateId: draftEstimateId,
        line: { description: "To be repriced", quantity: 1, unit: "ea", unitCostCents: 1000, markupBps: 0, source: "manual" },
      },
      testDb.db,
    );
    // Give it a split the way a catalog-sourced line would have one, so the
    // re-attribution has something real to overwrite.
    await withCompany(
      session.companyId,
      (tx) =>
        tx
          .update(estimateLine)
          .set({ materialCostCents: 1000, otherCostCents: 0, costUnclassified: false })
          .where(eq(estimateLine.id, lineId)),
      testDb.db,
    );

    await updateLine(session, { estimateLineId: lineId, patch: { unitCostCents: 4200, quantity: 7 } }, testDb.db);

    const [row] = await withCompany(
      session.companyId,
      (tx) => tx.select().from(estimateLine).where(eq(estimateLine.id, lineId)),
      testDb.db,
    );
    // The catalog's split is no longer the price being charged, so the honest
    // answer is `other`, flagged — not a stale material figure that no longer
    // adds up.
    expect(row).toMatchObject({
      materialCostCents: 0,
      otherCostCents: 4200,
      costUnclassified: true,
      baseQuantity: 7,
      wasteBps: 0,
    });
    expect(componentSum(row!)).toBe(row!.unitCostCents);
  });

  it("insertAssembly copies the catalog row's real split, records the item, and stays classified", async () => {
    const { insertedLineIds } = await insertAssembly(
      session,
      { estimateId: assemblyEstimateId, assemblyId },
      testDb.db,
    );
    expect(insertedLineIds.length).toBeGreaterThan(0);

    const rows = await withCompany(
      session.companyId,
      (tx) => tx.select().from(estimateLine).where(eq(estimateLine.estimateId, assemblyEstimateId)),
      testDb.db,
    );
    const labor = rows.find((r) => r.description === "Assembly Labor")!;
    const material = rows.find((r) => r.description === "Assembly Material")!;

    // The catalog HAS a split — copying it is right, and `other` +
    // unclassified would have been a lie in the other direction.
    expect(labor).toMatchObject({ laborCostCents: 6000, otherCostCents: 0, costUnclassified: false });
    expect(material).toMatchObject({ materialCostCents: 3500, otherCostCents: 0, costUnclassified: false });
    // F6: `source` records the ASSEMBLY, which cannot say which item a line
    // came from — the one shape 0038's backfill has to give up on. The
    // writer is holding the item, so it records it.
    expect(labor.priceBookItemId).toBe(laborItemId);
    expect(material.priceBookItemId).toBe(materialItemId);
    for (const row of rows) {
      expect(componentSum(row), row.description).toBe(row.unitCostCents);
      expect(row.baseQuantity, row.description).toBe(row.quantity);
    }
  });

  it("newRevision carries every attributed column across verbatim", async () => {
    // Builds and approves its OWN estimate rather than reusing the one the
    // `insertAssembly` case asserts on — `approve()` is a mutation, and a
    // test that mutates another test's fixture makes both of them depend on
    // declaration order.
    await insertAssembly(session, { estimateId: revisionEstimateId, assemblyId }, testDb.db);
    const rowsBefore = await withCompany(
      session.companyId,
      (tx) => tx.select().from(estimateLine).where(eq(estimateLine.estimateId, revisionEstimateId)).orderBy(estimateLine.position),
      testDb.db,
    );
    expect(rowsBefore.length).toBeGreaterThan(0);
    await approve(session, revisionEstimateId, testDb.db);
    const { id: revisionId } = await newRevision(session, revisionEstimateId, testDb.db);

    const rowsAfter = await withCompany(
      session.companyId,
      (tx) => tx.select().from(estimateLine).where(eq(estimateLine.estimateId, revisionId)).orderBy(estimateLine.position),
      testDb.db,
    );
    expect(rowsAfter).toHaveLength(rowsBefore.length);
    for (const [i, after] of rowsAfter.entries()) {
      const before = rowsBefore[i]!;
      // A revision is a COPY. Recomputing the attribution here would let it
      // quietly reclassify a cost a human had already split.
      expect({
        materialCostCents: after.materialCostCents,
        laborCostCents: after.laborCostCents,
        equipmentCostCents: after.equipmentCostCents,
        subCostCents: after.subCostCents,
        otherCostCents: after.otherCostCents,
        costUnclassified: after.costUnclassified,
        baseQuantity: after.baseQuantity,
        wasteBps: after.wasteBps,
        laborHours: after.laborHours,
        lineType: after.lineType,
        taxable: after.taxable,
        priceBookItemId: after.priceBookItemId,
      }).toEqual({
        materialCostCents: before.materialCostCents,
        laborCostCents: before.laborCostCents,
        equipmentCostCents: before.equipmentCostCents,
        subCostCents: before.subCostCents,
        otherCostCents: before.otherCostCents,
        costUnclassified: before.costUnclassified,
        baseQuantity: before.baseQuantity,
        wasteBps: before.wasteBps,
        laborHours: before.laborHours,
        lineType: before.lineType,
        taxable: before.taxable,
        priceBookItemId: before.priceBookItemId,
      });
    }
  });

  it("no line written by any writer violates the sum the enforce migration will assert", async () => {
    // DRIVES THE WRITERS ITSELF rather than relying on the cases above
    // having run first. As a summary assertion over "whatever the other
    // tests happened to write" it silently weakened to nothing when it ran
    // first — `--sequence.shuffle` caught exactly that. It still sweeps
    // every line in the database, so it keeps catching what the other cases
    // wrote; it just no longer DEPENDS on them.
    await addLine(
      session,
      {
        estimateId: draftEstimateId,
        line: { description: "Sweep line", quantity: 2, unit: "ea", unitCostCents: 7777, markupBps: 0, source: "manual" },
      },
      testDb.db,
    );
    const sweepEstimateId = await withCompany(
      session.companyId,
      async (tx) => {
        const [row] = await tx.select({ propertyId: estimate.propertyId, measurementReportId: estimate.measurementReportId }).from(estimate).where(eq(estimate.id, assemblyEstimateId)).limit(1);
        const [est] = await tx
          .insert(estimate)
          .values({
            companyId: session.companyId,
            propertyId: row!.propertyId,
            createdBy: session.userId,
            jobType: "replacement",
            revision: 1,
            taxRateBps: 0,
            measurementReportId: row!.measurementReportId,
          })
          .returning({ id: estimate.id });
        return est!.id;
      },
      testDb.db,
    );
    await insertAssembly(session, { estimateId: sweepEstimateId, assemblyId }, testDb.db);

    const all = await withCompany(
      session.companyId,
      (tx) => tx.select().from(estimateLine),
      testDb.db,
    );
    // EXCLUDING the hand-built fixture estimate at the top of this file: its
    // lines are RAW inserts, and this case is about what the DOMAIN WRITERS
    // produce. The exclusion is narrower than it once was — since migration
    // 0048 a raw insert cannot break the sum either — but it still separates
    // "what a writer wrote" from "what a fixture arranged".
    const rows = all.filter((row) => row.estimateId !== estimateId);
    // At minimum the three this case just wrote (one `addLine`, two from the
    // assembly) — so it can never pass vacuously.
    expect(rows.length).toBeGreaterThanOrEqual(3);
    for (const row of rows) {
      expect(componentSum(row), `${row.description}: components sum to unit_cost_cents`).toBe(row.unitCostCents);
      // And nothing claims a classification while carrying no split.
      if (componentSum(row) > 0 && row.otherCostCents === componentSum(row) && row.priceBookItemId === null) {
        expect(row.costUnclassified, `${row.description}: an unattributed total says so`).toBe(true);
      }
    }
  });
});
