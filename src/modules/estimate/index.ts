// SERVER-ONLY MODULE: writes to the database via withCompany. Under plain
// Vitest/Node the `server-only` specifier is aliased to an empty stub —
// see vitest.config.ts.
import "server-only";

import { and, desc, eq, isNull, sql } from "drizzle-orm";
import { z } from "zod";
import type { Database, DatabaseTransaction } from "@/db";
import { withCompany } from "@/db";
import { company } from "@/db/schema/company";
import {
  estimate,
  estimateLine,
  type EstimateJobType,
  type EstimateLineConfidence,
  type EstimateLineReviewState,
} from "@/db/schema/estimate";
import { measurementReport } from "@/db/schema/measurement";
import { assembly, assemblyItem, priceBookItem } from "@/db/schema/pricebook";
import { property } from "@/db/schema/property";
import { scopedToAssignments, type Session } from "@/lib/auth";
import { writeAudit } from "@/modules/audit";
import { buildFormulaValues, evaluateFormula, FormulaError } from "@/modules/pricebook/formula";
import {
  computeLineAmounts,
  recomputeEstimateTotalsInTx,
  type RecomputeEstimateTotalsResult,
} from "./totals";

/**
 * Estimate domain module (T036 binding decision 6): createEstimate,
 * per-line CRUD, assembly insert (formula-driven, from the linked
 * measurement), approve, newRevision, and the read helpers the builder UI
 * needs. FR-009: nothing here calls AI — the builder is fully usable with
 * zero AI configured.
 *
 * Approved-lock (data-model.md: "approved estimates lock line editing") is
 * enforced HERE, not just hidden in the UI — every line mutation checks
 * `assertEditable` before writing. Totals recompute inside the SAME
 * transaction as every mutation, via `recomputeEstimateTotalsInTx` (never a
 * separate nested transaction) — see totals.ts.
 */

export class EstimateDomainError extends Error {
  constructor(
    message: string,
    readonly code:
      | "not_found"
      | "locked"
      | "no_measurement_linked"
      | "forbidden"
      | "already_approved"
      | "invalid_formula"
      | "empty_assembly",
  ) {
    super(message);
    this.name = "EstimateDomainError";
  }
}

function assertEditable(status: string, estimateId: string): void {
  if (status === "approved") {
    throw new EstimateDomainError(
      `Estimate ${estimateId} is approved — create a new revision to edit its lines.`,
      "locked",
    );
  }
}

async function requireEstimate(
  tx: DatabaseTransaction,
  estimateId: string,
): Promise<typeof estimate.$inferSelect> {
  const [row] = await tx.select().from(estimate).where(eq(estimate.id, estimateId)).limit(1);
  if (!row) {
    throw new EstimateDomainError(`Estimate ${estimateId} not found`, "not_found");
  }
  return row;
}

async function nextPosition(tx: DatabaseTransaction, estimateId: string): Promise<number> {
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

/** A raw estimate_line row plus its computed (never stored — see totals.ts) cost/customer-price, for direct display in the lines table. */
export type EstimateLineWithAmounts = typeof estimateLine.$inferSelect & {
  costCents: number;
  customerPriceCents: number;
};

export interface EstimateWithLines {
  estimate: typeof estimate.$inferSelect;
  lines: EstimateLineWithAmounts[];
  totals: RecomputeEstimateTotalsResult;
}

/** The estimate, its lines (ordered by position, each with its computed amounts), and freshly recomputed totals — everything the builder UI renders in one call. */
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
      if (!row) {
        return null;
      }
      const rawLines = await tx
        .select()
        .from(estimateLine)
        .where(eq(estimateLine.estimateId, estimateId))
        .orderBy(estimateLine.position);
      const lines = rawLines.map((line) => ({
        ...line,
        ...computeLineAmounts({ quantity: line.quantity, unitCostCents: line.unitCostCents, markupBps: line.markupBps }),
      }));
      const totals = await recomputeEstimateTotalsInTx(tx, estimateId);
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
      const estRow = await requireEstimate(tx, params.estimateId);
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
          unit: parsed.unit,
          unitCostCents: parsed.unitCostCents,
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

/**
 * Update a line. Last-write-wins (data-model.md: "concurrent edits:
 * last-write-wins per line with `updated_by` attribution") — no version
 * check; `updated_by` always becomes the calling session's user. An
 * all-undefined patch is a no-op write (recomputes/returns totals, but
 * touches no columns and writes no audit row), matching the same-shaped fix
 * applied to `updatePriceBookItem`.
 */
export async function updateLine(
  session: Session,
  params: UpdateLineParams,
  db?: Database,
): Promise<LineMutationResult> {
  const parsedPatch = estimateLinePatchSchema.parse(params.patch);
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
      const estRow = await requireEstimate(tx, existing.estimateId);
      assertEditable(estRow.status, existing.estimateId);

      const changes: Partial<typeof estimateLine.$inferInsert> = {};
      if (parsedPatch.description !== undefined) changes.description = parsedPatch.description;
      if (parsedPatch.quantity !== undefined) changes.quantity = parsedPatch.quantity;
      if (parsedPatch.unit !== undefined) changes.unit = parsedPatch.unit;
      if (parsedPatch.unitCostCents !== undefined) changes.unitCostCents = parsedPatch.unitCostCents;
      if (parsedPatch.markupBps !== undefined) changes.markupBps = parsedPatch.markupBps;
      if (parsedPatch.source !== undefined) changes.source = parsedPatch.source;
      if (parsedPatch.confidence !== undefined) changes.confidence = parsedPatch.confidence;
      if (parsedPatch.reviewState !== undefined) changes.reviewState = parsedPatch.reviewState;
      if (parsedPatch.costBreakdown !== undefined) changes.costBreakdown = parsedPatch.costBreakdown;

      if (Object.keys(changes).length > 0) {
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
      }

      const totals = await recomputeEstimateTotalsInTx(tx, existing.estimateId);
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
      const estRow = await requireEstimate(tx, existing.estimateId);
      assertEditable(estRow.status, existing.estimateId);

      await tx.delete(estimateLine).where(eq(estimateLine.id, params.estimateLineId));

      await writeAudit(tx, {
        companyId: session.companyId,
        entityType: "estimate_line",
        entityId: params.estimateLineId,
        action: "deleted",
        actorUserId: session.userId,
        previousValue: existing,
      });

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
      const estRow = await requireEstimate(tx, params.estimateId);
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
        .where(and(eq(assemblyItem.assemblyId, params.assemblyId), isNull(priceBookItem.deletedAt)));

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
      });

      const insertedLineIds: string[] = [];
      for (const row of items) {
        let quantity: number;
        try {
          quantity = evaluateFormula(row.item.quantityFormula, formulaValues);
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
            unit: row.priced.unit,
            unitCostCents: row.priced.unitCostCents,
            markupBps: row.priced.defaultMarkupBps ?? 0,
            confidence: null,
            source: `assembly:${params.assemblyId}`,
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

/** Approve (draft/review -> approved): owner_office, or the estimate's creator. Locks line editing. */
export async function approve(session: Session, estimateId: string, db?: Database): Promise<void> {
  await withCompany(
    session.companyId,
    async (tx) => {
      const row = await requireEstimate(tx, estimateId);
      if (row.status === "approved") {
        throw new EstimateDomainError(`Estimate ${estimateId} is already approved.`, "already_approved");
      }
      if (session.role !== "owner_office" && row.createdBy !== session.userId) {
        throw new EstimateDomainError(
          "Only the owner/office role or the estimate's creator can approve it.",
          "forbidden",
        );
      }

      await tx.update(estimate).set({ status: "approved" }).where(eq(estimate.id, estimateId));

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
      const row = await requireEstimate(tx, estimateId);
      const lines = await tx
        .select()
        .from(estimateLine)
        .where(eq(estimateLine.estimateId, estimateId))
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

export type { EstimateLineConfidence, EstimateLineReviewState };
