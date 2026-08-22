/**
 * THE GUARDS' EYES — the compiler reads the source, not a regular expression.
 *
 * WHY THIS FILE EXISTS, AND WHY IT IS THE ONLY COPY.
 *
 * Three rounds of the egress guard decided things by stripping comments with
 * two regular expressions and then matching the leftovers. Three rounds it was
 * defeated by the stripper rather than by the detectors, and each time the hole
 * was in a delimiter nobody had asked about:
 *
 *   - round two: block comments came off FIRST, so the `/*` inside the `//`
 *     sentence "do NOT import outside src/db/**" opened a comment that ran to
 *     the next docstring and deleted six real imports;
 *   - round three: the order was fixed for `//` and nobody asked about the
 *     other delimiter -- so `const EXTRACT_GLOB = "extracts/*.csv";` opened a
 *     comment out of a STRING and deleted the rest of the file; and the same
 *     shape was already live in the choke point's own `Accept` header, whose
 *     wildcard media range opens one too, blinding nineteen lines of it.
 *
 * The lesson is not "fix the third delimiter". It is that A REGULAR EXPRESSION
 * CANNOT LEX A LANGUAGE. Deciding what is code, what is a comment and what is
 * a string is exactly the job of a lexer, TypeScript ships one, and it is
 * already a devDependency of this repository. So every guard that used to read
 * source text now asks `ts.createSourceFile` instead, through this module and
 * only through this module -- one implementation, FIVE consumers, so the next
 * bug in it is one bug and not five.
 *
 * AND IT BUYS MORE THAN CORRECTNESS. A parser sees STRUCTURE where a regular
 * expression saw spelling: that `globalThis.fetch` is a property access on a
 * global, that `["fet","ch"].join("")` is a computed element access, that
 * `await import(driver)` has an argument which is not a literal, that
 * `page.type(FIELD.account, ...)` is a call on an object called `page`
 * whatever the selector is spelled like. None of those is a pattern. All of
 * them are shapes.
 *
 * WHAT IS STILL A REGULAR EXPRESSION, AND WHY THAT IS NOT THE SAME THING. The
 * copy contract matches ENGLISH SENTENCES that this module has already
 * extracted, and the copy walk decides which files to read by looking for the
 * vocabulary of the domain in the WHOLE undivided text of a file. Neither
 * lexes anything: the first is handed prose by the parser, and the second
 * reads bytes with nothing removed, so NO DELIMITER CAN BLIND EITHER. That is
 * the only claim these two are entitled to. What is banned -- and what broke
 * this guard three times -- is deciding what part of a file is code by
 * matching the file's text.
 *
 * AND A SENTENCE HERE USED TO OVERSTATE THAT, so it is corrected rather than
 * quietly dropped. It said the vocabulary walk's "only failure direction is to
 * walk a file it did not have to". IT HAS THE OTHER DIRECTION TOO, and that
 * direction is the one that shipped a green forbidden claim: the vocabulary
 * decides whether a surface is inspected AT ALL, so a card headed "Live
 * boards" instead of "Bid boards" is never read, while a card one word
 * different is. Measured, on the same file: with "Bid boards" the copy
 * contract fires on two claims; with "Live boards" the file is not opened. A
 * pattern that selects SUBJECTS fails open, and saying otherwise is the exact
 * defect -- a comment claiming more than the code does -- that this project
 * has now been bitten by four times.
 *
 * THIS FILE NAMES NOTHING IT IS LOOKING FOR. There is no list of network
 * primitives here, no host, no credential word, no package name. It reports
 * what the tree HAS -- identifiers, literals, module specifiers, call targets
 * -- and the guards that import it decide what any of that means. That keeps
 * the detectors' own vocabulary inside the test files, which are exempt from
 * the content censuses, so this module can be walked by them without becoming
 * a row in every one of them.
 *
 * IT ALSO OWNS THE WALK, for the same reason it owns the lexer: three guards
 * had three copies of "which files are there", and the copies disagreed about
 * extensions, about test files and about whether anything outside `src/`
 * exists at all. One walk, one zone model, five consumers.
 *
 * FIVE, AND THE NUMBER IS WRITTEN DOWN BECAUSE IT KEEPS GOING UP. When the
 * three-consumer version of this sentence was written, the fix round said in
 * as many words that "a fourth consumer would be the moment to give this
 * module a suite of its own". There are five --
 * `integrations/opportunity-sources/capability.test.ts` and
 * `approved-sources.test.ts`, `modules/opportunity/copy.test.ts`, and
 * `modules/bidding/submit-gate.test.ts` and `compliance-gate.test.ts` -- and
 * it still has no suite of its own: what proves these extractors work is the
 * non-vacuity cases inside the guards that use them. That is deliberate, in
 * that a detector's proof that it fires belongs beside the detector; it is
 * also a debt, and the moment has passed rather than being approaching.
 */
import { readdirSync, readFileSync, statSync } from "node:fs";
import { fileURLToPath } from "node:url";
import ts from "typescript";

/** A file, parsed once. Every extractor below reads this rather than the text. */
export interface ParsedSource {
  readonly label: string;
  readonly text: string;
  readonly file: ts.SourceFile;
}

/**
 * Parse one file. `.tsx` is parsed as TSX and everything else as TS, because
 * the two grammars disagree about `<T>` and a file parsed with the wrong one
 * loses nodes -- which would be the same class of blindness this module
 * exists to end.
 */
export function parseSource(label: string, text: string): ParsedSource {
  const tsx = label.endsWith(".tsx") || label.endsWith(".jsx");
  return {
    label,
    text,
    file: ts.createSourceFile(
      tsx ? "census.tsx" : "census.ts",
      text,
      ts.ScriptTarget.Latest,
      true,
      tsx ? ts.ScriptKind.TSX : ts.ScriptKind.TS,
    ),
  };
}

function walk(node: ts.Node, visit: (node: ts.Node) => void): void {
  visit(node);
  ts.forEachChild(node, (child) => {
    walk(child, visit);
  });
}

/** Parentheses, `as`/`satisfies` and `!` are noise between an expression and what it is. */
function unwrap(node: ts.Node): ts.Node {
  let current = node;
  for (;;) {
    if (ts.isParenthesizedExpression(current)) current = current.expression;
    else if (ts.isAsExpression(current)) current = current.expression;
    else if (ts.isSatisfiesExpression(current)) current = current.expression;
    else if (ts.isNonNullExpression(current)) current = current.expression;
    else if (ts.isTypeAssertionExpression(current)) current = current.expression;
    else return current;
  }
}

/**
 * The dotted path an expression names, or `null` when it is computed.
 *
 * `globalThis.fetch` -> `globalThis.fetch`; `cp.execFile` -> `cp.execFile`;
 * `(globalThis as Record<string, unknown>).fetch` -> `globalThis.fetch`;
 * `things[i].go` -> `null`, because there is no name to report.
 */
export function pathOf(node: ts.Node): string | null {
  const target = unwrap(node);
  if (ts.isIdentifier(target)) return target.text;
  if (target.kind === ts.SyntaxKind.ThisKeyword) return "this";
  if (target.kind === ts.SyntaxKind.ImportKeyword) return "import";
  if (ts.isPropertyAccessExpression(target)) {
    const head = pathOf(target.expression);
    return head === null ? null : `${head}.${target.name.text}`;
  }
  if (ts.isElementAccessExpression(target)) {
    const head = pathOf(target.expression);
    const key = target.argumentExpression;
    if (head === null) return null;
    if (ts.isStringLiteralLike(key)) return `${head}.${key.text}`;
    return null;
  }
  if (ts.isMetaProperty(target)) return `${ts.tokenToString(target.keywordToken) ?? "?"}.${target.name.text}`;
  return null;
}

/** Every identifier occurrence in the file, in source order. Comments and string contents are not identifiers. */
export function identifiers(parsed: ParsedSource): string[] {
  const found: string[] = [];
  walk(parsed.file, (node) => {
    if (ts.isIdentifier(node)) found.push(node.text);
  });
  return found;
}

/** How many times each identifier is written. */
export function identifierCounts(parsed: ParsedSource): Map<string, number> {
  const counts = new Map<string, number>();
  for (const name of identifiers(parsed)) counts.set(name, (counts.get(name) ?? 0) + 1);
  return counts;
}

/** The dotted target of every call, e.g. `fetch`, `page.type`, `Reflect.get`. Computed callees report `null`. */
export function callTargets(parsed: ParsedSource): (string | null)[] {
  const found: (string | null)[] = [];
  walk(parsed.file, (node) => {
    if (ts.isCallExpression(node)) found.push(pathOf(node.expression));
  });
  return found;
}

/**
 * Every call, with its target and its arguments, for the detectors that care
 * what was passed.
 *
 * The arguments come back as what the parser can say about them and nothing
 * more: `text` is the value when the argument is a string literal, `name` is
 * the dotted path when it is something with a name. Both are null when it is
 * neither, which is itself the answer a detector sometimes wants -- an
 * argument that is not a literal is exactly what `import(driver)` is.
 *
 * DELIBERATELY NOT A `ts.Node`. Handing syntax nodes to the guards would put
 * the compiler's API in three more files; this module is the only place in the
 * repository that talks to it.
 */
export interface CallShape {
  readonly target: string | null;
  readonly args: readonly { readonly text: string | null; readonly name: string | null }[];
}

export function calls(parsed: ParsedSource): CallShape[] {
  const found: CallShape[] = [];
  walk(parsed.file, (node) => {
    if (!ts.isCallExpression(node)) return;
    found.push({
      target: pathOf(node.expression),
      args: node.arguments.map((argument) => ({
        text: ts.isStringLiteralLike(argument) ? argument.text : null,
        name: pathOf(argument),
      })),
    });
  });
  return found;
}

/** The dotted target of every `new X()`. */
export function constructedTargets(parsed: ParsedSource): (string | null)[] {
  const found: (string | null)[] = [];
  walk(parsed.file, (node) => {
    if (ts.isNewExpression(node)) found.push(pathOf(node.expression));
  });
  return found;
}

/**
 * Every `new X()` WITH ITS CONTEXT — what it constructs, how many arguments
 * it was handed, the nearest NAMED function it sits inside, and the
 * expression it is the fallback for.
 *
 * `constructedTargets` above answers "does this file construct a Date at
 * all", which is the right question for a file that must never read the
 * clock and the wrong one for a file that legitimately reads it in two
 * places. The three functions between `submitBid` and the compliance gate
 * live in a module that constructs nine Dates, and the property worth
 * holding there is narrower and exact: INSIDE THOSE FUNCTIONS, the only
 * clock read permitted is the one that defaults an absent parameter.
 *
 * The four fields are what that question needs and nothing more:
 *
 *   - `argumentCount` separates `new Date()` (the clock) from
 *     `new Date(ms)` (arithmetic on an instant somebody supplied). `new Date`
 *     without parentheses reports 0, because it is a clock read too.
 *   - `enclosingFunction` is the nearest enclosing function that HAS a name,
 *     so a `new Date()` inside the anonymous `async (tx) => {...}` that
 *     `withCompany` is handed reports the exported function it was written
 *     in rather than reporting nothing.
 *   - `defaultFor` is the left operand when the construction is the right
 *     side of `??` or `||` -- `options.now ?? new Date()` reports
 *     `options.now`. That is what makes "defaults a parameter" a shape the
 *     guard can check rather than a convention it has to trust.
 */
export interface ConstructionSite {
  readonly target: string | null;
  readonly argumentCount: number;
  readonly enclosingFunction: string | null;
  readonly defaultFor: string | null;
}

/** The name a function-like node is known by, from the node itself or from what it is assigned to. Anonymous callbacks report null. */
function functionName(node: ts.Node): string | null {
  if (ts.isFunctionDeclaration(node) || ts.isFunctionExpression(node)) {
    if (node.name) return node.name.text;
  }
  if (ts.isConstructorDeclaration(node)) return "constructor";
  if (ts.isMethodDeclaration(node) || ts.isGetAccessorDeclaration(node) || ts.isSetAccessorDeclaration(node)) {
    return ts.isIdentifier(node.name) || ts.isStringLiteralLike(node.name) ? node.name.text : null;
  }
  const parent = node.parent as ts.Node | undefined;
  if (parent && ts.isVariableDeclaration(parent) && ts.isIdentifier(parent.name)) return parent.name.text;
  if (parent && ts.isPropertyAssignment(parent) && ts.isIdentifier(parent.name)) return parent.name.text;
  if (parent && ts.isPropertyDeclaration(parent) && ts.isIdentifier(parent.name)) return parent.name.text;
  return null;
}

function isFunctionLike(node: ts.Node): boolean {
  return (
    ts.isFunctionDeclaration(node) ||
    ts.isFunctionExpression(node) ||
    ts.isArrowFunction(node) ||
    ts.isMethodDeclaration(node) ||
    ts.isConstructorDeclaration(node) ||
    ts.isGetAccessorDeclaration(node) ||
    ts.isSetAccessorDeclaration(node)
  );
}

/** The `??`/`||` left operand this expression is the fallback for, or null when it is not one. */
function defaultedExpression(node: ts.NewExpression): string | null {
  const parent = node.parent as ts.Node | undefined;
  if (!parent || !ts.isBinaryExpression(parent) || parent.right !== node) return null;
  const operator = parent.operatorToken.kind;
  if (operator !== ts.SyntaxKind.QuestionQuestionToken && operator !== ts.SyntaxKind.BarBarToken) return null;
  return pathOf(parent.left);
}

export function constructionSites(parsed: ParsedSource): ConstructionSite[] {
  const found: ConstructionSite[] = [];
  const descend = (node: ts.Node, enclosing: string | null): void => {
    const here = isFunctionLike(node) ? (functionName(node) ?? enclosing) : enclosing;
    if (ts.isNewExpression(node)) {
      found.push({
        target: pathOf(node.expression),
        argumentCount: node.arguments?.length ?? 0,
        enclosingFunction: here,
        defaultFor: defaultedExpression(node),
      });
    }
    ts.forEachChild(node, (child) => {
      descend(child, here);
    });
  };
  descend(parsed.file, null);
  return found;
}

/** Every property path written down, e.g. `process.env`, `globalThis.fetch`. Nested paths report each level. */
export function memberPaths(parsed: ParsedSource): string[] {
  const found: string[] = [];
  walk(parsed.file, (node) => {
    if (ts.isPropertyAccessExpression(node) || ts.isElementAccessExpression(node)) {
      const path = pathOf(node);
      if (path !== null) found.push(path);
    }
  });
  return found;
}

/**
 * What is INDEXED, per element access, with whether the key is a literal.
 *
 * `globalThis[["fet","ch"].join("")]` reports `{ object: "globalThis",
 * literalKey: null }`. This is the shape that walks past every census of
 * names, because nothing in the file spells the name of anything -- and the
 * parser sees it as an element access whatever the key is made of.
 */
export function elementAccesses(parsed: ParsedSource): { object: string | null; literalKey: string | null }[] {
  const found: { object: string | null; literalKey: string | null }[] = [];
  walk(parsed.file, (node) => {
    if (ts.isElementAccessExpression(node)) {
      const key = node.argumentExpression;
      found.push({
        object: pathOf(node.expression),
        literalKey: ts.isStringLiteralLike(key) ? key.text : null,
      });
    }
  });
  return found;
}

/**
 * Every module specifier written as a literal, in every form that loads one:
 * `import`, `export ... from`, `import type`, `import x = require(...)`,
 * `import("x")`, `require("x")`, `process.getBuiltinModule("x")` and the
 * `import("x").T` type.
 *
 * `getBuiltinModule` IS ON THIS LIST BECAUSE OF WHAT IT COST. Layer 1's whole
 * claim -- "the machinery is not on disk and cannot be reached" -- is only
 * ever true of PACKAGES. A builtin is always installed, so nothing can refuse
 * one except a census of how it was ACQUIRED, and that census recognised five
 * node kinds. `process.getBuiltinModule("node:child_process")` is none of
 * them, so it was not a module load BY THAT DEFINITION: a reviewer used it to
 * put a raw HTTPS client into two shipped files and to run `execSync` inside a
 * `.test.ts`, and all three planted attacks passed the full gate at
 * byte-identical counts. It is one call target and it closes all three.
 *
 * Matched on the LAST SEGMENT, so `const p = process; p.getBuiltinModule(...)`
 * is caught as well as the dotted form. What is still not caught is any OTHER
 * way of acquiring a builtin -- `module.createRequire(...)("node:https")`,
 * `Module._load`, an `await import()` of a name computed at runtime -- and the
 * last of those is refused outright by `computedModuleLoads`, while the first
 * two need `node:module`, which no zone's builtin allowlist permits. Written
 * down in `docs/known-limitations.md` 13.2 rather than claimed shut.
 */
export function moduleSpecifiers(parsed: ParsedSource): string[] {
  const found: string[] = [];
  walk(parsed.file, (node) => {
    if (
      (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) &&
      node.moduleSpecifier !== undefined &&
      ts.isStringLiteralLike(node.moduleSpecifier)
    ) {
      found.push(node.moduleSpecifier.text);
      return;
    }
    if (ts.isImportEqualsDeclaration(node) && ts.isExternalModuleReference(node.moduleReference)) {
      const reference = node.moduleReference.expression;
      if (ts.isStringLiteralLike(reference)) found.push(reference.text);
      return;
    }
    if (ts.isImportTypeNode(node) && ts.isLiteralTypeNode(node.argument) && ts.isStringLiteralLike(node.argument.literal)) {
      found.push(node.argument.literal.text);
      return;
    }
    if (ts.isCallExpression(node) && isModuleLoad(node)) {
      const first = node.arguments[0];
      if (first !== undefined && ts.isStringLiteralLike(first)) found.push(first.text);
    }
  });
  return found;
}

function isModuleLoad(node: ts.CallExpression): boolean {
  if (node.expression.kind === ts.SyntaxKind.ImportKeyword) return true;
  if (ts.isIdentifier(node.expression) && node.expression.text === "require") return true;
  const path = pathOf(node.expression);
  return path !== null && path.split(".").pop() === "getBuiltinModule";
}

/**
 * Every module loaded through something that is not a literal.
 *
 * `await import(driver)` where `driver` is a `const` holding a package name is
 * the one indirection that defeats a census of specifiers, and the parser sees
 * it for what it is: a module load whose argument is not a string. A template
 * with a substitution in it counts; a plain backtick string does not, because
 * that is a literal.
 */
export function computedModuleLoads(parsed: ParsedSource): number {
  let count = 0;
  walk(parsed.file, (node) => {
    if (!ts.isCallExpression(node) || !isModuleLoad(node)) return;
    const first = node.arguments[0];
    if (first === undefined || !ts.isStringLiteralLike(first)) count += 1;
  });
  return count;
}

/**
 * Every piece of literal text in the file, as its RAW SOURCE, one entry per
 * literal. A template with substitutions is reported whole --
 * `` `https://${env.R2_ACCOUNT_ID}.r2.cloudflarestorage.com` `` is one address
 * and not three fragments -- so its inner parts are deliberately not reported
 * again on their own.
 */
export function literalSources(parsed: ParsedSource): string[] {
  const found: string[] = [];
  walk(parsed.file, (node) => {
    if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node) || ts.isTemplateExpression(node)) {
      found.push(node.getText(parsed.file));
    }
  });
  return found;
}

/**
 * The text a person could read: every string literal's value, every part of
 * every template, and the text between JSX tags.
 */
export function literalTexts(parsed: ParsedSource): string[] {
  const found: string[] = [];
  walk(parsed.file, (node) => {
    if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) {
      found.push(node.text);
      return;
    }
    if (ts.isTemplateHead(node) || ts.isTemplateMiddle(node) || ts.isTemplateTail(node)) {
      found.push(node.text);
      return;
    }
    if (ts.isJsxText(node)) found.push(node.text);
  });
  return found;
}

/**
 * A template literal flattened into ONE string, with each substitution
 * replaced by `placeholder`. Structural rather than textual: the parts come
 * from the parser, so nothing has to be found with a pattern.
 */
export function flattenTemplate(node: ts.TemplateExpression, placeholder: string): string {
  let out = node.head.text;
  for (const span of node.templateSpans) out += placeholder + span.literal.text;
  return out;
}

/**
 * Every URL-shaped literal in the file, as written.
 *
 * A literal is reported from the scheme onwards, stopping at whitespace or a
 * quote, so a SQL fragment that carries one inside it
 * (`` sql`${t.baseUrl} like 'https://%'` ``) is reported as the address it
 * contains. Found with `indexOf` over a literal the parser handed over -- the
 * search is inside one token, and there is nothing left to mis-lex.
 */
export function addressesIn(parsed: ParsedSource, schemes: readonly string[]): string[] {
  return literalSources(parsed).flatMap((raw) => addressesInText(raw, schemes, TERMINATORS));
}

/**
 * The same scan, over a piece of text that is NOT a literal the parser handed
 * over -- a whole stylesheet, say.
 *
 * `indexOf` over undivided bytes. It removes nothing and it decides nothing
 * about which bytes are code, so no delimiter can blind it; what it CAN do is
 * report an address inside a CSS comment. That direction is harmless, and it
 * is the only one this has -- a claim earned by never removing anything, which
 * a pattern that chooses SUBJECTS cannot make. See the note at the top of this
 * file about the sentence that got that wrong.
 *
 * The terminator set is the caller's because it is a property of the syntax
 * being read, not of the scan: inside a quoted source literal a URL ends at
 * whitespace or a quote, and inside CSS it also ends at `)` and `;`.
 */
export function addressesInText(text: string, schemes: readonly string[], terminators: ReadonlySet<string>): string[] {
  const found: string[] = [];
  for (const scheme of schemes) {
    let at = text.indexOf(scheme);
    while (at !== -1) {
      let end = at;
      while (end < text.length && !terminators.has(text[end]!)) end += 1;
      found.push(text.slice(at, end));
      at = text.indexOf(scheme, end);
    }
  }
  return found;
}

const TERMINATORS: ReadonlySet<string> = new Set([" ", "\t", "\r", "\n", '"', "'", "`"]);

/** A URL inside CSS also ends at the closing paren of `url(...)` and at the statement's semicolon. */
export const STYLESHEET_TERMINATORS: ReadonlySet<string> = new Set([...TERMINATORS, ")", ";", ","]);

/**
 * Every literal as ONE value, with each template substitution replaced by
 * `placeholder`.
 *
 * The shape a detector needs when it wants to hand a literal to something that
 * PARSES it rather than pattern-matches it -- `new URL(...)`, say. A template
 * comes back as one string rather than as three fragments, so
 * `` `https://${user}:${pass}@host/x` `` can be read as the address it is.
 */
export function literalValues(parsed: ParsedSource, placeholder: string): string[] {
  const found: string[] = [];
  walk(parsed.file, (node) => {
    if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) {
      found.push(node.text);
      return;
    }
    if (ts.isTemplateExpression(node)) found.push(flattenTemplate(node, placeholder));
  });
  return found;
}

/**
 * The words inside a piece of literal text.
 *
 * A hand-written scan for identifier characters rather than a pattern, and it
 * runs over a string the PARSER handed over -- so there is nothing left to
 * mis-lex, and `"payments-fetch-receipt"` yields `fetch` the way a word
 * boundary used to. This is what keeps a name that is written as data, rather
 * than as code, inside the censuses that count names.
 */
export function wordsIn(text: string): string[] {
  const words: string[] = [];
  let current = "";
  for (const character of text) {
    if (isWordCharacter(character)) {
      current += character;
      continue;
    }
    if (current !== "") words.push(current);
    current = "";
  }
  if (current !== "") words.push(current);
  return words;
}

function isWordCharacter(character: string): boolean {
  return (
    (character >= "a" && character <= "z") ||
    (character >= "A" && character <= "Z") ||
    (character >= "0" && character <= "9") ||
    character === "_" ||
    character === "$"
  );
}

/**
 * What the parser could NOT read.
 *
 * A census that silently sees nothing in a file it could not parse is the
 * same failure as a census blinded by a comment, wearing different clothes.
 * Every walk asserts this is empty for every file it claims to have read.
 * `parseDiagnostics` is not part of TypeScript's published surface, so the
 * caller is told when it is missing rather than being handed an empty list
 * that means "no errors" and "no idea" at the same time.
 */
export function syntaxErrorCount(parsed: ParsedSource): number {
  const diagnostics = (parsed.file as unknown as { parseDiagnostics?: readonly unknown[] }).parseDiagnostics;
  if (!Array.isArray(diagnostics)) return -1;
  return diagnostics.length;
}

// --- WHAT THIS REPOSITORY RUNS, AND WHERE ------------------------------------------------

/**
 * THE FOUR ZONED CODE ROOTS. Not the whole walk -- see `walkedDirectories()`
 * directly below, which is.
 *
 * The walks this replaces started at `src/` and stopped there. A reviewer put
 * a harvester in `next.config.ts` -- which node loads at `next build` AND at
 * `next start`, in production, in process -- one in `package.json`'s
 * `postinstall`, which runs on every install including CI's, and two more
 * under `evals/` and `scripts/`. All four passed the entire gate at
 * byte-identical counts, because nothing walked any of them. A leash on a
 * subset of the source tree is not a leash on the process.
 *
 * THIS CONSTANT ALSO USED TO CLAIM MORE THAN IT DELIVERED, and the correction
 * is the reason `walkedDirectories()` exists. It was headed "EVERY ROOT THAT
 * EXECUTES", and it was four directory names plus the repository root's own
 * FILES -- so a NEW TOP-LEVEL DIRECTORY was invisible. A reviewer put a beacon
 * in `public/insights.js`, which Next serves to every browser on every page
 * load, and nothing in this repository read it: `zoneOf` gave it a zone, and
 * `everyFileInEveryRoot()` never handed it one. Four names is not "every".
 *
 * `package.json`'s `scripts` map is not a module and no walk can see it; it is
 * pinned in `capability.test.ts` instead, alongside `.npmrc` and the config
 * files' own property names.
 */
export const ROOT_DIRECTORIES = ["src/", "scripts/", "evals/", "e2e/"];

/**
 * What the walk SKIPS at the top level, and why each one.
 *
 * `node_modules` is the dependency closure, which `capability.test.ts` pins
 * from the lockfile rather than from disk -- reading it here would be slow and
 * would prove nothing the lockfile pin does not. The dot-directories are tool
 * state: `.git`, `.next` and `.localdev` are machine-dependent and mostly not
 * even tracked, and a walk that depends on whether somebody has run a build is
 * a walk that fails differently on two machines.
 *
 * THAT IS A HOLE AND IT IS NAMED AS ONE. An executable dropped in `.github/`
 * or `.claude/` is not walked. What bounds `.github/` is the workflow-step pin
 * in `capability.test.ts`: a script there has to be INVOKED by a `run:` line
 * to matter, and every `run:` line is pinned. Nothing bounds the others.
 * `docs/known-limitations.md` 13.5 carries it.
 */
const UNWALKED_TOP_LEVEL = (entry: string): boolean => entry === "node_modules" || entry.startsWith(".");

/**
 * EVERY TOP-LEVEL DIRECTORY THIS REPOSITORY OWNS, read from disk rather than
 * listed -- so `public/`, `tools/` or `lib/` is walked the day it lands rather
 * than the day somebody remembers to add it here.
 *
 * The four zoned roots come first and in their declared order, because the
 * zone model is keyed on those prefixes; everything else follows in
 * alphabetical order and lands in the `unzoned` zone, which may load nothing
 * but a production dependency.
 */
export function walkedDirectories(): string[] {
  const extra = readdirSync(REPO_ROOT)
    .filter((entry) => !UNWALKED_TOP_LEVEL(entry))
    .filter((entry) => statSync(`${REPO_ROOT}${entry}`).isDirectory())
    .map((entry) => `${entry}/`)
    .filter((root) => !ROOT_DIRECTORIES.includes(root))
    .sort((a, b) => a.localeCompare(b));
  return [...ROOT_DIRECTORIES, ...extra];
}

/** The repository root, derived from this file's own location rather than from a working directory. */
export const REPO_ROOT = fileURLToPath(new URL("../../", import.meta.url));

/**
 * Anything a JAVASCRIPT runtime will execute -- and only that.
 *
 * The family is closed by node and by the bundler rather than by imagination,
 * which is the difference between this and a denylist, and it is a list of
 * suffixes rather than a pattern, so there is no expression here to get subtly
 * wrong. The version of this that kept only `.ts`/`.tsx` made a reviewer's
 * harvester invisible by being saved as `.mjs`: the extension is a property of
 * the file name, and a file name is not a guard.
 *
 * IT ONCE SAID "closed by the RUNTIME", WHICH WAS TOO BROAD BY ONE RUNTIME.
 * The browser's style engine is also a runtime, it also executes, and it also
 * fetches: `@import url(...)` pulls a stylesheet from any host and a tracking
 * `background-image: url(...)` is a GET on every page load. A reviewer put
 * both in `src/app/globals.css` and no census in this repository opened the
 * file, because `.css` is not on this list. It is not added here -- TypeScript
 * cannot parse CSS and a second lexer is exactly what this module exists to
 * prevent -- so stylesheets get their own walk and their own census below
 * (`walkStylesheets`, `stylesheetReferences`), which reads their whole
 * undivided text and can therefore be blinded by nothing.
 */
export const EXECUTABLE_EXTENSIONS = [".js", ".jsx", ".mjs", ".cjs", ".ts", ".tsx", ".mts", ".cts"];

export function isExecutable(label: string): boolean {
  return EXECUTABLE_EXTENSIONS.some((extension) => label.endsWith(extension));
}

/** What a browser's style engine executes. Not parsed here; read whole, by `stylesheetReferences`. */
export const STYLESHEET_EXTENSIONS = [".css"];

export function isStylesheet(label: string): boolean {
  return STYLESHEET_EXTENSIONS.some((extension) => label.endsWith(extension));
}

/** What vitest actually runs (see the include globs in `vitest.config.ts`). */
export function isVitestFile(label: string): boolean {
  return label.endsWith(".test.ts") || label.endsWith(".test.tsx");
}

/**
 * WHERE A FILE IS, expressed as what it is allowed to be.
 *
 * A zone is not a directory for its own sake; it is an answer to "what would
 * this file ever need, and what would it never have a reason for". `src` is
 * the code that ships. `e2e` drives a real browser on purpose and may load the
 * test runner -- which is exactly what `src` may not. `config` is
 * `next.config.ts` and its neighbours, which run at build and at server boot.
 *
 * `unzoned` IS THE ANSWER TO A DIRECTORY NOBODY HAS THOUGHT ABOUT YET. It used
 * to be `config`, by falling off the end of this function, which meant a file
 * in a top-level directory that did not exist when this was written inherited
 * the permissions of `next.config.ts` -- devDependencies included -- without
 * anybody deciding that. It gets the empty allowlist instead: a production
 * dependency and nothing else. Somewhere a `public/`, `tools/` or `lib/` is
 * SUPPOSED to load something, the zone table is where that is written down and
 * argued for.
 */
export type Zone = "src" | "src/test" | "test" | "evals" | "scripts" | "e2e" | "config" | "unzoned";

export function zoneOf(label: string): Zone {
  if (isVitestFile(label)) return "test";
  if (label.startsWith("src/test/")) return "src/test";
  if (label.startsWith("src/")) return "src";
  if (label.startsWith("evals/")) return "evals";
  if (label.startsWith("scripts/")) return "scripts";
  if (label.startsWith("e2e/")) return "e2e";
  return label.includes("/") ? "unzoned" : "config";
}

/** Every file under a directory, whatever it is called -- the extension census needs all of them. */
export function everyFileUnder(dir: string, acc: string[] = []): string[] {
  for (const entry of readdirSync(dir)) {
    const full = `${dir}${entry}`;
    if (statSync(full).isDirectory()) {
      everyFileUnder(`${full}/`, acc);
      continue;
    }
    acc.push(full);
  }
  return acc;
}

/**
 * Every file in every walked directory plus the repository root's own files,
 * executable or not, labelled by its path from the repository root.
 *
 * The directories come from `walkedDirectories()` -- read from disk -- rather
 * than from `ROOT_DIRECTORIES`, which is the four ZONED roots and was, for one
 * round, mistaken for all of them.
 */
export function everyFileInEveryRoot(): string[] {
  const paths = readdirSync(REPO_ROOT)
    .map((entry) => `${REPO_ROOT}${entry}`)
    .filter((full) => !statSync(full).isDirectory());
  for (const root of walkedDirectories()) everyFileUnder(`${REPO_ROOT}${root}`, paths);
  return paths.map((full) => full.slice(REPO_ROOT.length).replaceAll("\\", "/")).sort((a, b) => a.localeCompare(b));
}

let walkCache: ParsedSource[] | null = null;

/**
 * EVERY EXECUTABLE FILE IN EVERY ROOT, PARSED.
 *
 * Parsed once and held, because every census asks the same trees a different
 * question. Test files are INCLUDED: whether a particular census exempts them
 * is that census's decision to make and to justify, not a property of the walk
 * -- and the module census does not exempt them, which is what closes a
 * harvester written as a `.test.ts`.
 */
export function walkRepository(): ParsedSource[] {
  walkCache ??= everyFileInEveryRoot()
    .filter((label) => isExecutable(label))
    .map((label) => parseSource(label, readFileSync(`${REPO_ROOT}${label}`, "utf8")));
  return walkCache;
}

/**
 * EVERY NAME A FILE WRITES DOWN: every identifier occurrence, plus every word
 * inside every literal it carries.
 *
 * Both halves matter. The identifiers are the code -- `globalThis.fetch` names
 * `fetch` whether or not it is ever called. The literal words are the data --
 * `globalThis["fetch"]` and `execFile("curl", ...)` spell the name inside a
 * string, and a census that counted only identifiers would walk past both.
 * Neither half can be blinded by a delimiter, because the parser decided which
 * is which before either was counted.
 */
export function writtenNames(parsed: ParsedSource): Map<string, number> {
  const counts = new Map<string, number>(identifierCounts(parsed));
  for (const text of literalTexts(parsed)) {
    for (const word of wordsIn(text)) counts.set(word, (counts.get(word) ?? 0) + 1);
  }
  return counts;
}

/**
 * EVERY JSX ELEMENT A FILE OPENS, as plain data.
 *
 * Added for the markup guards (`src/app/_ui/a11y.test.ts`), and added HERE
 * rather than there for the reason this module exists at all: `capability.test.ts`
 * pins which zones load which modules, and `typescript` is a devDependency the
 * census map permits in `src/test` and nowhere else. A guard that reached for
 * the compiler itself would widen that pin -- so the compiler stays behind this
 * door and hands out `tag`, `line` and an attribute map of SOURCE TEXT, which
 * is everything a markup rule needs and carries no `ts.` type across the
 * boundary.
 *
 * An attribute's value is the text as written: `"Bids"`, `{3}`, `{`${x}-hint`}`,
 * and the empty string for a bare flag. Comparing what two attributes SAY is
 * exact -- both came out of the same parse -- and it is all these rules ask.
 */
export interface JsxElement {
  readonly tag: string;
  readonly line: number;
  readonly attributes: ReadonlyMap<string, string>;
}

export function jsxElements(parsed: ParsedSource): JsxElement[] {
  const found: JsxElement[] = [];
  walk(parsed.file, (node) => {
    if (!ts.isJsxOpeningElement(node) && !ts.isJsxSelfClosingElement(node)) return;
    const attributes = new Map<string, string>();
    for (const property of node.attributes.properties) {
      if (!ts.isJsxAttribute(property)) continue;
      attributes.set(property.name.getText(), property.initializer?.getText() ?? "");
    }
    found.push({
      tag: node.tagName.getText(),
      line: parsed.file.getLineAndCharacterOfPosition(node.getStart()).line + 1,
      attributes,
    });
  });
  return found;
}

/**
 * EVERY PROPERTY NAME WRITTEN IN AN OBJECT LITERAL, deduplicated and sorted.
 *
 * For pinning a CONFIGURATION rather than a program. `next.config.ts` is
 * loaded by node at `next build` and again at `next start`, and its object is
 * a set of switches on the server -- so what matters about it is not what it
 * calls but WHICH KEYS IT SETS. A reviewer added
 * `images: { remotePatterns: [{ protocol: "https", hostname: "**" }] }` and
 * every census in this repository stayed green, because the scheme and the
 * host are separate fields and no literal in the file contains `https://`:
 * Next's own optimiser will then fetch ANY host, server-side, on an
 * unauthenticated `/_next/image?url=...`. Four property names is what that
 * change looks like, and four property names is what this reports.
 *
 * A computed key reports `(computed)` rather than being dropped, because
 * "somebody set a key this cannot name" is the answer a pin wants to show.
 */
export function propertyNames(parsed: ParsedSource): string[] {
  const found = new Set<string>();
  walk(parsed.file, (node) => {
    if (!ts.isPropertyAssignment(node) && !ts.isShorthandPropertyAssignment(node) && !ts.isMethodDeclaration(node)) {
      return;
    }
    const name = node.name;
    if (ts.isIdentifier(name) || ts.isStringLiteralLike(name) || ts.isNumericLiteral(name)) found.add(name.text);
    else found.add("(computed)");
  });
  return [...found].sort((a, b) => a.localeCompare(b));
}

/** A stylesheet, read whole. There is no `file` here on purpose: nothing parses CSS in this repository. */
export interface StyleSheet {
  readonly label: string;
  readonly text: string;
}

let stylesheetCache: StyleSheet[] | null = null;

/**
 * EVERY STYLESHEET IN EVERY WALKED DIRECTORY, read rather than parsed.
 *
 * `.css` is not on `EXECUTABLE_EXTENSIONS` and must not be: TypeScript cannot
 * lex CSS, and a second lexer is the thing this module exists to prevent. But
 * a stylesheet IS executed -- by the browser's style engine, on every page
 * load -- and it fetches: `@import url(...)` pulls a whole stylesheet from any
 * host, and a `background-image: url(...)` is a GET that carries the referrer.
 * A reviewer put both in `src/app/globals.css` and nothing in this repository
 * opened the file.
 */
export function walkStylesheets(): StyleSheet[] {
  stylesheetCache ??= everyFileInEveryRoot()
    .filter((label) => isStylesheet(label))
    .map((label) => ({ label, text: readFileSync(`${REPO_ROOT}${label}`, "utf8") }));
  return stylesheetCache;
}

/** The two syntaxes a stylesheet reaches the network through, as they are written. */
const STYLESHEET_FETCHES = ["@import", "url("];

/**
 * WHAT A STYLESHEET SAYS ABOUT REACHING OUTSIDE ITSELF: every `@import`, every
 * `url(`, and every absolute address, as raw slices of the file.
 *
 * A PIN, NOT A DETECTOR, and the difference is the whole reason it is only
 * three needles long. CSS has more ways to name a resource than a list closes
 * -- `image-set()` takes a bare string, `src:` takes a list, a protocol-
 * relative `//host/x` has no scheme in it at all -- so a detector here would
 * be the "list of names somebody typed" that this guard keeps being defeated
 * by. Instead the two syntaxes that account for every fetch this product's
 * stylesheet could make today are pinned EMPTY-BUT-FOR-ONE in
 * `approved-sources.test.ts`, so adding any of them is a red test with a
 * sentence on it, and the residue is written down in
 * `docs/known-limitations.md` 13.4 rather than claimed shut.
 *
 * The scan runs over the file's WHOLE UNDIVIDED TEXT with nothing removed, so
 * no delimiter can blind it; it will report a `url(` inside a CSS comment,
 * which is the only failure direction it has.
 */
export function stylesheetReferences(sheet: StyleSheet, schemes: readonly string[]): string[] {
  const found: string[] = [];
  for (const needle of STYLESHEET_FETCHES) {
    let at = sheet.text.indexOf(needle);
    while (at !== -1) {
      let end = at + needle.length;
      while (end < sheet.text.length && sheet.text[end] !== ";" && sheet.text[end] !== "\n") end += 1;
      found.push(sheet.text.slice(at, end).trim());
      at = sheet.text.indexOf(needle, end);
    }
  }
  found.push(...addressesInText(sheet.text, schemes, STYLESHEET_TERMINATORS));
  return found;
}
