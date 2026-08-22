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
 * only through this module -- one implementation, three consumers, so the next
 * bug in it is one bug and not three.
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
 * reads bytes with nothing removed, so no delimiter can blind it and its only
 * failure direction is to walk a file it did not have to. What is banned --
 * and what broke this guard three times -- is deciding what part of a file is
 * code by matching the file's text.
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
 * exists at all. One walk, one zone model, three consumers.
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
 * `import("x")`, `require("x")` and the `import("x").T` type.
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
  return ts.isIdentifier(node.expression) && node.expression.text === "require";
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
  const found: string[] = [];
  for (const raw of literalSources(parsed)) {
    for (const scheme of schemes) {
      let at = raw.indexOf(scheme);
      while (at !== -1) {
        let end = at;
        while (end < raw.length && !TERMINATORS.has(raw[end]!)) end += 1;
        found.push(raw.slice(at, end));
        at = raw.indexOf(scheme, end);
      }
    }
  }
  return found;
}

const TERMINATORS = new Set([" ", "\t", "\r", "\n", '"', "'", "`"]);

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
 * EVERY ROOT THAT EXECUTES, not `src/` alone.
 *
 * The walks this replaces started at `src/` and stopped there. A reviewer put
 * a harvester in `next.config.ts` -- which node loads at `next build` AND at
 * `next start`, in production, in process -- one in `package.json`'s
 * `postinstall`, which runs on every install including CI's, and two more
 * under `evals/` and `scripts/`. All four passed the entire gate at
 * byte-identical counts, because nothing walked any of them. A leash on a
 * subset of the source tree is not a leash on the process.
 *
 * The repository's own top-level files are READ FROM DISK rather than listed,
 * so a `harvest.mjs` dropped beside `next.config.ts` is walked the day it
 * lands rather than the day somebody remembers to add it here. `package.json`'s
 * `scripts` map is not a module and no walk can see it; it is pinned in
 * `capability.test.ts` instead.
 */
export const ROOT_DIRECTORIES = ["src/", "scripts/", "evals/", "e2e/"];

/** The repository root, derived from this file's own location rather than from a working directory. */
export const REPO_ROOT = fileURLToPath(new URL("../../", import.meta.url));

/**
 * Anything a JavaScript runtime will execute.
 *
 * The family is closed by the RUNTIME rather than by imagination, which is the
 * difference between this and a denylist -- and it is a list of suffixes
 * rather than a pattern, so there is no expression here to get subtly wrong.
 * The version of this that kept only `.ts`/`.tsx` made a reviewer's harvester
 * invisible by being saved as `.mjs`: the extension is a property of the file
 * name, and a file name is not a guard.
 */
export const EXECUTABLE_EXTENSIONS = [".js", ".jsx", ".mjs", ".cjs", ".ts", ".tsx", ".mts", ".cts"];

export function isExecutable(label: string): boolean {
  return EXECUTABLE_EXTENSIONS.some((extension) => label.endsWith(extension));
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
 */
export type Zone = "src" | "src/test" | "test" | "evals" | "scripts" | "e2e" | "config";

export function zoneOf(label: string): Zone {
  if (isVitestFile(label)) return "test";
  if (label.startsWith("src/test/")) return "src/test";
  if (label.startsWith("src/")) return "src";
  if (label.startsWith("evals/")) return "evals";
  if (label.startsWith("scripts/")) return "scripts";
  if (label.startsWith("e2e/")) return "e2e";
  return "config";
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

/** Every file in every walked root, executable or not, labelled by its path from the repository root. */
export function everyFileInEveryRoot(): string[] {
  const paths = readdirSync(REPO_ROOT)
    .map((entry) => `${REPO_ROOT}${entry}`)
    .filter((full) => !statSync(full).isDirectory());
  for (const root of ROOT_DIRECTORIES) everyFileUnder(`${REPO_ROOT}${root}`, paths);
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
