import { sql } from "drizzle-orm";
import { check, integer, jsonb, numeric, text, timestamp, uuid } from "drizzle-orm/pg-core";
import { aiEvent } from "./ai";
import { lead } from "./lead";
import { measurementReport } from "./measurement";
import { property } from "./property";
import { tenantTable } from "./tenant";
import { appUser } from "./user";

/** `estimate.job_type` — AI drafting only applies to `replacement` (Clarification). */
export const ESTIMATE_JOB_TYPES = ["replacement", "repair"] as const;
export type EstimateJobType = (typeof ESTIMATE_JOB_TYPES)[number];

/** `estimate.status` — draft/review/approved; proposal generation reads from `approved`. */
export const ESTIMATE_STATUSES = ["draft", "review", "approved"] as const;
export type EstimateStatus = (typeof ESTIMATE_STATUSES)[number];

/**
 * data-model.md "estimate" (versioned within property via `revision`;
 * soft-delete). Deliberately carries NO stored totals columns — totals are
 * ALWAYS computed from `estimate_line` rows by
 * src/modules/estimate/totals.ts. Caching, if ever needed, is a documented
 * future addition, not a source of truth.
 */
export const estimate = tenantTable(
  "estimate",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    propertyId: uuid("property_id")
      .notNull()
      .references(() => property.id),
    leadId: uuid("lead_id").references(() => lead.id),
    createdBy: uuid("created_by")
      .notNull()
      .references(() => appUser.id),
    jobType: text("job_type", { enum: ESTIMATE_JOB_TYPES }).notNull(),
    measurementReportId: uuid("measurement_report_id").references(() => measurementReport.id),
    revision: integer("revision").notNull().default(1),
    status: text("status", { enum: ESTIMATE_STATUSES }).notNull().default("draft"),
    /** Copied from `company.tax_rate_bps` at creation time (data-model.md). */
    taxRateBps: integer("tax_rate_bps").notNull().default(0),
    deletedAt: timestamp("deleted_at", { withTimezone: true }),
  },
  (t) => [
    check("estimate_job_type_check", sql`${t.jobType} in ('replacement', 'repair')`),
    check("estimate_status_check", sql`${t.status} in ('draft', 'review', 'approved')`),
  ],
);

/** `estimate_line.confidence` — AI-assigned trust level; NULL means manual (never AI-touched). */
export const ESTIMATE_LINE_CONFIDENCES = ["high", "medium", "low"] as const;
export type EstimateLineConfidence = (typeof ESTIMATE_LINE_CONFIDENCES)[number];

/** `estimate_line.review_state` — human disposition of an (often AI-drafted) line. */
export const ESTIMATE_LINE_REVIEW_STATES = ["unreviewed", "accepted", "edited", "rejected"] as const;
export type EstimateLineReviewState = (typeof ESTIMATE_LINE_REVIEW_STATES)[number];

/**
 * data-model.md "estimate_line" — the trust-field-bearing line item.
 * `source` records exactly where the line's numbers came from (pattern:
 * `measurement:<key> | price_book:<uuid> | assembly:<uuid> | baseline:<uuid>
 * | ai_inference | manual`) — enforced here with a CHECK (defense in depth;
 * application code is still responsible for writing a well-formed value).
 *
 * `review_state` DEFAULTs to `accepted` at the database layer (the correct
 * default for manually-created lines); AI-drafting code (T037, a later
 * task) is responsible for explicitly inserting AI-created lines as
 * `unreviewed` — a DB default cannot conditionally differ by caller, so this
 * is an application-code responsibility, not something this schema can
 * enforce by itself.
 *
 * NO `customer_price_cents` column: unlike data-model.md's prose (which
 * lists it as "derived"), binding decision 2 in group-F-brief.md is
 * explicit that estimate totals/derived money fields are computed by
 * src/modules/estimate/totals.ts from `quantity`/`unit_cost_cents`/
 * `markup_bps` — never stored redundantly on the line either.
 */
export const estimateLine = tenantTable(
  "estimate_line",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    estimateId: uuid("estimate_id")
      .notNull()
      .references(() => estimate.id),
    position: integer("position").notNull(),
    description: text("description").notNull(),
    quantity: numeric("quantity", { precision: 12, scale: 3, mode: "number" }).notNull(),
    unit: text("unit").notNull(),
    unitCostCents: integer("unit_cost_cents").notNull(),
    markupBps: integer("markup_bps").notNull().default(0),
    /** JSON: material/labor/sub/equipment/other cents breakdown (data-model.md). */
    costBreakdown: jsonb("cost_breakdown"),
    confidence: text("confidence", { enum: ESTIMATE_LINE_CONFIDENCES }),
    source: text("source").notNull(),
    reviewState: text("review_state", { enum: ESTIMATE_LINE_REVIEW_STATES }).notNull().default("accepted"),
    aiEventId: uuid("ai_event_id").references(() => aiEvent.id),
    updatedBy: uuid("updated_by")
      .notNull()
      .references(() => appUser.id),
  },
  (t) => [
    check(
      "estimate_line_confidence_check",
      sql`${t.confidence} is null or ${t.confidence} in ('high', 'medium', 'low')`,
    ),
    check(
      "estimate_line_review_state_check",
      sql`${t.reviewState} in ('unreviewed', 'accepted', 'edited', 'rejected')`,
    ),
    check(
      "estimate_line_source_check",
      sql`${t.source} ~ '^(measurement:.+|price_book:.+|assembly:.+|baseline:.+|ai_inference|manual)$'`,
    ),
  ],
);
