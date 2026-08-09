import { sql } from "drizzle-orm";
import { check, text, timestamp, uuid } from "drizzle-orm/pg-core";
import { tenantTable } from "./tenant";
import { appUser } from "./user";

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
  (t) => [check("export_job_status_check", sql`${t.status} in ('queued', 'building', 'ready', 'failed')`)],
);
