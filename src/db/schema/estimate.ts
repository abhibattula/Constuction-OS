import { sql } from "drizzle-orm";
import { index, boolean, check, integer, numeric, text, timestamp, uuid } from "drizzle-orm/pg-core";
import { aiEvent } from "./ai";
import { lead } from "./lead";
import { ESTIMATE_LINE_TYPES, type EstimateLineType } from "./line-type";
import { measurementReport } from "./measurement";
import { priceBookItem, type CostComponentCents } from "./pricebook";
import {
  ESTIMATE_OVERHEAD_METHODS,
  ESTIMATE_PRICING_MODES,
  ESTIMATE_PROFIT_METHODS,
  ESTIMATE_TAX_BASES,
  type EstimateOverheadMethod,
  type EstimatePricingMode,
  type EstimateProfitMethod,
  type EstimateTaxBasis,
} from "./pricing";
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
    // --- Estimate-level pricing (feature 002, migration 0050) -------------
    //
    // EVERY ONE OF THESE IS NEUTRAL-DEFAULTED, and that is the whole of
    // FR-038b: `line_markup` + `none` + zeros reproduces the shipped
    // computation exactly, so every estimate that already exists — in any
    // state, including drafted but never sent — keeps the totals it had.
    // src/modules/estimate/totals.regression.test.ts is what says so.
    //
    // SNAPSHOTTED FROM `company` AT CREATION, the pattern `tax_rate_bps`
    // already uses (FR-021a: "existing estimates MUST retain the pricing
    // mode they were created under"). Read at compute time from `company`
    // instead, a settings change would silently reprice approved work —
    // the exact movement `audit_log` exists to prevent.
    pricingMode: text("pricing_mode", { enum: ESTIMATE_PRICING_MODES }).notNull().default("line_markup"),
    overheadMethod: text("overhead_method", { enum: ESTIMATE_OVERHEAD_METHODS }).notNull().default("none"),
    /** `per_labor_hour`'s rate: cents of overhead recovered per crew hour (FR-005/FR-017). */
    overheadRateCentsPerHour: integer("overhead_rate_cents_per_hour").notNull().default(0),
    /** `percent_of_cost`'s rate, in basis points of (direct cost + contingency). */
    overheadBps: integer("overhead_bps").notNull().default(0),
    profitMethod: text("profit_method", { enum: ESTIMATE_PROFIT_METHODS }).notNull().default("markup"),
    profitBps: integer("profit_bps").notNull().default(0),
    /** Basis points of direct cost, added BEFORE overhead (contracts/api.md §1 step 14). */
    contingencyBps: integer("contingency_bps").notNull().default(0),
    taxBasis: text("tax_basis", { enum: ESTIMATE_TAX_BASES }).notNull().default("full_subtotal"),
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
    // --- Estimate-level pricing (migration 0050) ---------------------------
    check("estimate_pricing_mode_check", sql`${t.pricingMode} in ('line_markup', 'cost_plus')`),
    check(
      "estimate_overhead_method_check",
      sql`${t.overheadMethod} in ('none', 'per_labor_hour', 'percent_of_cost')`,
    ),
    check("estimate_profit_method_check", sql`${t.profitMethod} in ('markup', 'margin')`),
    check("estimate_tax_basis_check", sql`${t.taxBasis} in ('full_subtotal', 'material_only', 'none')`),
    check(
      "estimate_pricing_rates_check",
      sql`${t.overheadRateCentsPerHour} >= 0 and ${t.overheadBps} >= 0 and ${t.profitBps} >= 0 and ${t.contingencyBps} >= 0`,
    ),
    /**
     * A 100% MARGIN IS A DIVISION BY ZERO, not a very good job. Step 17's
     * margin formula is `burdened x profit_bps / (10000 - profit_bps)`, so
     * `profit_bps = 10000` has no answer and anything above it produces a
     * negative price. The markup arm has no such bound — a 150% markup is an
     * ordinary thing to type — which is why this is a compound CHECK on the
     * pair rather than a range on the column. The domain layer refuses it
     * with a sentence; this is the floor under that.
     */
    check("estimate_margin_bound_check", sql`${t.profitMethod} <> 'margin' or ${t.profitBps} < 10000`),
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
 * `estimate_line.line_type`. Defined in ./line-type.ts and re-exported
 * here, unchanged, so every existing import site keeps working —
 * `assembly_item` carries the same enum (migration 0041) and this module
 * already imports from ./pricebook.ts, so owning it here would make the two
 * schema modules mutually recursive. See that file for the full reasoning.
 */
export { ESTIMATE_LINE_TYPES };
export type { EstimateLineType };

/**
 * The estimate-level pricing vocabulary. Defined in ./pricing.ts and
 * re-exported here for the same reason `line_type` is: `company` carries the
 * identical columns (they are the defaults a new estimate is created under),
 * and `company.ts` is foundational — it must not import this module.
 */
export {
  ESTIMATE_OVERHEAD_METHODS,
  ESTIMATE_PRICING_MODES,
  ESTIMATE_PROFIT_METHODS,
  ESTIMATE_TAX_BASES,
};
export type { EstimateOverheadMethod, EstimatePricingMode, EstimateProfitMethod, EstimateTaxBasis };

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
     * `cost_breakdown` IS GONE (T046, migration 0049). It was research.md D1's
     * dead second representation of the same money — no writer, no reader —
     * and two representations is how they come to disagree. The five real
     * columns below are the money now. Recorded here rather than silently
     * removed, because a `jsonb` column with that name appears in migration
     * 0011 and anyone reading forward from there will look for it.
     */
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
     * PRE-waste quantity, and NOT NULL as of migration 0048 (T045a). It was
     * nullable for exactly as long as it had to be: 0038 added the column
     * before any writer set it, so `NOT NULL` could not be enforced without
     * rejecting every INSERT the shipped paths made. Additive, then backfill,
     * then enforce (research.md D16) — three steps, and this is the third. A
     * line with no pre-waste figure is a line whose billed quantity cannot be
     * explained.
     */
    baseQuantity: numeric("base_quantity", { precision: 12, scale: 3, mode: "number" }).notNull(),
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
    /**
     * THE `is null or` DISJUNCT IS DEAD, AND IT STAYS (review L4). Migration
     * 0048 made `base_quantity` NOT NULL, so the left arm can never be true on
     * a stored row. What it cannot be is REMOVED: this expression is the
     * Drizzle-side mirror of a CHECK that migration 0038 already applied under
     * this exact name, and `drizzle-kit` diffs the two — changing the text
     * here without a migration that changes the constraint is how a phantom
     * DROP/ADD lands in the next generated file, on a constraint whose
     * `VALIDATE` scans the whole table. Left verbatim, and labelled, so the
     * next reader knows it is a record of what was applied rather than a
     * statement about what is possible.
     */
    check("estimate_line_base_quantity_check", sql`${t.baseQuantity} is null or ${t.baseQuantity} >= 0`),
    /**
     * THE SAME INVARIANT THE CATALOG HAS CARRIED SINCE 0037, now on the line
     * too (T045a, migration 0048). It arrived last on purpose: the columns
     * necessarily exist before the writers that populate them, so adding this
     * in 0038 would have rejected every INSERT the shipped
     * `addLine`/`insertAssembly`/AI-draft paths made — breaking the product to
     * enforce an invariant about data the product could not yet produce.
     *
     * What it buys is the guarantee about rows written NEXT, which is the half
     * no backfill can give: 0038 and 0039 proved every row that EXISTED added
     * up, and nothing stopped the next writer from being wrong. It is also the
     * structural guard for this group's own component editor — a writer that
     * sets four columns and forgets the fifth fails here, whoever wrote it.
     */
    check(
      "estimate_line_components_sum_check",
      sql`${t.materialCostCents} + ${t.laborCostCents} + ${t.equipmentCostCents} + ${t.subCostCents} + ${t.otherCostCents} = ${t.unitCostCents}`,
    ),
  ],
);
