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
});

afterAll(async () => {
  await testDb.close();
});

interface CatalogRow {
  relname: string;
  relrowsecurity: boolean;
  has_policy: boolean;
  policy_using: string | null;
  policy_check: string | null;
  policy_cmd: string | null;
}

/**
 * THE POLICY'S BODY, READ BACK FROM THE CATALOG — because the guarantee is
 * tenant isolation and, until this constant existed, what was checked was a
 * LABEL.
 *
 * `polname = relname || '_tenant_isolation'` says a policy of that NAME
 * exists. It says nothing about what the policy does, so weakening
 * `bid_package`'s predicate to `USING (true)` — company B reading company A's
 * commercial pricing — passed the whole suite (G1 review, M4, mutation RG06).
 * Removing the policy took 65 tests down, which proves RLS is load-bearing for
 * WRITES and not that the predicate is right.
 *
 * The text below is `src/db/schema/tenant.ts`'s `tenantIsolationExpr` as
 * Postgres normalises it. Every tenant table's USING and WITH CHECK must be
 * exactly this: same predicate, same shape, one place it comes from. A table
 * whose migration was hand-edited, or that was defined outside
 * `tenantTable(...)`, is what this catches.
 */
const TENANT_ISOLATION_EXPR =
  "(company_id = (NULLIF(current_setting('app.company_id'::text, true), ''::text))::uuid)";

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
        ) as has_policy,
        (
          select pg_get_expr(pol.polqual, pol.polrelid) from pg_policy pol
          where pol.polrelid = cls.oid and pol.polname = cls.relname || '_tenant_isolation'
        ) as policy_using,
        (
          select pg_get_expr(pol.polwithcheck, pol.polrelid) from pg_policy pol
          where pol.polrelid = cls.oid and pol.polname = cls.relname || '_tenant_isolation'
        ) as policy_check,
        (
          select pol.polcmd::text from pg_policy pol
          where pol.polrelid = cls.oid and pol.polname = cls.relname || '_tenant_isolation'
        ) as policy_cmd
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

    // ...AND THAT POLICY ACTUALLY ISOLATES. The loop above checks a name; this
    // one checks what the policy DOES, on both sides — a permissive `USING`
    // leaks reads, a permissive `WITH CHECK` lets a row be written into
    // another tenant.
    for (const row of rows) {
      expect(row.policy_using, `${row.relname}_tenant_isolation USING`).toBe(TENANT_ISOLATION_EXPR);
      expect(row.policy_check, `${row.relname}_tenant_isolation WITH CHECK`).toBe(TENANT_ISOLATION_EXPR);
      // '*' is FOR ALL. A policy narrowed to SELECT would leave writes
      // unpoliced while still carrying the right name and the right predicate.
      expect(row.policy_cmd, `${row.relname}_tenant_isolation applies to every command`).toBe("*");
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
