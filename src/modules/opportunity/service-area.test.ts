/**
 * T089a / FR-033d — the service area and trade classification, parsed.
 *
 * These three lists are the only thing standing between a contractor and a
 * blank opportunities page, and every failure mode here is silent: a state
 * typed `TZ`, a NAICS code typed `23816`, a county typed `Bell` with no state
 * on it. All three store cleanly, match nothing, and explain nothing. The
 * refusal naming the entry is the whole value.
 */
import { describe, expect, it } from "vitest";
import {
  formatEntries,
  parseCountyCodes,
  parseNaicsCodes,
  parseStateCodes,
  ServiceAreaFormatError,
  splitEntries,
  US_STATE_CODES,
} from "./service-area";

describe("splitting what somebody typed", () => {
  it("takes commas, newlines and semicolons, because a paste from a spreadsheet uses whichever it uses", () => {
    expect(splitEntries("TX, OK\nNM; AR")).toEqual(["TX", "OK", "NM", "AR"]);
  });

  it("drops the empties a trailing comma leaves behind", () => {
    expect(splitEntries("TX,,  ,OK,")).toEqual(["TX", "OK"]);
  });

  it("is empty for an empty box, which is what NOT CONFIGURED looks like", () => {
    expect(splitEntries("   ")).toEqual([]);
  });
});

describe("states", () => {
  it("upper-cases and de-duplicates, keeping the order somebody typed", () => {
    expect(parseStateCodes("tx, OK, tx")).toEqual(["TX", "OK"]);
  });

  it("returns null for nothing entered — not configured, which is a different state from matching nothing", () => {
    expect(parseStateCodes("")).toBeNull();
    expect(parseStateCodes([])).toBeNull();
  });

  it("refuses a code that is not a state, naming the entry", () => {
    const error = (() => {
      try {
        parseStateCodes("TX, TZ");
      } catch (caught) {
        return caught as ServiceAreaFormatError;
      }
      throw new Error("expected a refusal");
    })();
    expect(error).toBeInstanceOf(ServiceAreaFormatError);
    expect(error.entry).toBe("TZ");
    expect(error.message).toContain("TZ");
    expect(error.message).toContain("two-letter");
  });

  it("refuses a state's full name, because the column stores codes and a name would match nothing", () => {
    expect(() => parseStateCodes("Texas")).toThrow(ServiceAreaFormatError);
  });

  it("covers the territories, which post federal solicitations too", () => {
    expect(parseStateCodes("PR, GU, VI")).toEqual(["PR", "GU", "VI"]);
    expect(US_STATE_CODES).toContain("DC");
    // Fifty states, DC, and five territories.
    expect(US_STATE_CODES).toHaveLength(56);
  });
});

describe("counties", () => {
  it("takes the ST:County form and normalises the state half", () => {
    expect(parseCountyCodes("tx:Bell, NM:Bernalillo")).toEqual(["TX:Bell", "NM:Bernalillo"]);
  });

  it("refuses a bare county name, and the refusal says why the prefix exists", () => {
    const error = (() => {
      try {
        parseCountyCodes("Washington");
      } catch (caught) {
        return caught as ServiceAreaFormatError;
      }
      throw new Error("expected a refusal");
    })();
    expect(error.message).toContain("STATE:County");
    expect(error.message).toContain("thirty states");
  });

  it("refuses a prefix that is not a state", () => {
    expect(() => parseCountyCodes("ZZ:Bell")).toThrow(/not a US state/);
  });

  it("refuses a state with no county after it", () => {
    expect(() => parseCountyCodes("TX:")).toThrow(ServiceAreaFormatError);
    expect(() => parseCountyCodes("TX:   ")).toThrow(ServiceAreaFormatError);
  });

  it("returns null for an empty box", () => {
    expect(parseCountyCodes("")).toBeNull();
  });
});

describe("trade classification", () => {
  it("takes NAICS codes and keeps them as digits", () => {
    expect(parseNaicsCodes("238160, 238170")).toEqual(["238160", "238170"]);
  });

  it("refuses anything that is not a code, naming it and naming roofing's", () => {
    const error = (() => {
      try {
        parseNaicsCodes("roofing");
      } catch (caught) {
        return caught as ServiceAreaFormatError;
      }
      throw new Error("expected a refusal");
    })();
    expect(error.entry).toBe("roofing");
    expect(error.message).toContain("238160");
  });

  it("refuses a code that is too long or too short to be one", () => {
    expect(() => parseNaicsCodes("2")).toThrow(ServiceAreaFormatError);
    expect(() => parseNaicsCodes("2381600")).toThrow(ServiceAreaFormatError);
  });

  it("accepts a shorter sector code, because a contractor may bid a whole subsector", () => {
    expect(parseNaicsCodes("2381")).toEqual(["2381"]);
  });

  it("returns null for an empty box", () => {
    expect(parseNaicsCodes("")).toBeNull();
  });
});

describe("rendering a stored list back into the box it was typed in", () => {
  it("round-trips", () => {
    expect(parseStateCodes(formatEntries(["TX", "OK"]))).toEqual(["TX", "OK"]);
    expect(parseCountyCodes(formatEntries(["TX:Bell"]))).toEqual(["TX:Bell"]);
    expect(parseNaicsCodes(formatEntries(["238160"]))).toEqual(["238160"]);
  });

  it("renders an unconfigured list as an empty box, not as the word null", () => {
    expect(formatEntries(null)).toBe("");
  });
});
