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
    facets: jsonb("facets"),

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
  ],
);
