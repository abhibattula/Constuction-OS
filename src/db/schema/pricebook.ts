import { sql } from "drizzle-orm";
import { index, boolean, check, date, integer, jsonb, numeric, text, timestamp, uniqueIndex, uuid } from "drizzle-orm/pg-core";
import { ESTIMATE_LINE_TYPES } from "./line-type";
import { tenantTable } from "./tenant";

/**
 * `price_book_item.kind` — what category of line this catalog entry prices.
 *
 * DEMOTED BY FEATURE 002 (research.md D1) to a display/filter label. The
 * money now lives in the five component columns below, whose sum is
 * CHECK-enforced equal to `unit_cost_cents`; `kind` seeded that split once,
 * at migration 0037, and no longer decides anything about cost.
 */
export const PRICE_BOOK_ITEM_KINDS = ["material", "labor", "equipment", "disposal", "other"] as const;
export type PriceBookItemKind = (typeof PRICE_BOOK_ITEM_KINDS)[number];

/**
 * The five cost components (research.md D1). Every mature estimating system
 * decomposes rather than blends — RSMeans splits bare material, bare labor
 * and bare equipment; Verisk splits material from a retail labor rate — and
 * a blended number cannot answer "what would this job cost if my crew got a
 * raise", which is the whole point of a cost model.
 *
 * `unit_cost_cents` is RETAINED as their CHECK-enforced sum, which is what
 * lets `computeLineAmounts` keep working unchanged through the rebuild.
 */
export const COST_COMPONENTS = ["material", "labor", "equipment", "sub", "other"] as const;
export type CostComponent = (typeof COST_COMPONENTS)[number];

/**
 * `price_book_item.kind` -> which component its cost belongs to. THE ONLY
 * place this mapping is written, read by migration 0037's backfill, by the
 * CSV importer (src/modules/import/index.ts) and by the property test in
 * src/modules/pricebook/index.test.ts, so the three can never disagree.
 *
 * `disposal` maps to `other`, NOT to `sub` and emphatically not to `labor`.
 * A dumpster haul is neither material, labor nor equipment; calling it `sub`
 * would assert a subcontract that may not exist, and calling it `labor`
 * would silently inflate the per-labor-hour overhead basis two increments
 * from now with nothing pointing back here (FR-038d's reasoning, applied to
 * the catalog side).
 */
export const COST_COMPONENT_BY_KIND: Readonly<Record<PriceBookItemKind, CostComponent>> = {
  material: "material",
  labor: "labor",
  equipment: "equipment",
  disposal: "other",
  other: "other",
};

/** The five component columns of a `price_book_item` (and, spelled the same, of an `estimate_line`). */
export interface CostComponentCents {
  materialCostCents: number;
  laborCostCents: number;
  equipmentCostCents: number;
  subCostCents: number;
  otherCostCents: number;
}

const ZERO_COST_COMPONENTS: Readonly<CostComponentCents> = {
  materialCostCents: 0,
  laborCostCents: 0,
  equipmentCostCents: 0,
  subCostCents: 0,
  otherCostCents: 0,
};

/**
 * Split a catalog row's whole `unit_cost_cents` into the one component its
 * `kind` names, leaving the other four at zero. The sum is `unitCostCents`
 * by construction, which is exactly what `price_book_item_components_sum_
 * check` requires — every writer of `price_book_item` calls this rather
 * than reinventing the mapping, because a writer that forgets does not
 * produce a wrong number, it produces a rejected INSERT.
 *
 * This is the same rule migration 0037's backfill applies in SQL, so a row
 * created before the migration and a row created after it are split
 * identically.
 */
export function costComponentsForKind(kind: PriceBookItemKind, unitCostCents: number): CostComponentCents {
  switch (COST_COMPONENT_BY_KIND[kind]) {
    case "material":
      return { ...ZERO_COST_COMPONENTS, materialCostCents: unitCostCents };
    case "labor":
      return { ...ZERO_COST_COMPONENTS, laborCostCents: unitCostCents };
    case "equipment":
      return { ...ZERO_COST_COMPONENTS, equipmentCostCents: unitCostCents };
    case "sub":
      return { ...ZERO_COST_COMPONENTS, subCostCents: unitCostCents };
    case "other":
      return { ...ZERO_COST_COMPONENTS, otherCostCents: unitCostCents };
  }
}

/**
 * `price_book_item.labor_basis` — how this item's labor cost is arrived at
 * (data-model.md §1). `none` is the neutral default every migrated row
 * carries: labor is whatever the contractor already typed, derived from
 * nothing.
 */
export const PRICE_BOOK_LABOR_BASES = ["none", "flat", "crew_production", "crew_hours"] as const;
export type PriceBookLaborBasis = (typeof PRICE_BOOK_LABOR_BASES)[number];

/**
 * `price_book_item.labor_cost_source` — `override` means a human typed the
 * number and it must never be silently recomputed; `derived` means it came
 * from a crew and is subject to the explicit, audited recompute action
 * (research.md D2: derived labor is materialised, never computed on read).
 * `override` is the neutral default, so no migrated row is recomputable.
 */
export const PRICE_BOOK_LABOR_COST_SOURCES = ["override", "derived"] as const;
export type PriceBookLaborCostSource = (typeof PRICE_BOOK_LABOR_COST_SOURCES)[number];

/** `crew.origin` — how the row entered the catalog. */
export const CREW_ORIGINS = ["baseline", "manual"] as const;
export type CrewOrigin = (typeof CREW_ORIGINS)[number];

/**
 * data-model.md "crew" (new in feature 002; research.md D3). A crew is an
 * AVERAGE burdened cost and a size — not a roster of named people. Roofing
 * crews change composition daily; a per-person model would demand data no
 * contractor maintains and would be wrong the day after it was entered.
 *
 * Derived (never stored, so it cannot go stale against its own inputs):
 *   loaded_daily_cost = size x hours_per_day x base_hourly_cents
 *                        x (1 + burden_bps/10000)
 *
 * `burden_bps` carries payroll taxes, workers' compensation and general
 * liability — the multiplier that separates a wage from what an hour of that
 * crew actually costs, and the single most common omission in a
 * contractor's own numbers.
 */
export const crew = tenantTable(
  "crew",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    name: text("name").notNull(),
    /** Number of people. Must be > 0 — a crew of nobody costs nothing and would divide production by zero. */
    size: integer("size").notNull(),
    baseHourlyCents: integer("base_hourly_cents").notNull(),
    /** Payroll tax + workers' comp + GL, in basis points over the base wage. */
    burdenBps: integer("burden_bps").notNull().default(0),
    hoursPerDay: numeric("hours_per_day", { precision: 4, scale: 2, mode: "number" }).notNull().default(8),
    origin: text("origin", { enum: CREW_ORIGINS }).notNull(),
    baselineLabeled: boolean("baseline_labeled").notNull().default(false),
    deletedAt: timestamp("deleted_at", { withTimezone: true }),
  },
  (t) => [
    index("crew_company_id_idx").on(t.companyId),
    check("crew_size_check", sql`${t.size} > 0`),
    check("crew_base_hourly_cents_check", sql`${t.baseHourlyCents} >= 0`),
    check("crew_burden_bps_check", sql`${t.burdenBps} >= 0`),
    check("crew_hours_per_day_check", sql`${t.hoursPerDay} > 0`),
    check("crew_origin_check", sql`${t.origin} in ('baseline', 'manual')`),
  ],
);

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
    /** RETAINED, and now CHECK-enforced equal to the five components below (research.md D1). */
    unitCostCents: integer("unit_cost_cents").notNull(),
    defaultMarkupBps: integer("default_markup_bps"),
    sku: text("sku"),
    origin: text("origin", { enum: PRICE_BOOK_ITEM_ORIGINS }).notNull(),
    baselineLabeled: boolean("baseline_labeled").notNull().default(false),
    // --- The five cost components (feature 002, migration 0037) ---------
    // Every one defaults to 0 and migration 0037 seeds the split from
    // `kind`, so a migrated row's sum is unchanged and nothing about its
    // price moves (SC-010).
    materialCostCents: integer("material_cost_cents").notNull().default(0),
    laborCostCents: integer("labor_cost_cents").notNull().default(0),
    equipmentCostCents: integer("equipment_cost_cents").notNull().default(0),
    subCostCents: integer("sub_cost_cents").notNull().default(0),
    otherCostCents: integer("other_cost_cents").notNull().default(0),
    laborBasis: text("labor_basis", { enum: PRICE_BOOK_LABOR_BASES }).notNull().default("none"),
    crewId: uuid("crew_id").references(() => crew.id),
    /** Units of `unit` per crew-day. Required, and > 0, when `labor_basis = 'crew_production'`. */
    productionRate: numeric("production_rate", { precision: 10, scale: 3, mode: "number" }),
    /**
     * CREW-hours per unit, not person-hours. Named in full precisely because
     * that ambiguity is the classic way a labor estimate comes out N times
     * too big or too small, where N is the crew size.
     */
    crewHoursPerUnit: numeric("crew_hours_per_unit", { precision: 10, scale: 4, mode: "number" }),
    laborCostSource: text("labor_cost_source", { enum: PRICE_BOOK_LABOR_COST_SOURCES }).notNull().default("override"),
    /** Compared against `crew.updated_at` to detect a stale derived labor cost. */
    laborCostRecomputedAt: timestamp("labor_cost_recomputed_at", { withTimezone: true }),
    /**
     * FALSE IS THE IMPORTANT DEFAULT (research.md D7). Waste applies to
     * field shingles; starter course, ridge cap, drip edge and flashing are
     * separate quantities, which is exactly why they are the most commonly
     * forgotten items in the trade. Migration 0037 sets this true only where
     * an item's own assembly formula already references `waste_bps` —
     * data-driven, never matched on the item's name.
     */
    wasteApplies: boolean("waste_applies").notNull().default(false),
    defaultWasteBps: integer("default_waste_bps"),
    /** Per-item non-taxable flag (FR-022). True keeps every migrated row taxed exactly as before. */
    taxable: boolean("taxable").notNull().default(true),
    vendorName: text("vendor_name"),
    effectiveFrom: date("effective_from"),
    effectiveTo: date("effective_to"),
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
    // --- Feature 002, migration 0037 ------------------------------------
    index("price_book_item_crew_id_idx").on(t.crewId),
    /**
     * THE INVARIANT THE WHOLE COST MODEL RESTS ON (research.md D1,
     * contracts/api.md §1). A `GENERATED ALWAYS AS ... STORED` column would
     * make drift structurally impossible, but it requires dropping and
     * re-adding a NOT NULL column that the assembly insert, the AI pricing
     * path, the CSV importer, the baseline seed and the export all read. A
     * CHECK gives the same guarantee with a reversible migration.
     *
     * Added NOT VALID and then VALIDATEd in 0037, after the backfill — see
     * that file.
     */
    check(
      "price_book_item_components_sum_check",
      sql`${t.materialCostCents} + ${t.laborCostCents} + ${t.equipmentCostCents} + ${t.subCostCents} + ${t.otherCostCents} = ${t.unitCostCents}`,
    ),
    check(
      "price_book_item_labor_basis_check",
      sql`${t.laborBasis} in ('none', 'flat', 'crew_production', 'crew_hours')`,
    ),
    check(
      "price_book_item_labor_cost_source_check",
      sql`${t.laborCostSource} in ('override', 'derived')`,
    ),
    /** data-model.md §1: "`crew_production` requires a crew and a positive production rate." */
    check(
      "price_book_item_crew_production_check",
      sql`${t.laborBasis} <> 'crew_production' or (${t.crewId} is not null and ${t.productionRate} is not null and ${t.productionRate} > 0)`,
    ),
    /** The same guarantee for the hours-per-unit basis: crew-hours with no crew price nothing. */
    check(
      "price_book_item_crew_hours_check",
      sql`${t.laborBasis} <> 'crew_hours' or (${t.crewId} is not null and ${t.crewHoursPerUnit} is not null and ${t.crewHoursPerUnit} > 0)`,
    ),
    /** data-model.md §1: "an effective range must not invert." */
    check(
      "price_book_item_effective_range_check",
      sql`${t.effectiveFrom} is null or ${t.effectiveTo} is null or ${t.effectiveTo} >= ${t.effectiveFrom}`,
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
    // --- Assembly structure (feature 002, migration 0041) --------------
    /**
     * Dense, 1-based, and the order items are EVALUATED and inserted in.
     * Before this the insert iterated an unordered query, so the same
     * assembly could produce its lines in a different order on two runs.
     * Backfilled by `created_at, id`, which is stable and is the closest
     * thing to the order they were authored in.
     */
    position: integer("position").notNull().default(1),
    /** Not inserted unless the estimator asks for it. Neutral default: every migrated row is included exactly as before. */
    optional: boolean("optional").notNull().default(false),
    /**
     * A typed JSON predicate (research.md D6, evaluated by
     * src/modules/pricebook/conditions.ts) deciding whether this item
     * belongs on THIS roof. NULL means "always", which is what every
     * migrated row gets.
     *
     * Distinct from a conditional `quantity_formula`, and both are
     * legitimate: a formula that evaluates to zero still produces a line at
     * zero quantity, which is right for a charge that scales to nothing and
     * wrong for an item that simply does not belong on the job.
     */
    condition: jsonb("condition"),
    /** Per-assembly waste override — the FIRST resolution step in contracts/api.md §1 step 2. NULL falls through to the catalog item's default. */
    wasteBps: integer("waste_bps"),
    lineType: text("line_type", { enum: ESTIMATE_LINE_TYPES }).notNull().default("standard"),
  },
  (t) => [
    index("assembly_item_company_id_idx").on(t.companyId),
    index("assembly_item_assembly_id_idx").on(t.assemblyId),
    index("assembly_item_price_book_item_id_idx").on(t.priceBookItemId),
    check("assembly_item_position_check", sql`${t.position} > 0`),
    /**
     * THE STRUCTURAL GUARD FOR A FORGETFUL WRITER (migration 0044, fix round
     * 2). `position` is a column migration 0041 derived and then ASSERTED,
     * and two writers had to be taught to set it. A test that provisions a
     * company and checks the result catches the writers it knows about; it
     * cannot catch the one nobody told it about, because it enumerates its
     * subjects. This does — at the database, on the second row.
     *
     * `DEFAULT 1` stays, and that is deliberate rather than an oversight.
     * With uniqueness enforced, the default is only ever reachable for an
     * assembly's FIRST item, where 1 is the right answer; the second insert
     * from a writer that forgot fails here. Dropping the default would
     * additionally reject a one-item assembly whose position is correct.
     */
    uniqueIndex("assembly_item_assembly_position_unique").on(t.assemblyId, t.position),
    check("assembly_item_waste_bps_check", sql`${t.wasteBps} is null or ${t.wasteBps} >= 0`),
    check(
      "assembly_item_line_type_check",
      sql`${t.lineType} in ('standard', 'unit_price', 'allowance', 'alternate', 'optional', 'note')`,
    ),
  ],
);

/**
 * data-model.md / research.md D5: NAMED ASSEMBLY VARIABLES — the sanctioned
 * alternative to cross-line references, which were rejected outright.
 *
 * Each row is a name and an expression over the measurement whitelist plus
 * every variable BEFORE it in `position` order. The assembly evaluates them
 * in that order and each one joins the scope its item formulas are
 * evaluated against, so `steep_squares` can be computed once and read by
 * four items instead of being restated (and mistyped) in four formulas.
 *
 * WHY NOT LET ONE LINE REFERENCE ANOTHER, which is what an estimator would
 * ask for first: that puts ordering and cycle detection into a module that
 * is currently pure, database-free and total. A strictly-ordered list of
 * named values covers every motivating case with neither.
 */
export const assemblyVariable = tenantTable(
  "assembly_variable",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    assemblyId: uuid("assembly_id")
      .notNull()
      .references(() => assembly.id),
    /** A formula identifier: it has to be spellable in a `quantity_formula`. */
    name: text("name").notNull(),
    /** The expression, in the same grammar as a `quantity_formula`. */
    expression: text("expression").notNull(),
    /** Evaluation order. Dense, 1-based; a variable may only read the ones before it. */
    position: integer("position").notNull(),
    note: text("note"),
  },
  (t) => [
    index("assembly_variable_company_id_idx").on(t.companyId),
    index("assembly_variable_assembly_id_idx").on(t.assemblyId),
    uniqueIndex("assembly_variable_assembly_name_unique").on(t.assemblyId, t.name),
    check("assembly_variable_position_check", sql`${t.position} > 0`),
    /**
     * The name must be a legal formula identifier, enforced HERE and not
     * only in the domain layer: `quantity_formula` is an unvalidated text
     * column, and a variable called `2x` or `steep squares` is one nothing
     * could ever reference — a row that is silently useless rather than
     * loudly rejected.
     */
    check("assembly_variable_name_check", sql`${t.name} ~ '^[a-zA-Z_][a-zA-Z0-9_]*$'`),
  ],
);
