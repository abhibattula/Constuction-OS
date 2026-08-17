import { sql } from "drizzle-orm";
import { index, check, integer, jsonb, numeric, text, uuid } from "drizzle-orm/pg-core";
import { property } from "./property";
import { tenantTable } from "./tenant";
import { appUser } from "./user";

/** `measurement_report.provenance` — how the quantities were obtained. */
export const MEASUREMENT_PROVENANCES = ["manual", "photo_assisted", "provider"] as const;
export type MeasurementProvenance = (typeof MEASUREMENT_PROVENANCES)[number];

/** `measurement_report.status` — lifecycle of a (possibly provider-ordered) report. */
export const MEASUREMENT_REPORT_STATUSES = ["draft", "ordered", "processing", "complete", "failed"] as const;
export type MeasurementReportStatus = (typeof MEASUREMENT_REPORT_STATUSES)[number];

/**
 * `measurement_report.decking_condition` (feature 002, data-model.md §7) —
 * what the decking under the old roof was found (or expected) to be.
 *
 * Recorded rather than inferred, and deliberately NOT priced from directly:
 * decking replacement is the canonical unknown-until-demolition scope, which
 * research.md D8 says belongs on a unit-price or allowance line, never in a
 * base bid. This column is what lets the estimator's judgement be written
 * down; `decking_sqft` is what carries a measured quantity when there is one.
 */
export const MEASUREMENT_DECKING_CONDITIONS = ["good", "fair", "poor"] as const;
export type MeasurementDeckingCondition = (typeof MEASUREMENT_DECKING_CONDITIONS)[number];

/**
 * `measurement_report.access_rating` — how hard this roof is to work,
 * 1 (open, drive-up, dumpster at the eave) to 5 (no truck access at all).
 *
 * ORDINAL AND NUMERIC ON PURPOSE. A condition predicate and a quantity
 * formula both have to be able to say `access_rating >= 4`, and a text
 * enum cannot be compared. The bounds are CHECK-enforced so the scale
 * cannot quietly acquire a 7.
 */
export const MEASUREMENT_ACCESS_RATING_MIN = 1;
export const MEASUREMENT_ACCESS_RATING_MAX = 5;

/**
 * data-model.md "measurement_report": quantities that seed estimate-line
 * math via the formula evaluator (src/modules/pricebook/formula.ts) — never
 * re-typed (FR-022). Quantity columns use `numeric(..., { mode: "number" })`
 * so callers get plain JS numbers back (safe at this precision/scale: well
 * within float64's exact-integer range) instead of driver strings, matching
 * what the formula evaluator and money math consume.
 *
 * Rules enforced in src/modules/measurement/index.ts, not this schema:
 * quantities are editable with attribution (`entered_by`); provider
 * ingestion never silently overwrites a human-verified value — updating a
 * previously-verified report's quantities clears `verified_by` (and audits
 * it) rather than leaving a stale verifier's name attached to new numbers.
 */
export const measurementReport = tenantTable(
  "measurement_report",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    propertyId: uuid("property_id")
      .notNull()
      .references(() => property.id),
    provenance: text("provenance", { enum: MEASUREMENT_PROVENANCES }).notNull(),
    providerName: text("provider_name"),
    providerOrderId: text("provider_order_id"),
    status: text("status", { enum: MEASUREMENT_REPORT_STATUSES }).notNull().default("draft"),
    reportDocumentUrl: text("report_document_url"),

    // --- Quantities (data-model.md "Measurement & pricing") ----------------
    totalAreaSqft: numeric("total_area_sqft", { precision: 10, scale: 2, mode: "number" }),
    /** Derived app-side from totalAreaSqft (1 square = 100 sqft) — stored, not recomputed on read. */
    squares: numeric("squares", { precision: 10, scale: 2, mode: "number" }),
    predominantPitch: text("predominant_pitch"),
    ridgeFt: numeric("ridge_ft", { precision: 8, scale: 2, mode: "number" }),
    hipFt: numeric("hip_ft", { precision: 8, scale: 2, mode: "number" }),
    valleyFt: numeric("valley_ft", { precision: 8, scale: 2, mode: "number" }),
    eaveFt: numeric("eave_ft", { precision: 8, scale: 2, mode: "number" }),
    rakeFt: numeric("rake_ft", { precision: 8, scale: 2, mode: "number" }),
    penetrationsCount: integer("penetrations_count"),
    wasteSuggestedBps: integer("waste_suggested_bps").notNull().default(0),
    /**
     * The RAW provider payload, retained as-is (data-model.md §7). Feature
     * 002 adds `measurement_facet` for per-facet data rather than
     * reinterpreting this column: a provider's own JSON is evidence, and
     * rewriting evidence into our shape loses the ability to check it.
     */
    facets: jsonb("facets"),

    // --- Measurement detail (feature 002, migration 0040) ----------------
    // ALL NULLABLE, and nullable is load-bearing rather than lazy: a NULL
    // here means "nobody measured this", which is a different fact from
    // zero, and data-model.md §7 requires a condition that could not be
    // evaluated to say so rather than silently not applying. A default of
    // 0 would make every existing report assert a flat, single-storey,
    // single-layer roof with no skylights — fifteen claims nobody made.
    /** Rise per 12 of run: 8 means 8/12. Backfilled from `predominant_pitch` where that string parses. */
    pitchRise: integer("pitch_rise"),
    stories: integer("stories"),
    /** Existing roofing layers to tear off. 2+ is a substantial labor multiplier in every published table. */
    layerCount: integer("layer_count"),
    deckingCondition: text("decking_condition", { enum: MEASUREMENT_DECKING_CONDITIONS }),
    deckingSqft: numeric("decking_sqft", { precision: 10, scale: 2, mode: "number" }),
    /** Roof area at or above the steep threshold, and area below standard-slope minimums. */
    steepSqft: numeric("steep_sqft", { precision: 10, scale: 2, mode: "number" }),
    lowSlopeSqft: numeric("low_slope_sqft", { precision: 10, scale: 2, mode: "number" }),
    accessRating: integer("access_rating"),
    flashingFt: numeric("flashing_ft", { precision: 8, scale: 2, mode: "number" }),
    stepFlashingFt: numeric("step_flashing_ft", { precision: 8, scale: 2, mode: "number" }),
    gutterFt: numeric("gutter_ft", { precision: 8, scale: 2, mode: "number" }),
    downspoutFt: numeric("downspout_ft", { precision: 8, scale: 2, mode: "number" }),
    skylightCount: integer("skylight_count"),
    chimneyCount: integer("chimney_count"),

    // --- Attribution ---------------------------------------------------------
    enteredBy: uuid("entered_by")
      .notNull()
      .references(() => appUser.id),
    verifiedBy: uuid("verified_by").references(() => appUser.id),
  },
  (t) => [
    // Polish audit C6: btree indexes for the real query shapes + every FK
    // column (Postgres does not auto-index FK referencing columns) — see
    // src/db/index-coverage.test.ts for the catalog-derived invariant.
    index("measurement_report_company_id_idx").on(t.companyId),
    index("measurement_report_property_id_idx").on(t.propertyId),
    index("measurement_report_entered_by_idx").on(t.enteredBy),
    index("measurement_report_verified_by_idx").on(t.verifiedBy),
    check(
      "measurement_report_provenance_check",
      sql`${t.provenance} in ('manual', 'photo_assisted', 'provider')`,
    ),
    check(
      "measurement_report_status_check",
      sql`${t.status} in ('draft', 'ordered', 'processing', 'complete', 'failed')`,
    ),
    // --- Feature 002, migration 0040 -------------------------------------
    check("measurement_report_decking_condition_check", sql`${t.deckingCondition} in ('good', 'fair', 'poor')`),
    // Literals, NOT `${MEASUREMENT_ACCESS_RATING_MIN}` — drizzle's `sql`
    // tag BINDS an interpolated JS value, so the constant form generated
    // `between $1 and $2` into a migration file, where a placeholder has
    // nothing to bind to.
    check("measurement_report_access_rating_check", sql`${t.accessRating} between 1 and 5`),
    /**
     * A pitch is a rise over a run, and a negative rise is not a roof. Zero
     * IS allowed: a genuinely flat deck is 0/12, and `pitch_multiplier`
     * evaluates to exactly 1 there, which is correct.
     */
    check("measurement_report_pitch_rise_check", sql`${t.pitchRise} >= 0`),
    check("measurement_report_stories_check", sql`${t.stories} > 0`),
    check("measurement_report_layer_count_check", sql`${t.layerCount} >= 0`),
  ],
);

/**
 * data-model.md §7: per-facet measurement detail, as ROWS.
 *
 * The `measurement_report.facets` jsonb stays exactly what it always was —
 * whatever the provider sent. This table is the product's own structured
 * reading of a roof's planes, so a facet can be listed, edited, ordered and
 * summed without anyone reinterpreting a third party's payload in place.
 *
 * Every column but `label` and `position` is nullable, for the same reason
 * the report's own detail columns are: a provider that reports area but not
 * pitch has told us one thing, and inventing the other would be a guess on
 * a value that decides money.
 */
export const measurementFacet = tenantTable(
  "measurement_facet",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    measurementReportId: uuid("measurement_report_id")
      .notNull()
      .references(() => measurementReport.id),
    /** Dense, 1-based, ordered for display. Not an identity — a facet can be reordered. */
    position: integer("position").notNull().default(1),
    label: text("label").notNull(),
    areaSqft: numeric("area_sqft", { precision: 10, scale: 2, mode: "number" }),
    pitchRise: integer("pitch_rise"),
    ridgeFt: numeric("ridge_ft", { precision: 8, scale: 2, mode: "number" }),
    hipFt: numeric("hip_ft", { precision: 8, scale: 2, mode: "number" }),
    valleyFt: numeric("valley_ft", { precision: 8, scale: 2, mode: "number" }),
    eaveFt: numeric("eave_ft", { precision: 8, scale: 2, mode: "number" }),
    rakeFt: numeric("rake_ft", { precision: 8, scale: 2, mode: "number" }),
  },
  (t) => [
    index("measurement_facet_company_id_idx").on(t.companyId),
    index("measurement_facet_measurement_report_id_idx").on(t.measurementReportId),
    check("measurement_facet_position_check", sql`${t.position} > 0`),
    check("measurement_facet_area_sqft_check", sql`${t.areaSqft} >= 0`),
    check("measurement_facet_pitch_rise_check", sql`${t.pitchRise} >= 0`),
  ],
);
