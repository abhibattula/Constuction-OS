/**
 * property_photo attach/list (T030's photo-assisted measurement entry
 * mode), on real Postgres (pglite, zero env vars).
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { withCompany, withoutTenant } from "@/db";
import { auditLog } from "@/db/schema/audit";
import { company } from "@/db/schema/company";
import { customer } from "@/db/schema/customer";
import { property } from "@/db/schema/property";
import { appUser } from "@/db/schema/user";
import { eq } from "drizzle-orm";
import type { Session } from "@/lib/auth";
import { createTestDb, type TestDb } from "@/test/db";
import { addPropertyPhoto, listPropertyPhotos } from "./photos";

let testDb: TestDb;
let session: Session;
let propertyId: string;

beforeAll(async () => {
  testDb = await createTestDb();

  const companyId = await withoutTenant(async (tx) => {
    const [row] = await tx
      .insert(company)
      .values({ name: "Lima Roofing", slug: "lima-roofing-photos" })
      .returning({ id: company.id });
    return row!.id;
  }, testDb.db);

  const setup = await withCompany(
    companyId,
    async (tx) => {
      const [user] = await tx
        .insert(appUser)
        .values({ companyId, email: "owner@lima-roofing.test", name: "Owner", role: "owner_office" })
        .returning({ id: appUser.id });
      const [cust] = await tx
        .insert(customer)
        .values({ companyId, primaryName: "Photo Test Customer" })
        .returning({ id: customer.id });
      const [prop] = await tx
        .insert(property)
        .values({ companyId, customerId: cust!.id, addressLine1: "1 Photo Ln", city: "Testville", state: "TX", zip: "78700" })
        .returning({ id: property.id });
      return { userId: user!.id, propertyId: prop!.id };
    },
    testDb.db,
  );

  session = { userId: setup.userId, companyId, role: "owner_office" };
  propertyId = setup.propertyId;
}, 60_000);

afterAll(async () => {
  await testDb.close();
});

describe("addPropertyPhoto / listPropertyPhotos", () => {
  it("attaches a photo and lists it back with uploadedBy set", async () => {
    const { id } = await addPropertyPhoto(
      session,
      { propertyId, storageKey: `${session.companyId}/photo/one.jpg` },
      testDb.db,
    );
    const photos = await listPropertyPhotos(session, propertyId, testDb.db);
    expect(photos.some((p) => p.id === id && p.storageKey === `${session.companyId}/photo/one.jpg`)).toBe(true);
    expect(photos.find((p) => p.id === id)?.uploadedBy).toBe(session.userId);
  });

  it("writes an audit row on attach", async () => {
    const { id } = await addPropertyPhoto(session, { propertyId, storageKey: `${session.companyId}/photo/two.jpg` }, testDb.db);
    const audits = await withCompany(
      session.companyId,
      (tx) => tx.select().from(auditLog).where(eq(auditLog.entityId, id)),
      testDb.db,
    );
    expect(audits.some((a) => a.action === "created" && a.entityType === "property_photo")).toBe(true);
  });

  it("rejects a storage key outside the calling tenant's own photo/ prefix (polish audit C2)", async () => {
    await expect(
      addPropertyPhoto(session, { propertyId, storageKey: "00000000-0000-4000-8000-00000000beef/photo/theirs.jpg" }, testDb.db),
    ).rejects.toThrow(/does not belong/);
    // Same tenant but a different purpose segment is refused too.
    await expect(
      addPropertyPhoto(session, { propertyId, storageKey: `${session.companyId}/import/sneaky.csv` }, testDb.db),
    ).rejects.toThrow(/does not belong/);
  });

  it("lists photos newest first", async () => {
    const { id: firstId } = await addPropertyPhoto(session, { propertyId, storageKey: `${session.companyId}/photo/first.jpg` }, testDb.db);
    const { id: secondId } = await addPropertyPhoto(session, { propertyId, storageKey: `${session.companyId}/photo/second.jpg` }, testDb.db);
    const photos = await listPropertyPhotos(session, propertyId, testDb.db);
    const firstIndex = photos.findIndex((p) => p.id === firstId);
    const secondIndex = photos.findIndex((p) => p.id === secondId);
    expect(secondIndex).toBeLessThan(firstIndex);
  });
});
