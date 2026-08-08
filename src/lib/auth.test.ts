/**
 * Auth helpers in no-keys mode + pure functions (per plan: no live Clerk
 * account is ever required), plus a pglite integration proof that
 * `scopedToAssignments` composes with RLS for FR-021.
 */
import { and, sql } from "drizzle-orm";
import { text, uuid } from "drizzle-orm/pg-core";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { company } from "@/db/schema/company";
import { customer } from "@/db/schema/customer";
import { estimate } from "@/db/schema/estimate";
import { lead } from "@/db/schema/lead";
import { property } from "@/db/schema/property";
import { tenantTable } from "@/db/schema/tenant";
import { appUser } from "@/db/schema/user";
import { withCompany, withoutTenant } from "@/db/tenancy";
import { createTestDb, type TestDb } from "@/test/db";
import {
  AuthError,
  getSession,
  requireRole,
  requireSession,
  scopedToAssignments,
  type Session,
} from "./auth";
import { parseEnv } from "./env";

const DEV_COMPANY_ID = "11111111-2222-4333-8444-555555555555";
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const emptyEnv = parseEnv({});
const devEnv = parseEnv({
  DEV_COMPANY_ID,
  DEV_USER_EMAIL: "dev@example.test",
});

describe("getSession (dev/no-keys mode)", () => {
  it("returns null with zero env vars", async () => {
    await expect(getSession(emptyEnv)).resolves.toBeNull();
  });

  it("returns null when only one of DEV_COMPANY_ID/DEV_USER_EMAIL is set", async () => {
    await expect(getSession(parseEnv({ DEV_COMPANY_ID }))).resolves.toBeNull();
    await expect(getSession(parseEnv({ DEV_USER_EMAIL: "dev@example.test" }))).resolves.toBeNull();
  });

  it("builds a dev session from DEV_COMPANY_ID + DEV_USER_EMAIL, defaulting to owner_office", async () => {
    const session = await getSession(devEnv);
    expect(session).not.toBeNull();
    expect(session?.companyId).toBe(DEV_COMPANY_ID);
    expect(session?.role).toBe("owner_office");
    expect(session?.userId).toMatch(UUID_RE);
  });

  it("derives a deterministic userId from the email", async () => {
    const first = await getSession(devEnv);
    const second = await getSession(devEnv);
    expect(first?.userId).toBe(second?.userId);

    const other = await getSession(
      parseEnv({ DEV_COMPANY_ID, DEV_USER_EMAIL: "someone-else@example.test" }),
    );
    expect(other?.userId).not.toBe(first?.userId);
  });

  it("respects DEV_USER_ROLE=sales", async () => {
    const session = await getSession(
      parseEnv({ DEV_COMPANY_ID, DEV_USER_EMAIL: "rep@example.test", DEV_USER_ROLE: "sales" }),
    );
    expect(session?.role).toBe("sales");
  });

  it("rejects an invalid DEV_COMPANY_ID at env parse time", () => {
    expect(() => parseEnv({ DEV_COMPANY_ID: "not-a-uuid" })).toThrow();
  });

  it("NEVER returns a dev session in production, even with dev vars set", async () => {
    const prodEnv = parseEnv({
      NODE_ENV: "production",
      DEV_COMPANY_ID,
      DEV_USER_EMAIL: "dev@example.test",
      DEV_USER_ROLE: "owner_office",
    });
    await expect(getSession(prodEnv)).resolves.toBeNull();
    await expect(requireSession(prodEnv)).rejects.toMatchObject({ reason: "unauthenticated" });
  });

  it("returns the dev session under non-production NODE_ENV values", async () => {
    for (const nodeEnv of ["development", "test"]) {
      const session = await getSession(
        parseEnv({ NODE_ENV: nodeEnv, DEV_COMPANY_ID, DEV_USER_EMAIL: "dev@example.test" }),
      );
      expect(session?.companyId).toBe(DEV_COMPANY_ID);
    }
  });

  it("gives Clerk precedence over dev vars — no dev-session fallback once keys exist", async () => {
    // Clerk configured (but resolvable to nothing here: no database to map
    // an org onto) + dev vars present: the result must be null, proving the
    // dev session can never leak out of a keyed environment.
    const mixed = parseEnv({
      CLERK_PUBLISHABLE_KEY: "pk_test_x",
      CLERK_SECRET_KEY: "sk_test_x",
      DEV_COMPANY_ID,
      DEV_USER_EMAIL: "dev@example.test",
    });
    await expect(getSession(mixed)).resolves.toBeNull();
  });
});

describe("requireSession / requireRole", () => {
  it("requireSession throws AuthError(unauthenticated) with no session", async () => {
    await expect(requireSession(emptyEnv)).rejects.toMatchObject({
      name: "AuthError",
      reason: "unauthenticated",
    });
  });

  it("requireSession resolves the dev session", async () => {
    await expect(requireSession(devEnv)).resolves.toMatchObject({ companyId: DEV_COMPANY_ID });
  });

  it("requireRole passes on an exact role match", async () => {
    await expect(requireRole("owner_office", devEnv)).resolves.toMatchObject({
      role: "owner_office",
    });
  });

  it("requireRole throws AuthError(forbidden) on a role mismatch", async () => {
    await expect(requireRole("sales", devEnv)).rejects.toMatchObject({
      name: "AuthError",
      reason: "forbidden",
    });
    await expect(requireRole("sales", devEnv)).rejects.toBeInstanceOf(AuthError);
  });

  it("requireRole throws unauthenticated before forbidden when there is no session", async () => {
    await expect(requireRole("owner_office", emptyEnv)).rejects.toMatchObject({
      reason: "unauthenticated",
    });
  });
});

/**
 * Probe tenant table with the FR-021 assignment columns. Leads/estimates
 * will satisfy the same structural contract when they land.
 */
const assignmentProbe = tenantTable("assignment_probe", {
  id: uuid("id").primaryKey().defaultRandom(),
  title: text("title").notNull(),
  assignedUserId: uuid("assigned_user_id"),
  createdBy: uuid("created_by"),
});

function sessionFor(role: Session["role"], userId: string, companyId: string): Session {
  return { userId, companyId, role };
}

describe("scopedToAssignments (pure)", () => {
  const owner = sessionFor("owner_office", "5f0d1f64-0000-4000-8000-000000000001", DEV_COMPANY_ID);
  const sales = sessionFor("sales", "5f0d1f64-0000-4000-8000-000000000002", DEV_COMPANY_ID);

  it("returns undefined (no extra filter) for owner_office", () => {
    expect(scopedToAssignments(owner, assignmentProbe)).toBeUndefined();
  });

  it("returns a filter fragment for sales", () => {
    expect(scopedToAssignments(sales, assignmentProbe)).toBeDefined();
  });

  it("works with a table exposing only assigned_user_id", () => {
    expect(
      scopedToAssignments(sales, { assignedUserId: assignmentProbe.assignedUserId }),
    ).toBeDefined();
  });

  it("works with a table exposing only created_by", () => {
    expect(scopedToAssignments(sales, { createdBy: assignmentProbe.createdBy })).toBeDefined();
  });

  it("fails closed: throws for a sales session when no assignment column exists", () => {
    expect(() => scopedToAssignments(sales, {})).toThrow(/refusing to return an unscoped filter/);
  });
});

describe("scopedToAssignments (against pglite, composed with RLS)", () => {
  let testDb: TestDb;
  let companyId: string;
  let repOne: string;
  let repTwo: string;

  beforeAll(async () => {
    testDb = await createTestDb();
    const { db } = testDb;

    // Same canonical tenant-table DDL as tenancy.test.ts (see there).
    await db.execute(sql`
      CREATE TABLE "assignment_probe" (
        "company_id" uuid NOT NULL,
        "created_at" timestamp with time zone DEFAULT now() NOT NULL,
        "updated_at" timestamp with time zone DEFAULT now() NOT NULL,
        "id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
        "title" text NOT NULL,
        "assigned_user_id" uuid,
        "created_by" uuid,
        CONSTRAINT "assignment_probe_company_id_company_id_fk" FOREIGN KEY ("company_id") REFERENCES "public"."company"("id")
      )
    `);
    await db.execute(sql`ALTER TABLE "assignment_probe" ENABLE ROW LEVEL SECURITY`);
    await db.execute(sql`
      CREATE POLICY "assignment_probe_tenant_isolation" ON "assignment_probe"
        AS PERMISSIVE FOR ALL TO "app_user"
        USING (company_id = nullif(current_setting('app.company_id', true), '')::uuid)
        WITH CHECK (company_id = nullif(current_setting('app.company_id', true), '')::uuid)
    `);

    ({ companyId, repOne, repTwo } = await withoutTenant(async (tx) => {
      const [c] = await tx
        .insert(company)
        .values({ name: "Charlie Roofing", slug: "charlie-roofing" })
        .returning({ id: company.id });
      const reps = await tx
        .insert(appUser)
        .values([
          { companyId: c!.id, email: "rep1@charlie.test", name: "Rep One", role: "sales" },
          { companyId: c!.id, email: "rep2@charlie.test", name: "Rep Two", role: "sales" },
        ])
        .returning({ id: appUser.id });
      return { companyId: c!.id, repOne: reps[0]!.id, repTwo: reps[1]!.id };
    }, testDb.db));

    await withCompany(
      companyId,
      async (tx) => {
        await tx.insert(assignmentProbe).values([
          { companyId, title: "assigned-to-rep1", assignedUserId: repOne },
          { companyId, title: "assigned-to-rep2", assignedUserId: repTwo },
          { companyId, title: "created-by-rep1", assignedUserId: null, createdBy: repOne },
          { companyId, title: "unassigned", assignedUserId: null, createdBy: null },
        ]);
      },
      testDb.db,
    );
  }, 60_000);

  afterAll(async () => {
    await testDb.close();
  });

  it("sales sees only rows assigned to them or created by them (FR-021)", async () => {
    const session = sessionFor("sales", repOne, companyId);
    const rows = await withCompany(
      companyId,
      async (tx) =>
        tx
          .select({ title: assignmentProbe.title })
          .from(assignmentProbe)
          .where(scopedToAssignments(session, assignmentProbe))
          .orderBy(assignmentProbe.title),
      testDb.db,
    );
    expect(rows.map((r) => r.title)).toEqual(["assigned-to-rep1", "created-by-rep1"]);
  });

  it("owner_office sees every row in the tenant (no extra filter)", async () => {
    const session = sessionFor("owner_office", repOne, companyId);
    const rows = await withCompany(
      companyId,
      async (tx) =>
        tx
          .select({ title: assignmentProbe.title })
          .from(assignmentProbe)
          .where(scopedToAssignments(session, assignmentProbe))
          .orderBy(assignmentProbe.title),
      testDb.db,
    );
    expect(rows.map((r) => r.title)).toEqual([
      "assigned-to-rep1",
      "assigned-to-rep2",
      "created-by-rep1",
      "unassigned",
    ]);
  });

  it("composes with other where conditions via and(...)", async () => {
    const session = sessionFor("sales", repTwo, companyId);
    const rows = await withCompany(
      companyId,
      async (tx) =>
        tx
          .select({ title: assignmentProbe.title })
          .from(assignmentProbe)
          .where(
            and(
              scopedToAssignments(session, assignmentProbe),
              sql`${assignmentProbe.title} like 'assigned-%'`,
            ),
          ),
      testDb.db,
    );
    expect(rows.map((r) => r.title)).toEqual(["assigned-to-rep2"]);
  });
});

/**
 * T091 (group-I-brief.md): the SAME FR-021 visibility proof as above, but
 * against the REAL `lead`/`estimate` tables rather than the synthetic
 * `assignment_probe` fixture — proves the production schema, not just the
 * helper's contract in isolation, gives a sales user only their own
 * assigned leads and their own created estimates, with another rep's rows
 * (and another company's rows entirely) genuinely invisible.
 */
describe("scopedToAssignments against real lead/estimate tables (T091)", () => {
  let testDb: TestDb;
  let companyId: string;
  let otherCompanyId: string;
  let repOne: string;
  let repTwo: string;
  let propertyId: string;
  let customerId: string;

  beforeAll(async () => {
    testDb = await createTestDb();
    const { db } = testDb;

    const setup = await withoutTenant(async (tx) => {
      const [c] = await tx.insert(company).values({ name: "Foxtrot Roofing", slug: "foxtrot-roofing" }).returning({ id: company.id });
      const [other] = await tx.insert(company).values({ name: "Golf Roofing", slug: "golf-roofing" }).returning({ id: company.id });
      const reps = await tx
        .insert(appUser)
        .values([
          { companyId: c!.id, email: "rep1@foxtrot.test", name: "Rep One", role: "sales" },
          { companyId: c!.id, email: "rep2@foxtrot.test", name: "Rep Two", role: "sales" },
        ])
        .returning({ id: appUser.id });
      const [cust] = await tx.insert(customer).values({ companyId: c!.id, primaryName: "Scope Test Customer" }).returning({ id: customer.id });
      const [prop] = await tx
        .insert(property)
        .values({ companyId: c!.id, customerId: cust!.id, addressLine1: "1 Scope Ln", city: "Testville", state: "TX", zip: "78700" })
        .returning({ id: property.id });
      return {
        companyId: c!.id,
        otherCompanyId: other!.id,
        repOne: reps[0]!.id,
        repTwo: reps[1]!.id,
        propertyId: prop!.id,
        customerId: cust!.id,
      };
    }, db);
    companyId = setup.companyId;
    otherCompanyId = setup.otherCompanyId;
    repOne = setup.repOne;
    repTwo = setup.repTwo;
    propertyId = setup.propertyId;
    customerId = setup.customerId;

    await withCompany(
      companyId,
      async (tx) => {
        await tx.insert(lead).values([
          { companyId, customerId, propertyId, assignedUserId: repOne, source: "manual", stage: "new" },
          { companyId, customerId, propertyId, assignedUserId: repTwo, source: "manual", stage: "new" },
          { companyId, customerId, propertyId, assignedUserId: null, source: "manual", stage: "new" },
        ]);
        await tx.insert(estimate).values([
          { companyId, propertyId, createdBy: repOne, jobType: "replacement", revision: 1, status: "draft", taxRateBps: 0 },
          { companyId, propertyId, createdBy: repTwo, jobType: "replacement", revision: 1, status: "draft", taxRateBps: 0 },
        ]);
      },
      testDb.db,
    );
  }, 60_000);

  afterAll(async () => {
    await testDb.close();
  });

  it("a sales session sees only leads ASSIGNED to them, not another rep's or unassigned leads", async () => {
    const session = sessionFor("sales", repOne, companyId);
    const rows = await withCompany(
      companyId,
      (tx) => tx.select({ assignedUserId: lead.assignedUserId }).from(lead).where(scopedToAssignments(session, lead)),
      testDb.db,
    );
    expect(rows).toEqual([{ assignedUserId: repOne }]);
  });

  it("owner_office sees every lead in the company, assigned or not", async () => {
    const session = sessionFor("owner_office", repOne, companyId);
    const rows = await withCompany(
      companyId,
      (tx) => tx.select({ assignedUserId: lead.assignedUserId }).from(lead).where(scopedToAssignments(session, lead)),
      testDb.db,
    );
    expect(rows).toHaveLength(3);
  });

  it("a sales session sees only estimates they CREATED, not another rep's", async () => {
    const session = sessionFor("sales", repTwo, companyId);
    const rows = await withCompany(
      companyId,
      (tx) => tx.select({ createdBy: estimate.createdBy }).from(estimate).where(scopedToAssignments(session, estimate)),
      testDb.db,
    );
    expect(rows).toEqual([{ createdBy: repTwo }]);
  });

  it("owner_office sees every estimate in the company", async () => {
    const session = sessionFor("owner_office", repTwo, companyId);
    const rows = await withCompany(
      companyId,
      (tx) => tx.select({ createdBy: estimate.createdBy }).from(estimate).where(scopedToAssignments(session, estimate)),
      testDb.db,
    );
    expect(rows).toHaveLength(2);
  });

  it("RLS composes with the assignment scope: a session in a DIFFERENT company sees nothing at all, regardless of role", async () => {
    // otherCompanyId has no leads/estimates of its own — this proves the
    // tenant boundary independently of the assignment filter (RLS alone
    // already returns zero rows before scopedToAssignments even applies).
    const session = sessionFor("owner_office", repOne, otherCompanyId);
    const rows = await withCompany(
      otherCompanyId,
      (tx) => tx.select({ id: lead.id }).from(lead).where(scopedToAssignments(session, lead)),
      testDb.db,
    );
    expect(rows).toEqual([]);
  });
});
