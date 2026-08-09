/**
 * Import mapping pipeline (T067/T068, contracts/events.md `import/
 * batch.uploaded`: "parse; propose mapping (`claude-sonnet-5`, as
 * `ai_event`); await human review; apply"). This job only covers the FIRST
 * two of those steps — parse + propose mapping — mirroring
 * src/jobs/estimate-draft.ts's split: `runImportMapping` is the directly-
 * testable core (no Inngest `step` wrapper), `importMapping` below is the
 * thin real-event wrapper. "await human review; apply" happen as ordinary,
 * synchronous server actions once a human opens the batch (`confirmMapping`/
 * `applyImportBatch` in src/modules/import/index.ts) — there is no Inngest
 * step that "waits" on a human, same as estimate/draft.requested's review
 * step is a separate action, not a job step.
 *
 * This is the ONE place that dispatches by `import_batch.type` to the right
 * target-field set (price book vs. customers/history) — src/modules/import/
 * index.ts and customers.ts each stay ignorant of the other (see their
 * docstrings), so the dispatch has to live somewhere that imports both, and
 * jobs/* is exactly where cross-module orchestration belongs in this
 * codebase (src/modules/estimate/index.ts's docstring: "this module stays
 * decoupled from src/jobs/*").
 */
import { eq } from "drizzle-orm";
import type { Database } from "@/db";
import { withCompany } from "@/db";
import { importBatch, type ImportBatchType } from "@/db/schema/import";
import { appUser } from "@/db/schema/user";
import type { Role, Session } from "@/lib/auth";
import { captureError } from "@/lib/observability";
import { CUSTOMER_IMPORT_FIELDS } from "@/modules/import/customers";
import { PRICE_BOOK_IMPORT_FIELDS, runMapping, type ImportTargetField, type RunMappingResult } from "@/modules/import";
import { writeAudit } from "@/modules/audit";
import { inngest } from "./client";
import { DOMAIN_EVENTS } from "./events";

export interface ImportBatchUploadedData {
  companyId: string;
  batchId: string;
  requestedBy: { userId: string; role: Role };
}

/** `history` (data-model.md) reuses the customers/history field set — see src/modules/import/customers.ts's docstring for why. */
function targetFieldsForType(type: ImportBatchType): ImportTargetField[] {
  if (type === "price_book") return PRICE_BOOK_IMPORT_FIELDS;
  return CUSTOMER_IMPORT_FIELDS;
}

export type RunImportMappingResult = RunMappingResult | { status: "skipped-not-found" };

/**
 * Core pipeline logic (directly testable). Never throws: an invalid/missing
 * requester or batch resolves to `skipped-not-found` (no trustworthy
 * identity/record to mutate against — same posture
 * src/jobs/estimate-draft.ts's `runEstimateDraft` takes); every other
 * failure is handled inside `runMapping` itself (marks the batch `failed`
 * with a human-readable reason).
 */
export async function runImportMapping(data: ImportBatchUploadedData, db?: Database): Promise<RunImportMappingResult> {
  let session: Session;
  try {
    const userRow = await withCompany(
      data.companyId,
      async (tx) => {
        const [row] = await tx
          .select({ id: appUser.id, role: appUser.role })
          .from(appUser)
          .where(eq(appUser.id, data.requestedBy.userId))
          .limit(1);
        return row ?? null;
      },
      db,
    );
    if (!userRow) return { status: "skipped-not-found" };
    session = { userId: userRow.id, companyId: data.companyId, role: userRow.role };
  } catch (error) {
    captureError(error, { ...data, stage: "import-mapping-context" });
    return { status: "skipped-not-found" };
  }

  const batch = await withCompany(
    session.companyId,
    async (tx) => {
      const [row] = await tx.select().from(importBatch).where(eq(importBatch.id, data.batchId)).limit(1);
      return row ?? null;
    },
    db,
  );
  if (!batch) {
    return { status: "skipped-not-found" };
  }

  return runMapping({ session, batchId: data.batchId, targetFields: targetFieldsForType(batch.type), db });
}

/**
 * "Upload" trigger: `createImportBatch` (already committed by the caller)
 * THEN enqueue `import/batch.uploaded` — same "an enqueue failure must
 * never leave the record silently stuck" discipline as
 * src/jobs/estimate-draft.ts's `requestAndEnqueueEstimateDraft` (Finding
 * 1a): a send failure here marks the batch `failed` immediately rather than
 * leaving it stuck `uploaded` forever with no visible next step.
 */
export async function requestAndEnqueueImportMapping(session: Session, batchId: string, db?: Database): Promise<void> {
  try {
    await inngest.send({
      name: DOMAIN_EVENTS.import.batchUploaded,
      data: { companyId: session.companyId, batchId, requestedBy: { userId: session.userId, role: session.role } },
    });
  } catch (error) {
    captureError(error, { companyId: session.companyId, batchId, stage: "import-mapping-enqueue" });
    await withCompany(
      session.companyId,
      async (tx) => {
        await tx
          .update(importBatch)
          .set({ status: "failed", error: "Could not start mapping (the background job could not be queued) — try again." })
          .where(eq(importBatch.id, batchId));
        await writeAudit(tx, {
          companyId: session.companyId,
          entityType: "import_batch",
          entityId: batchId,
          action: "failed",
          actorUserId: session.userId,
          newValue: { error: "enqueue_failed" },
        });
      },
      db,
    );
  }
}

/** Real event wiring (registered in src/app/api/inngest/route.ts). */
export const importMapping = inngest.createFunction(
  { id: "import-mapping", triggers: [{ event: DOMAIN_EVENTS.import.batchUploaded }] },
  async ({ event, logger }) => {
    const result = await runImportMapping(event.data as ImportBatchUploadedData);
    logger.info("import-mapping: done", { batchId: (event.data as ImportBatchUploadedData).batchId, ...result });
    return result;
  },
);
