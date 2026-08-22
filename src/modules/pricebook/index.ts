// SERVER-ONLY MODULE: writes to the database via withCompany. Under plain
// Vitest/Node the `server-only` specifier is aliased to an empty stub —
// see vitest.config.ts.
import "server-only";

import { and, desc, eq, inArray, isNull } from "drizzle-orm";
import type { Database } from "@/db";
import { withCompany } from "@/db";
import {
  conditionModifier,
  type ConditionCategory,
  type ConditionModifierOrigin,
  type ConditionTarget,
} from "@/db/schema/conditions";
import type { EstimateLineType } from "@/db/schema/line-type";
import {
  assembly,
  assemblyItem,
  assemblyVariable,
  costComponentsForKind,
  crew,
  priceBookItem,
  type AssemblyJobType,
  type CostComponentCents,
  type CrewOrigin,
  type PriceBookItemKind,
  type PriceBookItemOrigin,
  type PriceBookItemUnit,
} from "@/db/schema/pricebook";
import type { Session } from "@/lib/auth";
import { isChanged } from "@/lib/patch";
import { writeAudit } from "@/modules/audit";
import { BASELINE_CONDITION_MODIFIERS } from "./baseline";
import { parseConditionPredicate } from "./conditions";
import {
  crewHoursPerUnit,
  derivedLaborCostCents,
  isDerivedLaborStale,
  LaborError,
  loadedDailyCostCents,
  loadedHourlyCostCents,
  type CrewCostInputs,
  type LaborDerivation,
} from "./labor";
import {
  evaluateAst,
  FormulaError,
  MEASUREMENT_FORMULA_KEYS,
  parseFormula,
  validateFormula,
  type FormulaValues,
} from "@/modules/pricebook/formula";

/**
 * Thrown for pricebook mutations that are rejected by a domain rule (as
 * opposed to a generic not-found/programming error) — lets callers (server
 * actions / UI) distinguish "this item doesn't exist" from "this item is
 * soft-deleted and can't be edited" and show the right message.
 */
export class PriceBookDomainError extends Error {
  constructor(
    message: string,
    readonly code:
      | "not_found"
      | "soft_deleted"
      | "invalid_variable"
      | "invalid_formula"
      /** A role that may not do this (contracts/api.md §2: `recomputeDerivedLabor` is owner_office). The refusal names the role required, never a bare 403. */
      | "forbidden"
      /** A crew or rate that cannot produce a cost — the `LaborError` message, surfaced with the domain's own code so the settings form can show it beside the input. */
      | "invalid_labor_basis"
      /** A stored predicate that cannot be read — a band that can never fire is a row that is silently useless. */
      | "invalid_condition"
      /** A supplied component split that disagrees with a supplied total. The components decide; saying so beats guessing. */
      | "invalid_components"
      /** A bare unit cost over a split nobody can re-derive from `kind` — the refusal names the component editor. */
      | "authored_split",
  ) {
    super(message);
    this.name = "PriceBookDomainError";
  }
}

// --- price_book_item ---------------------------------------------------------

export interface CreatePriceBookItemParams {
  kind: PriceBookItemKind;
  name: string;
  unit: PriceBookItemUnit;
  unitCostCents: number;
  defaultMarkupBps?: number | null;
  sku?: string | null;
  origin: PriceBookItemOrigin;
  baselineLabeled?: boolean;
  /**
   * Does this item take a waste factor (research.md D7)? FALSE IS THE
   * IMPORTANT DEFAULT: waste applies to field shingles, while starter
   * course, ridge cap, drip edge and flashing are separate quantities.
   *
   * Settable here as of the Group C review (finding 6). Migration 0037
   * backfilled the column once and then nothing could ever write it again —
   * every row this function created was `false` with no way to say
   * otherwise, so T045's price-book editor had nothing to save into.
   */
  wasteApplies?: boolean;
}

export interface PriceBookItemResult {
  id: string;
}

export async function createPriceBookItem(
  session: Session,
  params: CreatePriceBookItemParams,
  db?: Database,
): Promise<PriceBookItemResult> {
  return withCompany(
    session.companyId,
    async (tx) => {
      const [row] = await tx
        .insert(priceBookItem)
        .values({
          companyId: session.companyId,
          kind: params.kind,
          name: params.name,
          unit: params.unit,
          unitCostCents: params.unitCostCents,
          // Feature 002 (T014's rule, applied to every writer): the five
          // components must sum to `unit_cost_cents`, so the split is
          // derived from `kind` by the one shared mapping. A component
          // editor arrives with T045; until then `kind` is the only
          // categorical fact anyone has supplied about this row.
          ...costComponentsForKind(params.kind, params.unitCostCents),
          defaultMarkupBps: params.defaultMarkupBps ?? null,
          sku: params.sku ?? null,
          origin: params.origin,
          baselineLabeled: params.baselineLabeled ?? false,
          wasteApplies: params.wasteApplies ?? false,
        })
        .returning({ id: priceBookItem.id });
      if (!row) {
        throw new Error("createPriceBookItem: insert returned no row");
      }

      await writeAudit(tx, {
        companyId: session.companyId,
        entityType: "price_book_item",
        entityId: row.id,
        action: "created",
        actorUserId: session.userId,
        newValue: params,
      });

      return { id: row.id };
    },
    db,
  );
}

export interface ListPriceBookItemsOptions {
  /** Page size (polish audit I11 — the settings page previously rendered EVERY item with a full inline edit form). Capped at 500. */
  limit?: number;
  offset?: number;
}

/** Non-deleted price book items. Pass `limit`/`offset` for the paginated settings page; omitted -> full list (domain callers like the AI-draft catalog load genuinely need every row). */
export async function listPriceBookItems(
  session: Session,
  db?: Database,
  options: ListPriceBookItemsOptions = {},
): Promise<(typeof priceBookItem.$inferSelect)[]> {
  return withCompany(
    session.companyId,
    (tx) => {
      const base = tx.select().from(priceBookItem).where(isNull(priceBookItem.deletedAt)).orderBy(priceBookItem.name, priceBookItem.id);
      if (options.limit === undefined && options.offset === undefined) {
        return base;
      }
      return base.limit(Math.min(options.limit ?? 200, 500)).offset(options.offset ?? 0);
    },
    db,
  );
}

export interface UpdatePriceBookItemParams {
  priceBookItemId: string;
  name?: string;
  unitCostCents?: number;
  defaultMarkupBps?: number | null;
  sku?: string | null;
  /**
   * AN EXPLICIT FIVE-COMPONENT SPLIT (T045). When supplied, `unit_cost_cents`
   * becomes its sum and `kind` decides nothing — the whole point of the
   * component editor is that a human can say $60 of this $135 is labour, and
   * `kind` cannot express that.
   */
  components?: CostComponentCents;
  /** research.md D7. False is the important default; the editor is what makes it settable per item. */
  wasteApplies?: boolean;
  defaultWasteBps?: number | null;
  /** FR-022's per-item non-taxable flag. Copied onto every line priced from this item. */
  taxable?: boolean;
}

function componentsOf(row: CostComponentCents): CostComponentCents {
  return {
    materialCostCents: row.materialCostCents,
    laborCostCents: row.laborCostCents,
    equipmentCostCents: row.equipmentCostCents,
    subCostCents: row.subCostCents,
    otherCostCents: row.otherCostCents,
  };
}

function componentsSum(components: CostComponentCents): number {
  return (
    components.materialCostCents +
    components.laborCostCents +
    components.equipmentCostCents +
    components.subCostCents +
    components.otherCostCents
  );
}

/**
 * Is this row's split just its `kind` restated — i.e. has nobody authored one?
 *
 * The question the re-split rule turns on. Migration 0037 and every writer
 * before the component editor derived the split from `kind`, so a row in that
 * shape carries no human judgement about where its cost sits and re-deriving
 * it from `kind` loses nothing. A row that does NOT match has a split somebody
 * decided on, and quietly overwriting it is the defect this predicate exists
 * to prevent.
 */
function splitIsJustTheKind(row: typeof priceBookItem.$inferSelect): boolean {
  const derived = costComponentsForKind(row.kind, row.unitCostCents);
  const actual = componentsOf(row);
  return (
    derived.materialCostCents === actual.materialCostCents &&
    derived.laborCostCents === actual.laborCostCents &&
    derived.equipmentCostCents === actual.equipmentCostCents &&
    derived.subCostCents === actual.subCostCents &&
    derived.otherCostCents === actual.otherCostCents
  );
}

/**
 * Update a price book item. Two domain rules (Group F deferred minors,
 * in-scope for group-G):
 *
 *   1. Soft-deleted items are rejected with `PriceBookDomainError` — a
 *      deleted catalog row is not editable (it must be un-deleted, or a
 *      fresh item created, not silently revived-via-edit).
 *   2. A patch that changes nothing is a no-op: it returns without touching
 *      the DB or writing an audit row. Two reasons. Mechanically, without
 *      the guard `tx.update(...).set({})` would build an `UPDATE` with no
 *      `SET` clause — Drizzle throws on an empty `.set()` call — turning a
 *      harmless "no changes" request into a hard crash. Substantively, the
 *      settings page's edit form posts all four fields on every Save, so a
 *      key-presence test alone ("is this key in the patch?") still issued
 *      an `UPDATE` and appended a `price_book_item/updated` audit row whose
 *      `previousValue` equalled its `newValue` — noise in a trail that
 *      exists to show what changed. `isChanged` (@/lib/patch, review N9)
 *      compares each field against the row instead; it is the same
 *      predicate estimate line saves use. `price_book_item` has no `jsonb`
 *      column, so only its primitive/null rules are in play here.
 *   3. Repricing a labeled-baseline row CLEARS `baseline_labeled`
 *      (`docs/known-limitations.md` 7.17, launch gate 6.7). The flag means
 *      one thing: "this number came from us, not from you." The moment a
 *      human types their own price over it that stops being true, so the
 *      label — and with it the FR-008 block that refuses to put the row's
 *      number in front of a homeowner — has to go. Before this, NOTHING in
 *      the product could clear it: a contractor who followed onboarding
 *      ("open Settings > Price book and put your own costs in") edited all
 *      15 seeded rows and still could not send a single proposal.
 *
 *      Only a PRICING field counts — `unit_cost_cents` or
 *      `default_markup_bps`, the two columns that decide the money a
 *      homeowner is shown. A name or SKU edit does NOT clear it: renaming
 *      "Architectural Shingles (bundle)" or filling in the part number you
 *      order it by does not make the cost under it yours, and clearing on
 *      a rename is precisely the constitution VI violation the flag exists
 *      to prevent (industry data presented as the contractor's own).
 *      Erring this way is also the safe direction — the contractor who
 *      wants the block gone types a real cost, which is the whole point of
 *      the exercise.
 *
 *      `origin` is deliberately LEFT as `baseline`: it records how the row
 *      entered the catalog (schema: "how the row entered the catalog"),
 *      which is a historical fact that a later edit does not change.
 *      Nothing reads `origin` for the FR-008 gate — `getProposalReadiness`
 *      and the "Industry baseline" chip both key on `baseline_labeled`
 *      alone (src/modules/estimate/sourcing.test.ts pins this) — so
 *      rewriting it would buy nothing and falsify provenance.
 *
 *      Rule 2 still governs: a Save that types nothing changes nothing,
 *      label included, and writes no audit row. The clear rides the SAME
 *      `updated` audit row as the edit that caused it, whose
 *      `previousValue` is the whole pre-image row — so the trail shows
 *      `baseline_labeled: true` going to `false` next to the cost that
 *      moved it, which matters because this write changes what may be sent
 *      to a homeowner.
 *
 *   4. **A HAND-AUTHORED SPLIT IS NOT RE-DERIVED FROM `kind` (T045).** Until
 *      this group nothing could author one, so re-splitting from `kind` on
 *      every reprice was correct and this function did exactly that. The
 *      component editor makes it destructive: an item whose $135 a square is
 *      $75 labour and $60 material would silently become $135 of whichever
 *      single component its `kind` names, on a Save that only meant to move
 *      the price. The rule now has three branches:
 *
 *        - `components` supplied  -> those five columns, and
 *          `unit_cost_cents` becomes their sum. `kind` decides nothing.
 *        - only `unitCostCents`, and the row's split IS just its `kind`
 *          restated -> re-split from `kind`, exactly as before. This is
 *          every row nobody has taken apart, which is most of them.
 *        - only `unitCostCents`, and the row carries an AUTHORED split ->
 *          REFUSED, naming what to do instead. A domain refusal that names
 *          the requirement (contracts/api.md §2) beats silently choosing
 *          which of the two numbers the caller meant. No shipped surface can
 *          reach this branch — the editor posts components — so it is a
 *          guard for the next writer, which is who it is for.
 */
export async function updatePriceBookItem(
  session: Session,
  params: UpdatePriceBookItemParams,
  db?: Database,
): Promise<void> {
  await withCompany(
    session.companyId,
    async (tx) => {
      // FOR UPDATE, for the same reason `softDeletePriceBookItem` twenty
      // lines below takes it: pre-image freshness. This row's `unit_cost_cents`
      // is what an estimate line snapshots and what decides whether a
      // proposal may be sent (FR-008), so the audited `previousValue` must
      // be the row this write actually updates, not one another transaction
      // has since moved. Without the lock the VALUE was already safe —
      // `isChanged` against a stale pre-image declines to write rather than
      // clobbering — but the audit row could name a cost that was never
      // there, on the one field that gates what reaches a homeowner.
      const [existing] = await tx
        .select()
        .from(priceBookItem)
        .where(eq(priceBookItem.id, params.priceBookItemId))
        .limit(1)
        .for("update");
      if (!existing) {
        throw new PriceBookDomainError(
          `updatePriceBookItem: price book item ${params.priceBookItemId} not found`,
          "not_found",
        );
      }
      if (existing.deletedAt !== null) {
        throw new PriceBookDomainError(
          `updatePriceBookItem: price book item ${params.priceBookItemId} is soft-deleted and cannot be updated`,
          "soft_deleted",
        );
      }

      // Rule 4's first branch: a supplied split decides the total, so it is
      // resolved BEFORE `unitCostCents` is compared. A caller that supplies
      // both and disagrees with itself is a programming error, not a pricing
      // scenario — say so rather than silently preferring one.
      const suppliedComponents = params.components;
      if (suppliedComponents !== undefined) {
        const sum = componentsSum(suppliedComponents);
        if (params.unitCostCents !== undefined && params.unitCostCents !== sum) {
          throw new PriceBookDomainError(
            `updatePriceBookItem: the supplied components sum to ${sum} but the supplied unit cost is ${params.unitCostCents} — they must agree, and the components are what decides.`,
            "invalid_components",
          );
        }
      }
      const effectiveUnitCostCents =
        suppliedComponents !== undefined ? componentsSum(suppliedComponents) : params.unitCostCents;

      const changes: Partial<typeof priceBookItem.$inferInsert> = {};
      if (isChanged(existing.name, params.name)) changes.name = params.name;
      if (isChanged(existing.unitCostCents, effectiveUnitCostCents)) changes.unitCostCents = effectiveUnitCostCents;
      if (isChanged(existing.defaultMarkupBps, params.defaultMarkupBps)) changes.defaultMarkupBps = params.defaultMarkupBps;
      if (isChanged(existing.sku, params.sku)) changes.sku = params.sku;
      if (isChanged(existing.wasteApplies, params.wasteApplies)) changes.wasteApplies = params.wasteApplies;
      if (isChanged(existing.defaultWasteBps, params.defaultWasteBps)) changes.defaultWasteBps = params.defaultWasteBps;
      if (isChanged(existing.taxable, params.taxable)) changes.taxable = params.taxable;

      // Feature 002: the components and `unit_cost_cents` move together, or
      // `price_book_item_components_sum_check` rejects the UPDATE. Which set
      // of numbers is authoritative is rule 4's whole subject.
      let componentsMoved = false;
      if (suppliedComponents !== undefined) {
        for (const [column, value] of Object.entries(suppliedComponents) as [keyof CostComponentCents, number][]) {
          if (isChanged(existing[column], value)) {
            changes[column] = value;
            componentsMoved = true;
          }
        }
      } else if (changes.unitCostCents !== undefined) {
        if (!splitIsJustTheKind(existing)) {
          // Rule 4's third branch. Refusing is the only answer that does not
          // guess: with a hand-authored split and a bare new total, nobody
          // has said which component absorbed the change.
          throw new PriceBookDomainError(
            `updatePriceBookItem: "${existing.name}" has a cost split across components that nobody can re-derive from its kind — edit the components instead of the total, and the unit cost follows their sum.`,
            "authored_split",
          );
        }
        // Re-split from `kind` — the same rule the insert path and migration
        // 0037 use — and still through `isChanged`, so a re-posted identical
        // cost writes nothing at all (the no-op-write defect this codebase
        // shipped four times before `isChanged` existed).
        const components = costComponentsForKind(existing.kind, changes.unitCostCents);
        for (const [column, value] of Object.entries(components) as [keyof typeof components, number][]) {
          if (isChanged(existing[column], value)) {
            changes[column] = value;
            componentsMoved = true;
          }
        }
      }

      // FR-002's second half, made real: "MUST allow an estimator to
      // override the derived value." Typing a cost over a DERIVED labour
      // figure IS that override — the number in the column is now the
      // human's, so the row stops claiming to be derived and stops
      // appearing in the staleness list. Its `crew_id` and rate stay
      // exactly where they are: they record what the figure was once
      // derived FROM, which a later edit does not change (the same
      // reasoning that leaves `origin` at `baseline` after a reprice).
      //
      // Keyed on the LABOUR component specifically, not on any component
      // moving: editing the material half of a split leaves the derived
      // labour figure exactly as the crew produced it, so demoting it to an
      // override there would falsely claim a human had replaced it.
      if (existing.laborCostSource === "derived" && changes.laborCostCents !== undefined) {
        changes.laborCostSource = "override";
        changes.laborCostRecomputedAt = null;
      }

      // Rule 3 (see docstring). Reads off `changes`, never off `params`, so
      // it inherits `isChanged`'s verdict verbatim: a re-posted identical
      // cost is not a reprice, and a no-op Save cannot strip the label.
      //
      // A COMPONENT MOVE COUNTS AS A REPRICE even at a constant total.
      // Deciding that $60 of a $135 square is material is as much the
      // contractor's own claim about their costs as changing the $135 — and
      // it is a claim the derived-labour arithmetic and per-labour-hour
      // overhead both read.
      const repriced = "unitCostCents" in changes || "defaultMarkupBps" in changes || componentsMoved;
      if (repriced && existing.baselineLabeled) {
        changes.baselineLabeled = false;
      }

      if (Object.keys(changes).length === 0) {
        return;
      }

      await tx.update(priceBookItem).set(changes).where(eq(priceBookItem.id, params.priceBookItemId));

      await writeAudit(tx, {
        companyId: session.companyId,
        entityType: "price_book_item",
        entityId: params.priceBookItemId,
        action: "updated",
        actorUserId: session.userId,
        previousValue: existing,
        newValue: changes,
      });
    },
    db,
  );
}

export async function softDeletePriceBookItem(session: Session, priceBookItemId: string, db?: Database): Promise<void> {
  await withCompany(
    session.companyId,
    async (tx) => {
      // Polish audit M6: capture the pre-image (unit cost / markup /
      // baseline flag at deletion time were previously unrecoverable) and
      // guard against replay — a re-delete must not reset the deletion
      // timestamp or append a second misleading audit row.
      // FOR UPDATE (fix round 1, review finding 8): pre-image freshness —
      // the audited snapshot is the row this write actually soft-deletes.
      const [existing] = await tx.select().from(priceBookItem).where(eq(priceBookItem.id, priceBookItemId)).limit(1).for("update");
      if (!existing) {
        throw new PriceBookDomainError(`softDeletePriceBookItem: price book item ${priceBookItemId} not found`, "not_found");
      }
      if (existing.deletedAt !== null) {
        throw new PriceBookDomainError(
          `softDeletePriceBookItem: price book item ${priceBookItemId} is already deleted`,
          "soft_deleted",
        );
      }

      const result = await tx
        .update(priceBookItem)
        .set({ deletedAt: new Date() })
        .where(and(eq(priceBookItem.id, priceBookItemId), isNull(priceBookItem.deletedAt)))
        .returning({ id: priceBookItem.id });
      if (result.length === 0) {
        throw new PriceBookDomainError(
          `softDeletePriceBookItem: price book item ${priceBookItemId} is already deleted`,
          "soft_deleted",
        );
      }

      await writeAudit(tx, {
        companyId: session.companyId,
        entityType: "price_book_item",
        entityId: priceBookItemId,
        action: "deleted",
        actorUserId: session.userId,
        previousValue: existing,
      });
    },
    db,
  );
}

// --- crew (T035) -----------------------------------------------------------------

export interface CreateCrewParams {
  name: string;
  size: number;
  baseHourlyCents: number;
  burdenBps?: number;
  hoursPerDay?: number;
  origin?: CrewOrigin;
  baselineLabeled?: boolean;
}

/**
 * Create a crew. The CHECK constraints on `crew` are the real gate (size > 0,
 * hours > 0, burden >= 0); this validates first only so the caller gets the
 * message a settings form can show beside the offending input rather than a
 * constraint-violation string.
 */
export async function createCrew(session: Session, params: CreateCrewParams, db?: Database): Promise<PriceBookItemResult> {
  const inputs: CrewCostInputs = {
    size: params.size,
    baseHourlyCents: params.baseHourlyCents,
    burdenBps: params.burdenBps ?? 0,
    hoursPerDay: params.hoursPerDay ?? 8,
  };
  try {
    loadedDailyCostCents(inputs);
  } catch (error) {
    if (error instanceof LaborError) {
      throw new PriceBookDomainError(`createCrew: ${error.message}`, "invalid_labor_basis");
    }
    throw error;
  }

  return withCompany(
    session.companyId,
    async (tx) => {
      const [row] = await tx
        .insert(crew)
        .values({
          companyId: session.companyId,
          name: params.name,
          size: inputs.size,
          baseHourlyCents: inputs.baseHourlyCents,
          burdenBps: inputs.burdenBps,
          hoursPerDay: inputs.hoursPerDay,
          origin: params.origin ?? "manual",
          baselineLabeled: params.baselineLabeled ?? false,
        })
        .returning({ id: crew.id });
      if (!row) {
        throw new Error("createCrew: insert returned no row");
      }

      await writeAudit(tx, {
        companyId: session.companyId,
        entityType: "crew",
        entityId: row.id,
        action: "created",
        actorUserId: session.userId,
        newValue: params,
      });

      return { id: row.id };
    },
    db,
  );
}

export async function listCrews(session: Session, db?: Database): Promise<(typeof crew.$inferSelect)[]> {
  return withCompany(
    session.companyId,
    (tx) => tx.select().from(crew).where(isNull(crew.deletedAt)).orderBy(crew.name, crew.id),
    db,
  );
}

export interface UpdateCrewParams {
  crewId: string;
  name?: string;
  size?: number;
  baseHourlyCents?: number;
  burdenBps?: number;
  hoursPerDay?: number;
}

/**
 * Update a crew — the wage rise that makes every item derived from it stale.
 *
 * IT DOES NOT REPRICE ANYTHING (FR-004, research.md D2). Not the catalog rows
 * derived from this crew, and emphatically not the estimate lines priced from
 * those rows. `labor_cost_recomputed_at` on the dependent items simply falls
 * behind this row's `updated_at`, `listStaleDerivedLaborItems` starts naming
 * them, and a human runs `recomputeDerivedLabor` when they mean to. Repricing
 * here would move money on drafted estimates with no audit row and no act by
 * anybody, which is exactly the silent movement the audit trail exists to
 * prevent.
 *
 * `baseline_labeled` is CLEARED by any change to the numbers, on the same
 * rule `updatePriceBookItem` applies to a reprice: the flag means "this came
 * from us, not from you", and a contractor who has typed their own wage and
 * burden has made it theirs. A rename does not clear it.
 */
export async function updateCrew(session: Session, params: UpdateCrewParams, db?: Database): Promise<void> {
  await withCompany(
    session.companyId,
    async (tx) => {
      const [existing] = await tx.select().from(crew).where(eq(crew.id, params.crewId)).limit(1).for("update");
      if (!existing) {
        throw new PriceBookDomainError(`updateCrew: crew ${params.crewId} not found`, "not_found");
      }
      if (existing.deletedAt !== null) {
        throw new PriceBookDomainError(`updateCrew: crew ${params.crewId} is deleted and cannot be updated`, "soft_deleted");
      }

      const changes: Partial<typeof crew.$inferInsert> = {};
      if (isChanged(existing.name, params.name)) changes.name = params.name;
      if (isChanged(existing.size, params.size)) changes.size = params.size;
      if (isChanged(existing.baseHourlyCents, params.baseHourlyCents)) changes.baseHourlyCents = params.baseHourlyCents;
      if (isChanged(existing.burdenBps, params.burdenBps)) changes.burdenBps = params.burdenBps;
      if (isChanged(existing.hoursPerDay, params.hoursPerDay)) changes.hoursPerDay = params.hoursPerDay;

      if (Object.keys(changes).length === 0) {
        return;
      }

      // Validate the RESULT, not the patch: a size of 0 arriving on its own
      // is as fatal as one arriving with a wage.
      try {
        loadedDailyCostCents({
          size: changes.size ?? existing.size,
          baseHourlyCents: changes.baseHourlyCents ?? existing.baseHourlyCents,
          burdenBps: changes.burdenBps ?? existing.burdenBps,
          hoursPerDay: changes.hoursPerDay ?? existing.hoursPerDay,
        });
      } catch (error) {
        if (error instanceof LaborError) {
          throw new PriceBookDomainError(`updateCrew: ${error.message}`, "invalid_labor_basis");
        }
        throw error;
      }

      const repriced = "size" in changes || "baseHourlyCents" in changes || "burdenBps" in changes || "hoursPerDay" in changes;
      if (repriced && existing.baselineLabeled) {
        changes.baselineLabeled = false;
      }

      await tx.update(crew).set(changes).where(eq(crew.id, params.crewId));

      await writeAudit(tx, {
        companyId: session.companyId,
        entityType: "crew",
        entityId: params.crewId,
        action: "updated",
        actorUserId: session.userId,
        previousValue: existing,
        newValue: changes,
      });
    },
    db,
  );
}

// --- derived labour (T035) --------------------------------------------------------

/** The crew columns the arithmetic reads, projected off a row. */
function crewInputs(row: typeof crew.$inferSelect): CrewCostInputs {
  return {
    size: row.size,
    baseHourlyCents: row.baseHourlyCents,
    burdenBps: row.burdenBps,
    hoursPerDay: row.hoursPerDay,
  };
}

/**
 * The item's derivation, read off its own columns — or null when it derives
 * nothing (`labor_basis` of `none` or `flat`). The DB CHECKs already
 * guarantee a crew and a positive rate accompany a crew basis, so the null
 * branches here are about a row that never opted in, not about a broken one.
 */
export function laborDerivationOf(item: typeof priceBookItem.$inferSelect): LaborDerivation | null {
  if (item.laborBasis === "crew_production" && item.productionRate !== null) {
    return { basis: "crew_production", productionRate: item.productionRate };
  }
  if (item.laborBasis === "crew_hours" && item.crewHoursPerUnit !== null) {
    return { basis: "crew_hours", crewHoursPerUnit: item.crewHoursPerUnit };
  }
  return null;
}

/**
 * Crew-hours ONE unit of this item consumes — contracts/api.md §1 step 10's
 * input, and zero for an item that derives no labour.
 *
 * Reads the crew rather than the item's own `crew_hours_per_unit` column,
 * because an item on the PRODUCTION basis has no such column value and would
 * otherwise report zero hours: per-labour-hour overhead (FR-005, FR-017)
 * would then recover nothing on exactly the lines carrying the labour. See
 * `crewHoursPerUnit` in ./labor.ts.
 */
export function itemCrewHoursPerUnit(
  item: typeof priceBookItem.$inferSelect,
  crewRow: typeof crew.$inferSelect | null,
): number {
  const derivation = laborDerivationOf(item);
  if (!derivation || !crewRow) return 0;
  return crewHoursPerUnit(crewInputs(crewRow), derivation);
}

export interface SetDerivedLaborParams {
  priceBookItemId: string;
  crewId: string;
  basis: "crew_production" | "crew_hours";
  /** Units of `unit` per crew-day. Required (and > 0) for `crew_production`. */
  productionRate?: number;
  /** CREW-hours, not person-hours. Required (and > 0) for `crew_hours`. */
  crewHoursPerUnit?: number;
}

export interface DerivedLaborResult {
  laborCostCents: number;
  unitCostCents: number;
}

/**
 * Point an item's labour component at a crew and MATERIALISE the result
 * (research.md D2: derived labour is stored, never computed on read).
 *
 * The unit cost moves with it, because the five components are CHECK-enforced
 * to sum: replacing the labour component necessarily replaces the total. That
 * is the honest outcome — an item whose labour now comes from a real crew has
 * a different cost than one whose labour was a number somebody typed.
 *
 * `baseline_labeled` is CLEARED, for the reason `updatePriceBookItem` clears
 * it on a reprice: the flag asserts "this number came from us", and a labour
 * cost derived from the contractor's own crew, wage and burden is as much
 * their own number as one they typed. Leaving it set would block proposals
 * (FR-008) on precisely the rows a contractor has just made theirs.
 */
export async function setDerivedLabor(
  session: Session,
  params: SetDerivedLaborParams,
  db?: Database,
): Promise<DerivedLaborResult> {
  const derivation: LaborDerivation =
    params.basis === "crew_production"
      ? { basis: "crew_production", productionRate: params.productionRate ?? 0 }
      : { basis: "crew_hours", crewHoursPerUnit: params.crewHoursPerUnit ?? 0 };

  return withCompany(
    session.companyId,
    async (tx) => {
      const [existing] = await tx
        .select()
        .from(priceBookItem)
        .where(eq(priceBookItem.id, params.priceBookItemId))
        .limit(1)
        .for("update");
      if (!existing) {
        throw new PriceBookDomainError(`setDerivedLabor: price book item ${params.priceBookItemId} not found`, "not_found");
      }
      if (existing.deletedAt !== null) {
        throw new PriceBookDomainError(
          `setDerivedLabor: price book item ${params.priceBookItemId} is soft-deleted and cannot be updated`,
          "soft_deleted",
        );
      }

      const [crewRow] = await tx.select().from(crew).where(eq(crew.id, params.crewId)).limit(1);
      if (!crewRow || crewRow.deletedAt !== null) {
        throw new PriceBookDomainError(`setDerivedLabor: crew ${params.crewId} not found`, "not_found");
      }

      let laborCostCents: number;
      try {
        laborCostCents = derivedLaborCostCents(crewInputs(crewRow), derivation);
      } catch (error) {
        if (error instanceof LaborError) {
          throw new PriceBookDomainError(`setDerivedLabor: ${error.message}`, "invalid_labor_basis");
        }
        throw error;
      }

      const unitCostCents =
        existing.materialCostCents + laborCostCents + existing.equipmentCostCents + existing.subCostCents + existing.otherCostCents;

      const changes: Partial<typeof priceBookItem.$inferInsert> = {
        laborBasis: params.basis,
        crewId: params.crewId,
        productionRate: derivation.basis === "crew_production" ? derivation.productionRate : null,
        crewHoursPerUnit: derivation.basis === "crew_hours" ? derivation.crewHoursPerUnit : null,
        laborCostSource: "derived",
        laborCostRecomputedAt: new Date(),
        laborCostCents,
        unitCostCents,
      };
      if (existing.baselineLabeled) {
        changes.baselineLabeled = false;
      }

      await tx.update(priceBookItem).set(changes).where(eq(priceBookItem.id, params.priceBookItemId));

      await writeAudit(tx, {
        companyId: session.companyId,
        entityType: "price_book_item",
        entityId: params.priceBookItemId,
        action: "labor_derived",
        actorUserId: session.userId,
        previousValue: existing,
        newValue: changes,
      });

      return { laborCostCents, unitCostCents };
    },
    db,
  );
}

export interface StaleDerivedLaborItem {
  priceBookItemId: string;
  name: string;
  crewId: string;
  crewName: string;
  laborCostCents: number;
  laborCostRecomputedAt: Date | null;
  crewUpdatedAt: Date;
}

/**
 * Every live item whose derived labour cost has fallen behind the crew it was
 * derived from (FR-003). A READ — it changes nothing and reprices nothing.
 * The staleness rule itself lives in ./labor.ts so it is unit-testable
 * without a database.
 */
export async function listStaleDerivedLaborItems(session: Session, db?: Database): Promise<StaleDerivedLaborItem[]> {
  return withCompany(
    session.companyId,
    async (tx) => {
      const rows = await tx
        .select({ item: priceBookItem, crewRow: crew })
        .from(priceBookItem)
        .innerJoin(crew, eq(crew.id, priceBookItem.crewId))
        .where(
          and(
            isNull(priceBookItem.deletedAt),
            isNull(crew.deletedAt),
            eq(priceBookItem.laborCostSource, "derived"),
          ),
        )
        .orderBy(priceBookItem.name, priceBookItem.id);

      return rows
        .filter((row) => isDerivedLaborStale(row.item.laborCostRecomputedAt, row.crewRow.updatedAt))
        .map((row) => ({
          priceBookItemId: row.item.id,
          name: row.item.name,
          crewId: row.crewRow.id,
          crewName: row.crewRow.name,
          laborCostCents: row.item.laborCostCents,
          laborCostRecomputedAt: row.item.laborCostRecomputedAt,
          crewUpdatedAt: row.crewRow.updatedAt,
        }));
    },
    db,
  );
}

export interface RecomputeDerivedLaborParams {
  /** Omitted means every stale derived item. Supplied means exactly these, stale or not — "recompute this one now" is a legitimate act. */
  priceBookItemIds?: string[];
}

export interface RecomputedLaborItem {
  priceBookItemId: string;
  name: string;
  previousLaborCostCents: number;
  laborCostCents: number;
  previousUnitCostCents: number;
  unitCostCents: number;
}

export interface RecomputeDerivedLaborResult {
  recomputed: RecomputedLaborItem[];
  /** Items examined whose derived cost had not moved — recorded, but neither written nor audited. */
  unchangedItemIds: string[];
}

/**
 * THE EXPLICIT, AUDITED RECOMPUTE (FR-004, contracts/api.md §2:
 * "`recomputeDerivedLabor` | owner_office | Explicit, audited, per-item
 * pre-image. **Never implicit**").
 *
 * Three properties, each of which is the reason this is a function rather
 * than a read-time join:
 *
 *   - EXPLICIT. Nothing calls this on a crew edit, on a page load, or on an
 *     estimate open. Somebody with the authority to move the company's costs
 *     asks for it.
 *   - AUDITED, WITH A TRUE PRE-IMAGE. Each item gets its own `audit_log` row
 *     carrying the whole row as it was, not a summary and not a count. "The
 *     shingle labour went from $61.60 to $67.20 on the 3rd because the crew's
 *     wage moved" has to be answerable a year later.
 *   - IT TOUCHES NO ESTIMATE. `estimate_line` snapshots its costs at pricing
 *     time; nothing here reads or writes one. An approved estimate is not
 *     merely protected by its lock — it is not in this function's reach.
 *
 * An item whose recomputed cost equals the one already stored is refreshed
 * WITHOUT an update or an audit row (the no-op-write rule this codebase paid
 * for four times), but its `labor_cost_recomputed_at` does move: the answer
 * genuinely was recomputed against the new crew, and leaving the timestamp
 * behind would keep it in the staleness list forever.
 */
export async function recomputeDerivedLabor(
  session: Session,
  params: RecomputeDerivedLaborParams = {},
  db?: Database,
): Promise<RecomputeDerivedLaborResult> {
  if (session.role !== "owner_office") {
    throw new PriceBookDomainError(
      `recomputeDerivedLabor: repricing the catalog from a crew requires the owner/office role (this session is "${session.role}").`,
      "forbidden",
    );
  }

  return withCompany(
    session.companyId,
    async (tx) => {
      const requested = params.priceBookItemIds;
      if (requested !== undefined && requested.length === 0) {
        return { recomputed: [], unchangedItemIds: [] };
      }

      const rows = await tx
        .select({ item: priceBookItem, crewRow: crew })
        .from(priceBookItem)
        .innerJoin(crew, eq(crew.id, priceBookItem.crewId))
        .where(
          and(
            isNull(priceBookItem.deletedAt),
            isNull(crew.deletedAt),
            eq(priceBookItem.laborCostSource, "derived"),
            ...(requested === undefined ? [] : [inArray(priceBookItem.id, requested)]),
          ),
        )
        .orderBy(priceBookItem.name, priceBookItem.id)
        .for("update", { of: priceBookItem });

      const candidates =
        requested === undefined
          ? rows.filter((row) => isDerivedLaborStale(row.item.laborCostRecomputedAt, row.crewRow.updatedAt))
          : rows;

      const recomputed: RecomputedLaborItem[] = [];
      const unchangedItemIds: string[] = [];
      const now = new Date();

      for (const { item, crewRow } of candidates) {
        const derivation = laborDerivationOf(item);
        if (!derivation) {
          // `labor_cost_source = 'derived'` with no usable basis is a row
          // that cannot say what it was derived from. Skipped rather than
          // guessed at — inventing a basis here would write a cost nobody
          // authored.
          unchangedItemIds.push(item.id);
          continue;
        }

        const laborCostCents = derivedLaborCostCents(crewInputs(crewRow), derivation);
        const unitCostCents =
          item.materialCostCents + laborCostCents + item.equipmentCostCents + item.subCostCents + item.otherCostCents;

        const changes: Partial<typeof priceBookItem.$inferInsert> = { laborCostRecomputedAt: now };
        if (isChanged(item.laborCostCents, laborCostCents)) changes.laborCostCents = laborCostCents;
        if (isChanged(item.unitCostCents, unitCostCents)) changes.unitCostCents = unitCostCents;

        await tx.update(priceBookItem).set(changes).where(eq(priceBookItem.id, item.id));

        if (changes.laborCostCents === undefined && changes.unitCostCents === undefined) {
          unchangedItemIds.push(item.id);
          continue;
        }

        recomputed.push({
          priceBookItemId: item.id,
          name: item.name,
          previousLaborCostCents: item.laborCostCents,
          laborCostCents,
          previousUnitCostCents: item.unitCostCents,
          unitCostCents,
        });

        await writeAudit(tx, {
          companyId: session.companyId,
          entityType: "price_book_item",
          entityId: item.id,
          action: "labor_recomputed",
          actorUserId: session.userId,
          // THE TRUE PRE-IMAGE: the whole row as it stood, not a summary.
          previousValue: item,
          newValue: { ...changes, crewId: crewRow.id, crewName: crewRow.name },
        });
      }

      return { recomputed, unchangedItemIds };
    },
    db,
  );
}

/** Re-exported so a settings page can show the loaded cost beside the inputs without importing two modules. */
export { isDerivedLaborStale, loadedDailyCostCents, loadedHourlyCostCents };

// --- condition_modifier (T040, T042) ----------------------------------------------

export interface CreateConditionModifierParams {
  code: string;
  name: string;
  category: ConditionCategory;
  target: ConditionTarget;
  factorBps: number;
  applyOrder?: number;
  /** NULL means MANUAL ONLY — deliberately not "always". See the column's docstring. */
  condition?: unknown;
  appliesToKinds?: string[] | null;
  origin?: ConditionModifierOrigin;
  baselineLabeled?: boolean;
  active?: boolean;
}

/**
 * Define a condition band. The predicate is VALIDATED before it is written —
 * a band whose condition does not parse is one that can never fire, and a row
 * that is silently useless is worse than a loud rejection (the same rule
 * `addAssemblyVariable` applies to an expression).
 */
export async function createConditionModifier(
  session: Session,
  params: CreateConditionModifierParams,
  db?: Database,
): Promise<PriceBookItemResult> {
  if (params.condition !== undefined && params.condition !== null) {
    const parsed = parseConditionPredicate(params.condition);
    if (!parsed.valid) {
      throw new PriceBookDomainError(
        `createConditionModifier: "${params.code}" has a condition that cannot be read — ${parsed.error}`,
        "invalid_condition",
      );
    }
  }
  // Migration `0055` made `applies_to_kinds = '{}'` a constraint violation
  // rather than a silent "every kind" — the predicate it replaced used
  // `array_length`, which returns NULL on an empty array and so accepted the
  // exact value it was written to refuse. Nothing shipped passes `[]` (the
  // settings action normalises empty to null), so this is prophylactic; but a
  // module that lets the database answer a domain question answers it with
  // `condition_modifier_applies_to_kinds_check` and a stack trace, and a
  // caller cannot act on that.
  if (params.appliesToKinds !== undefined && params.appliesToKinds !== null && params.appliesToKinds.length === 0) {
    throw new PriceBookDomainError(
      `createConditionModifier: "${params.code}" was given an empty list of line kinds. An empty list is not "every ` +
        'kind" — leave it unset for a modifier that applies to every kind, or name the kinds it applies to.',
      "invalid_condition",
    );
  }

  return withCompany(
    session.companyId,
    async (tx) => {
      const [row] = await tx
        .insert(conditionModifier)
        .values({
          companyId: session.companyId,
          code: params.code,
          name: params.name,
          category: params.category,
          target: params.target,
          factorBps: params.factorBps,
          applyOrder: params.applyOrder ?? 100,
          condition: params.condition ?? null,
          appliesToKinds: params.appliesToKinds ?? null,
          origin: params.origin ?? "manual",
          baselineLabeled: params.baselineLabeled ?? false,
          active: params.active ?? true,
        })
        .returning({ id: conditionModifier.id });
      if (!row) {
        throw new Error("createConditionModifier: insert returned no row");
      }

      await writeAudit(tx, {
        companyId: session.companyId,
        entityType: "condition_modifier",
        entityId: row.id,
        action: "created",
        actorUserId: session.userId,
        newValue: params,
      });

      return { id: row.id };
    },
    db,
  );
}

/** Live condition bands, in the order the pricing path applies them. */
export async function listConditionModifiers(
  session: Session,
  db?: Database,
): Promise<(typeof conditionModifier.$inferSelect)[]> {
  return withCompany(
    session.companyId,
    (tx) =>
      tx
        .select()
        .from(conditionModifier)
        .where(isNull(conditionModifier.deletedAt))
        .orderBy(conditionModifier.applyOrder, conditionModifier.code),
    db,
  );
}

export interface UpdateConditionModifierParams {
  conditionModifierId: string;
  name?: string;
  factorBps?: number;
  applyOrder?: number;
  target?: ConditionTarget;
  condition?: unknown;
  appliesToKinds?: string[] | null;
  active?: boolean;
}

/**
 * Update a condition band.
 *
 * EDITING THE FACTOR CLEARS `baseline_labeled` (T040), by exactly the rule
 * `updatePriceBookItem` applies to a price. The flag means one thing: "this
 * number came from us, not from you." The moment a human types their own
 * steep-slope percentage that stops being true, so the label — and with it
 * the FR-008/FR-010 block that refuses to put the band's contribution in
 * front of a homeowner or a general contractor — has to go.
 *
 * ONLY THE MAGNITUDE COUNTS. `factor_bps` is the number that decides money,
 * and it is the analogue of `unit_cost_cents`. Renaming a band, reordering
 * it, or narrowing which kinds it applies to does NOT make the FACTOR the
 * contractor's own — clearing on a rename is precisely the constitution VI
 * violation the flag exists to prevent. `target` is deliberately in the same
 * category as a rename: moving a band from `labor` to `all` changes what it
 * multiplies, not whose number it is.
 *
 * `origin` is left at `baseline`: it records how the row entered the catalog,
 * which is a historical fact a later edit does not change.
 */
export async function updateConditionModifier(
  session: Session,
  params: UpdateConditionModifierParams,
  db?: Database,
): Promise<void> {
  if (params.condition !== undefined && params.condition !== null) {
    const parsed = parseConditionPredicate(params.condition);
    if (!parsed.valid) {
      throw new PriceBookDomainError(
        `updateConditionModifier: the condition cannot be read — ${parsed.error}`,
        "invalid_condition",
      );
    }
  }

  await withCompany(
    session.companyId,
    async (tx) => {
      const [existing] = await tx
        .select()
        .from(conditionModifier)
        .where(eq(conditionModifier.id, params.conditionModifierId))
        .limit(1)
        .for("update");
      if (!existing) {
        throw new PriceBookDomainError(
          `updateConditionModifier: condition ${params.conditionModifierId} not found`,
          "not_found",
        );
      }
      if (existing.deletedAt !== null) {
        throw new PriceBookDomainError(
          `updateConditionModifier: condition ${params.conditionModifierId} is deleted and cannot be updated`,
          "soft_deleted",
        );
      }

      const changes: Partial<typeof conditionModifier.$inferInsert> = {};
      if (isChanged(existing.name, params.name)) changes.name = params.name;
      if (isChanged(existing.factorBps, params.factorBps)) changes.factorBps = params.factorBps;
      if (isChanged(existing.applyOrder, params.applyOrder)) changes.applyOrder = params.applyOrder;
      if (isChanged(existing.target, params.target)) changes.target = params.target;
      if (isChanged(existing.condition, params.condition)) changes.condition = params.condition;
      if (isChanged(existing.appliesToKinds, params.appliesToKinds)) changes.appliesToKinds = params.appliesToKinds;
      if (isChanged(existing.active, params.active)) changes.active = params.active;

      // Reads off `changes`, never off `params`, so it inherits `isChanged`'s
      // verdict verbatim: a re-posted identical factor is not an edit, and a
      // no-op Save cannot strip the label.
      if ("factorBps" in changes && existing.baselineLabeled) {
        changes.baselineLabeled = false;
      }

      if (Object.keys(changes).length === 0) {
        return;
      }

      await tx.update(conditionModifier).set(changes).where(eq(conditionModifier.id, params.conditionModifierId));

      await writeAudit(tx, {
        companyId: session.companyId,
        entityType: "condition_modifier",
        entityId: params.conditionModifierId,
        action: "updated",
        actorUserId: session.userId,
        previousValue: existing,
        newValue: changes,
      });
    },
    db,
  );
}

/**
 * Retire a condition band (T042, known-limitations 1.20).
 *
 * `condition_modifier.deleted_at` shipped with no writer at all, so three
 * paths that read it were unreachable and untestable: `listConditionModifiers`'s
 * filter, `updateConditionModifier`'s `soft_deleted` refusal, and
 * `loadLinePricingContext`'s live-rows filter — which is the one that decides
 * money, since it is what stops a retired band from pricing the next line.
 *
 * CORRECTING WHAT 1.20 LISTS AS THE FOURTH. The FR-010 blocker's fallback to
 * the line's own snapshot fires when `estimate_line_modifier.condition_modifier_id`
 * is NULL, and a SOFT delete does not null it — the FK still points at the
 * retired row, so `getProposalReadinessInTx`'s left join finds it and reads
 * its (still `true`) `baseline_labeled` directly. The block therefore survives
 * a retirement without needing the fallback at all, which is the stronger
 * outcome and the one worth testing. The fallback remains the narrower case:
 * a modifier applied with no catalog row behind it.
 *
 * SOFT, and for a stronger reason than tidiness: `estimate_line_modifier`
 * carries `condition_modifier_id` as provenance, and an estimate a customer
 * has been shown must keep pointing at the thing that moved its money. The
 * band stops applying to new pricing the moment this runs; every line already
 * priced keeps its own copy of the factor, the reason and the cents.
 *
 * Guarded UPDATE with a rowcount check, exactly as `softDeletePriceBookItem`
 * does it: a replayed delete must not reset the timestamp or append a second
 * misleading audit row.
 */
export async function deleteConditionModifier(
  session: Session,
  conditionModifierId: string,
  db?: Database,
): Promise<void> {
  await withCompany(
    session.companyId,
    async (tx) => {
      // FOR UPDATE for pre-image freshness — the audited snapshot has to be
      // the row this write actually retires, on a table whose factor decides
      // money and whose label decides what may reach a homeowner.
      const [existing] = await tx
        .select()
        .from(conditionModifier)
        .where(eq(conditionModifier.id, conditionModifierId))
        .limit(1)
        .for("update");
      if (!existing) {
        throw new PriceBookDomainError(
          `deleteConditionModifier: condition ${conditionModifierId} not found`,
          "not_found",
        );
      }
      if (existing.deletedAt !== null) {
        throw new PriceBookDomainError(
          `deleteConditionModifier: condition ${conditionModifierId} is already deleted`,
          "soft_deleted",
        );
      }

      const result = await tx
        .update(conditionModifier)
        .set({ deletedAt: new Date() })
        .where(and(eq(conditionModifier.id, conditionModifierId), isNull(conditionModifier.deletedAt)))
        .returning({ id: conditionModifier.id });
      if (result.length === 0) {
        throw new PriceBookDomainError(
          `deleteConditionModifier: condition ${conditionModifierId} is already deleted`,
          "soft_deleted",
        );
      }

      await writeAudit(tx, {
        companyId: session.companyId,
        entityType: "condition_modifier",
        entityId: conditionModifierId,
        action: "deleted",
        actorUserId: session.userId,
        previousValue: existing,
      });
    },
    db,
  );
}

export interface AddBaselineConditionBandsResult {
  /** Codes written by this call. Empty on a replay. */
  addedCodes: string[];
  /** Codes the company already had, live, and which were therefore left exactly as they are. */
  skippedCodes: string[];
}

/**
 * T042a — ADD THE INDUSTRY BANDS TO A COMPANY THAT HAS NONE.
 *
 * Every company provisioned before feature 002 has zero `condition_modifier`
 * rows, permanently: `applyBaselineCatalog` skips a company that already has a
 * catalog, and no migration backfills them. So the headline capability of this
 * feature — a price that reflects the job — is invisible to every existing
 * tenant unless somebody goes looking.
 *
 * WHY NO MIGRATION DOES THIS, stated here because two wrong reasons have
 * already been offered for the right decision and both are recorded in
 * `docs/known-limitations.md` 1.17 so a third is not.
 *
 *   - NOT "it would newly block in-flight proposals under FR-010". That was
 *     checked and is false: FR-010 keys off `estimate_line_modifier` rows on
 *     the LINE, existing lines have none, and nothing reprices them when a
 *     catalog row appears.
 *   - NOT Constitution VI. VI is a LABELLING obligation, and it is the very
 *     rule under which the seed already writes fifteen labelled baseline items
 *     into every new company — so it cannot forbid writing labelled bands into
 *     an existing one.
 *   - The ground that holds is this codebase's own principle: a change to a
 *     contractor's PRICING CONFIGURATION must be an explicit, audited human
 *     act and never a migration side effect. It is the same rule that makes
 *     `recomputeDerivedLabor` "never implicit" (research.md D2, FR-004).
 *
 * So: owner_office only, one audit row per band with the whole band as its
 * `newValue`, and IDEMPOTENT BY CODE. A company that already carries `ARMV_2`
 * — its own, retuned, or ours — keeps exactly the row it has; this never
 * overwrites a factor somebody set. A code that was soft-deleted is treated as
 * absent and re-added, which is the honest reading of "add the industry
 * bands" for someone who deleted one and changed their mind; the unique index
 * is scoped to live rows, so that is also the only thing it can mean.
 *
 * Every band lands `baseline_labeled`, so FR-008/FR-010 block both a proposal
 * and a bid until a human has looked at the factor and made it theirs. That is
 * the whole point of adding them: they are the SHAPE of the industry rule, not
 * this contractor's measured cost of steep work.
 */
export async function addBaselineConditionBands(
  session: Session,
  db?: Database,
): Promise<AddBaselineConditionBandsResult> {
  if (session.role !== "owner_office") {
    throw new PriceBookDomainError(
      `addBaselineConditionBands: adding industry bands to the catalog requires the owner/office role (this session is "${session.role}").`,
      "forbidden",
    );
  }

  return withCompany(
    session.companyId,
    async (tx) => {
      const live = await tx
        .select({ code: conditionModifier.code })
        .from(conditionModifier)
        .where(isNull(conditionModifier.deletedAt));
      const held = new Set(live.map((row) => row.code));

      const missing = BASELINE_CONDITION_MODIFIERS.filter((band) => !held.has(band.code));
      const skippedCodes = BASELINE_CONDITION_MODIFIERS.filter((band) => held.has(band.code)).map((band) => band.code);
      if (missing.length === 0) {
        return { addedCodes: [], skippedCodes };
      }

      const inserted = await tx
        .insert(conditionModifier)
        .values(
          missing.map((band) => ({
            companyId: session.companyId,
            code: band.code,
            name: band.name,
            category: band.category,
            target: band.target,
            factorBps: band.factorBps,
            applyOrder: band.applyOrder,
            condition: band.condition,
            appliesToKinds: band.appliesToKinds,
            active: band.active,
            origin: "baseline" as const,
            baselineLabeled: true,
          })),
        )
        .returning({ id: conditionModifier.id, code: conditionModifier.code });

      // One audit row per band, carrying the whole band. "Where did this 10%
      // storey surcharge come from and who accepted it" has to be answerable
      // a year later, per row rather than as a count.
      const bandByCode = new Map(missing.map((band) => [band.code, band]));
      for (const row of inserted) {
        await writeAudit(tx, {
          companyId: session.companyId,
          entityType: "condition_modifier",
          entityId: row.id,
          action: "created",
          actorUserId: session.userId,
          newValue: { ...bandByCode.get(row.code), origin: "baseline", baselineLabeled: true, addedByAction: "add_industry_bands" },
        });
      }

      return { addedCodes: inserted.map((row) => row.code), skippedCodes };
    },
    db,
  );
}

// --- assembly / assembly_item --------------------------------------------------

export interface CreateAssemblyParams {
  name: string;
  jobType: AssemblyJobType;
  description?: string | null;
}

export async function createAssembly(
  session: Session,
  params: CreateAssemblyParams,
  db?: Database,
): Promise<PriceBookItemResult> {
  return withCompany(
    session.companyId,
    async (tx) => {
      const [row] = await tx
        .insert(assembly)
        .values({
          companyId: session.companyId,
          name: params.name,
          jobType: params.jobType,
          description: params.description ?? null,
        })
        .returning({ id: assembly.id });
      if (!row) {
        throw new Error("createAssembly: insert returned no row");
      }

      await writeAudit(tx, {
        companyId: session.companyId,
        entityType: "assembly",
        entityId: row.id,
        action: "created",
        actorUserId: session.userId,
        newValue: params,
      });

      return { id: row.id };
    },
    db,
  );
}

export async function listAssemblies(session: Session, db?: Database): Promise<(typeof assembly.$inferSelect)[]> {
  return withCompany(session.companyId, (tx) => tx.select().from(assembly), db);
}

export interface AddAssemblyItemParams {
  assemblyId: string;
  priceBookItemId: string;
  quantityFormula: string;
  note?: string | null;
  /**
   * The predicate deciding whether this item belongs on a given roof
   * (review I-4). Omitted means "always".
   *
   * Accepted here because T036 shipped the READER and no writer at all —
   * the seed could not set it, this function could not set it, and no
   * migration backfilled it, so the mechanism was unreachable for every
   * tenant. Validated before it is written, for the reason
   * `addAssemblyVariable` validates its expression: a predicate that cannot
   * be parsed is one that can never decide anything, and a row that is
   * silently useless is worse than a loud rejection.
   */
  condition?: unknown;
}

export async function addAssemblyItem(
  session: Session,
  params: AddAssemblyItemParams,
  db?: Database,
): Promise<PriceBookItemResult> {
  if (params.condition !== undefined && params.condition !== null) {
    const parsed = parseConditionPredicate(params.condition);
    if (!parsed.valid) {
      throw new PriceBookDomainError(
        `addAssemblyItem: the condition cannot be read — ${parsed.error}`,
        "invalid_condition",
      );
    }
  }

  return withCompany(
    session.companyId,
    async (tx) => {
      // T045a1 — LOCK THE PARENT, then read the last position.
      //
      // `max + 1` with no lock races: two concurrent appends read the same
      // maximum and both claim the same slot. Migration 0044's unique index
      // turns that from a silent collision into a loud constraint error,
      // which is the right direction and not the end of the job — this
      // group's price-book editor makes a double-click reachable, and a
      // contractor should not be shown a constraint violation for pressing a
      // button twice. Locking the ASSEMBLY row rather than the last ITEM is
      // what makes it work on an empty assembly, where there is no item row
      // to lock and both writers would otherwise compute 1.
      //
      // It also closes a second hole in passing. This function trusted a
      // caller-supplied `assemblyId` outright, and FK integrity triggers run
      // as the table owner (RLS-exempt) — so a foreign id created a
      // cross-tenant `assembly_item`, exactly the shape polish audit M5
      // fixed in `createEstimate`. The lookup below is RLS-scoped, so
      // another tenant's assembly simply is not found.
      const [parent] = await tx
        .select({ id: assembly.id })
        .from(assembly)
        .where(eq(assembly.id, params.assemblyId))
        .limit(1)
        .for("update");
      if (!parent) {
        throw new PriceBookDomainError(`addAssemblyItem: assembly ${params.assemblyId} not found`, "not_found");
      }

      // APPENDED AT THE END, not dropped on the column default (review
      // finding 7). Migration 0041 backfilled every existing assembly to a
      // dense 1..n and then ASSERTS that shape, raising otherwise — and
      // this writer went on inserting at the default of 1, so a second item
      // immediately violated the invariant the migration enforces and the
      // insert order fell through to a random-UUID tiebreak.
      const [last] = await tx
        .select({ position: assemblyItem.position })
        .from(assemblyItem)
        .where(eq(assemblyItem.assemblyId, params.assemblyId))
        .orderBy(desc(assemblyItem.position))
        .limit(1);

      const [row] = await tx
        .insert(assemblyItem)
        .values({
          companyId: session.companyId,
          assemblyId: params.assemblyId,
          priceBookItemId: params.priceBookItemId,
          quantityFormula: params.quantityFormula,
          position: (last?.position ?? 0) + 1,
          condition: params.condition ?? null,
          note: params.note ?? null,
        })
        .returning({ id: assemblyItem.id });
      if (!row) {
        throw new Error("addAssemblyItem: insert returned no row");
      }

      await writeAudit(tx, {
        companyId: session.companyId,
        entityType: "assembly_item",
        entityId: row.id,
        action: "created",
        actorUserId: session.userId,
        newValue: params,
      });

      return { id: row.id };
    },
    db,
  );
}

export async function listAssemblyItems(
  session: Session,
  assemblyId: string,
  db?: Database,
): Promise<(typeof assemblyItem.$inferSelect)[]> {
  return withCompany(
    session.companyId,
    (tx) => tx.select().from(assemblyItem).where(eq(assemblyItem.assemblyId, assemblyId)),
    db,
  );
}

// --- assembly_variable (T028) ---------------------------------------------------

/**
 * One named value an assembly computes before any of its item formulas run
 * (research.md D5). The `position` order is the evaluation order, and a
 * variable may read only the ones before it.
 */
export interface AssemblyVariableDefinition {
  name: string;
  expression: string;
  position: number;
}

export interface AssemblyScope {
  /** The measurement values, plus one entry per variable. Ready to hand to `evaluateFormula`. */
  values: FormulaValues;
  /** The variable names, in evaluation order — pass as `{ scope }` so an item formula may reference them. */
  names: string[];
}

/**
 * Evaluate an assembly's variables in `position` order, each one joining the
 * scope the next is evaluated against, and return the combined value bag.
 *
 * PURE — no database, no session. The DB-reading wrapper is
 * `listAssemblyVariables` below; keeping the arithmetic separate is what
 * lets `insertAssembly` and a future price-book preview share one
 * implementation rather than two that drift.
 *
 * `evaluateAst`, NOT `evaluateFormula`: a variable is an intermediate value,
 * so it is legitimately negative or zero. `squares - steep_squares` may go
 * negative on a badly-entered measurement and the right place to refuse that
 * is the line quantity it eventually feeds, not here — the same separation
 * `evaluateAst` has always had from `evaluateFormula`.
 *
 * Two refusals, both about a variable being able to LIE about a measurement:
 *
 *   - A name that shadows a measurement identifier is rejected. Allowing
 *     `squares` as a variable name would silently redefine `squares` for
 *     every item formula in the assembly, and nothing downstream could tell.
 *   - A duplicate name is rejected. `assembly_variable_assembly_name_unique`
 *     already prevents storing one; this covers the caller who assembled a
 *     list some other way, and costs one Set.
 */
export function resolveAssemblyScope(
  variables: readonly AssemblyVariableDefinition[],
  baseValues: FormulaValues,
): AssemblyScope {
  const ordered = [...variables].sort((a, b) => a.position - b.position || a.name.localeCompare(b.name));
  const values: FormulaValues = { ...baseValues };
  const names: string[] = [];

  for (const variable of ordered) {
    if (MEASUREMENT_FORMULA_KEYS.includes(variable.name as (typeof MEASUREMENT_FORMULA_KEYS)[number])) {
      throw new FormulaError(
        `Assembly variable "${variable.name}" shadows a measurement field of the same name`,
        variable.expression,
      );
    }
    if (names.includes(variable.name)) {
      throw new FormulaError(`Assembly variable "${variable.name}" is defined twice`, variable.expression);
    }
    let value: number;
    try {
      value = evaluateAst(
        parseFormula(variable.expression, { scope: names }),
        values,
        variable.expression,
      );
    } catch (error) {
      if (error instanceof FormulaError) {
        // Name the variable. Without this the caller gets "No value supplied
        // for identifier x" with no clue which of an assembly's variables
        // asked for it.
        throw new FormulaError(`Assembly variable "${variable.name}": ${error.message}`, variable.expression);
      }
      throw error;
    }
    values[variable.name] = value;
    names.push(variable.name);
  }

  return { values, names };
}

export interface AddAssemblyVariableParams {
  assemblyId: string;
  name: string;
  expression: string;
  /** Omitted appends after the assembly's existing variables. */
  position?: number;
  note?: string | null;
}

const IDENTIFIER_PATTERN = /^[a-zA-Z_][a-zA-Z0-9_]*$/;

/**
 * Define a named variable on an assembly.
 *
 * VALIDATED BEFORE IT IS WRITTEN, unlike `addAssemblyItem`'s
 * `quantity_formula` (which T114 closes): a variable whose expression does
 * not parse breaks EVERY item formula in its assembly, not just its own
 * line, so an unparseable one must not reach the table. The check runs with
 * the scope of the variables that will precede it, which is exactly the
 * scope it will be evaluated in.
 */
export async function addAssemblyVariable(
  session: Session,
  params: AddAssemblyVariableParams,
  db?: Database,
): Promise<PriceBookItemResult> {
  if (!IDENTIFIER_PATTERN.test(params.name)) {
    throw new PriceBookDomainError(
      `addAssemblyVariable: "${params.name}" is not a usable name — a variable must be spellable in a formula (letters, digits and underscores, not starting with a digit).`,
      "invalid_variable",
    );
  }
  if (MEASUREMENT_FORMULA_KEYS.includes(params.name as (typeof MEASUREMENT_FORMULA_KEYS)[number])) {
    throw new PriceBookDomainError(
      `addAssemblyVariable: "${params.name}" is the name of a measurement field — pick another, or every formula in this assembly would silently read your value instead of the roof's.`,
      "invalid_variable",
    );
  }

  return withCompany(
    session.companyId,
    async (tx) => {
      const existing = await tx
        .select({ name: assemblyVariable.name, position: assemblyVariable.position })
        .from(assemblyVariable)
        .where(eq(assemblyVariable.assemblyId, params.assemblyId))
        .orderBy(assemblyVariable.position, assemblyVariable.name);

      const position = params.position ?? existing.length + 1;
      // The scope this expression will ACTUALLY be evaluated in: the
      // variables that come before it, and no others. Validating against all
      // of them would accept a forward reference the evaluator then refuses.
      const scope = existing.filter((row) => row.position < position).map((row) => row.name);
      const validation = validateFormula(params.expression, { scope });
      if (!validation.valid) {
        throw new PriceBookDomainError(
          `addAssemblyVariable: "${params.name}" has an invalid expression — ${validation.error}`,
          "invalid_formula",
        );
      }

      const [row] = await tx
        .insert(assemblyVariable)
        .values({
          companyId: session.companyId,
          assemblyId: params.assemblyId,
          name: params.name,
          expression: params.expression,
          position,
          note: params.note ?? null,
        })
        .returning({ id: assemblyVariable.id });
      if (!row) {
        throw new Error("addAssemblyVariable: insert returned no row");
      }

      await writeAudit(tx, {
        companyId: session.companyId,
        entityType: "assembly_variable",
        entityId: row.id,
        action: "created",
        actorUserId: session.userId,
        newValue: { ...params, position },
      });

      return { id: row.id };
    },
    db,
  );
}

/** An assembly's variables in evaluation order, ready for `resolveAssemblyScope`. */
export async function listAssemblyVariables(
  session: Session,
  assemblyId: string,
  db?: Database,
): Promise<AssemblyVariableDefinition[]> {
  return withCompany(
    session.companyId,
    async (tx) => {
      const rows = await tx
        .select({ name: assemblyVariable.name, expression: assemblyVariable.expression, position: assemblyVariable.position })
        .from(assemblyVariable)
        .where(eq(assemblyVariable.assemblyId, assemblyId))
        .orderBy(assemblyVariable.position, assemblyVariable.name);
      return rows;
    },
    db,
  );
}

export interface AssemblyItemWithPricing {
  assemblyItemId: string;
  priceBookItemId: string;
  quantityFormula: string;
  note: string | null;
  /** Feature 002 (T027): evaluation/insert order, and the per-item overrides that ride with it. */
  position: number;
  optional: boolean;
  condition: unknown;
  wasteBps: number | null;
  lineType: EstimateLineType;
  priceBookItem: typeof priceBookItem.$inferSelect;
}

/** ONE projection, so the single and batched readers below cannot disagree about what an assembly item is. */
function toAssemblyItemWithPricing(row: {
  item: typeof assemblyItem.$inferSelect;
  priced: typeof priceBookItem.$inferSelect;
}): AssemblyItemWithPricing {
  return {
    assemblyItemId: row.item.id,
    priceBookItemId: row.item.priceBookItemId,
    quantityFormula: row.item.quantityFormula,
    note: row.item.note,
    position: row.item.position,
    optional: row.item.optional,
    condition: row.item.condition,
    wasteBps: row.item.wasteBps,
    lineType: row.item.lineType,
    priceBookItem: row.priced,
  };
}

/**
 * Assembly items joined with their (non-deleted) price book item, for
 * building estimate lines from an assembly. ORDERED by `position` (T027) —
 * before that column existed this returned whatever order the planner
 * chose, so the same assembly could produce its lines in a different order
 * on two runs.
 */
export async function listAssemblyItemsWithPricing(
  session: Session,
  assemblyId: string,
  db?: Database,
): Promise<AssemblyItemWithPricing[]> {
  return withCompany(
    session.companyId,
    async (tx) => {
      const rows = await tx
        .select({ item: assemblyItem, priced: priceBookItem })
        .from(assemblyItem)
        .innerJoin(priceBookItem, eq(priceBookItem.id, assemblyItem.priceBookItemId))
        .where(and(eq(assemblyItem.assemblyId, assemblyId), isNull(priceBookItem.deletedAt)))
        .orderBy(assemblyItem.position, assemblyItem.id);
      return rows.map(toAssemblyItemWithPricing);
    },
    db,
  );
}

/**
 * Batched variant (polish audit I11): ONE `withCompany` transaction, ONE
 * joined query for every requested assembly, grouped in JS — the settings
 * page previously called `listAssemblyItemsWithPricing` once per assembly,
 * paying a full transaction setup (BEGIN + set_config + SET LOCAL ROLE +
 * COMMIT) per call: ~200 round trips at 40 assemblies just to open
 * Settings > Price book. Every requested id gets an entry (empty array
 * when the assembly has no live items).
 */
export async function listAssemblyItemsWithPricingForAssemblies(
  session: Session,
  assemblyIds: string[],
  db?: Database,
): Promise<Map<string, AssemblyItemWithPricing[]>> {
  const grouped = new Map<string, AssemblyItemWithPricing[]>(assemblyIds.map((id) => [id, []]));
  if (assemblyIds.length === 0) {
    return grouped;
  }
  return withCompany(
    session.companyId,
    async (tx) => {
      const rows = await tx
        .select({ item: assemblyItem, priced: priceBookItem })
        .from(assemblyItem)
        .innerJoin(priceBookItem, eq(priceBookItem.id, assemblyItem.priceBookItemId))
        .where(and(inArray(assemblyItem.assemblyId, assemblyIds), isNull(priceBookItem.deletedAt)))
        .orderBy(assemblyItem.position, assemblyItem.id);
      for (const row of rows) {
        grouped.get(row.item.assemblyId)?.push(toAssemblyItemWithPricing(row));
      }
      return grouped;
    },
    db,
  );
}
