/**
 * Manual measurement provider adapter (T029) + registry, on real Postgres
 * (pglite, zero env vars).
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { withCompany, withoutTenant } from "@/db";
import { company } from "@/db/schema/company";
import { customer } from "@/db/schema/customer";
import { property } from "@/db/schema/property";
import { appUser } from "@/db/schema/user";
import type { Session } from "@/lib/auth";
import { getMeasurementReport } from "@/modules/measurement";
import { createTestDb, type TestDb } from "@/test/db";
import { getProvider, manualMeasurementProvider } from "./manual";

let testDb: TestDb;
let session: Session;
let propertyId: string;

beforeAll(async () => {
  testDb = await createTestDb();

  const companyId = await withoutTenant(async (tx) => {
    const [row] = await tx
      .insert(company)
      .values({ name: "Kilo Provider Roofing", slug: "kilo-provider-roofing" })
      .returning({ id: company.id });
    return row!.id;
  }, testDb.db);

  const setup = await withCompany(
    companyId,
    async (tx) => {
      const [user] = await tx
        .insert(appUser)
        .values({ companyId, email: "owner@kilo-provider-roofing.test", name: "Owner", role: "owner_office" })
        .returning({ id: appUser.id });
      const [cust] = await tx
        .insert(customer)
        .values({ companyId, primaryName: "Provider Test Customer" })
        .returning({ id: customer.id });
      const [prop] = await tx
        .insert(property)
        .values({ companyId, customerId: cust!.id, addressLine1: "1 Provider Ln", city: "Testville", state: "TX", zip: "78700" })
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

describe("manualMeasurementProvider", () => {
  it("has ordering capability false and no order/status/ingest members", () => {
    expect(manualMeasurementProvider.key).toBe("manual");
    expect(manualMeasurementProvider.capabilities).toEqual({ ordering: false });
    expect(manualMeasurementProvider.order).toBeUndefined();
    expect(manualMeasurementProvider.status).toBeUndefined();
    expect(manualMeasurementProvider.ingest).toBeUndefined();
  });

  it("createReport defaults to provenance manual, status complete", async () => {
    const { id } = await manualMeasurementProvider.createReport(
      session,
      propertyId,
      { quantities: { squares: 18 } },
      testDb.db,
    );
    const row = await getMeasurementReport(session, id, testDb.db);
    expect(row?.provenance).toBe("manual");
    expect(row?.status).toBe("complete");
    expect(row?.squares).toBe(18);
    expect(row?.enteredBy).toBe(session.userId);
  });

  it("createReport honors an explicit photo_assisted provenance (T030's photo-assisted mode)", async () => {
    const { id } = await manualMeasurementProvider.createReport(
      session,
      propertyId,
      { provenance: "photo_assisted", quantities: { squares: 24 } },
      testDb.db,
    );
    const row = await getMeasurementReport(session, id, testDb.db);
    expect(row?.provenance).toBe("photo_assisted");
  });

  it("rejects provenance 'provider' — that path belongs to an ordering-capable adapter (T087)", async () => {
    await expect(
      manualMeasurementProvider.createReport(session, propertyId, { provenance: "provider" }, testDb.db),
    ).rejects.toThrow(/not supported by the manual adapter/);
  });
});

describe("getProvider registry", () => {
  it("resolves the manual provider by key", () => {
    expect(getProvider("manual")).toBe(manualMeasurementProvider);
  });

  it("fails closed for an unregistered key", () => {
    expect(() => getProvider("eagleview")).toThrow(/no measurement provider registered/);
  });
});
