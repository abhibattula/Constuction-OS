/**
 * Assembly quantity formula parser + evaluator (T033 originally; split into
 * parse and evaluate by T003). data-model.md "assembly / assembly_item":
 * `quantity_formula` strings bridge measurement -> line quantity, e.g.
 * `"squares * (1 + waste_bps/10000)"`, `"eave_ft + rake_ft"`,
 * `"ceil(squares / 3)"`.
 *
 * Deliberately NOT `eval()`/`new Function()` (arbitrary code execution from
 * a text column would be a standing RCE risk): this is a tiny hand-rolled
 * recursive-descent parser over a closed grammar — numbers, whitelisted
 * identifiers, `+ - * / ( )`, and the three functions `round`, `ceil`,
 * `max`. No DB dependency: pure, deterministic, server-side-safe, and
 * importable from evals/runner.ts (which runs standalone via `tsx`,
 * outside any server-only-gated context).
 *
 * PARSE AND EVALUATE ARE SEPARATE PASSES (T003), and that separation is
 * load-bearing rather than tidy. The parser used to compute values during
 * its descent, which makes a lazily-evaluated conditional impossible: for
 * `if(x > 0, y/x, 0)` the descent would evaluate BOTH branches and throw on
 * the division the condition exists to avoid. Parsing to an AST first means
 * `evaluateAst` decides which children to visit. It is also what lets
 * `validateFormula` and `referencedVariables` (T004) answer questions about
 * a formula with no measurement in hand at all — before T004 the price-book
 * editor could only check a formula by evaluating it against a fabricated
 * measurement, and `insertAssembly` could only discover a missing field by
 * catching a failure.
 *
 * The split moves WHEN two errors are raised, never WHETHER: an unknown
 * identifier or function name, and a wrong argument count, are now parse
 * errors rather than evaluation errors. Both were `FormulaError` before and
 * still are, so no caller can tell the difference. A missing or non-finite
 * VALUE stays an evaluation error, because it is a fact about the
 * measurement rather than about the formula.
 */

/** Every identifier a formula may reference: the measurement_report quantity keys, plus `waste_bps`. */
export const MEASUREMENT_FORMULA_KEYS = [
  "total_area_sqft",
  "squares",
  "ridge_ft",
  "hip_ft",
  "valley_ft",
  "eave_ft",
  "rake_ft",
  "penetrations_count",
  "waste_bps",
] as const;
export type MeasurementFormulaKey = (typeof MEASUREMENT_FORMULA_KEYS)[number];

const MEASUREMENT_FORMULA_KEY_SET: ReadonlySet<string> = new Set(MEASUREMENT_FORMULA_KEYS);

/** Values a formula may read, keyed by the whitelisted identifiers above. Partial: a formula only needs to supply what it actually references. */
export type FormulaValues = Partial<Record<MeasurementFormulaKey, number>>;

/**
 * Thrown for every formula problem: unknown identifier/function, malformed
 * syntax, division by zero, a non-finite or negative result. Always a typed
 * error (never a bare Error), so callers can distinguish "this formula is
 * broken" from an unrelated bug.
 */
export class FormulaError extends Error {
  constructor(
    message: string,
    readonly formula?: string,
  ) {
    super(message);
    this.name = "FormulaError";
  }
}

// --- Tokenizer ---------------------------------------------------------------

type TokenType = "number" | "ident" | "+" | "-" | "*" | "/" | "(" | ")" | "," | "eof";

interface Token {
  type: TokenType;
  value: string;
  pos: number;
}

const SINGLE_CHAR_TOKENS = new Set(["+", "-", "*", "/", "(", ")", ","]);

function tokenize(formula: string): Token[] {
  const tokens: Token[] = [];
  const n = formula.length;
  let i = 0;

  while (i < n) {
    const c = formula[i]!;

    if (/\s/.test(c)) {
      i++;
      continue;
    }

    if (/[0-9.]/.test(c)) {
      const start = i;
      let seenDot = false;
      while (i < n && /[0-9.]/.test(formula[i]!)) {
        if (formula[i] === ".") {
          if (seenDot) {
            throw new FormulaError(`Invalid number literal at position ${start}`, formula);
          }
          seenDot = true;
        }
        i++;
      }
      const value = formula.slice(start, i);
      if (value === "." || value === "") {
        throw new FormulaError(`Invalid number literal at position ${start}`, formula);
      }
      tokens.push({ type: "number", value, pos: start });
      continue;
    }

    if (/[a-zA-Z_]/.test(c)) {
      const start = i;
      while (i < n && /[a-zA-Z0-9_]/.test(formula[i]!)) i++;
      tokens.push({ type: "ident", value: formula.slice(start, i), pos: start });
      continue;
    }

    if (SINGLE_CHAR_TOKENS.has(c)) {
      tokens.push({ type: c as TokenType, value: c, pos: i });
      i++;
      continue;
    }

    throw new FormulaError(`Unexpected character "${c}" at position ${i}`, formula);
  }

  tokens.push({ type: "eof", value: "", pos: n });
  return tokens;
}

// --- The AST -------------------------------------------------------------------

const FUNCTION_ARITY = { round: 1, ceil: 1, max: 2 } as const;

/** The closed set of functions the grammar admits. */
export type FormulaFunctionName = keyof typeof FUNCTION_ARITY;

export type FormulaBinaryOperator = "+" | "-" | "*" | "/";

/**
 * A parsed formula. Every node is shape-checked at parse time — an
 * identifier that is not whitelisted, a function that does not exist, and a
 * call with the wrong argument count can none of them be represented here —
 * so `evaluateAst` below never re-validates structure, only values.
 *
 * `pos` rides along on `variable` so an evaluation-time "no value supplied"
 * message can still point at the character the reader is looking for.
 */
export type FormulaNode =
  | { readonly kind: "number"; readonly value: number }
  | { readonly kind: "variable"; readonly name: MeasurementFormulaKey; readonly pos: number }
  | {
      readonly kind: "binary";
      readonly operator: FormulaBinaryOperator;
      readonly left: FormulaNode;
      readonly right: FormulaNode;
    }
  | { readonly kind: "call"; readonly name: FormulaFunctionName; readonly args: readonly FormulaNode[] };

// --- Parser (recursive descent, no evaluation) -----------------------------------
//
// Grammar (standard arithmetic precedence: * / bind tighter than + -):
//   expr   := term (('+' | '-') term)*
//   term   := factor (('*' | '/') factor)*
//   factor := NUMBER | IDENT | IDENT '(' args ')' | '(' expr ')'
//   args   := expr (',' expr)*

class FormulaParser {
  private pos = 0;

  constructor(
    private readonly tokens: Token[],
    private readonly formula: string,
  ) {}

  parse(): FormulaNode {
    const node = this.parseExpr();
    const trailing = this.peek();
    if (trailing.type !== "eof") {
      throw new FormulaError(`Unexpected token "${trailing.value}" at position ${trailing.pos}`, this.formula);
    }
    return node;
  }

  private peek(): Token {
    return this.tokens[this.pos]!;
  }

  private advance(): Token {
    return this.tokens[this.pos++]!;
  }

  private expect(type: TokenType): Token {
    const token = this.peek();
    if (token.type !== type) {
      throw new FormulaError(
        `Expected "${type}" but found "${token.value || "end of formula"}" at position ${token.pos}`,
        this.formula,
      );
    }
    return this.advance();
  }

  private parseExpr(): FormulaNode {
    let node = this.parseTerm();
    for (;;) {
      const token = this.peek();
      if (token.type === "+" || token.type === "-") {
        this.advance();
        node = { kind: "binary", operator: token.type, left: node, right: this.parseTerm() };
      } else {
        break;
      }
    }
    return node;
  }

  private parseTerm(): FormulaNode {
    let node = this.parseFactor();
    for (;;) {
      const token = this.peek();
      if (token.type === "*" || token.type === "/") {
        this.advance();
        node = { kind: "binary", operator: token.type, left: node, right: this.parseFactor() };
      } else {
        break;
      }
    }
    return node;
  }

  private parseFactor(): FormulaNode {
    const token = this.peek();

    if (token.type === "number") {
      this.advance();
      return { kind: "number", value: Number(token.value) };
    }

    if (token.type === "(") {
      this.advance();
      const node = this.parseExpr();
      this.expect(")");
      return node;
    }

    if (token.type === "ident") {
      this.advance();
      if (this.peek().type === "(") {
        return this.parseFunctionCall(token.value);
      }
      return this.parseIdentifier(token.value, token.pos);
    }

    throw new FormulaError(
      `Unexpected token "${token.value || "end of formula"}" at position ${token.pos}`,
      this.formula,
    );
  }

  private parseFunctionCall(name: string): FormulaNode {
    const arity = FUNCTION_ARITY[name as FormulaFunctionName];
    if (arity === undefined) {
      throw new FormulaError(`Unknown function "${name}"`, this.formula);
    }
    this.expect("(");
    const args: FormulaNode[] = [this.parseExpr()];
    while (this.peek().type === ",") {
      this.advance();
      args.push(this.parseExpr());
    }
    this.expect(")");

    if (args.length !== arity) {
      throw new FormulaError(
        `Function "${name}" takes exactly ${arity} argument${arity === 1 ? "" : "s"}, got ${args.length}`,
        this.formula,
      );
    }

    return { kind: "call", name: name as FormulaFunctionName, args };
  }

  private parseIdentifier(name: string, pos: number): FormulaNode {
    if (!MEASUREMENT_FORMULA_KEY_SET.has(name)) {
      throw new FormulaError(`Unknown identifier "${name}" at position ${pos}`, this.formula);
    }
    return { kind: "variable", name: name as MeasurementFormulaKey, pos };
  }
}

/**
 * Parse a `quantity_formula` string into its AST. Throws `FormulaError` for
 * an empty formula, an invalid character, malformed syntax, an identifier
 * outside the whitelist, an unknown function, or a call with the wrong
 * argument count — every problem that is a property of the formula TEXT
 * rather than of the measurement it will later be evaluated against.
 *
 * Reads no values and needs none. Parsing is cheap and deterministic, so
 * callers holding a formula string are free to re-parse; callers evaluating
 * one formula against many measurements should parse once and reuse the node.
 */
export function parseFormula(formula: string): FormulaNode {
  if (typeof formula !== "string" || formula.trim() === "") {
    throw new FormulaError("Formula must be a non-empty string", formula);
  }
  return new FormulaParser(tokenize(formula), formula).parse();
}

// --- Evaluator -------------------------------------------------------------------

function roundHalfUp(x: number): number {
  return Math.floor(x + 0.5);
}

/**
 * Evaluate a parsed formula against a set of measurement values. Throws
 * `FormulaError` for a whitelisted identifier with no value supplied, a
 * non-finite supplied value, or division by zero — the three failures that
 * depend on the measurement rather than on the formula text.
 *
 * `formula` is optional and carries only error context (`FormulaError.formula`);
 * pass it when the original text is to hand.
 *
 * Recursive over the node's children, so a node type may choose which of its
 * children to visit: that is the property a lazily-evaluated `if` needs, and
 * the reason parsing no longer computes as it descends.
 *
 * The result is a raw number: NOT range-checked, and legitimately negative or
 * non-finite for a sub-expression (`max(hip_ft - eave_ft, 0)` needs its first
 * argument to be allowed to go negative). `evaluateFormula` applies the
 * line-quantity rules to the FINAL value.
 */
export function evaluateAst(node: FormulaNode, values: FormulaValues, formula?: string): number {
  switch (node.kind) {
    case "number":
      return node.value;
    case "variable":
      return resolveVariable(node.name, values, formula);
    case "binary":
      return evaluateBinary(node, values, formula);
    case "call":
      return evaluateCall(node, values, formula);
  }
}

function resolveVariable(name: MeasurementFormulaKey, values: FormulaValues, formula?: string): number {
  const value = values[name];
  if (value === undefined || value === null) {
    throw new FormulaError(`No value supplied for identifier "${name}"`, formula);
  }
  if (!Number.isFinite(value)) {
    throw new FormulaError(`Value supplied for identifier "${name}" is not finite`, formula);
  }
  return value;
}

function evaluateBinary(
  node: Extract<FormulaNode, { kind: "binary" }>,
  values: FormulaValues,
  formula?: string,
): number {
  const left = evaluateAst(node.left, values, formula);
  const right = evaluateAst(node.right, values, formula);
  switch (node.operator) {
    case "+":
      return left + right;
    case "-":
      return left - right;
    case "*":
      return left * right;
    case "/":
      if (right === 0) {
        throw new FormulaError("Division by zero", formula);
      }
      return left / right;
  }
}

function evaluateCall(
  node: Extract<FormulaNode, { kind: "call" }>,
  values: FormulaValues,
  formula?: string,
): number {
  switch (node.name) {
    case "round":
      return roundHalfUp(evaluateAst(node.args[0]!, values, formula));
    case "ceil":
      return Math.ceil(evaluateAst(node.args[0]!, values, formula));
    case "max":
      return Math.max(evaluateAst(node.args[0]!, values, formula), evaluateAst(node.args[1]!, values, formula));
  }
}

/**
 * Evaluate a `quantity_formula` string against a set of measurement values.
 * Deterministic and side-effect-free. Throws `FormulaError` for any of:
 * malformed syntax, an unknown identifier/function, division by zero, a
 * non-finite value, or a non-finite/negative overall result (a line
 * quantity can never be negative).
 *
 * A parse-then-evaluate wrapper since T003; the signature and every observable
 * behaviour are unchanged, which is what src/modules/pricebook/formula.test.ts
 * pins.
 */
export function evaluateFormula(formula: string, values: FormulaValues): number {
  const result = evaluateAst(parseFormula(formula), values, formula);

  if (!Number.isFinite(result)) {
    throw new FormulaError(`Formula result is not finite: ${result}`, formula);
  }
  if (result < 0) {
    throw new FormulaError(`Formula result must be >= 0, got ${result}`, formula);
  }

  return result;
}

// --- Inspection without a measurement (T004) ---------------------------------------

function collectVariables(node: FormulaNode, into: Set<MeasurementFormulaKey>): void {
  switch (node.kind) {
    case "number":
      return;
    case "variable":
      into.add(node.name);
      return;
    case "binary":
      collectVariables(node.left, into);
      collectVariables(node.right, into);
      return;
    case "call":
      for (const arg of node.args) collectVariables(arg, into);
      return;
  }
}

/**
 * Which measurement keys a formula needs a value for, deduplicated and
 * returned in `MEASUREMENT_FORMULA_KEYS` declaration order — canonical, so
 * two formulas reading the same fields produce the same list however they
 * were written, and a caller may compare or persist it.
 *
 * The question `insertAssembly` actually wants to ask. Today it can only
 * find out that an assembly needs `hip_ft` by evaluating it and catching the
 * failure, which reports one missing field per attempt and reports it as an
 * error rather than as a requirement.
 *
 * Throws `FormulaError` if the formula does not parse — an unparseable
 * formula has no answer to give, and a silent `[]` would read as "needs
 * nothing".
 */
export function referencedVariables(formula: string): MeasurementFormulaKey[] {
  const found = new Set<MeasurementFormulaKey>();
  collectVariables(parseFormula(formula), found);
  return MEASUREMENT_FORMULA_KEYS.filter((key) => found.has(key));
}

export type FormulaValidation =
  | { readonly valid: true; readonly variables: MeasurementFormulaKey[] }
  | { readonly valid: false; readonly error: string };

/**
 * Check a formula's syntax and identifiers WITHOUT any values — what the
 * price-book editor needs when a contractor is typing a `quantity_formula`
 * into a text field and there is no measurement in the room. Returns a
 * result rather than throwing, because "this formula is invalid" is the
 * normal outcome of validation, not an exceptional one; `error` is the
 * `FormulaError` message, already written for a human.
 *
 * A `valid` result carries `variables` (same contract as
 * `referencedVariables`) so the editor can tell the contractor which
 * measurement fields the formula will require — one call, not two parses.
 *
 * "Valid" means it will parse and, given values for `variables`, evaluate.
 * It does NOT mean every evaluation will succeed: division by zero and a
 * negative result depend on the measurement, and no amount of static
 * checking can rule them out. Anything that is not a `FormulaError`
 * propagates — a bug in the parser must not be reported to a contractor as
 * a syntax error in their formula.
 */
export function validateFormula(formula: string): FormulaValidation {
  try {
    const found = new Set<MeasurementFormulaKey>();
    collectVariables(parseFormula(formula), found);
    return { valid: true, variables: MEASUREMENT_FORMULA_KEYS.filter((key) => found.has(key)) };
  } catch (error) {
    if (error instanceof FormulaError) {
      return { valid: false, error: error.message };
    }
    throw error;
  }
}

/**
 * Snake-case measurement quantities in the shape the DB / golden eval JSON
 * fixtures carry (data-model.md field names) — the natural input shape for
 * building `FormulaValues`. The one rename: `waste_suggested_bps` (the
 * `measurement_report` column name) becomes the `waste_bps` formula
 * identifier (binding decision 3, group-F-brief.md: formulas reference
 * `waste_bps`, not the DB's longer column name). Null/undefined fields are
 * dropped rather than passed through, so `evaluateFormula` reports a clean
 * "no value supplied" error for any formula that actually needs them.
 */
export interface MeasurementFormulaInput {
  total_area_sqft?: number | null;
  squares?: number | null;
  ridge_ft?: number | null;
  hip_ft?: number | null;
  valley_ft?: number | null;
  eave_ft?: number | null;
  rake_ft?: number | null;
  penetrations_count?: number | null;
  waste_suggested_bps?: number | null;
}

export function buildFormulaValues(measurement: MeasurementFormulaInput): FormulaValues {
  const values: FormulaValues = {};
  if (measurement.total_area_sqft != null) values.total_area_sqft = measurement.total_area_sqft;
  if (measurement.squares != null) values.squares = measurement.squares;
  if (measurement.ridge_ft != null) values.ridge_ft = measurement.ridge_ft;
  if (measurement.hip_ft != null) values.hip_ft = measurement.hip_ft;
  if (measurement.valley_ft != null) values.valley_ft = measurement.valley_ft;
  if (measurement.eave_ft != null) values.eave_ft = measurement.eave_ft;
  if (measurement.rake_ft != null) values.rake_ft = measurement.rake_ft;
  if (measurement.penetrations_count != null) values.penetrations_count = measurement.penetrations_count;
  if (measurement.waste_suggested_bps != null) values.waste_bps = measurement.waste_suggested_bps;
  return values;
}
