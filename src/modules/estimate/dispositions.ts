// SERVER-ONLY MODULE: writes to the database via withCompany. Under plain
// Vitest/Node the `server-only` specifier is aliased to an empty stub —
// see vitest.config.ts.
import "server-only";

import { and, eq, inArray, ne } from "drizzle-orm";
import type { Database, DatabaseTransaction } from "@/db";
import { withCompany } from "@/db";
import { recordDispositionInTx } from "@/modules/ai/events";
import { conditionModifier, estimateLineModifier } from "@/db/schema/conditions";
import { estimateLine } from "@/db/schema/estimate";
import { assemblyItem, priceBookItem } from "@/db/schema/pricebook";
import type { Session } from "@/lib/auth";
import { writeAudit } from "@/modules/audit";
import { recomputeEstimateTotalsInTx } from "./totals";
import {
  assertEditable,
  EstimateDomainError,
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

/**
 * `EstimateDomainError` (not a plain `Error`, per Finding 5, group-H
 * fix-round-1) so the review UI's existing `catch (err instanceof
 * EstimateDomainError)` redirect handles a legitimate race cleanly (a line
 * a concurrent re-draft already deleted — src/jobs/estimate-draft.ts only
 * ever deletes `unreviewed` AI lines, exactly the ones a person might be
 * mid-click on) instead of surfacing an uncaught 500. `code: "not_found"`
 * matches every other "this id doesn't resolve to something you can act
 * on" case in this domain (see estimate/index.ts's `requireEstimate`).
 */
async function requireEditableLine(
  tx: DatabaseTransaction,
  session: Session,
  estimateLineId: string,
): Promise<typeof estimateLine.$inferSelect> {
  const [line] = await tx.select().from(estimateLine).where(eq(estimateLine.id, estimateLineId)).limit(1);
  if (!line) {
    throw new EstimateDomainError(`Estimate line ${estimateLineId} not found`, "not_found");
  }
  // Polish audit I1: FOR UPDATE — a disposition mutates estimate_line rows,
  // so it must hold the estimate row lock to serialise against a
  // concurrent approve (same rule as every line writer in index.ts).
  const estRow = await requireEstimate(tx, session, line.estimateId, { forUpdate: true });
  assertEditable(estRow.status, line.estimateId);
  return line;
}

/**
 * Returns `false` (Finding 5) when the UPDATE affected zero rows — the
 * narrower half of the same race `requireEditableLine` guards against: the
 * line existed at SELECT time but a concurrent transaction (most plausibly
 * the same re-draft-replace above) deleted it before THIS statement ran.
 * Bails without writing an `ai_event` disposition or an audit row for a
 * line that, by the time this runs, no longer exists — a phantom
 * disposition on a real (still-existing) `ai_event` row for a line that's
 * gone would misrepresent what was actually reviewed.
 */
/** Exported for direct testing of the affected-rows guard (Finding 5) — not part of this module's intended public surface otherwise; every real caller goes through acceptLine/rejectLine/acceptAllHighConfidence. */
export async function setLineReviewState(
  tx: DatabaseTransaction,
  session: Session,
  line: typeof estimateLine.$inferSelect,
  reviewState: "accepted" | "rejected",
  auditAction: "line_accepted" | "line_rejected",
): Promise<boolean> {
  const updated = await tx
    .update(estimateLine)
    .set({ reviewState, updatedBy: session.userId })
    .where(eq(estimateLine.id, line.id))
    .returning({ id: estimateLine.id });

  if (updated.length === 0) {
    return false;
  }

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

  return true;
}

export interface AcceptLineParams {
  estimateLineId: string;
}

/**
 * Accept a line: `review_state -> accepted`, `ai_event.disposition ->
 * accepted` (when AI-drafted). Throws `EstimateDomainError("not_found")`
 * (Finding 5) if a concurrent re-draft deleted this line between the
 * lookup and the write — the review UI's existing error-redirect handles
 * it ("this line was replaced by a newer AI draft").
 */
export async function acceptLine(session: Session, params: AcceptLineParams, db?: Database): Promise<LineMutationResult> {
  return withCompany(
    session.companyId,
    async (tx) => {
      const line = await requireEditableLine(tx, session, params.estimateLineId);
      const applied = await setLineReviewState(tx, session, line, "accepted", "line_accepted");
      if (!applied) {
        throw new EstimateDomainError(
          `Estimate line ${params.estimateLineId} was replaced by a newer AI draft.`,
          "not_found",
        );
      }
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
 * AI-drafted). Throws `EstimateDomainError("not_found")` (Finding 5) on
 * the same concurrent-re-draft race `acceptLine` guards against.
 */
export async function rejectLine(session: Session, params: RejectLineParams, db?: Database): Promise<LineMutationResult> {
  return withCompany(
    session.companyId,
    async (tx) => {
      const line = await requireEditableLine(tx, session, params.estimateLineId);
      const applied = await setLineReviewState(tx, session, line, "rejected", "line_rejected");
      if (!applied) {
        throw new EstimateDomainError(
          `Estimate line ${params.estimateLineId} was replaced by a newer AI draft.`,
          "not_found",
        );
      }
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
      // `updateLineInTx` itself records the `edited` ai_event disposition
      // for AI-drafted lines now (polish audit I6 — so the BUILDER's own
      // edit path is covered too, not just this review-screen path); no
      // second recordDispositionInTx call here.
      const { totals, unitCostChange } = await updateLineInTx(tx, session, {
        estimateLineId: params.estimateLineId,
        patch: { ...params.patch, reviewState: "edited" },
      });

      // THREADED THROUGH, not dropped (review R-2). This is the AI review
      // screen — the likeliest place in the whole product for a quantity to
      // get nudged — so it is the surface where a unit price that moved
      // underneath the estimator matters MOST. Discarding it here left the
      // one path that can surface the movement unable to.
      return { totals, ...(unitCostChange ? { unitCostChange } : {}) };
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
 * matching lines. A candidate that vanishes between the SELECT and its own
 * UPDATE (the same race `acceptLine`/`rejectLine` guard against, Finding
 * 5) is silently excluded from `acceptedLineIds` rather than failing the
 * whole batch — a best-effort bulk action skipping one stale row is more
 * useful than aborting every other line in it.
 */
export async function acceptAllHighConfidence(
  session: Session,
  params: AcceptAllHighConfidenceParams,
  db?: Database,
): Promise<AcceptAllHighConfidenceResult> {
  return withCompany(
    session.companyId,
    async (tx) => {
      const estRow = await requireEstimate(tx, session, params.estimateId, { forUpdate: true });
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

      const acceptedLineIds: string[] = [];
      for (const line of candidates) {
        const applied = await setLineReviewState(tx, session, line, "accepted", "line_accepted");
        if (applied) acceptedLineIds.push(line.id);
      }

      const totals = await recomputeEstimateTotalsInTx(tx, params.estimateId);
      return { acceptedLineIds, totals };
    },
    db,
  );
}

// --- FR-008 readiness --------------------------------------------------------------

/**
 * `baseline_modifier` (T040, FR-010) is the CONDITION-side twin of
 * `baseline`. A line can be priced from the contractor's own catalog row and
 * still carry an industry-baseline steep-slope multiplier — the price came
 * partly from us, and constitution VI does not care which half.
 *
 * It is its own reason rather than folded into `baseline` because the fix is
 * different: `baseline` clears when a human types their own COST, and this
 * clears when they type their own FACTOR. Telling an estimator "review the
 * price" when what blocks them is a condition band would send them to the
 * wrong settings page.
 */
export type ProposalBlockerReason = "unreviewed" | "baseline" | "baseline_modifier" | "rejected_pending";

export interface ProposalBlocker {
  lineId: string;
  reason: ProposalBlockerReason;
}

export interface ProposalReadiness {
  ready: boolean;
  blockers: ProposalBlocker[];
}

const SOURCE_PATTERN = /^(baseline|price_book|assembly):(.+)$/;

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
 *   - `reason: 'baseline'` — resolved through the line's UNDERLYING
 *     price_book_item, regardless of which of the three id-bearing source
 *     prefixes points at it (Finding 3, group-H fix-round-1 — the earlier
 *     version only ever resolved `baseline:<id>`/`price_book:<id>`, so a
 *     baseline-labeled item that entered an estimate via `insertAssembly`
 *     — source `assembly:<assemblyId>`, referencing the ASSEMBLY, not the
 *     item — was invisible to this check entirely):
 *       - `baseline:<id>` — the DB check constraint's literal prefix,
 *         unconditionally baseline;
 *       - `price_book:<id>` — baseline iff that price_book_item's
 *         `baseline_labeled` is true (what the estimate-draft pipeline
 *         writes per binding decision 2);
 *       - `assembly:<assemblyId>` — baseline iff ANY price_book_item
 *         belonging to that assembly is `baseline_labeled`. This is a
 *         deliberate over-approximation for a mixed assembly (some
 *         baseline items, some not): `assembly:<id>` alone cannot identify
 *         WHICH of the assembly's items a given line represents (the
 *         schema has no line-level item reference for this source form),
 *         and for an FR-008 safety gate, over-blocking (a human double-
 *         checks a line that turns out fine) is the correct failure
 *         direction — under-blocking (a baseline-priced line silently
 *         reaching a proposal) is the one the constitution forbids.
 *     Applies REGARDLESS of `review_state` — an accepted or edited line
 *     sourced from an un-replaced baseline catalog row still blocks
 *     (review of the CATALOG row, not just the line, is what clears this —
 *     out of scope for this function).
 *
 * `rejected` lines are never blockers — they are already excluded from the
 * estimate's totals (totals.ts) and are not a candidate for inclusion in a
 * proposal at all, so there is nothing left to "review" about them.
 * `reason: 'rejected_pending'` is reserved in the type for the next group's
 * proposal-generation rules (e.g. a rejected line whose gap in coverage was
 * never manually filled) — this function does not produce it.
 */
/**
 * Core of `getProposalReadiness`, on an ALREADY-OPEN transaction (mirrors
 * totals.ts's `recomputeEstimateTotals`/`InTx` split) — so
 * src/modules/proposal/index.ts's `createProposal` can check the FR-008
 * gate atomically, in the SAME transaction as the supersede+insert it
 * guards, rather than as a separate pre-check subject to a TOCTOU race.
 */
export async function getProposalReadinessInTx(
  tx: DatabaseTransaction,
  session: Session,
  estimateId: string,
): Promise<ProposalReadiness> {
  await requireEstimate(tx, session, estimateId);

  const lines = await tx
    .select({ id: estimateLine.id, source: estimateLine.source, reviewState: estimateLine.reviewState })
    .from(estimateLine)
    .where(and(eq(estimateLine.estimateId, estimateId), ne(estimateLine.reviewState, "rejected")));

  const directItemIds = new Set<string>(); // ids referenced via price_book:<id> or baseline:<id>
  const assemblyIds = new Set<string>(); // ids referenced via assembly:<id>
  for (const line of lines) {
    const match = SOURCE_PATTERN.exec(line.source);
    if (!match) continue;
    const [, prefix, id] = match;
    if (prefix === "assembly") assemblyIds.add(id!);
    else directItemIds.add(id!);
  }

  // NO `deleted_at` FILTER, DELIBERATELY — verified and ruled on while
  // fixing `docs/known-limitations.md` 7.17, which reported the missing
  // filter as part of that defect. It is not. `estimate_line` SNAPSHOTS its
  // `unit_cost_cents` from the catalog row at insert time, so soft-deleting
  // the catalog row changes nothing about the number sitting on the line:
  // it is still the industry-baseline figure, and constitution VI forbids
  // putting it in front of a homeowner over the contractor's name. Adding
  // the filter would turn "Delete item" into a one-click bypass of the
  // FR-008 gate that leaves the baseline PRICE on the proposal — precisely
  // the under-blocking this function's docstring names as the failure
  // direction the constitution forbids. What clears the gate is supplying
  // your own number (`updatePriceBookItem` / the CSV importer now clear
  // `baseline_labeled` when you do); deleting the row is not supplying one.
  const baselineItemIds = new Set<string>();
  if (directItemIds.size > 0) {
    const items = await tx
      .select({ id: priceBookItem.id })
      .from(priceBookItem)
      .where(and(inArray(priceBookItem.id, [...directItemIds]), eq(priceBookItem.baselineLabeled, true)));
    for (const item of items) baselineItemIds.add(item.id);
  }

  // Assembly -> "does ANY of its items resolve to a baseline_labeled
  // price_book_item" (see the over-approximation note above). Unfiltered on
  // `deleted_at` for the same reason as the direct lookup: an
  // `assembly:<id>` line inserted BEFORE the item was deleted can still be
  // carrying that item's baseline price, and the source form cannot say
  // which item a given line came from.
  const baselineAssemblyIds = new Set<string>();
  if (assemblyIds.size > 0) {
    const rows = await tx
      .select({ assemblyId: assemblyItem.assemblyId })
      .from(assemblyItem)
      .innerJoin(priceBookItem, eq(priceBookItem.id, assemblyItem.priceBookItemId))
      .where(and(inArray(assemblyItem.assemblyId, [...assemblyIds]), eq(priceBookItem.baselineLabeled, true)));
    for (const row of rows) baselineAssemblyIds.add(row.assemblyId);
  }

  // T040 — the condition side of the same gate (FR-010).
  //
  // RESOLVED THROUGH THE CATALOG ROW, exactly as the price side is. The
  // snapshot on the line carries `baseline_labeled` frozen at pricing time,
  // and reading only that would make the block permanent: a contractor who
  // retuned their steep band would still be refused on every estimate priced
  // before they did. `updateConditionModifier` clears the flag on a factor
  // edit (its analogue of `updatePriceBookItem` clearing on a reprice), and
  // this reads the CURRENT flag so that edit clears the block for existing
  // lines too — the same behaviour, and the same escape hatch, a baseline
  // price already has.
  //
  // FALLBACK TO THE SNAPSHOT when `condition_modifier_id` is NULL: the
  // catalog row is gone, and a deleted band cannot be un-labelled. The
  // snapshot is then the only surviving statement about whose number priced
  // this line, and it still says ours.
  const lineIds = lines.map((line) => line.id);
  const baselineModifierLineIds = new Set<string>();
  if (lineIds.length > 0) {
    const rows = await tx
      .select({
        estimateLineId: estimateLineModifier.estimateLineId,
        snapshotBaseline: estimateLineModifier.baselineLabeled,
        catalogBaseline: conditionModifier.baselineLabeled,
      })
      .from(estimateLineModifier)
      .leftJoin(conditionModifier, eq(conditionModifier.id, estimateLineModifier.conditionModifierId))
      .where(inArray(estimateLineModifier.estimateLineId, lineIds));
    for (const row of rows) {
      if (row.catalogBaseline ?? row.snapshotBaseline) {
        baselineModifierLineIds.add(row.estimateLineId);
      }
    }
  }

  const blockers: ProposalBlocker[] = [];
  for (const line of lines) {
    if (line.reviewState === "unreviewed") {
      blockers.push({ lineId: line.id, reason: "unreviewed" });
      continue;
    }
    const match = SOURCE_PATTERN.exec(line.source);
    if (match) {
      const [, prefix, id] = match;
      const isBaseline =
        prefix === "baseline" ||
        (prefix === "price_book" && baselineItemIds.has(id!)) ||
        (prefix === "assembly" && baselineAssemblyIds.has(id!));
      if (isBaseline) {
        blockers.push({ lineId: line.id, reason: "baseline" });
      }
    }
    // BOTH can block the same line, and both are reported. A line priced
    // from a baseline catalog row AND carrying a baseline band needs two
    // different things done to it, and naming only one would send the
    // estimator round the loop twice.
    if (baselineModifierLineIds.has(line.id)) {
      blockers.push({ lineId: line.id, reason: "baseline_modifier" });
    }
  }

  return { ready: blockers.length === 0, blockers };
}

/** `getProposalReadinessInTx`, opening its own tenant-scoped transaction — the shape the review UI (T038) and every other non-atomic caller need. */
export async function getProposalReadiness(
  session: Session,
  estimateId: string,
  db?: Database,
): Promise<ProposalReadiness> {
  return withCompany(session.companyId, (tx) => getProposalReadinessInTx(tx, session, estimateId), db);
}
