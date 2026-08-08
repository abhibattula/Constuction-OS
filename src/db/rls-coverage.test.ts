/**
 * RLS coverage invariant (fix round 1, finding 3): a catalog-derived check
 * that generalizes past "did I remember to test this specific table" —
 * EVERY table carrying a `company_id` column (the tenantTable() marker,
 * src/db/schema/tenant.ts) MUST have row-level security enabled AND a
 * `<table>_tenant_isolation` policy attached, full stop. A future task
 * that defines a tenant table without going through `tenantTable(...)` (or
 * that adds `company_id` to a table by hand) fails THIS test, not just a
 * silently-missing per-table assertion nobody thought to write.
 *
 * Runs on real Postgres (pglite, zero env vars) against the actual
 * migrated schema — not a mock of the catalog.
 */
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { aiEvent } from "./schema/ai";
import { company } from "./schema/company";
import { withCompany, withoutTenant } from "./tenancy";
import { createTestDb, type TestDb } from "@/test/db";

let testDb: TestDb;

beforeAll(async () => {
  testDb = await createTestDb();
}, 60_000);

afterAll(async () => {
  await testDb.close();
});

interface CatalogRow {
  relname: string;
  relrowsecurity: boolean;
  has_policy: boolean;
}

describe("every table with a company_id column has RLS + a tenant-isolation policy", () => {
  it("passes for the full migrated schema (catalog-derived, not a hand-picked table list)", async () => {
    const result = await testDb.db.execute(sql`
      select
        cls.relname,
        cls.relrowsecurity,
        exists (
          select 1 from pg_policy pol
          where pol.polrelid = cls.oid
            and pol.polname = cls.relname || '_tenant_isolation'
        ) as has_policy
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
    const rows = result.rows as unknown as CatalogRow[];

    // Sanity: the query itself must find tenant tables, or this test would
    // trivially "pass" on an empty set and prove nothing.
    expect(rows.length).toBeGreaterThan(0);
    expect(rows.map((r) => r.relname)).toEqual(
      expect.arrayContaining(["ai_event", "job_actuals", "audit_log", "customer", "property", "lead"]),
    );

    for (const row of rows) {
      expect(row.relrowsecurity, `${row.relname}.relrowsecurity`).toBe(true);
      expect(row.has_policy, `${row.relname} has a ${row.relname}_tenant_isolation policy`).toBe(true);
    }

    // webhook_events deliberately has NO company_id (see
    // src/db/schema/webhook-events.ts) and must not appear here — this
    // catalog query, not a hand-maintained exclusion list, is what proves
    // it was never meant to carry RLS.
    expect(rows.map((r) => r.relname)).not.toContain("webhook_events");
  });
});

describe("ai_event cross-tenant read (explicit RLS proof, not just catalog metadata)", () => {
  it("company B cannot read company A's ai_event rows", async () => {
    const [companyAId, companyBId] = await withoutTenant(async (tx) => {
      const rows = await tx
        .insert(company)
        .values([
          { name: "Juliet Roofing", slug: "juliet-roofing" },
          { name: "Kilo Exteriors", slug: "kilo-exteriors" },
        ])
        .returning({ id: company.id });
      return rows.map((r) => r.id);
    }, testDb.db);

    await withCompany(
      companyAId!,
      (tx) =>
        tx.insert(aiEvent).values({
          companyId: companyAId!,
          kind: "message_draft",
          model: "claude-sonnet-5",
          inputHash: "hash-a",
          disposition: "pending",
        }),
      testDb.db,
    );

    const seenByB = await withCompany(
      companyBId!,
      (tx) => tx.select({ inputHash: aiEvent.inputHash }).from(aiEvent),
      testDb.db,
    );
    expect(seenByB).toEqual([]);

    const seenByA = await withCompany(
      companyAId!,
      (tx) => tx.select({ inputHash: aiEvent.inputHash }).from(aiEvent),
      testDb.db,
    );
    expect(seenByA).toEqual([{ inputHash: "hash-a" }]);
  });
});
