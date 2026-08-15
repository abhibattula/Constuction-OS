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
import { priceBookItem } from "@/db/schema/pricebook";
import { appUser } from "@/db/schema/user";
import type { Session } from "@/lib/auth";
import { createTestDb, type TestDb } from "@/test/db";
import { eq } from "drizzle-orm";
import {
  addAssemblyItem,
  createAssembly,
  createPriceBookItem,
  listAssemblies,
  listAssemblyItems,
  listAssemblyItemsWithPricing,
  listPriceBookItems,
  PriceBookDomainError,
  softDeletePriceBookItem,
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
}, 60_000);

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
    // Only the field that moved is restated as new — the other three are
    // not recorded as if they had been rewritten...
    expect(Object.keys(updates[0]!.newValue as Record<string, unknown>)).toEqual(["unitCostCents"]);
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
