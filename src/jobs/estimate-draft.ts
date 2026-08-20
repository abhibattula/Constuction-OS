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
import { and, eq, inArray, isNotNull, isNull } from "drizzle-orm";
import type { Database, DatabaseTransaction } from "@/db";
import { withCompany } from "@/db";
import { company } from "@/db/schema/company";
import {
  estimate,
  estimateLine,
  lineCostFromCatalogItem,
  type EstimateDraftStatus,
  type LineCostAttribution,
} from "@/db/schema/estimate";
import { measurementReport } from "@/db/schema/measurement";
import { assembly, assemblyItem, crew, priceBookItem } from "@/db/schema/pricebook";
import { appUser } from "@/db/schema/user";
import type { Role, Session } from "@/lib/auth";
import { captureError } from "@/lib/observability";
import { AiUnavailableError } from "@/modules/ai/client";
import { recordDispositionInTx } from "@/modules/ai/events";
import { draftEstimateLines, type DraftEstimateLinesResult } from "@/modules/ai/draft-estimate";
import type { EstimateDraftAssembly, EstimateDraftCatalogItem, EstimateDraftMeasurement } from "@/modules/ai/prompts/estimate";
import { writeAudit } from "@/modules/audit";
import { assertAccessible, catalogMarkupFor, EstimateDomainError, markAiDraftFailed, nextPosition, requestAiDraft } from "@/modules/estimate";
import { loadLinePricingContext, priceLine, writeLineModifiersInTx } from "@/modules/estimate/line-pricing";
import { recomputeEstimateTotalsInTx } from "@/modules/estimate/totals";
import { notify } from "@/modules/notifications";
import { buildFormulaValues, evaluateFormula, FormulaError, type MeasurementFormulaInput } from "@/modules/pricebook/formula";
import { inngest } from "./client";
import { DOMAIN_EVENTS } from "./events";

export interface EstimateDraftRequestedData {
  companyId: string;
  estimateId: string;
  requestedBy: { userId: string; role: Role };
}

/** Quantity may not exceed this multiple of the matching assembly's formula-derived value before confidence is forced down (group-H-brief.md binding decision 2d). */
const QUANTITY_CLAMP_MULTIPLE = 10;

/**
 * Absolute hard ceiling on ANY AI-proposed line quantity (group-H
 * fix-round-1 Finding 4a): the 10x formula clamp above only fires when a
 * matching assembly formula exists — an item with no matching formula had
 * NO ceiling at all before this. Beyond this cap the line is dropped
 * outright (same as an unknown item), regardless of whether a formula
 * matched. Deliberately generous (no legitimate single roofing line item
 * — bundles, linear feet, squares, ea — plausibly needs a quantity this
 * large) so it only ever catches a genuinely runaway value.
 */
const ABSOLUTE_QUANTITY_CAP = 1000;

export type DroppedLineReason = "unknown_item" | "invalid_quantity" | "quantity_exceeds_cap";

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
  // Polish audit M10: draft_status transitions from within the job were
  // the one estimate mutation with no audit row — capture the pre-image
  // and write one, same shape as requestAiDraft/markAiDraftFailed.
  // FOR UPDATE (fix round 1, review finding 8): pre-image freshness.
  const [existing] = await tx
    .select({ companyId: estimate.companyId, draftStatus: estimate.draftStatus, draftError: estimate.draftError })
    .from(estimate)
    .where(eq(estimate.id, estimateId))
    .limit(1)
    .for("update");
  await tx.update(estimate).set({ draftStatus, draftError }).where(eq(estimate.id, estimateId));
  if (existing) {
    await writeAudit(tx, {
      companyId: existing.companyId,
      entityType: "estimate",
      entityId: estimateId,
      action: "ai_draft_status_changed",
      previousValue: { draftStatus: existing.draftStatus, draftError: existing.draftError },
      newValue: { draftStatus, draftError },
    });
  }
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
  /**
   * The SAME report, in the shape `buildFormulaValues` reads, and carrying
   * the measurement-detail columns migration 0040 added (T023/T025).
   *
   * Deliberately a SECOND object rather than more fields on `measurement`
   * above. `measurement` is serialized wholesale into the model's prompt
   * (`buildEstimateDraftPrompt`), so widening it would change what the model
   * is shown — a change to AI behaviour, which belongs to the tasks that own
   * the AI contract (T099-T103) and not to a formula-vocabulary change.
   * What the SERVER needs is different and uncontroversial: `pitch_rise` and
   * friends have to reach the quantity-sanity clamp, or a conditional
   * assembly formula throws here and silently forfeits `hasFormulaBaseline`
   * for that item.
   */
  formulaMeasurement: MeasurementFormulaInput;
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

      const formulaMeasurement: MeasurementFormulaInput = {
        ...measurement,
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
          formulaMeasurement,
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
  /**
   * The catalog row's own five-component split, carried onto the line so it
   * lands attributed rather than as five zeros silently claiming to be one
   * (FR-038d, src/db/schema/estimate.ts's `LineCostAttribution`). The model
   * never sees or supplies these — they come from the company's price book,
   * same as `unitCostCents`.
   */
  attribution: LineCostAttribution;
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
  context: Pick<LoadedContext, "formulaByItemId" | "formulaMeasurement" | "companyDefaultMarkupBps">,
): { priced: PricedLine[]; dropped: DroppedLine[]; clampedLineCount: number } {
  const priced: PricedLine[] = [];
  const dropped: DroppedLine[] = [];
  let clampedLineCount = 0;

  const formulaValues = buildFormulaValues(context.formulaMeasurement);

  for (const line of lines) {
    if (!Number.isFinite(line.quantity) || line.quantity <= 0) {
      dropped.push({ priceBookItemId: line.price_book_item_id, reason: "invalid_quantity" });
      continue;
    }

    // Hard ceiling (Finding 4a) — applies REGARDLESS of whether a matching
    // assembly formula exists, since the 10x clamp below is a no-op
    // without one. Dropped, not just downgraded: a quantity this large is
    // never a legitimate single line, formula or not.
    if (line.quantity > ABSOLUTE_QUANTITY_CAP) {
      dropped.push({ priceBookItemId: line.price_book_item_id, reason: "quantity_exceeds_cap" });
      continue;
    }

    const item = itemById.get(line.price_book_item_id);
    if (!item) {
      dropped.push({ priceBookItemId: line.price_book_item_id, reason: "unknown_item" });
      continue;
    }

    let confidence = line.confidence;
    // Whether THIS quantity was actually checked against a real
    // formula-derived value — false whenever the item has no matching
    // assembly item, its formula fails to evaluate against this
    // estimate's measurement, or the formula evaluates to zero (nothing to
    // usefully compare against).
    let hasFormulaBaseline = false;
    const formula = context.formulaByItemId.get(item.id);
    if (formula) {
      try {
        const formulaQuantity = evaluateFormula(formula, formulaValues);
        if (formulaQuantity > 0) {
          hasFormulaBaseline = true;
          if (line.quantity > formulaQuantity * QUANTITY_CLAMP_MULTIPLE) {
            confidence = "low";
            clampedLineCount += 1;
          }
        }
      } catch (error) {
        // A broken/incomplete formula for THIS estimate's measurement is
        // inconclusive for the sanity check, not a reason to drop an
        // otherwise-valid AI-proposed line — skip the clamp silently
        // (hasFormulaBaseline stays false, so the confidence cap below
        // still applies).
        if (!(error instanceof FormulaError)) {
          captureError(error, { stage: "estimate-draft-clamp", priceBookItemId: item.id });
        }
      }
    }

    // Finding 4b: an item with no formula-derived baseline to sanity-check
    // against can NEVER be marked 'high' — the 10x clamp above is the only
    // thing standing between an unbounded model-proposed quantity (up to
    // the hard cap) and silent acceptance, and it never fires for these
    // items. Capping confidence at 'medium' means "Accept all
    // high-confidence" (dispositions.ts) can never bulk-admit one; a human
    // must look at it individually.
    if (!hasFormulaBaseline && confidence === "high") {
      confidence = "medium";
    }

    priced.push({
      priceBookItemId: item.id,
      description: item.name,
      quantity: line.quantity,
      unit: item.unit,
      unitCostCents: item.unitCostCents,
      attribution: lineCostFromCatalogItem(item, item.unitCostCents),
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
      // AI-only (Finding 2): `review_state = 'unreviewed'` alone is not a
      // safe delete predicate — a manual line can in principle carry that
      // same review_state (estimate_line's DB default is 'accepted' for
      // manual lines, but nothing stops a caller from setting 'unreviewed'
      // explicitly). `ai_event_id IS NOT NULL` is what actually means
      // "this line came from an AI draft run" — only THOSE lines are ever
      // replaced by a fresh draft.
      // Polish audit I6 + fix round 1 (review finding 2): the prior run's
      // unreviewed AI lines are SOFT-rejected, not hard-deleted — a hard
      // delete removed them from the SC-002 gate's line-level denominator
      // (the exact bias I6 was raised about). `rejected` lines contribute
      // zero to totals and can never enter a proposal, so this is the same
      // soft semantics `rejectLine`/`deleteLine` use; the event-level
      // `rejected` disposition and the replaced-lines audit row land in the
      // same transaction.
      const replaced = await tx
        .select()
        .from(estimateLine)
        .where(
          and(
            eq(estimateLine.estimateId, estimateId),
            eq(estimateLine.reviewState, "unreviewed"),
            isNotNull(estimateLine.aiEventId),
          ),
        );
      if (replaced.length > 0) {
        const replacedEventIds = [...new Set(replaced.map((l) => l.aiEventId).filter((id): id is string => id !== null))];
        for (const replacedEventId of replacedEventIds) {
          await recordDispositionInTx(tx, session, replacedEventId, "rejected");
        }

        await tx
          .update(estimateLine)
          .set({ reviewState: "rejected", updatedBy: session.userId })
          .where(
            and(
              eq(estimateLine.estimateId, estimateId),
              eq(estimateLine.reviewState, "unreviewed"),
              isNotNull(estimateLine.aiEventId),
            ),
          );

        await writeAudit(tx, {
          companyId: session.companyId,
          entityType: "estimate",
          entityId: estimateId,
          action: "ai_draft_lines_replaced",
          actorUserId: session.userId,
          previousValue: { replacedLineIds: replaced.map((l) => l.id), replacedAiEventIds: replacedEventIds },
          newValue: { aiEventId, softDeleted: true, reviewState: "rejected" },
        });
      }

      // THE PRICING CONTRACT, ON THIS PATH TOO (review I-6). This is the
      // FOURTH `estimate_line` writer, and until now it followed none of
      // contracts/api.md §1 steps 2, 3, 5, 6 or 10: no waste, no conditions,
      // and `labor_hours` left at the column default of zero.
      //
      // Before feature 002 all four writers agreed, because all four did
      // nothing. Teaching three of them and not this one produced two prices
      // for one roof decided by which button the estimator pressed — the
      // same 10/12 two-storey two-layer job carried $1,728 of banded labour
      // through "Insert assembly" and none through "Draft with AI", and
      // per-labour-hour overhead (FR-005/FR-017) divided by zero hours on
      // exactly the highest-volume path into an estimate.
      //
      // THE MODEL'S QUANTITY IS POST-WASTE, AND THE FIRST VERSION OF THIS
      // GOT IT BACKWARDS (review R-1). `contracts/api.md` §5 specifies a
      // `base_quantity` field that is "PRE-waste" — but that contract is not
      // built yet, and what the model is ACTUALLY asked for today says the
      // opposite in five places:
      //
      //   * the system prompt's rule 3 tells it to adjust quantities for the
      //     "waste factor";
      //   * rule 4's worked example of a rationale is literally
      //     "40 ridge ft + 10% waste";
      //   * the output schema's field is `quantity`, not `base_quantity`;
      //   * `buildEstimateDraftPrompt` JSON-stringifies the assemblies
      //     INCLUDING `quantityFormula`, so on an un-migrated company the
      //     model is shown a formula that multiplies waste in and told to
      //     use it as its primary guide;
      //   * `evals/runner.ts` grades the golden set against those same
      //     post-waste formulas.
      //
      // Treating that number as pre-waste applied waste a second time, and
      // it landed on T038's armed-trap number verbatim: 20 squares at 1000
      // bps gave 66 bundles by hand and 73 through the AI, $245.00 over.
      // The double-application guard could not catch it, because that guard
      // reads a FORMULA and this quantity did not come from one.
      //
      // So the model's number is the FINAL quantity, marked as manually
      // supplied — the same rule FR-014 applies to a figure an estimator
      // types: `base_quantity = quantity`, `waste_bps = 0`, and no waste on
      // top of arithmetic somebody else already did.
      //
      // THIS IS THE NEAR-TERM FIX, NOT THE END STATE. Moving the prompt, the
      // output schema and the golden set to a genuinely pre-waste
      // `base_quantity` is the AI-contract work in the polish phase (T099,
      // T103), where the prompt is already being rewritten. Doing it here
      // would change what the model is asked for without touching what it is
      // graded against.
      //
      // CONDITIONS ARE STILL THE SERVER'S (contracts/api.md §5.2). Every
      // predicate is evaluated here against the measurement report's own
      // values; nothing the model said is consulted. `modifier_codes_
      // suggested` and `conditions_observed` remain unread — T101/T102 —
      // and that is exactly right: the authority for anything that moves
      // money is a human-entered or verified measurement.
      const [estimateRow] = await tx
        // `pricing_mode` rides along for FR-021 (review M1): the markup on
        // each line below comes off the price book or the company default —
        // nobody typed it — and a cost-plus estimate recovers its margin at
        // the estimate. See `catalogMarkupFor`.
        .select({ measurementReportId: estimate.measurementReportId, pricingMode: estimate.pricingMode })
        .from(estimate)
        .where(eq(estimate.id, estimateId))
        .limit(1);
      const pricingContext = await loadLinePricingContext(tx, estimateRow?.measurementReportId ?? null);

      const itemIds = [...new Set(priced.map((line) => line.priceBookItemId))];
      const itemById = new Map<string, typeof priceBookItem.$inferSelect>();
      if (itemIds.length > 0) {
        const rows = await tx.select().from(priceBookItem).where(inArray(priceBookItem.id, itemIds));
        for (const row of rows) itemById.set(row.id, row);
      }
      const crewById = new Map<string, typeof crew.$inferSelect>();
      for (const crewId of new Set([...itemById.values()].map((item) => item.crewId).filter((id): id is string => id !== null))) {
        const [crewRow] = await tx.select().from(crew).where(eq(crew.id, crewId)).limit(1);
        if (crewRow) crewById.set(crewId, crewRow);
      }

      const insertedLineIds: string[] = [];
      for (const line of priced) {
        const item = itemById.get(line.priceBookItemId) ?? null;
        const pricedLine = priceLine(
          {
            item,
            crewRow: item?.crewId ? (crewById.get(item.crewId) ?? null) : null,
            baseQuantity: line.quantity,
            manualQuantity: true,
            unit: line.unit,
            base: line.attribution,
            costUnclassified: line.attribution.costUnclassified,
          },
          pricingContext,
        );

        const position = await nextPosition(tx, estimateId);
        const [inserted] = await tx
          .insert(estimateLine)
          .values({
            companyId: session.companyId,
            estimateId,
            position,
            description: line.description,
            quantity: pricedLine.quantity,
            baseQuantity: pricedLine.baseQuantity,
            wasteBps: pricedLine.wasteBps,
            unit: line.unit,
            unitCostCents: pricedLine.unitCostCents,
            ...pricedLine.components,
            costUnclassified: pricedLine.costUnclassified,
            laborHours: pricedLine.laborHours,
            markupBps: catalogMarkupFor({ pricingMode: estimateRow?.pricingMode ?? "line_markup" }, line.markupBps),
            confidence: line.confidence,
            source: `price_book:${line.priceBookItemId}`,
            priceBookItemId: line.priceBookItemId,
            reviewState: "unreviewed",
            aiEventId,
            updatedBy: session.userId,
          })
          .returning({ id: estimateLine.id });
        if (!inserted) {
          throw new Error("applyPricedLines: insert returned no row");
        }
        await writeLineModifiersInTx(tx, session.companyId, inserted.id, pricedLine.applied);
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
 *
 * FR-021 (T091, group-I-brief.md): `loadContextAndMarkDrafting` re-derives
 * the requester's session from the DB and calls `assertAccessible` — the
 * SAME "sales sees only what they created" gate `requireEstimate` applies
 * everywhere else — which THROWS `EstimateDomainError("not_found")` when the
 * requester can't see this estimate. That throw is caught SEPARATELY here,
 * before the generic catch below, and mapped to the identical
 * `skipped-not-found` outcome a genuinely nonexistent estimate id produces —
 * WITHOUT touching `draft_status`/`draft_error` at all. Folding it into the
 * generic catch (as an earlier version of this function did) would leak a
 * distinguishing signal to an out-of-scope caller: a nonexistent id left the
 * estimate untouched, while an access-DENIED id got mutated to `failed`
 * with a generic error message — two different outcomes an attacker could
 * use to confirm an estimate exists at a given id even though they can't
 * see it. This keeps the two cases genuinely indistinguishable.
 */
export async function runEstimateDraft(data: EstimateDraftRequestedData, db?: Database): Promise<RunEstimateDraftResult> {
  let contextResult: ContextResult;
  try {
    contextResult = await loadContextAndMarkDrafting(data, db);
  } catch (error) {
    if (error instanceof EstimateDomainError && error.code === "not_found") {
      return { status: "skipped-not-found" };
    }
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

/**
 * "Draft with AI" trigger (group-H fix-round-1 Finding 1a): `requestAiDraft`
 * (mark `queued`) THEN `inngest.send`, both in ONE place so a send failure
 * can never leave the estimate silently stuck `queued` — the same
 * discipline the domain write itself already gets. `requestAiDraft`'s own
 * `EstimateDomainError`s (ineligible, locked, already in flight) propagate
 * to the caller unchanged (the builder's existing `?error=` redirect
 * handles them); ONLY an `inngest.send` failure is caught here, and it
 * immediately marks the draft `failed` + `draft_error` (never lets the
 * caller see a raw 500 for what is, from the estimate's point of view, a
 * recoverable state — the review page's `failed` banner + "Build
 * manually"/re-request path takes it from there).
 */
export async function requestAndEnqueueEstimateDraft(session: Session, estimateId: string, db?: Database): Promise<void> {
  await requestAiDraft(session, estimateId, db);

  try {
    await inngest.send({
      name: DOMAIN_EVENTS.estimate.draftRequested,
      data: { companyId: session.companyId, estimateId, requestedBy: { userId: session.userId, role: session.role } },
    });
  } catch (error) {
    captureError(error, { companyId: session.companyId, estimateId, stage: "estimate-draft-enqueue" });
    await markAiDraftFailed(
      session,
      estimateId,
      "Could not start the AI draft (the background job could not be queued) — try again.",
      db,
    );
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
