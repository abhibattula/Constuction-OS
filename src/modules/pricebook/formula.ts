/**
 * Assembly quantity formula evaluator (T033 — makes T026's
 * src/modules/pricebook/formula.test.ts pass). data-model.md "assembly /
 * assembly_item": `quantity_formula` strings bridge measurement -> line
 * quantity, e.g. `"squares * (1 + waste_bps/10000)"`, `"eave_ft + rake_ft"`,
 * `"ceil(squares / 3)"`.
 *
 * Deliberately NOT `eval()`/`new Function()` (arbitrary code execution from
 * a text column would be a standing RCE risk): this is a tiny hand-rolled
 * recursive-descent parser/evaluator over a closed grammar — numbers,
 * whitelisted identifiers, `+ - * / ( )`, and the three functions `round`,
 * `ceil`, `max`. No DB dependency: pure, deterministic, server-side-safe,
 * and importable from evals/runner.ts (which runs standalone via `tsx`,
 * outside any server-only-gated context).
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

// --- Parser / evaluator (recursive descent) -----------------------------------
//
// Grammar (standard arithmetic precedence: * / bind tighter than + -):
//   expr   := term (('+' | '-') term)*
//   term   := factor (('*' | '/') factor)*
//   factor := NUMBER | IDENT | IDENT '(' args ')' | '(' expr ')'
//   args   := expr (',' expr)*

const FUNCTION_ARITY: Record<string, number> = { round: 1, ceil: 1, max: 2 };

function roundHalfUp(x: number): number {
  return Math.floor(x + 0.5);
}

class FormulaParser {
  private pos = 0;

  constructor(
    private readonly tokens: Token[],
    private readonly formula: string,
    private readonly values: FormulaValues,
  ) {}

  parse(): number {
    const value = this.parseExpr();
    const trailing = this.peek();
    if (trailing.type !== "eof") {
      throw new FormulaError(`Unexpected token "${trailing.value}" at position ${trailing.pos}`, this.formula);
    }
    return value;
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

  private parseExpr(): number {
    let value = this.parseTerm();
    for (;;) {
      const token = this.peek();
      if (token.type === "+") {
        this.advance();
        value += this.parseTerm();
      } else if (token.type === "-") {
        this.advance();
        value -= this.parseTerm();
      } else {
        break;
      }
    }
    return value;
  }

  private parseTerm(): number {
    let value = this.parseFactor();
    for (;;) {
      const token = this.peek();
      if (token.type === "*") {
        this.advance();
        value *= this.parseFactor();
      } else if (token.type === "/") {
        this.advance();
        const divisor = this.parseFactor();
        if (divisor === 0) {
          throw new FormulaError("Division by zero", this.formula);
        }
        value /= divisor;
      } else {
        break;
      }
    }
    return value;
  }

  private parseFactor(): number {
    const token = this.peek();

    if (token.type === "number") {
      this.advance();
      return Number(token.value);
    }

    if (token.type === "(") {
      this.advance();
      const value = this.parseExpr();
      this.expect(")");
      return value;
    }

    if (token.type === "ident") {
      this.advance();
      if (this.peek().type === "(") {
        return this.parseFunctionCall(token.value);
      }
      return this.resolveIdentifier(token.value, token.pos);
    }

    throw new FormulaError(
      `Unexpected token "${token.value || "end of formula"}" at position ${token.pos}`,
      this.formula,
    );
  }

  private parseFunctionCall(name: string): number {
    const arity = FUNCTION_ARITY[name];
    if (arity === undefined) {
      throw new FormulaError(`Unknown function "${name}"`, this.formula);
    }
    this.expect("(");
    const args: number[] = [this.parseExpr()];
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

    switch (name) {
      case "round":
        return roundHalfUp(args[0]!);
      case "ceil":
        return Math.ceil(args[0]!);
      case "max":
        return Math.max(args[0]!, args[1]!);
      default:
        // Unreachable: FUNCTION_ARITY only has these three keys.
        throw new FormulaError(`Unknown function "${name}"`, this.formula);
    }
  }

  private resolveIdentifier(name: string, pos: number): number {
    if (!MEASUREMENT_FORMULA_KEY_SET.has(name)) {
      throw new FormulaError(`Unknown identifier "${name}" at position ${pos}`, this.formula);
    }
    const value = this.values[name as MeasurementFormulaKey];
    if (value === undefined || value === null) {
      throw new FormulaError(`No value supplied for identifier "${name}"`, this.formula);
    }
    if (!Number.isFinite(value)) {
      throw new FormulaError(`Value supplied for identifier "${name}" is not finite`, this.formula);
    }
    return value;
  }
}

/**
 * Evaluate a `quantity_formula` string against a set of measurement values.
 * Deterministic and side-effect-free. Throws `FormulaError` for any of:
 * malformed syntax, an unknown identifier/function, division by zero, a
 * non-finite value, or a non-finite/negative overall result (a line
 * quantity can never be negative).
 */
export function evaluateFormula(formula: string, values: FormulaValues): number {
  if (typeof formula !== "string" || formula.trim() === "") {
    throw new FormulaError("Formula must be a non-empty string", formula);
  }

  const tokens = tokenize(formula);
  const parser = new FormulaParser(tokens, formula, values);
  const result = parser.parse();

  if (!Number.isFinite(result)) {
    throw new FormulaError(`Formula result is not finite: ${result}`, formula);
  }
  if (result < 0) {
    throw new FormulaError(`Formula result must be >= 0, got ${result}`, formula);
  }

  return result;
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
