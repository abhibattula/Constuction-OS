import { eq } from "drizzle-orm";
import type { Database, DatabaseTransaction } from "@/db";
import { withCompany } from "@/db";
import { property, type PropertyGeocodeStatus } from "@/db/schema/property";
import { GeocodeUnavailableError, geocodeAddress } from "@/integrations/maps";
import { captureError } from "@/lib/observability";
import { inngest } from "./client";
import { DOMAIN_EVENTS } from "./events";

export interface PropertyGeocodeRequestedData {
  companyId: string;
  propertyId: string;
}

export interface RunGeocodePropertyResult {
  status: "ok" | "failed" | "skipped-manual-pin" | "skipped-not-found";
}

/**
 * Core job logic for T023, factored out of the Inngest wrapper below so it
 * is directly unit-testable against pglite with `geocodeAddress` mocked
 * (Inngest's step/function wrapper is not something a plain unit test can
 * invoke — see src/jobs/geocode.test.ts).
 *
 * Loads the property (tenant-scoped via `withCompany`), geocodes its
 * address, and writes `lat`/`lng` + `geocode_status` back. NEVER overwrites
 * a `manual_pin` status — a human already placed the pin, and an automated
 * re-geocode must not clobber it. Any failure (unconfigured integration,
 * HTTP/timeout error, zero results) resolves to `geocode_status = "failed"`
 * rather than throwing out of this function — a failed geocode is a normal,
 * visible outcome (constitution: never silent failure), not a crash the
 * Inngest run should retry into.
 */
export async function runGeocodeProperty(
  data: PropertyGeocodeRequestedData,
  db?: Database,
): Promise<RunGeocodePropertyResult> {
  return withCompany(
    data.companyId,
    async (tx) => {
      const [row] = await tx
        .select({
          addressLine1: property.addressLine1,
          addressLine2: property.addressLine2,
          city: property.city,
          state: property.state,
          zip: property.zip,
          geocodeStatus: property.geocodeStatus,
        })
        .from(property)
        .where(eq(property.id, data.propertyId))
        .limit(1);

      if (!row) {
        return { status: "skipped-not-found" };
      }

      if (row.geocodeStatus === "manual_pin") {
        return { status: "skipped-manual-pin" };
      }

      const fail = async (): Promise<RunGeocodePropertyResult> => {
        await setGeocodeStatus(tx, data.propertyId, "failed");
        return { status: "failed" };
      };

      try {
        const result = await geocodeAddress({
          line1: row.addressLine1,
          line2: row.addressLine2,
          city: row.city,
          state: row.state,
          zip: row.zip,
        });

        if (!result) {
          return fail();
        }

        await tx
          .update(property)
          .set({ lat: result.lat, lng: result.lng, geocodeStatus: "ok" })
          .where(eq(property.id, data.propertyId));
        return { status: "ok" };
      } catch (error) {
        if (!(error instanceof GeocodeUnavailableError)) {
          captureError(error, { companyId: data.companyId, propertyId: data.propertyId, stage: "geocode-property" });
        }
        return fail();
      }
    },
    db,
  );
}

async function setGeocodeStatus(
  tx: DatabaseTransaction,
  propertyId: string,
  status: PropertyGeocodeStatus,
): Promise<void> {
  await tx.update(property).set({ geocodeStatus: status }).where(eq(property.id, propertyId));
}

/**
 * Async property geocode job (T023): triggered by
 * `property/geocode.requested` — see src/jobs/events.ts. No retries at the
 * `geocodeAddress` layer (per src/integrations/maps.ts); Inngest's own step
 * retries are the retry mechanism for transient failures.
 */
export const geocodeProperty = inngest.createFunction(
  { id: "geocode-property", triggers: [{ event: DOMAIN_EVENTS.property.geocodeRequested }] },
  async ({ event, logger }) => {
    const result = await runGeocodeProperty(event.data as PropertyGeocodeRequestedData);
    logger.info("geocode-property: done", { ...event.data, ...result });
    return result;
  },
);
