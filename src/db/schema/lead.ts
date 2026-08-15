import { sql } from "drizzle-orm";
import { boolean, check, index, integer, text, timestamp, uuid } from "drizzle-orm/pg-core";
import { customer } from "./customer";
import { property } from "./property";
import { tenantTable } from "./tenant";
import { appUser } from "./user";

/** `lead.source` — how the lead entered the system. */
export const LEAD_SOURCES = ["manual", "web_form", "sms", "referral", "other"] as const;
export type LeadSource = (typeof LEAD_SOURCES)[number];

/**
 * `lead.stage` — the stage machine (data-model.md):
 * `new -> contacted -> inspection -> estimating -> proposal_sent ->
 * negotiation -> won | lost`. The system auto-advances stages where it
 * knows (proposal send, signature, deposit -> won); manual moves are
 * allowed forward/backward. All transitions are audited (src/modules/audit)
 * by the module that performs them — this schema only encodes valid values.
 */
export const LEAD_STAGES = [
  "new",
  "contacted",
  "inspection",
  "estimating",
  "proposal_sent",
  "negotiation",
  "won",
  "lost",
] as const;
export type LeadStage = (typeof LEAD_STAGES)[number];

/**
 * CRM spine (data-model.md "lead — soft-delete"). `assigned_user_id` +
 * `ack_sent_at` support FR-003 (acknowledgment SMS within 2 minutes of lead
 * creation) and FR-021 (assignment-scoped visibility — see
 * `scopedToAssignments` in src/lib/auth.ts, which this table's
 * `assigned_user_id` + `created_by` columns satisfy structurally).
 */
export const lead = tenantTable(
  "lead",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    customerId: uuid("customer_id")
      .notNull()
      .references(() => customer.id),
    propertyId: uuid("property_id")
      .notNull()
      .references(() => property.id),
    assignedUserId: uuid("assigned_user_id").references(() => appUser.id),
    /**
     * The staff user who created this lead (code review fix round 1,
     * IMPORTANT 6) — null for system-created leads (public form, inbound
     * SMS auto-creation). Nullable, unlike `estimate.created_by`
     * (estimates are always staff-initiated) — leads legitimately have no
     * human creator. FR-021 visibility (`scopedToAssignments` in
     * src/lib/auth.ts, and src/modules/crm/leads.ts's own
     * `isLeadAccessible`) is `assigned_user_id` OR `created_by`, so a sales
     * rep who created a lead never loses access to it once round-robin
     * assignment hands it to a colleague.
     */
    createdBy: uuid("created_by").references(() => appUser.id),
    source: text("source", { enum: LEAD_SOURCES }).notNull(),
    stage: text("stage", { enum: LEAD_STAGES }).notNull().default("new"),
    valueEstimateCents: integer("value_estimate_cents"),
    lostReason: text("lost_reason"),
    ackSentAt: timestamp("ack_sent_at", { withTimezone: true }),
    /**
     * FR-003's OTHER branch (group-M-brief.md binding decision 3): set the
     * moment a lead is flagged for immediate manual follow-up (no textable
     * number / no recorded consent) — mutually exclusive with `ackSentAt`
     * within the pipeline job's single ack-branch decision (src/jobs/
     * lead-created.ts), and read by src/modules/crm/metrics.ts (T065) as the
     * completion timestamp for the `sc004_flagged_manual` latency measure,
     * same role `ackSentAt` plays for `sc004_ack_sent`.
     */
    needsFirstTouchAt: timestamp("needs_first_touch_at", { withTimezone: true }),
    /**
     * Live duplicate-suspect flag (group-M-brief.md binding decision 3:
     * "dedupe fingerprint ... -> set lead.dedupe flag ... if match"), set by
     * src/jobs/lead-created.ts from a fingerprint match against
     * `customer.dedupe_fingerprint` (FR-017). NEVER auto-merges — this only
     * drives the pipeline board's "possible duplicate" badge and points a
     * human at src/modules/crm/dedupe.ts's (T064) merge flow; the actual
     * candidate set is re-derived live at merge-review time, not stored here.
     */
    dedupeSuspected: boolean("dedupe_suspected").notNull().default(false),
    deletedAt: timestamp("deleted_at", { withTimezone: true }),
  },
  (t) => [
    // Polish audit C6: btree indexes for the real query shapes + every FK
    // column (Postgres does not auto-index FK referencing columns) — see
    // src/db/index-coverage.test.ts for the catalog-derived invariant.
    index("lead_company_deleted_created_idx").on(t.companyId, t.deletedAt, t.createdAt.desc()),
    index("lead_company_stage_created_idx").on(t.companyId, t.stage, t.createdAt.desc()).where(sql`${t.deletedAt} is null`),
    index("lead_customer_id_idx").on(t.customerId),
    index("lead_property_id_idx").on(t.propertyId),
    index("lead_assigned_user_id_idx").on(t.assignedUserId),
    index("lead_created_by_idx").on(t.createdBy),
    check(
      "lead_source_check",
      sql`${t.source} in ('manual', 'web_form', 'sms', 'referral', 'other')`,
    ),
    check(
      "lead_stage_check",
      sql`${t.stage} in ('new', 'contacted', 'inspection', 'estimating', 'proposal_sent', 'negotiation', 'won', 'lost')`,
    ),
  ],
);
