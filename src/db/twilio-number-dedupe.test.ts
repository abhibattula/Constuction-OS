/**
 * Migration 0031's pre-flight dedupe (fix round 2, review finding 10
 * caveat), on real Postgres (pglite, zero env vars).
 *
 * The dedupe only fires on a database that ALREADY holds two claimants of
 * one `company.twilio_number` — a state the same migration's UNIQUE index
 * then makes unconstructible. So this test reconstructs it the only way it
 * can (drop the index, insert the duplicates, restore it) and replays the
 * DO block READ OUT OF THE MIGRATION FILE ITSELF, so what runs here is the
 * shipped policy, not a paraphrase of it.
 *
 * The property under test is the one the reviewer's caveat named: a
 * contested number is awarded to NOBODY (the old `ORDER BY updated_at`
 * tie-break handed it to the squatter whenever the legitimate owner had
 * since saved any setting), and every cleared claim is recorded durably for
 * an operator instead of only shouted into a deploy log.
 */
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { company } from "./schema/company";
import { withCompany, withoutTenant } from "./tenancy";
import { createTestDb, type TestDb } from "@/test/db";

const MIGRATION_PATH = fileURLToPath(new URL("./migrations/0031_company-twilio-number-unique.sql", import.meta.url));

/** The migration's dedupe statement, verbatim — never a copy maintained alongside it. */
function dedupeStatement(): string {
  const statements = readFileSync(MIGRATION_PATH, "utf-8").split("--> statement-breakpoint");
  const block = statements.find((s) => s.includes("DO $$"));
  if (!block) throw new Error("0031 no longer contains a DO $$ dedupe block — this test is out of date");
  return block;
}

/** Drizzle wraps the driver error ("Failed query: ..."); the Postgres message is on `cause` — same helper webhook-events.test.ts uses. */
function errorChain(error: unknown): string {
  const parts: string[] = [];
  let current: unknown = error;
  while (current instanceof Error) {
    parts.push(current.message);
    current = current.cause;
  }
  return parts.join(" | ");
}

interface ContestedRow {
  twilio_number: string;
  claimant_company_id: string;
  resolved_at: string | null;
}

let testDb: TestDb;

beforeAll(async () => {
  testDb = await createTestDb();
}, 60_000);

afterAll(async () => {
  await testDb.close();
});

describe("0031 pre-flight dedupe", () => {
  it("clears EVERY claimant of a contested number, records each one, and leaves uncontested numbers alone", async () => {
    const contested = "+15125550199";
    const uncontested = "+15125550200";

    // Reconstruct the pre-migration state: two companies on one number
    // (the squatter first, the legitimate owner having saved a setting
    // since — the exact shape the updated_at tie-break got backwards).
    await testDb.db.execute(sql`DROP INDEX company_twilio_number_unique`);
    const ids = await withoutTenant(async (tx) => {
      const rows = await tx
        .insert(company)
        .values([
          { name: "Squatter Co", slug: "squatter-co-0031", twilioNumber: contested },
          { name: "Legitimate Co", slug: "legitimate-co-0031", twilioNumber: contested },
          { name: "Bystander Co", slug: "bystander-co-0031", twilioNumber: uncontested },
        ])
        .returning({ id: company.id });
      return { squatterId: rows[0]!.id, legitimateId: rows[1]!.id, bystanderId: rows[2]!.id };
    }, testDb.db);
    // The legitimate owner touched settings after the squat, so it carries
    // the NEWER updated_at — under the old policy this is the row that got
    // cleared and the squatter kept the number.
    await withoutTenant(
      (tx) => tx.update(company).set({ updatedAt: new Date("2026-08-01T00:00:00Z") }).where(eq(company.id, ids.legitimateId)),
      testDb.db,
    );
    await withoutTenant(
      (tx) => tx.update(company).set({ updatedAt: new Date("2026-01-01T00:00:00Z") }).where(eq(company.id, ids.squatterId)),
      testDb.db,
    );

    await testDb.db.execute(sql.raw(dedupeStatement()));

    const rows = await withoutTenant(
      (tx) => tx.select({ id: company.id, twilioNumber: company.twilioNumber }).from(company),
      testDb.db,
    );
    const numberById = new Map(rows.map((r) => [r.id, r.twilioNumber]));
    expect(numberById.get(ids.squatterId)).toBeNull();
    expect(numberById.get(ids.legitimateId)).toBeNull(); // nobody is awarded a contested number
    expect(numberById.get(ids.bystanderId)).toBe(uncontested); // an uncontested claim is untouched

    const recorded = (
      await testDb.db.execute(
        sql`select twilio_number, claimant_company_id::text as claimant_company_id, resolved_at from contested_twilio_number_claim`,
      )
    ).rows as unknown as ContestedRow[];
    expect(recorded).toHaveLength(2);
    expect(recorded.map((r) => r.claimant_company_id).sort()).toEqual([ids.legitimateId, ids.squatterId].sort());
    for (const row of recorded) {
      expect(row.twilio_number).toBe(contested);
      expect(row.resolved_at).toBeNull(); // an operator has to close it out
    }

    // The dedupe left the database in a state the security index accepts.
    await testDb.db.execute(
      sql`CREATE UNIQUE INDEX "company_twilio_number_unique" ON "company" USING btree ("twilio_number") WHERE "company"."twilio_number" is not null`,
    );
  });

  it("is an operator-only record: app_user cannot read it (no RLS policy protects it, so it is locked at the GRANT layer)", async () => {
    const companyId = await withoutTenant(async (tx) => {
      const [row] = await tx.insert(company).values({ name: "Reader Co", slug: "reader-co-0031" }).returning({ id: company.id });
      return row!.id;
    }, testDb.db);

    let thrown: unknown;
    try {
      await withCompany(companyId, (tx) => tx.execute(sql`select * from contested_twilio_number_claim`), testDb.db);
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(Error);
    expect(errorChain(thrown)).toMatch(/permission denied/i);
  });
});
