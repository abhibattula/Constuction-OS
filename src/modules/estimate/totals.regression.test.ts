/**
 * THE NEVER-BROKEN RULE (T006 — SC-010, FR-038b).
 *
 * Feature 002 rewrites the money model underneath live data: five cost
 * components on `price_book_item` and `estimate_line`, waste split out of
 * quantity, conditions that move labor, overhead/profit/contingency on the
 * estimate. Every one of those is a chance to change a number a contractor
 * has already quoted. SC-010 is the gate: "existing estimates created before
 * this feature produce byte-identical totals after migration," and FR-038b
 * extends it to estimates in ANY state, including drafted but never sent.
 *
 * WHY THIS FILE WAS WRITTEN FIRST, BEFORE A SINGLE COLUMN EXISTED. Its whole
 * value is that it predates the change it guards. A snapshot recorded after
 * the schema moved proves only that the code agrees with itself; one recorded
 * before proves the code still agrees with what shipped. Every expected
 * figure below is therefore hand-derived from the fixture's own inputs (the
 * arithmetic is written out beside each one) rather than captured from a run
 * of the very code under test — a captured golden would happily re-record a
 * regression as the new truth.
 *
 * TWO HALVES, deliberately:
 *
 *   1. THE DEMO TENANT SNAPSHOT — `seedInto` (src/db/seed.ts) is the same
 *      fixture `pnpm db:seed` writes and the same baseline catalog
 *      `scripts/provision-company.ts` gives every real company, so its
 *      estimate is the closest thing this repo has to production data. Its
 *      every line and total is serialized into ONE canonical text block and
 *      compared byte-for-byte against the literal checked in below.
 *
 *   2. THE LEGACY CORPUS — estimates written the way the SHIPPED (feature
 *      001) application writes them: raw inserts naming only pre-002
 *      columns, so every column feature 002 adds must be defaultable to a
 *      neutral value or these rows cannot be inserted at all. Spread across
 *      draft/review/approved, zero and non-zero tax, zero and non-zero
 *      markup, fractional quantities that land on a half-cent boundary, and
 *      a rejected line that must stay excluded from every total.
 *
 * Both run through the PRODUCTION path (`recomputeEstimateTotals`), on real
 * Postgres (pglite, zero env vars) against the real migration folder — not a
 * re-implementation of the math and not a mock of the schema.
 *
 * WHEN THIS FILE GOES RED: a total moved. That is either a defect, or a
 * deliberate opt-in behaviour that has leaked into the default path. It is
 * never "the expectations need updating" — new behaviour gets a new fixture
 * that opts into it, and these figures stay where they are.
 */
import { asc, eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { withCompany, withoutTenant } from "@/db";
import { company } from "@/db/schema/company";
import { customer } from "@/db/schema/customer";
import { estimate, estimateLine, unclassifiedLineCost } from "@/db/schema/estimate";
import { property } from "@/db/schema/property";
import { appUser } from "@/db/schema/user";
import { seedInto } from "@/db/seed";
import type { Session } from "@/lib/auth";
import { createTestDb, type TestDb } from "@/test/db";
import { recomputeEstimateTotals } from "./totals";

let testDb: TestDb;

beforeAll(async () => {
  testDb = await createTestDb();
});

afterAll(async () => {
  await testDb.close();
});

// --- Canonical serialization ---------------------------------------------------

/**
 * One estimate rendered as deterministic text. Deliberately NOT keyed on
 * `id` (every uuid is freshly random per run, so an id-bearing snapshot
 * could never be byte-identical twice) — estimates are ordered by sorting
 * their own rendered text, and lines by `position`, both total orders that
 * depend only on the data.
 *
 * Every field that feeds the money math appears, so a regression in an INPUT
 * (a backfill that moved a quantity, a default that turned out not to be
 * neutral) is caught in the same breath as a regression in the OUTPUT.
 */
async function snapshotEstimates(session: Session): Promise<string> {
  const estimateRows = await withCompany(
    session.companyId,
    (tx) =>
      tx
        .select({
          id: estimate.id,
          jobType: estimate.jobType,
          status: estimate.status,
          revision: estimate.revision,
          taxRateBps: estimate.taxRateBps,
        })
        .from(estimate),
    testDb.db,
  );

  const blocks: string[] = [];
  for (const row of estimateRows) {
    const lines = await withCompany(
      session.companyId,
      (tx) =>
        tx
          .select({
            position: estimateLine.position,
            description: estimateLine.description,
            quantity: estimateLine.quantity,
            unit: estimateLine.unit,
            unitCostCents: estimateLine.unitCostCents,
            markupBps: estimateLine.markupBps,
            reviewState: estimateLine.reviewState,
            // Every column feature 002 added that can move money. The
            // docstring above claims "every field that feeds the money
            // math appears"; that claim stopped being true the moment
            // `taxable` began filtering the tax base, so the claim is now
            // enforced rather than asserted.
            materialCostCents: estimateLine.materialCostCents,
            laborCostCents: estimateLine.laborCostCents,
            equipmentCostCents: estimateLine.equipmentCostCents,
            subCostCents: estimateLine.subCostCents,
            otherCostCents: estimateLine.otherCostCents,
            costUnclassified: estimateLine.costUnclassified,
            baseQuantity: estimateLine.baseQuantity,
            wasteBps: estimateLine.wasteBps,
            laborHours: estimateLine.laborHours,
            lineType: estimateLine.lineType,
            taxable: estimateLine.taxable,
          })
          .from(estimateLine)
          .where(eq(estimateLine.estimateId, row.id))
          .orderBy(asc(estimateLine.position)),
      testDb.db,
    );
    const totals = await recomputeEstimateTotals(session, row.id, testDb.db);

    const rendered = [
      `estimate job_type=${row.jobType} status=${row.status} revision=${row.revision} tax_rate_bps=${row.taxRateBps}`,
      ...lines.map(
        (line) =>
          `  line[${line.position}] "${line.description}" qty=${line.quantity} base_qty=${line.baseQuantity} ` +
          `waste_bps=${line.wasteBps} unit=${line.unit} unit_cost_cents=${line.unitCostCents} ` +
          `markup_bps=${line.markupBps} review=${line.reviewState} ` +
          `components=${line.materialCostCents}/${line.laborCostCents}/${line.equipmentCostCents}/` +
          `${line.subCostCents}/${line.otherCostCents} unclassified=${line.costUnclassified} ` +
          `labor_hours=${line.laborHours} line_type=${line.lineType} taxable=${line.taxable}`,
      ),
      `  totals line_count=${totals.lineCount} subtotal_cents=${totals.subtotalCents} ` +
        `tax_base_cents=${totals.taxBaseCents} tax_cents=${totals.taxCents} ` +
        `total_cents=${totals.totalCents} total_cost_cents=${totals.totalCostCents} ` +
        `total_labor_cost_cents=${totals.totalLaborCostCents} total_labor_hours=${totals.totalLaborHours} ` +
        `gross_profit_cents=${totals.grossProfitCents} margin_bps=${totals.marginBps}`,
    ].join("\n");
    blocks.push(rendered);
  }

  return blocks.sort().join("\n");
}

// --- 1. The demo tenant --------------------------------------------------------

/**
 * The demo tenant's single approved estimate, byte for byte.
 *
 * Derived by hand from src/db/seed.ts's `SEED_ESTIMATE_LINES` — not captured
 * from a run of totals.ts:
 *
 *   Shingles   70 x 3500 = 245000 cost; x1.35 = 330750 price
 *   Tear-Off   22 x 6000 = 132000 cost; x1.20 = 158400 price
 *   Install    22 x 7500 = 165000 cost; x1.20 = 198000 price
 *   Ridge Cap  57 x  250 =  14250 cost; x1.30 =  18525 price
 *   cost   245000 + 132000 + 165000 + 14250 = 556250
 *   subtotal 330750 + 158400 + 198000 + 18525 = 705675
 *   tax      round_half_up(705675 x 825 / 10000) = round(58218.1875) = 58218
 *   total    705675 + 58218 = 763893
 *   profit   705675 - 556250 = 149425
 *   margin   round_half_up(149425 x 10000 / 705675) = round(2117.476...) = 2117
 *
 * The first three of those (subtotal/tax/total) are independently stated in
 * seed.ts's own comment, which is where the seeded proposal option's price
 * comes from — so this block also pins the seed fixture and the money engine
 * to each other.
 */
const DEMO_TENANT_SNAPSHOT = [
  "estimate job_type=replacement status=approved revision=1 tax_rate_bps=825",
  '  line[1] "Architectural Shingles (bundle)" qty=70 base_qty=70 waste_bps=0 unit=bundle unit_cost_cents=3500 ' +
    "markup_bps=3500 review=accepted components=0/0/0/0/3500 unclassified=true labor_hours=0 line_type=standard taxable=true",
  '  line[2] "Tear-Off Labor" qty=22 base_qty=22 waste_bps=0 unit=sq unit_cost_cents=6000 ' +
    "markup_bps=2000 review=accepted components=0/0/0/0/6000 unclassified=true labor_hours=0 line_type=standard taxable=true",
  '  line[3] "Install Labor" qty=22 base_qty=22 waste_bps=0 unit=sq unit_cost_cents=7500 ' +
    "markup_bps=2000 review=accepted components=0/0/0/0/7500 unclassified=true labor_hours=0 line_type=standard taxable=true",
  '  line[4] "Ridge Cap Shingles" qty=57 base_qty=57 waste_bps=0 unit=lf unit_cost_cents=250 ' +
    "markup_bps=3000 review=accepted components=0/0/0/0/250 unclassified=true labor_hours=0 line_type=standard taxable=true",
  // THE MONEY IS UNCHANGED. subtotal/tax/total/cost/profit/margin are the
  // same six figures this file recorded before a column moved; what is new
  // is the neutral state of everything feature 002 added — every component
  // in `other`, every line unclassified (these are `source: "manual"` lines
  // and nobody attributed them), zero waste, zero labour hours, zero labour
  // cost, and a tax base equal to the whole subtotal.
  "  totals line_count=4 subtotal_cents=705675 tax_base_cents=705675 tax_cents=58218 total_cents=763893 " +
    "total_cost_cents=556250 total_labor_cost_cents=0 total_labor_hours=0 " +
    "gross_profit_cents=149425 margin_bps=2117",
].join("\n");

describe("the demo tenant's estimate totals are byte-identical (SC-010)", () => {
  it("matches the snapshot recorded before feature 002 touched a single column", async () => {
    const { companyId } = await seedInto(testDb.db);
    const [owner] = await withCompany(
      companyId,
      (tx) => tx.select({ id: appUser.id }).from(appUser).where(eq(appUser.email, "owner@demo.local")).limit(1),
      testDb.db,
    );
    const session: Session = { userId: owner!.id, companyId, role: "owner_office" };

    expect(await snapshotEstimates(session)).toBe(DEMO_TENANT_SNAPSHOT);
  });
});

// --- 2. The legacy corpus ------------------------------------------------------

/**
 * One legacy estimate: the exact insert shape src/modules/estimate/index.ts
 * writes today, naming ONLY columns that exist before feature 002. Any
 * column this feature adds without a usable default breaks these inserts,
 * which is precisely the failure FR-038b is about — a migration that cannot
 * accept the application's own writes.
 */
interface LegacyLine {
  description: string;
  quantity: number;
  unit: string;
  unitCostCents: number;
  markupBps: number;
  reviewState?: "unreviewed" | "accepted" | "edited" | "rejected";
  /**
   * A line that DOES carry a component split (F5). Without at least one of
   * these the corpus proves only that a component-free line still prices
   * identically — which is not the interesting case, because it is not the
   * case US1 changes.
   */
  components?: { material: number; labor: number; equipment: number; sub: number; other: number };
  laborHours?: number;
  taxable?: boolean;
}

interface LegacyCase {
  name: string;
  status: "draft" | "review" | "approved";
  taxRateBps: number;
  lines: LegacyLine[];
  /** Hand-derived; see each case's arithmetic. */
  expected: {
    lineCount: number;
    subtotalCents: number;
    taxBaseCents: number;
    taxCents: number;
    totalCents: number;
    totalCostCents: number;
    totalLaborCostCents: number;
    totalLaborHours: number;
    grossProfitCents: number;
    marginBps: number;
  };
}

const LEGACY_CASES: LegacyCase[] = [
  {
    // draft, never approved, never sent — FR-038b names this state
    // explicitly. 3 x 12345 = 37035 cost; markup 0 so price == cost; tax 0.
    name: "draft estimate, zero markup, zero tax",
    status: "draft",
    taxRateBps: 0,
    lines: [{ description: "Flat repair", quantity: 3, unit: "ea", unitCostCents: 12_345, markupBps: 0 }],
    expected: {
      lineCount: 1,
      subtotalCents: 37_035,
      taxBaseCents: 37_035,
      taxCents: 0,
      totalCents: 37_035,
      totalCostCents: 37_035,
      totalLaborCostCents: 0,
      totalLaborHours: 0,
      grossProfitCents: 0,
      marginBps: 0,
    },
  },
  {
    // Fractional quantity landing on an exact half-cent, the boundary where
    // a rounding-rule change shows up first:
    //   cost  = round_half_up(0.5 x 1) = round(0.5) = 1
    //   price = round_half_up(0.5 x 1 x 1.0) = 1
    name: "review estimate, half-cent quantity boundary",
    status: "review",
    taxRateBps: 0,
    lines: [{ description: "Half unit", quantity: 0.5, unit: "sqft", unitCostCents: 1, markupBps: 0 }],
    expected: {
      lineCount: 1,
      subtotalCents: 1,
      taxBaseCents: 1,
      taxCents: 0,
      totalCents: 1,
      totalCostCents: 1,
      totalLaborCostCents: 0,
      totalLaborHours: 0,
      grossProfitCents: 0,
      marginBps: 0,
    },
  },
  {
    // A rejected line stays in the table and contributes NOTHING (the
    // shipped semantic — src/modules/estimate/totals.ts). If a backfill ever
    // starts counting it, subtotal jumps and this case is what says so.
    //   kept   33.333 x 12000 = 399996 cost; x1.35 = 539994.6 -> 539995
    //   reject 10 x 100000 = 1000000 cost — excluded entirely
    //   tax    round_half_up(539995 x 825 / 10000) = round(44549.5875) = 44550
    //   total  539995 + 44550 = 584545
    //   profit 539995 - 399996 = 139999
    //   margin round_half_up(139999 x 10000 / 539995) = round(2592.6...) = 2593
    name: "approved estimate with a rejected line and 8.25% tax",
    status: "approved",
    taxRateBps: 825,
    lines: [
      { description: "Shingle field", quantity: 33.333, unit: "sq", unitCostCents: 12_000, markupBps: 3500 },
      {
        description: "Rejected upsell",
        quantity: 10,
        unit: "ea",
        unitCostCents: 100_000,
        markupBps: 5000,
        reviewState: "rejected",
      },
    ],
    expected: {
      lineCount: 1,
      subtotalCents: 539_995,
      taxBaseCents: 539_995,
      taxCents: 44_550,
      totalCents: 584_545,
      totalCostCents: 399_996,
      totalLaborCostCents: 0,
      totalLaborHours: 0,
      grossProfitCents: 139_999,
      marginBps: 2593,
    },
  },
  {
    // Several lines at different markups, the ordinary case:
    //   A 12 x 2599 = 31188 cost; x1.20 = 37425.6 -> 37426
    //   B 100 x 175 = 17500 cost; x1.00 = 17500
    //   C 1 x 15000 = 15000 cost; x1.075 = 16125
    //   cost 31188 + 17500 + 15000 = 63688
    //   subtotal 37426 + 17500 + 16125 = 71051
    //   tax round_half_up(71051 x 1000 / 10000) = round(7105.1) = 7105
    //   total 71051 + 7105 = 78156
    //   profit 71051 - 63688 = 7363
    //   margin round_half_up(7363 x 10000 / 71051) = round(1036.29...) = 1036
    name: "approved estimate, mixed markups, 10% tax",
    status: "approved",
    taxRateBps: 1000,
    lines: [
      { description: "Underlayment", quantity: 12, unit: "roll", unitCostCents: 2599, markupBps: 2000 },
      { description: "Drip edge", quantity: 100, unit: "lf", unitCostCents: 175, markupBps: 0 },
      { description: "Permit", quantity: 1, unit: "ea", unitCostCents: 15_000, markupBps: 750 },
    ],
    expected: {
      lineCount: 3,
      subtotalCents: 71_051,
      taxBaseCents: 71_051,
      taxCents: 7105,
      totalCents: 78_156,
      totalCostCents: 63_688,
      totalLaborCostCents: 0,
      totalLaborHours: 0,
      grossProfitCents: 7363,
      marginBps: 1036,
    },
  },
  {
    // Sold at cost: gross profit is exactly zero and margin_bps is exactly
    // zero, on a non-zero tax base. The case that catches an overhead or
    // profit default that is not actually neutral — anything non-zero
    // landing in the default path moves BOTH of these off zero.
    //   4 x 50000 = 200000 cost; markup 0 so price = 200000
    //   tax round_half_up(200000 x 625 / 10000) = 12500
    name: "approved estimate at cost (zero gross profit) with 6.25% tax",
    status: "approved",
    taxRateBps: 625,
    lines: [{ description: "At-cost warranty work", quantity: 4, unit: "ea", unitCostCents: 50_000, markupBps: 0 }],
    expected: {
      lineCount: 1,
      subtotalCents: 200_000,
      taxBaseCents: 200_000,
      taxCents: 12_500,
      totalCents: 200_000 + 12_500,
      totalCostCents: 200_000,
      totalLaborCostCents: 0,
      totalLaborHours: 0,
      grossProfitCents: 0,
      marginBps: 0,
    },
  },
  {
    // F5 — A LINE THAT ACTUALLY CARRIES A SPLIT. Every other case in this
    // corpus is component-free, which proves only that a component-free line
    // prices identically. This one is the shape US1 starts writing, and it
    // has to price identically too: components change what the estimate can
    // REPORT (labour cost, labour hours, a narrower tax base), never what it
    // CHARGES.
    //   22 x 10000 = 220000 cost; x1.20 = 264000 price
    //   labour     22 x 6000 = 132000            [step 9]
    //   material share of the price: round(264000 x 4000/10000) = 105600
    //   tax        round_half_up(264000 x 825/10000) = round(21780) = 21780
    //   profit     264000 - 220000 = 44000
    //   margin     round_half_up(44000 x 10000 / 264000) = round(1666.6) = 1667
    name: "approved estimate whose line carries a real component split",
    status: "approved",
    taxRateBps: 825,
    lines: [
      {
        description: "Crew-priced install",
        quantity: 22,
        unit: "sq",
        unitCostCents: 10_000,
        markupBps: 2000,
        components: { material: 4000, labor: 6000, equipment: 0, sub: 0, other: 0 },
        laborHours: 27.5,
      },
    ],
    expected: {
      lineCount: 1,
      subtotalCents: 264_000,
      taxBaseCents: 264_000,
      taxCents: 21_780,
      totalCents: 285_780,
      totalCostCents: 220_000,
      totalLaborCostCents: 132_000,
      totalLaborHours: 27.5,
      grossProfitCents: 44_000,
      marginBps: 1667,
    },
  },
  {
    // F5 — AN ESTIMATE WITH NO LINES AT ALL, through the database path.
    // `marginBps`'s zero-subtotal branch and `lineCount = 0` were reachable
    // only from the pure-function test; a draft an estimator has opened and
    // not yet filled in is the commonest estimate in any real database.
    name: "draft estimate with no lines at all",
    status: "draft",
    taxRateBps: 825,
    lines: [],
    expected: {
      lineCount: 0,
      subtotalCents: 0,
      taxBaseCents: 0,
      taxCents: 0,
      totalCents: 0,
      totalCostCents: 0,
      totalLaborCostCents: 0,
      totalLaborHours: 0,
      grossProfitCents: 0,
      marginBps: 0,
    },
  },
];

describe("legacy estimates written the pre-002 way still total identically (FR-038b)", () => {
  let session: Session;
  const estimateIdByName = new Map<string, string>();

  beforeAll(async () => {
    const companyId = await withoutTenant(async (tx) => {
      const [row] = await tx
        .insert(company)
        .values({ name: "Legacy Totals Co", slug: "legacy-totals-co", taxRateBps: 0 })
        .returning({ id: company.id });
      return row!.id;
    }, testDb.db);

    session = await withCompany(
      companyId,
      async (tx) => {
        const [owner] = await tx
          .insert(appUser)
          .values({ companyId, email: "owner@legacy-totals.test", name: "Owner", role: "owner_office" })
          .returning({ id: appUser.id });
        const [cust] = await tx
          .insert(customer)
          .values({ companyId, primaryName: "Legacy Customer" })
          .returning({ id: customer.id });
        const [prop] = await tx
          .insert(property)
          .values({ companyId, customerId: cust!.id, addressLine1: "1 Legacy Way", city: "Austin", state: "TX", zip: "78745" })
          .returning({ id: property.id });

        for (const legacyCase of LEGACY_CASES) {
          const [est] = await tx
            .insert(estimate)
            .values({
              companyId,
              propertyId: prop!.id,
              createdBy: owner!.id,
              jobType: "replacement",
              revision: 1,
              status: legacyCase.status,
              taxRateBps: legacyCase.taxRateBps,
            })
            .returning({ id: estimate.id });
          if (legacyCase.lines.length > 0) {
            await tx.insert(estimateLine).values(
              legacyCase.lines.map((line, index) => ({
                companyId,
                estimateId: est!.id,
                position: index + 1,
                description: line.description,
                quantity: line.quantity,
                baseQuantity: line.quantity,
                unit: line.unit,
                unitCostCents: line.unitCostCents,
                markupBps: line.markupBps,
                // A case that names components carries them; every other case
                // is a cost nobody took apart, which since migration 0048 has
                // to be SAID rather than left as five zeros — the CHECK
                // refuses a row that does not add up, from any writer.
                //
                // THE CORPUS STILL RECORDS PRE-002 BEHAVIOUR, and that is
                // arithmetic rather than assertion: an all-`other` split
                // contributes 0 to `totalLaborCostCents` (the labour
                // component is 0) and 0 to a `material_only` tax base (the
                // material component is 0), which is exactly what an absent
                // split contributed. Every figure these cases pin is
                // unchanged; what moved is that the row now states what it
                // is instead of implying a classification nobody made.
                ...(line.components
                  ? {
                      materialCostCents: line.components.material,
                      laborCostCents: line.components.labor,
                      equipmentCostCents: line.components.equipment,
                      subCostCents: line.components.sub,
                      otherCostCents: line.components.other,
                      costUnclassified: false,
                    }
                  : unclassifiedLineCost(line.unitCostCents)),
                ...(line.laborHours === undefined ? {} : { laborHours: line.laborHours }),
                ...(line.taxable === undefined ? {} : { taxable: line.taxable }),
                source: "manual" as const,
                reviewState: line.reviewState ?? ("accepted" as const),
                updatedBy: owner!.id,
              })),
            );
          }
          estimateIdByName.set(legacyCase.name, est!.id);
        }

        return { userId: owner!.id, companyId, role: "owner_office" } satisfies Session;
      },
      testDb.db,
    );
  });

  for (const legacyCase of LEGACY_CASES) {
    it(legacyCase.name, async () => {
      const estimateId = estimateIdByName.get(legacyCase.name);
      expect(estimateId, "fixture was inserted").toBeDefined();
      const totals = await recomputeEstimateTotals(session, estimateId!, testDb.db);
      expect({
        lineCount: totals.lineCount,
        subtotalCents: totals.subtotalCents,
        taxBaseCents: totals.taxBaseCents,
        taxCents: totals.taxCents,
        totalCents: totals.totalCents,
        totalCostCents: totals.totalCostCents,
        totalLaborCostCents: totals.totalLaborCostCents,
        totalLaborHours: totals.totalLaborHours,
        grossProfitCents: totals.grossProfitCents,
        marginBps: totals.marginBps,
      }).toEqual(legacyCase.expected);
    });
  }

  it("the corpus actually covers the states and shapes it claims to", () => {
    // A guard against the corpus quietly shrinking to one trivial case and
    // still "passing" — the failure mode a regression net is most prone to.
    expect(LEGACY_CASES.length).toBeGreaterThanOrEqual(5);
    expect(new Set(LEGACY_CASES.map((c) => c.status))).toEqual(new Set(["draft", "review", "approved"]));
    expect(LEGACY_CASES.some((c) => c.taxRateBps === 0)).toBe(true);
    expect(LEGACY_CASES.some((c) => c.taxRateBps > 0)).toBe(true);
    expect(LEGACY_CASES.some((c) => c.lines.some((l) => !Number.isInteger(l.quantity)))).toBe(true);
    expect(LEGACY_CASES.some((c) => c.lines.some((l) => l.reviewState === "rejected"))).toBe(true);
    // F5's two additions, pinned so they cannot quietly leave again: at
    // least one line with a real component split, and at least one estimate
    // with no lines at all.
    expect(LEGACY_CASES.some((c) => c.lines.some((l) => l.components !== undefined))).toBe(true);
    expect(LEGACY_CASES.some((c) => c.lines.length === 0)).toBe(true);
  });
});
