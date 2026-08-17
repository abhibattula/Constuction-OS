/**
 * pricebook domain module (T031), on real Postgres (pglite, zero env
 * vars): price_book_item CRUD (incl. soft-delete), assembly + assembly_item
 * wiring, and the join helper `listAssemblyItemsWithPricing` (excludes
 * soft-deleted price book items).
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { withCompany, withoutTenant } from "@/db";
import { auditLog } from "@/db/schema/audit";
import { company } from "@/db/schema/company";
import {
  assembly,
  assemblyItem,
  PRICE_BOOK_ITEM_KINDS,
  priceBookItem,
  type CostComponentCents,
  type PriceBookItemKind,
} from "@/db/schema/pricebook";
import { appUser } from "@/db/schema/user";
import type { Session } from "@/lib/auth";
import { createTestDb, type TestDb } from "@/test/db";
import { BASELINE_CONDITION_MODIFIERS } from "./baseline";
import { eq } from "drizzle-orm";
import {
  addAssemblyItem,
  addBaselineConditionBands,
  createAssembly,
  createConditionModifier,
  createCrew,
  createPriceBookItem,
  deleteConditionModifier,
  listAssemblies,
  listAssemblyItems,
  listAssemblyItemsWithPricing,
  listConditionModifiers,
  listPriceBookItems,
  PriceBookDomainError,
  setDerivedLabor,
  softDeletePriceBookItem,
  updateConditionModifier,
  updatePriceBookItem,
} from "./index";

let testDb: TestDb;
let session: Session;

beforeAll(async () => {
  testDb = await createTestDb();

  const companyId = await withoutTenant(async (tx) => {
    const [row] = await tx
      .insert(company)
      .values({ name: "Kilo Roofing", slug: "kilo-roofing-pricebook" })
      .returning({ id: company.id });
    return row!.id;
  }, testDb.db);

  const userId = await withCompany(
    companyId,
    async (tx) => {
      const [user] = await tx
        .insert(appUser)
        .values({ companyId, email: "owner@kilo-roofing.test", name: "Owner", role: "owner_office" })
        .returning({ id: appUser.id });
      return user!.id;
    },
    testDb.db,
  );

  session = { userId, companyId, role: "owner_office" };
});

afterAll(async () => {
  await testDb.close();
});

describe("price_book_item CRUD", () => {
  it("creates and lists a price book item", async () => {
    const { id } = await createPriceBookItem(
      session,
      { kind: "material", name: "Test Shingle Bundle", unit: "bundle", unitCostCents: 3500, origin: "manual" },
      testDb.db,
    );
    const items = await listPriceBookItems(session, testDb.db);
    expect(items.some((i) => i.id === id && i.name === "Test Shingle Bundle")).toBe(true);
  });

  it("updates an item and writes an audit row", async () => {
    const { id } = await createPriceBookItem(
      session,
      { kind: "labor", name: "Test Labor", unit: "hr", unitCostCents: 5000, origin: "manual" },
      testDb.db,
    );
    await updatePriceBookItem(session, { priceBookItemId: id, unitCostCents: 6000 }, testDb.db);

    const items = await listPriceBookItems(session, testDb.db);
    expect(items.find((i) => i.id === id)?.unitCostCents).toBe(6000);

    const audits = await withCompany(
      session.companyId,
      (tx) => tx.select().from(auditLog).where(eq(auditLog.entityId, id)),
      testDb.db,
    );
    expect(audits.some((a) => a.action === "updated")).toBe(true);
  });

  it("soft-deletes an item: excluded from listPriceBookItems but not hard-deleted", async () => {
    const { id } = await createPriceBookItem(
      session,
      { kind: "other", name: "Test Disposal", unit: "ea", unitCostCents: 1000, origin: "manual" },
      testDb.db,
    );
    await softDeletePriceBookItem(session, id, testDb.db);

    const items = await listPriceBookItems(session, testDb.db);
    expect(items.some((i) => i.id === id)).toBe(false);
  });

  it("rejects updates to a soft-deleted item with PriceBookDomainError", async () => {
    const { id } = await createPriceBookItem(
      session,
      { kind: "material", name: "Deleted Then Edited", unit: "ea", unitCostCents: 100, origin: "manual" },
      testDb.db,
    );
    await softDeletePriceBookItem(session, id, testDb.db);

    await expect(
      updatePriceBookItem(session, { priceBookItemId: id, unitCostCents: 200 }, testDb.db),
    ).rejects.toThrow(PriceBookDomainError);
    await expect(
      updatePriceBookItem(session, { priceBookItemId: id, unitCostCents: 200 }, testDb.db),
    ).rejects.toMatchObject({ code: "soft_deleted" });
  });

  it("treats an all-undefined patch as a no-op (no crash, no audit row)", async () => {
    const { id } = await createPriceBookItem(
      session,
      { kind: "material", name: "No-op Patch Target", unit: "ea", unitCostCents: 999, origin: "manual" },
      testDb.db,
    );

    await expect(updatePriceBookItem(session, { priceBookItemId: id }, testDb.db)).resolves.toBeUndefined();

    const items = await listPriceBookItems(session, testDb.db);
    expect(items.find((i) => i.id === id)?.unitCostCents).toBe(999);

    const audits = await withCompany(
      session.companyId,
      (tx) => tx.select().from(auditLog).where(eq(auditLog.entityId, id)),
      testDb.db,
    );
    expect(audits.some((a) => a.action === "updated")).toBe(false);
  });

  /**
   * Review N9. The settings edit form posts all four fields on every Save,
   * so a key-presence test alone ("is this key in the patch?") let a Save
   * that typed nothing issue an UPDATE and append an audit row whose
   * previousValue equalled its newValue. `updatePriceBookItem` compares
   * against the row now (@/lib/patch's `isChanged`, shared with estimate
   * line saves).
   */
  it("a Save that re-sends every field unchanged issues no UPDATE and writes no audit row", async () => {
    const { id } = await createPriceBookItem(
      session,
      {
        kind: "material",
        name: "Unchanged Save Target",
        unit: "ea",
        unitCostCents: 4200,
        defaultMarkupBps: 3500,
        sku: "USV-1",
        origin: "manual",
      },
      testDb.db,
    );

    // Park `updated_at` somewhere no clock could produce, so "no UPDATE was
    // issued" is proved rather than inferred: any UPDATE at all would let
    // Drizzle's `$onUpdate` move it to now.
    const parked = new Date("2020-01-01T00:00:00.000Z");
    await withCompany(
      session.companyId,
      (tx) => tx.update(priceBookItem).set({ updatedAt: parked }).where(eq(priceBookItem.id, id)),
      testDb.db,
    );

    await updatePriceBookItem(
      session,
      { priceBookItemId: id, name: "Unchanged Save Target", unitCostCents: 4200, defaultMarkupBps: 3500, sku: "USV-1" },
      testDb.db,
    );

    const after = (await listPriceBookItems(session, testDb.db)).find((i) => i.id === id)!;
    expect(after.updatedAt.getTime()).toBe(parked.getTime());

    const audits = await withCompany(
      session.companyId,
      (tx) => tx.select().from(auditLog).where(eq(auditLog.entityId, id)),
      testDb.db,
    );
    expect(audits.filter((a) => a.action === "updated")).toHaveLength(0);
  });

  it("still updates and audits when ONE field differs, recording only that field over a true pre-image", async () => {
    const { id } = await createPriceBookItem(
      session,
      {
        kind: "material",
        name: "One Field Moves",
        unit: "ea",
        unitCostCents: 4200,
        defaultMarkupBps: 3500,
        sku: "OFM-1",
        origin: "manual",
      },
      testDb.db,
    );

    // Same full-form Save as above, with only the unit cost typed over.
    await updatePriceBookItem(
      session,
      { priceBookItemId: id, name: "One Field Moves", unitCostCents: 4900, defaultMarkupBps: 3500, sku: "OFM-1" },
      testDb.db,
    );

    const after = (await listPriceBookItems(session, testDb.db)).find((i) => i.id === id)!;
    expect(after.unitCostCents).toBe(4900);

    const audits = await withCompany(
      session.companyId,
      (tx) => tx.select().from(auditLog).where(eq(auditLog.entityId, id)),
      testDb.db,
    );
    const updates = audits.filter((a) => a.action === "updated");
    expect(updates).toHaveLength(1);
    // Only the fields that moved are restated as new — the others are not
    // recorded as if they had been rewritten. `materialCostCents` moves WITH
    // the unit cost (feature 002: the five components are CHECK-enforced to
    // sum to it, and this item's `kind` is `material`), so the audit naming
    // both is the trail telling the truth, not a widened patch.
    expect(Object.keys(updates[0]!.newValue as Record<string, unknown>)).toEqual([
      "unitCostCents",
      "materialCostCents",
    ]);
    // ...and the pre-image is the row as it stood BEFORE this write.
    expect((updates[0]!.previousValue as { unitCostCents: number }).unitCostCents).toBe(4200);
  });

  it("clearing a nullable field to null is a change; leaving it null is not", async () => {
    const { id } = await createPriceBookItem(
      session,
      { kind: "material", name: "Nullable Field", unit: "ea", unitCostCents: 100, defaultMarkupBps: 2500, sku: null, origin: "manual" },
      testDb.db,
    );

    // sku is already null and stays null -> no change. defaultMarkupBps is
    // cleared -> a change. (`null` is a value to write, never "absent".)
    await updatePriceBookItem(session, { priceBookItemId: id, sku: null, defaultMarkupBps: null }, testDb.db);

    const after = (await listPriceBookItems(session, testDb.db)).find((i) => i.id === id)!;
    expect(after.defaultMarkupBps).toBeNull();

    const audits = await withCompany(
      session.companyId,
      (tx) => tx.select().from(auditLog).where(eq(auditLog.entityId, id)),
      testDb.db,
    );
    const updates = audits.filter((a) => a.action === "updated");
    expect(updates).toHaveLength(1);
    expect(Object.keys(updates[0]!.newValue as Record<string, unknown>)).toEqual(["defaultMarkupBps"]);
  });

  /**
   * The `null` edge of rule 3 (`updatePriceBookItem`'s docstring). Clearing
   * a baseline row's markup to nothing is a REPRICE — `null` is a value
   * being written, not an absent key, and it moves what the homeowner is
   * shown — so it retires the label just as typing a cost does. The
   * end-to-end cases live in baseline.test.ts against the real seeded
   * catalog; this pins the one comparison that only `isChanged` gets right.
   */
  it("clearing a labeled-baseline row's markup to null retires the label", async () => {
    const { id } = await createPriceBookItem(
      session,
      {
        kind: "material",
        name: "Baseline Markup Cleared",
        unit: "ea",
        unitCostCents: 100,
        defaultMarkupBps: 3000,
        origin: "baseline",
        baselineLabeled: true,
      },
      testDb.db,
    );

    await updatePriceBookItem(session, { priceBookItemId: id, defaultMarkupBps: null }, testDb.db);

    const after = (await listPriceBookItems(session, testDb.db)).find((i) => i.id === id)!;
    expect(after.defaultMarkupBps).toBeNull();
    expect(after.baselineLabeled).toBe(false);

    const audits = await withCompany(
      session.companyId,
      (tx) => tx.select().from(auditLog).where(eq(auditLog.entityId, id)),
      testDb.db,
    );
    const updates = audits.filter((a) => a.action === "updated");
    expect(updates).toHaveLength(1);
    expect(updates[0]!.newValue).toEqual({ defaultMarkupBps: null, baselineLabeled: false });
    expect(updates[0]!.previousValue).toMatchObject({ baselineLabeled: true, defaultMarkupBps: 3000 });
  });

  it("labels a baseline item and defaults baselineLabeled to false otherwise", async () => {
    const { id: baselineId } = await createPriceBookItem(
      session,
      { kind: "material", name: "Baseline Item", unit: "ea", unitCostCents: 100, origin: "baseline", baselineLabeled: true },
      testDb.db,
    );
    const { id: manualId } = await createPriceBookItem(
      session,
      { kind: "material", name: "Manual Item", unit: "ea", unitCostCents: 100, origin: "manual" },
      testDb.db,
    );
    const items = await listPriceBookItems(session, testDb.db);
    expect(items.find((i) => i.id === baselineId)?.baselineLabeled).toBe(true);
    expect(items.find((i) => i.id === manualId)?.baselineLabeled).toBe(false);
  });
});

describe("assembly / assembly_item", () => {
  it("wires an assembly with items and reads them back with pricing joined", async () => {
    const { id: shingleId } = await createPriceBookItem(
      session,
      { kind: "material", name: "Assembly Shingle", unit: "bundle", unitCostCents: 3500, origin: "manual" },
      testDb.db,
    );
    const { id: laborId } = await createPriceBookItem(
      session,
      { kind: "labor", name: "Assembly Labor", unit: "sq", unitCostCents: 7500, origin: "manual" },
      testDb.db,
    );
    const { id: assemblyId } = await createAssembly(
      session,
      { name: "Test Assembly", jobType: "replacement" },
      testDb.db,
    );
    await addAssemblyItem(
      session,
      { assemblyId, priceBookItemId: shingleId, quantityFormula: "ceil(squares * 3)" },
      testDb.db,
    );
    await addAssemblyItem(session, { assemblyId, priceBookItemId: laborId, quantityFormula: "squares" }, testDb.db);

    const assemblies = await listAssemblies(session, testDb.db);
    expect(assemblies.some((a) => a.id === assemblyId)).toBe(true);

    const items = await listAssemblyItems(session, assemblyId, testDb.db);
    expect(items).toHaveLength(2);

    const withPricing = await listAssemblyItemsWithPricing(session, assemblyId, testDb.db);
    expect(withPricing).toHaveLength(2);
    expect(withPricing.find((i) => i.priceBookItemId === shingleId)?.priceBookItem.unitCostCents).toBe(3500);
  });

  it("listAssemblyItemsWithPricing excludes soft-deleted price book items", async () => {
    const { id: itemId } = await createPriceBookItem(
      session,
      { kind: "material", name: "Soon Deleted", unit: "ea", unitCostCents: 100, origin: "manual" },
      testDb.db,
    );
    const { id: assemblyId } = await createAssembly(
      session,
      { name: "Assembly With Deleted Item", jobType: "repair" },
      testDb.db,
    );
    await addAssemblyItem(session, { assemblyId, priceBookItemId: itemId, quantityFormula: "1" }, testDb.db);
    await softDeletePriceBookItem(session, itemId, testDb.db);

    const withPricing = await listAssemblyItemsWithPricing(session, assemblyId, testDb.db);
    expect(withPricing).toHaveLength(0);
  });
});

/**
 * T016 — THE SUM INVARIANT, AS A PROPERTY RATHER THAN AN EXAMPLE
 * (research.md D1, contracts/api.md §1: "`Σ components == unit_cost_cents` |
 * database CHECK + property test").
 *
 * Two halves, because either alone would be a comfortable lie:
 *
 *   - Over every (kind, cost) combination the catalog can express, a row
 *     written through the domain module satisfies the invariant AND lands
 *     its whole cost in the component its `kind` names. That is the
 *     mapping, checked exhaustively rather than at three convenient points.
 *   - The DATABASE rejects a split that does not add up. Without this the
 *     first half only proves that `costComponentsForKind` agrees with
 *     itself; the CHECK is what makes the invariant true of rows this code
 *     did not write — a hand-run UPDATE, a future writer, a restored dump.
 */
describe("every price_book_item's components sum to unit_cost_cents (T016)", () => {
  /** Deterministic PRNG (mulberry32) — same convention totals.test.ts uses, so a failure reproduces. */
  function mulberry32(seed: number): () => number {
    let a = seed >>> 0;
    return () => {
      a = (a + 0x6d2b79f5) >>> 0;
      let t = Math.imul(a ^ (a >>> 15), 1 | a);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  }

  const COMPONENT_COLUMN_BY_KIND: Record<PriceBookItemKind, keyof CostComponentCents> = {
    material: "materialCostCents",
    labor: "laborCostCents",
    equipment: "equipmentCostCents",
    disposal: "otherCostCents",
    other: "otherCostCents",
  };

  it("holds across every kind at 200 generated costs, with the whole cost in the kind's own component", async () => {
    const random = mulberry32(0x50c0_5701);
    const created: { id: string; kind: PriceBookItemKind; unitCostCents: number }[] = [];

    for (let i = 0; i < 200; i++) {
      const kind = PRICE_BOOK_ITEM_KINDS[i % PRICE_BOOK_ITEM_KINDS.length]!;
      // Spans free (0) to a genuinely large single-unit cost, so a component
      // column that silently truncated or overflowed would show up here.
      const unitCostCents = Math.floor(random() * 20_000_000);
      const { id } = await createPriceBookItem(
        session,
        { kind, name: `Property Row ${i}`, unit: "ea", unitCostCents, origin: "manual" },
        testDb.db,
      );
      created.push({ id, kind, unitCostCents });
    }

    const byId = new Map((await listPriceBookItems(session, testDb.db)).map((row) => [row.id, row]));
    for (const { id, kind, unitCostCents } of created) {
      const row = byId.get(id);
      expect(row, `row ${id} was written`).toBeDefined();
      const sum =
        row!.materialCostCents + row!.laborCostCents + row!.equipmentCostCents + row!.subCostCents + row!.otherCostCents;
      expect(sum, `${kind} @ ${unitCostCents}: components sum to unit_cost_cents`).toBe(unitCostCents);
      expect(row![COMPONENT_COLUMN_BY_KIND[kind]], `${kind} @ ${unitCostCents}: lands in its own component`).toBe(
        unitCostCents,
      );
    }
  });

  it("holds after a reprice through the domain module (the components move with the cost)", async () => {
    const { id } = await createPriceBookItem(
      session,
      { kind: "labor", name: "Repriced Labor Row", unit: "hr", unitCostCents: 4200, origin: "manual" },
      testDb.db,
    );
    await updatePriceBookItem(session, { priceBookItemId: id, unitCostCents: 6100 }, testDb.db);

    const row = (await listPriceBookItems(session, testDb.db)).find((i) => i.id === id)!;
    expect(row.unitCostCents).toBe(6100);
    expect(row.laborCostCents).toBe(6100);
    expect(
      row.materialCostCents + row.laborCostCents + row.equipmentCostCents + row.subCostCents + row.otherCostCents,
    ).toBe(6100);
  });

  it("the DATABASE refuses a split that does not add up — the invariant is not merely a convention", async () => {
    const { id } = await createPriceBookItem(
      session,
      { kind: "material", name: "Constraint Probe", unit: "ea", unitCostCents: 1000, origin: "manual" },
      testDb.db,
    );

    // Asserted on the driver's `constraint` field rather than the message:
    // drizzle's wrapper message says only "Failed query", so a message match
    // would pass for ANY rejection (a typo'd column, a missing row) and
    // prove nothing about WHICH rule refused the write.
    const rejectedConstraint = async (mutate: () => Promise<unknown>): Promise<string | undefined> => {
      try {
        await mutate();
      } catch (error) {
        const err = error as Error & { constraint?: string };
        const cause = err.cause as (Error & { constraint?: string }) | undefined;
        return err.constraint ?? cause?.constraint;
      }
      return undefined;
    };

    // One cent short: the smallest possible violation, which is the one a
    // rounding bug would actually produce.
    expect(
      await rejectedConstraint(() =>
        withCompany(
          session.companyId,
          (tx) => tx.update(priceBookItem).set({ materialCostCents: 999 }).where(eq(priceBookItem.id, id)),
          testDb.db,
        ),
      ),
    ).toBe("price_book_item_components_sum_check");

    // And moving the unit cost without moving the components is refused in
    // the same way — the direction a careless "just fix the price" UPDATE
    // would take.
    expect(
      await rejectedConstraint(() =>
        withCompany(
          session.companyId,
          (tx) => tx.update(priceBookItem).set({ unitCostCents: 1500 }).where(eq(priceBookItem.id, id)),
          testDb.db,
        ),
      ),
    ).toBe("price_book_item_components_sum_check");
  });
});

/**
 * T045 — THE COMPONENT EDITOR, and the re-split rule it makes destructive.
 *
 * `updatePriceBookItem` re-derived the five components from `kind` on every
 * reprice. That was correct while nothing could author a split: `kind` was the
 * only categorical fact anyone had supplied about a row. The editor changes
 * what a Save means, and the failure it would otherwise cause is silent — an
 * item whose $135 a square is $75 labour and $60 material becomes $135 of one
 * component, on a Save that only meant to move the price, and every condition
 * scoped to labour then multiplies the wrong number.
 */
describe("authoring a cost split (T045)", () => {
  async function itemWithSplit(name: string): Promise<string> {
    const { id } = await createPriceBookItem(
      session,
      { kind: "labor", name, unit: "sq", unitCostCents: 13_500, origin: "manual" },
      testDb.db,
    );
    await updatePriceBookItem(
      session,
      {
        priceBookItemId: id,
        components: {
          materialCostCents: 6000,
          laborCostCents: 7500,
          equipmentCostCents: 0,
          subCostCents: 0,
          otherCostCents: 0,
        },
      },
      testDb.db,
    );
    return id;
  }

  async function read(id: string) {
    return (await listPriceBookItems(session, testDb.db)).find((row) => row.id === id)!;
  }

  it("writes the five components verbatim and makes the unit cost their sum", async () => {
    const id = await itemWithSplit("Install Labor (split)");
    const row = await read(id);

    expect(row.materialCostCents).toBe(6000);
    expect(row.laborCostCents).toBe(7500);
    expect(row.unitCostCents).toBe(13_500);
    // `kind` is `labor`, and it decided nothing: the whole cost did NOT land
    // in the labour column.
    expect(row.kind).toBe("labor");
  });

  it("refuses a bare unit cost over an authored split, naming what to do instead", async () => {
    const id = await itemWithSplit("Install Labor (bare cost refused)");

    await expect(
      updatePriceBookItem(session, { priceBookItemId: id, unitCostCents: 15_000 }, testDb.db),
    ).rejects.toMatchObject({ code: "authored_split" });

    // And nothing moved — the refusal is not a partial write.
    const row = await read(id);
    expect(row.unitCostCents).toBe(13_500);
    expect(row.materialCostCents).toBe(6000);
    expect(row.laborCostCents).toBe(7500);
  });

  it("still re-splits from kind when nobody has authored a split", async () => {
    // The commonest row, and the behaviour that must not change: a cost that
    // is just its kind restated carries no human judgement about where it
    // sits, so re-deriving it loses nothing.
    const { id } = await createPriceBookItem(
      session,
      { kind: "equipment", name: "Dumpster (kind split)", unit: "ea", unitCostCents: 40_000, origin: "manual" },
      testDb.db,
    );
    await updatePriceBookItem(session, { priceBookItemId: id, unitCostCents: 45_000 }, testDb.db);

    const row = await read(id);
    expect(row.equipmentCostCents).toBe(45_000);
    expect(row.unitCostCents).toBe(45_000);
  });

  it("refuses components and a total that disagree with each other", async () => {
    const { id } = await createPriceBookItem(
      session,
      { kind: "material", name: "Disagreeing Save", unit: "ea", unitCostCents: 1000, origin: "manual" },
      testDb.db,
    );

    await expect(
      updatePriceBookItem(
        session,
        {
          priceBookItemId: id,
          unitCostCents: 9999,
          components: {
            materialCostCents: 500,
            laborCostCents: 0,
            equipmentCostCents: 0,
            subCostCents: 0,
            otherCostCents: 0,
          },
        },
        testDb.db,
      ),
    ).rejects.toMatchObject({ code: "invalid_components" });
  });

  it("re-posting the same split writes nothing and audits nothing", async () => {
    const id = await itemWithSplit("Install Labor (no-op save)");
    const before = await read(id);

    await updatePriceBookItem(
      session,
      {
        priceBookItemId: id,
        components: {
          materialCostCents: 6000,
          laborCostCents: 7500,
          equipmentCostCents: 0,
          subCostCents: 0,
          otherCostCents: 0,
        },
      },
      testDb.db,
    );

    const after = await read(id);
    expect(after.updatedAt.getTime()).toBe(before.updatedAt.getTime());
    const audits = await withCompany(
      session.companyId,
      (tx) => tx.select().from(auditLog).where(eq(auditLog.entityId, id)),
      testDb.db,
    );
    expect(audits.filter((a) => a.action === "updated")).toHaveLength(1); // the split that created it, and no second
  });

  it("clears the industry-baseline label when the split moves at a CONSTANT total", async () => {
    // Deciding that $60 of a $135 square is material is as much the
    // contractor's own claim about their costs as changing the $135 — and it
    // is a claim per-labour-hour overhead and every labour-scoped condition
    // read. A rule keyed on the total alone would leave the label (and the
    // FR-008 block) standing over a number that is now theirs.
    const { id } = await createPriceBookItem(
      session,
      {
        kind: "labor",
        name: "Baseline Split Mover",
        unit: "sq",
        unitCostCents: 13_500,
        origin: "baseline",
        baselineLabeled: true,
      },
      testDb.db,
    );

    await updatePriceBookItem(
      session,
      {
        priceBookItemId: id,
        components: {
          materialCostCents: 6000,
          laborCostCents: 7500,
          equipmentCostCents: 0,
          subCostCents: 0,
          otherCostCents: 0,
        },
      },
      testDb.db,
    );

    const row = await read(id);
    expect(row.unitCostCents, "the total did not move").toBe(13_500);
    expect(row.baselineLabeled, "but the split is now the contractor's").toBe(false);
    // `origin` records how the row ENTERED the catalog, which a later edit
    // does not change.
    expect(row.origin).toBe("baseline");
  });

  it("demotes a DERIVED labour cost only when the labour component itself is edited", async () => {
    // FR-002's second half: typing over a derived figure IS the estimator's
    // override, and the row must stop claiming to be the crew's number.
    // Editing the MATERIAL half is not that — the labour figure is still
    // exactly what the crew produced, and demoting it there would falsely
    // claim a human had replaced it AND drop the item out of the staleness
    // list it belongs in.
    const { id: crewId } = await createCrew(
      session,
      { name: "Split Crew", size: 4, baseHourlyCents: 2800, burdenBps: 4500, hoursPerDay: 8 },
      testDb.db,
    );
    const { id } = await createPriceBookItem(
      session,
      { kind: "labor", name: "Derived Then Edited", unit: "sq", unitCostCents: 0, origin: "manual" },
      testDb.db,
    );
    const derivedResult = await setDerivedLabor(
      session,
      { priceBookItemId: id, crewId, basis: "crew_hours", crewHoursPerUnit: 1 },
      testDb.db,
    );
    const derivedLaborCents = derivedResult.laborCostCents;
    expect(derivedLaborCents).toBeGreaterThan(0);

    // Material only. Labour untouched.
    await updatePriceBookItem(
      session,
      {
        priceBookItemId: id,
        components: {
          materialCostCents: 2500,
          laborCostCents: derivedLaborCents,
          equipmentCostCents: 0,
          subCostCents: 0,
          otherCostCents: 0,
        },
      },
      testDb.db,
    );
    const afterMaterial = await read(id);
    expect(afterMaterial.laborCostSource).toBe("derived");
    expect(afterMaterial.laborCostRecomputedAt).not.toBeNull();
    expect(afterMaterial.unitCostCents).toBe(2500 + derivedLaborCents);

    // Now the labour half. That IS the override.
    await updatePriceBookItem(
      session,
      {
        priceBookItemId: id,
        components: {
          materialCostCents: 2500,
          laborCostCents: derivedLaborCents + 1000,
          equipmentCostCents: 0,
          subCostCents: 0,
          otherCostCents: 0,
        },
      },
      testDb.db,
    );
    const afterLabor = await read(id);
    expect(afterLabor.laborCostSource).toBe("override");
    expect(afterLabor.laborCostRecomputedAt).toBeNull();
    // The crew and the rate stay: they record what the figure was once
    // derived FROM, which a later edit does not change.
    expect(afterLabor.crewId).toBe(crewId);
    expect(afterLabor.crewHoursPerUnit).toBe(1);
  });
});

/**
 * T045a1 — `addAssemblyItem` computed `max(position) + 1` with no lock, so two
 * concurrent appends read the same maximum. Migration 0044's unique index
 * turns that from a silent collision into a loud constraint error, which is
 * the right direction and not the end of the job: T045's editor makes a
 * double-click reachable, and a contractor should not be shown a constraint
 * violation for pressing a button twice.
 *
 * Locking the PARENT assembly is what serialises it, including on an empty
 * assembly where there is no item row to lock. The lookup that takes the lock
 * closes a second hole in passing, and that is the half a test can state
 * directly: the function trusted a caller-supplied `assemblyId` outright, and
 * FK integrity triggers run as the table owner (RLS-exempt), so a foreign id
 * created a cross-tenant `assembly_item` — the same shape polish audit M5
 * fixed in `createEstimate`.
 */
describe("addAssemblyItem's parent lookup (T045a1)", () => {
  it("refuses another tenant's assembly instead of writing a cross-tenant row", async () => {
    const otherCompanyId = await withoutTenant(async (tx) => {
      const [row] = await tx
        .insert(company)
        .values({ name: "Rival Roofing", slug: "rival-roofing-pricebook" })
        .returning({ id: company.id });
      return row!.id;
    }, testDb.db);
    const otherAssemblyId = await withCompany(
      otherCompanyId,
      async (tx) => {
        const [user] = await tx
          .insert(appUser)
          .values({ companyId: otherCompanyId, email: "owner@rival-roofing.test", name: "Rival", role: "owner_office" })
          .returning({ id: appUser.id });
        expect(user).toBeDefined();
        const otherSession: Session = { userId: user!.id, companyId: otherCompanyId, role: "owner_office" };
        expect(otherSession.companyId).toBe(otherCompanyId);
        const [asm] = await tx
          .insert(assembly)
          .values({ companyId: otherCompanyId, name: "Rival Assembly", jobType: "replacement" })
          .returning({ id: assembly.id });
        return asm!.id;
      },
      testDb.db,
    );

    const { id: itemId } = await createPriceBookItem(
      session,
      { kind: "material", name: "Our Own Shingle", unit: "bundle", unitCostCents: 3500, origin: "manual" },
      testDb.db,
    );

    await expect(
      addAssemblyItem(session, { assemblyId: otherAssemblyId, priceBookItemId: itemId, quantityFormula: "squares" }, testDb.db),
    ).rejects.toMatchObject({ code: "not_found" });

    const leaked = await withoutTenant(
      (tx) => tx.select().from(assemblyItem).where(eq(assemblyItem.assemblyId, otherAssemblyId)),
      testDb.db,
    );
    expect(leaked, "nothing was written into the rival's assembly").toHaveLength(0);
  });

  it("appends onto an EMPTY assembly at position 1, which is where the lock has no item row to take", async () => {
    const { id: assemblyId } = await createAssembly(
      session,
      { name: "Empty Then Appended", jobType: "replacement" },
      testDb.db,
    );
    const { id: itemId } = await createPriceBookItem(
      session,
      { kind: "material", name: "First Item In", unit: "ea", unitCostCents: 100, origin: "manual" },
      testDb.db,
    );

    await addAssemblyItem(session, { assemblyId, priceBookItemId: itemId, quantityFormula: "1" }, testDb.db);
    await addAssemblyItem(session, { assemblyId, priceBookItemId: itemId, quantityFormula: "2" }, testDb.db);

    const rows = await listAssemblyItems(session, assemblyId, testDb.db);
    expect(rows.map((r) => r.position).sort((a, b) => a - b)).toEqual([1, 2]);
  });
});

/**
 * THE GUARDED UPDATE OVER A `jsonb` COLUMN, which `estimate_line` no longer
 * has one of.
 *
 * Both cases below were written against `estimate_line.cost_breakdown` (in
 * src/modules/estimate/index.test.ts) and moved here when migration 0049
 * dropped that dead column. `condition_modifier.condition` is the product's
 * remaining `jsonb` column behind a guarded update, and it is the one a form
 * now authors — so the rule keeps a live subject rather than losing one.
 */
describe("condition_modifier's guarded update over a jsonb predicate", () => {
  const PREDICATE = { kind: "compare", var: "stories", op: "gte", value: 2 } as const;

  async function seedBand(code: string): Promise<string> {
    const { id } = await createConditionModifier(
      session,
      {
        code,
        name: "Two storeys or more",
        category: "story",
        target: "labor",
        factorBps: 1000,
        condition: PREDICATE,
      },
      testDb.db,
    );
    return id;
  }

  it("treats a re-posted predicate whose key ORDER differs as unchanged — no write, no audit row", async () => {
    const id = await seedBand("JSONB_ORDER");

    await updateConditionModifier(
      session,
      {
        conditionModifierId: id,
        // Same predicate, keys in a different order — which is what a form
        // re-serialising its own fields produces on every Save.
        condition: { value: 2, op: "gte", var: "stories", kind: "compare" },
      },
      testDb.db,
    );

    const audits = await withCompany(
      session.companyId,
      (tx) => tx.select().from(auditLog).where(eq(auditLog.entityId, id)),
      testDb.db,
    );
    expect(audits.filter((a) => a.action === "updated")).toHaveLength(0);
    const row = (await listConditionModifiers(session, testDb.db)).find((r) => r.id === id)!;
    expect(row.condition).toEqual(PREDICATE);
  });

  /**
   * WHAT THIS CASE ACTUALLY PINS — corrected (review L1). It was labelled as
   * review N9's numeric-coercion case, moved here from
   * `estimate_line.cost_breakdown` when migration 0049 dropped that column. It
   * is not that case and never was: N9's fixture was `0 -> null`, a NUMBER
   * against null, which is what fired the buggy `typeof existing === "number"
   * || typeof next === "number"` guard and coerced the other side with
   * `Number()`. This fixture is `{predicate} -> null`, and `typeof null` is
   * `"object"`, so it takes `isChanged`'s STRUCTURAL branch under the fixed
   * and the buggy guard alike — restoring the bug and running this file leaves
   * it green. The numeric rule is covered, by name and in isolation, in
   * `src/lib/patch.test.ts`.
   *
   * What is left is worth keeping on its own terms: clearing a `jsonb`
   * predicate is a REAL edit and has to be written and audited, and on this
   * column it is a meaningful one — NULL means MANUAL ONLY, which is a
   * different band from one that fires on a predicate. Deliberately not
   * relabelled as a numeric case: there is no numeric value this column can
   * hold, so inventing one would be a fixture written to match a sentence.
   */
  it("records a predicate cleared to null — a genuine edit, written and audited", async () => {
    const id = await seedBand("JSONB_CLEARED");

    await updateConditionModifier(session, { conditionModifierId: id, condition: null }, testDb.db);

    const row = (await listConditionModifiers(session, testDb.db)).find((r) => r.id === id)!;
    expect(row.condition).toBeNull();

    const audits = await withCompany(
      session.companyId,
      (tx) => tx.select().from(auditLog).where(eq(auditLog.entityId, id)),
      testDb.db,
    );
    const updates = audits.filter((a) => a.action === "updated");
    expect(updates).toHaveLength(1);
    expect((updates[0]!.previousValue as { condition: unknown }).condition).toEqual(PREDICATE);
  });
});

/**
 * T042 — retiring a band, and T042a — adding the industry ones.
 *
 * `condition_modifier.deleted_at` shipped with NO WRITER, so three paths that
 * read it were unreachable and untestable. The one that decides money is
 * `loadLinePricingContext`'s live-rows filter: without a delete, nothing could
 * produce a retired band, so nothing could show that a retired band stops
 * pricing the next line.
 */
describe("retiring a condition band (T042)", () => {
  async function seedBand(code: string) {
    return createConditionModifier(
      session,
      {
        code,
        name: `Band ${code}`,
        category: "story",
        target: "labor",
        factorBps: 1000,
        condition: { kind: "compare", var: "stories", op: "gte", value: 2 },
      },
      testDb.db,
    );
  }

  it("drops it out of the live list and audits the row as it stood", async () => {
    const { id } = await seedBand("RETIRE_ME");
    expect((await listConditionModifiers(session, testDb.db)).map((r) => r.id)).toContain(id);

    await deleteConditionModifier(session, id, testDb.db);

    expect((await listConditionModifiers(session, testDb.db)).map((r) => r.id)).not.toContain(id);
    const audits = await withCompany(
      session.companyId,
      (tx) => tx.select().from(auditLog).where(eq(auditLog.entityId, id)),
      testDb.db,
    );
    const deleted = audits.filter((a) => a.action === "deleted");
    expect(deleted).toHaveLength(1);
    // The pre-image is the whole row, not a summary: "what was this factor
    // when it was retired" has to be answerable a year later.
    expect((deleted[0]!.previousValue as { factorBps: number }).factorBps).toBe(1000);
  });

  it("refuses a replayed delete rather than resetting the timestamp", async () => {
    const { id } = await seedBand("RETIRE_TWICE");
    await deleteConditionModifier(session, id, testDb.db);

    await expect(deleteConditionModifier(session, id, testDb.db)).rejects.toMatchObject({ code: "soft_deleted" });

    const audits = await withCompany(
      session.companyId,
      (tx) => tx.select().from(auditLog).where(eq(auditLog.entityId, id)),
      testDb.db,
    );
    expect(audits.filter((a) => a.action === "deleted"), "no second misleading audit row").toHaveLength(1);
  });

  it("refuses an edit to a retired band", async () => {
    const { id } = await seedBand("RETIRE_THEN_EDIT");
    await deleteConditionModifier(session, id, testDb.db);

    await expect(
      updateConditionModifier(session, { conditionModifierId: id, factorBps: 5000 }, testDb.db),
    ).rejects.toMatchObject({ code: "soft_deleted" });
  });

  it("refuses an id this company does not own", async () => {
    await expect(
      deleteConditionModifier(session, "00000000-0000-4000-8000-000000000000", testDb.db),
    ).rejects.toMatchObject({ code: "not_found" });
  });
});

describe("adding the industry bands to a company that has none (T042a)", () => {
  /**
   * A COMPANY OF ITS OWN, because the assertion is about what a whole catalog
   * holds and every other case in this file writes into the shared one.
   */
  async function freshCompany(slug: string): Promise<Session> {
    const newCompanyId = await withoutTenant(async (tx) => {
      const [row] = await tx.insert(company).values({ name: slug, slug }).returning({ id: company.id });
      return row!.id;
    }, testDb.db);
    const userId = await withCompany(
      newCompanyId,
      async (tx) => {
        const [user] = await tx
          .insert(appUser)
          .values({ companyId: newCompanyId, email: `owner@${slug}.test`, name: "Owner", role: "owner_office" })
          .returning({ id: appUser.id });
        return user!.id;
      },
      testDb.db,
    );
    return { userId, companyId: newCompanyId, role: "owner_office" };
  }

  it("writes every seeded band, labelled, with the seed's own active flags", async () => {
    const owner = await freshCompany("bands-fresh");
    expect(await listConditionModifiers(owner, testDb.db)).toHaveLength(0);

    const result = await addBaselineConditionBands(owner, testDb.db);

    // The EXPECTATION comes from the seed constant, because that is what "the
    // industry bands" means and a hand-copied list would drift from it.
    expect(result.addedCodes.slice().sort()).toEqual(BASELINE_CONDITION_MODIFIERS.map((b) => b.code).sort());
    expect(result.skippedCodes).toEqual([]);

    const rows = await listConditionModifiers(owner, testDb.db);
    expect(rows).toHaveLength(BASELINE_CONDITION_MODIFIERS.length);
    for (const band of BASELINE_CONDITION_MODIFIERS) {
      const row = rows.find((r) => r.code === band.code)!;
      expect(row, band.code).toBeDefined();
      expect(row.factorBps, band.code).toBe(band.factorBps);
      expect(row.applyOrder, band.code).toBe(band.applyOrder);
      expect(row.condition, band.code).toEqual(band.condition);
      expect(row.appliesToKinds, band.code).toEqual(band.appliesToKinds);
      // Constitution VI / FR-010: these are the shape of the industry rule,
      // not this contractor's measured cost of steep work, so both gates
      // block until a human has made each factor theirs.
      expect(row.baselineLabeled, band.code).toBe(true);
      expect(row.origin, band.code).toBe("baseline");
      // A band the seed ships switched off must NOT arrive switched on: the
      // layer bands charge the wrong work until a condition can be aimed at
      // an item rather than a kind (known-limitations 1.22).
      expect(row.active, band.code).toBe(band.active);
    }
  });

  it("audits one row per band, with the band itself", async () => {
    const owner = await freshCompany("bands-audited");
    await addBaselineConditionBands(owner, testDb.db);

    const rows = await listConditionModifiers(owner, testDb.db);
    const audits = await withCompany(
      owner.companyId,
      (tx) => tx.select().from(auditLog).where(eq(auditLog.entityType, "condition_modifier")),
      testDb.db,
    );
    expect(audits).toHaveLength(rows.length);
    expect(audits.every((a) => a.action === "created")).toBe(true);
    for (const audit of audits) {
      expect((audit.newValue as { addedByAction?: string }).addedByAction).toBe("add_industry_bands");
      expect((audit.newValue as { baselineLabeled?: boolean }).baselineLabeled).toBe(true);
    }
  });

  it("is idempotent, and never overwrites a factor the contractor has retuned", async () => {
    const owner = await freshCompany("bands-idempotent");
    await addBaselineConditionBands(owner, testDb.db);

    // The contractor makes one of them theirs. `updateConditionModifier`
    // clears the baseline label on a factor edit, which is what unblocks
    // FR-008/FR-010 for it.
    const heightBand = (await listConditionModifiers(owner, testDb.db)).find((r) => r.code === "HIGH_2STORY")!;
    await updateConditionModifier(owner, { conditionModifierId: heightBand.id, factorBps: 1750 }, testDb.db);

    const second = await addBaselineConditionBands(owner, testDb.db);
    expect(second.addedCodes).toEqual([]);
    expect(second.skippedCodes.slice().sort()).toEqual(BASELINE_CONDITION_MODIFIERS.map((b) => b.code).sort());

    const after = await listConditionModifiers(owner, testDb.db);
    expect(after).toHaveLength(BASELINE_CONDITION_MODIFIERS.length);
    const retuned = after.find((r) => r.code === "HIGH_2STORY")!;
    expect(retuned.factorBps, "the contractor's own number survives").toBe(1750);
    expect(retuned.baselineLabeled, "and it is no longer ours").toBe(false);
  });

  it("fills in only what is missing", async () => {
    const owner = await freshCompany("bands-partial");
    const first = BASELINE_CONDITION_MODIFIERS[0]!;
    await createConditionModifier(
      owner,
      {
        code: first.code,
        name: "My own version",
        category: first.category,
        target: first.target,
        factorBps: 500,
        condition: first.condition,
      },
      testDb.db,
    );

    const result = await addBaselineConditionBands(owner, testDb.db);

    expect(result.skippedCodes).toEqual([first.code]);
    expect(result.addedCodes.slice().sort()).toEqual(
      BASELINE_CONDITION_MODIFIERS.slice(1)
        .map((b) => b.code)
        .sort(),
    );
    const mine = (await listConditionModifiers(owner, testDb.db)).find((r) => r.code === first.code)!;
    expect(mine.name).toBe("My own version");
    expect(mine.factorBps).toBe(500);
  });

  it("refuses a session that is not owner/office, naming the role required", async () => {
    const owner = await freshCompany("bands-role");
    const salesSession: Session = { ...owner, role: "sales" };

    await expect(addBaselineConditionBands(salesSession, testDb.db)).rejects.toMatchObject({ code: "forbidden" });
    expect(await listConditionModifiers(owner, testDb.db)).toHaveLength(0);
  });
});
