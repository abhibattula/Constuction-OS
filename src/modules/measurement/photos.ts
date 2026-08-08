// SERVER-ONLY MODULE: writes to the database via withCompany. Under plain
// Vitest/Node the `server-only` specifier is aliased to an empty stub —
// see vitest.config.ts.
import "server-only";

import { desc, eq } from "drizzle-orm";
import type { Database } from "@/db";
import { withCompany } from "@/db";
import { propertyPhoto } from "@/db/schema/property-photo";
import type { Session } from "@/lib/auth";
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
  return withCompany(
    session.companyId,
    async (tx) => {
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
