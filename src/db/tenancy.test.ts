/**
 * Integration proof of the multi-tenancy pattern (constitution VII), on
 * real Postgres (pglite, in-process, zero env vars), exercised as the
 * NON-privileged `app_user` role — not as the table owner, which would
 * bypass RLS and prove nothing.
 */
import { sql } from "drizzle-orm";
import { text, uuid } from "drizzle-orm/pg-core";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { company } from "@/db/schema/company";
import { tenantTable } from "@/db/schema/tenant";
import { appUser } from "@/db/schema/user";
import { withCompany, withoutTenant } from "@/db/tenancy";
import { createTestDb, type TestDb } from "@/test/db";

/**
 * A scratch tenant table defined through the binding `tenantTable(...)`
 * pattern. Migrations don't know about it, so the DDL in beforeAll mirrors
 * exactly what drizzle-kit generates for a tenantTable — it doubles as the
 * canonical SQL every future tenant table receives.
 */
const tenancyProbe = tenantTable("tenancy_probe", {
  id: uuid("id").primaryKey().defaultRandom(),
  label: text("label").notNull(),
});

/** Flatten an error's `cause` chain into one searchable string. */
function errorChain(error: unknown): string {
  const parts: string[] = [];
  let current: unknown = error;
  while (current instanceof Error) {
    parts.push(current.message);
    current = current.cause;
  }
  return parts.join(" | ");
}

let testDb: TestDb;
let companyA: string;
let companyB: string;

beforeAll(async () => {
  testDb = await createTestDb();
  const { db } = testDb;

  // The canonical tenant-table DDL (what `pnpm db:generate` emits for a
  // tenantTable). Note: NO explicit GRANT — access for app_user must come
  // from the ALTER DEFAULT PRIVILEGES in migration 0002, which is exactly
  // how future tenant tables will get it.
  await db.execute(sql`
    CREATE TABLE "tenancy_probe" (
      "company_id" uuid NOT NULL,
      "created_at" timestamp with time zone DEFAULT now() NOT NULL,
      "updated_at" timestamp with time zone DEFAULT now() NOT NULL,
      "id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
      "label" text NOT NULL,
      CONSTRAINT "tenancy_probe_company_id_company_id_fk" FOREIGN KEY ("company_id") REFERENCES "public"."company"("id")
    )
  `);
  await db.execute(sql`ALTER TABLE "tenancy_probe" ENABLE ROW LEVEL SECURITY`);
  await db.execute(sql`
    CREATE POLICY "tenancy_probe_tenant_isolation" ON "tenancy_probe"
      AS PERMISSIVE FOR ALL TO "app_user"
      USING (company_id = nullif(current_setting('app.company_id', true), '')::uuid)
      WITH CHECK (company_id = nullif(current_setting('app.company_id', true), '')::uuid)
  `);

  // Seed two tenants (system context — the sanctioned escape hatch).
  [companyA, companyB] = await withoutTenant(async (tx) => {
    const rows = await tx
      .insert(company)
      .values([
        { name: "Alpha Roofing", slug: "alpha-roofing" },
        { name: "Bravo Exteriors", slug: "bravo-exteriors" },
      ])
      .returning({ id: company.id });
    return rows.map((r) => r.id);
  }, testDb.db);
}, 60_000);

afterAll(async () => {
  await testDb.close();
});

describe("migrations", () => {
  it("create app_user as a non-privileged role: no SUPERUSER, no BYPASSRLS, owns nothing", async () => {
    const roles = await testDb.db.execute(
      sql`select rolname, rolsuper, rolbypassrls from pg_roles where rolname = 'app_user'`,
    );
    expect(roles.rows).toEqual([{ rolname: "app_user", rolsuper: false, rolbypassrls: false }]);
    const owned = await testDb.db.execute(
      sql`select count(*)::int as n from pg_class c join pg_roles r on r.oid = c.relowner where r.rolname = 'app_user'`,
    );
    expect(roles.rows.length).toBe(1);
    expect((owned.rows[0] as { n: number }).n).toBe(0);
  });

  it("enable RLS and attach the tenant-isolation policy on tenant tables", async () => {
    const rls = await testDb.db.execute(
      sql`select relname, relrowsecurity from pg_class where relname in ('company', 'app_user') order by relname`,
    );
    expect(rls.rows).toEqual([
      { relname: "app_user", relrowsecurity: true },
      { relname: "company", relrowsecurity: true },
    ]);
    // Scoped to this test's own three tables, not `pg_policy` in full —
    // later tasks add their own tenant tables (each contributing a
    // `<table>_tenant_isolation` policy), which must not make this
    // assertion stale. See src/db/schema/spine.test.ts for the analogous
    // "loop the catalog for a specific table list" pattern used there.
    const policies = await testDb.db.execute(
      sql`select polname from pg_policy where polname in ('app_user_tenant_isolation', 'company_tenant_isolation', 'tenancy_probe_tenant_isolation') order by polname`,
    );
    expect(policies.rows.map((r) => (r as { polname: string }).polname)).toEqual([
      "app_user_tenant_isolation",
      "company_tenant_isolation",
      "tenancy_probe_tenant_isolation",
    ]);
  });
});

describe("withCompany", () => {
  it("executes statements as the app_user role, not as the (owner) connection user", async () => {
    const result = (await withCompany(
      companyA,
      async (tx) => tx.execute(sql`select current_user, session_user`),
      testDb.db,
    )) as { rows: { current_user: string; session_user: string }[] };
    expect(result.rows[0]?.current_user).toBe("app_user");
    expect(result.rows[0]?.session_user).not.toBe("app_user");
  });

  it("rejects a companyId that is not a UUID before touching the database", async () => {
    await expect(
      withCompany("alpha-roofing'; drop table company; --", async () => 0, testDb.db),
    ).rejects.toThrow(/must be a UUID/);
  });

  it("scopes writes and reads to the active company", async () => {
    await withCompany(
      companyA,
      async (tx) => {
        await tx.insert(tenancyProbe).values({ companyId: companyA, label: "a-1" });
        await tx.insert(tenancyProbe).values({ companyId: companyA, label: "a-2" });
      },
      testDb.db,
    );
    await withCompany(
      companyB,
      async (tx) => {
        await tx.insert(tenancyProbe).values({ companyId: companyB, label: "b-1" });
      },
      testDb.db,
    );

    const seenByA = await withCompany(
      companyA,
      async (tx) => tx.select({ label: tenancyProbe.label }).from(tenancyProbe).orderBy(tenancyProbe.label),
      testDb.db,
    );
    expect(seenByA.map((r) => r.label)).toEqual(["a-1", "a-2"]);

    const seenByB = await withCompany(
      companyB,
      async (tx) => tx.select({ label: tenancyProbe.label }).from(tenancyProbe).orderBy(tenancyProbe.label),
      testDb.db,
    );
    expect(seenByB.map((r) => r.label)).toEqual(["b-1"]);
  });

  it("returns nothing for a cross-tenant read, even when targeted by value", async () => {
    const rows = await withCompany(
      companyA,
      async (tx) =>
        tx
          .select()
          .from(tenancyProbe)
          .where(sql`${tenancyProbe.label} = 'b-1'`),
      testDb.db,
    );
    expect(rows).toEqual([]);
  });

  it("rejects an insert carrying a foreign company_id (WITH CHECK)", async () => {
    let thrown: unknown;
    try {
      await withCompany(
        companyA,
        async (tx) => tx.insert(tenancyProbe).values({ companyId: companyB, label: "smuggled" }),
        testDb.db,
      );
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(Error);
    expect(errorChain(thrown)).toMatch(/row-level security/);

    const bRows = await withCompany(
      companyB,
      async (tx) => tx.select({ label: tenancyProbe.label }).from(tenancyProbe),
      testDb.db,
    );
    expect(bRows.map((r) => r.label)).toEqual(["b-1"]);
  });

  it("makes cross-tenant UPDATE and DELETE no-ops (rows invisible to USING)", async () => {
    const updated = await withCompany(
      companyA,
      async (tx) =>
        tx
          .update(tenancyProbe)
          .set({ label: "defaced" })
          .where(sql`${tenancyProbe.label} = 'b-1'`)
          .returning(),
      testDb.db,
    );
    expect(updated).toEqual([]);

    const deleted = await withCompany(
      companyA,
      async (tx) =>
        tx
          .delete(tenancyProbe)
          .where(sql`${tenancyProbe.label} = 'b-1'`)
          .returning(),
      testDb.db,
    );
    expect(deleted).toEqual([]);

    const bIntact = await withoutTenant(
      async (tx) =>
        tx
          .select({ label: tenancyProbe.label })
          .from(tenancyProbe)
          .where(sql`${tenancyProbe.companyId} = ${companyB}`),
      testDb.db,
    );
    expect(bIntact.map((r) => r.label)).toEqual(["b-1"]);
  });

  it("allows legitimate same-tenant updates (RLS does not break normal work)", async () => {
    const updated = await withCompany(
      companyA,
      async (tx) =>
        tx
          .update(tenancyProbe)
          .set({ label: "a-1-renamed" })
          .where(sql`${tenancyProbe.label} = 'a-1'`)
          .returning({ label: tenancyProbe.label }),
      testDb.db,
    );
    expect(updated.map((r) => r.label)).toEqual(["a-1-renamed"]);
  });

  it("isolates the app_user mirror table per tenant", async () => {
    await withCompany(
      companyA,
      async (tx) =>
        tx.insert(appUser).values({
          companyId: companyA,
          email: "owner@alpha-roofing.test",
          name: "Alpha Owner",
          role: "owner_office",
        }),
      testDb.db,
    );

    const seenByB = await withCompany(
      companyB,
      async (tx) => tx.select({ email: appUser.email }).from(appUser),
      testDb.db,
    );
    expect(seenByB).toEqual([]);

    const seenByA = await withCompany(
      companyA,
      async (tx) => tx.select({ email: appUser.email }).from(appUser),
      testDb.db,
    );
    expect(seenByA.map((r) => r.email)).toEqual(["owner@alpha-roofing.test"]);
  });

  it("exposes only the active company's row in the company table", async () => {
    const companies = await withCompany(
      companyA,
      async (tx) => tx.select({ slug: company.slug }).from(company),
      testDb.db,
    );
    expect(companies.map((r) => r.slug)).toEqual(["alpha-roofing"]);
  });
});

describe("fail-closed behavior", () => {
  it("shows app_user NOTHING when no tenant context is set", async () => {
    const rows = await testDb.db.transaction(async (tx) => {
      await tx.execute(sql`set local role app_user`);
      return tx.select({ label: tenancyProbe.label }).from(tenancyProbe);
    });
    expect(rows).toEqual([]);
  });

  it("enforces the app_user role check constraint (schema guard below RLS)", async () => {
    let thrown: unknown;
    try {
      await withoutTenant(
        async (tx) =>
          tx.execute(
            sql`insert into app_user (company_id, email, name, role) values (${companyA}, 'bad-role@alpha-roofing.test', 'Bad Role', 'superadmin')`,
          ),
        testDb.db,
      );
    } catch (error) {
      thrown = error;
    }
    expect(errorChain(thrown)).toMatch(/app_user_role_check/);
  });
});

describe("public API surface (no owner-privileged path)", () => {
  it("exports no raw database handle — only the two scoping wrappers", async () => {
    // If this fails, someone re-exposed an unscoped query path: a bare
    // owner-privileged query would silently read EVERY tenant's rows.
    const publicApi = await import("./index");
    expect(Object.keys(publicApi).sort()).toEqual(["withCompany", "withoutTenant"]);
  });

  it("keeps the tenancy module itself equally sealed", async () => {
    const tenancyModule = await import("./tenancy");
    expect(Object.keys(tenancyModule).sort()).toEqual(["withCompany", "withoutTenant"]);
  });

  it("fails loud (not silently unscoped) when the internal client is unconfigured", async () => {
    // Zero env vars in tests: a forgotten wrapper that somehow reached the
    // internal client would throw here, never return owner-privileged rows.
    const { getDb } = await import("./client");
    expect(() => getDb()).toThrow(/DATABASE_URL/);
  });

  it("returns zero foreign rows for every scoped read issued through the public API", async () => {
    // Belt-and-braces restatement of the isolation suite in public-API
    // terms: the only tenant-scoped entry point (withCompany) cannot see
    // another tenant's rows even with no WHERE clause at all.
    const rows = await withCompany(
      companyB,
      async (tx) => tx.select({ label: tenancyProbe.label }).from(tenancyProbe),
      testDb.db,
    );
    expect(rows.map((r) => r.label)).toEqual(["b-1"]);
  });
});

describe("withoutTenant (explicit escape hatch)", () => {
  it("sees every tenant's rows (system context, connection-owner role)", async () => {
    const rows = await withoutTenant(
      async (tx) => tx.select({ label: tenancyProbe.label }).from(tenancyProbe).orderBy(tenancyProbe.label),
      testDb.db,
    );
    expect(rows.map((r) => r.label)).toEqual(["a-1-renamed", "a-2", "b-1"]);
  });
});
