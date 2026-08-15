/**
 * Export build trigger + Inngest wiring (T071, contracts/events.md
 * `export/requested`: "build bundle (CSV/JSON + media manifest); presign;
 * notify"). Mirrors src/jobs/estimate-draft.ts's split: `createExportJob`
 * (src/modules/export/index.ts) commits synchronously, THEN this enqueues
 * the event — a send failure marks the job `failed` immediately rather than
 * leaving it silently stuck `queued` (same Finding-1a discipline every
 * other enqueue-then-send trigger in this codebase follows).
 */
import { eq } from "drizzle-orm";
import type { Database } from "@/db";
import { withCompany } from "@/db";
import { exportJob } from "@/db/schema/export";
import type { Role, Session } from "@/lib/auth";
import { captureError } from "@/lib/observability";
import { createExportJob, runExportBuild } from "@/modules/export";
import { writeAudit } from "@/modules/audit";
import { inngest } from "./client";
import { DOMAIN_EVENTS } from "./events";

export interface ExportRequestedData {
  companyId: string;
  exportJobId: string;
  requestedBy: { userId: string; role: Role };
}

export interface RequestAndEnqueueExportResult {
  exportJobId: string;
}

export async function requestAndEnqueueExport(session: Session, db?: Database): Promise<RequestAndEnqueueExportResult> {
  const { exportJobId } = await createExportJob(session, db);

  try {
    await inngest.send({
      name: DOMAIN_EVENTS.export.requested,
      data: { companyId: session.companyId, exportJobId, requestedBy: { userId: session.userId, role: session.role } },
    });
  } catch (error) {
    captureError(error, { companyId: session.companyId, exportJobId, stage: "export-enqueue" });
    await withCompany(
      session.companyId,
      async (tx) => {
        await tx
          .update(exportJob)
          .set({ status: "failed", error: "Could not start the export (the background job could not be queued) — try again." })
          .where(eq(exportJob.id, exportJobId));
        await writeAudit(tx, {
          companyId: session.companyId,
          entityType: "export_job",
          entityId: exportJobId,
          action: "failed",
          actorUserId: session.userId,
          newValue: { error: "enqueue_failed" },
        });
      },
      db,
    );
  }

  return { exportJobId };
}

/** Real event wiring (registered in src/app/api/inngest/route.ts). */
export const exportBuild = inngest.createFunction(
  { id: "export-build", triggers: [{ event: DOMAIN_EVENTS.export.requested }] },
  async ({ event, logger }) => {
    const data = event.data as ExportRequestedData;
    const result = await runExportBuild({ companyId: data.companyId, exportJobId: data.exportJobId });
    logger.info("export-build: done", { exportJobId: data.exportJobId, ...result });
    return result;
  },
);
