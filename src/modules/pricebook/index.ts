// SERVER-ONLY MODULE: writes to the database via withCompany. Under plain
// Vitest/Node the `server-only` specifier is aliased to an empty stub —
// see vitest.config.ts.
import "server-only";

import { and, eq, inArray, isNull } from "drizzle-orm";
import type { Database } from "@/db";
import { withCompany } from "@/db";
import {
  assembly,
  assemblyItem,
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

/**
 * Thrown for pricebook mutations that are rejected by a domain rule (as
 * opposed to a generic not-found/programming error) — lets callers (server
 * actions / UI) distinguish "this item doesn't exist" from "this item is
 * soft-deleted and can't be edited" and show the right message.
 */
export class PriceBookDomainError extends Error {
  constructor(
    message: string,
    readonly code: "not_found" | "soft_deleted",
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
      const [row] = await tx
        .insert(assemblyItem)
        .values({
          companyId: session.companyId,
          assemblyId: params.assemblyId,
          priceBookItemId: params.priceBookItemId,
          quantityFormula: params.quantityFormula,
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

export interface AssemblyItemWithPricing {
  assemblyItemId: string;
  priceBookItemId: string;
  quantityFormula: string;
  note: string | null;
  priceBookItem: typeof priceBookItem.$inferSelect;
}

/** Assembly items joined with their (non-deleted) price book item, for building estimate lines from an assembly. */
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
        .where(and(eq(assemblyItem.assemblyId, assemblyId), isNull(priceBookItem.deletedAt)));
      return rows.map((row) => ({
        assemblyItemId: row.item.id,
        priceBookItemId: row.item.priceBookItemId,
        quantityFormula: row.item.quantityFormula,
        note: row.item.note,
        priceBookItem: row.priced,
      }));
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
        .where(and(inArray(assemblyItem.assemblyId, assemblyIds), isNull(priceBookItem.deletedAt)));
      for (const row of rows) {
        grouped.get(row.item.assemblyId)?.push({
          assemblyItemId: row.item.id,
          priceBookItemId: row.item.priceBookItemId,
          quantityFormula: row.item.quantityFormula,
          note: row.item.note,
          priceBookItem: row.priced,
        });
      }
      return grouped;
    },
    db,
  );
}
