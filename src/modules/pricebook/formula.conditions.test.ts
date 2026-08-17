/**
 * T017 + T021 — the conditional grammar, and the proof that adding it broke
 * nothing.
 *
 * Two halves, and the second is the load-bearing one:
 *
 *   T017 covers what T022/T023 added: comparison operators yielding 1/0,
 *   `min`/`floor`/`abs`, unary minus, LAZILY evaluated `if`/`and`/`or`, the
 *   measurement-detail vocabulary, and `pitch_multiplier` against the four
 *   published values.
 *
 *   T021 is the backward-compatibility proof. `formula.test.ts` must pass
 *   UNMODIFIED — that file is the contract `evaluateFormula` had before the
 *   grammar grew. Asserting "it still passes" is something the test runner
 *   already does; what this file adds is the two things a green run cannot
 *   tell you: that the file was not quietly SHRUNK to make the run green,
 *   and that not one formula string in it uses any construct the extension
 *   gave a new meaning to. The second is the whole safety argument from
 *   research.md D5, written as an assertion instead of as prose.
 *
 * Pure module, no env, no DB.
 */
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  buildFormulaValues,
  evaluateAst,
  evaluateFormula,
  FormulaError,
  MEASUREMENT_FORMULA_KEYS,
  parseFormula,
  parsePitchRise,
  pitchMultiplier,
  referencedVariables,
  requiredVariables,
  validateFormula,
  type FormulaNode,
} from "./formula";

const values = {
  squares: 20,
  total_area_sqft: 2000,
  ridge_ft: 40,
  hip_ft: 10,
  valley_ft: 5,
  eave_ft: 120,
  rake_ft: 40,
  penetrations_count: 3,
  waste_bps: 1000,
  pitch_rise: 10,
  stories: 2,
  layer_count: 2,
  access_rating: 3,
};

// ---------------------------------------------------------------------------
// T022 — comparisons
// ---------------------------------------------------------------------------

describe("comparison operators yield 1 or 0", () => {
  it("evaluates each of the six operators", () => {
    expect(evaluateFormula("pitch_rise > 8", values)).toBe(1);
    expect(evaluateFormula("pitch_rise > 10", values)).toBe(0);
    expect(evaluateFormula("pitch_rise >= 10", values)).toBe(1);
    expect(evaluateFormula("pitch_rise < 10", values)).toBe(0);
    expect(evaluateFormula("pitch_rise <= 10", values)).toBe(1);
    expect(evaluateFormula("layer_count = 2", values)).toBe(1);
    expect(evaluateFormula("layer_count != 2", values)).toBe(0);
  });

  it("accepts the spellings a non-programmer types, and normalises them", () => {
    // `=`/`==` and `!=`/`<>` are aliases: whichever a contractor reaches
    // for, the same two operators come out the other side.
    expect(evaluateFormula("layer_count == 2", values)).toBe(1);
    expect(evaluateFormula("layer_count <> 3", values)).toBe(1);
    expect(parseFormula("stories = 2")).toEqual(parseFormula("stories == 2"));
    expect(parseFormula("stories != 2")).toEqual(parseFormula("stories <> 2"));
  });

  it("binds looser than arithmetic, so `squares + 1 > 2` reads the way it looks", () => {
    const node = parseFormula("squares + 1 > 2");
    expect(node.kind).toBe("compare");
    if (node.kind !== "compare") throw new Error("unreachable");
    expect(node.left.kind).toBe("binary");
    expect(evaluateFormula("squares + 1 > 2", values)).toBe(1);
    // And the arithmetic really is on the left, not `squares + (1 > 2)`.
    expect(evaluateFormula("squares + 1 > 21", values)).toBe(0);
  });

  it("composes with arithmetic — a 1/0 is just a number", () => {
    expect(evaluateFormula("squares * (pitch_rise >= 8)", values)).toBe(20);
    expect(evaluateFormula("squares * (pitch_rise >= 12)", values)).toBe(0);
  });

  it("refuses to chain, rather than silently comparing a 1/0 against a measurement", () => {
    // The MESSAGE is asserted, not merely the rejection. `a < b < c` is
    // rejected by the trailing-token check even with the explicit guard
    // deleted, so a bare `toThrow(FormulaError)` here passes either way and
    // leaves the guard — and the only sentence that tells an author what to
    // write instead — with no coverage at all. Proved by mutation: removing
    // the guard leaves that weaker assertion green.
    expect(() => evaluateFormula("1 < squares < 100", values)).toThrow(FormulaError);
    expect(() => evaluateFormula("1 < squares < 100", values)).toThrow(/do not chain/);
    const invalid = validateFormula("1 < squares < 100");
    expect(invalid.valid).toBe(false);
    if (invalid.valid) throw new Error("unreachable");
    expect(invalid.error).toContain("and(");
  });

  it("still rejects a lone `!`, which only ever appears as `!=`", () => {
    expect(() => evaluateFormula("squares ! 2", values)).toThrow(FormulaError);
  });
});

// ---------------------------------------------------------------------------
// T022 — min / floor / abs
// ---------------------------------------------------------------------------

describe("min, floor and abs", () => {
  it("computes each", () => {
    expect(evaluateFormula("min(hip_ft, valley_ft)", values)).toBe(5);
    expect(evaluateFormula("floor(squares / 3)", values)).toBe(6);
    expect(evaluateFormula("abs(hip_ft - eave_ft)", values)).toBe(110);
  });

  it("floor is not round — 6.66 floors to 6 where round() gives 7", () => {
    expect(evaluateFormula("floor(squares / 3)", values)).toBe(6);
    expect(evaluateFormula("round(squares / 3)", values)).toBe(7);
  });

  it("abs is what makes `abs(a - b)` a usable difference on a quantity path", () => {
    // `hip_ft - eave_ft` is negative and `evaluateFormula` refuses a
    // negative RESULT; abs is the sanctioned way to ask for the magnitude.
    expect(() => evaluateFormula("hip_ft - eave_ft", values)).toThrow(FormulaError);
    expect(evaluateFormula("abs(hip_ft - eave_ft)", values)).toBe(110);
  });

  it("enforces arity", () => {
    expect(() => evaluateFormula("min(squares)", values)).toThrow(FormulaError);
    expect(() => evaluateFormula("min(squares, hip_ft, valley_ft)", values)).toThrow(FormulaError);
    expect(() => evaluateFormula("floor(squares, 2)", values)).toThrow(FormulaError);
    expect(() => evaluateFormula("abs(squares, 2)", values)).toThrow(FormulaError);
  });

  it("still rejects a function that is genuinely not in the grammar", () => {
    // sqrt is deliberately absent — research.md D5 puts pitch_multiplier in
    // the value builder rather than Pythagoras in a text field.
    expect(() => evaluateFormula("sqrt(squares)", values)).toThrow(FormulaError);
    // And an inherited Object.prototype member is not a function either
    // (T113): before Object.hasOwn this resolved and reported an arity
    // mismatch against native code.
    expect(() => evaluateFormula("toString(squares)", values)).toThrow(/Unknown function "toString"/);
    expect(() => evaluateFormula("constructor(squares, 2)", values)).toThrow(/Unknown function "constructor"/);
  });
});

// ---------------------------------------------------------------------------
// T022 — unary minus
// ---------------------------------------------------------------------------

describe("unary minus", () => {
  it("negates a literal, an identifier and a parenthesised expression", () => {
    expect(evaluateAst(parseFormula("-squares"), values)).toBe(-20);
    expect(evaluateAst(parseFormula("-(hip_ft + valley_ft)"), values)).toBe(-15);
    expect(evaluateFormula("abs(-5)", values)).toBe(5);
  });

  it("works where a binary minus cannot — directly after an operator", () => {
    expect(evaluateFormula("2 * -3 + 10", values)).toBe(4);
    expect(evaluateFormula("squares - -5", values)).toBe(25);
  });

  it("negates only its operand — `-squares + 5` is -15, not -(squares + 5)", () => {
    expect(evaluateAst(parseFormula("-squares + 5"), values)).toBe(-15);
    expect(evaluateAst(parseFormula("-(squares + 5)"), values)).toBe(-25);
    expect(evaluateFormula("abs(-squares * 2)", values)).toBe(40);
  });

  it("does not let a formula smuggle a negative quantity past evaluateFormula", () => {
    expect(() => evaluateFormula("-squares", values)).toThrow(FormulaError);
  });

  it("accepts a redundant unary plus", () => {
    expect(evaluateFormula("+squares", values)).toBe(20);
  });
});

// ---------------------------------------------------------------------------
// T022 — the lazy three. THE point of T003's parse/evaluate split.
// ---------------------------------------------------------------------------

describe("if() is lazily evaluated", () => {
  it("does not evaluate the branch it did not take — the division-by-zero case", () => {
    // The canonical case from research.md D5. A strict evaluator divides by
    // zero here regardless of the guard, which is exactly why the parser
    // stopped computing during its descent.
    expect(evaluateFormula("if(hip_ft > 0, squares / hip_ft, 0)", { squares: 20, hip_ft: 0 })).toBe(0);
    expect(evaluateFormula("if(hip_ft > 0, squares / hip_ft, 0)", { squares: 20, hip_ft: 4 })).toBe(5);
  });

  it("does not require a value for an identifier only the untaken branch reads", () => {
    // Nothing supplies `valley_ft`. A strict evaluator raises "no value
    // supplied"; a lazy one never asks.
    expect(evaluateFormula("if(squares > 0, squares, valley_ft)", { squares: 20 })).toBe(20);
    expect(evaluateFormula("if(squares > 100, valley_ft, squares)", { squares: 20 })).toBe(20);
  });

  it("still fails when the branch it DID take is broken", () => {
    expect(() => evaluateFormula("if(squares > 0, valley_ft, 0)", { squares: 20 })).toThrow(FormulaError);
  });

  it("treats any non-zero condition as true", () => {
    expect(evaluateFormula("if(1, 7, 9)", {})).toBe(7);
    expect(evaluateFormula("if(0, 7, 9)", {})).toBe(9);
    expect(evaluateFormula("if(-1, 7, 9)", {})).toBe(7);
  });

  it("nests", () => {
    const banded = "if(pitch_rise >= 12, 3, if(pitch_rise >= 10, 2, if(pitch_rise >= 7, 1, 0)))";
    expect(evaluateFormula(banded, { pitch_rise: 4 })).toBe(0);
    expect(evaluateFormula(banded, { pitch_rise: 8 })).toBe(1);
    expect(evaluateFormula(banded, { pitch_rise: 10 })).toBe(2);
    expect(evaluateFormula(banded, { pitch_rise: 14 })).toBe(3);
  });

  it("takes exactly three arguments", () => {
    expect(() => evaluateFormula("if(1, 2)", {})).toThrow(FormulaError);
    expect(() => evaluateFormula("if(1, 2, 3, 4)", {})).toThrow(FormulaError);
  });
});

describe("and() / or() short-circuit; not() inverts", () => {
  it("and() does not evaluate its right side once the left is false", () => {
    expect(evaluateFormula("and(squares > 100, valley_ft > 0)", { squares: 20 })).toBe(0);
    expect(() => evaluateFormula("and(squares > 0, valley_ft > 0)", { squares: 20 })).toThrow(FormulaError);
  });

  it("or() does not evaluate its right side once the left is true", () => {
    expect(evaluateFormula("or(squares > 0, valley_ft > 0)", { squares: 20 })).toBe(1);
    expect(() => evaluateFormula("or(squares > 100, valley_ft > 0)", { squares: 20 })).toThrow(FormulaError);
  });

  it("computes the truth table", () => {
    expect(evaluateFormula("and(1, 1)", {})).toBe(1);
    expect(evaluateFormula("and(1, 0)", {})).toBe(0);
    expect(evaluateFormula("or(0, 0)", {})).toBe(0);
    expect(evaluateFormula("or(0, 1)", {})).toBe(1);
    expect(evaluateFormula("not(0)", {})).toBe(1);
    expect(evaluateFormula("not(5)", {})).toBe(0);
  });

  it("combines into the shape a real condition band needs", () => {
    const steepTwoLayer = "if(and(pitch_rise >= 8, layer_count > 1), squares, 0)";
    expect(evaluateFormula(steepTwoLayer, { pitch_rise: 10, layer_count: 2, squares: 20 })).toBe(20);
    expect(evaluateFormula(steepTwoLayer, { pitch_rise: 10, layer_count: 1, squares: 20 })).toBe(0);
    expect(evaluateFormula(steepTwoLayer, { pitch_rise: 4, layer_count: 2, squares: 20 })).toBe(0);
  });
});

// ---------------------------------------------------------------------------
// T023 — the measurement-detail vocabulary
// ---------------------------------------------------------------------------

describe("the T023 measurement variables", () => {
  const NEW_KEYS = [
    "pitch_rise",
    "pitch_multiplier",
    "stories",
    "layer_count",
    "field_squares",
    "steep_sqft",
    "low_slope_sqft",
    "decking_sqft",
    "flashing_ft",
    "step_flashing_ft",
    "gutter_ft",
    "downspout_ft",
    "skylight_count",
    "chimney_count",
    "access_rating",
  ] as const;

  it("are all referenceable", () => {
    for (const key of NEW_KEYS) {
      expect(MEASUREMENT_FORMULA_KEYS, key).toContain(key);
      expect(validateFormula(key), key).toEqual({ valid: true, variables: [key] });
    }
  });

  it("keeps the nine original keys in their original positions", () => {
    // referencedVariables answers in declaration order, so inserting a new
    // key ahead of an old one would silently reorder an answer a caller may
    // already have persisted or compared.
    expect(MEASUREMENT_FORMULA_KEYS.slice(0, 9)).toEqual([
      "total_area_sqft",
      "squares",
      "ridge_ft",
      "hip_ft",
      "valley_ft",
      "eave_ft",
      "rake_ft",
      "penetrations_count",
      "waste_bps",
    ]);
    expect(referencedVariables("hip_ft + total_area_sqft")).toEqual(["total_area_sqft", "hip_ft"]);
  });

  it("still refuses an identifier that is not one of them", () => {
    expect(() => evaluateFormula("pitch_ratio * 2", values)).toThrow(FormulaError);
  });
});

describe("pitch_multiplier reproduces the four published values", () => {
  // research.md D5: sqrt(1 + (rise/12)^2), computed in the value builder
  // rather than exposed as sqrt() in the grammar.
  it.each([
    [4, 1.0541],
    [6, 1.118],
    [8, 1.2019],
    [12, 1.4142],
  ])("%i/12 -> %f", (rise, expected) => {
    expect(pitchMultiplier(rise)).toBeCloseTo(expected, 4);
    expect(buildFormulaValues({ pitch_rise: rise }).pitch_multiplier).toBeCloseTo(expected, 4);
  });

  it("is 1 for a flat roof and never below it", () => {
    expect(pitchMultiplier(0)).toBe(1);
    expect(pitchMultiplier(1)).toBeGreaterThan(1);
  });

  it("is what turns a plan area into a roof area inside a formula", () => {
    const built = buildFormulaValues({ squares: 20, pitch_rise: 12 });
    expect(evaluateFormula("squares * pitch_multiplier", built)).toBeCloseTo(28.2843, 4);
  });

  it("does NOT expose sqrt() as a function", () => {
    expect(validateFormula("sqrt(1 + 1)").valid).toBe(false);
  });
});

describe("buildFormulaValues: pitch resolution", () => {
  it("reads the stored pitch_rise column when it is present", () => {
    const built = buildFormulaValues({ pitch_rise: 10, predominant_pitch: "4/12" });
    expect(built.pitch_rise).toBe(10); // the column wins over the legacy string
  });

  it("falls back to the predominant_pitch string a feature-001 report already carries", () => {
    const built = buildFormulaValues({ predominant_pitch: "8/12" });
    expect(built.pitch_rise).toBe(8);
    expect(built.pitch_multiplier).toBeCloseTo(1.2019, 4);
  });

  it("supplies NEITHER identifier when the pitch cannot be read without guessing", () => {
    // The important negative: a formula that needs the pitch must fail
    // loudly rather than price a steep roof as if it were flat.
    for (const unreadable of [null, undefined, "", "steep", "6/10", "6", "twelve/12"]) {
      const built = buildFormulaValues({ squares: 20, predominant_pitch: unreadable });
      expect(built, String(unreadable)).not.toHaveProperty("pitch_rise");
      expect(built, String(unreadable)).not.toHaveProperty("pitch_multiplier");
      expect(() => evaluateFormula("if(pitch_rise >= 8, squares, 0)", built)).toThrow(FormulaError);
    }
  });

  it("parsePitchRise reads exactly the vocabulary the measurement page offers", () => {
    expect(parsePitchRise("4/12")).toBe(4);
    expect(parsePitchRise("12/12")).toBe(12);
    expect(parsePitchRise(" 7 / 12 ")).toBe(7);
    expect(parsePitchRise("7.5/12")).toBe(7.5);
    expect(parsePitchRise("7/12 or so")).toBeNull();
    expect(parsePitchRise("6/10")).toBeNull();
  });
});

describe("buildFormulaValues: field_squares", () => {
  it("is the whole roof when no breakdown was recorded", () => {
    // Those columns record a SUBDIVISION; a roof nobody subdivided is all
    // field. Absent is not zero-area, it is "not broken out".
    expect(buildFormulaValues({ squares: 20 }).field_squares).toBe(20);
  });

  it("subtracts the steep and low-slope portions when they were", () => {
    expect(buildFormulaValues({ squares: 20, steep_sqft: 400 }).field_squares).toBe(16);
    expect(buildFormulaValues({ squares: 20, steep_sqft: 400, low_slope_sqft: 600 }).field_squares).toBe(10);
  });

  it("floors at zero rather than producing a negative area", () => {
    expect(buildFormulaValues({ squares: 20, steep_sqft: 5000 }).field_squares).toBe(0);
  });

  it("is absent entirely when squares is", () => {
    expect(buildFormulaValues({ steep_sqft: 400 })).not.toHaveProperty("field_squares");
  });
});

// ---------------------------------------------------------------------------
// T028's scope option — assembly variables share one value bag
// ---------------------------------------------------------------------------

describe("referencedVariables (union) and requiredVariables (intersection) are different questions", () => {
  /**
   * Review N2, fix round 2. One name answered both questions and got one of
   * them wrong: `referencedVariables` was made branch-aware, which inverted
   * its failure mode — `validateFormula` reported `["pitch_rise"]` for
   * `if(pitch_rise >= 8, squares, 0)` and then evaluating with only that
   * threw on the missing `squares`.
   *
   * The two probes below are the properties the two names actually promise,
   * and they are opposite: over-reporting a REQUIREMENT blocks work that
   * would have succeeded; under-reporting a REFERENCE silently drops a fact.
   */
  const probes = [
    "if(chimney_count > 0, flashing_ft, 0)",
    "if(pitch_rise >= 8, squares * 2, squares)",
    "and(squares > 0, hip_ft > 0)",
    "or(squares > 0, hip_ft > 0)",
    "if(stories > 1, if(layer_count > 1, steep_sqft, low_slope_sqft), 0)",
    "ceil((squares + hip_ft) / max(3, valley_ft))",
    "squares * (1 + waste_bps/10000)",
  ];

  it("SUPPLYING every referenced variable is always enough to evaluate", () => {
    // The promise `validateFormula`'s docstring makes, checked rather than
    // asserted. The intersection cannot make this promise and briefly did.
    for (const formula of probes) {
      const values: Record<string, number> = {};
      for (const key of referencedVariables(formula)) values[key] = 2;
      expect(() => evaluateFormula(formula, values), formula).not.toThrow();
    }
  });

  it("supplying only the REQUIRED variables is NOT always enough — which is why they are two names", () => {
    // `if(chimney_count > 0, flashing_ft, 0)` requires only
    // `chimney_count`, and with `chimney_count = 2` it needs `flashing_ft`
    // after all. A refusal keyed on `requiredVariables` is right; a promise
    // keyed on it is a lie.
    const formula = "if(chimney_count > 0, flashing_ft, 0)";
    expect(requiredVariables(formula)).toEqual(["chimney_count"]);
    expect(() => evaluateFormula(formula, { chimney_count: 2 })).toThrow(FormulaError);
    expect(evaluateFormula(formula, { chimney_count: 0 })).toBe(0);
  });

  it("requiredVariables drops what only one branch reads; referencedVariables keeps it", () => {
    expect(requiredVariables("if(chimney_count > 0, flashing_ft, 0)")).toEqual(["chimney_count"]);
    expect(referencedVariables("if(chimney_count > 0, flashing_ft, 0)")).toEqual(["flashing_ft", "chimney_count"]);

    expect(requiredVariables("and(squares > 0, hip_ft > 0)")).toEqual(["squares"]);
    expect(referencedVariables("and(squares > 0, hip_ft > 0)")).toEqual(["squares", "hip_ft"]);

    expect(requiredVariables("or(squares > 0, hip_ft > 0)")).toEqual(["squares"]);
    expect(referencedVariables("or(squares > 0, hip_ft > 0)")).toEqual(["squares", "hip_ft"]);
  });

  it("keeps a variable BOTH branches read, and the condition's own, in either answer", () => {
    for (const answer of [requiredVariables, referencedVariables]) {
      expect(answer("if(pitch_rise >= 8, squares * 2, squares)")).toEqual(["squares", "pitch_rise"]);
      expect(answer("if(stories > 1, 1, 0)")).toEqual(["stories"]);
      // `not` is strict, so its operand is always needed.
      expect(answer("not(hip_ft > 0)")).toEqual(["hip_ft"]);
    }
  });

  it("agree exactly for every formula with no lazy node — so no pre-T022 answer moved", () => {
    for (const formula of [
      "ceil((squares + hip_ft) / max(3, valley_ft))",
      "min(eave_ft, rake_ft) + abs(ridge_ft - hip_ft)",
      "squares * (1 + waste_bps/10000)",
      "eave_ft + rake_ft",
    ]) {
      expect(requiredVariables(formula), formula).toEqual(referencedVariables(formula));
    }
    expect(referencedVariables("ceil((squares + hip_ft) / max(3, valley_ft))")).toEqual([
      "squares",
      "hip_ft",
      "valley_ft",
    ]);
  });

  it("required is always a SUBSET of referenced, over every probe", () => {
    for (const formula of probes) {
      const required = requiredVariables(formula);
      const referenced = referencedVariables(formula);
      expect(referenced, formula).toEqual(expect.arrayContaining(required));
    }
    // And the two genuinely differ somewhere, or the subset claim is vacuous.
    expect(probes.some((f) => requiredVariables(f).length < referencedVariables(f).length)).toBe(true);
  });

  it("validateFormula answers the UNION, because that is the promise it makes", () => {
    expect(validateFormula("if(chimney_count > 0, flashing_ft, 0)")).toEqual({
      valid: true,
      variables: ["flashing_ft", "chimney_count"],
    });
  });
});

describe("scoped identifiers (assembly variables)", () => {
  it("are rejected by default and accepted when the scope names them", () => {
    expect(() => parseFormula("steep_squares * 2")).toThrow(FormulaError);
    expect(evaluateFormula("steep_squares * 2", { steep_squares: 7 }, { scope: ["steep_squares"] })).toBe(14);
  });

  it("are excluded from referencedVariables — the assembly resolves them itself", () => {
    expect(referencedVariables("steep_squares + hip_ft", { scope: ["steep_squares"] })).toEqual(["hip_ft"]);
    expect(validateFormula("steep_squares + hip_ft", { scope: ["steep_squares"] })).toEqual({
      valid: true,
      variables: ["hip_ft"],
    });
  });

  it("still reports a missing VALUE at evaluation time", () => {
    expect(() => evaluateFormula("steep_squares", {}, { scope: ["steep_squares"] })).toThrow(FormulaError);
  });
});

// ---------------------------------------------------------------------------
// T021 — THE BACKWARD-COMPATIBILITY PROOF
// ---------------------------------------------------------------------------

describe("T021: formula.test.ts is the compatibility contract, and it is intact", () => {
  const source = readFileSync(fileURLToPath(new URL("./formula.test.ts", import.meta.url)), "utf8");

  /** The measured count, not a number from prose. Group A measured 31; growing the file to match a number is the failure mode this guards. */
  const EXISTING_CASE_COUNT = 31;

  it(`holds exactly ${EXISTING_CASE_COUNT} cases`, () => {
    expect(source.match(/^\s*it\(/gm)?.length ?? 0).toBe(EXISTING_CASE_COUNT);
  });

  it("has nothing skipped, focused or stubbed out", () => {
    // A green suite says nothing about a case that was never run.
    expect(source).not.toMatch(/\b(it|describe)\.(skip|only|todo|fails)\b/);
  });

  it("uses none of the grammar T022 added — so none of its formulas can have changed meaning", () => {
    // research.md D5's safety argument, mechanised. Every formula string
    // that file evaluates is extracted and parsed here; if any one of them
    // contained a comparison, a unary sign or one of the new functions,
    // then extending the grammar could have changed what it means, and the
    // whole "provably backward compatible" claim would be worth nothing.
    const formulas = [...source.matchAll(/evaluateFormula\((\s*"((?:[^"\\]|\\.)*)")/g)].map((m) => m[2]!);

    // Guard against a silently empty extraction — a regex that matches
    // nothing would make every assertion below vacuously true.
    expect(formulas.length).toBeGreaterThanOrEqual(30);
    expect(formulas).toContain("squares * (1 + waste_bps/10000)");

    const NEW_FUNCTIONS = new Set(["min", "floor", "abs", "if", "and", "or", "not"]);
    const seenKinds = new Set<string>();

    const walk = (node: FormulaNode): void => {
      seenKinds.add(node.kind);
      expect(node.kind, "no existing formula may parse to a comparison or a unary sign").not.toBe("compare");
      expect(node.kind, "no existing formula may parse to a comparison or a unary sign").not.toBe("unary");
      switch (node.kind) {
        case "binary":
        case "compare":
          walk(node.left);
          walk(node.right);
          return;
        case "unary":
          walk(node.operand);
          return;
        case "call":
          expect(NEW_FUNCTIONS.has(node.name), `${node.name}() is new grammar`).toBe(false);
          for (const arg of node.args) walk(arg);
          return;
        default:
          return;
      }
    };

    let parsed = 0;
    for (const formula of formulas) {
      let node: FormulaNode;
      try {
        node = parseFormula(formula);
      } catch (error) {
        // The invalid ones must STILL be invalid — the extension must not
        // have accidentally made a rejected formula parseable.
        expect(error, formula).toBeInstanceOf(FormulaError);
        continue;
      }
      parsed += 1;
      walk(node);
    }

    // The corpus has to contain real trees, or `walk` never ran on anything.
    expect(parsed).toBeGreaterThanOrEqual(20);
    expect([...seenKinds].sort()).toEqual(["binary", "call", "number", "variable"]);
  });
});
