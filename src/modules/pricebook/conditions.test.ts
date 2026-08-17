/**
 * T018 — the condition predicate evaluator: whether it matched, the human
 * sentence saying why, and which measurement fields it could not read.
 *
 * The third is the one worth the most. research.md D6: "The `missingVars`
 * return is what turns a silently absent modifier into an explainable one:
 * 'steep-slope did not apply because this report records no storey count.'"
 * A charge that is not on an estimate looks identical whether it did not
 * apply or could not be checked, and those are different things to tell an
 * estimator.
 *
 * Pure module, no env, no DB.
 */
import { describe, expect, it } from "vitest";
import { buildFormulaValues, type FormulaValues } from "./formula";
import {
  ALWAYS,
  ConditionError,
  conditionFormOf,
  describeCondition,
  evaluateCondition,
  parseConditionPredicate,
  predicateFromForm,
  requireConditionPredicate,
  variableLabel,
  type ConditionPredicate,
} from "./conditions";

/** A 10/12, two-storey, two-layer roof — the job US1's independent test prices. */
const steepTwoStorey = buildFormulaValues({
  squares: 20,
  total_area_sqft: 2000,
  pitch_rise: 10,
  stories: 2,
  layer_count: 2,
  access_rating: 3,
});

/** The same roof at 6/12, single storey, single layer. */
const shallow = buildFormulaValues({
  squares: 20,
  total_area_sqft: 2000,
  pitch_rise: 6,
  stories: 1,
  layer_count: 1,
  access_rating: 1,
});

const steepBand: ConditionPredicate = { kind: "between", var: "pitch_rise", lower: 7, upper: 9 };
const steepGt: ConditionPredicate = { kind: "compare", var: "pitch_rise", op: "gte", value: 10 };
const twoStorey: ConditionPredicate = { kind: "compare", var: "stories", op: "gte", value: 2 };
const multiLayer: ConditionPredicate = { kind: "compare", var: "layer_count", op: "gt", value: 1 };

describe("compare", () => {
  it("evaluates each operator", () => {
    const cases: [ConditionPredicate, boolean][] = [
      [{ kind: "compare", var: "pitch_rise", op: "gte", value: 10 }, true],
      [{ kind: "compare", var: "pitch_rise", op: "gte", value: 11 }, false],
      [{ kind: "compare", var: "pitch_rise", op: "gt", value: 10 }, false],
      [{ kind: "compare", var: "pitch_rise", op: "lt", value: 12 }, true],
      [{ kind: "compare", var: "pitch_rise", op: "lte", value: 10 }, true],
      [{ kind: "compare", var: "pitch_rise", op: "eq", value: 10 }, true],
      [{ kind: "compare", var: "pitch_rise", op: "neq", value: 10 }, false],
    ];
    for (const [predicate, expected] of cases) {
      expect(evaluateCondition(predicate, steepTwoStorey).matched, JSON.stringify(predicate)).toBe(expected);
    }
  });

  it("names the field, its value and the threshold, on a match and on a miss", () => {
    expect(evaluateCondition(steepGt, steepTwoStorey).reason).toBe("pitch rise is 10, which is at least 10");
    expect(evaluateCondition(steepGt, shallow).reason).toBe("pitch rise is 6, which is not at least 10");
  });

  it("reports no missing variables when it could read everything", () => {
    expect(evaluateCondition(steepGt, steepTwoStorey).missingVars).toEqual([]);
    expect(evaluateCondition(steepGt, shallow).missingVars).toEqual([]);
  });
});

describe("between is inclusive at both ends", () => {
  it("holds at the lower bound, the upper bound and in between", () => {
    for (const rise of [7, 8, 9]) {
      expect(evaluateCondition(steepBand, buildFormulaValues({ pitch_rise: rise })).matched, `${rise}/12`).toBe(true);
    }
    // Xactimate's RFG STEEP band is 7/12 through 9/12 and a 9/12 roof is in
    // it — an exclusive upper bound would drop a whole pitch out of the band.
    for (const rise of [6, 10]) {
      expect(evaluateCondition(steepBand, buildFormulaValues({ pitch_rise: rise })).matched, `${rise}/12`).toBe(false);
    }
  });

  it("says which band it was", () => {
    expect(evaluateCondition(steepBand, buildFormulaValues({ pitch_rise: 8 })).reason).toBe(
      "pitch rise is 8, which is between 7 and 9",
    );
    expect(evaluateCondition(steepBand, buildFormulaValues({ pitch_rise: 4 })).reason).toBe(
      "pitch rise is 4, which is not between 7 and 9",
    );
  });
});

describe("all / any / not / always", () => {
  it("always applies, and says so", () => {
    const result = evaluateCondition(ALWAYS, {});
    expect(result).toEqual({ matched: true, reason: "it applies to every job", missingVars: [] });
  });

  it("all holds only when every clause does, and names the decisive one when it does not", () => {
    const both: ConditionPredicate = { kind: "all", of: [steepGt, twoStorey] };
    expect(evaluateCondition(both, steepTwoStorey)).toMatchObject({
      matched: true,
      reason: "pitch rise is 10, which is at least 10 and number of stories is 2, which is at least 2",
    });
    // On a single-storey steep roof it is the STOREY clause that decided it,
    // and that is the sentence a contractor needs — not "the condition did
    // not match".
    const singleStorey = buildFormulaValues({ pitch_rise: 10, stories: 1 });
    expect(evaluateCondition(both, singleStorey)).toMatchObject({
      matched: false,
      reason: "number of stories is 1, which is not at least 2",
    });
  });

  it("any holds when one clause does, and names the one that did", () => {
    const either: ConditionPredicate = { kind: "any", of: [steepBand, steepGt] };
    expect(evaluateCondition(either, steepTwoStorey)).toMatchObject({
      matched: true,
      reason: "pitch rise is 10, which is at least 10",
    });
    expect(evaluateCondition(either, shallow)).toMatchObject({ matched: false });
    expect(evaluateCondition(either, shallow).reason).toContain("none of these held");
  });

  it("not inverts a definite answer", () => {
    const notSteep: ConditionPredicate = { kind: "not", of: steepGt };
    expect(evaluateCondition(notSteep, shallow).matched).toBe(true);
    expect(evaluateCondition(notSteep, steepTwoStorey).matched).toBe(false);
    expect(evaluateCondition(notSteep, shallow).reason).toBe(
      "it is not the case that pitch rise is 6, which is not at least 10",
    );
  });

  it("nests to the shape a real condition band needs", () => {
    const steepMultiLayerTwoStorey: ConditionPredicate = {
      kind: "all",
      of: [{ kind: "any", of: [steepBand, steepGt] }, twoStorey, multiLayer],
    };
    expect(evaluateCondition(steepMultiLayerTwoStorey, steepTwoStorey).matched).toBe(true);
    expect(evaluateCondition(steepMultiLayerTwoStorey, shallow).matched).toBe(false);
  });
});

describe("missingVars: a field nobody measured is UNKNOWN, never false and never true", () => {
  it("does not match, and names the field, when the predicate's variable is absent", () => {
    const noStories = buildFormulaValues({ pitch_rise: 10 });
    const result = evaluateCondition(twoStorey, noStories);
    expect(result.matched).toBe(false);
    expect(result.missingVars).toEqual(["stories"]);
    // The sentence research.md D6 asks for, more or less verbatim.
    expect(result.reason).toBe("this report records no number of stories");
  });

  it("distinguishes 'does not apply' from 'could not be checked' — both are matched:false", () => {
    // The whole reason `missingVars` exists: these two look identical to a
    // caller reading `matched` alone, and they are different things to tell
    // an estimator about a charge that is not on their estimate.
    const doesNotApply = evaluateCondition(twoStorey, buildFormulaValues({ stories: 1 }));
    const couldNotCheck = evaluateCondition(twoStorey, buildFormulaValues({ squares: 20 }));
    expect(doesNotApply.matched).toBe(couldNotCheck.matched);
    expect(doesNotApply.missingVars).toEqual([]);
    expect(couldNotCheck.missingVars).toEqual(["stories"]);
  });

  it("NOT of unknown is unknown — a blank field can never CONFER a charge", () => {
    // If `not` treated unknown as false it would return true here, and a
    // roof nobody measured would acquire a labor multiplier by omission.
    // That is precisely the failure FR-041 exists to prevent.
    const notTwoStorey: ConditionPredicate = { kind: "not", of: twoStorey };
    const result = evaluateCondition(notTwoStorey, buildFormulaValues({ squares: 20 }));
    expect(result.matched).toBe(false);
    expect(result.missingVars).toEqual(["stories"]);
  });

  it("`all` reports EVERY unreadable field, not just the first — the estimator needs the whole list", () => {
    const both: ConditionPredicate = { kind: "all", of: [twoStorey, multiLayer] };
    const result = evaluateCondition(both, buildFormulaValues({ pitch_rise: 10 }));
    expect(result.matched).toBe(false);
    expect(result.missingVars).toEqual(["stories", "layer_count"]);
  });

  it("`all` prefers a definite NO over an unknown when reporting why, and reports NO missing vars", () => {
    // A clause that is definitely false is the honest explanation, and the
    // answer is settled: no value for `stories` could change it. Reporting
    // it as missing would put a "could not check" badge next to a sentence
    // saying exactly why it did not apply (review finding 8).
    const both: ConditionPredicate = { kind: "all", of: [steepGt, twoStorey] };
    const result = evaluateCondition(both, buildFormulaValues({ pitch_rise: 4 }));
    expect(result.reason).toBe("pitch rise is 4, which is not at least 10");
    expect(result.missingVars).toEqual([]);
  });

  it("`any` still matches on a clause it COULD read, and reports no missing vars either", () => {
    const either: ConditionPredicate = { kind: "any", of: [steepGt, twoStorey] };
    const result = evaluateCondition(either, buildFormulaValues({ pitch_rise: 10 }));
    expect(result.matched).toBe(true);
    expect(result.reason).toBe("pitch rise is 10, which is at least 10");
    expect(result.missingVars).toEqual([]);
  });

  it("THE CONTRACT, as a biconditional: missingVars is non-empty exactly when the verdict was unknown", () => {
    // Group D builds `condition_modifier` on this module and will key its
    // "could not be checked" state on `missingVars.length`. If that can be
    // non-empty beside a definite verdict, the badge and the sentence
    // beside it disagree.
    const cases: [ConditionPredicate, FormulaValues][] = [
      [ALWAYS, {}],
      [steepGt, steepTwoStorey],
      [steepGt, shallow],
      [steepBand, buildFormulaValues({ pitch_rise: 8 })],
      [{ kind: "all", of: [steepGt, twoStorey] }, steepTwoStorey],
      [{ kind: "all", of: [steepGt, twoStorey] }, buildFormulaValues({ pitch_rise: 4 })],
      [{ kind: "all", of: [steepGt, twoStorey] }, buildFormulaValues({ pitch_rise: 10 })],
      [{ kind: "all", of: [twoStorey, multiLayer] }, {}],
      [{ kind: "any", of: [steepGt, twoStorey] }, buildFormulaValues({ pitch_rise: 10 })],
      [{ kind: "any", of: [steepGt, twoStorey] }, buildFormulaValues({ pitch_rise: 4 })],
      [{ kind: "not", of: twoStorey }, {}],
      [{ kind: "not", of: twoStorey }, buildFormulaValues({ stories: 1 })],
    ];
    let sawUnknown = 0;
    let sawDefinite = 0;
    for (const [predicate, values] of cases) {
      const result = evaluateCondition(predicate, values);
      // `unknown` is not observable directly — it is precisely the state
      // where a clause could not be read, so reconstruct it from the one
      // signal that is meant to carry it and check the pair is coherent.
      const unknown = result.missingVars.length > 0;
      if (unknown) {
        sawUnknown += 1;
        expect(result.matched, JSON.stringify(predicate)).toBe(false);
      } else {
        sawDefinite += 1;
      }
    }
    // Both sides exercised, or the loop proves nothing.
    expect(sawUnknown).toBeGreaterThan(0);
    expect(sawDefinite).toBeGreaterThan(0);
  });

  it("`any` does NOT claim 'none of these held' when one of them was never checked", () => {
    // The distinction is only visible in the sentence, and it is the
    // difference between an honest answer and a false one: "none held"
    // asserts that every clause was tested, and here one of them could not
    // be. An `any` with an unreadable clause is UNKNOWN, not false.
    const either: ConditionPredicate = { kind: "any", of: [steepGt, twoStorey] };
    const result = evaluateCondition(either, buildFormulaValues({ pitch_rise: 4 }));
    expect(result.matched).toBe(false);
    expect(result.missingVars).toEqual(["stories"]);
    expect(result.reason).toBe("this report records no number of stories");
    expect(result.reason).not.toContain("none of these held");
  });

  it("deduplicates a field the predicate reads more than once", () => {
    const twice: ConditionPredicate = {
      kind: "all",
      of: [
        { kind: "compare", var: "stories", op: "gte", value: 2 },
        { kind: "compare", var: "stories", op: "lte", value: 3 },
      ],
    };
    expect(evaluateCondition(twice, {}).missingVars).toEqual(["stories"]);
  });

  it("treats a non-finite supplied value as unreadable rather than comparing against it", () => {
    const result = evaluateCondition(twoStorey, { stories: Number.NaN });
    expect(result.matched).toBe(false);
    expect(result.missingVars).toEqual(["stories"]);
  });
});

describe("parseConditionPredicate", () => {
  it("accepts every shape data-model.md §2 lists", () => {
    const shapes: unknown[] = [
      { kind: "always" },
      { kind: "compare", var: "pitch_rise", op: "gte", value: 8 },
      { kind: "between", var: "pitch_rise", lower: 7, upper: 9 },
      { kind: "not", of: { kind: "always" } },
      { kind: "all", of: [{ kind: "always" }] },
      { kind: "any", of: [{ kind: "always" }, { kind: "compare", var: "stories", op: "gt", value: 1 }] },
    ];
    for (const shape of shapes) {
      expect(parseConditionPredicate(shape).valid, JSON.stringify(shape)).toBe(true);
    }
  });

  it("refuses an EMPTY all/any rather than letting it change meaning silently", () => {
    // `all: []` is vacuously TRUE in formal logic — a modifier whose last
    // clause was deleted in a form would start firing on every job.
    expect(parseConditionPredicate({ kind: "all", of: [] }).valid).toBe(false);
    expect(parseConditionPredicate({ kind: "any", of: [] }).valid).toBe(false);
  });

  it("refuses an inverted band, which would match nothing forever", () => {
    expect(parseConditionPredicate({ kind: "between", var: "pitch_rise", lower: 9, upper: 7 }).valid).toBe(false);
    expect(parseConditionPredicate({ kind: "between", var: "pitch_rise", lower: 8, upper: 8 }).valid).toBe(true);
  });

  it("refuses malformed JSON of every other kind, with a message rather than a throw", () => {
    for (const bad of [
      null,
      undefined,
      42,
      "always",
      {},
      { kind: "sometimes" },
      { kind: "compare", var: "pitch_rise", op: "approximately", value: 8 },
      { kind: "compare", var: "", op: "gte", value: 8 },
      { kind: "compare", var: "pitch_rise", op: "gte" },
      { kind: "compare", var: "pitch_rise", op: "gte", value: "8" },
      { kind: "not" },
    ]) {
      const result = parseConditionPredicate(bad);
      expect(result.valid, JSON.stringify(bad)).toBe(false);
      if (result.valid) throw new Error("unreachable");
      expect(result.error.length, JSON.stringify(bad)).toBeGreaterThan(0);
    }
  });

  it("requireConditionPredicate throws a typed error for a caller that treats it as a bug", () => {
    expect(() => requireConditionPredicate({ kind: "sometimes" })).toThrow(ConditionError);
    expect(requireConditionPredicate({ kind: "always" })).toEqual(ALWAYS);
  });
});

describe("variableLabel", () => {
  it("names every measurement identifier in words", () => {
    expect(variableLabel("pitch_rise")).toBe("pitch rise");
    expect(variableLabel("layer_count")).toBe("existing layer count");
    expect(variableLabel("stories")).toBe("number of stories");
  });

  it("falls back readably for a name it has never heard of", () => {
    // An assembly variable, say — a reason must never render a bare
    // snake_case token at a contractor.
    expect(variableLabel("steep_squares")).toBe("steep squares");
    expect(evaluateCondition({ kind: "compare", var: "steep_squares", op: "gt", value: 0 }, {}).reason).toBe(
      "no value was supplied for steep squares",
    );
  });
});

/**
 * T042 — the predicate as a FORM (research.md D6).
 *
 * D6's argument for structured JSON over a string expression was that a
 * condition must be renderable as a form, explainable after the fact, and
 * answerable about missing data. The cases above are the second and third.
 * These are the first, and they are worth pinning as arithmetic rather than
 * as a UI detail: an editor that round-trips a band WRONG silently retunes a
 * factor that decides money.
 */
describe("a predicate a form can author (T042)", () => {
  it("round-trips every one-clause shape", () => {
    const cases: ConditionPredicate[] = [
      ALWAYS,
      { kind: "compare", var: "stories", op: "gte", value: 2 },
      { kind: "compare", var: "layer_count", op: "eq", value: 2 },
      { kind: "between", var: "pitch_rise", lower: 7, upper: 9 },
    ];
    for (const predicate of cases) {
      const form = conditionFormOf(predicate);
      expect(form, JSON.stringify(predicate)).not.toBeNull();
      expect(predicateFromForm(form!), JSON.stringify(predicate)).toEqual(predicate);
    }
  });

  it("reads a NULL condition as MANUAL ONLY, never as `always`", () => {
    // The column's NULL means "only applied by hand". A form that offered
    // "applies to every job" for it would turn a dormant band into one that
    // fires on every estimate the first time somebody pressed Save — which
    // is the exact failure the nullability exists to avoid.
    expect(conditionFormOf(null)).toEqual({ kind: "manual" });
    expect(predicateFromForm({ kind: "manual" })).toBeNull();
    expect(predicateFromForm({ kind: "always" })).toEqual(ALWAYS);
  });

  it("reports a nested predicate as unrepresentable rather than flattening it", () => {
    // The editor shows these read-only. Returning a partial form here would
    // let a Save quietly rewrite `pitch >= 8 AND stories >= 2` as one of its
    // halves — a band that then fires on jobs it was never meant to.
    expect(conditionFormOf({ kind: "all", of: [steepGt, twoStorey] })).toBeNull();
    expect(conditionFormOf({ kind: "any", of: [steepGt, twoStorey] })).toBeNull();
    expect(conditionFormOf({ kind: "not", of: twoStorey })).toBeNull();
  });

  it("reports an unreadable stored predicate as unrepresentable too", () => {
    expect(conditionFormOf({ kind: "compare", var: "pitch_rise" })).toBeNull();
    expect(conditionFormOf("not json at all")).toBeNull();
  });

  it("refuses an inverted band, naming both ends", () => {
    // Somebody who types 9 and 7 the wrong way round would otherwise wonder
    // for a month why their steep band never fires: an inverted band matches
    // nothing, ever.
    expect(() => predicateFromForm({ kind: "between", var: "pitch_rise", lower: 9, upper: 7 })).toThrow(ConditionError);
    expect(() => predicateFromForm({ kind: "between", var: "pitch_rise", lower: 7, upper: 9 })).not.toThrow();
  });

  it("refuses a clause with a field left empty, naming what is missing", () => {
    expect(() => predicateFromForm({ kind: "compare", op: "gte", value: 2 })).toThrow(/measurement/);
    expect(() => predicateFromForm({ kind: "compare", var: "stories", value: 2 })).toThrow(/compare/);
    expect(() => predicateFromForm({ kind: "compare", var: "stories", op: "gte" })).toThrow(/number/);
    expect(() => predicateFromForm({ kind: "between", var: "pitch_rise", lower: 7 })).toThrow(/both ends/);
  });
});

/**
 * `describeCondition` says what a rule IS, with no roof in hand — the settings
 * page's job. Deliberately distinct from `evaluateCondition`'s `reason`, which
 * says what happened on a PARTICULAR roof.
 */
describe("describing a band without a measurement (T042)", () => {
  it("puts every shape into a sentence, including the ones the form cannot author", () => {
    expect(describeCondition(null)).toBe("applied by hand only");
    expect(describeCondition(ALWAYS)).toBe("applies when every job");
    expect(describeCondition(twoStorey)).toBe("applies when number of stories is at least 2");
    expect(describeCondition(steepBand)).toBe("applies when pitch rise is between 7 and 9");
    expect(describeCondition({ kind: "all", of: [steepGt, twoStorey] })).toBe(
      "applies when pitch rise is at least 10 and number of stories is at least 2",
    );
    expect(describeCondition({ kind: "any", of: [steepGt, multiLayer] })).toBe(
      "applies when pitch rise is at least 10 or existing layer count is more than 1",
    );
    expect(describeCondition({ kind: "not", of: twoStorey })).toBe(
      "applies when it is not the case that number of stories is at least 2",
    );
  });

  it("says a broken predicate cannot be read rather than printing JSON at a contractor", () => {
    expect(describeCondition({ kind: "compare", var: "pitch_rise" })).toMatch(/^cannot be read \(/);
  });
});
