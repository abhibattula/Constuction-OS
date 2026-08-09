import { sql } from "drizzle-orm";
import { index, boolean, check, integer, text, timestamp, uuid } from "drizzle-orm/pg-core";
import { tenantTable } from "./tenant";

/** `price_book_item.kind` — what category of line this catalog entry prices. */
export const PRICE_BOOK_ITEM_KINDS = ["material", "labor", "equipment", "disposal", "other"] as const;
export type PriceBookItemKind = (typeof PRICE_BOOK_ITEM_KINDS)[number];

/** `price_book_item.unit` — the unit `unit_cost_cents` is priced per. */
export const PRICE_BOOK_ITEM_UNITS = ["sq", "sqft", "lf", "ea", "hr", "bundle", "roll", "other"] as const;
export type PriceBookItemUnit = (typeof PRICE_BOOK_ITEM_UNITS)[number];

/** `price_book_item.origin` — how the row entered the catalog. */
export const PRICE_BOOK_ITEM_ORIGINS = ["imported", "manual", "baseline"] as const;
export type PriceBookItemOrigin = (typeof PRICE_BOOK_ITEM_ORIGINS)[number];

/**
 * data-model.md "price_book_item" (soft-delete). `baseline_labeled: true`
 * means this row came from Construction OS's industry-baseline catalog, not
 * the contractor's own numbers — FR-008 requires the UI to show "industry
 * baseline" and block proposal generation on any line still sourced from
 * one until a human reviews it (src/modules/estimate, a later task).
 */
export const priceBookItem = tenantTable(
  "price_book_item",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    kind: text("kind", { enum: PRICE_BOOK_ITEM_KINDS }).notNull(),
    name: text("name").notNull(),
    unit: text("unit", { enum: PRICE_BOOK_ITEM_UNITS }).notNull(),
    unitCostCents: integer("unit_cost_cents").notNull(),
    defaultMarkupBps: integer("default_markup_bps"),
    sku: text("sku"),
    origin: text("origin", { enum: PRICE_BOOK_ITEM_ORIGINS }).notNull(),
    baselineLabeled: boolean("baseline_labeled").notNull().default(false),
    deletedAt: timestamp("deleted_at", { withTimezone: true }),
  },
  (t) => [
    // Polish audit C6: btree indexes for the real query shapes + every FK
    // column (Postgres does not auto-index FK referencing columns) — see
    // src/db/index-coverage.test.ts for the catalog-derived invariant.
    // Functional partial index (polish audit C6 / I12): serves the import
    // pipeline's per-row duplicate lookup (lower(name) + unit over live
    // rows) with an index instead of a per-row sequential scan.
    index("price_book_item_company_lower_name_unit_idx")
      .on(t.companyId, sql`lower(${t.name})`, t.unit)
      .where(sql`${t.deletedAt} is null`),
    index("price_book_item_company_id_idx").on(t.companyId),
    check(
      "price_book_item_kind_check",
      sql`${t.kind} in ('material', 'labor', 'equipment', 'disposal', 'other')`,
    ),
    check(
      "price_book_item_unit_check",
      sql`${t.unit} in ('sq', 'sqft', 'lf', 'ea', 'hr', 'bundle', 'roll', 'other')`,
    ),
    check(
      "price_book_item_origin_check",
      sql`${t.origin} in ('imported', 'manual', 'baseline')`,
    ),
  ],
);

/** `assembly.job_type` — which estimate job types this assembly applies to. */
export const ASSEMBLY_JOB_TYPES = ["replacement", "repair"] as const;
export type AssemblyJobType = (typeof ASSEMBLY_JOB_TYPES)[number];

/**
 * data-model.md "assembly / assembly_item": the bridge from measurement to
 * line quantities. An assembly (e.g. "Standard Asphalt Replacement") bundles
 * price_book_item rows with a `quantity_formula` (evaluated deterministically
 * and server-side by src/modules/pricebook/formula.ts) that converts
 * measurement keys into a line quantity.
 */
export const assembly = tenantTable(
  "assembly",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    name: text("name").notNull(),
    jobType: text("job_type", { enum: ASSEMBLY_JOB_TYPES }).notNull(),
    description: text("description"),
  },
  (t) => [
    index("assembly_company_id_idx").on(t.companyId),
    check("assembly_job_type_check", sql`${t.jobType} in ('replacement', 'repair')`),
  ],
);

export const assemblyItem = tenantTable(
  "assembly_item",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    assemblyId: uuid("assembly_id")
      .notNull()
      .references(() => assembly.id),
    priceBookItemId: uuid("price_book_item_id")
      .notNull()
      .references(() => priceBookItem.id),
    quantityFormula: text("quantity_formula").notNull(),
    note: text("note"),
  },
  (t) => [
    index("assembly_item_company_id_idx").on(t.companyId),
    index("assembly_item_assembly_id_idx").on(t.assemblyId),
    index("assembly_item_price_book_item_id_idx").on(t.priceBookItemId),
  ],
);
