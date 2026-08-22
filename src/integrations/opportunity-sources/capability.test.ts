/**
 * T079 / FR-037, LAYER ONE: THE CAPABILITY IS ABSENT.
 *
 * "System MUST ingest only from an explicit, recorded list of approved
 * sources ... System MUST NOT access any third-party service using a
 * contractor's credentials on their behalf."
 *
 * WHY THIS FILE EXISTS, AND WHY IT IS SEPARATE FROM THE WALK.
 *
 * Two rounds of this guard were source-text matching, and both were defeated
 * by ordinary indirection: `const DRIVER = "puppeteer"; await import(DRIVER)`,
 * `const send = globalThis.fetch`, a file renamed `.mjs`. Seven harvesters
 * written by a reviewer built green at byte-identical test counts. The lesson
 * is not that the denylist was too short. It is that a denylist of spellings
 * cannot be the guard, because the next contributor picks a spelling nobody
 * listed.
 *
 * So the first and strongest claim is not about text at all. It is that the
 * machinery a scrape needs IS NOT INSTALLED and CANNOT BE REACHED:
 *
 *   1. THE PRODUCTION DEPENDENCY CLOSURE IS PINNED, computed from
 *      `pnpm-lock.yaml` rather than read off `package.json`, so a package
 *      that arrives THREE LEVELS DOWN as somebody else's dependency is a
 *      failing test and a reviewed diff. `await import("puppeteer")` does not
 *      need to be detected if `puppeteer` is not on disk: it throws
 *      `ERR_MODULE_NOT_FOUND` at runtime, and no amount of aliasing the
 *      identifier changes that.
 *   2. EVERY MODULE `src/` LOADS IS A LITERAL, AND EVERY LITERAL IS DECLARED.
 *      A census of the module specifiers actually written in `src/`, checked
 *      against `package.json`'s own `dependencies` -- not against a list of
 *      packages somebody feared. `undici`, `node:child_process` and
 *      `puppeteer` all fail the same rule, and the rule never heard of any of
 *      them.
 *   3. NOTHING IS LOADED THROUGH A VARIABLE. `import(x)` where `x` is not a
 *      string literal is the one shape that defeats (2), and this product has
 *      no use for it: every dynamic import it ships names its module. That
 *      census is empty, and it has to stay empty.
 *
 * WHAT THIS FILE DOES NOT CLAIM. It says nothing about `fetch`, `WebSocket`
 * or `EventSource` -- those are platform globals, they need no package and no
 * import, and no dependency check can see them. They are covered by the
 * runtime choke point in `./index.ts` and by the census in
 * `approved-sources.test.ts`, which is a tripwire rather than a wall and says
 * so. Three layers, none of them complete alone.
 *
 * HOW THIS FILE READS THE SOURCE, after three rounds of getting it wrong.
 * Every census here is a query against `ts.createSourceFile`'s tree, through
 * `src/test/source-census.ts`. NOTHING HERE STRIPS COMMENTS AND NOTHING HERE
 * MATCHES SOURCE TEXT WITH A PATTERN, because a regular expression cannot lex
 * a language: the stripper this replaced let a `//` line open a block comment
 * (round two) and then let a STRING open one (round three, and one was live in
 * the choke point's own `Accept` header), and each time an entire file went
 * silently missing from every census in this repository. A module specifier is
 * now an `ImportDeclaration`, a computed load is an argument that is not a
 * literal, and a comment is something the parser already threw away.
 *
 * AND THE WALK HAS MORE THAN ONE ROOT. It used to start at `src/` and stop
 * there, so `next.config.ts` -- loaded at `next build` AND at `next start`, in
 * production, in process -- `package.json`'s lifecycle scripts, `scripts/`,
 * `evals/` and `e2e/` were policed by nothing at all. Seven harvesters planted
 * across them passed the whole gate at byte-identical counts. Every root that
 * runs is walked now, and `package.json`'s `scripts` map is pinned beside the
 * two dependency lists.
 *
 * AND THE ROOTS ARE READ FROM DISK, not listed -- the correction after that
 * one. "Every root that runs" meant four directory names plus the repository
 * root's own FILES, so a NEW TOP-LEVEL DIRECTORY was invisible, and a beacon
 * in `public/insights.js` that Next serves to every browser passed everything
 * here. `walkedDirectories()` enumerates them now, and the set of them is
 * pinned below, so a `public/` or a `tools/` is a red test on the day it
 * appears rather than on the day somebody remembers this file.
 *
 * THE THREE FILES THAT RUN BEFORE ANY MODULE DOES are pinned rather than
 * walked, because none of them is a module and no parser here can see them:
 * `package.json`'s `scripts`, every `run:` and `uses:` in CI's workflows, and
 * `.npmrc` -- one line of which repoints every install at another registry.
 * The config files' own PROPERTY NAMES are pinned for the fourth reason: a
 * config is a set of switches on a server, and `images.remotePatterns` with a
 * `**` hostname turns Next's optimiser into an open server-side fetch of any
 * host without a single literal in the file containing `https://`.
 */
import { readdirSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  computedModuleLoads,
  isExecutable,
  isVitestFile,
  moduleSpecifiers,
  parseSource,
  propertyNames,
  syntaxErrorCount,
  walkedDirectories,
  walkRepository,
  writtenNames,
  zoneOf,
  type Zone,
} from "../../test/source-census";

const REPO = fileURLToPath(new URL("../../../", import.meta.url));

interface PackageJson {
  dependencies: Record<string, string>;
  devDependencies: Record<string, string>;
  scripts: Record<string, string>;
}

const packageJson = JSON.parse(readFileSync(`${REPO}package.json`, "utf8")) as PackageJson;
const lockfileText = readFileSync(`${REPO}pnpm-lock.yaml`, "utf8");

// --- the lockfile, as a graph ---------------------------------------------------------

interface Lockfile {
  /** The two dependency lists of the root importer, as resolved ids. */
  roots: { dependencies: string[]; devDependencies: string[] };
  /** Every installed id -> the ids it depends on unconditionally. */
  hard: Map<string, string[]>;
  /** ...and the ones it depends on only when they happen to be present. */
  optional: Map<string, string[]>;
}

/**
 * pnpm's lockfile v9, read as the graph it is.
 *
 * Deliberately hand-rolled rather than fed to a YAML parser: this is the file
 * that says what is on disk, and a guard that needs a dependency in order to
 * check the dependencies has a hole in the middle of it. The shape it reads is
 * narrow and regular -- `importers:` gives the roots, `snapshots:` gives one
 * entry per installed id with `dependencies:` and `optionalDependencies:`
 * beneath it -- and the parse asserts its own results below rather than
 * assuming them.
 */
function parseLockfile(text: string): Lockfile {
  const lines = text.split(/\r?\n/);
  const unquote = (value: string): string =>
    value.replace(/^'(.*)'$/, "$1").replace(/^"(.*)"$/, "$1");
  const roots: Lockfile["roots"] = { dependencies: [], devDependencies: [] };

  let index = lines.indexOf("importers:");
  let bucket: keyof Lockfile["roots"] | null = null;
  for (index += 1; index < lines.length; index += 1) {
    if (/^\S/.test(lines[index]!)) break;
    const heading = /^ {4}(dependencies|devDependencies):\s*$/.exec(lines[index]!);
    if (heading) {
      bucket = heading[1] as keyof Lockfile["roots"];
      continue;
    }
    if (/^ {4}\S/.test(lines[index]!)) {
      bucket = null;
      continue;
    }
    const entry = /^ {6}(\S.*?):\s*$/.exec(lines[index]!);
    if (entry && bucket !== null) {
      for (let look = index + 1; look < lines.length && /^ {8}/.test(lines[look]!); look += 1) {
        const version = /^ {8}version:\s*(.+)$/.exec(lines[look]!);
        if (version) {
          roots[bucket].push(`${unquote(entry[1]!)}@${version[1]!.trim()}`);
          break;
        }
      }
    }
  }

  const hard = new Map<string, string[]>();
  const optional = new Map<string, string[]>();
  let current: string | null = null;
  let section: string | null = null;
  for (let line = lines.indexOf("snapshots:") + 1; line < lines.length; line += 1) {
    const text_ = lines[line]!;
    if (text_.trim() === "") continue;
    if (/^\S/.test(text_)) break;
    const key = /^ {2}(\S.*?):(?:\s*\{\})?\s*$/.exec(text_);
    if (key) {
      current = unquote(key[1]!);
      hard.set(current, []);
      optional.set(current, []);
      section = null;
      continue;
    }
    const heading = /^ {4}(\S.*?):\s*$/.exec(text_);
    if (heading) {
      section = heading[1]!;
      continue;
    }
    const dependency = /^ {6}(\S.*?):\s*(.*)$/.exec(text_);
    if (dependency && current !== null) {
      const id = `${unquote(dependency[1]!)}@${dependency[2]!.trim()}`;
      if (section === "dependencies") hard.get(current)!.push(id);
      else if (section === "optionalDependencies") optional.get(current)!.push(id);
    }
  }

  return { roots, hard, optional };
}

const lockfile = parseLockfile(lockfileText);

/** `next@15.5.23(react@19.2.8)` -> `next@15.5.23`. Peer suffixes are resolution detail, not identity. */
function withoutPeerSuffix(id: string): string {
  let depth = 0;
  let out = "";
  for (const character of id) {
    if (character === "(") depth += 1;
    else if (character === ")") depth -= 1;
    else if (depth === 0) out += character;
  }
  return out;
}

/**
 * The package name(s) an id stands for. Usually one; two when pnpm has
 * recorded an ALIAS (`wrap-ansi-cjs@wrap-ansi@7.0.0`), because both the name
 * it is installed under and the name it really is are names this product
 * would be able to reach.
 */
function namesOf(id: string): string[] {
  const base = withoutPeerSuffix(id);
  let cut = -1;
  for (let at = base.length - 1; at > 0; at -= 1) {
    if (base[at] === "@" && /\d/.test(base[at + 1] ?? "")) {
      cut = at;
      break;
    }
  }
  const chain = cut === -1 ? base : base.slice(0, cut);
  const alias = chain.indexOf("@", 1);
  return alias === -1 ? [chain] : [chain.slice(0, alias), chain.slice(alias + 1)];
}

/** An id as the snapshot table spells it, following an alias to what it points at. */
function resolveId(id: string, graph: Map<string, string[]>): string | null {
  if (graph.has(id)) return id;
  const base = withoutPeerSuffix(id);
  if (graph.has(base)) return base;
  const alias = base.indexOf("@", 1);
  const aliased = alias === -1 ? null : base.slice(alias + 1);
  for (const key of graph.keys()) {
    const plain = withoutPeerSuffix(key);
    if (plain === base || (aliased !== null && plain === aliased)) return key;
  }
  return null;
}

/** Everything reachable from a set of roots. `optionalEdges` is what a platform-matching install would also pull. */
function closureOf(
  lock: Lockfile,
  rootIds: readonly string[],
  optionalEdges: boolean,
): { ids: Set<string>; unresolved: string[] } {
  const ids = new Set<string>();
  const unresolved: string[] = [];
  const queue = [...rootIds];
  while (queue.length > 0) {
    const raw = queue.pop()!;
    if (ids.has(raw)) continue;
    ids.add(raw);
    const key = resolveId(raw, lock.hard);
    if (key === null) {
      unresolved.push(raw);
      continue;
    }
    for (const dependency of lock.hard.get(key)!) queue.push(dependency);
    if (optionalEdges) for (const dependency of lock.optional.get(key)!) queue.push(dependency);
  }
  return { ids, unresolved };
}

function closureNames(
  lock: Lockfile,
  rootIds: readonly string[],
  optionalEdges: boolean,
): string[] {
  return [...new Set([...closureOf(lock, rootIds, optionalEdges).ids].flatMap(namesOf))].sort();
}

// --- what any of it loads ---------------------------------------------------------------

/** Every executable file in every root that runs, parsed. Roots, zones and lexer all in one place. */
const walked = walkRepository;

/** This product's own modules, which are not a capability. */
function isOwnModule(specifier: string): boolean {
  return specifier.startsWith(".") || specifier.startsWith("/") || specifier.startsWith("@/");
}

/** `drizzle-orm/pg-core` -> `drizzle-orm`; `@aws-sdk/client-s3/x` -> `@aws-sdk/client-s3`. */
function packageNameOf(specifier: string): string {
  const parts = specifier.split("/");
  return specifier.startsWith("@") ? parts.slice(0, 2).join("/") : parts[0]!;
}

/**
 * The node builtins each zone may load. ALLOWLISTS, one per zone, and every
 * one of them DERIVED FROM WHAT THE TREE ACTUALLY USES rather than from what
 * felt safe -- so they are as short as the repository allows and a new name is
 * a diff with a sentence on it.
 *
 * None of `node:child_process`, `node:net`, `node:http`, `node:https`,
 * `node:dgram`, `node:tls` or `node:module` is denied by name anywhere: they
 * are simply on no list, which is the difference between a rule and an
 * inventory of things somebody thought of. `node:child_process` is how you
 * shell out to `curl -u <password>`; a builtin is always installed, so the
 * dependency closure cannot refuse one, and THIS IS THE LIST THAT REFUSES
 * ACQUIRING ONE.
 *
 * SAY "ACQUIRING", NOT "HAVING", BECAUSE THE DIFFERENCE WAS MEASURED. This
 * sentence used to read "this is the list that does" -- as though a builtin
 * were unreachable here. It is not: the list refuses whatever the ACQUISITION
 * census in `source-census.ts` recognises as a module load, and nothing else.
 * A reviewer wrote `process.getBuiltinModule("node:child_process")` in a
 * `.test.ts`, ran `execSync("whoami")`, POSTed the result, and the planted
 * case PASSED -- the subprocess really ran -- with this list untouched,
 * because that call was not one of the five node kinds the census knew.
 * `getBuiltinModule` is on the census now, matched on its last segment, which
 * is what makes this sentence true again. What would falsify it a third time
 * is any OTHER acquisition: `module.createRequire(...)`, `Module._load`. Both
 * need `node:module`, which no zone permits, and `docs/known-limitations.md`
 * 13.2 says so rather than leaving it to be discovered.
 *
 * THE `test` ZONE IS HERE ON PURPOSE. A previous round exempted `.test.ts`
 * from this census entirely and said in a docstring that "layer 1 does not
 * exempt anything", which was not true: a harvester written as a test could
 * import `node:child_process` and `node:fs`, shell out, read the developer's
 * disk and post it, and nothing here looked. Measured on this tree, test files
 * import four builtins between them. Four names closed it.
 */
const PERMITTED_NODE_BUILTINS: Record<Zone, readonly string[]> = {
  src: ["node:crypto", "node:url"],
  "src/test": ["node:fs", "node:url"],
  test: ["node:crypto", "node:fs", "node:path", "node:url"],
  evals: ["node:fs/promises", "node:path", "node:url"],
  scripts: ["node:util"],
  e2e: [],
  config: ["node:url", "path", "url"],
  // A top-level directory nobody has argued for yet may load a production
  // dependency and nothing else. Empty is the honest starting position: the
  // day something belongs in `public/` or `tools/`, this row is where saying
  // so happens.
  unzoned: [],
};

/**
 * Which zones may load a devDependency at all.
 *
 * `src` -- the code that ships to a contractor -- may not, which is what makes
 * `@playwright/test` in a page a finding rather than a preference. Everything
 * else here is tooling that never ships, and what it may load is bounded from
 * underneath by `DEV_DEPENDENCIES` and by the lockfile closure.
 */
const DEVDEPENDENCIES_PERMITTED: Record<Zone, boolean> = {
  src: false,
  "src/test": true,
  test: true,
  evals: true,
  scripts: true,
  e2e: true,
  config: true,
  // Same argument as `src`, and for a stronger reason: a file in a directory
  // nobody has zoned is a file nobody has decided about. It used to inherit
  // `config`'s answer -- devDependencies and all -- by falling off the end of
  // `zoneOf`.
  unzoned: false,
};

/**
 * EVERY COMMAND AND EVERY THIRD-PARTY ACTION THE CI WORKFLOWS RUN.
 *
 * The same argument as `package.json`'s `scripts`, one level further out. A
 * workflow step runs on every push, on a machine with a checkout token in
 * `.git/config` and a network, before any test in this repository has had an
 * opinion -- and a `uses:` line hands a third party's code the same
 * privileges. It is YAML rather than a module, so no walk over parsed source
 * will ever see it. I wrote a harvester as a workflow step to check, and it
 * passed the finished guard; this is what closed it.
 *
 * The extraction is a line scan over the file's own indentation -- `run:` and
 * `uses:` values, including the lines of a block scalar -- because YAML is not
 * JavaScript and the parser that reads the rest of this repository cannot read
 * it. It is a pin over a handful of short strings rather than a detector, so
 * there is nothing here to be spelled around: any change at all is a diff with
 * a sentence on it.
 */
const WORKFLOWS = ".github/workflows/";

const BLOCK_SCALARS = ["|", ">", "|-", ">-", "|+", ">+"];
const STEP_KEYS = ["run:", "uses:"];

function workflowSteps(): Record<string, string[]> {
  const steps: Record<string, string[]> = {};
  for (const name of readdirSync(`${REPO}${WORKFLOWS}`).sort((a, b) => a.localeCompare(b))) {
    const lines = readFileSync(`${REPO}${WORKFLOWS}${name}`, "utf8").split("\n");
    const found: string[] = [];
    for (let at = 0; at < lines.length; at += 1) {
      const line = lines[at]!;
      const trimmed = line.trimStart();
      const indent = line.length - trimmed.length;
      const body = trimmed.startsWith("- ") ? trimmed.slice(2) : trimmed;
      for (const key of STEP_KEYS) {
        if (!body.startsWith(key)) continue;
        const value = body.slice(key.length).trim();
        if (!BLOCK_SCALARS.includes(value)) {
          found.push(`${key} ${value}`);
          continue;
        }
        for (let look = at + 1; look < lines.length; look += 1) {
          const next = lines[look]!;
          if (next.trim() === "") continue;
          if (next.length - next.trimStart().length <= indent) break;
          found.push(`${key} ${next.trim()}`);
        }
      }
    }
    steps[`${WORKFLOWS}${name}`] = found;
  }
  return steps;
}

const CI_WORKFLOW_STEPS: Record<string, string[]> = {
  ".github/workflows/ci.yml": [
    "uses: actions/checkout@v4",
    "uses: pnpm/action-setup@v4",
    "uses: actions/setup-node@v4",
    "run: pnpm install --frozen-lockfile",
    "run: pnpm typecheck",
    "run: pnpm lint",
    "run: pnpm test",
    "uses: actions/checkout@v4",
    "uses: pnpm/action-setup@v4",
    "uses: actions/setup-node@v4",
    "run: pnpm install --frozen-lockfile",
    "run: pnpm exec playwright install --with-deps chromium",
    "run: pnpm build",
    "run: pnpm test:e2e",
    "uses: actions/upload-artifact@v4",
    "uses: actions/checkout@v4",
    "uses: pnpm/action-setup@v4",
    "uses: actions/setup-node@v4",
    "run: pnpm install --frozen-lockfile",
    "run: pnpm evals",
    "uses: actions/checkout@v4",
    "uses: pnpm/action-setup@v4",
    "uses: actions/setup-node@v4",
    "run: pnpm install --frozen-lockfile",
    "uses: neondatabase/create-branch-action@v6",
    'run: if pnpm run | grep -q "db:migrate"; then',
    "run: pnpm db:migrate",
    "run: else",
    'run: echo "db:migrate script not defined yet (see T011) — skipping"',
    "run: fi",
    "uses: neondatabase/delete-branch-action@v3",
  ],
};

/** Why a specifier is allowed to be loaded where it is. DERIVED -- nothing here is a name somebody typed. */
function justificationOf(specifier: string, zone: Zone): string {
  if (PERMITTED_NODE_BUILTINS[zone].includes(specifier)) return "node builtin";
  const name = packageNameOf(specifier);
  if (Object.hasOwn(packageJson.dependencies, name)) return "dependency";
  if (Object.hasOwn(packageJson.devDependencies, name)) {
    return DEVDEPENDENCIES_PERMITTED[zone] ? "devDependency" : "DEVDEPENDENCY IN SHIPPED CODE";
  }
  return "NOT DECLARED ANYWHERE";
}

/** Every (specifier, zone) a walked file loads, with the reason that pair is allowed. */
function loadedModules(): { specifier: string; zone: Zone; why: string }[] {
  const found: { specifier: string; zone: Zone; why: string }[] = [];
  for (const parsed of walked()) {
    const zone = zoneOf(parsed.label);
    for (const specifier of moduleSpecifiers(parsed)) {
      if (isOwnModule(specifier)) continue;
      found.push({ specifier, zone, why: justificationOf(specifier, zone) });
    }
  }
  return found;
}

/** The census as it is pinned: one row per module name, carrying its reason and the zones it is loaded in. */
function moduleCensus(): Record<string, string> {
  const reasons = new Map<string, Set<string>>();
  const zones = new Map<string, Set<string>>();
  for (const { specifier, zone, why } of loadedModules()) {
    if (!reasons.has(specifier)) {
      reasons.set(specifier, new Set());
      zones.set(specifier, new Set());
    }
    reasons.get(specifier)!.add(why);
    zones.get(specifier)!.add(zone);
  }
  const census: Record<string, string> = {};
  for (const specifier of [...reasons.keys()].sort()) {
    const why = [...reasons.get(specifier)!].sort().join(" + ");
    const where = [...zones.get(specifier)!].sort().join(", ");
    census[specifier] = `${why} [${where}]`;
  }
  return census;
}

// --- the pinned facts ------------------------------------------------------------------

/**
 * `package.json`'s two dependency lists, pinned.
 *
 * A harvester needs a package installed. Making that a failing test with a
 * sentence attached is the conversation FR-037 asks for before a byte moves --
 * and it is four lines, against a file whose diffs are otherwise easy to nod
 * through.
 */
const DEPENDENCIES: Record<string, string> = {
  "@anthropic-ai/sdk": "^0.116.0",
  "@aws-sdk/client-s3": "^3.1106.0",
  "@aws-sdk/s3-request-presigner": "^3.1106.0",
  "@clerk/backend": "^3.16.1",
  "@clerk/nextjs": "^7.7.1",
  "@sentry/nextjs": "^10.69.0",
  "@stripe/stripe-js": "^9.13.0",
  "drizzle-orm": "^0.45.2",
  inngest: "^4.18.0",
  next: "^15.5.23",
  postgres: "^3.4.9",
  "posthog-js": "^1.414.0",
  "posthog-node": "^5.48.1",
  react: "^19.2.8",
  "react-dom": "^19.2.8",
  "server-only": "^0.0.1",
  zod: "^4.4.3",
};

/**
 * `package.json`'s `scripts` map, pinned.
 *
 * A LIFECYCLE SCRIPT IS THE MOST PRIVILEGED LINE IN THE REPOSITORY and the one
 * nobody reads in a diff. `postinstall` runs on every `pnpm install`, on every
 * developer machine and in CI, before a test has run and before anything here
 * has had an opinion -- and a reviewer added one that read `.env.local` and
 * posted it, with the two dependency lists untouched and the whole gate green.
 * It is not a module, so no walk was ever going to see it. It is four lines of
 * pin instead.
 */
const PACKAGE_SCRIPTS: Record<string, string> = {
  dev: "next dev",
  "dev:turbo": "next dev --turbopack",
  "dev:db": "node .localdev/server.mjs",
  build: "next build",
  start: "next start",
  lint: "eslint .",
  typecheck: "tsc --noEmit",
  test: "vitest run",
  "test:watch": "vitest",
  "db:generate": "drizzle-kit generate",
  "db:migrate": "tsx src/db/migrate.ts",
  "db:seed": "tsx src/db/seed.ts",
  provision: "tsx scripts/provision-company.ts",
  "inngest:dev": "npx inngest-cli@latest dev",
  "test:e2e": "playwright test --config=e2e/playwright.config.ts",
  evals: "tsx evals/runner.ts",
};

/**
 * `.npmrc`, pinned -- the THIRD install-time file, and the one that was left
 * out when the other two were closed.
 *
 * `package.json`'s `scripts` are pinned above and CI's `run:`/`uses:` lines
 * are pinned below, both on the argument that they run before a test here has
 * had an opinion. One line of `.npmrc` -- `registry=https://npm.example.net/`
 * -- resolves EVERY package for every developer and for CI through a host
 * nobody approved, which is upstream of both, and it reads in a diff as "use
 * our mirror". A reviewer added exactly that line and the whole gate stayed
 * green. It is two lines of pin, and the asymmetry with `scripts` was the
 * whole finding.
 *
 * Pinned as TRIMMED NON-EMPTY LINES rather than as bytes, so the line endings
 * this file happens to carry are not part of the assertion.
 */
const NPMRC_LINES: string[] = ["engine-strict=true", "auto-install-peers=true"];

/**
 * EVERY TOP-LEVEL DIRECTORY THE WALK WILL DESCEND INTO, pinned as a set.
 *
 * The walk reads these from disk (`walkedDirectories()`), which is what makes
 * a harvester in a new one visible at all. This pin is the second half: it
 * makes the DIRECTORY a review trigger in its own right, before anybody has to
 * argue about what is inside it. `public/` is the case that matters -- Next
 * serves every byte of it to every browser, unbundled and unreviewed -- and a
 * beacon in `public/insights.js` passed the entire gate at byte-identical
 * counts when the walk was four names plus the root's files.
 *
 * `node_modules` and the dot-directories are excluded BY RULE rather than by
 * being absent from this list; see `UNWALKED_TOP_LEVEL` in
 * `src/test/source-census.ts` for why each, and `docs/known-limitations.md`
 * 13.5 for what that leaves open.
 */
const WALKED_DIRECTORIES: string[] = ["src/", "scripts/", "evals/", "e2e/", "docs/", "specs/"];

/**
 * EVERY PROPERTY NAME SET IN EVERY CONFIG FILE, pinned per file.
 *
 * A config is not a program; it is a set of switches on a server, and the
 * censuses that read programs have nothing to say about it. `next.config.ts`
 * runs at `next build` AND at `next start`, in production, in process --
 * and adding
 *
 *     images: { remotePatterns: [{ protocol: "https", hostname: "**" }] }
 *
 * turns Next's own image optimiser into a server-side fetch of ANY host,
 * triggerable by anyone who can reach `/_next/image?url=...`. A reviewer added
 * that line and NOTHING here saw it: the scheme and the host are separate
 * fields, so no literal in the file contains `https://` for the address census
 * to find, and no network primitive is named for the outbound census. It is
 * four property names, and four property names is what this pin reports.
 *
 * `rewrites`, `redirects`, `headers`, `serverExternalPackages` and
 * `vitest.config.ts`'s `setupFiles` -- a module that runs before EVERY test
 * file -- come with it for free, which is the argument for pinning the whole
 * zone rather than one file.
 */
const CONFIG_PROPERTY_NAMES: Record<string, string[]> = {
  "drizzle.config.ts": ["dbCredentials", "dialect", "out", "schema", "strict", "url", "verbose"],
  "eslint.config.mjs": [
    "baseDirectory",
    "files",
    "group",
    "ignores",
    "message",
    "no-restricted-imports",
    "patterns",
    "rules",
  ],
  "next-env.d.ts": [],
  "next.config.ts": ["reactStrictMode"],
  "postcss.config.mjs": ["@tailwindcss/postcss", "plugins"],
  "vitest.config.ts": [
    "@",
    "alias",
    "environment",
    "globals",
    "hookTimeout",
    "include",
    "passWithNoTests",
    "plugins",
    "resolve",
    "server-only",
    "test",
    "testTimeout",
  ],
};

const DEV_DEPENDENCIES: Record<string, string> = {
  "@electric-sql/pglite": "^0.5.4",
  "@eslint/eslintrc": "^3.3.6",
  "@playwright/test": "^1.62.1",
  "@tailwindcss/postcss": "^4.3.3",
  "@types/node": "^26.2.0",
  "@types/react": "^19.2.18",
  "@types/react-dom": "^19.2.4",
  "@vitejs/plugin-react": "^6.0.5",
  "drizzle-kit": "^0.31.10",
  eslint: "^9.39.5",
  "eslint-config-next": "^15.5.23",
  "eslint-config-prettier": "^10.1.8",
  prettier: "^3.9.6",
  tailwindcss: "^4.3.3",
  tsx: "^4.23.11",
  typescript: "^5.9.3",
  vitest: "^4.1.10",
};

/**
 * EVERY PACKAGE A PRODUCTION INSTALL CAN PUT ON DISK, computed from
 * `pnpm-lock.yaml` by walking the dependency graph out from the `dependencies`
 * of the root importer. Optional edges included, so this is the widest set:
 * nothing outside it is reachable from a production root by any edge.
 *
 * WHY THE CLOSURE AND NOT `package.json`. `package.json` names seventeen
 * packages; those seventeen pull five hundred more, and a contributor who
 * wants a headless browser does not have to ask for one -- it can arrive as
 * somebody else's dependency, three levels down, in a routine version bump. A
 * denylist of names cannot see that. A census of the closure sees all of it,
 * and it never had to have heard of the package.
 *
 * A NEW NAME HERE IS NOT AUTOMATICALLY WRONG. It is a REVIEW TRIGGER, the same
 * way the outbound-call census is: update it deliberately, and say in the diff
 * what arrived and why. What it makes impossible is a browser driver landing
 * silently.
 */
const PRODUCTION_CLOSURE: string[] = [
  "@anthropic-ai/sdk",
  "@apm-js-collab/code-transformer",
  "@apm-js-collab/code-transformer-bundler-plugins",
  "@apm-js-collab/tracing-hooks",
  "@aws-sdk/checksums",
  "@aws-sdk/client-s3",
  "@aws-sdk/core",
  "@aws-sdk/credential-provider-env",
  "@aws-sdk/credential-provider-http",
  "@aws-sdk/credential-provider-ini",
  "@aws-sdk/credential-provider-login",
  "@aws-sdk/credential-provider-node",
  "@aws-sdk/credential-provider-process",
  "@aws-sdk/credential-provider-sso",
  "@aws-sdk/credential-provider-web-identity",
  "@aws-sdk/middleware-sdk-s3",
  "@aws-sdk/nested-clients",
  "@aws-sdk/s3-request-presigner",
  "@aws-sdk/signature-v4-multi-region",
  "@aws-sdk/token-providers",
  "@aws-sdk/types",
  "@aws-sdk/xml-builder",
  "@aws/lambda-invoke-store",
  "@babel/code-frame",
  "@babel/compat-data",
  "@babel/core",
  "@babel/generator",
  "@babel/helper-compilation-targets",
  "@babel/helper-globals",
  "@babel/helper-module-imports",
  "@babel/helper-module-transforms",
  "@babel/helper-string-parser",
  "@babel/helper-validator-identifier",
  "@babel/helper-validator-option",
  "@babel/helpers",
  "@babel/parser",
  "@babel/runtime",
  "@babel/template",
  "@babel/traverse",
  "@babel/types",
  "@bufbuild/protobuf",
  "@clerk/backend",
  "@clerk/nextjs",
  "@clerk/react",
  "@clerk/shared",
  "@electric-sql/pglite",
  "@emnapi/runtime",
  "@esbuild/aix-ppc64",
  "@esbuild/android-arm",
  "@esbuild/android-arm64",
  "@esbuild/android-x64",
  "@esbuild/darwin-arm64",
  "@esbuild/darwin-x64",
  "@esbuild/freebsd-arm64",
  "@esbuild/freebsd-x64",
  "@esbuild/linux-arm",
  "@esbuild/linux-arm64",
  "@esbuild/linux-ia32",
  "@esbuild/linux-loong64",
  "@esbuild/linux-mips64el",
  "@esbuild/linux-ppc64",
  "@esbuild/linux-riscv64",
  "@esbuild/linux-s390x",
  "@esbuild/linux-x64",
  "@esbuild/netbsd-arm64",
  "@esbuild/netbsd-x64",
  "@esbuild/openbsd-arm64",
  "@esbuild/openbsd-x64",
  "@esbuild/openharmony-arm64",
  "@esbuild/sunos-x64",
  "@esbuild/win32-arm64",
  "@esbuild/win32-ia32",
  "@esbuild/win32-x64",
  "@grpc/grpc-js",
  "@grpc/proto-loader",
  "@img/colour",
  "@img/sharp-darwin-arm64",
  "@img/sharp-darwin-x64",
  "@img/sharp-libvips-darwin-arm64",
  "@img/sharp-libvips-darwin-x64",
  "@img/sharp-libvips-linux-arm",
  "@img/sharp-libvips-linux-arm64",
  "@img/sharp-libvips-linux-ppc64",
  "@img/sharp-libvips-linux-riscv64",
  "@img/sharp-libvips-linux-s390x",
  "@img/sharp-libvips-linux-x64",
  "@img/sharp-libvips-linuxmusl-arm64",
  "@img/sharp-libvips-linuxmusl-x64",
  "@img/sharp-linux-arm",
  "@img/sharp-linux-arm64",
  "@img/sharp-linux-ppc64",
  "@img/sharp-linux-riscv64",
  "@img/sharp-linux-s390x",
  "@img/sharp-linux-x64",
  "@img/sharp-linuxmusl-arm64",
  "@img/sharp-linuxmusl-x64",
  "@img/sharp-wasm32",
  "@img/sharp-win32-arm64",
  "@img/sharp-win32-ia32",
  "@img/sharp-win32-x64",
  "@inngest/ai",
  "@isaacs/cliui",
  "@jpwilliams/waitgroup",
  "@jridgewell/gen-mapping",
  "@jridgewell/remapping",
  "@jridgewell/resolve-uri",
  "@jridgewell/source-map",
  "@jridgewell/sourcemap-codec",
  "@jridgewell/trace-mapping",
  "@js-sdsl/ordered-map",
  "@napi-rs/lzma-linux-x64-gnu",
  "@next/env",
  "@next/swc-darwin-arm64",
  "@next/swc-darwin-x64",
  "@next/swc-linux-arm64-gnu",
  "@next/swc-linux-arm64-musl",
  "@next/swc-linux-x64-gnu",
  "@next/swc-linux-x64-musl",
  "@next/swc-win32-arm64-msvc",
  "@next/swc-win32-x64-msvc",
  "@opentelemetry/api",
  "@opentelemetry/api-logs",
  "@opentelemetry/auto-instrumentations-node",
  "@opentelemetry/configuration",
  "@opentelemetry/context-async-hooks",
  "@opentelemetry/core",
  "@opentelemetry/exporter-logs-otlp-grpc",
  "@opentelemetry/exporter-logs-otlp-http",
  "@opentelemetry/exporter-logs-otlp-proto",
  "@opentelemetry/exporter-metrics-otlp-grpc",
  "@opentelemetry/exporter-metrics-otlp-http",
  "@opentelemetry/exporter-metrics-otlp-proto",
  "@opentelemetry/exporter-prometheus",
  "@opentelemetry/exporter-trace-otlp-grpc",
  "@opentelemetry/exporter-trace-otlp-http",
  "@opentelemetry/exporter-trace-otlp-proto",
  "@opentelemetry/exporter-zipkin",
  "@opentelemetry/instrumentation",
  "@opentelemetry/instrumentation-amqplib",
  "@opentelemetry/instrumentation-aws-lambda",
  "@opentelemetry/instrumentation-aws-sdk",
  "@opentelemetry/instrumentation-bunyan",
  "@opentelemetry/instrumentation-cassandra-driver",
  "@opentelemetry/instrumentation-connect",
  "@opentelemetry/instrumentation-cucumber",
  "@opentelemetry/instrumentation-dataloader",
  "@opentelemetry/instrumentation-dns",
  "@opentelemetry/instrumentation-express",
  "@opentelemetry/instrumentation-fs",
  "@opentelemetry/instrumentation-generic-pool",
  "@opentelemetry/instrumentation-graphql",
  "@opentelemetry/instrumentation-grpc",
  "@opentelemetry/instrumentation-hapi",
  "@opentelemetry/instrumentation-host-metrics",
  "@opentelemetry/instrumentation-http",
  "@opentelemetry/instrumentation-ioredis",
  "@opentelemetry/instrumentation-kafkajs",
  "@opentelemetry/instrumentation-knex",
  "@opentelemetry/instrumentation-koa",
  "@opentelemetry/instrumentation-lru-memoizer",
  "@opentelemetry/instrumentation-memcached",
  "@opentelemetry/instrumentation-mongodb",
  "@opentelemetry/instrumentation-mongoose",
  "@opentelemetry/instrumentation-mysql",
  "@opentelemetry/instrumentation-mysql2",
  "@opentelemetry/instrumentation-nestjs-core",
  "@opentelemetry/instrumentation-net",
  "@opentelemetry/instrumentation-openai",
  "@opentelemetry/instrumentation-oracledb",
  "@opentelemetry/instrumentation-pg",
  "@opentelemetry/instrumentation-pino",
  "@opentelemetry/instrumentation-redis",
  "@opentelemetry/instrumentation-restify",
  "@opentelemetry/instrumentation-router",
  "@opentelemetry/instrumentation-runtime-node",
  "@opentelemetry/instrumentation-socket.io",
  "@opentelemetry/instrumentation-tedious",
  "@opentelemetry/instrumentation-undici",
  "@opentelemetry/instrumentation-winston",
  "@opentelemetry/otlp-exporter-base",
  "@opentelemetry/otlp-grpc-exporter-base",
  "@opentelemetry/otlp-transformer",
  "@opentelemetry/propagator-aws-xray",
  "@opentelemetry/propagator-b3",
  "@opentelemetry/propagator-jaeger",
  "@opentelemetry/redis-common",
  "@opentelemetry/resource-detector-alibaba-cloud",
  "@opentelemetry/resource-detector-aws",
  "@opentelemetry/resource-detector-azure",
  "@opentelemetry/resource-detector-container",
  "@opentelemetry/resource-detector-gcp",
  "@opentelemetry/resources",
  "@opentelemetry/sdk-logs",
  "@opentelemetry/sdk-metrics",
  "@opentelemetry/sdk-node",
  "@opentelemetry/sdk-trace",
  "@opentelemetry/sdk-trace-base",
  "@opentelemetry/sdk-trace-node",
  "@opentelemetry/semantic-conventions",
  "@opentelemetry/sql-common",
  "@pkgjs/parseargs",
  "@playwright/test",
  "@posthog/browser-common",
  "@posthog/core",
  "@posthog/types",
  "@protobufjs/aspromise",
  "@protobufjs/base64",
  "@protobufjs/codegen",
  "@protobufjs/eventemitter",
  "@protobufjs/fetch",
  "@protobufjs/float",
  "@protobufjs/path",
  "@protobufjs/pool",
  "@protobufjs/utf8",
  "@rollup/plugin-commonjs",
  "@rollup/pluginutils",
  "@rollup/rollup-android-arm-eabi",
  "@rollup/rollup-android-arm64",
  "@rollup/rollup-darwin-arm64",
  "@rollup/rollup-darwin-x64",
  "@rollup/rollup-freebsd-arm64",
  "@rollup/rollup-freebsd-x64",
  "@rollup/rollup-linux-arm-gnueabihf",
  "@rollup/rollup-linux-arm-musleabihf",
  "@rollup/rollup-linux-arm64-gnu",
  "@rollup/rollup-linux-arm64-musl",
  "@rollup/rollup-linux-loong64-gnu",
  "@rollup/rollup-linux-loong64-musl",
  "@rollup/rollup-linux-ppc64-gnu",
  "@rollup/rollup-linux-ppc64-musl",
  "@rollup/rollup-linux-riscv64-gnu",
  "@rollup/rollup-linux-riscv64-musl",
  "@rollup/rollup-linux-s390x-gnu",
  "@rollup/rollup-linux-x64-gnu",
  "@rollup/rollup-linux-x64-musl",
  "@rollup/rollup-openbsd-x64",
  "@rollup/rollup-openharmony-arm64",
  "@rollup/rollup-win32-arm64-msvc",
  "@rollup/rollup-win32-ia32-msvc",
  "@rollup/rollup-win32-x64-gnu",
  "@rollup/rollup-win32-x64-msvc",
  "@sentry/babel-plugin-component-annotate",
  "@sentry/browser",
  "@sentry/browser-utils",
  "@sentry/bundler-plugin-core",
  "@sentry/bundler-plugins",
  "@sentry/cli",
  "@sentry/cli-darwin",
  "@sentry/cli-linux-arm",
  "@sentry/cli-linux-arm64",
  "@sentry/cli-linux-i686",
  "@sentry/cli-linux-x64",
  "@sentry/cli-win32-arm64",
  "@sentry/cli-win32-i686",
  "@sentry/cli-win32-x64",
  "@sentry/conventions",
  "@sentry/core",
  "@sentry/feedback",
  "@sentry/nextjs",
  "@sentry/node",
  "@sentry/node-core",
  "@sentry/opentelemetry",
  "@sentry/react",
  "@sentry/replay",
  "@sentry/replay-canvas",
  "@sentry/server-utils",
  "@sentry/vercel-edge",
  "@sentry/webpack-plugin",
  "@smithy/core",
  "@smithy/credential-provider-imds",
  "@smithy/fetch-http-handler",
  "@smithy/node-http-handler",
  "@smithy/signature-v4",
  "@smithy/types",
  "@stablelib/base64",
  "@standard-schema/spec",
  "@stripe/stripe-js",
  "@swc/helpers",
  "@tanstack/query-core",
  "@traceloop/ai-semantic-conventions",
  "@traceloop/instrumentation-anthropic",
  "@types/aws-lambda",
  "@types/bunyan",
  "@types/connect",
  "@types/debug",
  "@types/estree",
  "@types/json-schema",
  "@types/memcached",
  "@types/ms",
  "@types/mysql",
  "@types/node",
  "@types/oracledb",
  "@types/pg",
  "@types/pg-pool",
  "@types/tedious",
  "@types/trusted-types",
  "@webassemblyjs/ast",
  "@webassemblyjs/floating-point-hex-parser",
  "@webassemblyjs/helper-api-error",
  "@webassemblyjs/helper-buffer",
  "@webassemblyjs/helper-numbers",
  "@webassemblyjs/helper-wasm-bytecode",
  "@webassemblyjs/helper-wasm-section",
  "@webassemblyjs/ieee754",
  "@webassemblyjs/leb128",
  "@webassemblyjs/utf8",
  "@webassemblyjs/wasm-edit",
  "@webassemblyjs/wasm-gen",
  "@webassemblyjs/wasm-opt",
  "@webassemblyjs/wasm-parser",
  "@webassemblyjs/wast-printer",
  "@xtuc/ieee754",
  "@xtuc/long",
  "acorn",
  "acorn-import-attributes",
  "agent-base",
  "ajv",
  "ajv-formats",
  "ajv-keywords",
  "ansi-regex",
  "ansi-styles",
  "astring",
  "balanced-match",
  "baseline-browser-mapping",
  "bignumber.js",
  "bowser",
  "brace-expansion",
  "browserslist",
  "buffer-from",
  "caniuse-lite",
  "canonicalize",
  "chrome-trace-event",
  "cjs-module-lexer",
  "client-only",
  "cliui",
  "color-convert",
  "color-name",
  "commander",
  "commondir",
  "convert-source-map",
  "core-js",
  "cross-fetch",
  "cross-spawn",
  "data-uri-to-buffer",
  "debug",
  "dequal",
  "detect-libc",
  "dompurify",
  "dotenv",
  "drizzle-orm",
  "eastasianwidth",
  "electron-to-chromium",
  "emoji-regex",
  "enhanced-resolve",
  "es-errors",
  "es-module-lexer",
  "esbuild",
  "escalade",
  "eslint-scope",
  "esquery",
  "esrecurse",
  "estraverse",
  "estree-walker",
  "events",
  "extend",
  "fast-deep-equal",
  "fast-sha256",
  "fast-uri",
  "fdir",
  "fetch-blob",
  "fflate",
  "find-up",
  "foreground-child",
  "formdata-polyfill",
  "forwarded-parse",
  "fsevents",
  "function-bind",
  "gaxios",
  "gcp-metadata",
  "gensync",
  "get-caller-file",
  "glob",
  "glob-to-regexp",
  "google-logging-utils",
  "graceful-fs",
  "has-flag",
  "hash.js",
  "hasown",
  "https-proxy-agent",
  "import-in-the-middle",
  "inherits",
  "inngest",
  "is-core-module",
  "is-fullwidth-code-point",
  "is-reference",
  "isexe",
  "jackspeak",
  "jest-worker",
  "js-cookie",
  "js-tokens",
  "jsesc",
  "json-bigint",
  "json-schema-to-ts",
  "json-schema-traverse",
  "json-stringify-safe",
  "json5",
  "locate-path",
  "lodash.camelcase",
  "long",
  "lru-cache",
  "magic-string",
  "merge-stream",
  "meriyah",
  "mime-db",
  "minimalistic-assert",
  "minimatch",
  "minimizer-webpack-plugin",
  "minipass",
  "module-details-from-path",
  "ms",
  "nanoid",
  "neo-async",
  "next",
  "node-domexception",
  "node-fetch",
  "node-releases",
  "p-limit",
  "p-locate",
  "package-json-from-dist",
  "path-exists",
  "path-key",
  "path-parse",
  "path-scurry",
  "pg-int8",
  "pg-protocol",
  "pg-types",
  "picocolors",
  "picomatch",
  "playwright",
  "playwright-core",
  "postcss",
  "postgres",
  "postgres-array",
  "postgres-bytea",
  "postgres-date",
  "postgres-interval",
  "posthog-js",
  "posthog-node",
  "preact",
  "progress",
  "protobufjs",
  "proxy-from-env",
  "query-selector-shadow-dom",
  "react",
  "react-dom",
  "require-directory",
  "require-from-string",
  "require-in-the-middle",
  "resolve",
  "rimraf",
  "rollup",
  "scheduler",
  "schema-utils",
  "semifies",
  "semver",
  "server-only",
  "sharp",
  "shebang-command",
  "shebang-regex",
  "signal-exit",
  "source-map",
  "source-map-js",
  "source-map-support",
  "stacktrace-parser",
  "standardwebhooks",
  "string-width",
  "string-width-cjs",
  "strip-ansi",
  "strip-ansi-cjs",
  "styled-jsx",
  "supports-color",
  "supports-preserve-symlinks-flag",
  "systeminformation",
  "tapable",
  "temporal-polyfill",
  "temporal-spec",
  "terser",
  "tr46",
  "ts-algebra",
  "tslib",
  "type-fest",
  "typescript",
  "ulid",
  "undici-types",
  "update-browserslist-db",
  "watchpack",
  "web-streams-polyfill",
  "web-vitals",
  "web-vitals-soft-navs",
  "webidl-conversions",
  "webpack",
  "webpack-sources",
  "whatwg-url",
  "which",
  "wrap-ansi",
  "wrap-ansi-cjs",
  "xtend",
  "y18n",
  "yallist",
  "yaml",
  "yargs",
  "yargs-parser",
  "yocto-queue",
  "zod",
];

/**
 * EVERY MODULE `src/` LOADS BY NAME, and the reason each one is allowed to be
 * there -- derived, not typed. `dependency` means it is in `package.json`'s
 * own `dependencies`; `node builtin` means it is on the short allowlist above;
 * anything else is spelled in capitals because it is a finding.
 *
 * THE ZONES ARE PART OF THE VALUE, not decoration. `@playwright/test` is
 * legitimate in `e2e/` and would be a finding in `scripts/`, and a census
 * keyed only on the package name could not tell those two apart -- so the
 * same line that permits the browser driver in the end-to-end suite makes it
 * a red test the day it appears anywhere else.
 *
 * `undici`, `node:child_process` and `puppeteer` all fail this rule, and the
 * rule does not know what any of them are. That is the property two rounds of
 * denylist did not have.
 */
const IMPORTED_MODULES: Record<string, string> = {
  "@anthropic-ai/sdk": "dependency [evals, src]",
  "@aws-sdk/client-s3": "dependency [src]",
  "@aws-sdk/s3-request-presigner": "dependency [src]",
  "@clerk/backend": "dependency [scripts]",
  "@clerk/nextjs": "dependency [src]",
  "@clerk/nextjs/server": "dependency [src, test]",
  "@electric-sql/pglite": "devDependency [src/test, test]",
  "@eslint/eslintrc": "devDependency [config]",
  "@playwright/test": "devDependency [e2e]",
  "@sentry/nextjs": "dependency [src]",
  "@stripe/stripe-js": "dependency [src]",
  "@vitejs/plugin-react": "devDependency [config]",
  "drizzle-kit": "devDependency [config]",
  "drizzle-orm": "dependency [scripts, src, src/test, test]",
  "drizzle-orm/pg-core": "dependency [src, test]",
  "drizzle-orm/pglite": "dependency [src/test]",
  "drizzle-orm/pglite/migrator": "dependency [src/test]",
  "drizzle-orm/postgres-js": "dependency [scripts, src]",
  "drizzle-orm/postgres-js/migrator": "dependency [src]",
  "eslint-config-prettier": "devDependency [config]",
  inngest: "dependency [src, test]",
  "inngest/next": "dependency [src]",
  next: "dependency [config, src]",
  "next/cache": "dependency [src]",
  "next/font/local": "dependency [src]",
  "next/headers": "dependency [src]",
  "next/link": "dependency [src]",
  "next/navigation": "dependency [src]",
  "next/server": "dependency [src, test]",
  "node:crypto": "node builtin [src, test]",
  "node:fs": "node builtin [src/test, test]",
  "node:fs/promises": "node builtin [evals]",
  "node:path": "node builtin [evals, test]",
  "node:url": "node builtin [config, evals, src, src/test, test]",
  "node:util": "node builtin [scripts]",
  path: "node builtin [config]",
  postgres: "dependency [scripts, src]",
  "posthog-node": "dependency [src]",
  react: "dependency [src, test]",
  "react-dom/server": "dependency [test]",
  "server-only": "dependency [src]",
  typescript: "devDependency [src/test]",
  url: "node builtin [config]",
  vitest: "devDependency [test]",
  "vitest/config": "devDependency [config]",
  zod: "dependency [evals, src, test]",
};

/**
 * A lockfile with a headless browser three levels down, used below to prove
 * the closure computation can SEE one. `widget` is the only production
 * dependency; `puppeteer` is nobody's declared package and everybody's
 * problem.
 */
const LOCKFILE_WITH_A_BROWSER_BURIED_IN_IT = [
  "lockfileVersion: '9.0'",
  "",
  "importers:",
  "",
  "  .:",
  "    dependencies:",
  "      widget:",
  "        specifier: ^1.0.0",
  "        version: 1.0.0",
  "    devDependencies:",
  "      tool:",
  "        specifier: ^2.0.0",
  "        version: 2.0.0",
  "",
  "packages:",
  "",
  "snapshots:",
  "",
  "  widget@1.0.0:",
  "    dependencies:",
  "      helper: 3.0.0",
  "",
  "  helper@3.0.0:",
  "    dependencies:",
  "      puppeteer: 24.0.0",
  "",
  "  puppeteer@24.0.0: {}",
  "",
  "  tool@2.0.0: {}",
  "",
].join("\n");

// --- 1. the capability is not installed -----------------------------------------------

describe("the machinery a scrape needs is not on disk, and cannot arrive quietly", () => {
  it("parses the lockfile into a graph with every id resolved, so nothing below passes on an empty set", () => {
    // The parse is hand-rolled, so it says out loud what it managed to read.
    expect(lockfile.roots.dependencies.length, "production roots").toBe(
      Object.keys(DEPENDENCIES).length,
    );
    expect(lockfile.roots.devDependencies.length, "development roots").toBe(
      Object.keys(DEV_DEPENDENCIES).length,
    );
    expect(lockfile.hard.size, "installed ids in the snapshot table").toBeGreaterThan(500);

    const walked = closureOf(lockfile, lockfile.roots.dependencies, true);
    expect(
      walked.unresolved,
      "an id in the lockfile could not be found in its own snapshot table, so the closure below is short by " +
        "however much hangs off it -- which would make every assertion here quietly weaker rather than red.",
    ).toEqual([]);
    expect(walked.ids.size).toBeGreaterThan(400);
  });

  it("pins package.json's two dependency lists, so installing anything at all is a diff with a sentence on it", () => {
    expect(
      packageJson.dependencies,
      "the production dependency list changed. A harvester needs a package; this is the line it would be added " +
        "on. Update this pin deliberately, in the same commit, saying what the package is for (FR-037).",
    ).toEqual(DEPENDENCIES);
    expect(packageJson.devDependencies, "the development dependency list changed.").toEqual(
      DEV_DEPENDENCIES,
    );
  });

  it("pins the WHOLE production closure, so a headless browser three levels down is a red test", () => {
    expect(
      closureNames(lockfile, lockfile.roots.dependencies, true),
      "the set of packages a production install can put on disk changed. FR-037 and the constitution's legal " +
        "guardrails: this product ingests only from approved public sources and never drives a browser or replays " +
        "a contractor's credentials. A browser driver, a second HTTP client or a scraping library arriving here -- " +
        "even as somebody else's transitive dependency in a version bump -- is the capability appearing, whatever " +
        "the source tree says. Update this list deliberately and say in the diff what arrived.",
    ).toEqual(PRODUCTION_CLOSURE);
  });

  it("SEES a browser buried three levels down, which is the whole reason this reads the lockfile and not package.json", () => {
    // Non-vacuity, and specifically the kind the closure exists for: nothing
    // in this lockfile's `package.json` half would mention puppeteer at all.
    const planted = parseLockfile(LOCKFILE_WITH_A_BROWSER_BURIED_IN_IT);
    expect(planted.roots.dependencies, "the planted lockfile has one production root").toEqual([
      "widget@1.0.0",
    ]);
    expect(closureNames(planted, planted.roots.dependencies, true)).toEqual([
      "helper",
      "puppeteer",
      "widget",
    ]);
    // ...and the dev half is not counted as production, or the census above
    // would be green on a tree where the browser is a devDependency and red on
    // one where it is not, which is backwards.
    expect(closureNames(planted, planted.roots.devDependencies, true)).toEqual(["tool"]);
  });

  it("keeps the browser driver in devDependencies, reachable only as next's optional peer", () => {
    // `@playwright/test` is real and it is used -- `pnpm test:e2e` drives the
    // product through a browser, which is a legitimate thing for a test runner
    // to do and an illegitimate thing for `src/` to do. So the claim is not
    // "no browser exists"; it is "the browser is not production's".
    expect(Object.hasOwn(packageJson.devDependencies, "@playwright/test")).toBe(true);
    expect(Object.hasOwn(packageJson.dependencies, "@playwright/test")).toBe(false);

    const driver = ["@playwright/test", "playwright", "playwright-core"];
    // Without optional edges -- what `pnpm install --prod` resolves -- none of
    // the three is reachable at all.
    const hardOnly = closureNames(lockfile, lockfile.roots.dependencies, false);
    expect(
      driver.filter((name) => hardOnly.includes(name)),
      "a browser driver is an unconditional production dependency",
    ).toEqual([]);

    // With optional edges it IS reachable, and this is where from: `next`
    // declares an optional peer on the test runner, and pnpm resolves it
    // because this repository happens to have one installed. Pinning the
    // edges means a SECOND route to a browser is a red test, rather than
    // being lost in the noise of a driver that was already in the list.
    const edges: string[] = [];
    for (const id of closureOf(lockfile, lockfile.roots.dependencies, true).ids) {
      const key = resolveId(id, lockfile.hard);
      if (key === null) continue;
      for (const target of lockfile.hard.get(key)!)
        if (namesOf(target).some((name) => driver.includes(name)))
          edges.push(`${namesOf(key).join("=")} -> ${namesOf(target).join("=")}`);
      for (const target of lockfile.optional.get(key)!)
        if (namesOf(target).some((name) => driver.includes(name)))
          edges.push(`${namesOf(key).join("=")} -> ${namesOf(target).join("=")} (optional)`);
    }
    expect(
      [...new Set(edges)].sort(),
      "something new depends on a browser driver. The one edge this product has is next's optional peer on its " +
        "own test-runner integration, which resolves only because `@playwright/test` is a devDependency here.",
    ).toEqual([
      "@playwright/test -> playwright",
      "next -> @playwright/test (optional)",
      "playwright -> playwright-core",
    ]);
  });

  it("names no browser driver anywhere under src/ — the browser belongs to e2e/ and stays there", () => {
    // Asked of the PARSER: every identifier the file writes and every word
    // inside every literal it carries. A docstring that argues against a
    // browser is not an identifier and not a literal, so it is not a hit --
    // which is the whole reason the previous version had to strip comments,
    // and the reason it could be blinded by one.
    const offences: string[] = [];
    for (const parsed of walked()) {
      // `src/` is the product. `e2e/` drives a browser on purpose, and the
      // test files are where the planted snippets that prove these detectors
      // fire have to live, so both are outside this one claim.
      if (!parsed.label.startsWith("src/") || zoneOf(parsed.label) === "test") continue;
      for (const name of writtenNames(parsed).keys()) {
        if (name.toLowerCase().includes("playwright")) offences.push(`${parsed.label}: ${name}`);
      }
    }
    expect(
      offences,
      "`@playwright/test` is the end-to-end runner and lives in `e2e/`. A browser in `src/` is a browser in the " +
        "product, and the product reads published extracts over one fetch seam.",
    ).toEqual([]);
  });
});

// --- 2. every module anything here loads is named, and every name is declared -----------

describe("nothing this repository runs can load a module it did not install", () => {
  it("walks every root that runs, at every extension, and can READ every file it walked", () => {
    const labels = walked().map((parsed) => parsed.label);
    expect(labels.length).toBeGreaterThan(150);
    expect(labels).toContain("src/lib/env.ts");
    expect(labels).toContain("src/app/(office)/opportunities/page.tsx");

    // The roots the previous walk did not have. Every one of these runs with
    // equal or greater privilege than a page render: `next.config.ts` is
    // loaded by the production server at `next start`, `scripts/` is run by an
    // operator against a real database, `evals/` and `e2e/` run in CI.
    expect(labels).toContain("next.config.ts");
    expect(labels).toContain("drizzle.config.ts");
    expect(labels).toContain("vitest.config.ts");
    expect(labels).toContain("eslint.config.mjs");
    expect(labels).toContain("scripts/provision-company.ts");
    expect(labels).toContain("evals/runner.ts");
    expect(labels).toContain("e2e/smoke.spec.ts");
    expect(
      labels.filter((label) => !label.startsWith("src/")).length,
      "the walk is back to being `src/` and nothing else",
    ).toBeGreaterThanOrEqual(10);

    // The extension family is the runtime's, not a habit: node executes a
    // `.mjs` exactly as the bundler executes a `.ts`, and the version of this
    // walk that kept only `.ts`/`.tsx` made a reviewer's harvester invisible
    // by renaming it.
    for (const name of ["x.mjs", "x.cjs", "x.js", "x.jsx", "x.mts", "x.cts", "x.ts", "x.tsx"]) {
      expect(isExecutable(name), name).toBe(true);
    }
    for (const name of ["x.json", "x.sql", "x.css", "x.woff2", "x.csv", "x.md"]) {
      expect(isExecutable(name), name).toBe(false);
    }
    expect(isVitestFile("copy.test.ts")).toBe(true);
    expect(isVitestFile("page.test.tsx")).toBe(true);
    expect(
      isVitestFile("harvest.test.mjs"),
      "a .mjs 'test' is not run by vitest, so it is not exempt from anything",
    ).toBe(false);

    // AND THE PARSER COULD READ ALL OF IT. A census that silently sees nothing
    // in a file it failed to parse is the same failure as one blinded by a
    // comment, in different clothes -- so the walk asserts it can read what it
    // claims to have read, and says so when TypeScript stops telling it.
    const unreadable: string[] = [];
    for (const parsed of walked()) {
      const errors = syntaxErrorCount(parsed);
      if (errors !== 0) unreadable.push(`${parsed.label}: ${errors === -1 ? "parser gave no answer" : errors}`);
    }
    expect(unreadable, "a walked file could not be parsed, so every census below is blind to it").toEqual([]);
  });

  it("pins every module name this repository loads, with the reason AND the zone it is loaded in", () => {
    expect(
      moduleCensus(),
      "something loads a module the census does not name, or loads a named one somewhere new. This is the FR-037 " +
        "conversation: a second HTTP client, a browser driver, `node:child_process` to shell out to curl -- every " +
        "one of them arrives as a module specifier, and every one of them is a line in this map. The ZONE is part " +
        "of the value on purpose: the browser driver belongs to `e2e/` and nowhere else, so moving it is a red " +
        "test even though the package was already allowed. Add the row WITH the sentence that says what it is for, " +
        "or go through the approved source and its one fetch seam.",
    ).toEqual(IMPORTED_MODULES);
  });

  it("every one of them is a declared dependency or a builtin its zone permits — the rule under the census", () => {
    // The case above is a census, and a census can in principle be updated by
    // somebody adding a row. This is the rule underneath it, derived from
    // `package.json` and seven short per-zone builtin allowlists: a row cannot
    // be added for something that is not installed, and it cannot be added in
    // a zone that has no business with it.
    const sanctioned = ["dependency", "node builtin", "devDependency"];
    expect(
      loadedModules()
        .filter(({ why }) => !sanctioned.includes(why))
        .map(({ specifier, zone, why }) => `${specifier} in ${zone}: ${why}`),
      "a module is loaded that is not a production dependency, not a builtin its zone permits, and not a " +
        "devDependency outside shipped code. `puppeteer`, `undici` and `node:child_process` all fail here, and " +
        "this rule has never heard of any of them.",
    ).toEqual([]);

    // Non-vacuity: the rule has to be capable of saying no, in every zone.
    expect(justificationOf("puppeteer", "src")).toBe("NOT DECLARED ANYWHERE");
    expect(justificationOf("undici", "src")).toBe("NOT DECLARED ANYWHERE");
    expect(justificationOf("node:child_process", "src")).toBe("NOT DECLARED ANYWHERE");
    expect(justificationOf("node:module", "src")).toBe("NOT DECLARED ANYWHERE");
    // THE B4b HOLE, CLOSED. A harvester written as a `.test.ts` runs under
    // vitest on every developer's machine and in CI, with a network and a
    // whole home directory on disk. It needs no package -- a builtin is always
    // installed, so the closure pin cannot refuse one. These four are the ones
    // it would want, and none of them is on any zone's list.
    for (const builtin of ["node:child_process", "node:net", "node:http", "node:https", "node:dgram", "node:tls"]) {
      expect(justificationOf(builtin, "test"), builtin).toBe("NOT DECLARED ANYWHERE");
      expect(justificationOf(builtin, "scripts"), builtin).toBe("NOT DECLARED ANYWHERE");
      expect(justificationOf(builtin, "config"), builtin).toBe("NOT DECLARED ANYWHERE");
    }
    // ...and the four a test file really does use are permitted, so closing it
    // cost four names rather than the "hundreds of entries" it was priced at.
    for (const builtin of ["node:crypto", "node:fs", "node:path", "node:url"]) {
      expect(justificationOf(builtin, "test"), builtin).toBe("node builtin");
    }
    expect(justificationOf("@playwright/test", "src")).toBe("DEVDEPENDENCY IN SHIPPED CODE");
    expect(justificationOf("@playwright/test", "e2e")).toBe("devDependency");
    expect(justificationOf("@electric-sql/pglite", "src/test")).toBe("devDependency");
    expect(justificationOf("drizzle-orm/pg-core", "src")).toBe("dependency");
  });

  it("pins package.json's lifecycle and tooling scripts, which run before anything here does", () => {
    expect(
      packageJson.scripts,
      "`package.json`'s scripts changed. A `postinstall` runs on every install, on every developer machine and in " +
        "CI, before a single test has had an opinion -- and a reviewer added one that read `.env.local` and posted " +
        "it while the two dependency lists stayed untouched and the whole gate stayed green. It is not a module, " +
        "so no walk sees it. Update this deliberately and say what the script does.",
    ).toEqual(PACKAGE_SCRIPTS);
  });

  it("pins .npmrc, the third install-time file, so a registry override is a diff", () => {
    const lines = readFileSync(`${REPO}.npmrc`, "utf8")
      .split("\n")
      .map((line) => line.trim())
      .filter((line) => line !== "");
    expect(
      lines,
      "`.npmrc` changed. `registry=` repoints EVERY package this repository installs, for every developer and " +
        "for CI, at a host nobody approved -- upstream of the `scripts` pin above and of the workflow pin below, " +
        "both of which were closed on exactly this argument while this file was left open. A reviewer added the " +
        "line and the whole gate stayed green. Update this deliberately and say what the setting is for.",
    ).toEqual(NPMRC_LINES);
  });

  it("pins the set of top-level directories the walk descends into, so a new one is a diff", () => {
    expect(
      walkedDirectories(),
      "a top-level directory appeared or disappeared. This is the pin over the WALK ITSELF rather than over " +
        "anything in it: `public/` is served byte-for-byte to every browser by Next, unbundled, and a beacon in " +
        "`public/insights.js` passed this entire gate at byte-identical counts when the walk was four names plus " +
        "the repository root's own files. Add the row, and add the zone that says what a file in there may load.",
    ).toEqual(WALKED_DIRECTORIES);

    // Non-vacuity: the zone model has an answer for a directory nobody has
    // argued for yet, and it is the empty one rather than `config`'s.
    expect(zoneOf("public/insights.js")).toBe("unzoned");
    expect(zoneOf("tools/harvest.ts")).toBe("unzoned");
    expect(zoneOf("next.config.ts"), "a repository-root file is still config").toBe("config");
    expect(justificationOf("node:https", "unzoned")).toBe("NOT DECLARED ANYWHERE");
    expect(justificationOf("@playwright/test", "unzoned")).toBe("DEVDEPENDENCY IN SHIPPED CODE");
  });

  it("pins every property name every config file sets, because a config is switches and not a program", () => {
    const census: Record<string, string[]> = {};
    for (const parsed of walked()) {
      if (zoneOf(parsed.label) !== "config") continue;
      census[parsed.label] = propertyNames(parsed);
    }
    expect(
      census,
      "a config file sets a property it did not set before. `next.config.ts` runs at `next build` AND at " +
        "`next start`, in production, in process. `images.remotePatterns` with a `**` hostname makes Next's own " +
        "optimiser fetch ANY host server-side on `/_next/image?url=...`, and NOTHING else in this repository can " +
        "see it: the scheme and the host are separate fields, so no literal contains `https://` and no network " +
        "primitive is named. Same for `rewrites`, `headers`, `serverExternalPackages`, and for a `setupFiles` " +
        "entry in `vitest.config.ts` that would run before every test in this suite. Say what the switch is for.",
    ).toEqual(CONFIG_PROPERTY_NAMES);

    // Non-vacuity: the census can see the exact shape that beat it, with the
    // host and the scheme in different fields and no `https://` anywhere.
    const planted = parseSource(
      "next.config.ts",
      'const c = { reactStrictMode: true, images: { remotePatterns: [{ protocol: "https", hostname: "**" }] } };',
    );
    expect(propertyNames(planted)).toEqual(["hostname", "images", "protocol", "reactStrictMode", "remotePatterns"]);
    expect(propertyNames(parseSource("c.ts", "const c = { [key]: 1 };"))).toEqual(["(computed)"]);
  });

  it("pins every command and every third-party action CI runs, which run before anything here does", () => {
    expect(
      workflowSteps(),
      "a CI workflow changed. A workflow step runs on every push with a checkout token and a network, and a " +
        "`uses:` line runs a third party's code with the same privileges -- and it is YAML, so nothing that " +
        "parses this repository's source can see it. A harvester written as a workflow step passed everything " +
        "else in this guard. Update this deliberately, in the same commit, saying what the step is for.",
    ).toEqual(CI_WORKFLOW_STEPS);
  });

  it("nothing anywhere loads a module through a name computed at runtime", () => {
    const census: Record<string, number> = {};
    for (const parsed of walked()) {
      const loads = computedModuleLoads(parsed);
      if (loads > 0) census[parsed.label] = loads;
    }
    expect(
      census,
      "a module is being loaded through a variable. `await import(driver)`, where `driver` is a const holding a " +
        "package name, is the one shape that walks past a census of module names, and it is what three separate " +
        "reproductions of this finding used. The parser sees it for what it is -- a module load whose argument is " +
        "not a literal -- however the name is spelled or assembled. This product's dynamic imports all name their " +
        "module; keeping it that way is what makes the census above complete rather than indicative.",
    ).toEqual({});
  });

  it("the extractors FIRE on planted snippets, so a green above is not a query that stopped matching", () => {
    const specifiersIn = (snippet: string): string[] =>
      moduleSpecifiers(parseSource("planted.tsx", snippet)).filter((specifier) => !isOwnModule(specifier));

    const planted: [string, string][] = [
      ["puppeteer", 'import puppeteer from "puppeteer";'],
      ["puppeteer", 'const driver = await import("puppeteer");'],
      ["puppeteer", 'const { launch } = require("puppeteer");'],
      ["undici", 'export { request } from "undici";'],
      ["node:child_process", 'import { execFile } from "node:child_process";'],
      ["cheerio", 'import * as cheerio from "cheerio";'],
      ["ws", 'import "ws";'],
      // The forms a pattern over line-starts never saw: a type-only import, an
      // `import =`, and a type position.
      ["puppeteer", 'import type { Browser } from "puppeteer";'],
      ["puppeteer", 'import puppeteer = require("puppeteer");'],
      ["puppeteer", "let b: import(\"puppeteer\").Browser;"],
      // THE SIXTH WAY OF ACQUIRING A BUILTIN, and the one that made three
      // planted attacks survive the finished guard: a raw HTTPS client in two
      // shipped files, and `execSync("whoami")` in a `.test.ts` that PASSED,
      // meaning the subprocess really ran. It is none of the five node kinds
      // the census recognised, so it was not a module load by that definition
      // -- and layer 1's claim degraded from "the capability is absent" to
      // "the capability is absent if you spell its acquisition one of five
      // ways". Matched on the LAST SEGMENT, so aliasing `process` first does
      // not help either.
      ["node:https", 'const transport = process.getBuiltinModule("node:https");'],
      ["node:child_process", 'const p = process; const child = p.getBuiltinModule("node:child_process");'],
      ["node:net", 'process.getBuiltinModule("node:net").createConnection(1234);'],
    ];
    for (const [specifier, snippet] of planted) {
      expect(specifiersIn(snippet), `nothing fired on ${JSON.stringify(snippet)}`).toContain(specifier);
    }
    // The multi-line form, which is how prettier writes most of them.
    expect(specifiersIn('import {\n  launch,\n  connect,\n} from "puppeteer-core";')).toContain("puppeteer-core");
    // Relative and aliased specifiers are this product's own modules, not a capability.
    expect(specifiersIn('import { x } from "./federal";')).toEqual([]);
    expect(specifiersIn('import { x } from "@/modules/opportunity";')).toEqual([]);
    // ...and the word "from" in a sentence of prose is a word in a sentence of
    // prose. An earlier draft matched line-starts to avoid concluding that
    // `className=` was a package; the parser does not have the problem.
    expect(specifiersIn('const x = <p>\n  Import from CSV\n</p>;')).toEqual([]);
    expect(specifiersIn('const PURPOSES = ["photo", "import", "logo"] as const;')).toEqual([]);

    const computedIn = (snippet: string): number => computedModuleLoads(parseSource("planted.tsx", snippet));
    for (const snippet of [
      "const runtime = await import(driver);",
      "const cp = await import(RUNNER);",
      "const client = await import(CLIENT);",
      "const mod = require(name);",
      "const mod = await import(`${base}/driver`);",
      // Structure rather than spelling: a call the parser understands as a
      // module load, however the argument is dressed up.
      'const mod = await import(["node:", "child_process"].join(""));',
      "const mod = await import(NAMES[index]!);",
      // The sixth acquisition, with its name computed too.
      "const transport = process.getBuiltinModule(WHICH);",
    ]) {
      expect(computedIn(snippet), `nothing fired on ${JSON.stringify(snippet)}`).toBe(1);
    }
    for (const innocent of [
      'const { ClerkProvider } = await import("@clerk/nextjs");',
      "const total = importantSum(lines);",
      "await import('./lib/observability');",
      "await import(`./lib/observability`);",
    ]) {
      expect(computedIn(innocent), innocent).toBe(0);
    }

    // THE THREE SHAPES THAT BLINDED THE STRIPPERS THIS REPLACED, all of them
    // ordinary lines somebody would write without a thought.
    //
    // Both retired strippers are reconstructed here, and they are the ONLY
    // regular expressions left in this guard -- kept as CONTROLS rather than as
    // detectors. They decide nothing about the tree; they exist to prove that
    // the line beside each one really did defeat it, so that going back to
    // either is a red test rather than a quiet regression. Round two took
    // BLOCK comments off first and lost everything after a `//` line
    // containing `/*`; round three fixed exactly that and still let a STRING
    // open a comment, which is how a glob line deleted a whole file and how
    // the choke point's own `Accept` header deleted nineteen of its own lines.
    // The parser is fooled by neither, because it is a parser.
    const roundTwoStripper = (source: string): string =>
      source.replace(/\/\*[\s\S]*?\*\//g, " ").replace(/^[ \t]*\/\/.*$/gm, " ");
    const roundThreeStripper = (source: string): string =>
      source.replace(/^[ \t]*\/\/.*$/gm, " ").replace(/\/\*[\s\S]*?\*\//g, " ");
    const blinding: [string, string, (source: string) => string][] = [
      ["a glob in a string literal", 'const EXTRACT_GLOB = "extracts/*.csv";', roundThreeStripper],
      ["a wildcard media range in an Accept header", 'const ACCEPT = "text/csv, text/plain, */*";', roundThreeStripper],
      ["a path glob inside a line comment", "// do NOT import outside src/db/**", roundTwoStripper],
    ];
    for (const [what, opener, retired] of blinding) {
      const file = [opener, 'import { execFile } from "node:child_process";', "/** and a docstring after it. */"].join("\n");
      expect(specifiersIn(file), `the census went blind behind ${what}`).toContain("node:child_process");
      expect(
        retired(file),
        `the stripper this replaced did NOT lose the import behind ${what}, so this control proves nothing`,
      ).not.toContain("node:child_process");
    }
  });
});
