// SERVER-ONLY MODULE: writes to the database via withCompany. Under plain
// Vitest/Node the `server-only` specifier is aliased to an empty stub —
// see vitest.config.ts.
import "server-only";

import { desc, eq, getTableColumns } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import type { Database } from "@/db";
import { withCompany } from "@/db";
import {
  measurementReport,
  type MeasurementProvenance,
  type MeasurementReportStatus,
} from "@/db/schema/measurement";
import { appUser } from "@/db/schema/user";
import type { Session } from "@/lib/auth";
import { assertOwnedStorageKey } from "@/lib/storage-keys";
import { writeAudit } from "@/modules/audit";

/**
 * The quantity fields data-model.md groups under "Quantities" — a partial
 * update shape: callers supply only the keys they are actually changing.
 * `null` clears a field; `undefined`/omitted leaves it untouched.
 */
export interface MeasurementQuantities {
  totalAreaSqft?: number | null;
  squares?: number | null;
  predominantPitch?: string | null;
  ridgeFt?: number | null;
  hipFt?: number | null;
  valleyFt?: number | null;
  eaveFt?: number | null;
  rakeFt?: number | null;
  penetrationsCount?: number | null;
  wasteSuggestedBps?: number;
  facets?: unknown;
}

function quantityColumns(quantities: MeasurementQuantities | undefined): Partial<typeof measurementReport.$inferInsert> {
  if (!quantities) return {};
  const columns: Partial<typeof measurementReport.$inferInsert> = {};
  if ("totalAreaSqft" in quantities) columns.totalAreaSqft = quantities.totalAreaSqft ?? null;
  if ("squares" in quantities) columns.squares = quantities.squares ?? null;
  if ("predominantPitch" in quantities) columns.predominantPitch = quantities.predominantPitch ?? null;
  if ("ridgeFt" in quantities) columns.ridgeFt = quantities.ridgeFt ?? null;
  if ("hipFt" in quantities) columns.hipFt = quantities.hipFt ?? null;
  if ("valleyFt" in quantities) columns.valleyFt = quantities.valleyFt ?? null;
  if ("eaveFt" in quantities) columns.eaveFt = quantities.eaveFt ?? null;
  if ("rakeFt" in quantities) columns.rakeFt = quantities.rakeFt ?? null;
  if ("penetrationsCount" in quantities) columns.penetrationsCount = quantities.penetrationsCount ?? null;
  if (quantities.wasteSuggestedBps !== undefined) columns.wasteSuggestedBps = quantities.wasteSuggestedBps;
  if ("facets" in quantities) columns.facets = quantities.facets;
  return columns;
}

export interface CreateMeasurementReportParams {
  propertyId: string;
  provenance: MeasurementProvenance;
  providerName?: string | null;
  providerOrderId?: string | null;
  status?: MeasurementReportStatus;
  reportDocumentUrl?: string | null;
  quantities?: MeasurementQuantities;
}

export interface MeasurementReportResult {
  id: string;
}

/** Create a measurement_report; `entered_by` is always the creating session's user. */
export async function createMeasurementReport(
  session: Session,
  params: CreateMeasurementReportParams,
  db?: Database,
): Promise<MeasurementReportResult> {
  // Fix round 1, review finding 17: `reportDocumentUrl` is a storage key
  // that the export bundle publishes as a media reference — it is the
  // fourth member of the client-supplied-key class C2 enumerated, and gets
  // the same tenant-prefix guard as import files / photos / logos.
  if (params.reportDocumentUrl) {
    assertOwnedStorageKey(session.companyId, params.reportDocumentUrl, ["document"]);
  }
  return withCompany(
    session.companyId,
    async (tx) => {
      const [row] = await tx
        .insert(measurementReport)
        .values({
          companyId: session.companyId,
          propertyId: params.propertyId,
          provenance: params.provenance,
          providerName: params.providerName ?? null,
          providerOrderId: params.providerOrderId ?? null,
          status: params.status ?? "draft",
          reportDocumentUrl: params.reportDocumentUrl ?? null,
          enteredBy: session.userId,
          ...quantityColumns(params.quantities),
        })
        .returning({ id: measurementReport.id });
      if (!row) {
        throw new Error("createMeasurementReport: insert returned no row");
      }

      await writeAudit(tx, {
        companyId: session.companyId,
        entityType: "measurement_report",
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

export async function getMeasurementReport(
  session: Session,
  measurementReportId: string,
  db?: Database,
): Promise<typeof measurementReport.$inferSelect | null> {
  return withCompany(
    session.companyId,
    async (tx) => {
      const [row] = await tx
        .select()
        .from(measurementReport)
        .where(eq(measurementReport.id, measurementReportId))
        .limit(1);
      return row ?? null;
    },
    db,
  );
}

export async function listMeasurementReportsForProperty(
  session: Session,
  propertyId: string,
  db?: Database,
): Promise<(typeof measurementReport.$inferSelect)[]> {
  return withCompany(
    session.companyId,
    (tx) => tx.select().from(measurementReport).where(eq(measurementReport.propertyId, propertyId)),
    db,
  );
}

export type MeasurementReportWithNames = typeof measurementReport.$inferSelect & {
  enteredByName: string | null;
  verifiedByName: string | null;
};

const enteredByUser = alias(appUser, "measurement_entered_by_user");
const verifiedByUser = alias(appUser, "measurement_verified_by_user");

/**
 * Same rows as `listMeasurementReportsForProperty`, joined with the
 * entered-by/verified-by users' names (T030: "shows existing reports
 * (provenance, status, entered_by/verified_by names, quantities)") — a UI
 * read convenience, kept here rather than duplicated in the page component.
 * Newest first.
 */
export async function listMeasurementReportsForPropertyWithNames(
  session: Session,
  propertyId: string,
  db?: Database,
): Promise<MeasurementReportWithNames[]> {
  return withCompany(
    session.companyId,
    (tx) =>
      tx
        .select({
          ...getTableColumns(measurementReport),
          enteredByName: enteredByUser.name,
          verifiedByName: verifiedByUser.name,
        })
        .from(measurementReport)
        .leftJoin(enteredByUser, eq(enteredByUser.id, measurementReport.enteredBy))
        .leftJoin(verifiedByUser, eq(verifiedByUser.id, measurementReport.verifiedBy))
        .where(eq(measurementReport.propertyId, propertyId))
        .orderBy(desc(measurementReport.createdAt)),
    db,
  );
}

export interface UpdateMeasurementQuantitiesParams {
  measurementReportId: string;
  quantities: MeasurementQuantities;
}

/**
 * Update a measurement_report's quantities. `entered_by` is reset to the
 * calling session's user on every update (data-model.md: "quantities
 * editable with attribution").
 *
 * Verified-values rule (group-F-brief.md binding decision 5, data-model.md
 * "provider ingestion never overwrites human-verified values silently"): a
 * `verified_by` value is NEVER silently overwritten by this function — it
 * either stays as-is (report was never verified) or is explicitly CLEARED
 * (and audited) when quantities change on a report that WAS previously
 * verified, because leaving a stale verifier's name attached to numbers
 * nobody actually verified would misrepresent trust state. Only
 * `verifyMeasurementReport` below ever SETS `verified_by`.
 */
export async function updateMeasurementQuantities(
  session: Session,
  params: UpdateMeasurementQuantitiesParams,
  db?: Database,
): Promise<void> {
  // Empty-patch no-op (Group F deferred minor, in-scope for group-G): a
  // `quantities` patch with no keys means "nothing to change." Without this
  // guard the code below would still unconditionally reset `entered_by` to
  // the calling user (and, on a previously-verified report, clear
  // `verified_by`) even though no quantity actually moved — misattributing
  // entry and destroying verification for a no-op call. So an empty patch
  // returns immediately: no DB write, no audit row, `entered_by`/
  // `verified_by` untouched.
  if (Object.keys(params.quantities).length === 0) {
    return;
  }
  await withCompany(
    session.companyId,
    async (tx) => {
      const [existing] = await tx
        .select()
        .from(measurementReport)
        .where(eq(measurementReport.id, params.measurementReportId))
        .limit(1);
      if (!existing) {
        throw new Error(`updateMeasurementQuantities: measurement report ${params.measurementReportId} not found`);
      }

      const wasVerified = existing.verifiedBy !== null;

      await tx
        .update(measurementReport)
        .set({
          ...quantityColumns(params.quantities),
          enteredBy: session.userId,
          ...(wasVerified ? { verifiedBy: null } : {}),
        })
        .where(eq(measurementReport.id, params.measurementReportId));

      await writeAudit(tx, {
        companyId: session.companyId,
        entityType: "measurement_report",
        entityId: params.measurementReportId,
        action: wasVerified ? "quantities_updated_verification_cleared" : "quantities_updated",
        actorUserId: session.userId,
        previousValue: existing,
        newValue: params.quantities,
      });
    },
    db,
  );
}

/** Explicitly mark a measurement_report's current quantities as human-verified. */
export async function verifyMeasurementReport(
  session: Session,
  measurementReportId: string,
  db?: Database,
): Promise<void> {
  await withCompany(
    session.companyId,
    async (tx) => {
      // Polish audit M7: measurement verification is money-provenance
      // ("who verified these numbers, and did anyone verify them before?")
      // — record the previous verifier instead of silently replacing them.
      // FOR UPDATE (fix round 1, review finding 8): lock so the recorded
      // previous verifier is the one this write actually replaces.
      const [existing] = await tx
        .select({ verifiedBy: measurementReport.verifiedBy })
        .from(measurementReport)
        .where(eq(measurementReport.id, measurementReportId))
        .limit(1)
        .for("update");
      if (!existing) {
        throw new Error(`verifyMeasurementReport: measurement report ${measurementReportId} not found`);
      }

      const result = await tx
        .update(measurementReport)
        .set({ verifiedBy: session.userId })
        .where(eq(measurementReport.id, measurementReportId))
        .returning({ id: measurementReport.id });
      if (result.length === 0) {
        throw new Error(`verifyMeasurementReport: measurement report ${measurementReportId} not found`);
      }

      await writeAudit(tx, {
        companyId: session.companyId,
        entityType: "measurement_report",
        entityId: measurementReportId,
        action: "verified",
        actorUserId: session.userId,
        previousValue: { verifiedBy: existing.verifiedBy },
        newValue: { verifiedBy: session.userId },
      });
    },
    db,
  );
}
