/**
 * T088 — matching by trade classification and service area, as a pure rule.
 *
 * `matchesConfiguredWork` is the one place that answers "is this work this
 * company could bid", and the page and the domain both call it rather than
 * each having an opinion. It carries no database, so the rule is checkable on
 * its own — including the cases that are easy to get backwards.
 *
 * FR-038 IS WHY THE STRICT CASES ARE STRICT. The FTC's HomeAdvisor order
 * rested on claims that leads matched providers' services and geography;
 * presenting a solicitation as a match when nothing in it says it is inside
 * the contractor's area is the same claim, made by a product instead of a
 * salesperson.
 */
import { describe, expect, it } from "vitest";
import type { Opportunity } from "@/db/schema/opportunity";
import { matchesConfiguredWork, type OpportunityConfiguration } from "./index";

type Candidate = Pick<Opportunity, "naicsCode" | "placeOfPerformanceState" | "placeOfPerformanceCounty">;

const roofingInTexas: Candidate = {
  naicsCode: "238160",
  placeOfPerformanceState: "TX",
  placeOfPerformanceCounty: null,
};

function configuration(overrides: Partial<OpportunityConfiguration> = {}): OpportunityConfiguration {
  const base = {
    tradeClassificationCodes: ["238160"],
    serviceAreaStates: ["TX"],
    serviceAreaCounties: [] as string[],
    ...overrides,
  };
  const missing: OpportunityConfiguration["missing"] = [];
  if (base.tradeClassificationCodes.length === 0) missing.push("trade_classification");
  if (base.serviceAreaStates.length === 0 && base.serviceAreaCounties.length === 0) missing.push("service_area");
  return { ...base, missing, configured: missing.length === 0 };
}

describe("trade classification", () => {
  it("matches the configured code", () => {
    expect(matchesConfiguredWork(roofingInTexas, configuration())).toBe(true);
  });

  it("does not match another trade, however near it is", () => {
    // 238170 is siding. A roofer who has not said they bid siding is not shown
    // siding work, whatever else lines up.
    expect(matchesConfiguredWork({ ...roofingInTexas, naicsCode: "238170" }, configuration())).toBe(false);
  });

  it("does not match a code by PREFIX — 2381 is not 238160", () => {
    // Exact match, deliberately: a prefix rule would quietly widen a
    // contractor's declared trade into a whole subsector.
    expect(matchesConfiguredWork(roofingInTexas, configuration({ tradeClassificationCodes: ["2381"] }))).toBe(false);
  });

  it("does not match a solicitation with no trade classification at all", () => {
    expect(matchesConfiguredWork({ ...roofingInTexas, naicsCode: null }, configuration())).toBe(false);
    expect(matchesConfiguredWork({ ...roofingInTexas, naicsCode: "  " }, configuration())).toBe(false);
  });

  it("matches any of several configured codes", () => {
    const both = configuration({ tradeClassificationCodes: ["238160", "238170"] });
    expect(matchesConfiguredWork(roofingInTexas, both)).toBe(true);
    expect(matchesConfiguredWork({ ...roofingInTexas, naicsCode: "238170" }, both)).toBe(true);
    expect(matchesConfiguredWork({ ...roofingInTexas, naicsCode: "236220" }, both)).toBe(false);
  });
});

describe("service area", () => {
  it("matches a configured state", () => {
    expect(matchesConfiguredWork(roofingInTexas, configuration({ serviceAreaStates: ["OK", "TX"] }))).toBe(true);
  });

  it("does not match a state outside it", () => {
    expect(
      matchesConfiguredWork({ ...roofingInTexas, placeOfPerformanceState: "CA" }, configuration()),
    ).toBe(false);
  });

  it("compares state codes case-insensitively, because a source may publish either", () => {
    expect(matchesConfiguredWork({ ...roofingInTexas, placeOfPerformanceState: "tx" }, configuration())).toBe(true);
  });

  it("matches a county by its `ST:County` form, and NOT by a bare county name", () => {
    const counties = configuration({ serviceAreaStates: [], serviceAreaCounties: ["TX:Bell"] });
    expect(
      matchesConfiguredWork(
        { ...roofingInTexas, placeOfPerformanceState: null, placeOfPerformanceCounty: "TX:Bell" },
        counties,
      ),
    ).toBe(true);
    // The prefix is the whole point: Washington County exists in thirty
    // states, and a bare name would match all of them.
    expect(
      matchesConfiguredWork(
        { ...roofingInTexas, placeOfPerformanceState: null, placeOfPerformanceCounty: "Bell" },
        counties,
      ),
    ).toBe(false);
    expect(
      matchesConfiguredWork(
        { ...roofingInTexas, placeOfPerformanceState: null, placeOfPerformanceCounty: "OK:Bell" },
        counties,
      ),
    ).toBe(false);
  });

  it("is a UNION of states and counties, because a company covering a state plus one county elsewhere means both", () => {
    const mixed = configuration({ serviceAreaStates: ["TX"], serviceAreaCounties: ["NM:Bernalillo"] });
    expect(matchesConfiguredWork(roofingInTexas, mixed)).toBe(true);
    expect(
      matchesConfiguredWork(
        { ...roofingInTexas, placeOfPerformanceState: "NM", placeOfPerformanceCounty: "NM:Bernalillo" },
        mixed,
      ),
    ).toBe(true);
    // ...and an intersection would have matched neither, which is the reading
    // this case exists to rule out.
    expect(
      matchesConfiguredWork({ ...roofingInTexas, placeOfPerformanceState: "NM" }, mixed),
    ).toBe(false);
  });

  it("does not match a solicitation whose place of performance is unknown", () => {
    // It cannot be SHOWN to be inside the contractor's area, and presenting it
    // as a match is the geography claim FR-038 measures against the FTC's
    // HomeAdvisor order.
    expect(
      matchesConfiguredWork(
        { ...roofingInTexas, placeOfPerformanceState: null, placeOfPerformanceCounty: null },
        configuration(),
      ),
    ).toBe(false);
  });
});

describe("an unconfigured company matches nothing, and that is a different fact from an empty feed", () => {
  it("matches nothing without a trade classification", () => {
    const gap = configuration({ tradeClassificationCodes: [] });
    expect(gap.configured).toBe(false);
    expect(gap.missing).toEqual(["trade_classification"]);
    expect(matchesConfiguredWork(roofingInTexas, gap)).toBe(false);
  });

  it("matches nothing without a service area", () => {
    const gap = configuration({ serviceAreaStates: [], serviceAreaCounties: [] });
    expect(gap.missing).toEqual(["service_area"]);
    expect(matchesConfiguredWork(roofingInTexas, gap)).toBe(false);
  });

  it("names both gaps when both are open", () => {
    const gap = configuration({ tradeClassificationCodes: [], serviceAreaStates: [], serviceAreaCounties: [] });
    expect(gap.missing).toEqual(["trade_classification", "service_area"]);
  });

  it("counts states OR counties as a service area — FR-033d's 'and/or', not 'and'", () => {
    expect(configuration({ serviceAreaStates: [], serviceAreaCounties: ["TX:Bell"] }).configured).toBe(true);
    expect(configuration({ serviceAreaStates: ["TX"], serviceAreaCounties: [] }).configured).toBe(true);
  });
});
