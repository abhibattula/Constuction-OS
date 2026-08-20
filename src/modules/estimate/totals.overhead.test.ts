/**
 * OVERHEAD, PROFIT, CONTINGENCY, AND THE ALLOCATION THAT HAS TO RECONCILE
 * (T051 — FR-005, FR-017, SC-004; contracts/api.md §1 steps 14-21).
 *
 * The computation order in `contracts/api.md` is normative, and a different
 * order produces different money on the same inputs. So every expected figure
 * below is DERIVED BY HAND from the fixture's own numbers, with the
 * arithmetic written out beside it — never captured from a run of the code
 * under test, and never computed by calling that code with different
 * arguments. An expectation produced by the subject is not an expectation.
 *
 * The three that carry the most weight:
 *
 *   1. OVERHEAD PER LABOUR HOUR (FR-005/FR-017). It is why
 *      `estimate_line.labor_hours` exists at all, and it is the method a
 *      commercial sub actually uses: annual overhead over annual field hours,
 *      charged against the hours this job consumes.
 *   2. MARKUP VS MARGIN. A "20%" typed into one box and a "20%" typed into
 *      the other are different money — $20 against $25 on a $100 burdened
 *      cost — and nothing about the number 20 says which. The margin case
 *      here asserts the property that makes it checkable without arithmetic:
 *      with overhead and contingency at zero, a `margin` of N bps produces an
 *      estimate whose own `marginBps` is exactly N.
 *
 *      THE ZEROES ARE THE WHOLE CONDITION (review L2). Step 22 defines gross
 *      profit as `subtotal − DIRECT cost`, so it carries the overhead and
 *      contingency recovery too: on `call-site-agreement.test.ts`'s cost-plus
 *      fixture a 1500 bps margin comes back as `marginBps` 6235. The identity
 *      that holds whatever the overhead is, and the one a markup
 *      implementation cannot satisfy, is `profitCents / subtotalCents ==
 *      profitBps`.
 *   3. THE EXACT ALLOCATION (SC-004), over a thousand generated estimates.
 *      This is the sibling of Group D's closure invariant and it carries the
 *      same weight: it is what makes a bid form's line prices add up to the
 *      number at the bottom of the bid.
 *
 * THE PROPERTY TEST HAS A CONTROL, and it is not decoration. A property test
 * whose generator cannot produce the failing case proves nothing, so the same
 * thousand estimates are run a second time through a deliberately NAIVE
 * proportional split — `round(subtotal x cost_i / total_cost)` per line, the
 * obvious implementation — and the test asserts that the naive one FAILS on a
 * substantial share of them. If that assertion ever goes green-by-vacuity,
 * the generator has stopped generating anything interesting and the exact
 * invariant above is no longer being tested either.
 */
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { allocateLargestRemainder } from "@/lib/money";
import {
  computeEstimateTotals,
  computeLineAmounts,
  LINE_TYPE_GROUP,
  type EstimatePricingContext,
  type LineAmounts,
} from "./totals";

/** The neutral context, spelled out — every field at the default migration 0050 gives every row. */
const NEUTRAL: EstimatePricingContext = {
  pricingMode: "line_markup",
  overheadMethod: "none",
  overheadRateCentsPerHour: 0,
  overheadBps: 0,
  profitMethod: "markup",
  profitBps: 0,
  contingencyBps: 0,
  taxBasis: "full_subtotal",
};

describe("the neutral context is the shipped behaviour, stated explicitly", () => {
  it("an explicitly neutral context produces byte-identical totals to no context at all", () => {
    const lines: LineAmounts[] = [
      { costCents: 220_000, customerPriceCents: 264_000, lineLaborCostCents: 132_000, laborHours: 27.5 },
      { costCents: 420_000, customerPriceCents: 420_000 },
    ];
    // Not "the same numbers" — the same VALUE. A field that appeared only in
    // one of the two would be a behaviour change hiding behind a default.
    expect(computeEstimateTotals(lines, 825, NEUTRAL)).toEqual(computeEstimateTotals(lines, 825));
  });

  it("under line_markup the estimate-level three are zero and the burdened cost is the direct cost", () => {
    // contracts/api.md §1 step 18's second arm: "subtotal = Σ customer_price
    // (overhead, contingency, profit are 0)". Asserted against a context that
    // ASKS for all three, because that parenthetical is the whole reason
    // `setEstimatePricing` refuses to store them on a line_markup estimate —
    // this is what would otherwise be silently discarded.
    const lines: LineAmounts[] = [{ costCents: 100_000, customerPriceCents: 130_000, laborHours: 10 }];
    const totals = computeEstimateTotals(lines, 0, {
      pricingMode: "line_markup",
      overheadMethod: "per_labor_hour",
      overheadRateCentsPerHour: 9500,
      profitMethod: "margin",
      profitBps: 2000,
      contingencyBps: 1000,
    });
    expect(totals.contingencyCents).toBe(0);
    expect(totals.overheadCents).toBe(0);
    expect(totals.profitCents).toBe(0);
    expect(totals.burdenedCostCents).toBe(100_000);
    expect(totals.subtotalCents).toBe(130_000);
    expect(totals.linePriceCents).toEqual([130_000]);
  });
});

describe("per-labour-hour overhead (FR-005, step 15)", () => {
  /**
   * The fixture, and the whole arithmetic, on paper:
   *
   *   line A  22 sq x $100.00     cost 220000   labour 27.5 h
   *   line B   1 ea x $4,200.00   cost 420000   labour  0   h
   *
   *   12 direct_cost      220000 + 420000                       = 640000
   *   13 total_labor_hours                                      =    27.5
   *   14 contingency      0 bps                                 =      0
   *   15 overhead         27.5 h x 9500 c/h                     = 261250
   *   16 burdened         640000 + 0 + 261250                   = 901250
   *   17 profit (markup)  round_half_up(901250 x 1500 / 10000)
   *                       = round_half_up(135187.5)             = 135188
   *      subtotal         901250 + 135188                       = 1036438
   *   18 allocation       220000 : 420000 of 1036438
   *                       floor(1036438 x 220000/640000) = 356275, rem 360000
   *                       floor(1036438 x 420000/640000) = 680162, rem 280000
   *                       floors sum 1036437, one cent left, largest
   *                       remainder is A                        = 356276 / 680162
   *   19 tax_base         356276 + 680162                       = 1036438
   *   20 tax              round_half_up(1036438 x 825 / 10000)
   *                       = round_half_up(85506.135)            =  85506
   *   21 total            1036438 + 85506                       = 1121944
   *   22 gross_profit     1036438 - 640000                      = 396438
   *      margin_bps       round_half_up(396438 x 10000/1036438)  =   3825
   */
  const LINES: LineAmounts[] = [
    { costCents: 220_000, customerPriceCents: 220_000, lineLaborCostCents: 132_000, laborHours: 27.5 },
    { costCents: 420_000, customerPriceCents: 420_000, laborHours: 0 },
  ];
  const CONTEXT: EstimatePricingContext = {
    pricingMode: "cost_plus",
    overheadMethod: "per_labor_hour",
    overheadRateCentsPerHour: 9500,
    profitMethod: "markup",
    profitBps: 1500,
  };

  it("charges the rate against the hours the job consumes", () => {
    const totals = computeEstimateTotals(LINES, 825, CONTEXT);
    expect(totals.totalCostCents).toBe(640_000);
    expect(totals.totalLaborHours).toBe(27.5);
    expect(totals.contingencyCents).toBe(0);
    expect(totals.overheadCents).toBe(261_250);
    expect(totals.burdenedCostCents).toBe(901_250);
  });

  it("rounds the profit HALF-UP, not to even — 135187.5 becomes 135188", () => {
    // The one figure in this fixture that lands exactly on a half cent, put
    // here deliberately: a banker's-rounding implementation gives 135188 too
    // (135187.5 -> 135188 is even), so the case below carries the odd one.
    const totals = computeEstimateTotals(LINES, 825, CONTEXT);
    expect(totals.profitCents).toBe(135_188);
    expect(totals.subtotalCents).toBe(1_036_438);

    // 901250 x 500 / 10000 = 45062.5 -> 45063 half-up; banker's would give
    // 45062. This is the assertion that tells the two rules apart.
    const halfCent = computeEstimateTotals(LINES, 0, { ...CONTEXT, profitBps: 500 });
    expect(halfCent.profitCents).toBe(45_063);
  });

  it("allocates the subtotal to the cent, giving the odd cent to the larger remainder", () => {
    const totals = computeEstimateTotals(LINES, 825, CONTEXT);
    expect(totals.linePriceCents).toEqual([356_276, 680_162]);
    expect(totals.linePriceCents[0]! + totals.linePriceCents[1]!).toBe(totals.subtotalCents);
    // The naive split would give 356276 + 680162 too here only by luck; what
    // it CANNOT do is guarantee it, which is what the property test proves.
    // Stated as the floor + the one distributed cent so the mechanism, not
    // just the answer, is pinned.
    expect(totals.linePriceCents[0]).toBe(356_275 + 1);
  });

  it("taxes, totals and reconciles the gross profit against the three burdens", () => {
    const totals = computeEstimateTotals(LINES, 825, CONTEXT);
    expect(totals.taxBaseCents).toBe(1_036_438);
    expect(totals.taxCents).toBe(85_506);
    expect(totals.totalCents).toBe(1_121_944);
    expect(totals.grossProfitCents).toBe(396_438);
    expect(totals.marginBps).toBe(3825);
    // Step 22 against steps 14-17: the gross profit on a cost-plus estimate
    // IS the contingency plus the overhead plus the profit, and nothing else.
    // An implementation that took profit on the direct cost instead of the
    // burdened one would still satisfy every individual figure above if the
    // figures were captured rather than derived; this identity is what makes
    // the four hang together.
    expect(totals.grossProfitCents).toBe(totals.contingencyCents + totals.overheadCents + totals.profitCents);
  });

  it("sums the hours in exact hundredths, so a float sum cannot lose the half cent", () => {
    /**
     * A REAL DIVERGENCE AT REAL NUMBERS, not a contrived magnitude. Overhead
     * at $95.50 an hour against 0.01 + 2.00 crew hours:
     *
     *   exact  201 centi-hours x 9550 c/h / 100 = 19195.50 -> 19196 half-up
     *   float  Math.round((0.01 + 2.00) * 9550)
     *            = Math.round(19195.499999999996)          -> 19195
     *
     * IEEE-754 cannot hold 2.01, so the float product falls a hair BELOW the
     * half cent and rounds the wrong way. One cent, on one estimate — and the
     * same arithmetic runs on every line of every bid. This single assertion
     * is what tells the exact implementation apart from the obvious one; it
     * also rules out a floor/truncate, which gives 19195 as well.
     */
    const lines: LineAmounts[] = [
      { costCents: 0, customerPriceCents: 0, laborHours: 0.01 },
      { costCents: 0, customerPriceCents: 0, laborHours: 2 },
    ];
    const totals = computeEstimateTotals(lines, 0, {
      pricingMode: "cost_plus",
      overheadMethod: "per_labor_hour",
      overheadRateCentsPerHour: 9550,
    });
    expect(totals.overheadCents).toBe(19_196);
  });
});

describe("percent-of-cost overhead is taken on direct cost PLUS contingency (step 15)", () => {
  /**
   *   line     1 ea x $1,000.00                              cost 100000
   *   14 contingency  round_half_up(100000 x 1000/10000)         = 10000
   *   15 overhead     round_half_up(110000 x  500/10000)         =  5500
   *                   (on the direct cost ALONE it would be 5000 — the
   *                    number that tells the two orders apart)
   *   16 burdened     100000 + 10000 + 5500                      = 115500
   *   17 profit       round_half_up(115500 x 2000/10000)         = 23100
   *                   (on the direct cost alone it would be 20000)
   *      subtotal     115500 + 23100                             = 138600
   */
  const LINES: LineAmounts[] = [{ costCents: 100_000, customerPriceCents: 100_000 }];

  it("computes contingency, then overhead on the contingent cost, then profit on the burdened cost", () => {
    const totals = computeEstimateTotals(LINES, 0, {
      pricingMode: "cost_plus",
      overheadMethod: "percent_of_cost",
      overheadBps: 500,
      contingencyBps: 1000,
      profitMethod: "markup",
      profitBps: 2000,
    });
    expect(totals.contingencyCents).toBe(10_000);
    expect(totals.overheadCents).toBe(5500);
    expect(totals.burdenedCostCents).toBe(115_500);
    expect(totals.profitCents).toBe(23_100);
    expect(totals.subtotalCents).toBe(138_600);
    expect(totals.linePriceCents).toEqual([138_600]);
  });

  it("`none` recovers no overhead however large the rates beside it are", () => {
    const totals = computeEstimateTotals(LINES, 0, {
      pricingMode: "cost_plus",
      overheadMethod: "none",
      overheadBps: 5000,
      overheadRateCentsPerHour: 50_000,
    });
    expect(totals.overheadCents).toBe(0);
    expect(totals.burdenedCostCents).toBe(100_000);
  });
});

describe("markup and margin are different money (step 17)", () => {
  const LINES: LineAmounts[] = [{ costCents: 10_000, customerPriceCents: 10_000 }];
  const BASE: EstimatePricingContext = { pricingMode: "cost_plus", profitBps: 2000 };

  it("20% MARKUP on a $100.00 burdened cost is $20.00", () => {
    const totals = computeEstimateTotals(LINES, 0, { ...BASE, profitMethod: "markup" });
    expect(totals.profitCents).toBe(2000);
    expect(totals.subtotalCents).toBe(12_000);
    // ... and the resulting MARGIN is 16.67%, not 20%. round_half_up(2000 x
    // 10000 / 12000) = round_half_up(1666.66..) = 1667.
    expect(totals.marginBps).toBe(1667);
  });

  it("20% MARGIN on the same cost is $25.00, and comes back out as exactly 20%", () => {
    const totals = computeEstimateTotals(LINES, 0, { ...BASE, profitMethod: "margin" });
    // round_half_up(10000 x 2000 / (10000 - 2000)) = round_half_up(2500) = 2500
    expect(totals.profitCents).toBe(2500);
    expect(totals.subtotalCents).toBe(12_500);
    // The property that makes the whole distinction checkable without doing
    // any arithmetic: with NO overhead and NO contingency, a 20% margin
    // produces an estimate whose margin is 20%. A markup implementation
    // cannot satisfy this and a margin one cannot fail it. (Add an overhead
    // and it stops holding — see the file docstring; `profitCents /
    // subtotalCents` is the identity that survives.)
    expect(totals.marginBps).toBe(2000);
    expect(Math.round((totals.profitCents * 10_000) / totals.subtotalCents)).toBe(2000);
  });

  it("refuses a margin of 100% or more rather than dividing by zero", () => {
    expect(() =>
      computeEstimateTotals(LINES, 0, { pricingMode: "cost_plus", profitMethod: "margin", profitBps: 10_000 }),
    ).toThrow(z.ZodError);
    expect(() =>
      computeEstimateTotals(LINES, 0, { pricingMode: "cost_plus", profitMethod: "margin", profitBps: 12_000 }),
    ).toThrow(z.ZodError);
    // The same figure as a MARKUP is ordinary and must still work: a 120%
    // markup is a number an estimator types.
    const markup = computeEstimateTotals(LINES, 0, {
      pricingMode: "cost_plus",
      profitMethod: "markup",
      profitBps: 12_000,
    });
    expect(markup.profitCents).toBe(12_000);
  });
});

/**
 * THE OUT-OF-BASE RULING, TO THE CENT (contracts/api.md §1, "Out-of-base
 * groups — RULING, 2026-08-17"; review H2).
 *
 * The ruling is normative and was pinned by nothing: every exact assertion on
 * `alternateTotalCents` was made under `line_markup`, where pricing the group
 * as its own small bid and pricing it at bare cost are the SAME number and
 * the ruling says nothing. Under `cost_plus` they are $693.00 against
 * $500.00 on the fixture below — the difference between quoting an add at a
 * profit and quoting it at a loss, which is the entire argument the ruling
 * makes — and 145 tests could not tell them apart.
 */
describe("an out-of-base group is priced as its own small bid, not at bare cost (the 2026-08-17 ruling)", () => {
  /**
   * One base line and one alternate, hand-derived twice — once for each
   * group, because that is exactly what the ruling says happens.
   *
   *   BASE            20 x 10 000                     = 200 000
   *     14 contingency 500 bps of 200 000             =  10 000
   *     15 overhead    1000 bps of (200 000 + 10 000) =  21 000
   *     16 burdened    200 000 + 10 000 + 21 000      = 231 000
   *     17 profit      markup 2000 bps of 231 000     =  46 200
   *        subtotal    231 000 + 46 200               = 277 200
   *
   *   ALTERNATE        5 x 10 000                     =  50 000
   *     14 contingency 500 bps of 50 000              =   2 500
   *     15 overhead    1000 bps of (50 000 + 2 500)   =   5 250
   *     16 burdened    50 000 + 2 500 + 5 250         =  57 750
   *     17 profit      markup 2000 bps of 57 750      =  11 550
   *        alternate   57 750 + 11 550                =  69 300
   *
   *   19 tax_base      277 200  (BASE only — an alternate the customer did
   *                              not take is not part of the bid)
   *   20 tax           1000 bps of 277 200            =  27 720
   *   21 total         277 200 + 27 720               = 304 920
   */
  const CONTEXT: EstimatePricingContext = {
    pricingMode: "cost_plus",
    overheadMethod: "percent_of_cost",
    overheadBps: 1000,
    contingencyBps: 500,
    profitMethod: "markup",
    profitBps: 2000,
    taxBasis: "full_subtotal",
  };
  const LINES: LineAmounts[] = [
    computeLineAmounts({ quantity: 20, unitCostCents: 10_000, markupBps: 0 }),
    computeLineAmounts({ quantity: 5, unitCostCents: 10_000, markupBps: 0, lineType: "alternate" }),
  ];

  it("carries the same contingency, overhead and profit as base work", () => {
    const totals = computeEstimateTotals(LINES, 1000, CONTEXT);

    expect(totals.subtotalCents).toBe(277_200);
    expect(totals.alternateTotalCents).toBe(69_300);
    // AND NOT 50 000, WHICH IS THE POINT OF STATING IT. Pricing the group at
    // bare cost — the reading the ruling rejects — is the mutation that
    // survived 145 tests, and a sub who quotes adds at cost loses money on
    // every one they win.
    expect(totals.alternateTotalCents).not.toBe(50_000);
  });

  it("taxes the base bid only, and the alternate reconciles within its own group", () => {
    const totals = computeEstimateTotals(LINES, 1000, CONTEXT);

    expect(totals.taxBaseCents).toBe(277_200);
    expect(totals.taxCents).toBe(27_720);
    expect(totals.totalCents).toBe(304_920);
    // Step 18 within the group: one alternate line, so its allocation is the
    // group's whole subtotal — and it is added to no total above.
    expect(totals.linePriceCents).toEqual([277_200, 69_300]);
    expect(totals.subtotalCents + totals.taxCents).toBe(totals.totalCents);
  });

  it("charges per-labour-hour overhead against each GROUP's own hours, not the estimate's", () => {
    /**
     * The one place the code goes beyond the contract's letter, so it is
     * stated as arithmetic rather than left to a reading. $100.00/hour:
     *
     *   BASE       cost 100 000, 10.00 h -> overhead 100 000 -> subtotal 200 000
     *   ALTERNATE  cost  40 000,  4.00 h -> overhead  40 000 -> alternate  80 000
     *
     * Charging the ESTIMATE's 14.00 hours to each group instead would give
     * 240 000 and 180 000 — the alternate carrying the base bid's overhead
     * and the base bid carrying the alternate's.
     */
    const lines: LineAmounts[] = [
      computeLineAmounts({ quantity: 10, unitCostCents: 10_000, markupBps: 0, laborHours: 10 }),
      computeLineAmounts({ quantity: 4, unitCostCents: 10_000, markupBps: 0, laborHours: 4, lineType: "alternate" }),
    ];
    const totals = computeEstimateTotals(lines, 0, {
      pricingMode: "cost_plus",
      overheadMethod: "per_labor_hour",
      overheadRateCentsPerHour: 10_000,
      profitBps: 0,
    });

    expect(totals.overheadCents).toBe(100_000);
    expect(totals.subtotalCents).toBe(200_000);
    expect(totals.alternateTotalCents).toBe(80_000);
    expect(totals.alternateTotalCents).not.toBe(180_000);
    // The estimate's own labour-hour total is the BASE group's, for the same
    // reason its subtotal is: the figures beside the bid describe the bid.
    expect(totals.totalLaborHours).toBe(10);
  });
});

describe("a `material_only` tax base is taken against the ALLOCATED price (step 19)", () => {
  /**
   * The combination nothing else in this suite reaches: a state that taxes
   * materials but not installation labour (FR-022) on a contractor who
   * recovers margin at the estimate rather than the line (FR-017).
   *
   *   line A  1 x $100.00, split m 6000 / l 4000
   *           cost 10000; its own price 10000; its own material share
   *           round_half_up(10000 x 6000/10000) = 6000
   *   line B  1 x $300.00, split m 0 / l 30000
   *           cost 30000; its own material share 0
   *
   *   12 direct    40000
   *   17 profit    markup 2500 bps: round_half_up(40000 x 2500/10000) = 10000
   *      subtotal  50000
   *   18 alloc     10000 : 30000 of 50000 -> 12500 / 37500 (both exact)
   *   19 tax_base  round_half_up(12500 x 6000/10000) + 0 = 7500
   *                NOT 6000, which is what the line's OWN material share is.
   *                A line's price under cost-plus is a share of the allocated
   *                subtotal, so its material share has to be taken against
   *                THAT number — otherwise the material tax base is the
   *                pre-overhead, pre-profit one and the customer is
   *                undercharged tax on money they are being charged.
   *   20 tax       round_half_up(7500 x 1000/10000) = 750
   *   21 total     50000 + 750 = 50750
   */
  const A = computeLineAmounts({
    quantity: 1,
    unitCostCents: 10_000,
    markupBps: 0,
    components: { materialCents: 6000, laborCents: 4000, equipmentCents: 0, subCents: 0, otherCents: 0 },
  });
  const B = computeLineAmounts({
    quantity: 1,
    unitCostCents: 30_000,
    markupBps: 0,
    components: { materialCents: 0, laborCents: 30_000, equipmentCents: 0, subCents: 0, otherCents: 0 },
  });

  it("the two lines are what the arithmetic above says they are", () => {
    // Pinned first, so the estimate-level figures below rest on stated
    // numbers rather than on whatever the line math happened to produce.
    expect(A).toMatchObject({ costCents: 10_000, customerPriceCents: 10_000, materialPriceCents: 6000 });
    expect(B).toMatchObject({ costCents: 30_000, customerPriceCents: 30_000, materialPriceCents: 0 });
  });

  it("taxes 7500, not the 6000 the lines' own material shares add up to", () => {
    const totals = computeEstimateTotals([A, B], 1000, {
      pricingMode: "cost_plus",
      profitMethod: "markup",
      profitBps: 2500,
      taxBasis: "material_only",
    });
    expect(totals.subtotalCents).toBe(50_000);
    expect(totals.linePriceCents).toEqual([12_500, 37_500]);
    expect(totals.taxBaseCents).toBe(7500);
    expect(totals.taxCents).toBe(750);
    expect(totals.totalCents).toBe(50_750);
  });

  it("under line_markup the same basis is the lines' own shares, unchanged from what shipped", () => {
    const totals = computeEstimateTotals([A, B], 1000, { taxBasis: "material_only" });
    expect(totals.taxBaseCents).toBe(6000);
    expect(totals.taxCents).toBe(600);
  });
});

describe("the allocation still has an answer when nothing costs anything", () => {
  it("splits equally across zero-cost lines, largest remainder on the lower index", () => {
    // Three lines that cost nothing but consume crew hours — legitimate, and
    // the case where "proportional to line cost" has no proportion to be.
    // 0.04 + 0.03 + 0.03 = 0.10 h at $10.00/h = 100 cents of overhead, no
    // profit, so the subtotal is 100 across three shares: 33 each with one
    // cent left over, and the tie goes to the first.
    const lines: LineAmounts[] = [
      { costCents: 0, customerPriceCents: 0, laborHours: 0.04 },
      { costCents: 0, customerPriceCents: 0, laborHours: 0.03 },
      { costCents: 0, customerPriceCents: 0, laborHours: 0.03 },
    ];
    const totals = computeEstimateTotals(lines, 0, {
      pricingMode: "cost_plus",
      overheadMethod: "per_labor_hour",
      overheadRateCentsPerHour: 1000,
    });
    expect(totals.subtotalCents).toBe(100);
    expect(totals.linePriceCents).toEqual([34, 33, 33]);
  });

  it("allocates nothing across no lines rather than throwing", () => {
    expect(computeEstimateTotals([], 0, { pricingMode: "cost_plus", profitBps: 2000 }).linePriceCents).toEqual([]);
  });
});

// --- The exact-allocation invariant (SC-004) ----------------------------------------

/**
 * A seeded 32-bit PRNG (mulberry32). Deterministic on purpose: a property
 * test that fails once a fortnight on a different seed is a test nobody
 * trusts, and one whose failing case cannot be reproduced is one nobody can
 * fix. The seed is written into the failure message below so a red run names
 * the estimate that broke it.
 */
function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const LINE_TYPES = Object.keys(LINE_TYPE_GROUP) as (keyof typeof LINE_TYPE_GROUP)[];

interface GeneratedEstimate {
  lines: LineAmounts[];
  context: EstimatePricingContext;
  taxRateBps: number;
}

/**
 * One random estimate, built through `computeLineAmounts` rather than by
 * hand-writing `LineAmounts` literals — so the generator exercises the real
 * line math (waste-free quantities to three decimals, component splits, the
 * note-carries-nothing rule) instead of a shape only this file produces.
 */
function generateEstimate(random: () => number): GeneratedEstimate {
  const lineCount = 1 + Math.floor(random() * 12);
  const lines: LineAmounts[] = [];
  for (let i = 0; i < lineCount; i += 1) {
    // Quantities to three decimals and costs across four orders of
    // magnitude, because a remainder only appears when the shares do not
    // divide evenly — a generator of round numbers would make the naive
    // allocator look correct.
    const quantity = Math.round(random() * 50_000) / 1000;
    const unitCostCents = Math.floor(random() * 500_000);
    const materialCents = Math.floor(random() * (unitCostCents + 1));
    const laborCents = Math.floor(random() * (unitCostCents - materialCents + 1));
    lines.push(
      computeLineAmounts({
        quantity,
        unitCostCents,
        // A markup is legal only under line_markup; the context below picks
        // the mode, and a non-zero markup here is what makes the two modes
        // produce genuinely different allocations to compare.
        markupBps: Math.floor(random() * 5000),
        components: {
          materialCents,
          laborCents,
          equipmentCents: 0,
          subCents: 0,
          otherCents: unitCostCents - materialCents - laborCents,
        },
        laborHours: Math.round(random() * 4000) / 100,
        taxable: random() > 0.2,
        lineType: LINE_TYPES[Math.floor(random() * LINE_TYPES.length)]!,
      }),
    );
  }

  const overheadMethod = (["none", "per_labor_hour", "percent_of_cost"] as const)[Math.floor(random() * 3)]!;
  const profitMethod = (["markup", "margin"] as const)[Math.floor(random() * 2)]!;
  return {
    lines,
    taxRateBps: Math.floor(random() * 1200),
    context: {
      pricingMode: "cost_plus",
      overheadMethod,
      overheadRateCentsPerHour: Math.floor(random() * 20_000),
      overheadBps: Math.floor(random() * 3000),
      profitMethod,
      // Bounded below 100% for `margin` (above it there is no price at all);
      // the same bound is applied to `markup` here only so the two arms are
      // comparable across the same generated corpus.
      profitBps: Math.floor(random() * 9000),
      taxBasis: (["full_subtotal", "material_only", "none"] as const)[Math.floor(random() * 3)]!,
    },
  };
}

/**
 * THE CONTROL. The obvious implementation: round each share independently
 * against the total. It is what an author reaches for first, it looks right,
 * and it silently loses or gains cents — which is why the invariant above is
 * a test rather than a comment.
 */
function naiveProportionalAllocation(subtotalCents: number, weights: number[]): number[] {
  const weightSum = weights.reduce((sum, weight) => sum + weight, 0);
  if (weightSum === 0) {
    return weights.map(() => Math.round(subtotalCents / weights.length));
  }
  return weights.map((weight) => Math.round((subtotalCents * weight) / weightSum));
}

describe("Σ allocated line price == subtotal, EXACTLY (SC-004)", () => {
  const ITERATIONS = 1200;

  it(`holds over ${ITERATIONS} generated cost-plus estimates`, () => {
    const random = mulberry32(0x5f3759df);
    let estimatesWithMultipleBaseLines = 0;
    let estimatesWithMoney = 0;

    for (let iteration = 0; iteration < ITERATIONS; iteration += 1) {
      const { lines, context, taxRateBps } = generateEstimate(random);
      const totals = computeEstimateTotals(lines, taxRateBps, context);

      // Each of the four priced groups reconciles against its own reported
      // total, and the unpriced one carries nothing. Doing all five here
      // rather than only the base group is deliberate: an alternate that
      // silently loses a cent is the same defect on the same document.
      const groupSums: Record<string, number> = {};
      lines.forEach((line, index) => {
        const group = LINE_TYPE_GROUP[line.lineType ?? "standard"];
        groupSums[group] = (groupSums[group] ?? 0) + totals.linePriceCents[index]!;
      });

      const where = `iteration ${iteration} (${lines.length} lines, ${context.overheadMethod}/${context.profitMethod})`;
      expect(groupSums.base ?? 0, `base: ${where}`).toBe(totals.subtotalCents);
      expect(groupSums.alternate ?? 0, `alternate: ${where}`).toBe(totals.alternateTotalCents);
      expect(groupSums.optional ?? 0, `optional: ${where}`).toBe(totals.optionalTotalCents);
      expect(groupSums.unit_price ?? 0, `unit_price: ${where}`).toBe(totals.unitPriceTotalCents);
      expect(groupSums.unpriced ?? 0, `unpriced: ${where}`).toBe(0);

      const baseCount = lines.filter((line) => LINE_TYPE_GROUP[line.lineType ?? "standard"] === "base").length;
      if (baseCount > 1) estimatesWithMultipleBaseLines += 1;
      if (totals.subtotalCents > 0) estimatesWithMoney += 1;
    }

    // THE INVARIANT MUST NOT BE VACUOUS. A corpus of single-line or
    // zero-money estimates would satisfy the equality above trivially, and
    // "1200 iterations" would be a number rather than evidence.
    expect(estimatesWithMultipleBaseLines).toBeGreaterThan(ITERATIONS / 2);
    expect(estimatesWithMoney).toBeGreaterThan(ITERATIONS / 2);
  });

  it(`the naive proportional split FAILS on the same ${ITERATIONS} estimates — the generator can produce the failure`, () => {
    const random = mulberry32(0x5f3759df);
    let naiveMismatches = 0;
    let worstDriftCents = 0;
    let couldMismatch = 0;

    for (let iteration = 0; iteration < ITERATIONS; iteration += 1) {
      const { lines, context, taxRateBps } = generateEstimate(random);
      const totals = computeEstimateTotals(lines, taxRateBps, context);

      const baseCosts = lines
        .filter((line) => LINE_TYPE_GROUP[line.lineType ?? "standard"] === "base")
        .map((line) => line.costCents);
      // THE DENOMINATOR IS THE SUBSET THAT CAN FAIL AT ALL (review L3). With
      // one base line the naive split returns the whole subtotal and matches
      // by construction; with none, both sides are zero. Measured against the
      // whole corpus the observed rate reads 137/1200 = 11.4% against a 10%
      // threshold — seventeen iterations of margin, close enough that a
      // benign change to the generator (a seventh line type, a different
      // quantity range) would turn this red with a message about the CONTROL
      // rather than about the code. Against the ~725 estimates that have two
      // or more base lines it is ~19%, and the margin is wide.
      if (baseCosts.length > 1) couldMismatch += 1;
      const naive = naiveProportionalAllocation(totals.subtotalCents, baseCosts);
      const naiveSum = naive.reduce((sum, share) => sum + share, 0);
      if (naiveSum !== totals.subtotalCents) {
        naiveMismatches += 1;
        worstDriftCents = Math.max(worstDriftCents, Math.abs(naiveSum - totals.subtotalCents));
      }
    }

    // If this ever reads zero, the corpus stopped containing estimates whose
    // shares do not divide evenly — and the exact-allocation test above
    // stopped proving anything at the same moment.
    expect(couldMismatch, "the corpus must contain estimates a naive split COULD break on").toBeGreaterThan(ITERATIONS / 4);
    expect(naiveMismatches, "a naive split must break on this corpus, or the corpus is not testing the invariant").toBeGreaterThan(
      couldMismatch / 10,
    );
    expect(worstDriftCents).toBeGreaterThan(0);
  });

  it("the same corpus reconciles under line_markup too, where the allocation is a restatement", () => {
    // Under `line_markup` every line keeps its own price, so the invariant is
    // trivially true — and asserting it here is what would catch a future
    // "optimisation" that ran the allocation in both modes.
    const random = mulberry32(0x9e3779b9);
    for (let iteration = 0; iteration < 400; iteration += 1) {
      const { lines, taxRateBps } = generateEstimate(random);
      const totals = computeEstimateTotals(lines, taxRateBps, { ...NEUTRAL });
      lines.forEach((line, index) => {
        expect(totals.linePriceCents[index], `iteration ${iteration} line ${index}`).toBe(line.customerPriceCents);
      });
    }
  });
});

describe("allocateLargestRemainder, on its own", () => {
  it("gives 34/33/33 rather than 33/33/33 for a hundred cents in three shares", () => {
    expect(allocateLargestRemainder(100n, [1n, 1n, 1n])).toEqual([34n, 33n, 33n]);
  });

  it("breaks a remainder tie on the LOWER index, so the result never depends on the sort", () => {
    // Two identical weights and one cent to place: it must always be the
    // first, on every engine, every run.
    expect(allocateLargestRemainder(1n, [5n, 5n])).toEqual([1n, 0n]);
    expect(allocateLargestRemainder(7n, [2n, 2n, 2n])).toEqual([3n, 2n, 2n]);
  });

  it("refuses a negative weight and refuses to allocate money across no shares", () => {
    expect(() => allocateLargestRemainder(100n, [1n, -1n])).toThrow(/non-negative/);
    expect(() => allocateLargestRemainder(100n, [])).toThrow(/zero shares/);
    expect(allocateLargestRemainder(0n, [])).toEqual([]);
  });

  it("is exact at a magnitude that would have left float arithmetic long ago", () => {
    // Past Number.MAX_SAFE_INTEGER on the product, which is the reason the
    // whole computation is BigInt rather than a `Math.round` of a float.
    const total = 9_007_199_254_740_993n;
    const weights = [3n, 5n, 7n, 11n];
    const shares = allocateLargestRemainder(total, weights);
    expect(shares.reduce((sum, share) => sum + share, 0n)).toBe(total);
  });
});
