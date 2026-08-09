/**
 * ai_event / job_actuals DB-level delete protection (polish audit I7,
 * migration 0034), on real Postgres (pglite, zero env vars) — the same
 * two-layer proof audit.test.ts runs for audit_log: the GRANT layer
 * rejects as `app_user`, and the trigger layer rejects even as the
 * privileged connection role. ai_event's legitimate two-phase flow
 * (complete + disposition = UPDATEs) must KEEP working — only DELETE is
 * blocked; job_actuals (schema-only until the Money slice) is fully
 * append-only.
 */
import { eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { aiEvent, jobActuals } from "./ai";
import { company } from "./company";
import { withCompany, withoutTenant } from "../tenancy";
import { createTestDb, type TestDb } from "@/test/db";

/** Flatten an error's `cause` chain into one searchable string (same helper shape as audit.test.ts). */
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
let aiEventId: string;
let jobActualsId: string;

beforeAll(async () => {
  testDb = await createTestDb();
  companyId = await withoutTenant(async (tx) => {
    const [row] = await tx.insert(company).values({ name: "Guard Co", slug: "guard-co-ai" }).returning({ id: company.id });
    return row!.id;
  }, testDb.db);

  await withCompany(
    companyId,
    async (tx) => {
      const [event] = await tx
        .insert(aiEvent)
        .values({ companyId, kind: "estimate_draft", model: "claude-opus-5", inputHash: "hash-guard", disposition: "pending" })
        .returning({ id: aiEvent.id });
      aiEventId = event!.id;
      const [actual] = await tx
        .insert(jobActuals)
        .values({ companyId, actualCostCents: 123_45, source: "manual", period: "2026-08" })
        .returning({ id: jobActuals.id });
      jobActualsId = actual!.id;
    },
    testDb.db,
  );
}, 60_000);

afterAll(async () => {
  await testDb.close();
});

describe("ai_event — UPDATE permitted, DELETE blocked (I7)", () => {
  it("still allows the legitimate two-phase flow: completion + disposition UPDATEs", async () => {
    await withCompany(
      companyId,
      async (tx) => {
        await tx.update(aiEvent).set({ output: { lines: [] }, latencyMs: 42 }).where(eq(aiEvent.id, aiEventId));
        await tx.update(aiEvent).set({ disposition: "accepted" }).where(eq(aiEvent.id, aiEventId));
      },
      testDb.db,
    );
    const [row] = await withCompany(companyId, (tx) => tx.select({ disposition: aiEvent.disposition }).from(aiEvent).where(eq(aiEvent.id, aiEventId)), testDb.db);
    expect(row?.disposition).toBe("accepted");
  });

  it("rejects DELETE as the app_user role (GRANT layer)", async () => {
    let thrown: unknown;
    try {
      await withCompany(companyId, (tx) => tx.execute(sql`delete from ai_event where company_id = ${companyId}`), testDb.db);
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(Error);
    expect(errorChain(thrown)).toMatch(/permission denied/i);
  });

  it("rejects DELETE even as the privileged connection role (trigger layer)", async () => {
    let thrown: unknown;
    try {
      await withoutTenant((tx) => tx.execute(sql`delete from ai_event where company_id = ${companyId}`), testDb.db);
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(Error);
    expect(errorChain(thrown)).toMatch(/cannot be deleted/i);
  });
});

describe("job_actuals — fully append-only (I7)", () => {
  it("rejects UPDATE as the app_user role (GRANT layer)", async () => {
    let thrown: unknown;
    try {
      await withCompany(companyId, (tx) => tx.execute(sql`update job_actuals set actual_cost_cents = 1 where company_id = ${companyId}`), testDb.db);
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(Error);
    expect(errorChain(thrown)).toMatch(/permission denied/i);
  });

  it("rejects UPDATE and DELETE even as the privileged connection role (trigger layer)", async () => {
    for (const stmt of [
      sql`update job_actuals set actual_cost_cents = 1 where id = ${jobActualsId}`,
      sql`delete from job_actuals where id = ${jobActualsId}`,
    ]) {
      let thrown: unknown;
      try {
        await withoutTenant((tx) => tx.execute(stmt), testDb.db);
      } catch (error) {
        thrown = error;
      }
      expect(thrown).toBeInstanceOf(Error);
      expect(errorChain(thrown)).toMatch(/append-only/i);
    }
  });
});
