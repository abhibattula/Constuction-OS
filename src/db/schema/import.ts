import { sql } from "drizzle-orm";
import { check, index, integer, jsonb, text, uuid } from "drizzle-orm/pg-core";
import { tenantTable } from "./tenant";
import { appUser } from "./user";

/** `import_batch.type` — data-model.md: which target domain this CSV maps into. `history` (past customers/jobs) reuses the SAME target fields/apply path as `customers` (src/modules/import/customers.ts) — data-model.md defines no distinct field set for it, so this slice treats "customer history" as a customer/property import with no separate schema; documented at the point that decision is made (customers.ts). */
export const IMPORT_BATCH_TYPES = ["price_book", "customers", "history"] as const;
export type ImportBatchType = (typeof IMPORT_BATCH_TYPES)[number];

/**
 * `import_batch.status` — data-model.md state machine, US4-AS1 ("nothing
 * imports silently wrong"):
 *   `uploaded` (file presigned-uploaded to R2, batch row created, not yet
 *     parsed) -> `mapping` (parsed; a column mapping proposed — deterministic
 *     heuristics always, `claude-sonnet-5` refinement when configured — and
 *     awaiting human confirmation) -> `review` (human confirmed the mapping;
 *     ready for the human 'apply' action) -> `applied` (rows written,
 *     chunked + audited) | `failed` (parse error or an unexpected apply
 *     failure — never a silent stall, mirrors estimate.draft_status/
 *     measurement_report.status's "user-visible failure state" convention).
 * `src/modules/import/index.ts`'s `applyImportBatch` is the ONLY path that
 * writes `review -> applied` — every other status transition happens before
 * a human has reviewed anything, so this is where "nothing applies
 * unreviewed" is enforced structurally, not just by UI convention.
 */
export const IMPORT_BATCH_STATUSES = ["uploaded", "mapping", "review", "applied", "failed"] as const;
export type ImportBatchStatus = (typeof IMPORT_BATCH_STATUSES)[number];

/**
 * data-model.md "import_batch": price-book/customer CSV import with a
 * mandatory human review gate (FR-006, US4-AS1). `file_url` is an R2
 * storage key (never a public URL — the object is fetched back server-side
 * via `src/integrations/r2.ts`'s `getObjectText`, same bucket the presigned
 * upload wrote to). `mapping` (JSON) carries the CURRENT proposed/confirmed
 * column mapping plus provenance (`heuristic`/`ai`/`human`) and, when an AI
 * suggestion was involved, the `ai_event` id it was recorded against — see
 * `src/modules/import/index.ts`'s `ImportMappingRecord` for the exact shape;
 * kept as JSON (not new columns) since data-model.md specifies this field as
 * unstructured JSON and its shape is purely an implementation detail no
 * other table needs to join against. `row_count`/`unmatched_count` are
 * filled in at parse time / apply time respectively (both start `0`).
 */
export const importBatch = tenantTable(
  "import_batch",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    type: text("type", { enum: IMPORT_BATCH_TYPES }).notNull(),
    fileUrl: text("file_url").notNull(),
    status: text("status", { enum: IMPORT_BATCH_STATUSES }).notNull().default("uploaded"),
    rowCount: integer("row_count").notNull().default(0),
    unmatchedCount: integer("unmatched_count").notNull().default(0),
    mapping: jsonb("mapping"),
    createdBy: uuid("created_by")
      .notNull()
      .references(() => appUser.id),
    error: text("error"),
  },
  (t) => [
    // Polish audit C6: btree indexes for the real query shapes + every FK
    // column (Postgres does not auto-index FK referencing columns) — see
    // src/db/index-coverage.test.ts for the catalog-derived invariant.
    index("import_batch_company_id_idx").on(t.companyId),
    index("import_batch_created_by_idx").on(t.createdBy),
    check("import_batch_type_check", sql`${t.type} in ('price_book', 'customers', 'history')`),
    check(
      "import_batch_status_check",
      sql`${t.status} in ('uploaded', 'mapping', 'review', 'applied', 'failed')`,
    ),
  ],
);
