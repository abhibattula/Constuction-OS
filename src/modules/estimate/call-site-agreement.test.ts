/**
 * THREE PATHS PRICE THE SAME ESTIMATE. THEY MUST AGREE.
 *
 * `estimate_line` rows are turned into money in three places:
 *
 *   1. `recomputeEstimateTotalsInTx` — every mutation (add/update/delete a
 *      line, insert an assembly) returns totals from here;
 *   2. `getWithLines` — the builder page's read path, which recomputes from
 *      the rows it already has rather than re-querying;
 *   3. `priceOptions` — the server-side pricing authority that decides what
 *      a proposal option costs, i.e. the number a homeowner signs.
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
import { eq } from "drizzle-orm";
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
