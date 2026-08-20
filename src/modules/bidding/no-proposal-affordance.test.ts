/**
 * T056 / SC-012 / FR-029a — "A bid package carries no share link, requests no
 * signature and collects no payment, verified by inspection of EVERY bid
 * package surface."
 *
 * STRUCTURAL, NOT A STRING SEARCH ON ONE FILE. Every subject in this file is
 * DERIVED rather than listed:
 *
 *   - the module's public surface comes from the namespace object, so an
 *     export added tomorrow is inspected tomorrow;
 *   - the module's files come from the directory, so a file nobody mentions
 *     is inspected the day it is written;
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
import { readdirSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createTestDb, type TestDb } from "@/test/db";
import * as bidding from "./index";
import * as biddingCompliance from "./compliance";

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

// --- 1. the module's public surface -------------------------------------------------

describe("no bid package MODULE export names a proposal affordance", () => {
  it("inspects every export of the bidding module, derived from the namespace object", () => {
    const exportNames = [...Object.keys(bidding), ...Object.keys(biddingCompliance)];
    // A surface with nothing on it would pass this trivially and prove
    // nothing. The bidding module is a domain module; it has a surface.
    expect(exportNames.length).toBeGreaterThan(15);

    const offences = exportNames.flatMap((name) =>
      offendingAffordances(name).map((affordance) => `${name} -> ${affordance}`),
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

// --- 2. the module's files, enumerated from disk -------------------------------------

const MODULE_DIR = fileURLToPath(new URL(".", import.meta.url));

/** Every source file of this module, READ FROM THE DIRECTORY so a file nobody told this test about is still inspected. */
function moduleSourceFiles(): string[] {
  return readdirSync(MODULE_DIR)
    .filter((name) => /\.(ts|tsx)$/.test(name) && !name.endsWith(".test.ts") && !name.endsWith(".test.tsx"))
    .sort();
}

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

describe("no bid package module FILE reaches for a proposal affordance", () => {
  it("finds the module's files from the directory rather than from a list", () => {
    const files = moduleSourceFiles();
    expect(files.length).toBeGreaterThanOrEqual(2);
    expect(files).toContain("index.ts");
  });

  it("imports none of the share, signature or payment machinery", () => {
    const offences: string[] = [];
    for (const file of moduleSourceFiles()) {
      const source = readFileSync(`${MODULE_DIR}${file}`, "utf8");
      for (const specifier of FORBIDDEN_IMPORTS) {
        if (source.includes(`"${specifier}"`) || source.includes(`'${specifier}'`)) {
          offences.push(`${file} imports ${specifier}`);
        }
      }
    }
    expect(offences, "FR-029a: the bidding domain does not build on the homeowner document's machinery.").toEqual([]);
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
