import { sql } from "drizzle-orm";
import { check, integer, text, timestamp, uuid } from "drizzle-orm/pg-core";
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
 * `assigned_user_id` column satisfies structurally).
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
    source: text("source", { enum: LEAD_SOURCES }).notNull(),
    stage: text("stage", { enum: LEAD_STAGES }).notNull().default("new"),
    valueEstimateCents: integer("value_estimate_cents"),
    lostReason: text("lost_reason"),
    ackSentAt: timestamp("ack_sent_at", { withTimezone: true }),
    deletedAt: timestamp("deleted_at", { withTimezone: true }),
  },
  (t) => [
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
