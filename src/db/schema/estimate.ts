import { sql } from "drizzle-orm";
import { index, boolean, check, integer, jsonb, numeric, text, timestamp, uuid } from "drizzle-orm/pg-core";
import { aiEvent } from "./ai";
import { lead } from "./lead";
import { measurementReport } from "./measurement";
import { priceBookItem, type CostComponentCents } from "./pricebook";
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
 * `estimate.draft_status` — the AI drafting pipeline's lifecycle (T037,
 * group-H-brief.md binding decision 1): `none` (never requested, the
 * default) -> `queued` (domain call accepted a "Draft with AI" request,
 * before the Inngest event is even sent) -> `drafting` (the pipeline is
 * running) -> `ready` | `failed`. Independent of `estimate.status` — a
 * draft can be requested/fail/retry any number of times while the estimate
 * itself stays in `draft` status throughout (FR-009: the manual builder
 * keeps working regardless of this column's value).
 */
export const ESTIMATE_DRAFT_STATUSES = ["none", "queued", "drafting", "ready", "failed"] as const;
export type EstimateDraftStatus = (typeof ESTIMATE_DRAFT_STATUSES)[number];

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
    /** AI drafting pipeline lifecycle (T037) — see `ESTIMATE_DRAFT_STATUSES`. */
    draftStatus: text("draft_status", { enum: ESTIMATE_DRAFT_STATUSES }).notNull().default("none"),
    /** Human-readable failure reason, set alongside `draft_status = 'failed'`; cleared on the next successful draft/queue. */
    draftError: text("draft_error"),
    deletedAt: timestamp("deleted_at", { withTimezone: true }),
  },
  (t) => [
    // Polish audit C6: btree indexes for the real query shapes + every FK
    // column (Postgres does not auto-index FK referencing columns) — see
    // src/db/index-coverage.test.ts for the catalog-derived invariant.
    index("estimate_company_deleted_updated_idx").on(t.companyId, t.deletedAt, t.updatedAt.desc()),
    index("estimate_property_id_idx").on(t.propertyId),
    index("estimate_lead_id_idx").on(t.leadId),
    index("estimate_created_by_idx").on(t.createdBy),
    index("estimate_measurement_report_id_idx").on(t.measurementReportId),
    check("estimate_job_type_check", sql`${t.jobType} in ('replacement', 'repair')`),
    check("estimate_status_check", sql`${t.status} in ('draft', 'review', 'approved')`),
    check(
      "estimate_draft_status_check",
      sql`${t.draftStatus} in ('none', 'queued', 'drafting', 'ready', 'failed')`,
    ),
  ],
);

/** `estimate_line.confidence` — AI-assigned trust level; NULL means manual (never AI-touched). */
export const ESTIMATE_LINE_CONFIDENCES = ["high", "medium", "low"] as const;
export type EstimateLineConfidence = (typeof ESTIMATE_LINE_CONFIDENCES)[number];

/**
 * What a line says about where its cost came from: the five component
 * columns plus the flag that admits when nobody attributed them.
 *
 * `cost_unclassified` is not a convenience. `false` is an ASSERTION — "this
 * split was attributed" — that per-labour-hour overhead and the builder's
 * uncategorised-cost panel both read. A writer that leaves five zeros
 * against a non-zero `unit_cost_cents` and lets the flag default to `false`
 * is making that assertion falsely, which is the same distortion FR-038d
 * exists to prevent, arriving from the writer side instead of the backfill
 * side. So every writer of `estimate_line` goes through one of the two
 * functions below, and neither of them can produce that state.
 */
export interface LineCostAttribution extends CostComponentCents {
  costUnclassified: boolean;
}

/**
 * A cost supplied as a TOTAL, with nobody saying what part of it was
 * material or labour. contracts/api.md §2: "a supplied total with no
 * components is attributed to `other` and flagged uncategorised." That is
 * this function, and it is what `addLine` and a manual cost override use.
 *
 * The whole cost lands in `other` so the sum invariant holds, and the flag
 * says plainly that `other` here means "not taken apart" rather than "judged
 * to be other".
 */
export function unclassifiedLineCost(unitCostCents: number): LineCostAttribution {
  return {
    materialCostCents: 0,
    laborCostCents: 0,
    equipmentCostCents: 0,
    subCostCents: 0,
    otherCostCents: unitCostCents,
    costUnclassified: true,
  };
}

/**
 * A cost taken from a catalog row, which HAS a split — contracts/api.md §1
 * step 4, "catalog component costs". The line copies the item's five
 * components verbatim, so the line's sum invariant inherits the catalog's
 * CHECK-enforced one.
 *
 * The guard matters: the copy is only valid while the line is charging the
 * catalog's own price. A caller that priced the line at something else has,
 * by definition, an unattributed number — so it falls back to
 * `unclassifiedLineCost` rather than copying a split that no longer adds up.
 * Without this the function would be a way to write a row the sum CHECK
 * refuses.
 */
export function lineCostFromCatalogItem(
  item: CostComponentCents & { unitCostCents: number },
  lineUnitCostCents: number,
): LineCostAttribution {
  if (lineUnitCostCents !== item.unitCostCents) {
    return unclassifiedLineCost(lineUnitCostCents);
  }
  return {
    materialCostCents: item.materialCostCents,
    laborCostCents: item.laborCostCents,
    equipmentCostCents: item.equipmentCostCents,
    subCostCents: item.subCostCents,
    otherCostCents: item.otherCostCents,
    costUnclassified: false,
  };
}

/**
 * `estimate_line.line_type` — the scope a general contractor actually reads
 * (research.md D8, data-model.md §1). `standard` is the neutral default
 * every migrated line carries, and the only one that exists today.
 *
 * The distinction that matters: unknown-until-demolition scope — decking
 * replacement is the canonical case — is handled in every estimating market
 * as a `unit_price` or an `allowance`, never as a base-bid guess.
 */
export const ESTIMATE_LINE_TYPES = ["standard", "unit_price", "allowance", "alternate", "optional", "note"] as const;
export type EstimateLineType = (typeof ESTIMATE_LINE_TYPES)[number];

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
    /** RETAINED as the billed, POST-waste quantity (research.md D7). */
    quantity: numeric("quantity", { precision: 12, scale: 3, mode: "number" }).notNull(),
    unit: text("unit").notNull(),
    unitCostCents: integer("unit_cost_cents").notNull(),
    markupBps: integer("markup_bps").notNull().default(0),
    /**
     * DEAD, AND ON ITS WAY OUT (research.md D1). No writer, no reader; two
     * representations of the same money is how they diverge. Superseded by
     * the five real columns below, and dropped by migration 0042 (T046) once
     * an assertion query proves it is entirely NULL — its own migration,
     * never a half of one authored in a later phase.
     */
    costBreakdown: jsonb("cost_breakdown"),
    // --- The five cost components (feature 002, migration 0038) ---------
    // Snapshotted AFTER conditions are applied, so a later catalog change
    // cannot alter a priced line.
    materialCostCents: integer("material_cost_cents").notNull().default(0),
    laborCostCents: integer("labor_cost_cents").notNull().default(0),
    equipmentCostCents: integer("equipment_cost_cents").notNull().default(0),
    subCostCents: integer("sub_cost_cents").notNull().default(0),
    otherCostCents: integer("other_cost_cents").notNull().default(0),
    /**
     * FR-038d. True means this line's cost sits in `other` because it could
     * not be ATTRIBUTED, not because it was judged to be `other`. The
     * distinction is load-bearing: a guessed labor cost silently distorts
     * per-labor-hour overhead, and nothing downstream would point back at
     * the guess. The builder surfaces these for a one-click split.
     */
    costUnclassified: boolean("cost_unclassified").notNull().default(false),
    /**
     * PRE-waste quantity. Nullable for now, deliberately: migration 0038
     * backfills every existing row to `quantity`, but the shipped line
     * writers still only supply `quantity`, and `NOT NULL` cannot be
     * enforced before they set this. T038 makes them set it; a later
     * migration then enforces. Additive, then backfill, then enforce
     * (research.md D16) — three steps, not one.
     */
    baseQuantity: numeric("base_quantity", { precision: 12, scale: 3, mode: "number" }),
    /** Zero is neutral: `quantity = base_quantity` until a company opts into waste. */
    wasteBps: integer("waste_bps").notNull().default(0),
    /** The basis for per-labor-hour overhead (FR-005). Zero until an item derives labor from a crew. */
    laborHours: numeric("labor_hours", { precision: 10, scale: 2, mode: "number" }).notNull().default(0),
    lineType: text("line_type", { enum: ESTIMATE_LINE_TYPES }).notNull().default("standard"),
    /** True keeps every migrated line taxed exactly as it was (FR-022 makes it settable). */
    taxable: boolean("taxable").notNull().default(true),
    /**
     * Closes a shipped blind spot: an assembly-sourced line records
     * `source = 'assembly:<assemblyId>'` and therefore cannot be traced to
     * the catalog ITEM it was priced from — which is why
     * `getProposalReadinessInTx` has to over-approximate the FR-008 gate
     * across a whole assembly.
     */
    priceBookItemId: uuid("price_book_item_id").references(() => priceBookItem.id),
    confidence: text("confidence", { enum: ESTIMATE_LINE_CONFIDENCES }),
    source: text("source").notNull(),
    reviewState: text("review_state", { enum: ESTIMATE_LINE_REVIEW_STATES }).notNull().default("accepted"),
    aiEventId: uuid("ai_event_id").references(() => aiEvent.id),
    updatedBy: uuid("updated_by")
      .notNull()
      .references(() => appUser.id),
  },
  (t) => [
    // Polish audit C6: btree indexes for the real query shapes + every FK
    // column (Postgres does not auto-index FK referencing columns) — see
    // src/db/index-coverage.test.ts for the catalog-derived invariant.
    index("estimate_line_company_id_idx").on(t.companyId),
    index("estimate_line_estimate_id_idx").on(t.estimateId),
    index("estimate_line_ai_event_id_idx").on(t.aiEventId),
    index("estimate_line_updated_by_idx").on(t.updatedBy),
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
    // --- Feature 002, migration 0038 ------------------------------------
    index("estimate_line_price_book_item_id_idx").on(t.priceBookItemId),
    check("estimate_line_line_type_check", sql`${t.lineType} in ('standard', 'unit_price', 'allowance', 'alternate', 'optional', 'note')`),
    check("estimate_line_waste_bps_check", sql`${t.wasteBps} >= 0`),
    check("estimate_line_labor_hours_check", sql`${t.laborHours} >= 0`),
    check("estimate_line_base_quantity_check", sql`${t.baseQuantity} is null or ${t.baseQuantity} >= 0`),
    // NO `estimate_line_components_sum_check` HERE YET, AND THAT IS
    // DELIBERATE. data-model.md requires it, and it arrives in its own
    // ENFORCE migration once the line writers set components — which is
    // T036/T036a/T038's work, not this one's. Adding it now would reject
    // every INSERT the shipped `addLine`/`insertAssembly`/AI-draft path
    // makes, i.e. it would break the product to enforce an invariant about
    // data the product cannot yet produce. Migration 0038 backfills every
    // existing row and then ASSERTS the sum before it finishes, and
    // src/db/migration-002-invariants.test.ts checks that assertion against
    // real rows across the migration boundary — so the invariant holds for
    // every row that exists; what is missing is only the guarantee about
    // rows written NEXT.
  ],
);
