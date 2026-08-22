/**
 * Assembly quantity formula parser + evaluator (T033 originally; split into
 * parse and evaluate by T003; conditions and the measurement-detail
 * vocabulary added by T022/T023). data-model.md "assembly / assembly_item":
 * `quantity_formula` strings bridge measurement -> line quantity, e.g.
 * `"squares * (1 + waste_bps/10000)"`, `"eave_ft + rake_ft"`,
 * `"ceil(squares / 3)"`, and now `"if(pitch_rise >= 8, squares, 0)"`.
 *
 * Deliberately NOT `eval()`/`new Function()` (arbitrary code execution from
 * a text column would be a standing RCE risk): this is a tiny hand-rolled
 * recursive-descent parser over a closed grammar — numbers, whitelisted
 * identifiers, `+ - * / ( )`, the comparison operators, and a closed set of
 * functions. No DB dependency: pure, deterministic, server-side-safe, and
 * importable from evals/runner.ts (which runs standalone via `tsx`, outside
 * any server-only-gated context).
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
 *
 * WHY EXTENDING THIS GRAMMAR IS SAFE (research.md D5, and the acceptance
 * criterion for T021). Every token the extension introduces was previously
 * a HARD ERROR, so no formula string that parses today can change meaning:
 *
 *   - `<`, `>`, `=` and `!` were TOKENIZER errors ("Unexpected character").
 *   - `min`, `floor`, `abs`, `if`, `and`, `or` and `not` were UNKNOWN
 *     FUNCTION errors, exactly as `sqrt` still is.
 *   - Unary `-`/`+` was a parse error ("Unexpected token").
 *
 * src/modules/pricebook/formula.test.ts is the proof and must keep passing
 * UNMODIFIED; src/modules/pricebook/formula.conditions.test.ts mechanises
 * the argument by asserting that file's case count and that not one of its
 * formula strings contains a token this extension gives a new meaning to.
 */

/**
 * Every identifier a formula may reference.
 *
 * ORDER IS PART OF THE CONTRACT: `referencedVariables` returns its answer
 * in this declaration order so that two formulas reading the same fields
 * produce the same list however they were written. The nine original keys
 * therefore keep their original positions and T023's measurement-detail
 * vocabulary is APPENDED — an insertion in the middle would silently
 * reorder answers callers may already have persisted or compared.
 *
 * Most of these are columns on `measurement_report` (migration 0040).
 * Three are DERIVED in `buildFormulaValues` rather than stored, and are
 * marked as such below.
 */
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
  // --- T023, the measurement-detail vocabulary conditions need -----------
  /** Rise per 12 of run. 8 means 8/12. Backfilled from `predominant_pitch` by migration 0040. */
  "pitch_rise",
  /** DERIVED: `sqrt(1 + (pitch_rise/12)^2)` — the slope factor that turns plan area into roof area. */
  "pitch_multiplier",
  "stories",
  "layer_count",
  /** DERIVED: `squares` less the steep and low-slope portions — see `buildFormulaValues`. */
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
  /** 1 (open, drive-up) to 5 (no access for a truck). Ordinal, so it compares. */
  "access_rating",
] as const;
export type MeasurementFormulaKey = (typeof MEASUREMENT_FORMULA_KEYS)[number];

const MEASUREMENT_FORMULA_KEY_SET: ReadonlySet<string> = new Set(MEASUREMENT_FORMULA_KEYS);

/**
 * Values a formula may read. Keyed by the whitelisted identifiers above,
 * and PARTIAL: a formula only needs to supply what it actually references.
 *
 * The string index signature is what lets an assembly's own named variables
 * (T028, `assembly_variable`) share one value bag with the measurement keys
 * — those names are not knowable at compile time. The parser is still the
 * gate: an identifier that is neither a measurement key nor in the scope
 * passed to `parseFormula` is a parse error, so the loose index signature
 * widens what can be STORED here, never what a formula may reference.
 */
export type FormulaValues = Partial<Record<MeasurementFormulaKey, number>> & Partial<Record<string, number>>;

/**
 * Extra identifiers a formula may reference beyond `MEASUREMENT_FORMULA_KEYS`.
 *
 * The one caller today is the assembly-variable evaluator (T028,
 * src/modules/pricebook/index.ts): each variable's name joins the scope for
 * every formula evaluated after it. Omitted or empty means the measurement
 * whitelist and nothing else — the default every existing caller gets.
 */
export interface FormulaScopeOptions {
  readonly scope?: readonly string[];
}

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

type TokenType =
  | "number"
  | "ident"
  | "+"
  | "-"
  | "*"
  | "/"
  | "("
  | ")"
  | ","
  | "<"
  | "<="
  | ">"
  | ">="
  | "="
  | "!="
  | "eof";

interface Token {
  type: TokenType;
  value: string;
  pos: number;
}

const SINGLE_CHAR_TOKENS = new Set(["+", "-", "*", "/", "(", ")", ","]);

/**
 * The comparison spellings the grammar accepts, longest first so `<=` is
 * never mis-read as `<` followed by a stray `=`.
 *
 * Three of them are aliases, deliberately: a contractor writing a formula
 * is not a programmer, and `=`, `==`, `<>` and `!=` are all things people
 * actually type. They normalise onto two token types (`=` and `!=`) here,
 * so downstream there is exactly one equality operator and one inequality
 * operator to reason about.
 */
const COMPARISON_SPELLINGS: readonly (readonly [string, TokenType])[] = [
  ["<=", "<="],
  [">=", ">="],
  ["==", "="],
  ["!=", "!="],
  ["<>", "!="],
  ["<", "<"],
  [">", ">"],
  ["=", "="],
];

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

    // T022. Every character reached here — `<`, `>`, `=`, `!` — was an
    // "Unexpected character" tokenizer error before this block existed,
    // which is precisely why adding it cannot change what an existing
    // formula means. A lone `!` still is one: `!` only appears as `!=`.
    const comparison = COMPARISON_SPELLINGS.find((spelling) => formula.startsWith(spelling[0], i));
    if (comparison) {
      tokens.push({ type: comparison[1], value: comparison[0], pos: i });
      i += comparison[0].length;
      continue;
    }

    throw new FormulaError(`Unexpected character "${c}" at position ${i}`, formula);
  }

  tokens.push({ type: "eof", value: "", pos: n });
  return tokens;
}

// --- The AST -------------------------------------------------------------------

/**
 * The closed set of functions the grammar admits, with their arity.
 *
 * `if`, `and` and `or` are LAZY — see `evaluateCall`. Everything else
 * evaluates all of its arguments.
 *
 * Looked up with `Object.hasOwn` rather than a bare index (T113): a plain
 * `FUNCTION_ARITY[name]` reaches `Object.prototype`, so `toString(squares)`
 * resolved to a function and reported its arity mismatch against native
 * code instead of saying the function does not exist.
 */
const FUNCTION_ARITY = {
  round: 1,
  ceil: 1,
  floor: 1,
  abs: 1,
  max: 2,
  min: 2,
  if: 3,
  and: 2,
  or: 2,
  not: 1,
} as const;

/** The closed set of functions the grammar admits. */
export type FormulaFunctionName = keyof typeof FUNCTION_ARITY;

export type FormulaBinaryOperator = "+" | "-" | "*" | "/";

/** Comparison operators, after the spelling aliases have been normalised. */
export type FormulaComparisonOperator = "<" | "<=" | ">" | ">=" | "=" | "!=";

/**
 * A parsed formula. Every node is shape-checked at parse time — an
 * identifier that is not whitelisted, a function that does not exist, and a
 * call with the wrong argument count can none of them be represented here —
 * so `evaluateAst` below never re-validates structure, only values.
 *
 * `pos` rides along on `variable` so an evaluation-time "no value supplied"
 * message can still point at the character the reader is looking for.
 *
 * `variable.name` is a plain `string` rather than `MeasurementFormulaKey`
 * because an assembly's own named variables (T028) are not knowable at
 * compile time. The parser still refuses anything outside the whitelist
 * plus the scope it was given, so the widening costs no safety.
 */
export type FormulaNode =
  | { readonly kind: "number"; readonly value: number }
  | { readonly kind: "variable"; readonly name: string; readonly pos: number }
  | {
      readonly kind: "binary";
      readonly operator: FormulaBinaryOperator;
      readonly left: FormulaNode;
      readonly right: FormulaNode;
    }
  | {
      readonly kind: "compare";
      readonly operator: FormulaComparisonOperator;
      readonly left: FormulaNode;
      readonly right: FormulaNode;
    }
  | { readonly kind: "unary"; readonly operator: "-" | "+"; readonly operand: FormulaNode }
  | { readonly kind: "call"; readonly name: FormulaFunctionName; readonly args: readonly FormulaNode[] };

// --- Parser (recursive descent, no evaluation) -----------------------------------
//
// Grammar (standard arithmetic precedence: * / bind tighter than + -, and
// a comparison binds loosest of all so `squares + 1 > 2` reads the way it
// looks):
//   expr     := additive (COMPARE additive)?     -- NON-associative
//   additive := term (('+' | '-') term)*
//   term     := unary (('*' | '/') unary)*
//   unary    := ('-' | '+') unary | factor
//   factor   := NUMBER | IDENT | IDENT '(' args ')' | '(' expr ')'
//   args     := expr (',' expr)*
//
// The two levels T022 inserted (`expr`'s comparison tail and `unary`) are
// both pass-throughs for any formula that uses neither, so every existing
// formula parses to the byte-identical tree it did before.

const COMPARISON_TOKEN_TYPES: ReadonlySet<TokenType> = new Set<TokenType>(["<", "<=", ">", ">=", "=", "!="]);

class FormulaParser {
  private pos = 0;

  constructor(
    private readonly tokens: Token[],
    private readonly formula: string,
    private readonly scope: ReadonlySet<string>,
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

  /**
   * A comparison is NON-associative: `a < b` is a formula, `a < b < c` is a
   * syntax error rather than the silent `(a < b) < c` a left-associative
   * loop would build. Comparing a 1/0 against a measurement is never what
   * the author meant, and this is a money path — refusing beats guessing.
   */
  private parseExpr(): FormulaNode {
    const left = this.parseAdditive();
    const token = this.peek();
    if (!COMPARISON_TOKEN_TYPES.has(token.type)) {
      return left;
    }
    this.advance();
    const node: FormulaNode = {
      kind: "compare",
      operator: token.type as FormulaComparisonOperator,
      left,
      right: this.parseAdditive(),
    };
    const trailing = this.peek();
    if (COMPARISON_TOKEN_TYPES.has(trailing.type)) {
      throw new FormulaError(
        `Comparisons do not chain — write and(a ${token.value} b, b ${trailing.value} c) instead (position ${trailing.pos})`,
        this.formula,
      );
    }
    return node;
  }

  private parseAdditive(): FormulaNode {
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
    let node = this.parseUnary();
    for (;;) {
      const token = this.peek();
      if (token.type === "*" || token.type === "/") {
        this.advance();
        node = { kind: "binary", operator: token.type, left: node, right: this.parseUnary() };
      } else {
        break;
      }
    }
    return node;
  }

  private parseUnary(): FormulaNode {
    const token = this.peek();
    if (token.type === "-" || token.type === "+") {
      this.advance();
      return { kind: "unary", operator: token.type, operand: this.parseUnary() };
    }
    return this.parseFactor();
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
    if (!Object.hasOwn(FUNCTION_ARITY, name)) {
      throw new FormulaError(`Unknown function "${name}"`, this.formula);
    }
    const arity = FUNCTION_ARITY[name as FormulaFunctionName];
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
    if (!MEASUREMENT_FORMULA_KEY_SET.has(name) && !this.scope.has(name)) {
      throw new FormulaError(`Unknown identifier "${name}" at position ${pos}`, this.formula);
    }
    return { kind: "variable", name, pos };
  }
}

const EMPTY_SCOPE: ReadonlySet<string> = new Set<string>();

function scopeSet(options?: FormulaScopeOptions): ReadonlySet<string> {
  if (!options?.scope || options.scope.length === 0) return EMPTY_SCOPE;
  return new Set(options.scope);
}

/**
 * Parse a `quantity_formula` string into its AST. Throws `FormulaError` for
 * an empty formula, an invalid character, malformed syntax, an identifier
 * outside the whitelist (plus `options.scope`), an unknown function, or a
 * call with the wrong argument count — every problem that is a property of
 * the formula TEXT rather than of the measurement it will later be
 * evaluated against.
 *
 * Reads no values and needs none. Parsing is cheap and deterministic, so
 * callers holding a formula string are free to re-parse; callers evaluating
 * one formula against many measurements should parse once and reuse the node.
 */
export function parseFormula(formula: string, options?: FormulaScopeOptions): FormulaNode {
  if (typeof formula !== "string" || formula.trim() === "") {
    throw new FormulaError("Formula must be a non-empty string", formula);
  }
  return new FormulaParser(tokenize(formula), formula, scopeSet(options)).parse();
}

// --- Evaluator -------------------------------------------------------------------

function roundHalfUp(x: number): number {
  return Math.floor(x + 0.5);
}

/**
 * Truth, for a grammar whose only value type is a number: anything but zero.
 *
 * Guarded on finiteness so a condition can never silently pick a branch on
 * a NaN. Nothing reachable produces one today (values are checked finite on
 * the way in and division by zero throws), which is exactly why the guard
 * is cheap and worth having before someone adds an operator that can.
 */
function isTruthy(value: number, formula?: string): boolean {
  if (!Number.isFinite(value)) {
    throw new FormulaError(`Condition value is not finite: ${value}`, formula);
  }
  return value !== 0;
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
 * children to visit: that is the property `if`, `and` and `or` need, and
 * the reason parsing no longer computes as it descends. `if(x > 0, y/x, 0)`
 * evaluates ONE branch and therefore does not divide by zero.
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
    case "compare":
      return evaluateCompare(node, values, formula);
    case "unary": {
      const operand = evaluateAst(node.operand, values, formula);
      return node.operator === "-" ? -operand : operand;
    }
    case "call":
      return evaluateCall(node, values, formula);
  }
}

function resolveVariable(name: string, values: FormulaValues, formula?: string): number {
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

/**
 * Comparisons yield 1 or 0 (research.md D5) so they compose with the
 * arithmetic already in the grammar: `squares * (pitch_rise >= 8)` is a
 * legitimate way to write the same thing `if(pitch_rise >= 8, squares, 0)`
 * says more plainly.
 *
 * `=` is exact. That is the honest behaviour for a grammar with one numeric
 * type and no epsilon to pick, and it is why the measurement fields worth
 * testing for equality (`stories`, `layer_count`, counts) are integers.
 */
function evaluateCompare(
  node: Extract<FormulaNode, { kind: "compare" }>,
  values: FormulaValues,
  formula?: string,
): number {
  const left = evaluateAst(node.left, values, formula);
  const right = evaluateAst(node.right, values, formula);
  switch (node.operator) {
    case "<":
      return left < right ? 1 : 0;
    case "<=":
      return left <= right ? 1 : 0;
    case ">":
      return left > right ? 1 : 0;
    case ">=":
      return left >= right ? 1 : 0;
    case "=":
      return left === right ? 1 : 0;
    case "!=":
      return left !== right ? 1 : 0;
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
    case "floor":
      return Math.floor(evaluateAst(node.args[0]!, values, formula));
    case "abs":
      return Math.abs(evaluateAst(node.args[0]!, values, formula));
    case "max":
      return Math.max(evaluateAst(node.args[0]!, values, formula), evaluateAst(node.args[1]!, values, formula));
    case "min":
      return Math.min(evaluateAst(node.args[0]!, values, formula), evaluateAst(node.args[1]!, values, formula));
    // --- The lazy three (T022) ------------------------------------------
    // THE WHOLE POINT of T003's parse/evaluate split. Each of these visits
    // only the children it needs, so the branch not taken cannot throw:
    // `if(x > 0, y/x, 0)` never divides, and `and(squares > 0, hip_ft > 0)`
    // never asks for `hip_ft` on a measurement that has none once the first
    // test has already decided the answer.
    case "if":
      return isTruthy(evaluateAst(node.args[0]!, values, formula), formula)
        ? evaluateAst(node.args[1]!, values, formula)
        : evaluateAst(node.args[2]!, values, formula);
    case "and":
      return isTruthy(evaluateAst(node.args[0]!, values, formula), formula) &&
        isTruthy(evaluateAst(node.args[1]!, values, formula), formula)
        ? 1
        : 0;
    case "or":
      return isTruthy(evaluateAst(node.args[0]!, values, formula), formula) ||
        isTruthy(evaluateAst(node.args[1]!, values, formula), formula)
        ? 1
        : 0;
    case "not":
      return isTruthy(evaluateAst(node.args[0]!, values, formula), formula) ? 0 : 1;
  }
}

/**
 * Evaluate a `quantity_formula` string against a set of measurement values.
 * Deterministic and side-effect-free. Throws `FormulaError` for any of:
 * malformed syntax, an unknown identifier/function, division by zero, a
 * non-finite value, or a non-finite/negative overall result (a line
 * quantity can never be negative).
 *
 * ZERO IS A LEGITIMATE ANSWER and always was — it is what a conditional
 * formula returns when its condition does not hold, which is the entire
 * point of T029's steep-slope fix.
 *
 * A parse-then-evaluate wrapper since T003; the signature and every observable
 * behaviour are unchanged, which is what src/modules/pricebook/formula.test.ts
 * pins.
 */
export function evaluateFormula(formula: string, values: FormulaValues, options?: FormulaScopeOptions): number {
  const result = evaluateAst(parseFormula(formula, options), values, formula);

  if (!Number.isFinite(result)) {
    throw new FormulaError(`Formula result is not finite: ${result}`, formula);
  }
  if (result < 0) {
    throw new FormulaError(`Formula result must be >= 0, got ${result}`, formula);
  }

  return result;
}

// --- Inspection without a measurement (T004) ---------------------------------------

function union(sets: Set<string>[]): Set<string> {
  const all = new Set<string>();
  for (const set of sets) for (const name of set) all.add(name);
  return all;
}

function intersect(a: Set<string>, b: Set<string>): Set<string> {
  const both = new Set<string>();
  for (const name of a) if (b.has(name)) both.add(name);
  return both;
}

/** Every variable name the text mentions, whatever path evaluation takes. Backs `referencedVariables`. */
function mentionedVariables(node: FormulaNode): Set<string> {
  switch (node.kind) {
    case "number":
      return new Set();
    case "variable":
      return new Set([node.name]);
    case "binary":
    case "compare":
      return union([mentionedVariables(node.left), mentionedVariables(node.right)]);
    case "unary":
      return mentionedVariables(node.operand);
    case "call":
      return union(node.args.map(mentionedVariables));
  }
}

/**
 * The variables an evaluation is GUARANTEED to need — the ones referenced
 * on every path through the formula, not every identifier that appears in
 * its text. Backs `requiredVariables`; `mentionedVariables` above is the
 * other half of the pair.
 *
 * BRANCH-AWARE BECAUSE THE EVALUATOR IS (review finding 4). A static walk
 * reports `flashing_ft` for `if(chimney_count > 0, flashing_ft, 0)`, which
 * evaluates perfectly well on a roof with no chimneys and no flashing
 * measured. Latent while nothing consumed the answer; the moment something
 * refuses an assembly for a "missing" variable (T117's
 * `missing_measurement:<var>`), the over-report becomes a refusal to price
 * an assembly that prices fine.
 *
 * So a lazy node contributes only what it will definitely read:
 *
 *   - `if(c, t, e)` -> vars(c), plus what BOTH branches need. A variable
 *     only one branch reads is genuinely optional: the other branch is a
 *     complete evaluation without it.
 *   - `and(a, b)` / `or(a, b)` -> vars(a). `b` is reached only when `a`
 *     did not already decide the answer.
 *   - `not(a)` -> vars(a), which is always evaluated.
 *
 * For a formula containing none of those — every formula that existed
 * before T022 — this is the plain union it always was, so no existing
 * answer moves.
 */
function collectVariables(node: FormulaNode): Set<string> {
  switch (node.kind) {
    case "number":
      return new Set();
    case "variable":
      return new Set([node.name]);
    case "binary":
    case "compare":
      return union([collectVariables(node.left), collectVariables(node.right)]);
    case "unary":
      return collectVariables(node.operand);
    case "call":
      switch (node.name) {
        case "if":
          return union([
            collectVariables(node.args[0]!),
            intersect(collectVariables(node.args[1]!), collectVariables(node.args[2]!)),
          ]);
        case "and":
        case "or":
          return collectVariables(node.args[0]!);
        default:
          return union(node.args.map(collectVariables));
      }
  }
}

/**
 * TWO QUESTIONS, TWO NAMES (fix round 2, review N2).
 *
 * "Which variables does this formula mention?" and "which will evaluating it
 * definitely need?" are different questions once the grammar has lazy nodes,
 * and one name answering both gets one of them wrong. The first round made
 * `referencedVariables` answer the SECOND question, which inverted its
 * failure mode: `validateFormula("if(pitch_rise >= 8, squares, 0)")` reported
 * `["pitch_rise"]`, and evaluating with only `pitch_rise` throws on the
 * missing `squares`. A promise of "given values for these, it evaluates"
 * became false.
 *
 *   - `referencedVariables` — the UNION. A SUPERSET of what any single
 *     evaluation needs, so "supply all of these and it will evaluate" is
 *     true. What a price-book editor should show, and what a capability
 *     question ("does this formula involve waste at all?") must ask.
 *   - `requiredVariables` — the INTERSECTION over branches. What every path
 *     needs. What a "you are missing a measurement" refusal must ask, or it
 *     refuses an assembly it could have priced.
 *
 * Getting these the wrong way round is safe in one direction and unsafe in
 * the other: over-reporting a requirement blocks work that would succeed,
 * under-reporting a reference silently drops a fact.
 */

function measurementKeysOf(found: Set<string>): MeasurementFormulaKey[] {
  return MEASUREMENT_FORMULA_KEYS.filter((key) => found.has(key));
}

/**
 * Every measurement key the formula MENTIONS, deduplicated and returned in
 * `MEASUREMENT_FORMULA_KEYS` declaration order — canonical, so two formulas
 * reading the same fields produce the same list however they were written,
 * and a caller may compare or persist it.
 *
 * A superset of what any one evaluation needs: for a conditional formula it
 * includes variables only one branch reads. That is the right answer for
 * "what could this formula ever look at" — telling an estimator which fields
 * a formula involves, or asking whether it involves a particular one at all.
 * For "what must I have before this will evaluate", use `requiredVariables`.
 *
 * Names from `options.scope` are deliberately EXCLUDED from the answer: an
 * assembly variable is resolved by the assembly itself before any item
 * formula runs, so it is never something the caller has to go and find.
 *
 * Throws `FormulaError` if the formula does not parse — an unparseable
 * formula has no answer to give, and a silent `[]` would read as "needs
 * nothing".
 */
export function referencedVariables(formula: string, options?: FormulaScopeOptions): MeasurementFormulaKey[] {
  return measurementKeysOf(mentionedVariables(parseFormula(formula, options)));
}

/**
 * Does this quantity formula apply a waste factor BY ITSELF?
 *
 * ITS MEANING INVERTED WITH T038, and the rename records that. It began life
 * (as `wasteAppliesToFormula`) answering "does this item take waste?", read
 * off the formula, because before waste had a home on the line the formula
 * was the only place it could be expressed — which is exactly what migration
 * 0037's backfill read. Splitting waste onto the line makes the same fact
 * mean the opposite thing: a formula that still multiplies waste in is a
 * formula that will apply it TWICE, once itself and once at the line.
 *
 * So this is now the DOUBLE-APPLICATION DETECTOR. `applyBaselineCatalog`
 * refuses to seed a formula that trips it, and
 * src/modules/estimate/line-pricing.ts forces the line's waste to zero for
 * any formula that does — which is what protects a contractor's own
 * waste-bearing formula, and any seeded row migration 0046 deliberately
 * declined to rewrite, without either of them needing to be on a list.
 *
 * `referencedVariables` — the UNION — and NOT `requiredVariables` (review
 * N3). This is a CAPABILITY question: "could this formula ever apply a waste
 * factor?" Asking the necessity question instead drops `waste_bps` from a
 * conditional formula like
 * `if(pitch_rise >= 8, ceil(squares*(1+waste_bps/10000)), squares)`, which
 * does take waste on the branch that fires — and applying it twice on that
 * branch is just as wrong as applying it twice unconditionally.
 *
 * A parser rather than a regex: 0037's SQL needed a whole-identifier regex
 * only because SQL has no parser to hand. The two must agree, and
 * src/db/provisioning-invariants.test.ts checks that with an INDEPENDENT
 * regex rather than by calling this function back.
 *
 * IT LIVES HERE, AND ./baseline.ts RE-EXPORTS IT (T099). It asks
 * `referencedVariables` and nothing else, and its third consumer is the
 * estimate-drafting prompt — a pure module that must not import a file
 * carrying four Drizzle schema modules just to ask one question about a
 * string. The seed that the hazard came from still names it in its own
 * file, through the re-export.
 *
 * EXPORTED so the rule can be tested directly, and that is not tidiness.
 * Every formula in the seed is unconditional, so union and necessity agree on
 * all fifteen — pointing this at the wrong query left the provisioning test
 * green, proved by mutation. The rule has to be pinned on its own terms
 * rather than through whatever the seed happens to contain this week.
 */
export function formulaAppliesWasteItself(quantityFormula: string): boolean {
  return referencedVariables(quantityFormula).includes("waste_bps");
}

/**
 * The measurement keys evaluation is GUARANTEED to need — the ones on every
 * path through the formula. Same order and same scope rule as
 * `referencedVariables`; a SUBSET of it, and equal to it for any formula
 * with no lazy node (every formula that existed before T022).
 *
 * The question a refusal must ask. `insertAssembly` can only discover today
 * that an assembly needs `hip_ft` by evaluating it and catching the failure;
 * when T117 turns that into `missing_measurement:<var>` up front, it has to
 * key on THIS, because `if(chimney_count > 0, flashing_ft, 0)` prices
 * perfectly well on a roof with no chimneys and no flashing recorded, and
 * refusing it for a "missing" `flashing_ft` would refuse a priceable
 * assembly.
 */
export function requiredVariables(formula: string, options?: FormulaScopeOptions): MeasurementFormulaKey[] {
  return measurementKeysOf(collectVariables(parseFormula(formula, options)));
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
 * A `valid` result carries `variables` — the same answer
 * `referencedVariables` gives, the UNION — so the editor can tell the
 * contractor which measurement fields the formula involves, in one call
 * rather than two parses.
 *
 * THE UNION, not `requiredVariables`, and the sentence below is why: "given
 * values for `variables`, evaluate" is only true of a superset. The first
 * fix round briefly made this the intersection, which made that promise
 * false for every conditional formula — `if(pitch_rise >= 8, squares, 0)`
 * reported `["pitch_rise"]` and then threw on the missing `squares` (review
 * N2). A caller wanting the narrower answer asks `requiredVariables` by
 * name.
 *
 * "Valid" means it will parse and, given values for `variables`, evaluate.
 * It does NOT mean every evaluation will succeed: division by zero and a
 * negative result depend on the measurement, and no amount of static
 * checking can rule them out. Anything that is not a `FormulaError`
 * propagates — a bug in the parser must not be reported to a contractor as
 * a syntax error in their formula.
 */
export function validateFormula(formula: string, options?: FormulaScopeOptions): FormulaValidation {
  try {
    return { valid: true, variables: measurementKeysOf(mentionedVariables(parseFormula(formula, options))) };
  } catch (error) {
    if (error instanceof FormulaError) {
      return { valid: false, error: error.message };
    }
    throw error;
  }
}

// --- Building values from a measurement report -------------------------------------

/**
 * Rise per 12 of run, read out of the free-text `predominant_pitch` a
 * measurement report has carried since feature 001 ("6/12", "10/12" — the
 * exact vocabulary `PITCH_OPTIONS` on the measurement page offers).
 *
 * Returns `null` for anything it cannot read WITHOUT GUESSING. Only the
 * `n/12` form is accepted, because that is the only form this product has
 * ever produced; inferring a rise from "steep" or from "6/10" would be a
 * guess about a format nothing writes, on a value that decides money.
 * Migration 0040's backfill applies the identical rule in SQL, so a report
 * migrated by the database and one read by this function agree.
 */
export function parsePitchRise(predominantPitch: string | null | undefined): number | null {
  if (typeof predominantPitch !== "string") return null;
  const match = /^\s*(\d+(?:\.\d+)?)\s*\/\s*12\s*$/.exec(predominantPitch);
  if (!match) return null;
  const rise = Number(match[1]);
  return Number.isFinite(rise) ? rise : null;
}

/**
 * `pitch_multiplier = sqrt(1 + (rise/12)^2)` — the factor that turns plan
 * area into actual roof area, and the reason a 12/12 roof carries 41% more
 * shingle than its footprint suggests.
 *
 * Computed HERE rather than exposed as a `sqrt()` function in the grammar
 * (research.md D5). A contractor should write `pitch_multiplier`, not
 * re-derive Pythagoras in a text field where a typo is a wrong price.
 * Gives exactly the published values: 4/12 -> 1.0541, 6/12 -> 1.1180,
 * 8/12 -> 1.2019, 12/12 -> 1.4142.
 */
export function pitchMultiplier(pitchRise: number): number {
  const run = pitchRise / 12;
  return Math.sqrt(1 + run * run);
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
  // --- T023 -------------------------------------------------------------
  /** The free-text pitch feature 001 already collects. Read only when `pitch_rise` is absent. */
  predominant_pitch?: string | null;
  pitch_rise?: number | null;
  stories?: number | null;
  layer_count?: number | null;
  steep_sqft?: number | null;
  low_slope_sqft?: number | null;
  decking_sqft?: number | null;
  flashing_ft?: number | null;
  step_flashing_ft?: number | null;
  gutter_ft?: number | null;
  downspout_ft?: number | null;
  skylight_count?: number | null;
  chimney_count?: number | null;
  access_rating?: number | null;
}

/**
 * Every field of `MeasurementFormulaInput`, as a list something can iterate.
 *
 * A TYPE CANNOT BE ENUMERATED AT RUN TIME, and one caller needs to: the
 * estimate-drafting prompt PROJECTS the measurement onto these fields rather
 * than serialising whatever object it was handed (review J MEDIUM 2).
 * TypeScript's excess-property check does not survive a variable, so a caller
 * passing a `measurement_report` row straight through would type-check and put
 * `report_document_url` — a private R2 storage key — into a model's context.
 *
 * `satisfies` pins it to the interface in one direction: a field REMOVED from
 * the interface is a compile error here. A field ADDED to the interface and
 * not added here is simply not shown to the model, which is the safe direction
 * for a list whose job is to decide what leaves the building.
 */
export const MEASUREMENT_FORMULA_INPUT_KEYS = [
  "total_area_sqft",
  "squares",
  "ridge_ft",
  "hip_ft",
  "valley_ft",
  "eave_ft",
  "rake_ft",
  "penetrations_count",
  "waste_suggested_bps",
  "predominant_pitch",
  "pitch_rise",
  "stories",
  "layer_count",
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
] as const satisfies readonly (keyof MeasurementFormulaInput)[];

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

  // --- T023, the measurement-detail vocabulary ---------------------------
  if (measurement.stories != null) values.stories = measurement.stories;
  if (measurement.layer_count != null) values.layer_count = measurement.layer_count;
  if (measurement.steep_sqft != null) values.steep_sqft = measurement.steep_sqft;
  if (measurement.low_slope_sqft != null) values.low_slope_sqft = measurement.low_slope_sqft;
  if (measurement.decking_sqft != null) values.decking_sqft = measurement.decking_sqft;
  if (measurement.flashing_ft != null) values.flashing_ft = measurement.flashing_ft;
  if (measurement.step_flashing_ft != null) values.step_flashing_ft = measurement.step_flashing_ft;
  if (measurement.gutter_ft != null) values.gutter_ft = measurement.gutter_ft;
  if (measurement.downspout_ft != null) values.downspout_ft = measurement.downspout_ft;
  if (measurement.skylight_count != null) values.skylight_count = measurement.skylight_count;
  if (measurement.chimney_count != null) values.chimney_count = measurement.chimney_count;
  if (measurement.access_rating != null) values.access_rating = measurement.access_rating;

  // DERIVED 1 of 2 — the pitch pair.
  //
  // The stored column wins; `predominant_pitch` is the fallback, so a
  // report entered before migration 0040 existed (or by a caller that only
  // knows the old field) still prices a pitch-conditional formula instead
  // of failing on a missing identifier. Reading "6/12" as a rise of 6 is a
  // read of recorded data, not a guess — and when the string is unreadable
  // BOTH identifiers stay absent, so a formula that needs them says so
  // rather than pricing against a fabricated flat roof.
  const pitchRise = measurement.pitch_rise ?? parsePitchRise(measurement.predominant_pitch);
  if (pitchRise != null && Number.isFinite(pitchRise)) {
    values.pitch_rise = pitchRise;
    values.pitch_multiplier = pitchMultiplier(pitchRise);
  }

  // DERIVED 2 of 2 — field area, the part of the roof that is neither steep
  // nor low-slope, in squares.
  //
  // An absent `steep_sqft`/`low_slope_sqft` contributes ZERO, which means a
  // report that records no breakdown yields `field_squares == squares`.
  // That is the correct reading rather than a convenient one: those columns
  // record a SUBDIVISION of the roof, and a roof nobody subdivided is all
  // field. It is also the safe direction — the derivation can only ever
  // shrink a quantity below `squares`, never inflate one. Floored at zero
  // so an over-stated breakdown produces no negative area.
  if (measurement.squares != null) {
    const excluded = (measurement.steep_sqft ?? 0) + (measurement.low_slope_sqft ?? 0);
    values.field_squares = Math.max(measurement.squares - excluded / 100, 0);
  }

  return values;
}
