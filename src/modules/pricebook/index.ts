// SERVER-ONLY MODULE: writes to the database via withCompany. Under plain
// Vitest/Node the `server-only` specifier is aliased to an empty stub —
// see vitest.config.ts.
import "server-only";

import { and, desc, eq, inArray, isNull } from "drizzle-orm";
import type { Database } from "@/db";
import { withCompany } from "@/db";
import type { EstimateLineType } from "@/db/schema/line-type";
import {
  assembly,
  assemblyItem,
  assemblyVariable,
  costComponentsForKind,
  priceBookItem,
  type AssemblyJobType,
  type PriceBookItemKind,
  type PriceBookItemOrigin,
  type PriceBookItemUnit,
} from "@/db/schema/pricebook";
import type { Session } from "@/lib/auth";
import { isChanged } from "@/lib/patch";
import { writeAudit } from "@/modules/audit";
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
    readonly code: "not_found" | "soft_deleted" | "invalid_variable" | "invalid_formula",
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

      const changes: Partial<typeof priceBookItem.$inferInsert> = {};
      if (isChanged(existing.name, params.name)) changes.name = params.name;
      if (isChanged(existing.unitCostCents, params.unitCostCents)) changes.unitCostCents = params.unitCostCents;
      if (isChanged(existing.defaultMarkupBps, params.defaultMarkupBps)) changes.defaultMarkupBps = params.defaultMarkupBps;
      if (isChanged(existing.sku, params.sku)) changes.sku = params.sku;

      // Feature 002: a moved `unit_cost_cents` must move the components with
      // it, or `price_book_item_components_sum_check` rejects the UPDATE.
      // Re-split from `kind` — the same rule the insert path and migration
      // 0037 use — and still through `isChanged`, so a re-posted identical
      // cost writes nothing at all (the no-op-write defect this codebase
      // shipped four times before `isChanged` existed).
      if (changes.unitCostCents !== undefined) {
        const components = costComponentsForKind(existing.kind, changes.unitCostCents);
        for (const [column, value] of Object.entries(components) as [keyof typeof components, number][]) {
          if (isChanged(existing[column], value)) changes[column] = value;
        }
      }

      // Rule 3 (see docstring). Reads off `changes`, never off `params`, so
      // it inherits `isChanged`'s verdict verbatim: a re-posted identical
      // cost is not a reprice, and a no-op Save cannot strip the label.
      const repriced = "unitCostCents" in changes || "defaultMarkupBps" in changes;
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
}

export async function addAssemblyItem(
  session: Session,
  params: AddAssemblyItemParams,
  db?: Database,
): Promise<PriceBookItemResult> {
  return withCompany(
    session.companyId,
    async (tx) => {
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
