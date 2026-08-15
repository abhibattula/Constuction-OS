import { sql } from "drizzle-orm";
import { check, index, text, timestamp, uniqueIndex, uuid } from "drizzle-orm/pg-core";
import { tenantTable } from "./tenant";
import { appUser } from "./user";

/**
 * Name of the partial unique index below (code review fix round 1,
 * IMPORTANT 4) — referenced by src/modules/export/index.ts's
 * `isExportJobLiveUniqueViolation` to recognize this specific race (never
 * a coincidental, unrelated unique violation), same pattern as
 * src/db/schema/proposal.ts's `proposal_estimate_id_live_unique` /
 * src/db/schema/payment.ts's `PAYMENT_CONTRACT_LIVE_UNIQUE_INDEX`.
 */
export const EXPORT_JOB_LIVE_UNIQUE_INDEX = "export_job_company_id_live_unique";

/**
 * `export_job.status` — data-model.md: `queued` (row created, `export/
 * requested` enqueued) -> `building` (the bundle builder is running) ->
 * `ready` (uploaded to R2, `bundle_url` + `expires_at` set, requester
 * notified) | `failed` (never a silent stall — same "user-visible failure
 * state" convention every other async job in this codebase follows).
 */
export const EXPORT_JOB_STATUSES = ["queued", "building", "ready", "failed"] as const;
export type ExportJobStatus = (typeof EXPORT_JOB_STATUSES)[number];

/**
 * data-model.md "export_job" (FR-018 — constitutional, free/complete/
 * structured, no fee gate): one row per export request.
 * `bundle_url`/`expires_at` are set together once the ZIP is uploaded to R2
 * and presigned (7-day expiry, `src/modules/export/index.ts`). `error` is
 * not in data-model.md's terse field list but mirrors `import_batch.error`
 * and `estimate.draft_error` — the same "a failed async job must leave a
 * human-readable reason on the record it failed, not just a bare `failed`
 * status" convention this codebase applies everywhere else; documented here
 * as a deliberate, minimal addition rather than a deviation.
 *
 * DB-ENFORCED "at most one LIVE export per company" invariant (code review
 * fix round 1, IMPORTANT 4): a plain SELECT-then-INSERT check inside one
 * transaction does NOT by itself prevent two concurrent `createExportJob`
 * calls from both reading "no live export yet" before either commits —
 * Postgres's default READ COMMITTED isolation lets both transactions'
 * SELECTs run against the same pre-insert snapshot. The partial unique
 * index below closes that race the same way
 * `PAYMENT_CONTRACT_LIVE_UNIQUE_INDEX` (src/db/schema/payment.ts) and
 * `proposal_estimate_id_live_unique` (src/db/schema/proposal.ts) already
 * do for their own "at most one live X" invariants: at most one row per
 * `company_id` may have `status IN ('queued', 'building')` at any time. A
 * losing concurrent insert gets a unique-violation Postgres error, which
 * `src/modules/export/index.ts`'s `createExportJob` catches and turns into
 * the same clean `ExportDomainError("rate_limited")` a non-racing caller
 * would see from the in-transaction pre-check.
 */
export const exportJob = tenantTable(
  "export_job",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    requestedBy: uuid("requested_by")
      .notNull()
      .references(() => appUser.id),
    status: text("status", { enum: EXPORT_JOB_STATUSES }).notNull().default("queued"),
    bundleUrl: text("bundle_url"),
    expiresAt: timestamp("expires_at", { withTimezone: true }),
    error: text("error"),
  },
  (t) => [
    // Polish audit C6: btree indexes for the real query shapes + every FK
    // column (Postgres does not auto-index FK referencing columns) — see
    // src/db/index-coverage.test.ts for the catalog-derived invariant.
    index("export_job_company_created_idx").on(t.companyId, t.createdAt.desc()),
    index("export_job_requested_by_idx").on(t.requestedBy),
    check("export_job_status_check", sql`${t.status} in ('queued', 'building', 'ready', 'failed')`),
    // Partial unique index: at most one live (queued/building) export per
    // company, enforced by Postgres regardless of transaction interleaving
    // (see the docstring above).
    uniqueIndex(EXPORT_JOB_LIVE_UNIQUE_INDEX)
      .on(t.companyId)
      .where(sql`${t.status} in ('queued', 'building')`),
  ],
);
