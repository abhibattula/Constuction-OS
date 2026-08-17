/**
 * T019 — burdened crew maths, and the published labour spread that is the
 * whole argument for having a crew model at all.
 *
 * EVERY EXPECTED FIGURE BELOW IS HAND-DERIVED, and the arithmetic is written
 * out beside it. Not one of them was captured from a run of the code under
 * test: an expectation computed by calling the function it exists to check is
 * not an expectation, it is a tautology with a green tick. The fixtures are
 * chosen so the arithmetic is short enough to do on paper — a crew of 4 at
 * $32.00/hr with 42% burden over an 8-hour day is $1,454.08 a day exactly,
 * with no rounding anywhere, which is what makes the derived unit costs below
 * checkable by eye.
 */
import { describe, expect, it } from "vitest";
import {
  crewHoursPerUnit,
  derivedLaborCostCents,
  isDerivedLaborStale,
  LaborError,
  loadedDailyCostCents,
  loadedHourlyCostCents,
  type CrewCostInputs,
} from "./labor";

/**
 * A four-person crew at $32.00/hr with a 42% burden — the order of magnitude
 * research.md D3 records for roofing, where workers' compensation alone is
 * quoted at $15-50 per $100 of payroll.
 *
 *   loaded hourly = 4 x 3200 x 1.42 = 12800 x 1.42 = 18176 cents
 *   loaded daily  = 18176 x 8       = 145408 cents  ($1,454.08)
 */
const CREW: CrewCostInputs = { size: 4, baseHourlyCents: 3200, burdenBps: 4200, hoursPerDay: 8 };
const CREW_LOADED_HOURLY_CENTS = 18_176;
const CREW_LOADED_DAILY_CENTS = 145_408;

describe("loaded crew cost", () => {
  it("multiplies size, wage and burden into one crew-hour", () => {
    expect(loadedHourlyCostCents(CREW)).toBe(CREW_LOADED_HOURLY_CENTS);
  });

  it("multiplies that again by the paid day", () => {
    expect(loadedDailyCostCents(CREW)).toBe(CREW_LOADED_DAILY_CENTS);
  });

  it("is the bare wage bill when nothing is burdened", () => {
    // 4 x 3200 = 12800/hr; x 8 = 102400/day. The burden is the ONLY
    // difference between this and the fixture above, which is the point:
    // a contractor who leaves burden at zero is quoting their wage, not
    // their cost, and is short $43,008 a day per 100 crew-days.
    expect(loadedHourlyCostCents({ ...CREW, burdenBps: 0 })).toBe(12_800);
    expect(loadedDailyCostCents({ ...CREW, burdenBps: 0 })).toBe(102_400);
  });

  it("carries a burden past 100% without saturating", () => {
    // 12800 x (1 + 1.5) = 12800 x 2.5 = 32000. bps, not a percentage byte
    // (research.md D3) — a burden over 100% is unusual but expressible.
    expect(loadedHourlyCostCents({ ...CREW, burdenBps: 15_000 })).toBe(32_000);
  });

  it("honours a part day at the column's two decimal places", () => {
    // 18176 x 7.5 = 136320. `hours_per_day` is numeric(4,2), so 7.5 is
    // exact rather than a float that lands at 7.499999.
    expect(loadedDailyCostCents({ ...CREW, hoursPerDay: 7.5 })).toBe(136_320);
    // 18176 x 6.25 = 113600.
    expect(loadedDailyCostCents({ ...CREW, hoursPerDay: 6.25 })).toBe(113_600);
  });

  it("rounds a half-cent up rather than to even", () => {
    // 1 x 100 x (1 + 0.0005) = 100.05 -> 100. One bps lower is the tie:
    // size 1, wage 100, burden 50 bps gives 100.5 exactly on the DAILY
    // figure at hours_per_day = 1, which must go to 101, not 100.
    expect(loadedHourlyCostCents({ size: 1, baseHourlyCents: 1000, burdenBps: 5, hoursPerDay: 1 })).toBe(1001); // 1000 x 1.0005 = 1000.5 -> 1001
    expect(loadedDailyCostCents({ size: 1, baseHourlyCents: 1000, burdenBps: 5, hoursPerDay: 1 })).toBe(1001);
    // 1000 x 1.0004 = 1000.4 -> 1000. The neighbouring bps, so the case
    // above cannot pass by rounding everything up.
    expect(loadedHourlyCostCents({ size: 1, baseHourlyCents: 1000, burdenBps: 4, hoursPerDay: 1 })).toBe(1000);
  });

  it("rounds the daily figure from its own exact expression, not from the rounded hourly", () => {
    // size 3, wage 333, burden 1 bps, 8-hour day.
    //   hourly = 999 x 1.0001   =  999.0999 -> 999
    //   daily  = 7992 x 1.0001  = 7992.7992 -> 7993
    // 8 x 999 is 7992, so a daily computed by multiplying the ROUNDED
    // hourly would be a cent short. Each figure is the rule in
    // data-model.md rounded exactly once; neither is defined in terms of
    // the other, and this case is what says so.
    const crew: CrewCostInputs = { size: 3, baseHourlyCents: 333, burdenBps: 1, hoursPerDay: 8 };
    expect(loadedHourlyCostCents(crew)).toBe(999);
    expect(loadedDailyCostCents(crew)).toBe(7993);
  });

  it("refuses a crew that cannot cost anything, naming the field", () => {
    expect(() => loadedHourlyCostCents({ ...CREW, size: 0 })).toThrow(LaborError);
    expect(() => loadedHourlyCostCents({ ...CREW, size: 0 })).toThrow(/size/i);
    expect(() => loadedDailyCostCents({ ...CREW, hoursPerDay: 0 })).toThrow(/hours per day/i);
    expect(() => loadedHourlyCostCents({ ...CREW, burdenBps: -1 })).toThrow(/burden/i);
    expect(() => loadedHourlyCostCents({ ...CREW, baseHourlyCents: -1 })).toThrow(/base hourly/i);
    expect(() => loadedHourlyCostCents({ ...CREW, size: 2.5 })).toThrow(/whole number/i);
  });
});

/**
 * THE PUBLISHED SPREAD (T019). Industry labour tables put a straightforward
 * walkable asphalt tear-off-and-install at roughly 54.2 crew-minutes per
 * square, and the hardest banded case — steep, multi-storey, multi-layer — at
 * roughly 156.5. That is a 2.89x spread in LABOUR ALONE on the same roof
 * area, and it is the entire reason this feature exists: the shipped model
 * had one blended unit cost per square and could not express the difference,
 * so it quoted both jobs identically and lost money on every one of the
 * second kind.
 *
 * Pinned on BOTH derivation bases, because the two must agree about the same
 * physical fact. An 8-hour crew-day is 480 minutes:
 *
 *   production rate  = 480 / 54.2  = 8.856088... -> 8.856  sq per day
 *                      480 / 156.5 = 3.067092... -> 3.067  sq per day
 *   crew-hours/unit  = 54.2 / 60   = 0.903333... -> 0.9033 crew-hours
 *                      156.5 / 60  = 2.608333... -> 2.6083 crew-hours
 *
 * (rounded to each column's own precision: numeric(10,3) and numeric(10,4)).
 */
const EASY_MINUTES_PER_SQUARE = 54.2;
const HARD_MINUTES_PER_SQUARE = 156.5;
const PUBLISHED_RATIO = 2.89;

describe("the 54.2 vs 156.5 labour-minutes-per-square spread", () => {
  it("reproduces a 2.89x labour cost ratio on the production basis", () => {
    // 145408 / 8.856 = 16419.1508... -> 16419
    const easy = derivedLaborCostCents(CREW, { basis: "crew_production", productionRate: 8.856 });
    // 145408 / 3.067 = 47410.4988... -> 47410
    const hard = derivedLaborCostCents(CREW, { basis: "crew_production", productionRate: 3.067 });

    expect(easy).toBe(16_419);
    expect(hard).toBe(47_410);
    // 47410 / 16419 = 2.887508... -> 2.89, and 156.5 / 54.2 = 2.887454...
    expect(Number((hard / easy).toFixed(2))).toBe(PUBLISHED_RATIO);
    expect(Number((HARD_MINUTES_PER_SQUARE / EASY_MINUTES_PER_SQUARE).toFixed(2))).toBe(PUBLISHED_RATIO);
  });

  it("reproduces the same ratio on the crew-hours basis", () => {
    // 0.9033 x 18176 = 16418.3808 -> 16418
    const easy = derivedLaborCostCents(CREW, { basis: "crew_hours", crewHoursPerUnit: 0.9033 });
    // 2.6083 x 18176 = 47408.4608 -> 47408
    const hard = derivedLaborCostCents(CREW, { basis: "crew_hours", crewHoursPerUnit: 2.6083 });

    expect(easy).toBe(16_418);
    expect(hard).toBe(47_408);
    // 47408 / 16418 = 2.887563... -> 2.89
    expect(Number((hard / easy).toFixed(2))).toBe(PUBLISHED_RATIO);
  });

  it("prices a 22-square roof $6,818.02 apart on labour alone", () => {
    // The demo tenant's roof is 22 squares. On the easy band that is
    // 22 x 16419 = 361218 cents; on the hard band 22 x 47410 = 1043020.
    // The difference is 681802 cents — $6,818.02 of labour the shipped
    // single-rate model charged neither more nor less for.
    const easy = derivedLaborCostCents(CREW, { basis: "crew_production", productionRate: 8.856 });
    const hard = derivedLaborCostCents(CREW, { basis: "crew_production", productionRate: 3.067 });
    expect(22 * easy).toBe(361_218);
    expect(22 * hard).toBe(1_043_020);
    expect(22 * hard - 22 * easy).toBe(681_802);
  });
});

describe("derived labour cost", () => {
  it("divides the loaded DAILY cost by daily production", () => {
    // 145408 / 8 = 18176 exactly: a crew that finishes 8 units a day puts
    // one loaded hour into each. spec.md AS4, in one line.
    expect(derivedLaborCostCents(CREW, { basis: "crew_production", productionRate: 8 })).toBe(18_176);
    // 145408 / 20 = 7270.4 -> 7270
    expect(derivedLaborCostCents(CREW, { basis: "crew_production", productionRate: 20 })).toBe(7270);
    // 145408 / 32 = 4544 exactly
    expect(derivedLaborCostCents(CREW, { basis: "crew_production", productionRate: 32 })).toBe(4544);
  });

  it("multiplies the loaded HOURLY cost by crew-hours per unit", () => {
    // 18176 x 1 = 18176; x 0.5 = 9088; x 2 = 36352
    expect(derivedLaborCostCents(CREW, { basis: "crew_hours", crewHoursPerUnit: 1 })).toBe(18_176);
    expect(derivedLaborCostCents(CREW, { basis: "crew_hours", crewHoursPerUnit: 0.5 })).toBe(9088);
    expect(derivedLaborCostCents(CREW, { basis: "crew_hours", crewHoursPerUnit: 2 })).toBe(36_352);
  });

  it("agrees with itself across the two bases when the rates describe the same day", () => {
    // 8 units a day at 8 hours a day IS one crew-hour per unit, so both
    // bases must land on the same cent. They are separate code paths with
    // separate roundings; this is the case that says they cannot drift.
    const viaProduction = derivedLaborCostCents(CREW, { basis: "crew_production", productionRate: 8 });
    const viaHours = derivedLaborCostCents(CREW, { basis: "crew_hours", crewHoursPerUnit: 1 });
    expect(viaProduction).toBe(18_176);
    expect(viaHours).toBe(18_176);
  });

  it("treats crew-hours as CREW-hours, never person-hours", () => {
    // The same wage and burden, one person instead of four, at one
    // crew-hour per unit: 1 x 3200 x 1.42 = 4544. If the module read the
    // column as person-hours it would multiply by size a second time and
    // return 18176 for this crew — a labour estimate four times too big,
    // which is exactly the ambiguity the column's name exists to close.
    const solo: CrewCostInputs = { ...CREW, size: 1 };
    expect(derivedLaborCostCents(solo, { basis: "crew_hours", crewHoursPerUnit: 1 })).toBe(4544);
    expect(derivedLaborCostCents(CREW, { basis: "crew_hours", crewHoursPerUnit: 1 })).toBe(18_176);
  });

  it("refuses a rate that would divide by zero or run backwards", () => {
    expect(() => derivedLaborCostCents(CREW, { basis: "crew_production", productionRate: 0 })).toThrow(LaborError);
    expect(() => derivedLaborCostCents(CREW, { basis: "crew_production", productionRate: 0 })).toThrow(/production rate/i);
    expect(() => derivedLaborCostCents(CREW, { basis: "crew_production", productionRate: -1 })).toThrow(/production rate/i);
    expect(() => derivedLaborCostCents(CREW, { basis: "crew_hours", crewHoursPerUnit: 0 })).toThrow(/crew-hours/i);
    expect(() => derivedLaborCostCents(CREW, { basis: "crew_hours", crewHoursPerUnit: -0.5 })).toThrow(/crew-hours/i);
  });
});

describe("crew-hours per unit", () => {
  it("is the stored column on the crew-hours basis", () => {
    expect(crewHoursPerUnit(CREW, { basis: "crew_hours", crewHoursPerUnit: 2.6083 })).toBe(2.6083);
  });

  it("is hours per day over daily production on the production basis", () => {
    // 8 / 8 = 1; 8 / 16 = 0.5; 8 / 32 = 0.25.
    expect(crewHoursPerUnit(CREW, { basis: "crew_production", productionRate: 8 })).toBe(1);
    expect(crewHoursPerUnit(CREW, { basis: "crew_production", productionRate: 16 })).toBe(0.5);
    expect(crewHoursPerUnit(CREW, { basis: "crew_production", productionRate: 32 })).toBe(0.25);
  });

  it("recovers the published minutes per square from the production rate", () => {
    // 8 / 8.856 = 0.903342... crew-hours = 54.2005... minutes, i.e. the
    // 54.2 the rate was derived from, back again. Per-labour-hour overhead
    // (FR-005/FR-017) reads this number, so an item on the production
    // basis must not report zero hours.
    const hours = crewHoursPerUnit(CREW, { basis: "crew_production", productionRate: 8.856 });
    expect(Number((hours * 60).toFixed(1))).toBe(EASY_MINUTES_PER_SQUARE);
    const hardHours = crewHoursPerUnit(CREW, { basis: "crew_production", productionRate: 3.067 });
    expect(Number((hardHours * 60).toFixed(1))).toBe(HARD_MINUTES_PER_SQUARE);
  });

  it("is unrounded, so the line rounds exactly once", () => {
    // 8 / 3 = 2.6666...; contracts/api.md §1 step 10 rounds
    // `quantity x crew_hours_per_unit` at the LINE, to 2 places. Rounding
    // here as well would round twice and lose hours on a small item.
    expect(crewHoursPerUnit(CREW, { basis: "crew_production", productionRate: 3 })).toBeCloseTo(2.6666666, 6);
    expect(crewHoursPerUnit(CREW, { basis: "crew_production", productionRate: 3 })).not.toBe(2.67);
  });

  it("refuses the same inputs the cost derivation refuses", () => {
    expect(() => crewHoursPerUnit(CREW, { basis: "crew_production", productionRate: 0 })).toThrow(LaborError);
    expect(() => crewHoursPerUnit({ ...CREW, hoursPerDay: 0 }, { basis: "crew_hours", crewHoursPerUnit: 1 })).toThrow(LaborError);
  });
});

/**
 * FR-003's flag, pinned on its own terms rather than through the domain
 * module that uses it — both boundary cases below survived a mutation run
 * against `derived-labor.test.ts` alone, because a database fixture cannot
 * easily produce two timestamps one millisecond apart or a NULL one.
 */
describe("derived labour staleness", () => {
  const CREW_TOUCHED = new Date("2026-08-17T12:00:00.000Z");

  it("treats a row that cannot say when it was derived as stale", () => {
    // `labor_cost_source = 'derived'` with no timestamp is a row claiming
    // to follow a crew while unable to say since when. That is not
    // something to present as current.
    expect(isDerivedLaborStale(null, CREW_TOUCHED)).toBe(true);
  });

  it("is stale once the crew has been touched since the derivation", () => {
    expect(isDerivedLaborStale(new Date("2026-08-16T12:00:00.000Z"), CREW_TOUCHED)).toBe(true);
    expect(isDerivedLaborStale(new Date(CREW_TOUCHED.getTime() - 1), CREW_TOUCHED)).toBe(true);
  });

  it("is fresh when the derivation is the later of the two", () => {
    expect(isDerivedLaborStale(new Date("2026-08-18T12:00:00.000Z"), CREW_TOUCHED)).toBe(false);
    expect(isDerivedLaborStale(new Date(CREW_TOUCHED.getTime() + 1), CREW_TOUCHED)).toBe(false);
  });

  it("treats equal timestamps as FRESH", () => {
    // The recompute and the crew edit that provoked it can land in the same
    // transaction and share a timestamp. Calling that stale would leave a
    // permanent warning that no recompute could ever clear.
    expect(isDerivedLaborStale(new Date(CREW_TOUCHED.getTime()), CREW_TOUCHED)).toBe(false);
  });
});
