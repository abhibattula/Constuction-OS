/**
 * audit_log integration proof, on real Postgres (pglite, zero env vars):
 * rows write successfully via `writeAudit`, RLS isolates them per tenant
 * like any other tenant table, and — the property specific to this table —
 * UPDATE/DELETE are rejected at the database layer, as the non-privileged
 * `app_user` role AND as the (owner) connection role, proving the trigger
 * (not just the GRANT) is doing real work.
 */
import { eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { writeAudit } from "@/modules/audit";
import { createTestDb, type TestDb } from "@/test/db";
import { company } from "./company";
import { auditLog } from "./audit";
import { appUser } from "./user";
import { withCompany, withoutTenant } from "../tenancy";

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
let companyId: string;

beforeAll(async () => {
  testDb = await createTestDb();
  companyId = await withoutTenant(async (tx) => {
    const [row] = await tx
      .insert(company)
      .values({ name: "Delta Roofing", slug: "delta-roofing" })
      .returning({ id: company.id });
    return row!.id;
  }, testDb.db);
}, 60_000);

afterAll(async () => {
  await testDb.close();
});

describe("audit_log schema", () => {
  it("enables RLS and carries the standard tenant-isolation policy", async () => {
    const rls = await testDb.db.execute(
      sql`select relrowsecurity from pg_class where relname = 'audit_log'`,
    );
    expect(rls.rows).toEqual([{ relrowsecurity: true }]);

    const policies = await testDb.db.execute(
      sql`select polname from pg_policy where polname = 'audit_log_tenant_isolation'`,
    );
    expect(policies.rows).toEqual([{ polname: "audit_log_tenant_isolation" }]);
  });
});

describe("writeAudit", () => {
  it("inserts a row inside the caller's transaction", async () => {
    const entityId = "11111111-1111-4111-8111-111111111111";
    await withCompany(
      companyId,
      async (tx) => {
        await writeAudit(tx, {
          companyId,
          entityType: "lead",
          entityId,
          action: "stage_changed",
          previousValue: { stage: "new" },
          newValue: { stage: "contacted" },
        });
      },
      testDb.db,
    );

    const rows = await withCompany(
      companyId,
      (tx) => tx.select().from(auditLog).where(eq(auditLog.entityId, entityId)),
      testDb.db,
    );
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      entityType: "lead",
      action: "stage_changed",
      previousValue: { stage: "new" },
      newValue: { stage: "contacted" },
      actorUserId: null,
    });
  });

  it("records the actor when provided", async () => {
    const entityId = "22222222-2222-4222-8222-222222222222";
    const actorUserId = await withCompany(
      companyId,
      async (tx) => {
        const [row] = await tx
          .insert(appUser)
          .values({ companyId, email: "actor@delta-roofing.test", name: "Actor", role: "owner_office" })
          .returning({ id: appUser.id });
        return row!.id;
      },
      testDb.db,
    );
    await withCompany(
      companyId,
      (tx) =>
        writeAudit(tx, {
          companyId,
          entityType: "estimate",
          entityId,
          action: "created",
          actorUserId,
        }),
      testDb.db,
    );

    const rows = await withCompany(
      companyId,
      (tx) => tx.select({ actorUserId: auditLog.actorUserId }).from(auditLog).where(eq(auditLog.entityId, entityId)),
      testDb.db,
    );
    expect(rows).toEqual([{ actorUserId }]);
  });

  it("is isolated per tenant like any other tenant table", async () => {
    const otherCompanyId = await withoutTenant(async (tx) => {
      const [row] = await tx
        .insert(company)
        .values({ name: "Echo Exteriors", slug: "echo-exteriors" })
        .returning({ id: company.id });
      return row!.id;
    }, testDb.db);

    await withCompany(
      otherCompanyId,
      (tx) =>
        writeAudit(tx, {
          companyId: otherCompanyId,
          entityType: "lead",
          entityId: "44444444-4444-4444-8444-444444444444",
          action: "created",
        }),
      testDb.db,
    );

    const seenByOriginal = await withCompany(
      companyId,
      (tx) => tx.select({ entityId: auditLog.entityId }).from(auditLog).where(eq(auditLog.entityId, "44444444-4444-4444-8444-444444444444")),
      testDb.db,
    );
    expect(seenByOriginal).toEqual([]);
  });
});

describe("append-only enforcement", () => {
  it("rejects UPDATE as the app_user role (GRANT-layer)", async () => {
    let thrown: unknown;
    try {
      await withCompany(
        companyId,
        (tx) => tx.execute(sql`update audit_log set action = 'tampered' where company_id = ${companyId}`),
        testDb.db,
      );
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(Error);
    expect(errorChain(thrown)).toMatch(/permission denied/i);
  });

  it("rejects DELETE as the app_user role (GRANT-layer)", async () => {
    let thrown: unknown;
    try {
      await withCompany(
        companyId,
        (tx) => tx.execute(sql`delete from audit_log where company_id = ${companyId}`),
        testDb.db,
      );
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(Error);
    expect(errorChain(thrown)).toMatch(/permission denied/i);
  });

  it("rejects UPDATE even as the privileged connection role (trigger-layer)", async () => {
    let thrown: unknown;
    try {
      await withoutTenant(
        (tx) => tx.execute(sql`update audit_log set action = 'tampered' where company_id = ${companyId}`),
        testDb.db,
      );
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(Error);
    expect(errorChain(thrown)).toMatch(/append-only/i);
  });

  it("rejects DELETE even as the privileged connection role (trigger-layer)", async () => {
    let thrown: unknown;
    try {
      await withoutTenant(
        (tx) => tx.execute(sql`delete from audit_log where company_id = ${companyId}`),
        testDb.db,
      );
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(Error);
    expect(errorChain(thrown)).toMatch(/append-only/i);
  });
});
