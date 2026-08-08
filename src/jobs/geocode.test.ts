/**
 * Geocode job logic (T023), on real Postgres (pglite, zero env vars) with
 * `geocodeAddress` mocked — proves `runGeocodeProperty`'s own control flow
 * (success write, failure write, manual_pin protection, not-found) without
 * touching the network or requiring GOOGLE_MAPS_KEY.
 */
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const { geocodeAddress } = vi.hoisted(() => ({ geocodeAddress: vi.fn() }));
vi.mock("@/integrations/maps", async () => {
  const actual = await vi.importActual<typeof import("@/integrations/maps")>("@/integrations/maps");
  return { ...actual, geocodeAddress };
});

import { company } from "@/db/schema/company";
import { customer } from "@/db/schema/customer";
import { property } from "@/db/schema/property";
import { withCompany, withoutTenant } from "@/db";
import { createTestDb, type TestDb } from "@/test/db";
import { runGeocodeProperty } from "./geocode";

let testDb: TestDb;
let companyId: string;
let propertyId: string;

beforeAll(async () => {
  testDb = await createTestDb();
}, 60_000);

afterAll(async () => {
  await testDb.close();
});

beforeEach(async () => {
  vi.clearAllMocks();
  companyId = await withoutTenant(async (tx) => {
    const [row] = await tx
      .insert(company)
      .values({ name: "Geocode Test Co", slug: `geocode-test-${Math.random().toString(36).slice(2)}` })
      .returning({ id: company.id });
    return row!.id;
  }, testDb.db);

  propertyId = await withCompany(
    companyId,
    async (tx) => {
      const [c] = await tx
        .insert(customer)
        .values({ companyId, primaryName: "Test Homeowner" })
        .returning({ id: customer.id });
      const [p] = await tx
        .insert(property)
        .values({
          companyId,
          customerId: c!.id,
          addressLine1: "1 Main St",
          city: "Springfield",
          state: "IL",
          zip: "62704",
        })
        .returning({ id: property.id });
      return p!.id;
    },
    testDb.db,
  );
});

async function readProperty() {
  const [row] = await withCompany(
    companyId,
    (tx) =>
      tx
        .select({ lat: property.lat, lng: property.lng, geocodeStatus: property.geocodeStatus })
        .from(property)
        .where(eq(property.id, propertyId)),
    testDb.db,
  );
  return row!;
}

describe("runGeocodeProperty", () => {
  it("writes lat/lng and geocode_status=ok on success", async () => {
    geocodeAddress.mockResolvedValue({ lat: 39.799, lng: -89.644, confidence: "ROOFTOP" });
    const result = await runGeocodeProperty({ companyId, propertyId }, testDb.db);
    expect(result).toEqual({ status: "ok" });
    expect(await readProperty()).toEqual({ lat: 39.799, lng: -89.644, geocodeStatus: "ok" });
  });

  it("sets geocode_status=failed when geocodeAddress returns null (zero results)", async () => {
    geocodeAddress.mockResolvedValue(null);
    const result = await runGeocodeProperty({ companyId, propertyId }, testDb.db);
    expect(result).toEqual({ status: "failed" });
    expect(await readProperty()).toEqual({ lat: null, lng: null, geocodeStatus: "failed" });
  });

  it("sets geocode_status=failed and captures the error when geocodeAddress throws", async () => {
    geocodeAddress.mockRejectedValue(new Error("boom"));
    const result = await runGeocodeProperty({ companyId, propertyId }, testDb.db);
    expect(result).toEqual({ status: "failed" });
    expect(await readProperty()).toMatchObject({ geocodeStatus: "failed" });
  });

  it("never overwrites a manual_pin status, and never calls geocodeAddress for one", async () => {
    await withCompany(
      companyId,
      (tx) =>
        tx.update(property).set({ geocodeStatus: "manual_pin", lat: 9, lng: 9 }).where(eq(property.id, propertyId)),
      testDb.db,
    );
    geocodeAddress.mockResolvedValue({ lat: 1, lng: 2, confidence: "ROOFTOP" });

    const result = await runGeocodeProperty({ companyId, propertyId }, testDb.db);

    expect(result).toEqual({ status: "skipped-manual-pin" });
    expect(geocodeAddress).not.toHaveBeenCalled();
    expect(await readProperty()).toEqual({ lat: 9, lng: 9, geocodeStatus: "manual_pin" });
  });

  it("skips (does not throw) when the property does not exist", async () => {
    const missingId = "00000000-0000-4000-8000-000000000000";
    const result = await runGeocodeProperty({ companyId, propertyId: missingId }, testDb.db);
    expect(result).toEqual({ status: "skipped-not-found" });
    expect(geocodeAddress).not.toHaveBeenCalled();
  });
});
