// SERVER-ONLY MODULE: writes to the database via withCompany. Under plain
// Vitest/Node the `server-only` specifier is aliased to an empty stub —
// see vitest.config.ts.
import "server-only";

import { desc, eq } from "drizzle-orm";
import type { Database } from "@/db";
import { withCompany } from "@/db";
import { property } from "@/db/schema/property";
import { propertyPhoto } from "@/db/schema/property-photo";
import type { Session } from "@/lib/auth";
import { assertOwnedStorageKey } from "@/lib/storage-keys";
import { writeAudit } from "@/modules/audit";

/**
 * Property photo attachments (T030's photo-assisted measurement entry mode
 * — see src/db/schema/property-photo.ts for the scope note). Deliberately
 * tiny: attach a photo the estimator already uploaded via `/api/uploads`
 * (this module never talks to R2 directly — it just persists the
 * `storage_key` that route returned), and list a property's photos back.
 * No captions, tagging, or deletion in this slice.
 */
export interface AddPropertyPhotoParams {
  propertyId: string;
  storageKey: string;
}

export interface PropertyPhotoResult {
  id: string;
}

export async function addPropertyPhoto(
  session: Session,
  params: AddPropertyPhotoParams,
  db?: Database,
): Promise<PropertyPhotoResult> {
  // Polish audit C2: the storage key is CLIENT-SUPPLIED — reject anything
  // outside this tenant's own `photo/` prefix before persisting it (the
  // shared R2 bucket has no RLS; the key prefix IS the tenant boundary).
  // Throws StorageKeyError, surfaced by the action's generic error path.
  assertOwnedStorageKey(session.companyId, params.storageKey, ["photo"]);

  return withCompany(
    session.companyId,
    async (tx) => {
      // Polish audit M5: mirror the require* pattern — RLS makes this read
      // tenant-correct for free, so a foreign propertyId resolves to
      // nothing and is refused instead of creating a cross-tenant dangling
      // reference (FK triggers run as the table owner and bypass RLS).
      const [propertyRow] = await tx.select({ id: property.id }).from(property).where(eq(property.id, params.propertyId)).limit(1);
      if (!propertyRow) {
        throw new Error(`addPropertyPhoto: property ${params.propertyId} not found`);
      }

      const [row] = await tx
        .insert(propertyPhoto)
        .values({
          companyId: session.companyId,
          propertyId: params.propertyId,
          storageKey: params.storageKey,
          uploadedBy: session.userId,
        })
        .returning({ id: propertyPhoto.id });
      if (!row) {
        throw new Error("addPropertyPhoto: insert returned no row");
      }

      await writeAudit(tx, {
        companyId: session.companyId,
        entityType: "property_photo",
        entityId: row.id,
        action: "created",
        actorUserId: session.userId,
        newValue: params,
      });

      return { id: row.id };
    },
    db,
  );
}

/** A property's photos, newest first. */
export async function listPropertyPhotos(
  session: Session,
  propertyId: string,
  db?: Database,
): Promise<(typeof propertyPhoto.$inferSelect)[]> {
  return withCompany(
    session.companyId,
    (tx) =>
      tx
        .select()
        .from(propertyPhoto)
        .where(eq(propertyPhoto.propertyId, propertyId))
        .orderBy(desc(propertyPhoto.createdAt)),
    db,
  );
}
