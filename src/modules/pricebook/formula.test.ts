/**
 * Assembly quantity formula evaluator (T026), failing-first per the TDD
 * order in .superpowers/sdd/tasks/group-F-brief.md: this file is committed
 * BEFORE src/modules/pricebook/formula.ts exists, so it fails on module
 * resolution. T033 implements formula.ts to make these pass.
 *
 * `evaluateFormula` is a pure function — no DB dependency, no eval()/
 * Function() — so this file needs zero env vars and no database.
 */
import { describe, expect, it } from "vitest";
import { buildFormulaValues, evaluateFormula, FormulaError, MEASUREMENT_FORMULA_KEYS } from "./formula";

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
};

describe("evaluateFormula: valid formulas", () => {
  it("evaluates a simple sum of two identifiers", () => {
    expect(evaluateFormula("eave_ft + rake_ft", values)).toBe(160);
  });

  it("evaluates waste-adjusted squares", () => {
    expect(evaluateFormula("squares * (1 + waste_bps/10000)", values)).toBeCloseTo(22, 6);
  });

  it("respects operator precedence (multiplication before addition)", () => {
    expect(evaluateFormula("2 + 3 * 4", values)).toBe(14);
  });

  it("respects parentheses over default precedence", () => {
    expect(evaluateFormula("(2 + 3) * 4", values)).toBe(20);
  });

  it("supports nested parens and nested function calls", () => {
    expect(evaluateFormula("ceil((squares + hip_ft) / max(3, 2))", values)).toBe(Math.ceil((20 + 10) / 3));
  });

  it("supports ceil() for bundle-style math", () => {
    expect(evaluateFormula("ceil(squares / 3)", values)).toBe(7);
  });

  it("supports round()", () => {
    expect(evaluateFormula("round(squares / 3)", values)).toBe(7);
    expect(evaluateFormula("round(10 / 4)", values)).toBe(3); // 2.5 -> half-up -> 3
  });

  it("supports max() with two arguments", () => {
    expect(evaluateFormula("max(hip_ft, valley_ft)", values)).toBe(10);
  });

  it("supports identity math (penetrations_count * 1)", () => {
    expect(evaluateFormula("penetrations_count * 1", values)).toBe(3);
  });

  it("supports plain division", () => {
    expect(evaluateFormula("total_area_sqft / 100", values)).toBe(20);
  });

  it("supports a bare numeric literal formula", () => {
    expect(evaluateFormula("1", values)).toBe(1);
  });

  it("is deterministic across repeated calls with the same inputs", () => {
    const a = evaluateFormula("squares * (1 + waste_bps/10000)", values);
    const b = evaluateFormula("squares * (1 + waste_bps/10000)", values);
    expect(a).toBe(b);
  });

  it("tolerates surrounding whitespace", () => {
    expect(evaluateFormula("  squares   +   hip_ft  ", values)).toBe(30);
  });
});

describe("evaluateFormula: error paths", () => {
  it("rejects an unknown (non-whitelisted) identifier", () => {
    expect(() => evaluateFormula("unknown_key * 2", values)).toThrow(FormulaError);
  });

  it("rejects a whitelisted identifier whose value was not supplied", () => {
    expect(() => evaluateFormula("hip_ft + valley_ft", { squares: 1 })).toThrow(FormulaError);
  });

  it("rejects division by zero", () => {
    expect(() => evaluateFormula("squares / 0", values)).toThrow(FormulaError);
  });

  it("rejects a negative result", () => {
    expect(() => evaluateFormula("hip_ft - eave_ft", values)).toThrow(FormulaError);
  });

  it("rejects malformed syntax (unbalanced parens)", () => {
    expect(() => evaluateFormula("(squares + 1", values)).toThrow(FormulaError);
  });

  it("rejects a trailing dangling operator", () => {
    expect(() => evaluateFormula("squares +", values)).toThrow(FormulaError);
  });

  it("rejects an unknown function name", () => {
    expect(() => evaluateFormula("sqrt(squares)", values)).toThrow(FormulaError);
  });

  it("rejects wrong arity for round()", () => {
    expect(() => evaluateFormula("round(squares, 2)", values)).toThrow(FormulaError);
  });

  it("rejects wrong arity for ceil()", () => {
    expect(() => evaluateFormula("ceil(squares, 2)", values)).toThrow(FormulaError);
  });

  it("rejects wrong arity for max()", () => {
    expect(() => evaluateFormula("max(squares)", values)).toThrow(FormulaError);
    expect(() => evaluateFormula("max(squares, hip_ft, valley_ft)", values)).toThrow(FormulaError);
  });

  it("rejects an empty formula", () => {
    expect(() => evaluateFormula("", values)).toThrow(FormulaError);
    expect(() => evaluateFormula("   ", values)).toThrow(FormulaError);
  });

  it("rejects an invalid character", () => {
    expect(() => evaluateFormula("squares $ 2", values)).toThrow(FormulaError);
  });

  it("rejects a non-finite supplied value", () => {
    expect(() => evaluateFormula("squares + hip_ft", { squares: Number.POSITIVE_INFINITY, hip_ft: 1 })).toThrow(
      FormulaError,
    );
  });

  it("never touches eval()/Function() (would throw as a plain arithmetic expression rejects free text)", () => {
    expect(() => evaluateFormula("process.exit(1)", values)).toThrow(FormulaError);
  });
});

describe("MEASUREMENT_FORMULA_KEYS / buildFormulaValues", () => {
  it("includes every measurement key plus waste_bps", () => {
    expect(MEASUREMENT_FORMULA_KEYS).toEqual(
      expect.arrayContaining([
        "total_area_sqft",
        "squares",
        "ridge_ft",
        "hip_ft",
        "valley_ft",
        "eave_ft",
        "rake_ft",
        "penetrations_count",
        "waste_bps",
      ]),
    );
  });

  it("maps waste_suggested_bps (the DB column name) to the waste_bps formula identifier", () => {
    const built = buildFormulaValues({ squares: 20, waste_suggested_bps: 1000 });
    expect(built.waste_bps).toBe(1000);
    expect(built.squares).toBe(20);
  });

  it("omits null/undefined measurement fields rather than passing them through", () => {
    const built = buildFormulaValues({ squares: 20, ridge_ft: null });
    expect(built).not.toHaveProperty("ridge_ft");
    expect(built.squares).toBe(20);
  });

  it("round-trips through evaluateFormula", () => {
    const built = buildFormulaValues({
      squares: 20,
      ridge_ft: 40,
      hip_ft: 10,
      waste_suggested_bps: 1000,
    });
    expect(evaluateFormula("ridge_ft + hip_ft", built)).toBe(50);
  });
});
