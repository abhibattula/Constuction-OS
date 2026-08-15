/**
 * Geocode job logic (T023), on real Postgres (pglite, zero env vars) with
 * `geocodeAddress` mocked — proves `runGeocodeProperty`'s own control flow
 * (success write, failure write, manual_pin protection, not-found) without
 * touching the network or requiring GOOGLE_MAPS_KEY.
 */
import { eq, sql } from "drizzle-orm";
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
});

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

/**
 * FINDING I-1. `docs/architecture.md` states categorically: "Never call an
 * external API inside an open transaction." This job did exactly that —
 * `geocodeAddress` (5 s client timeout) ran inside `runGeocodeProperty`'s
 * open `withCompany` transaction, holding a pooled Neon connection for the
 * duration of a Google Maps round trip. A Maps incident during a
 * lead-intake burst starves the pool for every tenant.
 *
 * These two tests are the regression guard, and neither can pass on a
 * single-transaction implementation.
 */
describe("the Google Maps call happens with NO transaction open (I-1)", () => {
  /**
   * `withCompany` sets `SET LOCAL ROLE app_user` and `app.company_id` for
   * the life of its transaction; both revert at COMMIT. pglite is a single
   * connection, so a query issued from inside the mock observes whichever
   * state that connection is in — `app_user` + the company id if a tenant
   * transaction is still open around the call, `postgres` + `""` if not.
   */
  async function connectionState(): Promise<{ role: string; companySetting: string }> {
    const result = await testDb.db.execute(
      sql`select current_user::text as role, coalesce(current_setting('app.company_id', true), '') as company_setting`,
    );
    const row = (result.rows as unknown as { role: string; company_setting: string }[])[0]!;
    return { role: row.role, companySetting: row.company_setting };
  }

  it("no tenant transaction is open at the moment geocodeAddress is called", async () => {
    let observed: { role: string; companySetting: string } | null = null;
    geocodeAddress.mockImplementation(async () => {
      observed = await connectionState();
      return { lat: 1, lng: 2, confidence: "ROOFTOP" };
    });

    const result = await runGeocodeProperty({ companyId, propertyId }, testDb.db);

    expect(result).toEqual({ status: "ok" });
    expect(observed).not.toBeNull();
    expect(observed!.role).not.toBe("app_user");
    expect(observed!.companySetting).toBe("");
  });

  it("a human dropping a pin while the call is in flight is not clobbered by the write that follows", async () => {
    // Only reachable BECAUSE of the split: the window between reading the
    // address and writing the result is now real, so phase 3's UPDATE is
    // guarded on `geocode_status <> 'manual_pin'` and the rowcount decides.
    geocodeAddress.mockImplementation(async () => {
      await withCompany(
        companyId,
        (tx) =>
          tx.update(property).set({ geocodeStatus: "manual_pin", lat: 9, lng: 9 }).where(eq(property.id, propertyId)),
        testDb.db,
      );
      return { lat: 1, lng: 2, confidence: "ROOFTOP" };
    });

    const result = await runGeocodeProperty({ companyId, propertyId }, testDb.db);

    expect(result).toEqual({ status: "skipped-manual-pin" });
    expect(await readProperty()).toEqual({ lat: 9, lng: 9, geocodeStatus: "manual_pin" });
  });

  it("the same guard protects the FAILURE write — a fresh pin is not overwritten with failed", async () => {
    geocodeAddress.mockImplementation(async () => {
      await withCompany(
        companyId,
        (tx) =>
          tx.update(property).set({ geocodeStatus: "manual_pin", lat: 7, lng: 7 }).where(eq(property.id, propertyId)),
        testDb.db,
      );
      return null; // zero results
    });

    const result = await runGeocodeProperty({ companyId, propertyId }, testDb.db);

    expect(result).toEqual({ status: "skipped-manual-pin" });
    expect(await readProperty()).toEqual({ lat: 7, lng: 7, geocodeStatus: "manual_pin" });
  });
});
