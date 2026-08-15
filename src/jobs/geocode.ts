import { and, eq, isNull, ne, or } from "drizzle-orm";
import type { Database } from "@/db";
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
 *
 * THREE-PHASE SPLIT (docs/architecture.md: "Never call an external API
 * inside an open transaction", and the same discipline
 * src/modules/payment/pay.ts, src/jobs/sms.ts and
 * src/jobs/payments.ts document):
 *
 *   Phase 1 (txn): read the address + current status; return early for a
 *     missing property or a `manual_pin`.
 *   Phase 2 (NO txn): the Google Maps call — a 5 s client timeout
 *     (src/integrations/maps.ts) that used to be held open across a pooled
 *     Neon connection and an open tenant transaction. A Maps incident
 *     during a lead-intake burst would starve the pool for every tenant.
 *   Phase 3 (txn): record the outcome, guarded on `geocode_status <>
 *     'manual_pin'` — the split introduces a window in which a human can
 *     drop a pin while the call is in flight, and the guard is what keeps
 *     this function's "NEVER overwrites a manual_pin" promise true across
 *     it. The rowcount decides the reported status.
 */
export async function runGeocodeProperty(
  data: PropertyGeocodeRequestedData,
  db?: Database,
): Promise<RunGeocodePropertyResult> {
  // --- Phase 1: read, inside one short transaction ------------------------
  const [row] = await withCompany(
    data.companyId,
    (tx) =>
      tx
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
        .limit(1),
    db,
  );

  if (!row) {
    return { status: "skipped-not-found" };
  }
  if (row.geocodeStatus === "manual_pin") {
    return { status: "skipped-manual-pin" };
  }

  // --- Phase 2: the Google Maps call, with NOTHING open -------------------
  let result: Awaited<ReturnType<typeof geocodeAddress>> = null;
  try {
    result = await geocodeAddress({
      line1: row.addressLine1,
      line2: row.addressLine2,
      city: row.city,
      state: row.state,
      zip: row.zip,
    });
  } catch (error) {
    if (!(error instanceof GeocodeUnavailableError)) {
      captureError(error, { companyId: data.companyId, propertyId: data.propertyId, stage: "geocode-property" });
    }
    return writeGeocodeOutcome(data, null, db);
  }

  // --- Phase 3: record the outcome in a fresh transaction ------------------
  return writeGeocodeOutcome(data, result, db);
}

/**
 * Phase 3. `result === null` means "geocode did not produce a point"
 * (unavailable, errored, or zero results) and writes `failed`; otherwise
 * lat/lng + `ok`. Both writes are guarded against a `manual_pin` a human
 * may have dropped while phase 2 was in flight — a zero rowcount there is
 * reported honestly as `skipped-manual-pin`, not as a write that happened.
 */
async function writeGeocodeOutcome(
  data: PropertyGeocodeRequestedData,
  result: Awaited<ReturnType<typeof geocodeAddress>>,
  db?: Database,
): Promise<RunGeocodePropertyResult> {
  const changes =
    result === null
      ? { geocodeStatus: "failed" as PropertyGeocodeStatus }
      : { lat: result.lat, lng: result.lng, geocodeStatus: "ok" as PropertyGeocodeStatus };

  const written = await withCompany(
    data.companyId,
    (tx) =>
      tx
        .update(property)
        .set(changes)
        // `geocode_status` is NULLABLE (a freshly created property has not
        // been geocoded yet), so this is IS DISTINCT FROM semantics spelled
        // out — a bare `<> 'manual_pin'` is NULL for exactly the rows this
        // job most often runs against, and would match nothing.
        .where(
          and(
            eq(property.id, data.propertyId),
            or(isNull(property.geocodeStatus), ne(property.geocodeStatus, "manual_pin")),
          ),
        )
        .returning({ id: property.id }),
    db,
  );

  if (written.length === 0) {
    return { status: "skipped-manual-pin" };
  }
  return { status: result === null ? "failed" : "ok" };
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
