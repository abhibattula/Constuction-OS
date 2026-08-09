import { index, text, uuid } from "drizzle-orm/pg-core";
import { property } from "./property";
import { tenantTable } from "./tenant";
import { appUser } from "./user";

/**
 * A photo attached to a property (spec.md deferred-scope note: "Photos may
 * be attached to leads/properties in this slice; structured photo
 * documentation and daily logs are the next slice" — this is the minimal
 * "attach a photo" primitive that note describes, not structured
 * documentation). Feeds T030's photo-assisted measurement entry mode: the
 * estimator uploads property photos (via the existing `/api/uploads`
 * presign flow — `storage_key` is the R2 object key returned from that
 * route) and views them alongside the manual quantity-entry form while
 * keying in measurements by eye. No AI extraction of any kind reads these
 * in this slice (group-G-brief.md: photo-assisted entry is human-keyed;
 * any future AI extraction must route through the T016 AI gateway with
 * confidence/source on every quantity).
 */
export const propertyPhoto = tenantTable(
  "property_photo",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    propertyId: uuid("property_id")
      .notNull()
      .references(() => property.id),
    storageKey: text("storage_key").notNull(),
    uploadedBy: uuid("uploaded_by")
      .notNull()
      .references(() => appUser.id),
  },
  (t) => [
    // Polish audit C6: btree indexes for the real query shapes + every FK
    // column (Postgres does not auto-index FK referencing columns) — see
    // src/db/index-coverage.test.ts for the catalog-derived invariant.
    index("property_photo_company_id_idx").on(t.companyId),
    index("property_photo_property_id_idx").on(t.propertyId),
    index("property_photo_uploaded_by_idx").on(t.uploadedBy),
  ],
);
