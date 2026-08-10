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
 */
export async function updatePriceBookItem(
  session: Session,
  params: UpdatePriceBookItemParams,
  db?: Database,
): Promise<void> {
  await withCompany(
    session.companyId,
    async (tx) => {
      const [existing] = await tx
        .select()
        .from(priceBookItem)
        .where(eq(priceBookItem.id, params.priceBookItemId))
        .limit(1);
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
