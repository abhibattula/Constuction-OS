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
 */
import { readdirSync, readFileSync, statSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const REPO = fileURLToPath(new URL("../../../", import.meta.url));
const SRC = fileURLToPath(new URL("../../", import.meta.url));

interface PackageJson {
  dependencies: Record<string, string>;
  devDependencies: Record<string, string>;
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

// --- what `src/` actually loads --------------------------------------------------------

/**
 * EVERY file under `src/`, whatever it is called.
 *
 * The previous version of this walk kept only `/\.tsx?$/`, and the reviewer's
 * harvester -- the same bytes the guard was written to catch -- became
 * invisible by being saved as `.mjs`. The extension is not a property of the
 * code; it is a property of the file name, and a file name is not a guard.
 */
function allFiles(dir: string, acc: string[] = []): string[] {
  for (const entry of readdirSync(dir)) {
    const full = `${dir}${entry}`;
    if (statSync(full).isDirectory()) {
      allFiles(`${full}/`, acc);
      continue;
    }
    acc.push(full);
  }
  return acc;
}

/** Anything a JavaScript runtime will execute. Finite, and closed by the runtime rather than by imagination. */
const EXECUTABLE = /\.[cm]?[jt]sx?$/;
/** What vitest actually runs (see the include glob in `vitest.config.ts`) -- and therefore all that is exempt. */
const VITEST_RUNS = /\.test\.tsx?$/;

function labelled(): { label: string; source: string }[] {
  return allFiles(SRC)
    .map((full) => ({ label: full.slice(SRC.length).replaceAll("\\", "/"), full }))
    .filter(({ label }) => EXECUTABLE.test(label) && !VITEST_RUNS.test(label))
    .map(({ label, full }) => ({ label, source: readFileSync(full, "utf8") }))
    .sort((a, b) => a.label.localeCompare(b.label));
}

/**
 * The code with its reasoning taken out: half these files argue in prose for
 * the rules enforced here.
 *
 * LINE COMMENTS COME OFF FIRST. Doing it the other way round treats the `/*`
 * inside a `//` comment as an opening delimiter and loses everything up to the
 * next closing one -- which is not hypothetical: `src/db/client.ts`'s header
 * sentence "do NOT import outside src/db/**" hid its own six imports from this
 * census.
 */
function withoutComments(source: string): string {
  return source.replace(/^[ \t]*\/\/.*$/gm, " ").replace(/\/\*[\s\S]*?\*\//g, " ");
}

/**
 * Every module specifier written as a literal, in every form that loads one.
 *
 * Anchored to the start of a line for the statement forms, because an
 * unanchored `\bfrom\s*["']` reads the word "from" out of a sentence of prose
 * and the quote off the next line of markup.
 */
const SPECIFIER_FORMS: RegExp[] = [
  /^[ \t]*(?:import|export)\b[^\n]*?\bfrom[ \t]*["']([^"'\n]+)["']/gm,
  /^[ \t]*\}[^\n]*?\bfrom[ \t]*["']([^"'\n]+)["']/gm,
  /^[ \t]*import[ \t]*["']([^"'\n]+)["'][ \t]*;?[ \t]*$/gm,
  /\b(?:import|require)[ \t]*\([ \t]*["']([^"'\n]+)["']/g,
];

/**
 * A module loaded through anything that is not a literal.
 *
 * `await import(driver)` where `driver` is a `const` holding "puppeteer" is
 * the single indirection that defeats a census of specifiers, and it is what
 * three of the reviewer's seven harvesters used. This product has six dynamic
 * imports and every one of them names its module, so the honest rule is not
 * "no dynamic import" -- it is "nothing is loaded through a name computed at
 * runtime", which is also what makes the census above complete.
 */
const LOADED_THROUGH_A_VARIABLE = /\b(?:import|require)\s*\(\s*(?!["')])/g;

function specifiersIn(source: string): string[] {
  const found: string[] = [];
  const code = withoutComments(source);
  for (const form of SPECIFIER_FORMS) {
    for (const match of code.matchAll(form)) {
      const specifier = match[1]!;
      if (specifier.startsWith(".") || specifier.startsWith("/") || specifier.startsWith("@/"))
        continue;
      found.push(specifier);
    }
  }
  return found;
}

/** `drizzle-orm/pg-core` -> `drizzle-orm`; `@aws-sdk/client-s3/x` -> `@aws-sdk/client-s3`. */
function packageNameOf(specifier: string): string {
  const parts = specifier.split("/");
  return specifier.startsWith("@") ? parts.slice(0, 2).join("/") : parts[0]!;
}

/**
 * The node builtins this product is permitted to load. An ALLOWLIST, and a
 * short one on purpose: `node:child_process` is how you shell out to `curl`,
 * `node:http` is a second HTTP client, `node:module` is `createRequire` and a
 * way back to any package on disk. None of them is denied by name anywhere --
 * they are simply not on this list, which is the difference between a rule and
 * a list of things somebody thought of.
 */
const PERMITTED_NODE_BUILTINS = ["node:crypto", "node:url"];

/**
 * Where a devDependency may be loaded from. `src/test/` is scaffolding that
 * only ever runs under vitest -- `test/db.ts` boots pglite -- and it is one
 * directory, named, rather than a general permission.
 */
const TEST_SCAFFOLDING = "test/";

/** Why each specifier is allowed to be there. DERIVED -- nothing here is a name somebody typed. */
function justificationOf(specifier: string, label: string): string {
  if (PERMITTED_NODE_BUILTINS.includes(specifier)) return "node builtin";
  const name = packageNameOf(specifier);
  if (Object.hasOwn(packageJson.dependencies, name)) return "dependency";
  if (Object.hasOwn(packageJson.devDependencies, name)) {
    return label.startsWith(TEST_SCAFFOLDING)
      ? "devDependency, test scaffolding"
      : "DEVDEPENDENCY IN SHIPPED CODE";
  }
  return "NOT DECLARED ANYWHERE";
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
 * `undici`, `node:child_process` and `puppeteer` all fail this rule, and the
 * rule does not know what any of them are. That is the property two rounds of
 * denylist did not have.
 */
const IMPORTED_MODULES: Record<string, string> = {
  "@anthropic-ai/sdk": "dependency",
  "@aws-sdk/client-s3": "dependency",
  "@aws-sdk/s3-request-presigner": "dependency",
  "@clerk/nextjs": "dependency",
  "@clerk/nextjs/server": "dependency",
  "@electric-sql/pglite": "devDependency, test scaffolding",
  "@sentry/nextjs": "dependency",
  "@stripe/stripe-js": "dependency",
  "drizzle-orm": "dependency",
  "drizzle-orm/pg-core": "dependency",
  "drizzle-orm/pglite": "dependency",
  "drizzle-orm/pglite/migrator": "dependency",
  "drizzle-orm/postgres-js": "dependency",
  "drizzle-orm/postgres-js/migrator": "dependency",
  inngest: "dependency",
  "inngest/next": "dependency",
  next: "dependency",
  "next/cache": "dependency",
  "next/font/local": "dependency",
  "next/headers": "dependency",
  "next/link": "dependency",
  "next/navigation": "dependency",
  "next/server": "dependency",
  "node:crypto": "node builtin",
  "node:url": "node builtin",
  postgres: "dependency",
  "posthog-node": "dependency",
  react: "dependency",
  "server-only": "dependency",
  zod: "dependency",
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
    const offences: string[] = [];
    for (const { label, source } of labelled()) {
      if (/\bplaywright\b/i.test(withoutComments(source))) offences.push(label);
    }
    expect(
      offences,
      "`@playwright/test` is the end-to-end runner and lives in `e2e/`. A browser in `src/` is a browser in the " +
        "product, and the product reads published extracts over one fetch seam.",
    ).toEqual([]);
  });
});

// --- 2. every module `src/` loads is named, and every name is declared -----------------

describe("nothing in src/ can load a module this product did not install", () => {
  it("walks executable files of every extension, so a harvester does not become invisible by being renamed", () => {
    const labels = labelled().map((file) => file.label);
    expect(labels.length).toBeGreaterThan(150);
    expect(labels).toContain("lib/env.ts");
    expect(labels).toContain("app/(office)/opportunities/page.tsx");
    // The extension family is the runtime's, not a habit: a `.mjs` file is
    // executed by node exactly as a `.ts` file is by the bundler, and the
    // previous version of this walk kept only `.ts`/`.tsx` -- which made the
    // reviewer's harvester invisible by renaming it.
    for (const name of ["x.mjs", "x.cjs", "x.js", "x.jsx", "x.mts", "x.cts", "x.ts", "x.tsx"]) {
      expect(EXECUTABLE.test(name), name).toBe(true);
    }
    for (const name of ["x.json", "x.sql", "x.css", "x.woff2", "x.csv", "x.md"]) {
      expect(EXECUTABLE.test(name), name).toBe(false);
    }
    // ...and only what vitest actually runs is exempt, so `harvest.test.mjs`
    // -- which vitest would not run either -- is still walked.
    expect(VITEST_RUNS.test("copy.test.ts")).toBe(true);
    expect(VITEST_RUNS.test("page.test.tsx")).toBe(true);
    expect(
      VITEST_RUNS.test("harvest.test.mjs"),
      "a .mjs 'test' is not run by vitest, so it is not exempt",
    ).toBe(false);
  });

  it("pins every module name src/ loads, together with the reason it is allowed to be loaded", () => {
    const census: Record<string, string> = {};
    for (const { label, source } of labelled()) {
      for (const specifier of specifiersIn(source)) {
        const why = justificationOf(specifier, label);
        const already = census[specifier];
        census[specifier] = already !== undefined && already !== why ? `${already} + ${why}` : why;
      }
    }
    expect(
      census,
      "src/ loads a module the census does not name. This is the FR-037 conversation: a second HTTP client, a " +
        "browser driver, `node:child_process` to shell out to curl -- every one of them arrives as a module " +
        "specifier, and every one of them is a line in this map. Add it WITH the sentence that says what it is " +
        "for, or go through the approved source and its one fetch seam.",
    ).toEqual(IMPORTED_MODULES);
  });

  it("every one of them is a declared dependency or a permitted builtin — the rule under the census", () => {
    // The case above is a census, and a census can in principle be updated by
    // somebody adding a row. This is the rule underneath it, derived from
    // `package.json` and a two-name builtin allowlist: a row cannot be added
    // for something that is not installed.
    const sanctioned = ["dependency", "node builtin", "devDependency, test scaffolding"];
    expect(
      Object.entries(IMPORTED_MODULES).filter(([, why]) => !sanctioned.includes(why)),
      "a module is loaded that is not a production dependency, not a permitted node builtin, and not vitest " +
        "scaffolding under `src/test/`. `puppeteer`, `undici` and `node:child_process` all fail here, and this " +
        "rule has never heard of any of them.",
    ).toEqual([]);
    // Non-vacuity: the rule has to be capable of saying no.
    expect(justificationOf("puppeteer", "lib/harvest.ts")).toBe("NOT DECLARED ANYWHERE");
    expect(justificationOf("undici", "lib/harvest.ts")).toBe("NOT DECLARED ANYWHERE");
    expect(justificationOf("node:child_process", "lib/harvest.ts")).toBe("NOT DECLARED ANYWHERE");
    expect(justificationOf("node:module", "lib/harvest.ts")).toBe("NOT DECLARED ANYWHERE");
    expect(justificationOf("@playwright/test", "lib/harvest.ts")).toBe(
      "DEVDEPENDENCY IN SHIPPED CODE",
    );
    expect(justificationOf("@electric-sql/pglite", "test/db.ts")).toBe(
      "devDependency, test scaffolding",
    );
    expect(justificationOf("drizzle-orm/pg-core", "db/schema/opportunity.ts")).toBe("dependency");
  });

  it("nothing in src/ loads a module through a name computed at runtime", () => {
    const census: Record<string, number> = {};
    for (const { label, source } of labelled()) {
      const matches = withoutComments(source).match(LOADED_THROUGH_A_VARIABLE);
      if (matches) census[label] = matches.length;
    }
    expect(
      census,
      "a module is being loaded through a variable. `await import(driver)`, where `driver` is a const holding a " +
        "package name, is the one shape that walks past a census of module names, and it is what three separate " +
        "reproductions of this finding used. This product's dynamic imports all name their module; keeping it " +
        "that way is what makes the census above complete rather than indicative.",
    ).toEqual({});
  });

  it("the extractors FIRE on planted snippets, so a green above is not a regex that stopped matching", () => {
    const planted: [string, string][] = [
      ["puppeteer", 'import puppeteer from "puppeteer";'],
      ["puppeteer", 'const driver = await import("puppeteer");'],
      ["puppeteer", 'const { launch } = require("puppeteer");'],
      ["undici", 'export { request } from "undici";'],
      ["node:child_process", 'import { execFile } from "node:child_process";'],
      ["cheerio", 'import * as cheerio from "cheerio";'],
      ["ws", 'import "ws";'],
    ];
    for (const [specifier, snippet] of planted) {
      expect(specifiersIn(snippet), `nothing fired on ${JSON.stringify(snippet)}`).toContain(
        specifier,
      );
    }
    // The multi-line form, which is how prettier writes most of them.
    expect(specifiersIn('import {\n  launch,\n  connect,\n} from "puppeteer-core";')).toContain(
      "puppeteer-core",
    );
    // Relative and aliased specifiers are this product's own modules, not a capability.
    expect(specifiersIn('import { x } from "./federal";')).toEqual([]);
    expect(specifiersIn('import { x } from "@/modules/opportunity";')).toEqual([]);
    // ...and the word "from" in a sentence of prose does not read the quote off
    // the next line of markup, which is how an earlier draft of this concluded
    // that `className=` was a package.
    expect(specifiersIn('<p>\n  Import from CSV\n</p>\n<div className="x" />')).toEqual([]);
    expect(specifiersIn('const PURPOSES = ["photo", "import", "logo"] as const;')).toEqual([]);

    for (const snippet of [
      "const runtime = await import(driver);",
      "const cp = await import(RUNNER);",
      "const client = await import(CLIENT);",
      "const mod = require(name);",
      "const mod = await import(`${base}/driver`);",
    ]) {
      expect(
        snippet.match(LOADED_THROUGH_A_VARIABLE),
        `nothing fired on ${JSON.stringify(snippet)}`,
      ).toHaveLength(1);
    }
    for (const innocent of [
      'const { ClerkProvider } = await import("@clerk/nextjs");',
      "const total = importantSum(lines);",
      "await import('./lib/observability');",
    ]) {
      expect(innocent.match(LOADED_THROUGH_A_VARIABLE), innocent).toBeNull();
    }

    // ...and a `//` line containing `/*` does not blind the extractor. Found
    // in this repository: `src/db/client.ts`'s header sentence "do NOT import
    // outside src/db/**" opened a comment that ran to the next docstring, and
    // its own six imports were invisible to this census.
    const hidden = ['// do NOT import outside src/db/**', 'import puppeteer from "puppeteer";', "/** later. */"].join(
      "\n",
    );
    expect(specifiersIn(hidden), "the census went blind behind a line comment").toContain("puppeteer");
    expect(
      hidden.replace(/\/\*[\s\S]*?\*\//g, " ").replace(/^[ \t]*\/\/.*$/gm, " "),
      "the order this replaced: the import between the two delimiters disappears",
    ).not.toContain("puppeteer");
  });
});
