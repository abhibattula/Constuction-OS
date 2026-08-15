/**
 * EXPORT COVERAGE INVARIANT (final review finding I-2), in the shape of
 * `src/db/rls-coverage.test.ts`: every tenant table in the MIGRATED
 * Postgres catalog must be either an `exportEntities()` entry or a member
 * of the checked-in `EXPORT_DELIBERATELY_OMITTED` set.
 *
 * WHY THIS TEST EXISTS. Constitution VII calls the export "a contractual
 * guarantee" and FR-018 calls it "complete", and until now that guarantee
 * stood behind a hand-written array of entity specs. A new tenant table
 * gets RLS coverage automatically — `rls-coverage.test.ts` derives its
 * list from the catalog, so a table cannot be added without RLS noticing —
 * and index coverage the same way, but the export had no equivalent. The
 * Money slice adding `invoice` and `invoice_line` would go red on RLS
 * until declared and ship silently missing from every contractor's bundle.
 * The omission list even anticipated it for `job_actuals` in a comment.
 *
 * The list is read from `exportEntities()` itself (each spec carries its
 * `table`), so this cannot drift from the code that does the exporting —
 * only from the schema, which is the drift worth catching.
 *
 * Runs on real Postgres (pglite, zero env vars) against the actual
 * migrated schema, not a mock of the catalog.
 */
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createTestDb, type TestDb } from "@/test/db";
import { EXPORT_DELIBERATELY_OMITTED, exportedTableNames } from "./index";

let testDb: TestDb;

beforeAll(async () => {
  testDb = await createTestDb();
});

afterAll(async () => {
  await testDb.close();
});

/** Same catalog query `rls-coverage.test.ts` uses: the `company_id` column IS the tenant-table marker. */
async function tenantTablesFromCatalog(): Promise<string[]> {
  const result = await testDb.db.execute(sql`
    select cls.relname
    from pg_attribute attr
    join pg_class cls on cls.oid = attr.attrelid
    join pg_namespace ns on ns.oid = cls.relnamespace
    where attr.attname = 'company_id'
      and cls.relkind = 'r'
      and ns.nspname = 'public'
      and attr.attnum > 0
      and not attr.attisdropped
    order by cls.relname
  `);
  return (result.rows as unknown as { relname: string }[]).map((r) => r.relname);
}

describe("every tenant table is exported or deliberately, visibly omitted", () => {
  it("holds for the full migrated schema (catalog-derived, not a hand-picked table list)", async () => {
    const tenantTables = await tenantTablesFromCatalog();

    // Sanity: the query itself must find tenant tables, or this test would
    // trivially "pass" on an empty set and prove nothing. (Same guard, and
    // the same reason, as rls-coverage.test.ts's.)
    expect(tenantTables.length).toBeGreaterThan(20);
    expect(tenantTables).toEqual(
      expect.arrayContaining(["customer", "property", "lead", "estimate", "proposal", "contract", "payment"]),
    );

    const exported = new Set(exportedTableNames());
    const uncovered = tenantTables.filter(
      (name) => !exported.has(name) && !EXPORT_DELIBERATELY_OMITTED.has(name),
    );

    expect(
      uncovered,
      "tenant tables missing from the export bundle — give each one an exportEntities() folder, " +
        "or add it to EXPORT_DELIBERATELY_OMITTED with its justification. FR-018 promises a " +
        "COMPLETE export and constitution VII calls it a contractual guarantee.",
    ).toEqual([]);
  });

  it("every deliberate omission names a table that actually exists, so the list cannot rot", async () => {
    const tenantTables = new Set(await tenantTablesFromCatalog());
    for (const omitted of EXPORT_DELIBERATELY_OMITTED) {
      expect(tenantTables.has(omitted), `${omitted} is exempted from the export but is not a tenant table`).toBe(true);
    }
    expect(EXPORT_DELIBERATELY_OMITTED.size).toBeGreaterThan(0);
  });

  it("nothing is both exported and exempted", () => {
    const exported = exportedTableNames();
    expect(exported.length).toBeGreaterThan(20);
    expect(exported.filter((name) => EXPORT_DELIBERATELY_OMITTED.has(name))).toEqual([]);
  });

  it("no entity folder is declared twice (a duplicate would silently overwrite the other's files)", () => {
    const tables = exportedTableNames();
    expect([...new Set(tables)]).toEqual(tables);
  });

  it("the two tables the catalog query cannot reach are genuinely unreachable, not silently dropped", async () => {
    const tenantTables = await tenantTablesFromCatalog();
    // `webhook_events` deliberately has no company_id (raw third-party
    // payloads, an infra artifact); `contested_twilio_number_claim`
    // (migration 0031, raw SQL) is keyed `claimant_company_id` because a
    // claim spans two companies. Neither is a tenant table, so neither
    // belongs on the exemption list — and this asserts that reasoning
    // rather than leaving it as prose.
    expect(tenantTables).not.toContain("webhook_events");
    expect(tenantTables).not.toContain("contested_twilio_number_claim");
    const claimExists = await testDb.db.execute(sql`select to_regclass('contested_twilio_number_claim') is not null as present`);
    expect((claimExists.rows as unknown as { present: boolean }[])[0]!.present).toBe(true);
  });
});
