import { sql } from "drizzle-orm";
import { check, integer, jsonb, text, uuid } from "drizzle-orm/pg-core";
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
 * every generation), not a database-enforced invariant like audit_log's:
 * legitimate application flow updates a row twice after the initial
 * `pending` insert — once to fill `output`/`latency_ms`/`token_usage` when
 * the model call completes, and again to record `disposition` once a human
 * reviews it (`recordDisposition`). A hard append-only trigger (like
 * audit_log's) would break that flow, so this table only gets the standard
 * tenant RLS, not the extra REVOKE+trigger layer.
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
    disposition: text("disposition", { enum: AI_EVENT_DISPOSITIONS }).notNull().default("pending"),
    dispositionBy: uuid("disposition_by").references(() => appUser.id),
    latencyMs: integer("latency_ms"),
    tokenUsage: jsonb("token_usage"),
  },
  (t) => [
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

/** `job_actuals.source` — where the actual cost figure came from. */
export const JOB_ACTUALS_SOURCES = ["qbo", "manual"] as const;
export type JobActualsSource = (typeof JOB_ACTUALS_SOURCES)[number];

/**
 * Constitution VI ("Construction Memory From Day One"): this table exists
 * from day one so the estimate -> actual-cost feedback loop needs no later
 * migration, even though it stays empty until the Money slice (QBO sync)
 * lands. `estimate_id`/`estimate_line_id` are plain uuid columns with NO
 * foreign key — the `estimate`/`estimate_line` tables don't exist yet
 * (User Story 1, a later task).
 *
 * TODO-FK: once src/db/schema/estimate.ts lands, add
 * `.references(() => estimate.id)` / `.references(() => estimateLine.id)`
 * to these two columns in a follow-up migration.
 */
export const jobActuals = tenantTable(
  "job_actuals",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    // TODO-FK: references estimate.id once the estimate table exists.
    estimateId: uuid("estimate_id"),
    // TODO-FK: references estimate_line.id once the estimate_line table exists.
    estimateLineId: uuid("estimate_line_id"),
    actualCostCents: integer("actual_cost_cents").notNull(),
    source: text("source", { enum: JOB_ACTUALS_SOURCES }).notNull(),
    period: text("period").notNull(),
  },
  (t) => [check("job_actuals_source_check", sql`${t.source} in ('qbo', 'manual')`)],
);
