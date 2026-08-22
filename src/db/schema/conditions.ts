import { sql } from "drizzle-orm";
import { boolean, check, index, integer, jsonb, text, timestamp, uniqueIndex, uuid } from "drizzle-orm/pg-core";
import { estimateLine } from "./estimate";
import { COST_COMPONENTS } from "./pricebook";
import { tenantTable } from "./tenant";

/**
 * Conditions — the named, banded adjustments that make a price reflect the
 * job rather than the roof's area (data-model.md §2, research.md D4).
 *
 * WHAT THE INDUSTRY ALREADY DOES, and this is not an invention. Xactimate
 * carries `RFG STEEP` for 7/12-9/12, `STEEP>` for 10/12-12/12, `STEEP>>`
 * above that, `RFG HIGH` for two storeys and above, and `ARMV`/`ARMV>`/
 * `ARMV>>` for tear-off by layer count. NECA's Manual of Labor Units does the
 * same for electrical, with normal/difficult/very-difficult columns and
 * height factors from +0% at one to two floors to +13% at twenty to thirty.
 * A product that cannot express a band cannot price the jobs that lose money.
 *
 * MULTIPLICATIVE, NOT ADDITIVE (research.md D4). Pitch, height and layer
 * count are independent physical effects: a steep two-storey three-layer
 * tear-off is harder than the sum of its parts suggests, and additive
 * stacking underprices exactly the jobs with the least margin for error.
 *
 * SNAPSHOTTED ONTO THE LINE, which is what makes the approved-lock honest.
 * `estimate_line_modifier` is not a join table pointing at the catalog — it
 * is a COPY of everything that decided the number, taken at pricing time. A
 * contractor who retunes their steep band next month must not thereby change
 * an estimate they have already approved and sent (FR-009, SC-009), and no
 * amount of care at read time can give that guarantee if the factor lives
 * only in the catalog.
 */

/** `condition_modifier.category` — what KIND of site condition this is, for grouping in the editor and in the "why is this number what it is" panel. */
export const CONDITION_CATEGORIES = [
  "pitch",
  "story",
  "layers",
  "access",
  "shift",
  "complexity",
  "region",
  "other",
] as const;
export type ConditionCategory = (typeof CONDITION_CATEGORIES)[number];

/**
 * `condition_modifier.target` — which cost component the factor multiplies.
 *
 * The five components plus `all`. Targeting is the whole reason conditions
 * are not a line-level markup: a steep roof costs more LABOUR and not one
 * cent more shingle, and a model that cannot say so inflates the material
 * cost of every steep job.
 */
export const CONDITION_TARGETS = [...COST_COMPONENTS, "all"] as const;
export type ConditionTarget = (typeof CONDITION_TARGETS)[number];

/** `condition_modifier.origin` — how the row entered the catalog, exactly as `crew.origin` records it. */
export const CONDITION_MODIFIER_ORIGINS = ["baseline", "manual"] as const;
export type ConditionModifierOrigin = (typeof CONDITION_MODIFIER_ORIGINS)[number];

/**
 * `estimate_line_modifier.source` — WHO decided this modifier belonged on
 * this line. `auto` is the server evaluating a predicate against a verified
 * measurement; `manual` is a human adding one by hand; `ai_suggested` is
 * reserved for a suggestion that the server independently confirmed
 * (contracts/api.md §5: a suggestion whose predicate fails is recorded as
 * rejected on the `ai_event` and never applied, so this value can only ever
 * mean "the model raised it AND the predicate held").
 */
export const LINE_MODIFIER_SOURCES = ["auto", "manual", "ai_suggested"] as const;
export type LineModifierSource = (typeof LINE_MODIFIER_SOURCES)[number];

/**
 * A named adjustment in the catalog: what it is called, what it multiplies,
 * by how much, in what order, and the predicate deciding whether it belongs
 * on THIS roof.
 *
 * `factor_bps` IS A DELTA, not a multiplier. Zero is neutral, 2500 is +25%,
 * and a negative value is a legitimate discount (a shallow, single-storey,
 * new-construction roof genuinely costs less than the base). The lower bound
 * of `> -10000` is the point at which a factor would take a cost below zero,
 * which is not a discount but a refusal to charge.
 */
export const conditionModifier = tenantTable(
  "condition_modifier",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    /**
     * The stable identifier a human types and a bid document prints —
     * `STEEP_GT`, `HIGH_2STORY`, `ARMV_2`. Unique per company among
     * non-deleted rows, so a code always names one thing.
     */
    code: text("code").notNull(),
    name: text("name").notNull(),
    category: text("category", { enum: CONDITION_CATEGORIES }).notNull(),
    target: text("target", { enum: CONDITION_TARGETS }).notNull(),
    /** Basis points ADDED to the running basis. 0 is neutral; negative is a discount; must exceed -10000. */
    factorBps: integer("factor_bps").notNull(),
    /**
     * Application order, low first, ties broken by `code` (FR-006: "where
     * two conditions share an application order, the tie MUST be broken
     * deterministically by their identifiers, so the same inputs always
     * produce the same money"). Multiplicative stacking is not commutative
     * once each step is rounded, so this column decides cents.
     */
    applyOrder: integer("apply_order").notNull().default(100),
    /**
     * The typed JSON predicate (src/modules/pricebook/conditions.ts).
     * NULL means MANUAL ONLY — a modifier a human attaches deliberately and
     * that never fires on its own. Deliberately not "always": a factor that
     * silently applied to every job because its author left the predicate
     * blank is the failure this nullability exists to avoid.
     */
    condition: jsonb("condition"),
    /**
     * Restrict to catalog items of these `price_book_item.kind` values.
     * NULL means every kind. A `text[]`, and empty is refused, for the same
     * reason `conditions.ts` refuses an empty `all`: a list that shrank to
     * nothing would silently change meaning from "these kinds" to "all
     * kinds" or "no kinds", and neither is what deleting the last row meant.
     */
    appliesToKinds: text("applies_to_kinds").array(),
    origin: text("origin", { enum: CONDITION_MODIFIER_ORIGINS }).notNull(),
    /**
     * Constitution VI, and FR-010 in particular: an industry-baseline
     * condition MUST block both sending a proposal and submitting a bid,
     * exactly as a baseline PRICE already does. A bid binds the
     * subcontractor once a general contractor relies on it, so the bid path
     * must not be the weaker gate.
     */
    baselineLabeled: boolean("baseline_labeled").notNull().default(false),
    /** Switched off without being deleted — the history on already-priced lines stays readable. */
    active: boolean("active").notNull().default(true),
    deletedAt: timestamp("deleted_at", { withTimezone: true }),
  },
  (t) => [
    index("condition_modifier_company_id_idx").on(t.companyId),
    /** The pricing path's query shape: this company's live, active modifiers. */
    index("condition_modifier_company_active_idx")
      .on(t.companyId, t.applyOrder, t.code)
      .where(sql`${t.deletedAt} is null and ${t.active}`),
    uniqueIndex("condition_modifier_company_code_unique")
      .on(t.companyId, t.code)
      .where(sql`${t.deletedAt} is null`),
    check("condition_modifier_code_check", sql`length(btrim(${t.code})) > 0`),
    check(
      "condition_modifier_category_check",
      sql`${t.category} in ('pitch', 'story', 'layers', 'access', 'shift', 'complexity', 'region', 'other')`,
    ),
    check(
      "condition_modifier_target_check",
      sql`${t.target} in ('material', 'labor', 'equipment', 'sub', 'other', 'all')`,
    ),
    /**
     * data-model.md §2: "`factor_bps` (**delta**: 0 is neutral, negative
     * permitted, > -10000)". At exactly -10000 a factor zeroes the component
     * it targets; below it, it would drive the cost negative and the sum
     * CHECK on the line would start rejecting perfectly ordinary estimates.
     */
    check("condition_modifier_factor_bps_check", sql`${t.factorBps} > -10000`),
    check("condition_modifier_origin_check", sql`${t.origin} in ('baseline', 'manual')`),
    /** An empty array is refused; NULL is how "every kind" is spelled. */
    check(
      "condition_modifier_applies_to_kinds_check",
      // `cardinality`, not `array_length(x, 1)`: the latter is NULL for an
      // empty array, `NULL > 0` is NULL, and a CHECK passes on NULL -- so this
      // constraint accepted `{}` from migration 0045 until 0055 corrected it.
      // Group H found it on a real server; the shape was copied from here into
      // three more constraints before anyone drove it.
      sql`${t.appliesToKinds} is null or cardinality(${t.appliesToKinds}) > 0`,
    ),
  ],
);

/**
 * What actually happened to one line, recorded at pricing time — the rows the
 * "why is this number what it is" panel reads, and the rows the closure
 * invariant is stated over.
 *
 * EVERY FIELD IS A COPY. `condition_modifier_id` is provenance only and is
 * nullable: the catalog row may later be deleted, and this record must
 * survive it intact, because it is the explanation attached to money a
 * customer was quoted.
 *
 * THE CLOSURE INVARIANT (data-model.md §2, contracts/api.md §1): for each
 * target component, `final = base + Σ delta_cents` exactly, and
 * `Σ line_delta_cents` equals the change in that component's LINE cost. Both
 * hold by construction because each step rounds against the RUNNING basis
 * and stores what it did — see src/modules/estimate/modifiers.ts. Rounding
 * once at the end would break the reconciliation and the panel would start
 * quoting amounts that do not add up to the number beside them.
 */
export const estimateLineModifier = tenantTable(
  "estimate_line_modifier",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    estimateLineId: uuid("estimate_line_id")
      .notNull()
      .references(() => estimateLine.id, { onDelete: "cascade" }),
    /** Provenance only, and nullable on purpose — see the docstring above. */
    conditionModifierId: uuid("condition_modifier_id").references(() => conditionModifier.id),
    code: text("code").notNull(),
    name: text("name").notNull(),
    target: text("target", { enum: CONDITION_TARGETS }).notNull(),
    factorBps: integer("factor_bps").notNull(),
    applyOrder: integer("apply_order").notNull(),
    /** The running per-unit component cost this modifier multiplied — the second column of the panel. */
    basisCents: integer("basis_cents").notNull(),
    /** What it added to that basis, per unit. Negative for a discount. */
    deltaCents: integer("delta_cents").notNull(),
    /** What it added to the LINE — the change in the target's line cost, which is what makes the column sum to the line's movement exactly. */
    lineDeltaCents: integer("line_delta_cents").notNull(),
    /** The human sentence from `evaluateCondition`: "pitch rise is 10, which is between 10 and 12". */
    reason: text("reason").notNull(),
    source: text("source", { enum: LINE_MODIFIER_SOURCES }).notNull(),
    baselineLabeled: boolean("baseline_labeled").notNull().default(false),
  },
  (t) => [
    index("estimate_line_modifier_company_id_idx").on(t.companyId),
    index("estimate_line_modifier_estimate_line_id_idx").on(t.estimateLineId),
    index("estimate_line_modifier_condition_modifier_id_idx").on(t.conditionModifierId),
    /**
     * A STRUCTURAL GUARD, not a tidiness constraint (the same reasoning
     * `assembly_item_assembly_position_unique` records). A code applied
     * twice to one line double-counts its own delta and breaks the closure
     * invariant — the panel would show two rows that sum to more than the
     * line moved. Re-pricing deletes and re-inserts within one transaction,
     * so the honest path is unaffected; a writer that forgets to clear the
     * old rows first fails here, on its second insert, whoever wrote it and
     * whenever it was added.
     */
    uniqueIndex("estimate_line_modifier_line_code_unique").on(t.estimateLineId, t.code),
    check("estimate_line_modifier_code_check", sql`length(btrim(${t.code})) > 0`),
    check(
      "estimate_line_modifier_target_check",
      sql`${t.target} in ('material', 'labor', 'equipment', 'sub', 'other', 'all')`,
    ),
    check("estimate_line_modifier_factor_bps_check", sql`${t.factorBps} > -10000`),
    /** A component cost is never negative, so neither is the basis a modifier multiplied. */
    check("estimate_line_modifier_basis_cents_check", sql`${t.basisCents} >= 0`),
    check("estimate_line_modifier_reason_check", sql`length(btrim(${t.reason})) > 0`),
    check(
      "estimate_line_modifier_source_check",
      sql`${t.source} in ('auto', 'manual', 'ai_suggested')`,
    ),
  ],
);
