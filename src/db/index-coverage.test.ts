/**
 * Index coverage invariant (polish audit C6) — sibling to
 * rls-coverage.test.ts's catalog-derived pattern: EVERY foreign-key column
 * in the schema MUST be the LEADING column of at least one index. Postgres
 * does not auto-index FK referencing columns, and before this invariant the
 * schema shipped with zero performance indexes — every FK used in a
 * WHERE/ORDER BY (message.conversation_id, estimate_line.estimate_id,
 * lead.company_id, the audit_log rate-limiter scan, ...) was a sequential
 * scan that degraded continuously as a tenant's data grew. A future task
 * that adds an FK column without a supporting index fails THIS test, not a
 * per-table assertion nobody thought to write.
 *
 * Partial and expression indexes count as long as the FK column is the
 * leading REAL column (e.g. price_book_item's functional dedupe index leads
 * with company_id) — the goal is "no FK lookup is a full-table scan," and a
 * partial index that matches the live-rows query shape does that job; the
 * rare full-table FK integrity walk (e.g. deleting a company) is not a
 * request-path concern.
 *
 * Runs on real Postgres (pglite, zero env vars) against the actual migrated
 * schema — not a mock of the catalog.
 */
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createTestDb, type TestDb } from "@/test/db";

let testDb: TestDb;

beforeAll(async () => {
  testDb = await createTestDb();
}, 60_000);

afterAll(async () => {
  await testDb.close();
});

interface FkCoverageRow {
  table_name: string;
  column_name: string;
  has_leading_index: boolean;
}

describe("every foreign-key column has a supporting index (catalog-derived)", () => {
  it("passes for the full migrated schema", async () => {
    const result = await testDb.db.execute(sql`
      select
        cls.relname as table_name,
        att.attname as column_name,
        exists (
          select 1
          from pg_index idx
          where idx.indrelid = con.conrelid
            and idx.indkey[0] = att.attnum
        ) as has_leading_index
      from pg_constraint con
      join pg_class cls on cls.oid = con.conrelid
      join pg_namespace ns on ns.oid = cls.relnamespace
      join unnest(con.conkey) with ordinality as k(attnum, ord) on k.ord = 1
      join pg_attribute att on att.attrelid = con.conrelid and att.attnum = k.attnum
      where con.contype = 'f'
        and ns.nspname = 'public'
      order by cls.relname, att.attname
    `);
    const rows = result.rows as unknown as FkCoverageRow[];

    // Sanity: the query itself must find FK columns, or this test would
    // trivially "pass" on an empty set and prove nothing.
    expect(rows.length).toBeGreaterThan(20);
    expect(rows.map((r) => `${r.table_name}.${r.column_name}`)).toEqual(
      expect.arrayContaining([
        "lead.company_id",
        "message.conversation_id",
        "estimate_line.estimate_id",
        "proposal_event.proposal_id",
        "payment.contract_id",
        "audit_log.company_id",
      ]),
    );

    const uncovered = rows.filter((r) => !r.has_leading_index).map((r) => `${r.table_name}.${r.column_name}`);
    expect(uncovered, `FK columns with no supporting index (add one in the table's schema extraConfig): ${uncovered.join(", ")}`).toEqual([]);
  });

  it("carries the specific indexes the polish audit named (spot checks, not the invariant itself)", async () => {
    const result = await testDb.db.execute(sql`select indexname from pg_indexes where schemaname = 'public'`);
    const names = (result.rows as unknown as { indexname: string }[]).map((r) => r.indexname);
    for (const expected of [
      "lead_company_deleted_created_idx",
      "conversation_lead_id_idx",
      "message_conversation_created_idx",
      "proposal_event_proposal_created_idx",
      "estimate_line_estimate_id_idx",
      "estimate_company_deleted_updated_idx",
      "notification_user_created_idx",
      "customer_company_dedupe_fingerprint_idx",
      "property_customer_id_idx",
      "assembly_item_assembly_id_idx",
      "audit_log_company_entity_action_at_idx",
      "payment_contract_status_idx",
      "price_book_item_company_lower_name_unit_idx",
    ]) {
      expect(names, expected).toContain(expected);
    }
  });
});

/**
 * Migration 0032's header comment states how many `CREATE INDEX` statements
 * follow it — a real operational number, because they run WITHOUT
 * CONCURRENTLY and the count is what an operator sizes the maintenance
 * window against. It said 68; the file holds 67. Three documents
 * (`runbooks.md`, `known-limitations.md` 7.3, `launch-gates.md` 6.3)
 * inherited the wrong figure from it.
 *
 * The count is easy to get wrong by hand — a naive `grep -c "CREATE INDEX"`
 * over the file reports 69, because the header comment itself mentions the
 * phrase twice. This derives it from the statements.
 */
const PERF_MIGRATION = readFileSync(
  fileURLToPath(new URL("./migrations/0032_performance-indexes.sql", import.meta.url)),
  "utf8",
);

describe("migration 0032 counts its own statements correctly", () => {
  it("the header's figure is the number of CREATE INDEX statements in the file", () => {
    const statements = PERF_MIGRATION.split("--> statement-breakpoint")
      .map((chunk) =>
        chunk
          .split("\n")
          .filter((line) => !line.trim().startsWith("--"))
          .join("\n")
          .trim(),
      )
      .filter((chunk) => chunk.length > 0);
    const created = statements.filter((s) => s.toUpperCase().startsWith("CREATE INDEX"));

    // Every statement in this file is a CREATE INDEX — if that ever stops
    // being true, the header's phrasing needs revisiting too.
    expect(created).toHaveLength(statements.length);

    const claimed = /these\s+(\d+)\s*\r?\n--\s*CREATE INDEX statements/.exec(PERF_MIGRATION)?.[1];
    expect(claimed, "migration 0032's header no longer states a count").toBeDefined();
    expect(Number(claimed)).toBe(created.length);
  });
});
