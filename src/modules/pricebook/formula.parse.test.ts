/**
 * The parse/evaluate split and the two value-free entry points it makes
 * possible (T003, T004). src/modules/pricebook/formula.test.ts stays exactly
 * as it was — it is the backward-compatibility proof that `evaluateFormula`
 * did not change — so this file covers only what is new: that parsing
 * genuinely does not evaluate, that a parsed node is walkable and reusable,
 * and that a formula can be checked and interrogated with no measurement in
 * hand.
 *
 * Pure module, no env, no DB.
 */
import { describe, expect, it } from "vitest";
import {
  evaluateAst,
  evaluateFormula,
  FormulaError,
  parseFormula,
  referencedVariables,
  validateFormula,
  type FormulaNode,
} from "./formula";

describe("parseFormula: parsing does not evaluate", () => {
  it("parses a formula with no values in hand at all", () => {
    const node = parseFormula("squares * (1 + waste_bps/10000)");
    expect(node.kind).toBe("binary");
  });

  it("does not raise division by zero at parse time — that is a fact about the values", () => {
    expect(() => parseFormula("squares / 0")).not.toThrow();
    expect(() => evaluateFormula("squares / 0", { squares: 20 })).toThrow(FormulaError);
  });

  it("does not raise 'no value supplied' at parse time either", () => {
    expect(() => parseFormula("hip_ft + valley_ft")).not.toThrow();
    expect(() => evaluateAst(parseFormula("hip_ft + valley_ft"), {})).toThrow(FormulaError);
  });

  it("still rejects at parse time everything that is a property of the text", () => {
    expect(() => parseFormula("unknown_key * 2")).toThrow(FormulaError);
    expect(() => parseFormula("sqrt(squares)")).toThrow(FormulaError);
    expect(() => parseFormula("round(squares, 2)")).toThrow(FormulaError);
    expect(() => parseFormula("(squares + 1")).toThrow(FormulaError);
    expect(() => parseFormula("squares $ 2")).toThrow(FormulaError);
    expect(() => parseFormula("")).toThrow(FormulaError);
  });

  it("builds the tree operator precedence implies, not the left-to-right one", () => {
    // 2 + 3 * 4 must nest the multiply under the add, or the AST is lying
    // about a precedence `evaluateFormula` happens to get right.
    const node = parseFormula("2 + 3 * 4");
    expect(node).toEqual<FormulaNode>({
      kind: "binary",
      operator: "+",
      left: { kind: "number", value: 2 },
      right: {
        kind: "binary",
        operator: "*",
        left: { kind: "number", value: 3 },
        right: { kind: "number", value: 4 },
      },
    });
  });
});

describe("evaluateAst: one parse, many evaluations", () => {
  it("evaluates the same node against different measurements", () => {
    const node = parseFormula("squares * (1 + waste_bps/10000)");
    expect(evaluateAst(node, { squares: 20, waste_bps: 1000 })).toBeCloseTo(22, 6);
    expect(evaluateAst(node, { squares: 30, waste_bps: 0 })).toBe(30);
  });

  it("evaluates a sub-tree on its own — the property a lazy branch will need", () => {
    // Group C's `if(cond, a, b)` evaluates ONE of its argument nodes. That is
    // only possible because a child node is independently evaluable, which is
    // what this asserts: the second argument here is never visited, so the
    // missing `hip_ft` it references cannot fail the evaluation.
    const node = parseFormula("max(squares, hip_ft)");
    expect(node.kind).toBe("call");
    if (node.kind !== "call") throw new Error("unreachable");

    expect(evaluateAst(node.args[0]!, { squares: 20 })).toBe(20);
    expect(() => evaluateAst(node, { squares: 20 })).toThrow(FormulaError);
  });

  it("does not apply the line-quantity rules — those belong to evaluateFormula", () => {
    // A negative sub-expression is legitimate (`max(hip_ft - eave_ft, 0)`);
    // only the FINAL value of a quantity formula may not be negative.
    const node = parseFormula("hip_ft - eave_ft");
    expect(evaluateAst(node, { hip_ft: 10, eave_ft: 120 })).toBe(-110);
    expect(() => evaluateFormula("hip_ft - eave_ft", { hip_ft: 10, eave_ft: 120 })).toThrow(FormulaError);
  });
});

describe("referencedVariables", () => {
  it("returns the measurement keys a formula needs", () => {
    expect(referencedVariables("eave_ft + rake_ft")).toEqual(["eave_ft", "rake_ft"]);
  });

  it("deduplicates a key referenced more than once", () => {
    expect(referencedVariables("squares * (1 + waste_bps/10000) + squares")).toEqual(["squares", "waste_bps"]);
  });

  it("returns declaration order, not order of appearance, so the list is canonical", () => {
    // Same two fields, opposite order in the text, same answer — otherwise
    // two formulas that need the same measurement would not compare equal.
    expect(referencedVariables("rake_ft + eave_ft")).toEqual(["eave_ft", "rake_ft"]);
    expect(referencedVariables("hip_ft + total_area_sqft")).toEqual(["total_area_sqft", "hip_ft"]);
  });

  it("reaches into function arguments and nested parentheses", () => {
    expect(referencedVariables("ceil((squares + hip_ft) / max(3, valley_ft))")).toEqual([
      "squares",
      "hip_ft",
      "valley_ft",
    ]);
  });

  it("returns an empty list for a formula that reads no measurement at all", () => {
    expect(referencedVariables("ceil(10 / 3)")).toEqual([]);
  });

  it("throws rather than answering [] for a formula that does not parse", () => {
    // A silent empty list would read as "needs nothing", which is the wrong
    // answer to give about a broken formula.
    expect(() => referencedVariables("squares +")).toThrow(FormulaError);
    expect(() => referencedVariables("unknown_key")).toThrow(FormulaError);
  });
});

describe("validateFormula", () => {
  it("accepts a valid formula and reports the fields it will require", () => {
    expect(validateFormula("squares * (1 + waste_bps/10000)")).toEqual({
      valid: true,
      variables: ["squares", "waste_bps"],
    });
  });

  it("checks identifiers without any values — the whole point", () => {
    // No measurement was supplied here, and none was needed.
    expect(validateFormula("ridge_ft + hip_ft").valid).toBe(true);
  });

  it("rejects an unknown identifier with a message naming it", () => {
    const result = validateFormula("shingle_count * 2");
    expect(result.valid).toBe(false);
    if (result.valid) throw new Error("unreachable");
    expect(result.error).toContain("shingle_count");
  });

  it("rejects an unknown function, bad arity, malformed syntax and an empty formula", () => {
    expect(validateFormula("sqrt(squares)").valid).toBe(false);
    expect(validateFormula("max(squares)").valid).toBe(false);
    expect(validateFormula("(squares + 1").valid).toBe(false);
    expect(validateFormula("").valid).toBe(false);
    expect(validateFormula("   ").valid).toBe(false);
  });

  it("returns a result instead of throwing, for every invalid formula", () => {
    for (const bad of ["squares $ 2", "squares +", "process.exit(1)", "1..2"]) {
      expect(() => validateFormula(bad), bad).not.toThrow();
      expect(validateFormula(bad).valid, bad).toBe(false);
    }
  });

  it("does not claim a valid formula will always evaluate", () => {
    // Division by zero and a negative result depend on the measurement; no
    // static check can rule them out, and validate must not imply it did.
    expect(validateFormula("squares / hip_ft").valid).toBe(true);
    expect(() => evaluateFormula("squares / hip_ft", { squares: 20, hip_ft: 0 })).toThrow(FormulaError);

    expect(validateFormula("hip_ft - eave_ft").valid).toBe(true);
    expect(() => evaluateFormula("hip_ft - eave_ft", { hip_ft: 10, eave_ft: 120 })).toThrow(FormulaError);
  });
});
