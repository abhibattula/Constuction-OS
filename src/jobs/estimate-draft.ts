/**
 * AI drafting pipeline (T037, group-H-brief.md binding decision 2):
 * triggered by `estimate/draft.requested` (src/jobs/events.ts). Constitution
 * II end to end — `ai_event` is written before the model is ever called
 * (inside `aiCall`, via src/modules/ai/draft-estimate.ts), the model NEVER
 * prices anything (every price is looked up and computed here, server-side,
 * from the company's own price book), and the estimate stays fully
 * manually-editable throughout (FR-009) — nothing here locks the estimate;
 * it only ever writes `unreviewed` lines a human must act on.
 *
 * `runEstimateDraft` is the directly-testable core (mirrors
 * src/jobs/geocode.ts's `runGeocodeProperty` pattern) — no Inngest `step`
 * wrapper, so a plain unit test (against pglite, the SDK/gateway mocked)
 * can drive it end to end. `estimateDraft` below is the thin Inngest
 * function wrapper real event delivery uses.
 */
import { and, eq, inArray, isNull } from "drizzle-orm";
import type { Database, DatabaseTransaction } from "@/db";
import { withCompany } from "@/db";
import { company } from "@/db/schema/company";
import { estimate, estimateLine, type EstimateDraftStatus } from "@/db/schema/estimate";
import { measurementReport } from "@/db/schema/measurement";
import { assembly, assemblyItem, priceBookItem } from "@/db/schema/pricebook";
import { appUser } from "@/db/schema/user";
import type { Role, Session } from "@/lib/auth";
import { captureError } from "@/lib/observability";
import { AiUnavailableError } from "@/modules/ai/client";
import { draftEstimateLines, type DraftEstimateLinesResult } from "@/modules/ai/draft-estimate";
import type { EstimateDraftAssembly, EstimateDraftCatalogItem, EstimateDraftMeasurement } from "@/modules/ai/prompts/estimate";
import { writeAudit } from "@/modules/audit";
import { assertAccessible, nextPosition } from "@/modules/estimate";
import { recomputeEstimateTotalsInTx } from "@/modules/estimate/totals";
import { notify } from "@/modules/notifications";
import { buildFormulaValues, evaluateFormula, FormulaError } from "@/modules/pricebook/formula";
import { inngest } from "./client";
import { DOMAIN_EVENTS } from "./events";

export interface EstimateDraftRequestedData {
  companyId: string;
  estimateId: string;
  requestedBy: { userId: string; role: Role };
}

/** Quantity may not exceed this multiple of the matching assembly's formula-derived value before confidence is forced down (group-H-brief.md binding decision 2d). */
const QUANTITY_CLAMP_MULTIPLE = 10;

export type DroppedLineReason = "unknown_item" | "invalid_quantity";

export interface DroppedLine {
  priceBookItemId: string;
  reason: DroppedLineReason;
}

export interface RunEstimateDraftResult {
  status: "ready" | "failed" | "skipped-not-found";
  insertedLineIds?: string[];
  droppedItems?: DroppedLine[];
  clampedLineCount?: number;
  error?: string;
}

async function setDraftStatus(
  tx: DatabaseTransaction,
  estimateId: string,
  draftStatus: EstimateDraftStatus,
  draftError: string | null,
): Promise<void> {
  await tx.update(estimate).set({ draftStatus, draftError }).where(eq(estimate.id, estimateId));
}

/** Best-effort "mark failed" that never throws — used from top-level catch blocks where the primary error is what actually matters. */
async function markFailedBestEffort(
  companyId: string,
  estimateId: string,
  message: string,
  db: Database | undefined,
): Promise<void> {
  try {
    await withCompany(companyId, (tx) => setDraftStatus(tx, estimateId, "failed", message), db);
  } catch (error) {
    captureError(error, { companyId, estimateId, stage: "estimate-draft-mark-failed" });
  }
}

async function notifyBestEffort(
  session: Session,
  estimateId: string,
  kind: string,
  title: string,
  body: string,
  db: Database | undefined,
): Promise<void> {
  try {
    await notify(session, {
      companyId: session.companyId,
      userId: session.userId,
      kind,
      title,
      body,
      href: `/estimates/${estimateId}/review`,
    }, db);
  } catch (error) {
    captureError(error, { companyId: session.companyId, estimateId, stage: "estimate-draft-notify" });
  }
}

interface LoadedContext {
  session: Session;
  jobType: "replacement" | "repair";
  measurement: EstimateDraftMeasurement;
  catalog: EstimateDraftCatalogItem[];
  assemblies: EstimateDraftAssembly[];
  /** price_book_item_id -> quantity_formula, for the quantity-sanity clamp (binding decision 2d): first matching assembly item wins. */
  formulaByItemId: Map<string, string>;
  companyDefaultMarkupBps: number;
}

type ContextResult =
  | { kind: "not_found" }
  | { kind: "invalid_user" }
  | { kind: "invalid_state"; message: string }
  | { kind: "ok"; context: LoadedContext };

/** Step a (mark drafting) + step b (reconstruct/validate identity, load context) — group-H-brief.md binding decision 2. */
async function loadContextAndMarkDrafting(
  data: EstimateDraftRequestedData,
  db: Database | undefined,
): Promise<ContextResult> {
  return withCompany(
    data.companyId,
    async (tx) => {
      const [estimateRow] = await tx.select().from(estimate).where(eq(estimate.id, data.estimateId)).limit(1);
      if (!estimateRow) {
        return { kind: "not_found" };
      }

      // Constitution: the pipeline runs under the REQUESTER's identity —
      // never trust the event payload's role, re-derive it from the DB.
      const [userRow] = await tx
        .select({ id: appUser.id, role: appUser.role })
        .from(appUser)
        .where(eq(appUser.id, data.requestedBy.userId))
        .limit(1);
      if (!userRow) {
        await setDraftStatus(
          tx,
          data.estimateId,
          "failed",
          "The requesting user no longer exists or is not part of this company.",
        );
        return { kind: "invalid_user" };
      }
      const session: Session = { userId: userRow.id, companyId: data.companyId, role: userRow.role };

      // Re-validate access with the SAME rule requestAiDraft's
      // `requireEstimate` gate already enforced at enqueue time (defense in
      // depth against ownership/role changes in the window between enqueue
      // and processing — e.g. the requester was demoted or reassigned).
      // `not_found` here is deliberately indistinguishable from a
      // genuinely-missing estimate, same as everywhere else this module's
      // access gate applies.
      assertAccessible(session, estimateRow);

      // Defensive re-check: eligibility could have changed between enqueue
      // and processing (e.g. the estimate got approved by someone else in
      // the meantime).
      if (estimateRow.jobType !== "replacement") {
        const message = `This estimate is a ${estimateRow.jobType} job — AI drafting is only available for replacement jobs (FR-007).`;
        await setDraftStatus(tx, data.estimateId, "failed", message);
        return { kind: "invalid_state", message };
      }
      if (!estimateRow.measurementReportId) {
        const message = "This estimate no longer has a measurement linked.";
        await setDraftStatus(tx, data.estimateId, "failed", message);
        return { kind: "invalid_state", message };
      }
      if (estimateRow.status === "approved") {
        const message = "This estimate was approved before the AI draft could run.";
        await setDraftStatus(tx, data.estimateId, "failed", message);
        return { kind: "invalid_state", message };
      }

      const [measurementRow] = await tx
        .select()
        .from(measurementReport)
        .where(eq(measurementReport.id, estimateRow.measurementReportId))
        .limit(1);
      if (!measurementRow) {
        const message = "The linked measurement report was not found.";
        await setDraftStatus(tx, data.estimateId, "failed", message);
        return { kind: "invalid_state", message };
      }

      await setDraftStatus(tx, data.estimateId, "drafting", null);

      const [companyRow] = await tx
        .select({ defaultMarkupBps: company.defaultMarkupBps })
        .from(company)
        .where(eq(company.id, data.companyId))
        .limit(1);

      const catalogRows = await tx.select().from(priceBookItem).where(isNull(priceBookItem.deletedAt));
      const assemblyRows = await tx
        .select()
        .from(assembly)
        .where(eq(assembly.jobType, estimateRow.jobType));
      const assemblyItemRows =
        assemblyRows.length > 0
          ? await tx
              .select({ item: assemblyItem, priced: priceBookItem })
              .from(assemblyItem)
              .innerJoin(priceBookItem, eq(priceBookItem.id, assemblyItem.priceBookItemId))
              .where(
                and(
                  inArray(assemblyItem.assemblyId, assemblyRows.map((row) => row.id)),
                  isNull(priceBookItem.deletedAt),
                ),
              )
          : [];

      const measurement: EstimateDraftMeasurement = {
        total_area_sqft: measurementRow.totalAreaSqft,
        squares: measurementRow.squares,
        predominant_pitch: measurementRow.predominantPitch,
        ridge_ft: measurementRow.ridgeFt,
        hip_ft: measurementRow.hipFt,
        valley_ft: measurementRow.valleyFt,
        eave_ft: measurementRow.eaveFt,
        rake_ft: measurementRow.rakeFt,
        penetrations_count: measurementRow.penetrationsCount,
        waste_suggested_bps: measurementRow.wasteSuggestedBps,
      };

      const catalog: EstimateDraftCatalogItem[] = catalogRows.map((row) => ({
        id: row.id,
        name: row.name,
        kind: row.kind,
        unit: row.unit,
        cost: row.unitCostCents,
      }));

      const assemblies: EstimateDraftAssembly[] = assemblyRows.map((row) => ({
        id: row.id,
        name: row.name,
        jobType: row.jobType,
        items: assemblyItemRows
          .filter((ai) => ai.item.assemblyId === row.id)
          .map((ai) => ({
            priceBookItemId: ai.item.priceBookItemId,
            quantityFormula: ai.item.quantityFormula,
            note: ai.item.note,
          })),
      }));

      const formulaByItemId = new Map<string, string>();
      for (const ai of assemblyItemRows) {
        if (!formulaByItemId.has(ai.item.priceBookItemId)) {
          formulaByItemId.set(ai.item.priceBookItemId, ai.item.quantityFormula);
        }
      }

      return {
        kind: "ok",
        context: {
          session,
          jobType: estimateRow.jobType,
          measurement,
          catalog,
          assemblies,
          formulaByItemId,
          companyDefaultMarkupBps: companyRow?.defaultMarkupBps ?? 0,
        },
      };
    },
    db,
  );
}

interface PricedLine {
  priceBookItemId: string;
  description: string;
  quantity: number;
  unit: string;
  unitCostCents: number;
  markupBps: number;
  confidence: "high" | "medium" | "low";
  rationale: string;
}

/**
 * Step d (group-H-brief.md binding decision 2d) — SERVER-SIDE pricing
 * authority. The model's own output carries no price (see
 * src/modules/ai/prompts/estimate.ts); this is the ONLY place a proposed
 * line's price is ever determined, from the company's OWN, freshly-queried
 * price book. `itemById` is queried fresh here (not reused from context
 * load) specifically so an item deleted between context-load and pricing
 * is still correctly rejected as unknown.
 */
function priceProposedLines(
  lines: DraftEstimateLinesResult["lines"],
  itemById: Map<string, typeof priceBookItem.$inferSelect>,
  context: Pick<LoadedContext, "formulaByItemId" | "measurement" | "companyDefaultMarkupBps">,
): { priced: PricedLine[]; dropped: DroppedLine[]; clampedLineCount: number } {
  const priced: PricedLine[] = [];
  const dropped: DroppedLine[] = [];
  let clampedLineCount = 0;

  const formulaValues = buildFormulaValues(context.measurement);

  for (const line of lines) {
    if (!Number.isFinite(line.quantity) || line.quantity <= 0) {
      dropped.push({ priceBookItemId: line.price_book_item_id, reason: "invalid_quantity" });
      continue;
    }

    const item = itemById.get(line.price_book_item_id);
    if (!item) {
      dropped.push({ priceBookItemId: line.price_book_item_id, reason: "unknown_item" });
      continue;
    }

    let confidence = line.confidence;
    const formula = context.formulaByItemId.get(item.id);
    if (formula) {
      try {
        const formulaQuantity = evaluateFormula(formula, formulaValues);
        if (formulaQuantity > 0 && line.quantity > formulaQuantity * QUANTITY_CLAMP_MULTIPLE) {
          confidence = "low";
          clampedLineCount += 1;
        }
      } catch (error) {
        // A broken/incomplete formula for THIS estimate's measurement is
        // inconclusive for the sanity check, not a reason to drop an
        // otherwise-valid AI-proposed line — skip the clamp silently.
        if (!(error instanceof FormulaError)) {
          captureError(error, { stage: "estimate-draft-clamp", priceBookItemId: item.id });
        }
      }
    }

    priced.push({
      priceBookItemId: item.id,
      description: item.name,
      quantity: line.quantity,
      unit: item.unit,
      unitCostCents: item.unitCostCents,
      markupBps: item.defaultMarkupBps ?? context.companyDefaultMarkupBps,
      confidence,
      rationale: line.rationale,
    });
  }

  return { priced, dropped, clampedLineCount };
}

/**
 * Step e + f (group-H-brief.md binding decision 2): replace this
 * estimate's UNREVIEWED ai lines (accepted/edited/manual lines are NEVER
 * touched), insert the newly priced lines, recompute totals, mark ready,
 * notify. All in ONE transaction.
 */
async function applyPricedLines(
  session: Session,
  estimateId: string,
  aiEventId: string,
  priced: PricedLine[],
  db: Database | undefined,
): Promise<string[]> {
  return withCompany(
    session.companyId,
    async (tx) => {
      await tx
        .delete(estimateLine)
        .where(and(eq(estimateLine.estimateId, estimateId), eq(estimateLine.reviewState, "unreviewed")));

      const insertedLineIds: string[] = [];
      for (const line of priced) {
        const position = await nextPosition(tx, estimateId);
        const [inserted] = await tx
          .insert(estimateLine)
          .values({
            companyId: session.companyId,
            estimateId,
            position,
            description: line.description,
            quantity: line.quantity,
            unit: line.unit,
            unitCostCents: line.unitCostCents,
            markupBps: line.markupBps,
            confidence: line.confidence,
            source: `price_book:${line.priceBookItemId}`,
            reviewState: "unreviewed",
            aiEventId,
            updatedBy: session.userId,
          })
          .returning({ id: estimateLine.id });
        if (!inserted) {
          throw new Error("applyPricedLines: insert returned no row");
        }
        insertedLineIds.push(inserted.id);
      }

      await recomputeEstimateTotalsInTx(tx, estimateId);
      await setDraftStatus(tx, estimateId, "ready", null);

      await writeAudit(tx, {
        companyId: session.companyId,
        entityType: "estimate",
        entityId: estimateId,
        action: "ai_draft_applied",
        actorUserId: session.userId,
        newValue: { aiEventId, insertedLineIds },
      });

      await notify(tx, {
        companyId: session.companyId,
        userId: session.userId,
        kind: "estimate_draft_ready",
        title: "AI draft ready to review",
        body: `Your AI-drafted estimate lines are ready — ${insertedLineIds.length} line${insertedLineIds.length === 1 ? "" : "s"} to review.`,
        href: `/estimates/${estimateId}/review`,
      });

      return insertedLineIds;
    },
    db,
  );
}

/**
 * Core pipeline logic (testable directly — no Inngest `step` wrapper).
 * Never throws: every failure path resolves to `{status: "failed"}` after
 * marking the estimate `failed` (+ `draft_error`) and notifying the
 * requester when a valid identity is known — the estimate stays fully
 * editable manually throughout (FR-009).
 */
export async function runEstimateDraft(data: EstimateDraftRequestedData, db?: Database): Promise<RunEstimateDraftResult> {
  let contextResult: ContextResult;
  try {
    contextResult = await loadContextAndMarkDrafting(data, db);
  } catch (error) {
    captureError(error, { ...data, stage: "estimate-draft-context" });
    await markFailedBestEffort(data.companyId, data.estimateId, "Unexpected error while preparing this AI draft.", db);
    return { status: "failed" };
  }

  if (contextResult.kind === "not_found") {
    return { status: "skipped-not-found" };
  }
  if (contextResult.kind === "invalid_user") {
    // No trustworthy identity to notify (and notification.user_id has a NOT
    // NULL FK to app_user — there is nothing valid to write it against).
    return { status: "failed" };
  }
  if (contextResult.kind === "invalid_state") {
    return { status: "failed", error: contextResult.message };
  }

  const { context } = contextResult;
  const { session } = context;

  let draft: DraftEstimateLinesResult;
  try {
    draft = await draftEstimateLines({
      session,
      jobType: context.jobType,
      measurement: context.measurement,
      catalog: context.catalog,
      assemblies: context.assemblies,
      db,
    });
  } catch (error) {
    const message =
      error instanceof AiUnavailableError
        ? "AI is not configured — build this estimate manually."
        : "The AI draft could not be completed.";
    captureError(error, { ...data, stage: "estimate-draft-ai-call" });
    await markFailedBestEffort(data.companyId, data.estimateId, message, db);
    await notifyBestEffort(session, data.estimateId, "estimate_draft_failed", "AI draft failed", message, db);
    return { status: "failed", error: message };
  }

  try {
    const itemById = await withCompany(
      session.companyId,
      async (tx) => {
        const rows = await tx.select().from(priceBookItem).where(isNull(priceBookItem.deletedAt));
        return new Map(rows.map((row) => [row.id, row]));
      },
      db,
    );

    const { priced, dropped, clampedLineCount } = priceProposedLines(draft.lines, itemById, context);

    const insertedLineIds = await applyPricedLines(session, data.estimateId, draft.aiEventId, priced, db);

    return { status: "ready", insertedLineIds, droppedItems: dropped, clampedLineCount };
  } catch (error) {
    const message = "Pricing the AI-drafted lines failed unexpectedly.";
    captureError(error, { ...data, stage: "estimate-draft-pricing" });
    await markFailedBestEffort(data.companyId, data.estimateId, message, db);
    await notifyBestEffort(session, data.estimateId, "estimate_draft_failed", "AI draft failed", message, db);
    return { status: "failed", error: message };
  }
}

/** Real event wiring (registered in src/app/api/inngest/route.ts). */
export const estimateDraft = inngest.createFunction(
  { id: "estimate-draft", triggers: [{ event: DOMAIN_EVENTS.estimate.draftRequested }] },
  async ({ event, logger }) => {
    const result = await runEstimateDraft(event.data as EstimateDraftRequestedData);
    logger.info("estimate-draft: done", { estimateId: (event.data as EstimateDraftRequestedData).estimateId, ...result });
    return result;
  },
);
