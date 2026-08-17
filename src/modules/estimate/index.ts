// SERVER-ONLY MODULE: writes to the database via withCompany. Under plain
// Vitest/Node the `server-only` specifier is aliased to an empty stub —
// see vitest.config.ts.
import "server-only";

import { and, desc, eq, isNull, ne, sql } from "drizzle-orm";
import { z } from "zod";
import type { Database, DatabaseTransaction } from "@/db";
import { withCompany } from "@/db";
import { company } from "@/db/schema/company";
import {
  estimate,
  estimateLine,
  lineCostFromCatalogItem,
  unclassifiedLineCost,
  type EstimateDraftStatus,
  type EstimateJobType,
  type EstimateLineConfidence,
  type EstimateLineReviewState,
} from "@/db/schema/estimate";
import { measurementReport } from "@/db/schema/measurement";
import { assembly, assemblyItem, assemblyVariable, priceBookItem } from "@/db/schema/pricebook";
import { property } from "@/db/schema/property";
import { scopedToAssignments, type Session } from "@/lib/auth";
import { isChanged } from "@/lib/patch";
import { recordDispositionInTx } from "@/modules/ai/events";
import { writeAudit } from "@/modules/audit";
import { buildFormulaValues, evaluateFormula, FormulaError } from "@/modules/pricebook/formula";
import { resolveAssemblyScope, type AssemblyScope } from "@/modules/pricebook";
import { AI_DRAFT_STALE_THRESHOLD_MS, isAiDraftStale } from "./draft-staleness";
import {
  computeEstimateTotals,
  lineAmountsFromRow,
  recomputeEstimateTotalsInTx,
  type LineAmounts,
  type RecomputeEstimateTotalsResult,
} from "./totals";

/**
 * Estimate domain module (T036 binding decision 6): createEstimate,
 * per-line CRUD, assembly insert (formula-driven, from the linked
 * measurement), submitForReview, approve, newRevision, and the read helpers
 * the builder UI needs. FR-009: nothing here calls AI — the builder is
 * fully usable with zero AI configured.
 *
 * Approved-lock (data-model.md: "approved estimates lock line editing") is
 * enforced HERE, not just hidden in the UI — every line mutation checks
 * `assertEditable` before writing. Totals recompute inside the SAME
 * transaction as every mutation, via `recomputeEstimateTotalsInTx` (never a
 * separate nested transaction) — see totals.ts.
 *
 * Visibility/ownership (FR-021) is enforced HERE too, not just in the list
 * queries: EVERY per-id lookup — read (`getWithLines`) and every mutation —
 * routes through `requireEstimate`, which applies the same "owner_office
 * sees all; sales sees only what they created" rule `scopedToAssignments`
 * expresses for the list queries. See `assertAccessible`/`isAccessible`.
 */

export class EstimateDomainError extends Error {
  constructor(
    message: string,
    readonly code:
      | "not_found"
      | "locked"
      | "no_measurement_linked"
      | "already_approved"
      | "invalid_formula"
      | "empty_assembly"
      | "invalid_transition"
      | "wrong_job_type"
      | "draft_in_progress"
      /** The line is already soft-rejected ("deleted") — same code/idiom `softDeletePriceBookItem` uses for a replayed delete (polish audit M6). */
      | "soft_deleted",
  ) {
    super(message);
    this.name = "EstimateDomainError";
  }
}

/** Exported (group-H-brief.md: "estimate domain module with assertAccessible/requireEstimate pattern") so src/modules/estimate/dispositions.ts and src/jobs/estimate-draft.ts reuse the SAME lock/access rules rather than re-implementing them. */
export function assertEditable(status: string, estimateId: string): void {
  if (status === "approved") {
    throw new EstimateDomainError(
      `Estimate ${estimateId} is approved — create a new revision to edit its lines.`,
      "locked",
    );
  }
}

/**
 * Visibility/ownership scope (FR-021, same rule `scopedToAssignments`
 * applies to the list queries): `owner_office` can see/touch every estimate
 * in the company; `sales` can see/touch only estimates they created. This
 * is the single access gate for every per-id estimate lookup in this
 * module — `requireEstimate` below applies it uniformly, so there is no
 * entry point (read or mutation) that resolves an estimate by id without
 * it. A sales user who supplies another user's estimate id gets exactly
 * the same "not found" outcome as a genuinely nonexistent id — deliberately
 * indistinguishable, so this never confirms another user's estimate even
 * exists (RLS only scopes by company, not by creator, so this check is the
 * ONLY thing standing between a sales session and another rep's estimate).
 */
export function isAccessible(session: Session, estimateRow: { createdBy: string }): boolean {
  return session.role === "owner_office" || estimateRow.createdBy === session.userId;
}

export function assertAccessible(session: Session, estimateRow: typeof estimate.$inferSelect): void {
  if (!isAccessible(session, estimateRow)) {
    throw new EstimateDomainError(`Estimate ${estimateRow.id} not found`, "not_found");
  }
}

export interface RequireEstimateOptions {
  /**
   * Take a `FOR UPDATE` row lock on the estimate (polish audit I1): every
   * MUTATION path — status transitions AND line writers — passes true, so
   * the estimate row lock serialises line mutations against a concurrent
   * `approve` within the transaction. Without it, `addLine`/`updateLine`/
   * `deleteLine`/`insertAssembly` write `estimate_line` (a different
   * table), so nothing blocks approval committing in between and the
   * approved-lock invariant (`assertEditable`) is check-then-act
   * breakable. Read-only callers omit it and keep the plain read.
   */
  forUpdate?: boolean;
}

export async function requireEstimate(
  tx: DatabaseTransaction,
  session: Session,
  estimateId: string,
  options: RequireEstimateOptions = {},
): Promise<typeof estimate.$inferSelect> {
  const baseQuery = tx.select().from(estimate).where(eq(estimate.id, estimateId)).limit(1);
  const [row] = options.forUpdate ? await baseQuery.for("update") : await baseQuery;
  if (!row) {
    throw new EstimateDomainError(`Estimate ${estimateId} not found`, "not_found");
  }
  assertAccessible(session, row);
  return row;
}

export async function nextPosition(tx: DatabaseTransaction, estimateId: string): Promise<number> {
  const [row] = await tx
    .select({ maxPosition: sql<number | null>`max(${estimateLine.position})` })
    .from(estimateLine)
    .where(eq(estimateLine.estimateId, estimateId));
  return (row?.maxPosition ?? 0) + 1;
}

// --- create / read -------------------------------------------------------------

export interface CreateEstimateParams {
  propertyId: string;
  jobType: EstimateJobType;
  leadId?: string | null;
  /** When set, an "Insert assembly" action can evaluate formulas against this report (see `insertAssembly`). */
  measurementReportId?: string | null;
}

export interface EstimateResult {
  id: string;
}

/**
 * Create a draft estimate for a property. `tax_rate_bps` is copied from
 * `company.tax_rate_bps` at creation time (data-model.md) — when the
 * company has never configured a tax rate (`NULL`), this copies `0` because
 * the column is `NOT NULL`; the UI is responsible for checking the
 * company's CURRENT `tax_rate_bps` and showing the "no tax rate configured"
 * warning (deferred minor 7, group-G-brief.md) rather than trusting a
 * stored `0` to mean "explicitly zero-rated."
 */
export async function createEstimate(
  session: Session,
  params: CreateEstimateParams,
  db?: Database,
): Promise<EstimateResult> {
  return withCompany(
    session.companyId,
    async (tx) => {
      // Polish audit M5: mirror the require* pattern for the one
      // caller-supplied id this function trusts — RLS's WITH CHECK only
      // validates the new row's own company_id, and FK integrity triggers
      // run as the table owner (RLS-exempt), so a foreign propertyId would
      // otherwise silently create a cross-tenant dangling reference.
      const [propertyRow] = await tx
        .select({ id: property.id })
        .from(property)
        .where(eq(property.id, params.propertyId))
        .limit(1);
      if (!propertyRow) {
        throw new EstimateDomainError(`Property ${params.propertyId} not found`, "not_found");
      }

      const [companyRow] = await tx
        .select({ taxRateBps: company.taxRateBps })
        .from(company)
        .where(eq(company.id, session.companyId))
        .limit(1);
      const taxRateBps = companyRow?.taxRateBps ?? 0;

      const [row] = await tx
        .insert(estimate)
        .values({
          companyId: session.companyId,
          propertyId: params.propertyId,
          leadId: params.leadId ?? null,
          createdBy: session.userId,
          jobType: params.jobType,
          measurementReportId: params.measurementReportId ?? null,
          revision: 1,
          status: "draft",
          taxRateBps,
        })
        .returning({ id: estimate.id });
      if (!row) {
        throw new Error("createEstimate: insert returned no row");
      }

      await writeAudit(tx, {
        companyId: session.companyId,
        entityType: "estimate",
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

/**
 * A raw estimate_line row plus its computed (never stored — see totals.ts)
 * amounts, for direct display in the lines table.
 *
 * `LineAmounts` rather than a two-field restatement of it: the row and its
 * amounts are merged into one object here, so any field the amounts carry
 * has to be visible in this type or the merge silently drops it. That is
 * also why totals.ts names the computed labour figure `lineLaborCostCents`
 * — the row's own `laborCostCents` is the PER-UNIT component, and the two
 * would otherwise collide in exactly this object.
 */
export type EstimateLineWithAmounts = typeof estimateLine.$inferSelect & LineAmounts;

export interface EstimateWithLines {
  estimate: typeof estimate.$inferSelect;
  lines: EstimateLineWithAmounts[];
  totals: RecomputeEstimateTotalsResult;
}

/**
 * The estimate, its lines (ordered by position, each with its computed
 * amounts), and freshly recomputed totals — everything the builder UI
 * renders in one call. Returns `null` (never throws) both when the id
 * doesn't exist AND when it exists but the calling session can't see it
 * (a sales user viewing another user's estimate) — same "not found" shape
 * either way, so the UI's existing `if (!result) notFound()` handles the
 * authorization case for free, with no separate forbidden-state branch.
 */
export async function getWithLines(
  session: Session,
  estimateId: string,
  db?: Database,
): Promise<EstimateWithLines | null> {
  return withCompany(
    session.companyId,
    async (tx) => {
      const [row] = await tx
        .select()
        .from(estimate)
        .where(and(eq(estimate.id, estimateId), isNull(estimate.deletedAt)))
        .limit(1);
      if (!row || !isAccessible(session, row)) {
        return null;
      }
      const rawLines = await tx
        .select()
        .from(estimateLine)
        .where(eq(estimateLine.estimateId, estimateId))
        .orderBy(estimateLine.position);
      // Through the SAME conversion `recomputeEstimateTotalsInTx` uses
      // (totals.ts's `lineAmountsFromRow`), never a second hand-rolled call
      // that drops the row's components on the floor — this read path and
      // that mutation path must never be able to disagree about the same
      // estimate. `call-site-agreement.test.ts` is what says so.
      const lines = rawLines.map((line) => ({ ...line, ...lineAmountsFromRow(line) }));
      // Polish audit M3: totals come from the rows ALREADY in hand via the
      // pure math (`computeEstimateTotals`), not a recompute helper that
      // re-selects the estimate + its lines — two redundant queries on the
      // builder's hottest read path. Same semantics: rejected lines are
      // excluded from every total (group-H binding decision 5).
      //
      // FILTERED ON `rawLines`, NOT ON THE MERGED OBJECTS (review N3).
      // `lineAmountsFromRow` reads a ROW; handing it `{...row, ...amounts}`
      // works only while every overlapping key is a passthrough of the same
      // value. `laborHours` is one of those keys and contracts/api.md §1
      // step 10 makes it DERIVED (`round(quantity x crew_hours_per_unit,
      // 2)`) — the moment T036a implements that, feeding the merged object
      // back in would double it, and this read path would report twice the
      // labour hours the mutation path does. The seam test would catch it;
      // there is no reason to arm the trap.
      const counted = rawLines.filter((line) => line.reviewState !== "rejected");
      const totals: RecomputeEstimateTotalsResult = {
        // The WHOLE `LineAmounts`, not a two-field copy of it: projecting
        // out `lineLaborCostCents`/`materialPriceCents`/`laborHours`/
        // `taxable` here is exactly how this path came to disagree with the
        // mutation path in the first place.
        ...computeEstimateTotals(counted.map(lineAmountsFromRow), row.taxRateBps),
        lineCount: counted.length,
      };
      return { estimate: row, lines, totals };
    },
    db,
  );
}

export interface EstimateListItem {
  id: string;
  status: (typeof estimate.$inferSelect)["status"];
  revision: number;
  jobType: EstimateJobType;
  updatedAt: Date;
  propertyId: string;
  propertyAddressLine1: string;
  propertyCity: string;
  propertyState: string;
}

/** Company-scoped estimate list (FR-021: sales sees only their own via `scopedToAssignments`; owner sees all). */
export async function listEstimates(session: Session, db?: Database): Promise<EstimateListItem[]> {
  return withCompany(
    session.companyId,
    (tx) =>
      tx
        .select({
          id: estimate.id,
          status: estimate.status,
          revision: estimate.revision,
          jobType: estimate.jobType,
          updatedAt: estimate.updatedAt,
          propertyId: estimate.propertyId,
          propertyAddressLine1: property.addressLine1,
          propertyCity: property.city,
          propertyState: property.state,
        })
        .from(estimate)
        .innerJoin(property, eq(property.id, estimate.propertyId))
        .where(and(isNull(estimate.deletedAt), scopedToAssignments(session, estimate)))
        .orderBy(desc(estimate.updatedAt)),
    db,
  );
}

/** Estimates for one property (property detail page), newest revision first. */
export async function listEstimatesForProperty(
  session: Session,
  propertyId: string,
  db?: Database,
): Promise<(typeof estimate.$inferSelect)[]> {
  return withCompany(
    session.companyId,
    (tx) =>
      tx
        .select()
        .from(estimate)
        .where(
          and(eq(estimate.propertyId, propertyId), isNull(estimate.deletedAt), scopedToAssignments(session, estimate)),
        )
        .orderBy(desc(estimate.revision)),
    db,
  );
}

// --- line CRUD -------------------------------------------------------------------

const estimateLineInputSchema = z.object({
  description: z.string().trim().min(1),
  quantity: z.number().finite().min(0),
  unit: z.string().trim().min(1),
  unitCostCents: z.number().int().min(0),
  markupBps: z.number().int().min(0).default(0),
  source: z.string().trim().min(1),
  confidence: z.enum(["high", "medium", "low"]).nullable().optional(),
  reviewState: z.enum(["unreviewed", "accepted", "edited", "rejected"]).optional(),
  costBreakdown: z.unknown().optional(),
});
export type EstimateLineInput = z.input<typeof estimateLineInputSchema>;

/**
 * NOT `estimateLineInputSchema.partial()`: zod's `.partial()` still applies
 * a field's `.default(...)` to a key that's simply ABSENT from the patch
 * object (verified empirically against this repo's zod 4.x — a genuine
 * behavior difference from what `.partial()` implies), which would silently
 * refill `markupBps` to `0` on every patch that doesn't happen to mention
 * it. Defined as its own schema (mirroring `estimateLineInputSchema`'s
 * fields, but every field plain `.optional()` — no `.default()`) so an
 * omitted key parses to `undefined`, not a default value, and `updateLine`
 * below can tell "not in this patch" apart from "set to this value."
 */
const estimateLinePatchSchema = z.object({
  description: z.string().trim().min(1).optional(),
  quantity: z.number().finite().min(0).optional(),
  unit: z.string().trim().min(1).optional(),
  unitCostCents: z.number().int().min(0).optional(),
  markupBps: z.number().int().min(0).optional(),
  source: z.string().trim().min(1).optional(),
  confidence: z.enum(["high", "medium", "low"]).nullable().optional(),
  reviewState: z.enum(["unreviewed", "accepted", "edited", "rejected"]).optional(),
  costBreakdown: z.unknown().optional(),
});
export type EstimateLinePatch = z.input<typeof estimateLinePatchSchema>;

export interface AddLineParams {
  estimateId: string;
  line: EstimateLineInput;
}

export interface AddLineResult {
  lineId: string;
  totals: RecomputeEstimateTotalsResult;
}

export async function addLine(session: Session, params: AddLineParams, db?: Database): Promise<AddLineResult> {
  const parsed = estimateLineInputSchema.parse(params.line);
  return withCompany(
    session.companyId,
    async (tx) => {
      const estRow = await requireEstimate(tx, session, params.estimateId, { forUpdate: true });
      assertEditable(estRow.status, params.estimateId);

      const position = await nextPosition(tx, params.estimateId);

      const [row] = await tx
        .insert(estimateLine)
        .values({
          companyId: session.companyId,
          estimateId: params.estimateId,
          position,
          description: parsed.description,
          quantity: parsed.quantity,
          // A manually typed quantity IS the pre-waste quantity
          // (contracts/api.md §2). T038 replaces this with the real
          // resolution order; until then `waste_bps` stays at its neutral 0
          // and the invariant `quantity = base_quantity` holds.
          baseQuantity: parsed.quantity,
          unit: parsed.unit,
          unitCostCents: parsed.unitCostCents,
          // `addLine` takes a TOTAL and no components, so the cost is
          // attributed to `other` and FLAGGED — never left as five zeros
          // silently claiming to be a classified split.
          ...unclassifiedLineCost(parsed.unitCostCents),
          markupBps: parsed.markupBps,
          costBreakdown: parsed.costBreakdown ?? null,
          confidence: parsed.confidence ?? null,
          source: parsed.source,
          reviewState: parsed.reviewState ?? "accepted",
          updatedBy: session.userId,
        })
        .returning({ id: estimateLine.id });
      if (!row) {
        throw new Error("addLine: insert returned no row");
      }

      await writeAudit(tx, {
        companyId: session.companyId,
        entityType: "estimate_line",
        entityId: row.id,
        action: "created",
        actorUserId: session.userId,
        newValue: parsed,
      });

      const totals = await recomputeEstimateTotalsInTx(tx, params.estimateId);
      return { lineId: row.id, totals };
    },
    db,
  );
}

export interface UpdateLineParams {
  estimateLineId: string;
  patch: EstimateLinePatch;
}

export interface LineMutationResult {
  totals: RecomputeEstimateTotalsResult;
}

export interface UpdateLineInTxResult extends LineMutationResult {
  /** The line's row BEFORE this update — callers (dispositions.ts's `editLine`) need `aiEventId`/`estimateId` off of it without a second query. */
  existing: typeof estimateLine.$inferSelect;
}

/**
 * Core of `updateLine`, on an ALREADY-OPEN transaction — split out
 * (mirroring totals.ts's `recomputeEstimateTotals`/`InTx` split) so
 * src/modules/estimate/dispositions.ts's `editLine` (T039) can update a
 * line AND its linked `ai_event.disposition` in ONE atomic transaction,
 * reusing this exact patch/validation logic rather than duplicating it.
 * Callers are responsible for already being inside a `withCompany`-scoped
 * transaction.
 */
export async function updateLineInTx(
  tx: DatabaseTransaction,
  session: Session,
  params: UpdateLineParams,
): Promise<UpdateLineInTxResult> {
  const parsedPatch = estimateLinePatchSchema.parse(params.patch);

  const [existing] = await tx
    .select()
    .from(estimateLine)
    .where(eq(estimateLine.id, params.estimateLineId))
    .limit(1);
  if (!existing) {
    throw new EstimateDomainError(`Estimate line ${params.estimateLineId} not found`, "not_found");
  }
  const estRow = await requireEstimate(tx, session, existing.estimateId, { forUpdate: true });
  assertEditable(estRow.status, existing.estimateId);

  // Fix round 2 (review N1): a soft-rejected line is DELETED — a plain field
  // save must never touch it. Without this, the builder's Save (which sends
  // no reviewState) rewrote a rejected line's fields and flipped the linked
  // ai_event disposition back to `edited`, i.e. a deletion silently undone as
  // a side effect of an unrelated edit. Restoring a rejected line is a
  // deliberate act with its own audit row and its own disposition
  // (dispositions.ts's `acceptLine`/`rejectLine`, or `editLine`, all of which
  // state the target review state EXPLICITLY) — never an implicit one.
  if (existing.reviewState === "rejected" && parsedPatch.reviewState === undefined) {
    throw new EstimateDomainError(
      `Estimate line ${params.estimateLineId} was deleted — restore it from the AI draft review screen before editing it.`,
      "soft_deleted",
    );
  }

  // Fix round 3 (review N7): a field only counts as a change when its
  // patched value genuinely DIFFERS from the row's. The builder form posts
  // all five inputs on every Save, so without this every re-Save of an
  // untouched row was a "change": it demoted `accepted -> edited`, flipped
  // ai_event.disposition, and appended an `estimate_line/updated` audit row
  // whose previousValue equalled its newValue. Twenty accepted lines could
  // be driven from a 100% acceptance rate to 0% by opening each one and
  // pressing Save without typing anything.
  //
  // The predicate itself lives in @/lib/patch (review N9) — it is shared
  // with the other guarded updates and is subtle enough to be worth one
  // tested definition. It covers exactly the shapes in play here:
  // `cost_breakdown` is `jsonb` (compared structurally, not by reference or
  // key order, and never numerically coerced), `confidence` is nullable (an
  // absent key and an explicit `null` stay distinguishable), and `quantity`
  // is `numeric(12,3)` in `mode: "number"` (a JS number on both sides).
  const changes: Partial<typeof estimateLine.$inferInsert> = {};
  if (isChanged(existing.description, parsedPatch.description)) changes.description = parsedPatch.description;
  if (isChanged(existing.quantity, parsedPatch.quantity)) changes.quantity = parsedPatch.quantity;
  if (isChanged(existing.unit, parsedPatch.unit)) changes.unit = parsedPatch.unit;
  if (isChanged(existing.unitCostCents, parsedPatch.unitCostCents)) changes.unitCostCents = parsedPatch.unitCostCents;
  if (isChanged(existing.markupBps, parsedPatch.markupBps)) changes.markupBps = parsedPatch.markupBps;
  if (isChanged(existing.source, parsedPatch.source)) changes.source = parsedPatch.source;
  if (isChanged(existing.confidence, parsedPatch.confidence)) changes.confidence = parsedPatch.confidence;
  if (isChanged(existing.reviewState, parsedPatch.reviewState)) changes.reviewState = parsedPatch.reviewState;
  if (isChanged(existing.costBreakdown, parsedPatch.costBreakdown)) changes.costBreakdown = parsedPatch.costBreakdown;

  // A moved cost must move its components with it, or the sum invariant
  // breaks the moment the enforce migration lands. A human typing over the
  // unit cost has supplied a TOTAL — whatever split the line carried came
  // from a catalog row it is no longer priced at — so the honest result is
  // `other`, flagged (contracts/api.md §2). T043's component editor is what
  // will let them take it apart again.
  //
  // Both blocks read off `changes`, never `parsedPatch`, so they inherit
  // `isChanged`'s verdict verbatim: a re-posted identical cost or quantity
  // still writes nothing at all.
  if (changes.unitCostCents !== undefined) {
    const attribution = unclassifiedLineCost(changes.unitCostCents);
    if (isChanged(existing.materialCostCents, attribution.materialCostCents)) changes.materialCostCents = attribution.materialCostCents;
    if (isChanged(existing.laborCostCents, attribution.laborCostCents)) changes.laborCostCents = attribution.laborCostCents;
    if (isChanged(existing.equipmentCostCents, attribution.equipmentCostCents)) changes.equipmentCostCents = attribution.equipmentCostCents;
    if (isChanged(existing.subCostCents, attribution.subCostCents)) changes.subCostCents = attribution.subCostCents;
    if (isChanged(existing.otherCostCents, attribution.otherCostCents)) changes.otherCostCents = attribution.otherCostCents;
    if (isChanged(existing.costUnclassified, attribution.costUnclassified)) changes.costUnclassified = attribution.costUnclassified;
  }
  // A manually typed quantity sets `base_quantity = quantity, waste_bps = 0`
  // (contracts/api.md §2) — an editor who types 71 means 71 billed, not 71
  // before waste.
  if (changes.quantity !== undefined) {
    if (isChanged(existing.baseQuantity, changes.quantity)) changes.baseQuantity = changes.quantity;
    if (isChanged(existing.wasteBps, 0)) changes.wasteBps = 0;
  }

  if (Object.keys(changes).length > 0) {
    // Fix round 1, review finding 2: an AI-drafted line edited WITHOUT an
    // explicit reviewState (the builder form's updateLineAction sends none)
    // must become `edited` — the SC-002 acceptance gate is computed from
    // line-level review_state, so leaving it `unreviewed` removed the
    // commonest human rejection from the gate's denominator entirely
    // (recordDispositionInTx below only fixed the EVENT-level record).
    // Fix round 2 (review N1): every state EXCEPT `rejected` lands on
    // `edited`. SC-002 measures whether AI-drafted lines survive human
    // review UNEDITED — a line a human rewrote did not survive unedited, no
    // matter when the rewrite happened, so leaving an already-`accepted`
    // line `accepted` after a builder rewrite inflates the acceptance rate
    // by the same mechanism review finding 2 was raised about. `rejected` is
    // the one state a field save may not move: that is a deletion, and
    // undoing it is an explicit act (refused outright above).
    if (existing.aiEventId && parsedPatch.reviewState === undefined) {
      changes.reviewState = "edited";
    }
    changes.updatedBy = session.userId;
    await tx.update(estimateLine).set(changes).where(eq(estimateLine.id, params.estimateLineId));

    await writeAudit(tx, {
      companyId: session.companyId,
      entityType: "estimate_line",
      entityId: params.estimateLineId,
      action: "updated",
      actorUserId: session.userId,
      previousValue: existing,
      newValue: changes,
    });

    // Polish audit I6 (constitution VI: "every AI disposition MUST be
    // logged, no feature may bypass it"): a human editing an AI-drafted
    // line from the BUILDER — not just the review screen — is a
    // disposition. Recorded HERE, in the shared core both updateLine and
    // dispositions.editLine route through, so no edit path can leave the
    // linked ai_event `pending` forever and silently bias the SC-002
    // acceptance gate upward.
    if (existing.aiEventId) {
      await recordDispositionInTx(tx, session, existing.aiEventId, "edited");
    }
  }

  const totals = await recomputeEstimateTotalsInTx(tx, existing.estimateId);
  return { existing, totals };
}

/**
 * Update a line. Last-write-wins (data-model.md: "concurrent edits:
 * last-write-wins per line with `updated_by` attribution") — no version
 * check; `updated_by` always becomes the calling session's user. An
 * all-undefined patch is a no-op write (recomputes/returns totals, but
 * touches no columns and writes no audit row), matching the same-shaped fix
 * applied to `updatePriceBookItem` — and so is a patch whose every value
 * already equals the row's (fix round 3, review N7): the builder posts all
 * five inputs on every Save, so "Save without typing anything" must write
 * nothing, disposition nothing, and audit nothing.
 */
export async function updateLine(
  session: Session,
  params: UpdateLineParams,
  db?: Database,
): Promise<LineMutationResult> {
  return withCompany(
    session.companyId,
    async (tx) => {
      const { totals } = await updateLineInTx(tx, session, params);
      return { totals };
    },
    db,
  );
}

export async function deleteLine(
  session: Session,
  params: { estimateLineId: string },
  db?: Database,
): Promise<LineMutationResult> {
  return withCompany(
    session.companyId,
    async (tx) => {
      const [existing] = await tx
        .select()
        .from(estimateLine)
        .where(eq(estimateLine.id, params.estimateLineId))
        .limit(1);
      if (!existing) {
        throw new EstimateDomainError(`Estimate line ${params.estimateLineId} not found`, "not_found");
      }
      const estRow = await requireEstimate(tx, session, existing.estimateId, { forUpdate: true });
      assertEditable(estRow.status, existing.estimateId);

      if (existing.aiEventId) {
        // Fix round 1, review finding 2: an AI-drafted line is SOFT-deleted
        // as `rejected` (the same soft semantics `rejectLine` uses — totals
        // already exclude rejected lines, proposals can't include them),
        // never hard-deleted. Hard delete removed the line from the SC-002
        // gate's line-level denominator entirely, so a 1-of-10-accepted
        // estimate reported acceptanceRate = 1. The event-level disposition
        // (I6) is recorded alongside; the audit action stays `deleted` — it
        // is what the human did — with the soft mechanics in newValue.
        //
        // Fix round 2 (review N2): guarded UPDATE + rowcount, the same shape
        // `softDeletePriceBookItem` uses (polish audit M6) — a soft delete is
        // replayable in a way a hard DELETE never was, and an unguarded one
        // appended a second (and third) misleading `deleted` audit row plus a
        // duplicate ai_event disposition for a line that was already deleted.
        if (existing.reviewState === "rejected") {
          throw new EstimateDomainError(
            `Estimate line ${params.estimateLineId} is already deleted.`,
            "soft_deleted",
          );
        }
        const softDeleted = await tx
          .update(estimateLine)
          .set({ reviewState: "rejected", updatedBy: session.userId })
          .where(and(eq(estimateLine.id, params.estimateLineId), ne(estimateLine.reviewState, "rejected")))
          .returning({ id: estimateLine.id });
        if (softDeleted.length === 0) {
          throw new EstimateDomainError(
            `Estimate line ${params.estimateLineId} is already deleted.`,
            "soft_deleted",
          );
        }
        await recordDispositionInTx(tx, session, existing.aiEventId, "rejected");
        await writeAudit(tx, {
          companyId: session.companyId,
          entityType: "estimate_line",
          entityId: params.estimateLineId,
          action: "deleted",
          actorUserId: session.userId,
          previousValue: existing,
          newValue: { softDeleted: true, reviewState: "rejected" },
        });
      } else {
        await tx.delete(estimateLine).where(eq(estimateLine.id, params.estimateLineId));
        await writeAudit(tx, {
          companyId: session.companyId,
          entityType: "estimate_line",
          entityId: params.estimateLineId,
          action: "deleted",
          actorUserId: session.userId,
          previousValue: existing,
        });
      }

      const totals = await recomputeEstimateTotalsInTx(tx, existing.estimateId);
      return { totals };
    },
    db,
  );
}

// --- assembly insert -------------------------------------------------------------

export interface InsertAssemblyParams {
  estimateId: string;
  assemblyId: string;
}

export interface InsertAssemblyResult {
  insertedLineIds: string[];
  totals: RecomputeEstimateTotalsResult;
}

/**
 * "Insert assembly": evaluate every item formula in `assemblyId` against
 * the estimate's linked measurement report (existing evaluator,
 * src/modules/pricebook/formula.ts) and append one line per item, source
 * `assembly:<assemblyId>`. Blocked with a clear `EstimateDomainError` when
 * the estimate has no measurement linked (group-G-brief.md binding
 * decision 4) — there is nothing to evaluate formulas against.
 */
export async function insertAssembly(
  session: Session,
  params: InsertAssemblyParams,
  db?: Database,
): Promise<InsertAssemblyResult> {
  return withCompany(
    session.companyId,
    async (tx) => {
      const estRow = await requireEstimate(tx, session, params.estimateId, { forUpdate: true });
      assertEditable(estRow.status, params.estimateId);

      if (!estRow.measurementReportId) {
        throw new EstimateDomainError(
          "This estimate has no measurement linked — link a measurement report before inserting an assembly.",
          "no_measurement_linked",
        );
      }

      const [measurementRow] = await tx
        .select()
        .from(measurementReport)
        .where(eq(measurementReport.id, estRow.measurementReportId))
        .limit(1);
      if (!measurementRow) {
        throw new EstimateDomainError(
          `Linked measurement report ${estRow.measurementReportId} was not found.`,
          "no_measurement_linked",
        );
      }

      const [assemblyRow] = await tx.select().from(assembly).where(eq(assembly.id, params.assemblyId)).limit(1);
      if (!assemblyRow) {
        throw new EstimateDomainError(`Assembly ${params.assemblyId} not found`, "not_found");
      }

      const items = await tx
        .select({ item: assemblyItem, priced: priceBookItem })
        .from(assemblyItem)
        .innerJoin(priceBookItem, eq(priceBookItem.id, assemblyItem.priceBookItemId))
        .where(and(eq(assemblyItem.assemblyId, params.assemblyId), isNull(priceBookItem.deletedAt)))
        // T027: `position`, not the planner's whim. Before this column the
        // same assembly could insert its lines in a different order on two
        // runs against the same database.
        .orderBy(assemblyItem.position, assemblyItem.id);

      if (items.length === 0) {
        throw new EstimateDomainError(
          `Assembly "${assemblyRow.name}" has no active price book items to insert.`,
          "empty_assembly",
        );
      }

      const formulaValues = buildFormulaValues({
        total_area_sqft: measurementRow.totalAreaSqft,
        squares: measurementRow.squares,
        ridge_ft: measurementRow.ridgeFt,
        hip_ft: measurementRow.hipFt,
        valley_ft: measurementRow.valleyFt,
        eave_ft: measurementRow.eaveFt,
        rake_ft: measurementRow.rakeFt,
        penetrations_count: measurementRow.penetrationsCount,
        waste_suggested_bps: measurementRow.wasteSuggestedBps,
        // T023/T025 — the measurement detail a conditional formula reads.
        // `predominant_pitch` is passed alongside `pitch_rise` deliberately:
        // it is the fallback `buildFormulaValues` parses a rise out of, so a
        // report entered before migration 0040 existed still prices a
        // pitch-conditional formula instead of failing on a missing
        // identifier.
        predominant_pitch: measurementRow.predominantPitch,
        pitch_rise: measurementRow.pitchRise,
        stories: measurementRow.stories,
        layer_count: measurementRow.layerCount,
        steep_sqft: measurementRow.steepSqft,
        low_slope_sqft: measurementRow.lowSlopeSqft,
        decking_sqft: measurementRow.deckingSqft,
        flashing_ft: measurementRow.flashingFt,
        step_flashing_ft: measurementRow.stepFlashingFt,
        gutter_ft: measurementRow.gutterFt,
        downspout_ft: measurementRow.downspoutFt,
        skylight_count: measurementRow.skylightCount,
        chimney_count: measurementRow.chimneyCount,
        access_rating: measurementRow.accessRating,
      });

      // T028 — the assembly's own named variables, evaluated in `position`
      // order BEFORE any item formula, each joining the scope the rest are
      // evaluated in. This is research.md D5's sanctioned alternative to
      // cross-line references: `steep_squares` is computed once here instead
      // of being restated (and mistyped) in four item formulas.
      const variableRows = await tx
        .select({
          name: assemblyVariable.name,
          expression: assemblyVariable.expression,
          position: assemblyVariable.position,
        })
        .from(assemblyVariable)
        .where(eq(assemblyVariable.assemblyId, params.assemblyId))
        .orderBy(assemblyVariable.position, assemblyVariable.name);

      let scope: AssemblyScope;
      try {
        scope = resolveAssemblyScope(variableRows, formulaValues);
      } catch (error) {
        if (error instanceof FormulaError) {
          // A broken variable breaks EVERY item in the assembly, so it is
          // reported as one failure naming the variable rather than as N
          // identical item failures.
          throw new EstimateDomainError(
            `Could not evaluate the variables on assembly "${assemblyRow.name}": ${error.message}`,
            "invalid_formula",
          );
        }
        throw error;
      }

      const insertedLineIds: string[] = [];
      for (const row of items) {
        let quantity: number;
        try {
          quantity = evaluateFormula(row.item.quantityFormula, scope.values, { scope: scope.names });
        } catch (error) {
          if (error instanceof FormulaError) {
            throw new EstimateDomainError(
              `Could not evaluate the quantity formula for "${row.priced.name}" (${row.item.quantityFormula}): ${error.message}`,
              "invalid_formula",
            );
          }
          throw error;
        }

        // Re-queried per item (assemblies are small — a handful of items):
        // simpler and safer than hand-rolled arithmetic, since it's exactly
        // the same "next position" query every other line insert uses.
        const position = await nextPosition(tx, params.estimateId);
        const [inserted] = await tx
          .insert(estimateLine)
          .values({
            companyId: session.companyId,
            estimateId: params.estimateId,
            position,
            description: row.priced.name,
            quantity,
            baseQuantity: quantity,
            unit: row.priced.unit,
            unitCostCents: row.priced.unitCostCents,
            // The catalog row HAS a split (its own components are
            // CHECK-enforced to sum), and this line is charging exactly its
            // price — so copy it rather than pretending the cost is
            // unattributable. contracts/api.md §1 step 4.
            ...lineCostFromCatalogItem(row.priced, row.priced.unitCostCents),
            markupBps: row.priced.defaultMarkupBps ?? 0,
            confidence: null,
            source: `assembly:${params.assemblyId}`,
            // `source` records the ASSEMBLY, which cannot say WHICH of its
            // items a line came from — the exact shape 0038's backfill has
            // to give up on. We are holding the item; record it, and the
            // gap stops growing from here.
            priceBookItemId: row.priced.id,
            reviewState: "accepted",
            updatedBy: session.userId,
          })
          .returning({ id: estimateLine.id });
        if (!inserted) {
          throw new Error("insertAssembly: insert returned no row");
        }
        insertedLineIds.push(inserted.id);
      }

      await writeAudit(tx, {
        companyId: session.companyId,
        entityType: "estimate",
        entityId: params.estimateId,
        action: "assembly_inserted",
        actorUserId: session.userId,
        newValue: { assemblyId: params.assemblyId, insertedLineIds },
      });

      const totals = await recomputeEstimateTotalsInTx(tx, params.estimateId);
      return { insertedLineIds, totals };
    },
    db,
  );
}

// --- status transitions ------------------------------------------------------------

/**
 * Submit a draft estimate for review (draft -> review). Review is an
 * OPTIONAL workflow stage between draft and approved — a builder can skip
 * it entirely and `approve` straight from draft; this just gives a second
 * pair of eyes a checkpoint before approval when a company wants one.
 * Review does NOT lock line editing (`assertEditable` only locks
 * `approved`) — only approval does. Rejects any status other than draft
 * (already in review, or already approved — approved estimates go through
 * `newRevision` instead, never back to review).
 */
export async function submitForReview(session: Session, estimateId: string, db?: Database): Promise<void> {
  await withCompany(
    session.companyId,
    async (tx) => {
      // Polish audit I1: FOR UPDATE + a guarded (status-predicated,
      // rowcount-checked) UPDATE — the row lock makes the read-then-check
      // atomic against a concurrent `approve`, and the WHERE clause is the
      // belt-and-suspenders arbiter (same discipline as proposal supersede
      // / every payment transition). Previously a concurrent approve could
      // commit between the plain read and a blind UPDATE, knocking an
      // APPROVED estimate back to `review` (re-opening line editing) with
      // a false previousValue in the audit row.
      const row = await requireEstimate(tx, session, estimateId, { forUpdate: true });
      if (row.status !== "draft") {
        throw new EstimateDomainError(
          `Estimate ${estimateId} must be in draft status to submit for review (current status: ${row.status}).`,
          "invalid_transition",
        );
      }

      const updated = await tx
        .update(estimate)
        .set({ status: "review" })
        .where(and(eq(estimate.id, estimateId), eq(estimate.status, "draft")))
        .returning({ id: estimate.id });
      if (updated.length === 0) {
        throw new EstimateDomainError(
          `Estimate ${estimateId} must be in draft status to submit for review.`,
          "invalid_transition",
        );
      }

      await writeAudit(tx, {
        companyId: session.companyId,
        entityType: "estimate",
        entityId: estimateId,
        action: "submitted_for_review",
        actorUserId: session.userId,
        previousValue: { status: row.status },
        newValue: { status: "review" },
      });
    },
    db,
  );
}

/**
 * Approve (draft or review -> approved; review is an optional workflow
 * stage — see `submitForReview` — so approve accepts either starting
 * status, it just refuses to re-approve). `requireEstimate`'s access gate
 * already restricts this to owner_office or the estimate's creator (the
 * SAME rule "who can approve" used to check explicitly here — folded into
 * the general visibility gate since the two predicates were identical: a
 * sales user who can't even see this estimate obviously can't approve it
 * either). Locks line editing.
 */
export async function approve(session: Session, estimateId: string, db?: Database): Promise<void> {
  await withCompany(
    session.companyId,
    async (tx) => {
      // Polish audit I1: same FOR UPDATE + guarded-UPDATE discipline as
      // submitForReview above — approval is what freezes the lines every
      // stored proposal_option price was computed from, so it must never
      // be a check-then-act write.
      const row = await requireEstimate(tx, session, estimateId, { forUpdate: true });
      if (row.status === "approved") {
        throw new EstimateDomainError(`Estimate ${estimateId} is already approved.`, "already_approved");
      }

      const updated = await tx
        .update(estimate)
        .set({ status: "approved" })
        .where(and(eq(estimate.id, estimateId), ne(estimate.status, "approved")))
        .returning({ id: estimate.id });
      if (updated.length === 0) {
        throw new EstimateDomainError(`Estimate ${estimateId} is already approved.`, "already_approved");
      }

      await writeAudit(tx, {
        companyId: session.companyId,
        entityType: "estimate",
        entityId: estimateId,
        action: "approved",
        actorUserId: session.userId,
        previousValue: { status: row.status },
        newValue: { status: "approved" },
      });
    },
    db,
  );
}

/** Clone an estimate's lines into a new draft revision (unlocks editing after approval). */
export async function newRevision(session: Session, estimateId: string, db?: Database): Promise<EstimateResult> {
  return withCompany(
    session.companyId,
    async (tx) => {
      const row = await requireEstimate(tx, session, estimateId);
      // Fix round 2 (review N5): rejected lines are NOT cloned forward. They
      // contribute nothing to the new revision (every total and every
      // proposal path already excludes them), and cloning them re-counted the
      // same AI line in SC-002's `totalDraftedLines` once per revision —
      // src/modules/ai/rollup.ts counts estimate_line rows by ai_event_id
      // with no dedupe, so "lines drafted" stopped meaning lines drafted.
      const lines = await tx
        .select()
        .from(estimateLine)
        .where(and(eq(estimateLine.estimateId, estimateId), ne(estimateLine.reviewState, "rejected")))
        .orderBy(estimateLine.position);

      const [newRow] = await tx
        .insert(estimate)
        .values({
          companyId: session.companyId,
          propertyId: row.propertyId,
          leadId: row.leadId,
          createdBy: session.userId,
          jobType: row.jobType,
          measurementReportId: row.measurementReportId,
          revision: row.revision + 1,
          status: "draft",
          taxRateBps: row.taxRateBps,
        })
        .returning({ id: estimate.id });
      if (!newRow) {
        throw new Error("newRevision: insert returned no row");
      }

      if (lines.length > 0) {
        await tx.insert(estimateLine).values(
          lines.map((line) => ({
            companyId: session.companyId,
            estimateId: newRow.id,
            position: line.position,
            description: line.description,
            quantity: line.quantity,
            unit: line.unit,
            unitCostCents: line.unitCostCents,
            markupBps: line.markupBps,
            costBreakdown: line.costBreakdown,
            confidence: line.confidence,
            source: line.source,
            reviewState: line.reviewState,
            aiEventId: line.aiEventId,
            // A revision is a COPY, so every derived column comes across
            // verbatim. Recomputing them here would let a revision quietly
            // reclassify a cost a human had already split. (T037 adds the
            // `estimate_line_modifier` children to this same clone.)
            baseQuantity: line.baseQuantity,
            wasteBps: line.wasteBps,
            laborHours: line.laborHours,
            lineType: line.lineType,
            taxable: line.taxable,
            priceBookItemId: line.priceBookItemId,
            materialCostCents: line.materialCostCents,
            laborCostCents: line.laborCostCents,
            equipmentCostCents: line.equipmentCostCents,
            subCostCents: line.subCostCents,
            otherCostCents: line.otherCostCents,
            costUnclassified: line.costUnclassified,
            updatedBy: session.userId,
          })),
        );
      }

      await writeAudit(tx, {
        companyId: session.companyId,
        entityType: "estimate",
        entityId: newRow.id,
        action: "revision_created",
        actorUserId: session.userId,
        previousValue: { fromEstimateId: estimateId, fromRevision: row.revision },
        newValue: { revision: row.revision + 1 },
      });

      return { id: newRow.id };
    },
    db,
  );
}

// --- AI drafting request (T037) ---------------------------------------------------

/**
 * "Draft with AI" (T037, group-H-brief.md binding decision 1): the ONLY
 * thing this function does is validate the estimate is eligible and flip
 * `draft_status` to `queued` — it never calls AI itself (FR-009: nothing in
 * this module touches AI) and never enqueues the Inngest event (that stays
 * the caller's job — the server action — so this module stays decoupled
 * from src/jobs/*, matching the rest of the codebase's convention of
 * enqueueing from route/action handlers, not domain modules). Guards
 * (verbatim group-H-brief.md binding decision 1):
 *   - `job_type` must be `replacement` (FR-007: AI drafting is
 *     replacement-only);
 *   - a measurement report must be linked (nothing to draft quantities
 *     from otherwise);
 *   - the estimate must not be `approved` (locked, same as every other
 *     mutation — see `assertEditable`);
 *   - a draft must not already be `queued`/`drafting` — UNLESS it has been
 *     sitting in that state for at least `AI_DRAFT_STALE_THRESHOLD_MS`
 *     (group-H fix-round-1 Finding 1b): a stuck draft (the Inngest event
 *     never arrived, or the worker crashed without ever reaching a
 *     terminal `ready`/`failed` status) must be recoverable by simply
 *     asking again, not permanently unrequestable. `updated_at` is the
 *     staleness clock — the same column every mutation in this module
 *     already bumps, so no new column is needed; the (rare) false-fresh
 *     case where something ELSE touched this row during the window is an
 *     accepted tradeoff for not adding dedicated tracking.
 */
export async function requestAiDraft(session: Session, estimateId: string, db?: Database): Promise<void> {
  await withCompany(
    session.companyId,
    async (tx) => {
      const row = await requireEstimate(tx, session, estimateId, { forUpdate: true });

      if (row.jobType !== "replacement") {
        throw new EstimateDomainError(
          `Estimate ${estimateId} is a ${row.jobType} job — AI drafting is only available for replacement jobs (FR-007).`,
          "wrong_job_type",
        );
      }
      if (!row.measurementReportId) {
        throw new EstimateDomainError(
          "This estimate has no measurement linked — link a measurement report before drafting with AI.",
          "no_measurement_linked",
        );
      }
      assertEditable(row.status, estimateId);
      if (
        (row.draftStatus === "queued" || row.draftStatus === "drafting") &&
        !isAiDraftStale(row.updatedAt)
      ) {
        throw new EstimateDomainError(`Estimate ${estimateId} already has an AI draft in progress.`, "draft_in_progress");
      }

      await tx.update(estimate).set({ draftStatus: "queued", draftError: null }).where(eq(estimate.id, estimateId));

      await writeAudit(tx, {
        companyId: session.companyId,
        entityType: "estimate",
        entityId: estimateId,
        action: "ai_draft_requested",
        actorUserId: session.userId,
        previousValue: { draftStatus: row.draftStatus },
        newValue: { draftStatus: "queued" },
      });
    },
    db,
  );
}

/**
 * Mark an AI draft `failed` with a human-readable reason, outside the
 * normal pipeline (group-H fix-round-1 Finding 1a): the ONE other caller
 * besides src/jobs/estimate-draft.ts is
 * src/jobs/estimate-draft.ts's `requestAndEnqueueEstimateDraft`, when
 * `inngest.send` itself throws AFTER `requestAiDraft` already committed
 * `queued` — that failure must never be allowed to leave the estimate
 * silently stuck `queued` (the same discipline the domain write itself
 * gets). No eligibility guard here (unlike `requestAiDraft`): recovering
 * from a bad state is always allowed, regardless of what `draft_status`
 * currently is.
 */
export async function markAiDraftFailed(
  session: Session,
  estimateId: string,
  message: string,
  db?: Database,
): Promise<void> {
  await withCompany(
    session.companyId,
    async (tx) => {
      const row = await requireEstimate(tx, session, estimateId);

      await tx.update(estimate).set({ draftStatus: "failed", draftError: message }).where(eq(estimate.id, estimateId));

      await writeAudit(tx, {
        companyId: session.companyId,
        entityType: "estimate",
        entityId: estimateId,
        action: "ai_draft_failed",
        actorUserId: session.userId,
        previousValue: { draftStatus: row.draftStatus },
        newValue: { draftStatus: "failed", draftError: message },
      });
    },
    db,
  );
}

export { AI_DRAFT_STALE_THRESHOLD_MS, isAiDraftStale };
export type { EstimateDraftStatus, EstimateLineConfidence, EstimateLineReviewState };
