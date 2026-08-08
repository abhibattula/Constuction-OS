// SERVER-ONLY MODULE: writes to the database via withCompany. Under plain
// Vitest/Node the `server-only` specifier is aliased to an empty stub —
// see vitest.config.ts.
import "server-only";

import { and, eq, inArray, ne } from "drizzle-orm";
import type { Database, DatabaseTransaction } from "@/db";
import { withCompany } from "@/db";
import { recordDispositionInTx } from "@/modules/ai/events";
import { estimateLine } from "@/db/schema/estimate";
import { priceBookItem } from "@/db/schema/pricebook";
import type { Session } from "@/lib/auth";
import { writeAudit } from "@/modules/audit";
import { recomputeEstimateTotalsInTx } from "./totals";
import {
  assertEditable,
  requireEstimate,
  updateLineInTx,
  type EstimateLinePatch,
  type LineMutationResult,
} from "./index";

/**
 * Disposition engine (T039, group-H-brief.md binding decision 4): the
 * domain functions the review UI (T038) calls for every line action, plus
 * `getProposalReadiness` (FR-008), which the next group's proposal
 * generation consumes. Every mutation here updates BOTH
 * `estimate_line.review_state` AND the line's linked `ai_event.disposition`
 * (when it has one) in ONE transaction — never two separate top-level
 * transactions — so the two can never observably diverge, even under a
 * crash between writes. A line's disposition is meaningless without a
 * matching audit row, so every path here writes one too.
 *
 * ai_event granularity note: one `ai_event` row is written per DRAFT RUN
 * (src/jobs/estimate-draft.ts), covering every line that run proposed —
 * `ai_event.disposition` is a single column on that shared row, so when a
 * batch's lines end up with DIFFERENT final dispositions (one accepted,
 * one rejected, ...), the shared event's `disposition` reflects whichever
 * line was actioned MOST RECENTLY (last-write-wins across the batch). This
 * is the data model's existing shape (data-model.md: "every mutation
 * updates `review_state` AND the linked `ai_event.disposition`") — not a
 * gap introduced here; the authoritative per-line record is always
 * `estimate_line.review_state`.
 */

async function requireEditableLine(
  tx: DatabaseTransaction,
  session: Session,
  estimateLineId: string,
): Promise<typeof estimateLine.$inferSelect> {
  const [line] = await tx.select().from(estimateLine).where(eq(estimateLine.id, estimateLineId)).limit(1);
  if (!line) {
    throw new Error(`Estimate line ${estimateLineId} not found`);
  }
  const estRow = await requireEstimate(tx, session, line.estimateId);
  assertEditable(estRow.status, line.estimateId);
  return line;
}

async function setLineReviewState(
  tx: DatabaseTransaction,
  session: Session,
  line: typeof estimateLine.$inferSelect,
  reviewState: "accepted" | "rejected",
  auditAction: "line_accepted" | "line_rejected",
): Promise<void> {
  await tx
    .update(estimateLine)
    .set({ reviewState, updatedBy: session.userId })
    .where(eq(estimateLine.id, line.id));

  if (line.aiEventId) {
    await recordDispositionInTx(tx, session, line.aiEventId, reviewState);
  }

  await writeAudit(tx, {
    companyId: session.companyId,
    entityType: "estimate_line",
    entityId: line.id,
    action: auditAction,
    actorUserId: session.userId,
    previousValue: { reviewState: line.reviewState },
    newValue: { reviewState },
  });
}

export interface AcceptLineParams {
  estimateLineId: string;
}

/** Accept a line: `review_state -> accepted`, `ai_event.disposition -> accepted` (when AI-drafted). */
export async function acceptLine(session: Session, params: AcceptLineParams, db?: Database): Promise<LineMutationResult> {
  return withCompany(
    session.companyId,
    async (tx) => {
      const line = await requireEditableLine(tx, session, params.estimateLineId);
      await setLineReviewState(tx, session, line, "accepted", "line_accepted");
      const totals = await recomputeEstimateTotalsInTx(tx, line.estimateId);
      return { totals };
    },
    db,
  );
}

export interface RejectLineParams {
  estimateLineId: string;
}

/**
 * Reject a line: `review_state -> rejected` (SOFT — the row is never
 * deleted; totals.ts's `recomputeEstimateTotalsInTx` excludes
 * `rejected` lines from every total, and the builder/review UI renders
 * them struck-through), `ai_event.disposition -> rejected` (when
 * AI-drafted).
 */
export async function rejectLine(session: Session, params: RejectLineParams, db?: Database): Promise<LineMutationResult> {
  return withCompany(
    session.companyId,
    async (tx) => {
      const line = await requireEditableLine(tx, session, params.estimateLineId);
      await setLineReviewState(tx, session, line, "rejected", "line_rejected");
      const totals = await recomputeEstimateTotalsInTx(tx, line.estimateId);
      return { totals };
    },
    db,
  );
}

export interface EditLineParams {
  estimateLineId: string;
  /** Inline quantity/price (or any other field) edit — `reviewState` is NOT accepted here: `editLine` always forces `edited`, never lets a caller pick a different outcome via the patch. */
  patch: Omit<EstimateLinePatch, "reviewState">;
}

/**
 * Edit a line's fields (quantity/price/etc.): wraps
 * `src/modules/estimate/index.ts`'s `updateLineInTx` (the SAME
 * validation/patch logic `updateLine` uses) for the field write, forcing
 * `review_state -> edited` regardless of what the patch itself contains,
 * and — in the SAME transaction — records `ai_event.disposition -> edited`
 * when the line has one. `updateLine` itself is not reused directly here
 * (it opens its own top-level transaction) precisely because the
 * ai_event write must be atomic with the field write.
 */
export async function editLine(session: Session, params: EditLineParams, db?: Database): Promise<LineMutationResult> {
  return withCompany(
    session.companyId,
    async (tx) => {
      const { existing, totals } = await updateLineInTx(tx, session, {
        estimateLineId: params.estimateLineId,
        patch: { ...params.patch, reviewState: "edited" },
      });

      if (existing.aiEventId) {
        await recordDispositionInTx(tx, session, existing.aiEventId, "edited");
      }

      return { totals };
    },
    db,
  );
}

export interface AcceptAllHighConfidenceParams {
  estimateId: string;
}

export interface AcceptAllHighConfidenceResult extends LineMutationResult {
  acceptedLineIds: string[];
}

/**
 * Bulk "Accept all high-confidence" (T038): every line on `estimateId`
 * with `review_state = 'unreviewed'` AND `confidence = 'high'` -> accepted,
 * each with its own `ai_event.disposition` update and audit row, all in
 * ONE transaction. A no-op (empty result, no error) when there are no
 * matching lines.
 */
export async function acceptAllHighConfidence(
  session: Session,
  params: AcceptAllHighConfidenceParams,
  db?: Database,
): Promise<AcceptAllHighConfidenceResult> {
  return withCompany(
    session.companyId,
    async (tx) => {
      const estRow = await requireEstimate(tx, session, params.estimateId);
      assertEditable(estRow.status, params.estimateId);

      const candidates = await tx
        .select()
        .from(estimateLine)
        .where(
          and(
            eq(estimateLine.estimateId, params.estimateId),
            eq(estimateLine.reviewState, "unreviewed"),
            eq(estimateLine.confidence, "high"),
          ),
        );

      for (const line of candidates) {
        await setLineReviewState(tx, session, line, "accepted", "line_accepted");
      }

      const totals = await recomputeEstimateTotalsInTx(tx, params.estimateId);
      return { acceptedLineIds: candidates.map((line) => line.id), totals };
    },
    db,
  );
}

// --- FR-008 readiness --------------------------------------------------------------

export type ProposalBlockerReason = "unreviewed" | "baseline" | "rejected_pending";

export interface ProposalBlocker {
  lineId: string;
  reason: ProposalBlockerReason;
}

export interface ProposalReadiness {
  ready: boolean;
  blockers: ProposalBlocker[];
}

const BASELINE_OR_PRICE_BOOK_SOURCE = /^(baseline|price_book):(.+)$/;

/**
 * FR-008: "The system MUST label any line priced from non-company data as
 * industry baseline and require human review before that line can appear
 * in a proposal." data-model.md is explicit that BOTH conditions block,
 * independently: a line with `source like 'baseline%'` OR
 * `review_state = 'unreviewed'` (when AI-drafted). Implemented as:
 *
 *   - `reason: 'unreviewed'` — any line still `review_state = 'unreviewed'`
 *     (only ever true for AI-drafted lines — see estimate_line's DB
 *     default of `accepted` for manual lines).
 *   - `reason: 'baseline'` — a line sourced `baseline:<id>` (the DB check
 *     constraint's literal prefix), OR sourced `price_book:<id>` where that
 *     price_book_item's `baseline_labeled` is true (the estimate-draft
 *     pipeline writes `price_book:<id>` per binding decision 2 — this is
 *     what actually makes an AI-drafted line industry-baseline-sourced in
 *     practice today). Applies REGARDLESS of `review_state` — an accepted
 *     or edited line sourced from an un-replaced baseline catalog row still
 *     blocks, matching price_book_item.ts's "require review before
 *     proposal" (review of the CATALOG row, not just the line, is what
 *     clears this — out of scope for this function).
 *
 * `rejected` lines are never blockers — they are already excluded from the
 * estimate's totals (totals.ts) and are not a candidate for inclusion in a
 * proposal at all, so there is nothing left to "review" about them.
 * `reason: 'rejected_pending'` is reserved in the type for the next group's
 * proposal-generation rules (e.g. a rejected line whose gap in coverage was
 * never manually filled) — this function does not produce it.
 */
export async function getProposalReadiness(
  session: Session,
  estimateId: string,
  db?: Database,
): Promise<ProposalReadiness> {
  return withCompany(
    session.companyId,
    async (tx) => {
      await requireEstimate(tx, session, estimateId);

      const lines = await tx
        .select({ id: estimateLine.id, source: estimateLine.source, reviewState: estimateLine.reviewState })
        .from(estimateLine)
        .where(and(eq(estimateLine.estimateId, estimateId), ne(estimateLine.reviewState, "rejected")));

      const referencedItemIds = new Set<string>();
      for (const line of lines) {
        const match = BASELINE_OR_PRICE_BOOK_SOURCE.exec(line.source);
        if (match) referencedItemIds.add(match[2]!);
      }

      const baselineItemIds = new Set<string>();
      if (referencedItemIds.size > 0) {
        const items = await tx
          .select({ id: priceBookItem.id })
          .from(priceBookItem)
          .where(and(inArray(priceBookItem.id, [...referencedItemIds]), eq(priceBookItem.baselineLabeled, true)));
        for (const item of items) baselineItemIds.add(item.id);
      }

      const blockers: ProposalBlocker[] = [];
      for (const line of lines) {
        if (line.reviewState === "unreviewed") {
          blockers.push({ lineId: line.id, reason: "unreviewed" });
          continue;
        }
        const match = BASELINE_OR_PRICE_BOOK_SOURCE.exec(line.source);
        if (match && (match[1] === "baseline" || baselineItemIds.has(match[2]!))) {
          blockers.push({ lineId: line.id, reason: "baseline" });
        }
      }

      return { ready: blockers.length === 0, blockers };
    },
    db,
  );
}
