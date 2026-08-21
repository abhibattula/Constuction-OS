/**
 * T056 / SC-012 / FR-029a — "A bid package carries no share link, requests no
 * signature and collects no payment, verified by inspection of EVERY bid
 * package surface."
 *
 * STRUCTURAL, NOT A STRING SEARCH ON ONE FILE. Every subject in this file is
 * DERIVED rather than listed:
 *
 *   - the module's public surface comes from the namespace of EVERY FILE IN
 *     THE DIRECTORY, so an export added tomorrow is inspected tomorrow
 *     wherever it is added. It used to come from two hard-coded namespace
 *     imports, `index.ts` and `compliance.ts`, which is not the same
 *     property: a new `src/modules/bidding/share.ts` exporting
 *     `generateBidShareToken` passed this whole suite (G1 review, H2 /
 *     mutation RG02). The sentence above was true of the file walk and false
 *     of the detectors that mattered;
 *   - the module's files come from the directory, so a file nobody mentions
 *     is inspected the day it is written — and the same walk now covers the
 *     `src/app/**\/bids/**` surface where a "Share this bid" link or a
 *     "Collect deposit" button would actually appear, so the guard exists
 *     BEFORE group G2 writes those pages rather than after (SC-012's words
 *     are "every bid package surface");
 *   - the tables come from `pg_catalog` by foreign-key reachability from
 *     `bid_package`, so a fifth bidding table is inspected without anyone
 *     adding it to a list. That is the same reasoning `rls-coverage.test.ts`
 *     and the export coverage invariant are built on, and the reason
 *     migration 0044 chose an index over a test that enumerates its subjects.
 *
 * AND IT PROVES IT CAN FAIL. Each detector is also run against the
 * RESIDENTIAL proposal surface, which genuinely carries a share token, a
 * signature request and a payment schedule. If a detector ever stops firing
 * there, it has stopped working, and this file goes red for that reason
 * rather than passing vacuously on the bidding side.
 *
 * WHY THIS IS WORTH A TEST AT ALL. A bid package and a proposal are both
 * "the priced document you send someone", and the pull towards reusing the
 * proposal's machinery is constant. But a general contractor does not click a
 * link and e-sign; they take the number into a bid tab against three
 * competitors, and the subcontract comes back from their lawyers. A share
 * link on a bid is an invitation to a GC to forward the sub's pricing; a
 * deposit request is a money-transmission surface on a document nobody agreed
 * to pay against.
 */
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createTestDb, type TestDb } from "@/test/db";

let testDb: TestDb;

beforeAll(async () => {
  testDb = await createTestDb();
});

afterAll(async () => {
  await testDb.close();
});

/**
 * The three affordances FR-029a forbids, each as a named detector so a
 * failure says WHICH one appeared rather than "a regex matched".
 *
 * Deliberately not a bare `/sign/`: "assign" is an ordinary word in an
 * ordering routine and a detector that cries wolf gets deleted. Each pattern
 * names the thing itself.
 */
const FORBIDDEN_AFFORDANCES: { affordance: string; pattern: RegExp }[] = [
  { affordance: "public share link / share token", pattern: /share[_-]?(token|link|url)|sharetoken|public[_-]?token/i },
  { affordance: "electronic signature request", pattern: /signature|signer|e-?sign\b|esign|docusign|dropbox[_-]?sign/i },
  { affordance: "payment or deposit collection", pattern: /payment|deposit|stripe|checkout|charge|invoice/i },
];

function offendingAffordances(name: string): string[] {
  return FORBIDDEN_AFFORDANCES.filter(({ pattern }) => pattern.test(name)).map((entry) => entry.affordance);
}

// --- 1. the module's files, enumerated from disk -------------------------------------

const MODULE_DIR = fileURLToPath(new URL(".", import.meta.url));

/**
 * Every source file of this module, READ FROM THE DIRECTORY so a file nobody
 * told this test about is still inspected — RECURSIVELY, because a walk that
 * stops at depth one goes blind the day someone tidies the module into
 * folders: `src/modules/bidding/lib/share.ts` exporting the forbidden name
 * survived this whole suite while both derivations agreed on being blind the
 * same way (G2 review, L2 / mutation RV05 — H2's failure shape, recurring
 * inside the fix for H2).
 */
function moduleSourceFiles(): string[] {
  const walk = (dir: string, prefix: string, acc: string[]): string[] => {
    for (const entry of readdirSync(dir)) {
      const full = `${dir}${entry}`;
      if (statSync(full).isDirectory()) {
        walk(`${full}/`, `${prefix}${entry}/`, acc);
        continue;
      }
      if (/\.(ts|tsx)$/.test(entry) && !/\.test\.tsx?$/.test(entry)) acc.push(`${prefix}${entry}`);
    }
    return acc;
  };
  return walk(MODULE_DIR, "", []).sort();
}

/**
 * `import.meta.glob` is Vite's, and `vite` is not hoisted to the root
 * `node_modules` here, so `/// <reference types="vite/client" />` does not
 * resolve. Declaring the one member this file uses keeps the CALL SITE
 * syntactically `import.meta.glob(...)`, which is what Vite's transform looks
 * for — a cast would have satisfied tsc and silently stopped the glob from
 * being rewritten at all.
 */
declare global {
  interface ImportMeta {
    glob(pattern: string): Record<string, () => Promise<Record<string, unknown>>>;
  }
}

/**
 * The same directory, derived a SECOND way — by Vite, at transform time, from
 * the glob rather than from `readdirSync`. Two independent derivations that
 * must agree is what makes "every file is imported below" checkable: if the
 * glob silently stopped matching a file, the import loop would go quiet and
 * the case that compares the two lists is what goes red.
 */
const MODULE_NAMESPACES = import.meta.glob("./**/*.{ts,tsx}");

function globbedSourceFiles(): string[] {
  return Object.keys(MODULE_NAMESPACES)
    .map((key) => key.replace(/^\.\//, ""))
    .filter((name) => !name.endsWith(".test.ts") && !name.endsWith(".test.tsx"))
    .sort();
}

/** Every exported name of every file in this module — the module's whole public surface, from the directory. */
async function moduleExportNames(): Promise<{ file: string; name: string }[]> {
  const names: { file: string; name: string }[] = [];
  for (const file of globbedSourceFiles()) {
    const namespace = await MODULE_NAMESPACES[`./${file}`]!();
    for (const name of Object.keys(namespace)) names.push({ file, name });
  }
  return names;
}

// --- 2. the module's public surface, derived from those files ------------------------

describe("no bid package MODULE export names a proposal affordance", () => {
  it("inspects every file in the directory, not a list of namespaces somebody remembered to import", () => {
    // If these two ever disagree, the import loop below is inspecting fewer
    // files than the walk claims and every green after it means less.
    expect(globbedSourceFiles()).toEqual(moduleSourceFiles());
    expect(globbedSourceFiles()).toContain("index.ts");
  });

  it("inspects every export of every bidding module file, derived from the directory", async () => {
    const exports = await moduleExportNames();
    // A surface with nothing on it would pass this trivially and prove
    // nothing. The bidding module is a domain module; it has a surface.
    expect(exports.length).toBeGreaterThan(15);
    expect(new Set(exports.map((entry) => entry.file)).size).toBe(globbedSourceFiles().length);

    const offences = exports.flatMap((entry) =>
      offendingAffordances(entry.name).map((affordance) => `${entry.file}:${entry.name} -> ${affordance}`),
    );
    expect(
      offences,
      "FR-029a: a bid package is not a proposal. It carries no share token, requests no signature and collects no deposit.",
    ).toEqual([]);
  });

  it("the same detector FIRES on the residential proposal module, so a green above means something", async () => {
    const proposal = await import("@/modules/proposal");
    const proposalOffences = Object.keys(proposal).flatMap((name) => offendingAffordances(name));
    expect(proposalOffences).toContain("public share link / share token");
  });
});

/**
 * Modules that ARE the three forbidden affordances. Importing one from the
 * bidding domain is how a share link or a deposit would actually get built,
 * long before anything is named after it.
 */
const FORBIDDEN_IMPORTS = [
  "@/modules/payment",
  "@/modules/proposal/share",
  "@/modules/proposal/send",
  "@/db/schema/payment",
  "@/db/schema/otp",
  "@/db/schema/contract",
  "@/integrations/stripe",
  "@/integrations/sign",
  "@/integrations/wisetack",
];

const APP_DIR = fileURLToPath(new URL("../../app", import.meta.url));

/** Every `.ts`/`.tsx` file under `dir`, recursively. */
function filesUnder(dir: string, acc: string[] = []): string[] {
  if (!existsSync(dir)) return acc;
  for (const entry of readdirSync(dir)) {
    const full = `${dir}/${entry}`;
    if (statSync(full).isDirectory()) {
      filesUnder(full, acc);
      continue;
    }
    if (/\.(ts|tsx)$/.test(entry)) acc.push(full);
  }
  return acc;
}

/**
 * THE BID PACKAGE SURFACE UNDER `src/app`, found by walking rather than by a
 * route list: any file whose path contains a `bids` segment. Empty today —
 * T070/T071/T072/T073 are group G2's — and that is exactly why it is here now.
 * The pages are where a "Share this bid" link or a "Collect deposit" button
 * would actually appear, and a guard written after them is a guard written to
 * fit them.
 */
function appBidSurfaceFiles(): string[] {
  return filesUnder(APP_DIR)
    .filter((full) => full.replaceAll("\\", "/").includes("/bids/"))
    .filter((full) => !/\.test\.tsx?$/.test(full))
    .sort();
}

/**
 * Exported SYMBOL names from a source file — `export function x`,
 * `export const x`, `export class x`, `export default function x`.
 *
 * Symbols, and deliberately not the file's prose: contracts/api.md section 3
 * requires the printed bid to carry a "signature block for the
 * subcontractor", so a bare text search for `signature` over a bid document
 * page would fire on the one thing the feature MUST produce. A detector that
 * cries wolf gets deleted. What FR-029a forbids is the affordance — a request
 * for an electronic signature — and an affordance is code with a name.
 */
function exportedSymbolNames(source: string): string[] {
  const names: string[] = [];
  const pattern =
    /export\s+(?:default\s+)?(?:async\s+)?(?:function|const|let|var|class|type|interface|enum)\s+([A-Za-z_$][\w$]*)/g;
  for (const match of source.matchAll(pattern)) names.push(match[1]!);
  return names;
}

describe("no bid package FILE, module or page, reaches for a proposal affordance", () => {
  it("finds the module's files from the directory rather than from a list", () => {
    const files = moduleSourceFiles();
    expect(files.length).toBeGreaterThanOrEqual(2);
    expect(files).toContain("index.ts");
  });

  it("imports none of the share, signature or payment machinery — module files AND bid pages", () => {
    const offences: string[] = [];
    const subjects = [
      ...moduleSourceFiles().map((file) => ({ label: file, path: `${MODULE_DIR}${file}` })),
      ...appBidSurfaceFiles().map((full) => ({ label: full.slice(APP_DIR.length + 1), path: full })),
    ];
    for (const subject of subjects) {
      const source = readFileSync(subject.path, "utf8");
      for (const specifier of FORBIDDEN_IMPORTS) {
        if (source.includes(`"${specifier}"`) || source.includes(`'${specifier}'`)) {
          offences.push(`${subject.label} imports ${specifier}`);
        }
      }
    }
    expect(offences, "FR-029a: the bidding domain does not build on the homeowner document's machinery.").toEqual([]);
  });

  it("names no share token, signature request or payment affordance on any bid page", () => {
    const offences = appBidSurfaceFiles().flatMap((full) => {
      const label = full.slice(APP_DIR.length + 1);
      return exportedSymbolNames(readFileSync(full, "utf8")).flatMap((name) =>
        offendingAffordances(name).map((affordance) => `${label}:${name} -> ${affordance}`),
      );
    });
    expect(
      offences,
      "FR-029a / SC-012: verified by inspection of EVERY bid package surface, which includes the pages.",
    ).toEqual([]);
  });

  it("the walker and the symbol reader both work, proved on the residential proposal pages", () => {
    // The bid pages do not exist yet (T070-T073), so the two cases above are
    // currently vacuous ON THE BID SIDE. They are not vacuous as MECHANISM:
    // the same walk over the residential proposal surface finds files, and
    // the same reader finds exported symbols in them. If either stops
    // working, this is what goes red — rather than the bid cases quietly
    // passing on an empty list the day the pages land.
    const proposalPages = filesUnder(APP_DIR).filter((full) =>
      full.replaceAll("\\", "/").includes("/proposals/"),
    );
    expect(proposalPages.length).toBeGreaterThan(3);
    const symbols = proposalPages.flatMap((full) => exportedSymbolNames(readFileSync(full, "utf8")));
    expect(symbols.length).toBeGreaterThan(5);
    expect(symbols).toContain("ProposalPage");

    // And the reader FEEDS the detectors: the exact two shapes a bid page
    // would carry if somebody built the forbidden thing, read out of source
    // and flagged. Proving this against a planted snippet rather than against
    // a real page is deliberate — the residential PAGES happen to name their
    // share control `CopyLinkButton`, so a green there would be luck rather
    // than evidence, and luck is what this whole file exists to remove.
    const planted = exportedSymbolNames(
      'export function generateBidShareToken() {}\nexport const BID_DEPOSIT_URL = "";\nexport type SignatureRequest = never;',
    );
    expect(planted).toEqual(["generateBidShareToken", "BID_DEPOSIT_URL", "SignatureRequest"]);
    expect(planted.flatMap((name) => offendingAffordances(name)).sort()).toEqual([
      "electronic signature request",
      "payment or deposit collection",
      "public share link / share token",
    ]);
  });
});

// --- 3. the schema, derived from the migrated catalog --------------------------------

interface ColumnRow {
  table_name: string;
  column_name: string;
}

/**
 * `bid_package` and the transitive closure of tables that reference it — the
 * bid package SURFACE as the database itself describes it, so a table added
 * in a later migration joins this test's subjects automatically.
 */
async function bidSurfaceTables(): Promise<string[]> {
  const result = await testDb.db.execute(sql`
    with recursive surface(relname, oid) as (
      select cls.relname, cls.oid
      from pg_class cls
      join pg_namespace ns on ns.oid = cls.relnamespace
      where ns.nspname = 'public' and cls.relkind = 'r' and cls.relname = 'bid_package'
      union
      select child.relname, child.oid
      from pg_constraint con
      join pg_class child on child.oid = con.conrelid
      join surface parent on parent.oid = con.confrelid
      where con.contype = 'f' and child.relname <> parent.relname
    )
    select distinct relname from surface order by relname
  `);
  return (result.rows as unknown as { relname: string }[]).map((row) => row.relname);
}

async function columnsOf(tables: string[]): Promise<ColumnRow[]> {
  const result = await testDb.db.execute(sql`
    select cls.relname as table_name, att.attname as column_name
    from pg_attribute att
    join pg_class cls on cls.oid = att.attrelid
    join pg_namespace ns on ns.oid = cls.relnamespace
    where ns.nspname = 'public'
      and cls.relkind = 'r'
      and att.attnum > 0
      and not att.attisdropped
      and cls.relname = any(${sql.raw(`array[${tables.map((t) => `'${t}'`).join(",")}]`)})
    order by cls.relname, att.attname
  `);
  return result.rows as unknown as ColumnRow[];
}

describe("no bid package TABLE carries a share token, a signature or a payment column", () => {
  it("discovers the bid package surface from the catalog, and finds at least the four tables this group shipped", async () => {
    const tables = await bidSurfaceTables();
    // arrayContaining, NOT equality. A fifth bidding table arriving in a
    // later migration must be INSPECTED by the test below, which it will be
    // automatically; making it fail HERE would only teach the next group to
    // edit this line.
    expect(tables).toEqual(
      expect.arrayContaining(["bid_addendum", "bid_delivery", "bid_package", "scope_statement"]),
    );
  });

  it("holds for every column of every table on that surface", async () => {
    const tables = await bidSurfaceTables();
    const columns = await columnsOf(tables);
    // A query that found nothing would pass everything below it.
    expect(columns.length).toBeGreaterThan(30);

    const offences = columns.flatMap((row) =>
      offendingAffordances(row.column_name).map(
        (affordance) => `${row.table_name}.${row.column_name} -> ${affordance}`,
      ),
    );
    expect(
      offences,
      "FR-029a: a bid package draws its priced content from an approved estimate, and carries none of the homeowner document's affordances.",
    ).toEqual([]);
  });

  it("the same detector FIRES on the residential proposal tables, so a green above means something", async () => {
    const columns = await columnsOf(["proposal"]);
    const offences = columns.flatMap((row) =>
      offendingAffordances(row.column_name).map((affordance) => `${row.column_name} -> ${affordance}`),
    );
    // `proposal.share_token` and `proposal.payment_schedule` are both real
    // columns on the shipped residential document.
    expect(offences).toContain("share_token -> public share link / share token");
    expect(offences).toContain("payment_schedule -> payment or deposit collection");
  });

  it("nothing on the bid surface references the signature, payment or otp tables", async () => {
    const tables = await bidSurfaceTables();
    const result = await testDb.db.execute(sql`
      select child.relname as child, parent.relname as parent
      from pg_constraint con
      join pg_class child on child.oid = con.conrelid
      join pg_class parent on parent.oid = con.confrelid
      join pg_namespace ns on ns.oid = child.relnamespace
      where con.contype = 'f' and ns.nspname = 'public'
      order by child.relname, parent.relname
    `);
    const edges = result.rows as unknown as { child: string; parent: string }[];
    const forbiddenParents = new Set(["proposal", "signature_record", "payment", "otp_challenge", "contract"]);
    const offences = edges
      .filter((edge) => tables.includes(edge.child) && forbiddenParents.has(edge.parent))
      .map((edge) => `${edge.child} -> ${edge.parent}`);
    expect(offences).toEqual([]);
  });
});
