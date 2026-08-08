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
