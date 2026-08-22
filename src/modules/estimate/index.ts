// SERVER-ONLY MODULE: writes to the database via withCompany. Under plain
// Vitest/Node the `server-only` specifier is aliased to an empty stub —
// see vitest.config.ts.
import "server-only";

import { and, desc, eq, inArray, isNull, ne, sql } from "drizzle-orm";
import { z } from "zod";
import type { Database, DatabaseTransaction } from "@/db";
import { withCompany } from "@/db";
import { company } from "@/db/schema/company";
import {
  estimate,
  estimateLine,
  lineCostFromCatalogItem,
  unclassifiedLineCost,
  ESTIMATE_LINE_TYPES,
  ESTIMATE_OVERHEAD_METHODS,
  ESTIMATE_PROFIT_METHODS,
  ESTIMATE_TAX_BASES,
  type EstimateDraftStatus,
  type EstimateJobType,
  type EstimateLineConfidence,
  type EstimateLineReviewState,
  type EstimatePricingMode,
  type EstimateStatus,
} from "@/db/schema/estimate";
import { estimateLineModifier } from "@/db/schema/conditions";
import { measurementReport } from "@/db/schema/measurement";
import { assembly, assemblyItem, assemblyVariable, crew, priceBookItem, type CostComponentCents } from "@/db/schema/pricebook";
import { property } from "@/db/schema/property";
import { scopedToAssignments, seesWholeCompany, type Session } from "@/lib/auth";
import { isChanged } from "@/lib/patch";
import { recordDispositionInTx } from "@/modules/ai/events";
import { writeAudit } from "@/modules/audit";
import { evaluateFormula, FormulaError } from "@/modules/pricebook/formula";
import { evaluateCondition, parseConditionPredicate, ALWAYS } from "@/modules/pricebook/conditions";
import { itemCrewHoursPerUnit, resolveAssemblyScope, type AssemblyScope } from "@/modules/pricebook";
import { AI_DRAFT_STALE_THRESHOLD_MS, isAiDraftStale } from "./draft-staleness";
import {
  applyWasteToQuantity,
  lineLaborHours,
  loadLinePricingContext,
  measurementFormulaValues,
  priceLine,
  writeLineModifiersInTx,
  type LinePricingContext,
  type PricedLine,
} from "./line-pricing";
import {
  computeEstimateTotals,
  lineAmountsFromRow,
  pricingContextFromEstimate,
  recomputeEstimateTotalsInTx,
  type EstimatePricingRow,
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
      | "soft_deleted"
      /** A supplied component split that disagrees with a supplied total. The components decide; saying so beats guessing. */
      | "invalid_components"
      /**
       * FR-021: estimate-level overhead and profit CANNOT be combined with
       * per-line markup — they are two ways of recovering the same margin and
       * carrying both double-counts it. The code contracts/api.md §2 names,
       * raised in three directions: setting `cost_plus` while lines carry
       * markup, writing a markup onto a `cost_plus` estimate, and setting a
       * non-neutral overhead/profit on a `line_markup` one. Every one of them
       * names what blocks it.
       */
      | "markup_conflict"
      /** An action this session's role may not take (mirrors `PriceBookDomainError`'s code of the same name). */
      | "forbidden",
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
 * applies to the list queries): `owner_office` and `estimator` can see/touch
 * every estimate in the company (`seesWholeCompany` — an estimator's job IS
 * the company's pricing, and data-model.md section 8 ticks them where it says
 * "assigned only" for sales); `sales` can see/touch only estimates they
 * created, unchanged (FR-029h). This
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
  return seesWholeCompany(session.role) || estimateRow.createdBy === session.userId;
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
        .select({
          taxRateBps: company.taxRateBps,
          pricingMode: company.pricingMode,
          overheadMethod: company.overheadMethod,
          overheadRateCentsPerHour: company.overheadRateCentsPerHour,
          overheadBps: company.overheadBps,
          profitMethod: company.profitMethod,
          profitBps: company.profitBps,
          contingencyBps: company.contingencyBps,
          taxBasis: company.taxBasis,
        })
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
          // SNAPSHOTTED, exactly as `tax_rate_bps` is (FR-021a). The
          // estimate is the record of what was quoted, so it carries its own
          // overhead rate, profit method and pricing mode from the moment it
          // exists; the company row is consulted here and never again. A
          // company that raises its overhead rate next month has not
          // repriced the bid it sent last week.
          //
          // `companyRow` is only ever absent when RLS hides the row from
          // this session, which cannot happen inside `withCompany` — but the
          // fallback is the same neutral default the columns carry, so a
          // missing row cannot invent a pricing mode either.
          ...pricingColumnsFrom(companyRow ?? NEUTRAL_PRICING),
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
export type EstimateLineWithAmounts = typeof estimateLine.$inferSelect &
  LineAmounts & {
    /**
     * contracts/api.md §1 step 18 — WHAT THIS LINE COSTS THE CUSTOMER IN THE
     * PRICED DOCUMENT, which is not always its own `customerPriceCents`.
     *
     * Under `line_markup` the two are the same number. Under `cost_plus`
     * every line's markup is zero and the margin is recovered at the
     * estimate, so a line's share of the bid is its slice of the allocated
     * subtotal — and `customerPriceCents` there is bare cost.
     *
     * A SECOND FIELD RATHER THAN AN OVERWRITE, deliberately. Giving
     * `customerPriceCents` two meanings depending on a mode is the shape that
     * already cost this codebase a corrupted labour component
     * (`laborCostCents` per-unit vs. per-line — see totals.ts). Both numbers
     * are real and a surface that wants "before O&P" can still ask for it.
     *
     * A rejected line carries 0: it is not in the document at all.
     */
    allocatedPriceCents: number;
  };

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
      // Polish audit M3: totals come from the rows ALREADY in hand via the
      // pure math (`computeEstimateTotals`), not a recompute helper that
      // re-selects the estimate + its lines — two redundant queries on the
      // builder's hottest read path. Same semantics: rejected lines are
      // excluded from every total (group-H binding decision 5).
      //
      // FILTERED ON `rawLines`, NOT ON THE MERGED OBJECTS (review N3).
      // `lineAmountsFromRow` reads a ROW; handing it `{...row, ...amounts}`
      // works only while every overlapping key is a passthrough of the same
      // value.
      //
      // THE TRAP THIS COMMENT USED TO DESCRIBE IS NOT ARMED, and saying so
      // is the honest version (review I-1). It predicted that once T036a
      // made `labor_hours` derived, feeding the merged object back through
      // `lineAmountsFromRow` would DOUBLE it. T036a derives the number at
      // WRITE time and stores it in the column; `computeLineAmounts` copies
      // it straight through (`amounts.laborHours = parsed.laborHours`,
      // totals.ts), so the merged object carries the same value the row does
      // and re-reading it is idempotent. A reviewer changed this line to
      // filter and remap the MERGED objects — the exact mutation the comment
      // claimed a test would catch — and 171 tests stayed green.
      //
      // The seam is closed, but by the shape of the data rather than by a
      // guard: `labor_hours` is a stored column, and the read path is a
      // passthrough. Filtering on `rawLines` is still right — it is the
      // narrower contract, and it is what keeps this true if a future field
      // ISN'T a passthrough — but nothing here is standing guard, and a
      // comment claiming otherwise hands the next author a guarantee that
      // does not exist.
      const counted = rawLines.filter((line) => line.reviewState !== "rejected");
      const totals: RecomputeEstimateTotalsResult = {
        // The WHOLE `LineAmounts`, not a two-field copy of it: projecting
        // out `lineLaborCostCents`/`materialPriceCents`/`laborHours`/
        // `taxable`/`lineType` here is exactly how this path came to disagree
        // with the mutation path in the first place. And the WHOLE pricing
        // context off the estimate row (`pricingContextFromEstimate`), for
        // the same reason: a read path that priced with a different overhead
        // method from the writer would show the builder one number and put
        // another on the bid.
        ...computeEstimateTotals(counted.map(lineAmountsFromRow), row.taxRateBps, pricingContextFromEstimate(row)),
        lineCount: counted.length,
      };
      // `linePriceCents` is index-aligned to `counted`, so the allocation is
      // scattered back by id rather than by position — `lines` below includes
      // the rejected rows the builder still draws, and lining two differently
      // filtered arrays up by index is how an off-by-one becomes money.
      const allocatedById = new Map(counted.map((line, index) => [line.id, totals.linePriceCents[index]!]));
      const lines = rawLines.map((line) => ({
        ...line,
        ...lineAmountsFromRow(line),
        allocatedPriceCents: allocatedById.get(line.id) ?? 0,
      }));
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

// --- Estimate-level pricing: the mode, and the invariant that makes it one ---------

/**
 * The neutral pricing row — `line_markup`, no overhead, no contingency, no
 * profit, tax on the full subtotal. Byte-for-byte the column defaults
 * migration 0050 gives every existing `estimate` and `company`, stated once
 * here so "neutral" has a single definition the tests can point at (FR-038b).
 */
export const NEUTRAL_PRICING: EstimatePricingRow = {
  pricingMode: "line_markup",
  overheadMethod: "none",
  overheadRateCentsPerHour: 0,
  overheadBps: 0,
  profitMethod: "markup",
  profitBps: 0,
  contingencyBps: 0,
  taxBasis: "full_subtotal",
};

/**
 * The eight pricing columns lifted off whatever row carries them — `company`
 * when an estimate is created, the previous `estimate` when it is revised.
 *
 * A FUNCTION RATHER THAN A SPREAD AT EACH SITE. There are two writers and
 * both must copy all eight; a site that copies seven leaves the eighth at its
 * column default, which is a silently DIFFERENT price rather than an error.
 * This one returns the whole `EstimatePricingRow`, so a ninth column added
 * later fails to compile here instead of being quietly dropped.
 */
function pricingColumnsFrom(row: EstimatePricingRow): EstimatePricingRow {
  return {
    pricingMode: row.pricingMode,
    overheadMethod: row.overheadMethod,
    overheadRateCentsPerHour: row.overheadRateCentsPerHour,
    overheadBps: row.overheadBps,
    profitMethod: row.profitMethod,
    profitBps: row.profitBps,
    contingencyBps: row.contingencyBps,
    taxBasis: row.taxBasis,
  };
}

/** A line that blocks a switch to `cost_plus`, named the way an estimator would find it. */
export interface MarkupBearingLine {
  id: string;
  position: number;
  description: string;
  markupBps: number;
}

function describeMarkupLines(lines: MarkupBearingLine[]): string {
  return lines
    .map((line) => `line ${line.position} "${line.description}" (${(line.markupBps / 100).toFixed(2)}%)`)
    .join(", ");
}

/**
 * Every non-rejected line on this estimate that carries a markup. Rejected
 * lines are excluded for the same reason they are excluded from every total:
 * they are deleted, and a deleted line's margin is not a margin anyone
 * entered deliberately.
 */
async function markupBearingLinesInTx(tx: DatabaseTransaction, estimateId: string): Promise<MarkupBearingLine[]> {
  return tx
    .select({
      id: estimateLine.id,
      position: estimateLine.position,
      description: estimateLine.description,
      markupBps: estimateLine.markupBps,
    })
    .from(estimateLine)
    .where(
      and(
        eq(estimateLine.estimateId, estimateId),
        ne(estimateLine.reviewState, "rejected"),
        ne(estimateLine.markupBps, 0),
      ),
    )
    .orderBy(estimateLine.position);
}

export interface SetPricingModeParams {
  estimateId: string;
  pricingMode: EstimatePricingMode;
}

export interface SetPricingModeResult {
  changed: boolean;
  totals: RecomputeEstimateTotalsResult;
}

/**
 * T061 / FR-021 — THE MODE INVARIANT, ENFORCED RATHER THAN DOCUMENTED.
 *
 * Per-line markup and estimate-level overhead-and-profit are two ways of
 * recovering the same margin. An estimate carrying both charges it twice,
 * and nothing downstream would point at the double-count: the number is
 * simply high, on a bid a general contractor levels against three other
 * subs. So this is a MODE, and switching into `cost_plus` is refused while
 * any line still carries a markup — **naming the lines**, because "some line
 * has a markup" on a forty-line estimate is a refusal an estimator cannot
 * act on (contracts/api.md §2's error contract: "a domain refusal names what
 * is required").
 *
 * IT DOES NOT ZERO THEM ITSELF. A markup is a number a human typed, and
 * silently clearing forty of them to make a settings toggle succeed is the
 * exact silent money movement FR-021a rejects one level up.
 *
 * Owner/office only, and guarded like every other line write: the estimate is
 * locked once approved, since changing the mode reprices the whole document.
 */
export async function setPricingMode(
  session: Session,
  params: SetPricingModeParams,
  db?: Database,
): Promise<SetPricingModeResult> {
  if (session.role !== "owner_office") {
    throw new EstimateDomainError(
      `setPricingMode: changing how an estimate recovers margin requires the owner/office role (this session is "${session.role}").`,
      "forbidden",
    );
  }
  return withCompany(
    session.companyId,
    async (tx) => {
      const estRow = await requireEstimate(tx, session, params.estimateId, { forUpdate: true });
      assertEditable(estRow.status, params.estimateId);

      if (params.pricingMode === "cost_plus") {
        const blocking = await markupBearingLinesInTx(tx, params.estimateId);
        if (blocking.length > 0) {
          throw new EstimateDomainError(
            `Estimate ${params.estimateId} cannot use cost-plus pricing while ${blocking.length} line(s) carry a markup: ` +
              `${describeMarkupLines(blocking)}. Estimate-level overhead and profit would charge that margin a second time — ` +
              `clear those markups first, deliberately, or keep per-line pricing.`,
            "markup_conflict",
          );
        }
      } else if (!isNeutralOverheadAndProfit(estRow)) {
        // THE SAME REFUSAL POINTING THE OTHER WAY, and it is not symmetry for
        // its own sake. Under `line_markup` the estimate-level three are zero
        // by contract (contracts/api.md §1 step 18), so switching back while
        // they are set would silently stop charging an overhead recovery an
        // estimator entered — a total that drops with nothing saying why.
        // Without this, `setEstimatePricing`'s guard is one hop from being
        // walked around.
        throw new EstimateDomainError(
          `Estimate ${params.estimateId} cannot go back to per-line pricing while it carries estimate-level overhead, ` +
            `contingency or profit (overhead ${estRow.overheadMethod}, ${estRow.overheadBps} bps / ` +
            `${estRow.overheadRateCentsPerHour} c/h, contingency ${estRow.contingencyBps} bps, profit ${estRow.profitBps} bps). ` +
            `Per-line pricing does not apply them, so the estimate's total would fall with nothing to point at. ` +
            `Clear them first, deliberately.`,
          "markup_conflict",
        );
      }

      // The no-op-write rule this codebase paid for four times: a mode that
      // did not move writes nothing and audits nothing.
      if (!isChanged(estRow.pricingMode, params.pricingMode)) {
        return { changed: false, totals: await recomputeEstimateTotalsInTx(tx, params.estimateId) };
      }

      await tx
        .update(estimate)
        .set({ pricingMode: params.pricingMode })
        .where(eq(estimate.id, params.estimateId));

      await writeAudit(tx, {
        companyId: session.companyId,
        entityType: "estimate",
        entityId: params.estimateId,
        action: "pricing_mode_changed",
        actorUserId: session.userId,
        previousValue: { pricingMode: estRow.pricingMode },
        newValue: { pricingMode: params.pricingMode },
      });

      return { changed: true, totals: await recomputeEstimateTotalsInTx(tx, params.estimateId) };
    },
    db,
  );
}

/**
 * The estimate-level rates themselves (FR-017, FR-022) — overhead method and
 * rate, profit method and rate, contingency, tax basis. Every field optional;
 * an omitted one is left where it is.
 *
 * The pricing MODE is not settable here: it has its own invariant and its own
 * function above, and folding the two together would let one call both switch
 * the mode and set the rates, with the refusal having to describe two
 * different problems at once.
 */
const estimatePricingPatchSchema = z
  .object({
    overheadMethod: z.enum(ESTIMATE_OVERHEAD_METHODS).optional(),
    overheadRateCentsPerHour: z.number().int().min(0).optional(),
    overheadBps: z.number().int().min(0).optional(),
    profitMethod: z.enum(ESTIMATE_PROFIT_METHODS).optional(),
    profitBps: z.number().int().min(0).optional(),
    contingencyBps: z.number().int().min(0).optional(),
    taxBasis: z.enum(ESTIMATE_TAX_BASES).optional(),
  })
  .strict();
export type EstimatePricingPatch = z.input<typeof estimatePricingPatchSchema>;

export interface SetEstimatePricingParams {
  estimateId: string;
  patch: EstimatePricingPatch;
}

/**
 * FR-017 / FR-022 — the estimate's own overhead, profit, contingency and tax
 * basis.
 *
 * THE OTHER HALF OF FR-021, and the reason `computeEstimateTotals` is allowed
 * to report overhead/contingency/profit as zero under `line_markup` the way
 * contracts/api.md §1 step 18 says it must. That parenthetical would
 * otherwise be a trap — an estimator types a 10% contingency, the math
 * ignores it, and nothing says so. Here the state simply cannot be reached:
 * a non-neutral rate on a `line_markup` estimate is refused, naming the mode
 * it needs.
 *
 * A margin of 100% or more is refused for its own reason: step 17's margin
 * formula divides by `10000 - profit_bps`, so it has no answer at all rather
 * than a very large one.
 */
export async function setEstimatePricing(
  session: Session,
  params: SetEstimatePricingParams,
  db?: Database,
): Promise<SetPricingModeResult> {
  if (session.role !== "owner_office") {
    throw new EstimateDomainError(
      `setEstimatePricing: overhead and profit settings require the owner/office role (this session is "${session.role}").`,
      "forbidden",
    );
  }
  const patch = estimatePricingPatchSchema.parse(params.patch);

  return withCompany(
    session.companyId,
    async (tx) => {
      const estRow = await requireEstimate(tx, session, params.estimateId, { forUpdate: true });
      assertEditable(estRow.status, params.estimateId);

      const changes: Partial<typeof estimate.$inferInsert> = {};
      const previous: Record<string, unknown> = {};
      for (const key of [
        "overheadMethod",
        "overheadRateCentsPerHour",
        "overheadBps",
        "profitMethod",
        "profitBps",
        "contingencyBps",
        "taxBasis",
      ] as const) {
        if (isChanged(estRow[key], patch[key])) {
          // eslint-disable-next-line @typescript-eslint/no-explicit-any -- one assignment per key, each already narrowed by `isChanged`
          (changes as any)[key] = patch[key];
          previous[key] = estRow[key];
        }
      }
      if (Object.keys(changes).length === 0) {
        return { changed: false, totals: await recomputeEstimateTotalsInTx(tx, params.estimateId) };
      }

      const merged = { ...pricingColumnsFrom(estRow), ...changes } as EstimatePricingRow;
      if (merged.profitMethod === "margin" && merged.profitBps >= 10_000) {
        throw new EstimateDomainError(
          `A profit MARGIN of ${(merged.profitBps / 100).toFixed(2)}% has no price — a margin is cost / (1 - margin), ` +
            `so 100% divides by zero and anything above it goes negative. Use a markup, or a margin below 100%.`,
          "invalid_components",
        );
      }
      if (estRow.pricingMode === "line_markup" && !isNeutralOverheadAndProfit(merged)) {
        throw new EstimateDomainError(
          `Estimate ${params.estimateId} prices with per-line markup, so estimate-level overhead, contingency and profit ` +
            `are not applied to it — setting them here would show a figure the total does not charge. Switch the estimate ` +
            `to cost-plus pricing first (which requires every line markup at zero), or leave these at zero.`,
          "markup_conflict",
        );
      }

      await tx.update(estimate).set(changes).where(eq(estimate.id, params.estimateId));
      await writeAudit(tx, {
        companyId: session.companyId,
        entityType: "estimate",
        entityId: params.estimateId,
        action: "pricing_changed",
        actorUserId: session.userId,
        previousValue: previous,
        newValue: changes,
      });

      return { changed: true, totals: await recomputeEstimateTotalsInTx(tx, params.estimateId) };
    },
    db,
  );
}

/**
 * "Nothing here moves money on its own." The tax basis is deliberately NOT
 * part of this test: it narrows what is taxed rather than adding a second
 * recovery of margin, so it is legitimate under either mode (FR-022 —
 * a contractor in a materials-only state needs it whatever their pricing mode
 * is).
 */
function isNeutralOverheadAndProfit(row: EstimatePricingRow): boolean {
  return (
    row.overheadMethod === "none" &&
    row.overheadRateCentsPerHour === 0 &&
    row.overheadBps === 0 &&
    row.profitBps === 0 &&
    row.contingencyBps === 0
  );
}

/** An estimate that blocks a company-level switch to `cost_plus` (FR-021a). */
export interface MarkupBearingEstimate {
  id: string;
  revision: number;
  status: EstimateStatus;
  markupLineCount: number;
}

export interface SetCompanyPricingModeResult {
  changed: boolean;
  pricingMode: EstimatePricingMode;
}

/**
 * T067c / FR-021a — SWITCHING THE COMPANY DEFAULT, and the two halves of that
 * requirement that pull in opposite directions.
 *
 * "System MUST refuse the switch and name the estimates that block it, rather
 * than silently zeroing a margin someone entered deliberately" — that is this
 * refusal. "Existing estimates MUST retain the pricing mode they were created
 * under" — that is NOT enforced here at all, and could not be: it is the
 * snapshot on `estimate.pricing_mode` (`createEstimate`, `newRevision`), the
 * same materialisation rule that governs `tax_rate_bps`, derived labour and
 * the condition factors on a priced line. A company setting read at compute
 * time would retroactively reprice approved work, which is the silent money
 * movement `audit_log` exists to prevent, and no refusal on the settings page
 * would stop it.
 *
 * WHICH ESTIMATES BLOCK IT, and why not all of them. The set is the estimates
 * somebody is still working on — `draft` and `review`, not soft-deleted —
 * that carry a per-line markup. An APPROVED estimate is locked
 * (`assertEditable`) and keeps its own snapshotted mode forever, so the
 * switch cannot reach it and naming it would only make the refusal
 * unsatisfiable: a company with any history at all would never be able to
 * change this setting, which is a product that refuses rather than a product
 * that protects. Recorded here because it is a judgement, not a reading.
 */
export async function setCompanyPricingMode(
  session: Session,
  pricingMode: EstimatePricingMode,
  db?: Database,
): Promise<SetCompanyPricingModeResult> {
  if (session.role !== "owner_office") {
    throw new EstimateDomainError(
      `setCompanyPricingMode: the company's pricing default requires the owner/office role (this session is "${session.role}").`,
      "forbidden",
    );
  }
  return withCompany(
    session.companyId,
    async (tx) => {
      const [companyRow] = await tx
        .select({ pricingMode: company.pricingMode })
        .from(company)
        .where(eq(company.id, session.companyId))
        .limit(1)
        .for("update");
      if (!companyRow) {
        throw new EstimateDomainError(`Company ${session.companyId} not found`, "not_found");
      }

      if (pricingMode === "cost_plus") {
        const blocking = await tx
          .select({
            id: estimate.id,
            revision: estimate.revision,
            status: estimate.status,
            markupLineCount: sql<number>`count(${estimateLine.id})::int`,
          })
          .from(estimate)
          .innerJoin(
            estimateLine,
            and(
              eq(estimateLine.estimateId, estimate.id),
              ne(estimateLine.reviewState, "rejected"),
              ne(estimateLine.markupBps, 0),
            ),
          )
          .where(and(isNull(estimate.deletedAt), ne(estimate.status, "approved")))
          .groupBy(estimate.id, estimate.revision, estimate.status)
          .orderBy(estimate.id);

        if (blocking.length > 0) {
          throw new EstimateDomainError(
            `This company cannot switch to estimate-level pricing while ${blocking.length} open estimate(s) carry per-line markup: ` +
              `${blocking.map((row) => `${row.id} (rev ${row.revision}, ${row.status}, ${row.markupLineCount} line(s))`).join(", ")}. ` +
              `Clear those markups deliberately, or approve the estimates — approved work keeps the pricing mode it was created under.`,
            "markup_conflict",
          );
        }
      }

      if (!isChanged(companyRow.pricingMode, pricingMode)) {
        return { changed: false, pricingMode };
      }

      await tx.update(company).set({ pricingMode }).where(eq(company.id, session.companyId));
      await writeAudit(tx, {
        companyId: session.companyId,
        entityType: "company",
        entityId: session.companyId,
        action: "pricing_mode_changed",
        actorUserId: session.userId,
        previousValue: { pricingMode: companyRow.pricingMode },
        newValue: { pricingMode },
      });
      return { changed: true, pricingMode };
    },
    db,
  );
}

/**
 * FR-021 from the line's side: a `cost_plus` estimate cannot accept a line
 * markup at all. Without it the invariant is only checked at the moment the
 * mode is set — an estimator switches to cost-plus with clean lines and then
 * types 20% into one, and the estimate is back to charging margin twice with
 * nothing having refused.
 */
/**
 * FR-021 FOR A MARKUP NOBODY TYPED: the markup a CATALOG-SOURCED line carries
 * on this estimate. Zero under `cost_plus`, the catalog's own figure
 * otherwise.
 *
 * AND WHAT HAPPENS WHEN THE CATALOG ROW HAS NO FIGURE — the third argument,
 * and the open product question review J HIGH 3a asked (fix round). The two
 * catalog-sourced writers answered it differently: the AI draft fell back to
 * `company.default_markup_bps` and "Insert assembly" fell back to `0`, so one
 * $100.00 item billed 14073 through "Draft with AI" and 10825 through "Insert
 * assembly", on the same roof, from the same row.
 *
 * THE ANSWER IS THE COMPANY DEFAULT, and it is recorded here because it is a
 * decision rather than an alignment. `price_book_item.default_markup_bps` is
 * NULLABLE and is null for the ordinary case — a row imported from a
 * supplier's price list with no markup column (`src/modules/import/index.ts`
 * writes `null` there). A `?? 0` on that row bills the item AT COST, silently,
 * on the highest-volume path into an estimate; the company default exists in
 * Settings for exactly this, and it had precisely one reader in the whole
 * product before this change. A contractor who set 30% in Settings and imported
 * a price list meant 30%, not free.
 *
 * `addLine`/`updateLine` REFUSE a markup on a cost-plus estimate, because a
 * human typed that number and being told is better than being corrected.
 * "Insert assembly" and the AI draft are not that: the figure comes off
 * `price_book_item.default_markup_bps` (or the company default) with nobody
 * asked, and refusing would mean a cost-plus estimate cannot take a catalog
 * item at all — the seed company's default is 3500 bps, so that is EVERY
 * item, on the two highest-volume paths into an estimate.
 *
 * SO IT WRITES ZERO, AND THAT MOVES NO MONEY. Under `cost_plus` the
 * allocation ignores line markup entirely (contracts/api.md §1 step 18), so
 * this changes no total on the estimate it is written to. What it changes is
 * the STORED state: before this, `insertAssembly` wrote 3500 bps onto an
 * estimate `addLine` had just refused it on — the state the invariant
 * declares impossible, where `setPricingMode('cost_plus')` would refuse the
 * estimate it is already on and a switch back to `line_markup` would charge a
 * margin nobody typed.
 *
 * Every writer of `estimate_line.markup_bps` is enumerated in
 * `markup-writers.test.ts`, which fails when a new one appears, and both
 * catalog-sourced writers are driven over one input and compared column by
 * column in `line-writers.test.ts`.
 */
export function catalogMarkupFor(
  estRow: { pricingMode: EstimatePricingMode },
  itemDefaultMarkupBps: number | null,
  companyDefaultMarkupBps: number,
): number {
  if (estRow.pricingMode === "cost_plus") return 0;
  return itemDefaultMarkupBps ?? companyDefaultMarkupBps;
}

function assertMarkupAllowed(estRow: { id: string; pricingMode: EstimatePricingMode }, markupBps: number): void {
  if (markupBps !== 0 && estRow.pricingMode === "cost_plus") {
    throw new EstimateDomainError(
      `Estimate ${estRow.id} prices cost-plus: overhead and profit are applied to the whole estimate, so a line markup of ` +
        `${(markupBps / 100).toFixed(2)}% would charge that margin twice. Set the markup to zero, or switch the estimate to per-line pricing.`,
      "markup_conflict",
    );
  }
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
  /**
   * The catalog row this line is priced from, when there is one (T036). It
   * is what lets a manually added line carry a real component split — and
   * therefore what lets a condition apply to it at all, since a condition
   * multiplies a component and an unattributed total has none.
   *
   * It also closes the FR-008 blind spot from the other end: with the item
   * recorded, `getProposalReadinessInTx` can name the line rather than
   * over-approximating across a whole assembly.
   */
  priceBookItemId: z.string().uuid().nullable().optional(),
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
const lineComponentsSchema = z.object({
  materialCostCents: z.number().int().min(0),
  laborCostCents: z.number().int().min(0),
  equipmentCostCents: z.number().int().min(0),
  subCostCents: z.number().int().min(0),
  otherCostCents: z.number().int().min(0),
});

const estimateLinePatchSchema = z.object({
  description: z.string().trim().min(1).optional(),
  quantity: z.number().finite().min(0).optional(),
  unit: z.string().trim().min(1).optional(),
  unitCostCents: z.number().int().min(0).optional(),
  markupBps: z.number().int().min(0).optional(),
  source: z.string().trim().min(1).optional(),
  confidence: z.enum(["high", "medium", "low"]).nullable().optional(),
  reviewState: z.enum(["unreviewed", "accepted", "edited", "rejected"]).optional(),
  // --- T043, the line editor's own fields ------------------------------
  /**
   * AN EXPLICIT COMPONENT SPLIT, which is what turns a typed total back into
   * something a condition could reach. `unit_cost_cents` becomes its sum and
   * `cost_unclassified` becomes false, because somebody has now said what
   * part of it was labour.
   *
   * It does NOT re-apply conditions. The five numbers are the estimator's
   * final answer for this line, and multiplying them by a steep-slope band
   * they did not ask for would move a figure they had just typed. The
   * recorded modifiers are cleared for the same reason a typed total clears
   * them: they described a catalog price this line no longer carries.
   */
  components: lineComponentsSchema.optional(),
  /**
   * The PRE-waste quantity, with `wasteBps` beside it. Supplying either
   * derives `quantity` through `applyWasteToQuantity` — the same step-3
   * arithmetic the assembly path uses — rather than letting the two drift
   * apart. Supplying `quantity` DIRECTLY still means "this is the billed
   * figure", and sets `base_quantity = quantity, waste_bps = 0` (FR-014).
   */
  baseQuantity: z.number().finite().min(0).optional(),
  wasteBps: z.number().int().min(0).optional(),
  lineType: z.enum(ESTIMATE_LINE_TYPES).optional(),
  taxable: z.boolean().optional(),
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

/**
 * The catalog row a line names, plus the crew behind its derived labour —
 * everything `priceLine` needs about the item. Returns nulls for a line with
 * no catalog reference, which is the ordinary case for a typed total.
 */
async function loadCatalogRow(
  tx: DatabaseTransaction,
  priceBookItemId: string | null | undefined,
): Promise<{ item: typeof priceBookItem.$inferSelect | null; crewRow: typeof crew.$inferSelect | null }> {
  if (!priceBookItemId) return { item: null, crewRow: null };
  // SOFT-DELETED ROWS ARE NOT A PRICE (review I-3). `insertAssembly` has
  // always filtered them; this path did not, so soft-deleting a catalog row
  // and then editing a line's quantity re-derived the line from the row the
  // contractor had just retired. Reachable today through the builder's Save.
  // A line already priced from it keeps its snapshot — deleting a catalog
  // row is not supposed to reach back into an estimate (dispositions.ts says
  // the same thing about the FR-008 gate) — it simply stops being a source
  // for a fresh derivation.
  const [item] = await tx
    .select()
    .from(priceBookItem)
    .where(and(eq(priceBookItem.id, priceBookItemId), isNull(priceBookItem.deletedAt)))
    .limit(1);
  if (!item) return { item: null, crewRow: null };
  if (!item.crewId) return { item, crewRow: null };
  const [crewRow] = await tx.select().from(crew).where(eq(crew.id, item.crewId)).limit(1);
  return { item, crewRow: crewRow ?? null };
}

export async function addLine(session: Session, params: AddLineParams, db?: Database): Promise<AddLineResult> {
  const parsed = estimateLineInputSchema.parse(params.line);
  return withCompany(
    session.companyId,
    async (tx) => {
      const estRow = await requireEstimate(tx, session, params.estimateId, { forUpdate: true });
      assertEditable(estRow.status, params.estimateId);
      assertMarkupAllowed(estRow, parsed.markupBps);

      const position = await nextPosition(tx, params.estimateId);

      // T036: a line priced from a catalog row inherits its component split
      // (and therefore can carry a condition); a typed total is attributed
      // to `other` and FLAGGED — never left as five zeros silently claiming
      // to be a classified split.
      const { item, crewRow } = await loadCatalogRow(tx, parsed.priceBookItemId);
      const attribution =
        item && item.unitCostCents === parsed.unitCostCents
          ? lineCostFromCatalogItem(item, parsed.unitCostCents)
          : unclassifiedLineCost(parsed.unitCostCents);

      const context = await loadLinePricingContext(tx, estRow.measurementReportId);
      const priced = priceLine(
        {
          item,
          crewRow,
          // A manually typed quantity IS the final quantity (FR-014,
          // contracts/api.md §2): no waste on top of a number an estimator
          // typed, and `base_quantity = quantity`.
          baseQuantity: parsed.quantity,
          manualQuantity: true,
          unit: parsed.unit,
          base: attribution,
          costUnclassified: attribution.costUnclassified,
        },
        context,
      );

      const [row] = await tx
        .insert(estimateLine)
        .values({
          companyId: session.companyId,
          estimateId: params.estimateId,
          position,
          description: parsed.description,
          quantity: priced.quantity,
          baseQuantity: priced.baseQuantity,
          wasteBps: priced.wasteBps,
          unit: parsed.unit,
          unitCostCents: priced.unitCostCents,
          ...priced.components,
          costUnclassified: priced.costUnclassified,
          laborHours: priced.laborHours,
          priceBookItemId: item?.id ?? null,
          // FR-022 — see the same line in `insertAssembly`. A line with no
          // catalog row behind it stays taxable, which is what every line
          // written before the flag existed effectively was.
          taxable: item?.taxable ?? true,
          markupBps: parsed.markupBps,
          confidence: parsed.confidence ?? null,
          source: parsed.source,
          reviewState: parsed.reviewState ?? "accepted",
          updatedBy: session.userId,
        })
        .returning({ id: estimateLine.id });
      if (!row) {
        throw new Error("addLine: insert returned no row");
      }

      await writeLineModifiersInTx(tx, session.companyId, row.id, priced.applied);

      await writeAudit(tx, {
        companyId: session.companyId,
        entityType: "estimate_line",
        entityId: row.id,
        action: "created",
        actorUserId: session.userId,
        // WHAT LANDED, not what was asked for (review M-2). `parsed`
        // carries the caller's unit cost; the row gets the post-condition
        // one, and on a steep roof those differ by every band that fired.
        // Constitution VII's "what" is the write, not the request — the
        // request is recoverable from it and the conditions beside it.
        newValue: {
          ...parsed,
          unitCostCents: priced.unitCostCents,
          quantity: priced.quantity,
          baseQuantity: priced.baseQuantity,
          wasteBps: priced.wasteBps,
          // Review M-1: a zero waste is explainable rather than merely
          // absent. "This item does not take waste" and "its formula
          // already applied it" are different facts, and neither is
          // reconstructible from a 0 in a column.
          wasteReason: priced.wasteReason,
          laborHours: priced.laborHours,
          requestedUnitCostCents: parsed.unitCostCents,
          appliedConditions: priced.applied.map((m) => m.code),
        },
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
  /**
   * Set ONLY when an edit that did not touch the cost nevertheless moved the
   * unit cost, because re-deriving the line from its catalog row picked up a
   * price that had changed since the line was inserted (review I-3).
   *
   * Measured, and it is not small: a $75.00 line with a 10% storey band sat
   * at $82.50; the catalog moved to $95.00; the estimator changed the
   * quantity from 20 to 21 and the subtotal went $1,650.00 -> $2,194.50,
   * where the quantity alone accounts for $1,732.50. A $462.00 jump, +26.7%,
   * arriving on an act the estimator understood as "change a quantity", with
   * `review_state` untouched and nothing on screen saying so.
   *
   * The re-derivation itself is necessary — see the docstring in
   * `updateLineInTx` — so the answer is not to stop doing it but to stop
   * doing it silently. Returned rather than merely audited, because the
   * audit row is nowhere the estimator is looking.
   */
  unitCostChange?: { fromCents: number; toCents: number };
}

export interface UpdateLineInTxResult extends LineMutationResult {
  /** The line's row BEFORE this update — callers (dispositions.ts's `editLine`) need `aiEventId`/`estimateId` off of it without a second query. */
  existing: typeof estimateLine.$inferSelect;
}

/**
 * Did this edit move the unit cost without the caller asking it to? The
 * caller-supplied cost is excluded on purpose: an estimator who typed a new
 * price does not need telling that the price changed.
 */
function unitCostMovement(
  existing: typeof estimateLine.$inferSelect,
  changes: Partial<typeof estimateLine.$inferInsert>,
  callerSuppliedCost: boolean,
): { fromCents: number; toCents: number } | undefined {
  if (callerSuppliedCost) return undefined;
  if (changes.unitCostCents === undefined || changes.unitCostCents === existing.unitCostCents) return undefined;
  return { fromCents: existing.unitCostCents, toCents: changes.unitCostCents };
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
  // `confidence` is nullable (an absent key and an explicit `null` stay
  // distinguishable), and `quantity` is `numeric(12,3)` in `mode: "number"`
  // (a JS number on both sides). Its `jsonb` rule no longer has a subject on
  // this table — `cost_breakdown` was dropped by migration 0049 — and is
  // exercised against `condition_modifier.condition` instead.
  const changes: Partial<typeof estimateLine.$inferInsert> = {};
  if (isChanged(existing.description, parsedPatch.description)) changes.description = parsedPatch.description;
  if (isChanged(existing.quantity, parsedPatch.quantity)) changes.quantity = parsedPatch.quantity;
  if (isChanged(existing.unit, parsedPatch.unit)) changes.unit = parsedPatch.unit;
  if (isChanged(existing.unitCostCents, parsedPatch.unitCostCents)) changes.unitCostCents = parsedPatch.unitCostCents;
  if (isChanged(existing.markupBps, parsedPatch.markupBps)) {
    // FR-021, from the line's side. Gated on `isChanged` like every other
    // field here, so a form that re-posts a cost-plus line's existing zero —
    // or its pre-existing markup, on a line that was written before the mode
    // changed — is not turned into a refusal by the act of pressing Save.
    assertMarkupAllowed(estRow, parsedPatch.markupBps);
    changes.markupBps = parsedPatch.markupBps;
  }
  if (isChanged(existing.source, parsedPatch.source)) changes.source = parsedPatch.source;
  if (isChanged(existing.confidence, parsedPatch.confidence)) changes.confidence = parsedPatch.confidence;
  if (isChanged(existing.reviewState, parsedPatch.reviewState)) changes.reviewState = parsedPatch.reviewState;
  if (isChanged(existing.lineType, parsedPatch.lineType)) changes.lineType = parsedPatch.lineType;
  if (isChanged(existing.taxable, parsedPatch.taxable)) changes.taxable = parsedPatch.taxable;

  // A moved cost must move its components with it, or the sum CHECK
  // (migration 0048) rejects the UPDATE outright. Two ways that can happen,
  // and they are opposite acts:
  //
  //   - A SUPPLIED SPLIT (T043's component editor). Somebody has now said
  //     what part of this cost is labour, so `unit_cost_cents` becomes the
  //     sum and `cost_unclassified` becomes false. This is how a typed total
  //     is turned back into something the "why is this number" panel and
  //     per-labour-hour overhead can read.
  //   - A TYPED TOTAL. Whatever split the line carried came from a catalog
  //     row it is no longer priced at, so the honest result is `other`,
  //     flagged (contracts/api.md §2).
  //
  // Every block below reads off `changes`, never `parsedPatch`, so it
  // inherits `isChanged`'s verdict verbatim: a re-posted identical cost,
  // split or quantity still writes nothing at all.
  const suppliedComponents = parsedPatch.components;
  // DID THE SPLIT ACTUALLY MOVE, or was it merely posted? The drawer posts all
  // five components on every Save, exactly as it posts the waste factor, the
  // line type and the tax flag, so key PRESENCE says nothing about whether a
  // human touched a cost. Keying off presence is what made a line-type edit
  // delete the line's whole condition snapshot (review C1); this is the shape
  // `updatePriceBookItem` already uses one file over, for the same reason.
  let componentsMoved = false;
  if (suppliedComponents !== undefined) {
    const sum =
      suppliedComponents.materialCostCents +
      suppliedComponents.laborCostCents +
      suppliedComponents.equipmentCostCents +
      suppliedComponents.subCostCents +
      suppliedComponents.otherCostCents;
    if (parsedPatch.unitCostCents !== undefined && parsedPatch.unitCostCents !== sum) {
      throw new EstimateDomainError(
        `Estimate line ${params.estimateLineId}: the supplied components sum to ${sum} but the supplied unit cost is ${parsedPatch.unitCostCents} — they must agree, and the components are what decides.`,
        "invalid_components",
      );
    }
    if (isChanged(existing.unitCostCents, sum)) changes.unitCostCents = sum;
    for (const [column, value] of Object.entries(suppliedComponents) as [keyof CostComponentCents, number][]) {
      if (isChanged(existing[column], value)) {
        changes[column] = value;
        componentsMoved = true;
      }
    }
    // L5 — `cost_unclassified = false` is an ASSERTION that a human attributed
    // this cost, and per-labour-hour overhead (FR-038d) reads it. The drawer
    // pre-fills an unattributed line's whole cost into "Other", so without
    // this guard a Save that only changed the line type wrote the assertion on
    // a line nobody had taken apart. Attribution is the act of MOVING the
    // components ("Saving them makes this cost yours"), not of the form
    // echoing them back.
    if (componentsMoved && isChanged(existing.costUnclassified, false)) changes.costUnclassified = false;
  } else if (changes.unitCostCents !== undefined) {
    const attribution = unclassifiedLineCost(changes.unitCostCents);
    if (isChanged(existing.materialCostCents, attribution.materialCostCents)) changes.materialCostCents = attribution.materialCostCents;
    if (isChanged(existing.laborCostCents, attribution.laborCostCents)) changes.laborCostCents = attribution.laborCostCents;
    if (isChanged(existing.equipmentCostCents, attribution.equipmentCostCents)) changes.equipmentCostCents = attribution.equipmentCostCents;
    if (isChanged(existing.subCostCents, attribution.subCostCents)) changes.subCostCents = attribution.subCostCents;
    if (isChanged(existing.otherCostCents, attribution.otherCostCents)) changes.otherCostCents = attribution.otherCostCents;
    if (isChanged(existing.costUnclassified, attribution.costUnclassified)) changes.costUnclassified = attribution.costUnclassified;
  }

  // THE QUANTITY, TWO WAYS ROUND.
  //
  // A manually typed quantity sets `base_quantity = quantity, waste_bps = 0`
  // (FR-014, contracts/api.md §2) — an estimator who types 71 means 71
  // billed, not 71 before waste.
  //
  // A PRE-WASTE quantity or a waste factor works the other way: the billed
  // figure is DERIVED, through the same step-3 arithmetic (and the same
  // counted-unit rounding) the assembly path uses, so the three numbers on
  // the line cannot drift apart. That is the whole point of splitting them
  // (research.md D7): an estimator can see, defend and override the factor
  // rather than finding it multiplied into a quantity nobody can explain.
  if (changes.quantity !== undefined) {
    if (isChanged(existing.baseQuantity, changes.quantity)) changes.baseQuantity = changes.quantity;
    if (isChanged(existing.wasteBps, 0)) changes.wasteBps = 0;
  } else if (parsedPatch.baseQuantity !== undefined || parsedPatch.wasteBps !== undefined) {
    const baseQuantity = parsedPatch.baseQuantity ?? existing.baseQuantity;
    const wasteBps = parsedPatch.wasteBps ?? existing.wasteBps;
    const quantity = applyWasteToQuantity(baseQuantity, wasteBps, parsedPatch.unit ?? existing.unit);
    if (isChanged(existing.baseQuantity, baseQuantity)) changes.baseQuantity = baseQuantity;
    if (isChanged(existing.wasteBps, wasteBps)) changes.wasteBps = wasteBps;
    if (isChanged(existing.quantity, quantity)) changes.quantity = quantity;
  }

  // T036/T036a — RE-PRICE, when and only when the edit moved something the
  // price depends on.
  //
  // A QUANTITY EDIT INVALIDATES THE SNAPSHOT ROWS, which is not obvious and
  // is why it is handled here rather than left to a later task.
  // `line_delta_cents` is the change this condition made to the LINE's cost,
  // so it is a function of the quantity: leave it alone after an edit and the
  // "why is this number what it is" panel shows contributions that no longer
  // sum to the line beside them — the exact dishonesty the closure invariant
  // exists to rule out.
  //
  // RE-READING THE CATALOG IS THE ONLY AVAILABLE ANSWER, and that is a
  // stronger claim than "the right one". THE PRE-CONDITION BASE IS NOT
  // RECOVERABLE FROM THE STORED SNAPSHOT: `estimate_line_modifier` records
  // the AGGREGATE `delta_cents` per row, not the per-component breakdown, so
  // for a `target: all` modifier there is no way to invert the stored rows
  // back to the component costs each one started from. Without a base there
  // is nothing to re-apply the conditions to, and without re-applying them
  // the line deltas cannot be recomputed. So the catalog row is re-read.
  //
  // Snapshotting still protects what it is for (FR-009): an APPROVED
  // estimate, one a customer has been shown, which `assertEditable` above has
  // already refused this call on. But `assertEditable` bounds the blast
  // radius, NOT the surprise — a draft is exactly where an estimator is doing
  // arithmetic they expect to hold. So when this picks up a catalog price
  // that has moved since the line was inserted, the movement is RETURNED
  // (`LineMutationResult.unitCostChange`) for the caller to show, rather than
  // left in an audit row nobody is reading.
  //
  // A SUPPLIED SPLIT COUNTS AS A COST THE HUMAN AUTHORED, and takes the same
  // branch as a typed total: the five numbers are their final answer for this
  // line, and re-applying a steep-slope band to them would move a figure they
  // had just typed. The recorded modifiers go for the same reason a typed
  // total's do — they described a catalog price this line no longer carries.
  //
  // A SPLIT THAT DID NOT MOVE IS NOT AN AUTHORED COST (review C1). Keyed on
  // `componentsMoved` rather than on `suppliedComponents !== undefined`, so
  // this stays true to the comment above the block: every branch here reads
  // off `changes` and inherits `isChanged`'s verdict verbatim. A waste-factor
  // or line-type Save now falls through to `repricedForQuantity` — or, when it
  // moved no quantity either, leaves the snapshot exactly where it was, which
  // is what the panel prints and what the FR-010 gate reads.
  const authoredCost = changes.unitCostCents !== undefined || componentsMoved;
  const repricedForQuantity = changes.quantity !== undefined && !authoredCost;
  let priced: PricedLine | null = null;
  let clearsModifiers = false;

  if (repricedForQuantity || authoredCost) {
    const { item, crewRow } = await loadCatalogRow(tx, existing.priceBookItemId);
    const quantity = changes.quantity ?? existing.quantity;

    if (authoredCost) {
      // A cost the human authored — a typed total (attributed to `other`
      // above) or a split they entered themselves. Either way the recorded
      // conditions described a catalog price this line no longer has, so they
      // go rather than linger against a basis that is gone.
      clearsModifiers = true;
    } else if (item && !existing.costUnclassified) {
      // The one case where a true pre-condition base is recoverable: the
      // line still names its catalog row and still carries that row's split.
      // Anything else — a typed total, or a line with no catalog reference —
      // is left exactly as it is. Re-deriving THOSE from the catalog would
      // silently restore a price a human had already replaced, and
      // re-applying conditions to their stored components would compound,
      // since what is stored is already post-condition.
      const context = await loadLinePricingContext(tx, estRow.measurementReportId);
      priced = priceLine(
        {
          item,
          crewRow,
          baseQuantity: quantity,
          manualQuantity: true,
          base: lineCostFromCatalogItem(item, item.unitCostCents),
          costUnclassified: false,
        },
        context,
      );

      if (isChanged(existing.unitCostCents, priced.unitCostCents)) changes.unitCostCents = priced.unitCostCents;
      if (isChanged(existing.materialCostCents, priced.components.materialCostCents)) changes.materialCostCents = priced.components.materialCostCents;
      if (isChanged(existing.laborCostCents, priced.components.laborCostCents)) changes.laborCostCents = priced.components.laborCostCents;
      if (isChanged(existing.equipmentCostCents, priced.components.equipmentCostCents)) changes.equipmentCostCents = priced.components.equipmentCostCents;
      if (isChanged(existing.subCostCents, priced.components.subCostCents)) changes.subCostCents = priced.components.subCostCents;
      if (isChanged(existing.otherCostCents, priced.components.otherCostCents)) changes.otherCostCents = priced.components.otherCostCents;
    }

    // T036a: labour hours follow the quantity whatever happened to the cost
    // — they are a physical quantity, and per-labour-hour overhead (FR-005,
    // FR-017) divides by them. `0` for a line with no crew behind it, which
    // is the honest answer rather than a guess.
    const laborHours = lineLaborHours(quantity, item ? itemCrewHoursPerUnit(item, crewRow) : 0);
    if (isChanged(existing.laborHours, laborHours)) changes.laborHours = laborHours;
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

    if (priced || clearsModifiers) {
      // Delete-then-insert, so a condition that no longer matches disappears
      // rather than lingering with a basis from the previous price. An
      // unattributed cost produces the empty set, which correctly clears the
      // rows.
      await writeLineModifiersInTx(tx, session.companyId, params.estimateLineId, priced?.applied ?? []);
    }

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
  return { existing, totals, unitCostChange: unitCostMovement(existing, changes, authoredCost) };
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
      const { totals, unitCostChange } = await updateLineInTx(tx, session, params);
      return { totals, ...(unitCostChange ? { unitCostChange } : {}) };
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

/** An assembly item that was NOT inserted, and why — known-limitation 1.13's replacement for a line at quantity zero. */
export interface SkippedAssemblyItem {
  priceBookItemId: string;
  name: string;
  reason: string;
  /** Non-empty means the item's condition could not be EVALUATED rather than did not hold (data-model.md §7). */
  missingVars: readonly string[];
}

export interface InsertAssemblyResult {
  insertedLineIds: string[];
  /**
   * T036: items whose `assembly_item.condition` did not hold on this roof,
   * and which are therefore NOT on the estimate. Returned rather than
   * silently dropped, and recorded on the audit row — "the steep-slope adder
   * is not here because this roof is 6/12" is a different thing to tell an
   * estimator than a line at quantity zero, and a far better one than
   * nothing at all.
   *
   * EVERY ENTRY HERE IS A LINE THAT IS MISSING (review M-6). An item whose
   * stored predicate could not be READ is a different case — it is included,
   * and it goes in `conditionWarnings` below. A UI grouping by this field
   * would otherwise tell an estimator a line is absent while it sits on the
   * estimate in front of them.
   */
  skipped: SkippedAssemblyItem[];
  /**
   * Items that WERE inserted but whose condition could not be evaluated
   * because the stored predicate is malformed. Included deliberately:
   * removing money from an estimate on the strength of bad JSON is the worse
   * failure. Surfaced so the catalog gets fixed rather than the estimate
   * quietly carrying a line nobody decided on.
   */
  conditionWarnings: SkippedAssemblyItem[];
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

      // ONE projection of a measurement report into formula/predicate scope
      // (line-pricing.ts), shared with the condition evaluator — so the
      // formula's `pitch_rise` and the predicate's `pitch_rise` cannot come
      // to mean different things on the same roof.
      const formulaValues = measurementFormulaValues(measurementRow);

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

      // T036: the conditions, and the measurement they are evaluated
      // against, loaded ONCE for the whole assembly rather than per item.
      const pricingContext: LinePricingContext = await loadLinePricingContext(tx, estRow.measurementReportId);
      // FR-021, review J HIGH 3a: the fallback for a catalog row with no
      // markup of its own. Read here so `catalogMarkupFor` gets the same
      // three arguments on this path as it does on the AI draft's.
      const [companyRow] = await tx
        .select({ defaultMarkupBps: company.defaultMarkupBps })
        .from(company)
        .where(eq(company.id, session.companyId))
        .limit(1);
      const companyDefaultMarkupBps = companyRow?.defaultMarkupBps ?? 0;
      // Every crew behind a derived labour cost on this assembly's items,
      // for `labor_hours` (T036a). Fetched per distinct crew, which for a
      // real assembly is one or two rows.
      const crewById = new Map<string, typeof crew.$inferSelect>();
      for (const crewId of new Set(items.map((row) => row.priced.crewId).filter((id): id is string => id !== null))) {
        const [crewRow] = await tx.select().from(crew).where(eq(crew.id, crewId)).limit(1);
        if (crewRow) crewById.set(crewId, crewRow);
      }

      const insertedLineIds: string[] = [];
      const skipped: SkippedAssemblyItem[] = [];
      const conditionWarnings: SkippedAssemblyItem[] = [];
      /** Review M-1: why each inserted line's waste landed where it did, for the audit row. */
      const wasteReasons: { name: string; wasteBps: number; reason: string }[] = [];
      for (const row of items) {
        // THE READER `assembly_item.optional` HAS NEVER HAD (T045,
        // known-limitations 1.15). The column has said "not inserted unless
        // the estimator asks for it" since migration 0041 and nothing has
        // honoured it, which was inert only because nothing could author a
        // `true`. T045's price-book editor is where that stops being true,
        // and the failure mode is silent in the worst direction: an item
        // marked optional priced into every estimate, at full cost, with
        // nothing on screen saying it was supposed to be a choice.
        //
        // Reported like a condition that did not hold, because that is what
        // it is from the estimate's point of view — a line that is not here,
        // with a reason. Inert on every row that exists today, all of which
        // are `false`.
        if (row.item.optional) {
          skipped.push({
            priceBookItemId: row.priced.id,
            name: row.priced.name,
            reason: "it is marked optional on this assembly, so it is only added when you ask for it",
            missingVars: [],
          });
          continue;
        }

        // T036 — `assembly_item.condition`, which has been in the schema
        // since migration 0041 with nothing reading it (known-limitation
        // 1.13). A formula that evaluates to zero still produces a line at
        // zero quantity, which is right for a charge that scales to nothing
        // and wrong for an item that simply does not belong on this roof: a
        // shallow roof should not carry a steep-slope line at all, rather
        // than carry one at zero.
        //
        // An UNREADABLE condition is treated as "does not apply", and the
        // reason says so. `evaluateCondition`'s contract is that
        // `missingVars` is non-empty exactly when the verdict is unknown, so
        // the caller can tell "this roof is 6/12" apart from "nobody
        // recorded a pitch" — different things to tell an estimator about a
        // charge that is not on their estimate.
        if (row.item.condition !== null) {
          const parsed = parseConditionPredicate(row.item.condition);
          const evaluation = evaluateCondition(parsed.valid ? parsed.predicate : ALWAYS, formulaValues);
          if (parsed.valid && !evaluation.matched) {
            skipped.push({
              priceBookItemId: row.priced.id,
              name: row.priced.name,
              reason: evaluation.reason,
              missingVars: evaluation.missingVars,
            });
            continue;
          }
          if (!parsed.valid) {
            // A malformed stored predicate must not silently DROP an item —
            // that would remove money from an estimate on the strength of
            // bad JSON. Include it, and say the condition could not be read.
            // NOT in `skipped` (review M-6): that field means "not on the
            // estimate", and this item is.
            conditionWarnings.push({
              priceBookItemId: row.priced.id,
              name: row.priced.name,
              reason: `its condition could not be read (${parsed.error}), so the item was included`,
              missingVars: [],
            });
          }
        }

        let baseQuantity: number;
        try {
          baseQuantity = evaluateFormula(row.item.quantityFormula, scope.values, { scope: scope.names });
        } catch (error) {
          if (error instanceof FormulaError) {
            throw new EstimateDomainError(
              `Could not evaluate the quantity formula for "${row.priced.name}" (${row.item.quantityFormula}): ${error.message}`,
              "invalid_formula",
            );
          }
          throw error;
        }

        // T038/T036/T036a: waste on the line, conditions against the
        // measurement, and the crew-hours this line consumes.
        const priced = priceLine(
          {
            item: row.priced,
            crewRow: row.priced.crewId ? (crewById.get(row.priced.crewId) ?? null) : null,
            baseQuantity,
            base: lineCostFromCatalogItem(row.priced, row.priced.unitCostCents),
            costUnclassified: false,
            assemblyWasteBps: row.item.wasteBps,
            quantityFormula: row.item.quantityFormula,
          },
          pricingContext,
        );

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
            // Post-waste billed quantity, and the pre-waste figure it came
            // from, held separately so an estimator can see, defend and
            // override the factor (research.md D7).
            quantity: priced.quantity,
            baseQuantity: priced.baseQuantity,
            wasteBps: priced.wasteBps,
            unit: row.priced.unit,
            // Post-condition: the catalog's split (CHECK-enforced to sum)
            // with every matching condition applied, snapshotted here so a
            // later catalog change cannot alter this line.
            unitCostCents: priced.unitCostCents,
            ...priced.components,
            costUnclassified: priced.costUnclassified,
            laborHours: priced.laborHours,
            lineType: row.item.lineType,
            // FR-022, and the READER that makes the catalog's flag mean
            // something (T045). `price_book_item.taxable` has existed since
            // 0037 with nothing propagating it, so an item marked non-taxable
            // was still taxed on every estimate. `computeEstimateTotals`
            // already excludes a non-taxable LINE from the tax base; this is
            // the step that gets the fact from the catalog onto the line.
            // Inert on existing data, where every item is `true`.
            taxable: row.priced.taxable,
            // FR-021 (review M1): the catalog's default markup, or ZERO on a
            // cost-plus estimate — `catalogMarkupFor` carries the reasoning.
            // This path used to write 3500 bps onto an estimate `addLine`
            // had just refused it on. The `?? 0` that used to sit here is now
            // inside that function, as `?? companyDefaultMarkupBps` — review J
            // HIGH 3a: an item with no markup of its own billed at cost here
            // and at the company default through "Draft with AI".
            markupBps: catalogMarkupFor(estRow, row.priced.defaultMarkupBps, companyDefaultMarkupBps),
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
        await writeLineModifiersInTx(tx, session.companyId, inserted.id, priced.applied);
        wasteReasons.push({ name: row.priced.name, wasteBps: priced.wasteBps, reason: priced.wasteReason });
        insertedLineIds.push(inserted.id);
      }

      await writeAudit(tx, {
        companyId: session.companyId,
        entityType: "estimate",
        entityId: params.estimateId,
        action: "assembly_inserted",
        actorUserId: session.userId,
        newValue: {
          assemblyId: params.assemblyId,
          insertedLineIds,
          // Recorded, not merely returned: "why is there no steep-slope
          // line on this estimate" has to be answerable after the fact.
          skipped: skipped.map((item) => ({ name: item.name, reason: item.reason, missingVars: item.missingVars })),
          conditionWarnings: conditionWarnings.map((item) => ({ name: item.name, reason: item.reason })),
          // Review M-1: why each line's waste landed where it did. A zero is
          // then explainable rather than merely absent.
          waste: wasteReasons,
        },
      });

      const totals = await recomputeEstimateTotalsInTx(tx, params.estimateId);
      return { insertedLineIds, skipped, conditionWarnings, totals };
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
          // FROM THE ESTIMATE IT REVISES, NOT FROM `company` — the same rule
          // `tax_rate_bps` has always followed one line up, and FR-021a's
          // "existing estimates MUST retain the pricing mode they were
          // created under" said again for the case that most looks like a
          // creation. A revision is what a contractor makes to change a
          // quantity or a price after a walkthrough; re-reading the company's
          // current overhead rate there would silently reprice the whole job
          // because somebody visited Settings in between.
          ...pricingColumnsFrom(row),
        })
        .returning({ id: estimate.id });
      if (!newRow) {
        throw new Error("newRevision: insert returned no row");
      }

      if (lines.length > 0) {
        // T037 — CLONE THE CONDITION SNAPSHOT ROWS ALONGSIDE THE LINES.
        //
        // The five component columns already carry the post-condition cost,
        // so a revision that dropped these children would price IDENTICALLY
        // and lose only the explanation — until an estimator opened the panel
        // and found a $1,200 uplift with nothing accounting for it, or
        // anything re-derived a line from its recorded conditions. There is
        // no error message for that and nothing to grep for; the price is
        // simply lower, or unexplained, with no visible cause. Which is
        // precisely why it is the step that gets forgotten.
        //
        // ONE LINE AT A TIME, and its children with it. A single multi-row
        // `values(...)` with `.returning()` would be one round trip, and
        // pairing the returned ids back to the source lines by ARRAY POSITION
        // works in practice on Postgres for that exact shape — but it is not
        // a documented guarantee, and `applyBaselineCatalog` already refused
        // to rely on it for the same reason. Here a mispairing would attach
        // one line's reasons to another line's money, which is worse than a
        // handful of extra inserts on a rare, user-initiated action over an
        // estimate with a handful of lines.
        const modifierRows = await tx
          .select()
          .from(estimateLineModifier)
          .where(
            inArray(
              estimateLineModifier.estimateLineId,
              lines.map((line) => line.id),
            ),
          )
          .orderBy(estimateLineModifier.estimateLineId, estimateLineModifier.applyOrder, estimateLineModifier.code);
        const modifiersByLineId = new Map<string, typeof modifierRows>();
        for (const modifier of modifierRows) {
          modifiersByLineId.set(modifier.estimateLineId, [...(modifiersByLineId.get(modifier.estimateLineId) ?? []), modifier]);
        }

        for (const line of lines) {
          const [cloned] = await tx
            .insert(estimateLine)
            .values({
              companyId: session.companyId,
              estimateId: newRow.id,
              position: line.position,
              description: line.description,
              quantity: line.quantity,
              unit: line.unit,
              unitCostCents: line.unitCostCents,
              // NOT guarded, and that is the correct answer here (review M1).
              // A revision copies the previous estimate's markups AND its
              // `pricing_mode` (`pricingColumnsFrom` above) in the same
              // insert, so the pair travels together and the invariant that
              // held on the source holds on the copy. Running this figure
              // through `catalogMarkupFor` would be a no-op on every
              // reachable row — a cost-plus estimate's lines carry zero —
              // and on an unreachable one it would silently destroy a number
              // a human typed rather than surfacing that something is wrong.
              markupBps: line.markupBps,
              confidence: line.confidence,
              source: line.source,
              reviewState: line.reviewState,
              aiEventId: line.aiEventId,
              // A revision is a COPY, so every derived column comes across
              // verbatim. Recomputing them here would let a revision quietly
              // reclassify a cost a human had already split.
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
            })
            .returning({ id: estimateLine.id });
          if (!cloned) {
            throw new Error("newRevision: line clone returned no row");
          }

          const modifiers = modifiersByLineId.get(line.id) ?? [];
          if (modifiers.length === 0) continue;

          // Every field verbatim, `condition_modifier_id` included: a
          // revision records the conditions that were applied to the estimate
          // it came from, not the ones that would apply today.
          await tx.insert(estimateLineModifier).values(
            modifiers.map((modifier) => ({
              companyId: session.companyId,
              estimateLineId: cloned.id,
              conditionModifierId: modifier.conditionModifierId,
              code: modifier.code,
              name: modifier.name,
              target: modifier.target,
              factorBps: modifier.factorBps,
              applyOrder: modifier.applyOrder,
              basisCents: modifier.basisCents,
              deltaCents: modifier.deltaCents,
              lineDeltaCents: modifier.lineDeltaCents,
              reason: modifier.reason,
              source: modifier.source,
              baselineLabeled: modifier.baselineLabeled,
            })),
          );
        }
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
