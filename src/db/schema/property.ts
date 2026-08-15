import { sql } from "drizzle-orm";
import { check, doublePrecision, index, text, uuid } from "drizzle-orm/pg-core";
import { customer } from "./customer";
import { tenantTable } from "./tenant";

/**
 * `property.geocode_status` — result of the async geocoding job
 * (src/jobs, a later task). Intentionally has no "pending" member: a
 * freshly created property has `geocode_status = null` (not yet
 * attempted); the column only takes a value once the job resolves.
 */
export const PROPERTY_GEOCODE_STATUSES = ["ok", "manual_pin", "failed"] as const;
export type PropertyGeocodeStatus = (typeof PROPERTY_GEOCODE_STATUSES)[number];

/**
 * CRM spine (data-model.md "property — permanent, never hard-deleted"):
 * unlike customer/lead, property carries NO `deleted_at` — properties
 * accrete history (measurement reports, estimates, proposals, and later
 * projects/warranties) across their lifetime and are never removed.
 *
 * One customer <-> many properties (FK only, no uniqueness constraint);
 * estimates/proposals always bind to a property, never directly to a
 * customer (constitution I: enter once, reuse everywhere).
 */
export const property = tenantTable(
  "property",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    customerId: uuid("customer_id")
      .notNull()
      .references(() => customer.id),
    addressLine1: text("address_line1").notNull(),
    addressLine2: text("address_line2"),
    city: text("city").notNull(),
    state: text("state").notNull(),
    zip: text("zip").notNull(),
    lat: doublePrecision("lat"),
    lng: doublePrecision("lng"),
    geocodeStatus: text("geocode_status", { enum: PROPERTY_GEOCODE_STATUSES }),
    roofNotes: text("roof_notes"),
  },
  (t) => [
    // Polish audit C6: btree indexes for the real query shapes + every FK
    // column (Postgres does not auto-index FK referencing columns) — see
    // src/db/index-coverage.test.ts for the catalog-derived invariant.
    index("property_company_id_idx").on(t.companyId),
    index("property_customer_id_idx").on(t.customerId),
    check(
      "property_geocode_status_check",
      sql`${t.geocodeStatus} in ('ok', 'manual_pin', 'failed')`,
    ),
  ],
);
