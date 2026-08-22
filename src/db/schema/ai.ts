import { sql } from "drizzle-orm";
import { check, index, integer, jsonb, text, timestamp, uuid } from "drizzle-orm/pg-core";
import { estimate, estimateLine } from "./estimate";
import { tenantTable } from "./tenant";
import { appUser } from "./user";

/** `ai_event.kind` — which AI-drafting pipeline produced this event. */
export const AI_EVENT_KINDS = [
  "estimate_draft",
  "line_suggest",
  "message_draft",
  "photo_classify",
  "import_mapping",
] as const;
export type AiEventKind = (typeof AI_EVENT_KINDS)[number];

/** `ai_event.disposition` — the human review outcome, `pending` until reviewed. */
export const AI_EVENT_DISPOSITIONS = ["pending", "accepted", "edited", "rejected"] as const;
export type AiEventDisposition = (typeof AI_EVENT_DISPOSITIONS)[number];

/**
 * Every AI generation, governed (constitution II — "AI Drafts, Humans
 * Approve"): model, input hash, output, confidence, sources, and review
 * state are ALL stored here, and every AI output is labeled/tracked
 * through this table until a human verifies it. Written by the AI gateway
 * (src/modules/ai/{client,events}.ts), never called directly by pipelines.
 *
 * "Append-only" in data-model.md describes intent (a permanent history of
 * every generation), not a FULL database-enforced invariant like
 * audit_log's: legitimate application flow updates a row twice after the
 * initial `pending` insert — once to fill `output`/`latency_ms`/
 * `token_usage` when the model call completes, and again to record
 * `disposition` once a human reviews it (`recordDisposition`). A hard
 * append-only trigger (like audit_log's) would break that flow — which
 * justifies allowing UPDATE, not DELETE (polish audit I7): migration 0034
 * adds REVOKE DELETE + a BEFORE DELETE trigger, so a stray
 * `tx.delete(aiEvent)` can never erase the constitution-VI governance
 * record while the two-phase UPDATE flow keeps working. Proven in
 * ai.test.ts.
 */
export const aiEvent = tenantTable(
  "ai_event",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    kind: text("kind", { enum: AI_EVENT_KINDS }).notNull(),
    model: text("model").notNull(),
    inputHash: text("input_hash").notNull(),
    inputRefs: jsonb("input_refs"),
    output: jsonb("output"),
    confidenceSummary: text("confidence_summary"),
    sources: jsonb("sources"),
    /**
     * FR-042 / contracts/api.md §5.2-§5.3 (T101, T102): the SERVER's verdict
     * on everything the model returned that is advisory rather than
     * quantitative — which suggested condition codes it accepted, which it
     * REJECTED and why, which conditions it applied that the model never
     * suggested, and which model-observed measurement values became
     * suggestions awaiting a human.
     *
     * A COLUMN OF ITS OWN, not a key merged into `output`. `output` is the
     * governance record of what the MODEL said (constitution II), and
     * writing the server's disagreement into it would leave no way to tell
     * the two apart afterwards — which is the only thing FR-042's "with the
     * reason, alongside those that were accepted" is asking for. Jsonb
     * rather than a table because it is written once, read whole, and never
     * queried by a field; see `AiSuggestionReview` in
     * src/jobs/estimate-draft.ts for the shape.
     *
     * NULL means the pipeline that produced this event has no advisory
     * channel (or predates one) — deliberately distinct from `{}`, which
     * would claim the server reviewed nothing.
     */
    suggestionReview: jsonb("suggestion_review"),
    disposition: text("disposition", { enum: AI_EVENT_DISPOSITIONS }).notNull().default("pending"),
    dispositionBy: uuid("disposition_by").references(() => appUser.id),
    latencyMs: integer("latency_ms"),
    tokenUsage: jsonb("token_usage"),
  },
  (t) => [
    // Polish audit C6: btree indexes for the real query shapes + every FK
    // column (Postgres does not auto-index FK referencing columns) — see
    // src/db/index-coverage.test.ts for the catalog-derived invariant.
    index("ai_event_company_kind_created_idx").on(t.companyId, t.kind, t.createdAt.desc()),
    index("ai_event_disposition_by_idx").on(t.dispositionBy),
    check(
      "ai_event_kind_check",
      sql`${t.kind} in ('estimate_draft', 'line_suggest', 'message_draft', 'photo_classify', 'import_mapping')`,
    ),
    check(
      "ai_event_disposition_check",
      sql`${t.disposition} in ('pending', 'accepted', 'edited', 'rejected')`,
    ),
  ],
);

/**
 * Weekly AI-acceptance rollup history (T078, SC-002): one row per company
 * per `ai/disposition.rollup` run, aggregating `ai_event` kinds
 * `estimate_draft`/`line_suggest` over the trailing 90 days. Persisted (not
 * computed on page load) so the acceptance TREND accrues — the /settings/ai
 * dashboard plots these rows, and `setAiDraftingDefaultOn`
 * (src/modules/ai/rollup.ts) evaluates the >=80% SC-002 gate against the
 * LATEST one. `metrics` is jsonb (see `AiAcceptanceMetrics` in
 * src/modules/ai/rollup.ts for the shape) so the aggregation can grow
 * fields without a migration per tweak.
 */
export const aiAcceptanceRollup = tenantTable(
  "ai_acceptance_rollup",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    periodStart: timestamp("period_start", { withTimezone: true }).notNull(),
    periodEnd: timestamp("period_end", { withTimezone: true }).notNull(),
    metrics: jsonb("metrics").notNull(),
    computedAt: timestamp("computed_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => [index("ai_acceptance_rollup_company_period_idx").on(t.companyId, t.periodEnd.desc())],
);

/** `job_actuals.source` — where the actual cost figure came from. */
export const JOB_ACTUALS_SOURCES = ["qbo", "manual"] as const;
export type JobActualsSource = (typeof JOB_ACTUALS_SOURCES)[number];

/**
 * Constitution VI ("Construction Memory From Day One"): this table exists
 * from day one so the estimate -> actual-cost feedback loop needs no later
 * migration, even though it stays empty until the Money slice (QBO sync)
 * lands.
 *
 * FK closure (Group F, per group-F-brief.md binding decision 1): now that
 * src/db/schema/estimate.ts exists, `estimate_id`/`estimate_line_id` carry
 * real foreign keys with `ON DELETE SET NULL` — an estimate/line being
 * removed drops the linkage rather than orphaning or blocking the delete;
 * the actual-cost row itself is never destroyed by that (constitution VI
 * data is never silently lost). This closes the TODO-FK left by Group D.
 * `estimate.ts` importing `aiEvent` from this file (for
 * `estimate_line.ai_event_id`) while this file imports `estimate`/
 * `estimateLine` from there is a deliberate circular module reference —
 * safe under ESM because `.references(() => ...)` callbacks are resolved
 * lazily, never at module-evaluation time (see also estimate.ts).
 */
export const jobActuals = tenantTable(
  "job_actuals",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    estimateId: uuid("estimate_id").references(() => estimate.id, { onDelete: "set null" }),
    estimateLineId: uuid("estimate_line_id").references(() => estimateLine.id, { onDelete: "set null" }),
    actualCostCents: integer("actual_cost_cents").notNull(),
    source: text("source", { enum: JOB_ACTUALS_SOURCES }).notNull(),
    period: text("period").notNull(),
  },
  (t) => [
    index("job_actuals_company_id_idx").on(t.companyId),
    index("job_actuals_estimate_id_idx").on(t.estimateId),
    index("job_actuals_estimate_line_id_idx").on(t.estimateLineId),
    check("job_actuals_source_check", sql`${t.source} in ('qbo', 'manual')`),
  ],
);
