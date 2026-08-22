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
import { aiEvent } from "@/db/schema/ai";
import { recordDispositionInTx } from "@/modules/ai/events";
import { draftEstimateLines, type DraftEstimateLinesResult } from "@/modules/ai/draft-estimate";
import {
  ESTIMATE_DRAFT_LINE_TYPES,
  type EstimateDraftAssembly,
  type EstimateDraftCatalogItem,
  type EstimateDraftLineType,
  type EstimateDraftMeasurement,
} from "@/modules/ai/prompts/estimate";
import type {
  AiSuggestionReview,
  DroppedLine,
  MeasurementSuggestion,
  MeasurementSuggestionStatus,
} from "@/modules/ai/suggestion-review";
import { writeAudit } from "@/modules/audit";
import { assertAccessible, catalogMarkupFor, EstimateDomainError, markAiDraftFailed, nextPosition, requestAiDraft } from "@/modules/estimate";
import {
  formulaAppliesWaste,
  loadLinePricingContext,
  priceLine,
  writeLineModifiersInTx,
  type UnappliedCondition,
} from "@/modules/estimate/line-pricing";
import { recomputeEstimateTotalsInTx } from "@/modules/estimate/totals";
import { CONFIRMABLE_MEASUREMENT_FIELDS } from "@/modules/measurement";
import { notify } from "@/modules/notifications";
import { buildFormulaValues, evaluateFormula, FormulaError, type FormulaValues } from "@/modules/pricebook/formula";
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

/**
 * The three `line_type` values a model may assign (contracts/api.md §5.5),
 * as a set for the writer-side refusal in `priceProposedLines`.
 *
 * DERIVED FROM THE PROMPT MODULE'S OWN LIST, not restated. Two copies of
 * "which line types is the AI allowed to pick" would be two answers the day
 * one of them changed, and the schema that rejects a real model call and the
 * check that guards the writer have to agree by construction.
 */
const AI_ASSIGNABLE_LINE_TYPES: ReadonlySet<string> = new Set<string>(ESTIMATE_DRAFT_LINE_TYPES);

/**
 * The measurement identifiers a `conditions_observed` key may name
 * (contracts/api.md §5.3, T102). Anything else is not a measurement field at
 * all — it is a word the model invented — and is recorded as a rejected
 * suggestion rather than silently ignored, because "the AI said something we
 * could not read" is exactly what FR-042 wants written down.
 *
 * DRAWN FROM THE COLUMNS A HUMAN CAN EDIT, not from the formula vocabulary
 * (review J MEDIUM 3 and LOW 6). It was `MEASUREMENT_FORMULA_KEYS`, three of
 * which are DERIVED rather than stored — so an observation of `pitch_multiplier`
 * held a line at low confidence and asked the estimator to confirm a value
 * that has no field to put it in. §5.3's promise is that an observation is
 * routed through `updateMeasurementQuantities`; this is the set for which that
 * is true. `CONFIRMABLE_MEASUREMENT_FIELDS` carries the whole argument.
 */
const OBSERVABLE_MEASUREMENT_FIELDS: ReadonlySet<string> = new Set<string>(CONFIRMABLE_MEASUREMENT_FIELDS);

export interface RunEstimateDraftResult {
  status: "ready" | "failed" | "skipped-not-found";
  insertedLineIds?: string[];
  droppedItems?: DroppedLine[];
  clampedLineCount?: number;
  /**
   * The server's verdict on the model's advisory output (T101, T102), as
   * written to `ai_event.suggestion_review` in the same transaction.
   * Returned as well as persisted so the Inngest run log carries it — "the
   * AI suggested a steep-slope band and we refused it" is the sort of thing
   * an operator reads once and a contractor reads months later.
   */
  suggestionReview?: AiSuggestionReview;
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
  /**
   * ONE measurement object, shown to the model AND read by the server
   * (T099). It used to be two: a narrow `measurement` for the prompt and a
   * wide `formulaMeasurement` for the quantity-sanity clamp, split because
   * widening what the model sees is a change to AI behaviour and that
   * belonged to this group rather than to a formula-vocabulary change. This
   * group has now made it, and it is a widening: `stories`, `layer_count`
   * and `access_rating` go over with the rest.
   *
   * That is what makes contracts/api.md §5.2 and §5.3 worth complying with
   * rather than merely complied with. `modifier_codes_suggested` is only
   * useful if the model can see the fields the conditions read, and
   * `conditions_observed` means "a fact the report does NOT record", which a
   * model cannot identify while the recorded fields are hidden from it — it
   * would report `layer_count` on every roof, including the ones that
   * already have it.
   */
  measurement: EstimateDraftMeasurement;
  catalog: EstimateDraftCatalogItem[];
  assemblies: EstimateDraftAssembly[];
  /**
   * price_book_item_id -> the matching assembly item, first one wins.
   *
   * THE WHOLE ROW, NOT JUST THE FORMULA (review J HIGH 3b). It was
   * `Map<string, string>` holding `quantity_formula` alone, for the
   * quantity-sanity clamp (binding decision 2d) — and `assembly_item.waste_bps`
   * was sitting right beside it, unread. "Insert assembly" passes that
   * override into `priceLine` as the FIRST step of the waste resolution order
   * (`resolveWasteBps`); this path did not, so an assembly item carrying a
   * deliberate `waste_bps: 0` billed 69 bundles through one button and 80
   * through the other, on the same roof. Two facts about one assembly item
   * have to travel together, or they come from different rows.
   */
  assemblyItemByItemId: Map<string, { quantityFormula: string; wasteBps: number | null }>;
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

      // FIELD BY FIELD, never a spread of the row (T100). Widening this to
      // the whole measurement vocabulary widened what the model is SHOWN, so
      // what it is shown has to stay a decision rather than a consequence:
      // `measurement_report` also carries `report_document_url`, a private
      // R2 storage key that has no business in a model's context.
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

      // T100: `cost: row.unitCostCents` used to ride along here as declared
      // "context only". It is gone. The server prices every line from its own
      // lookup of the same row, and the surest way to keep a model from
      // returning a price is not to show it one.
      const catalog: EstimateDraftCatalogItem[] = catalogRows.map((row) => ({
        id: row.id,
        name: row.name,
        kind: row.kind,
        unit: row.unit,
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

      const assemblyItemByItemId = new Map<string, { quantityFormula: string; wasteBps: number | null }>();
      for (const ai of assemblyItemRows) {
        if (!assemblyItemByItemId.has(ai.item.priceBookItemId)) {
          assemblyItemByItemId.set(ai.item.priceBookItemId, {
            quantityFormula: ai.item.quantityFormula,
            wasteBps: ai.item.wasteBps,
          });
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
          assemblyItemByItemId,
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
  /**
   * PRE-waste (contracts/api.md §5, T103). It was `quantity` — the final,
   * post-waste figure — because that is what the old prompt asked the model
   * for; the prompt, the schema and the golden set moved to a pre-waste
   * `base_quantity` together, and this is that field. `priceLine` applies the
   * contractor's own waste factor to it, exactly as it does for a formula
   * result.
   */
  baseQuantity: number;
  lineType: EstimateDraftLineType;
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
  /**
   * `price_book_item.default_markup_bps` VERBATIM, nullable — the fallback is
   * resolved once, at the insert, by `catalogMarkupFor`. It used to be
   * resolved here (`?? context.companyDefaultMarkupBps`) while
   * `insertAssembly` resolved its own (`?? 0`), which is how one catalog row
   * came to bill two markups depending on which button was pressed (review J
   * HIGH 3a).
   */
  itemDefaultMarkupBps: number | null;
  /**
   * FR-022, from the catalog row (review J HIGH 1). This writer wrote NO
   * `taxable` at all and took the column default of `true`, while `addLine`
   * and `insertAssembly` both propagate the flag — so a contractor's
   * non-taxable item was taxed on every AI-drafted estimate. On the reviewer's
   * fixture that was $231.00 of tax on one roof, in the direction that
   * overcharges the homeowner.
   */
  taxable: boolean;
  /** `assembly_item.waste_bps`, the first step of `resolveWasteBps` — see `LoadedContext.assemblyItemByItemId`. */
  assemblyWasteBps: number | null;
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
  context: Pick<LoadedContext, "assemblyItemByItemId" | "measurement">,
): { priced: PricedLine[]; dropped: DroppedLine[]; clampedLineCount: number } {
  const priced: PricedLine[] = [];
  const dropped: DroppedLine[] = [];
  let clampedLineCount = 0;

  const formulaValues = buildFormulaValues(context.measurement);

  for (const line of lines) {
    // EVERY GATE BELOW READS `base_quantity`, THE PRE-WASTE FIGURE (T103,
    // contracts/api.md §5.6). That is the whole point of the field: with a
    // post-waste number, a company running a 10% waste factor got 10% less
    // headroom under the same cap than a company running none, on the same
    // roof — the waste factor ate the clamp.
    if (!Number.isFinite(line.base_quantity) || line.base_quantity <= 0) {
      dropped.push({ priceBookItemId: line.price_book_item_id, reason: "invalid_quantity" });
      continue;
    }

    // Hard ceiling (Finding 4a) — applies REGARDLESS of whether a matching
    // assembly formula exists, since the 10x clamp below is a no-op
    // without one. Dropped, not just downgraded: a quantity this large is
    // never a legitimate single line, formula or not.
    if (line.base_quantity > ABSOLUTE_QUANTITY_CAP) {
      dropped.push({ priceBookItemId: line.price_book_item_id, reason: "quantity_exceeds_cap" });
      continue;
    }

    // contracts/api.md §5.5. `estimateDraftLineSchema` already refuses these
    // for a real model call, and this is the same refusal one layer in — at
    // the boundary of the thing that WRITES `estimate_line.line_type`, whose
    // own column check accepts all six values. Dropped rather than coerced to
    // `standard`: an allowance silently repriced as ordinary work is a dollar
    // figure turned into billed scope, which is worse than a missing line.
    if (!AI_ASSIGNABLE_LINE_TYPES.has(line.line_type)) {
      dropped.push({ priceBookItemId: line.price_book_item_id, reason: "line_type_not_ai_assignable" });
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
    const assemblyItemRow = context.assemblyItemByItemId.get(item.id) ?? null;
    const formula = assemblyItemRow?.quantityFormula;
    if (formula) {
      try {
        // BOTH SIDES PRE-WASTE (T103), AND THE BASELINE HAS TO BE MADE SO
        // (review J LOW 1). Since T038 an assembly formula no longer
        // multiplies waste in, so `formulaQuantity` is normally a base
        // quantity already. Where a contractor's OWN formula still does — the
        // un-migrated company `formulaAppliesWaste` exists for — the raw
        // formula returns a POST-waste figure, and comparing the model's
        // pre-waste proposal against it inflated the baseline by the waste
        // factor and made this clamp looser on exactly those companies. The
        // comment here used to claim the opposite.
        //
        // Zeroing `waste_bps` is the whole fix: it is the identifier such a
        // formula multiplies in (`ceil(squares * (1 + waste_bps/10000) * 3)`),
        // so evaluating with it at zero yields the figure the formula would
        // have produced had T038 already reached it. The pricing path solves
        // the same problem the other way, by forcing the LINE's waste to zero
        // for that formula — one hazard, one predicate, two consequences.
        const baselineValues = formulaAppliesWaste(formula) ? { ...formulaValues, waste_bps: 0 } : formulaValues;
        const formulaQuantity = evaluateFormula(formula, baselineValues);
        if (formulaQuantity > 0) {
          hasFormulaBaseline = true;
          if (line.base_quantity > formulaQuantity * QUANTITY_CLAMP_MULTIPLE) {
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
      baseQuantity: line.base_quantity,
      lineType: line.line_type,
      unit: item.unit,
      unitCostCents: item.unitCostCents,
      attribution: lineCostFromCatalogItem(item, item.unitCostCents),
      itemDefaultMarkupBps: item.defaultMarkupBps,
      taxable: item.taxable,
      assemblyWasteBps: assemblyItemRow?.wasteBps ?? null,
      confidence,
      rationale: line.rationale,
    });
  }

  return { priced, dropped, clampedLineCount };
}

// --- The advisory channels the server does not obey (T101, T102) ------------------

/**
 * The verdict shape moved to `@/modules/ai/suggestion-review` and is
 * re-exported here so every existing importer keeps working.
 *
 * WHY IT MOVED. It was declared in this file, and this file's import graph
 * reaches Inngest and the Anthropic SDK — so no page could import it, and the
 * record the server writes about what it refused to obey had no reader
 * anywhere in the product (`docs/known-limitations.md` 1.36). The module it
 * now lives in carries the zod schema the review screen parses the `jsonb`
 * column back with, so there is still exactly one definition of the shape.
 */
export type {
  AiSuggestionReview,
  DroppedLine,
  DroppedLineReason,
  MeasurementSuggestion,
  MeasurementSuggestionStatus,
  ModifierSuggestionVerdict,
} from "@/modules/ai/suggestion-review";

/**
 * THE CONSTITUTIONAL LINE (T102, FR-041, contracts/api.md §5.3).
 *
 * A model-supplied measurement value NEVER triggers a condition. Not "is
 * weighted less", not "is used when the report is silent" — never. The
 * mechanism that guarantees it is structural rather than careful: the value
 * is not in `context.measurement`, so it never reaches `buildFormulaValues`,
 * so `selectConditions` cannot see it, so no predicate can read it. There is
 * no branch here that could be taken the other way.
 *
 * WHY THAT MATTERS MORE THAN IT SOUNDS. A model returning `layer_count: 2`
 * on a company carrying a two-layer tear-off band adds a fifth to the labour
 * on every tear-off line — real money, moved by a model, through a channel
 * the governance does not watch, PRECISELY BECAUSE no price was returned.
 * The line item would look exactly like one the server priced from the
 * contractor's own report. FR-039's "the AI must not return a price" is not
 * the whole rule; this is the rest of it.
 *
 * SO WHAT DOES HAPPEN. Two things, both visible:
 *   1. the observation is recorded as a SUGGESTION on the `ai_event`, for
 *      the review UI to put to a human. Confirming it means the human edits
 *      the measurement report themselves, through
 *      `updateMeasurementQuantities` — which clears `verified_by` and audits
 *      the change, the existing "editing quantities clears verification"
 *      path. Nothing here writes a measurement column; if it did, the value
 *      would arrive carrying the previous verifier's name.
 *   2. every line whose conditions COULD NOT BE EVALUATED for want of that
 *      exact field is held at `low` confidence, so
 *      `acceptAllHighConfidence` can never bulk-admit a line whose price
 *      turns on a fact only the model asserts.
 *
 * The evidence for (2) is `ConditionEvaluation.missingVars`, which is
 * non-empty ONLY when a predicate's verdict was genuinely unknown (see its
 * docstring in src/modules/pricebook/conditions.ts). A condition that
 * definitely did not apply reports nothing, so a line is never held for a
 * field that could not have changed its price.
 */
function heldByObservation(
  unapplied: readonly { missingVars: readonly string[] }[],
  observedFields: ReadonlySet<string>,
): boolean {
  if (observedFields.size === 0) return false;
  return unapplied.some((entry) => entry.missingVars.some((name) => observedFields.has(name)));
}

/**
 * Which `conditions_observed` keys the server is prepared to treat as a
 * measurement suggestion at all: a known measurement identifier, a finite
 * number, and a field this report does NOT already record.
 *
 * A FIELD THE REPORT ALREADY CARRIES IS NOT A SUGGESTION. The report's value
 * is a human's (`measurement_report.entered_by` is NOT NULL) and the
 * conditions have already been evaluated against it. Offering an estimator a
 * choice between the number they entered and the number the model guessed,
 * on a screen headed "the AI observed", is how a verified measurement gets
 * quietly replaced. It is recorded as `already_recorded` and does nothing.
 */
function classifyObservation(field: string, value: unknown, values: FormulaValues): MeasurementSuggestionStatus {
  if (!OBSERVABLE_MEASUREMENT_FIELDS.has(field)) return "not_a_measurement_field";
  // Review J LOW 5: this used to `return null` and the caller `continue`d, so a
  // value the classifier could not read vanished — while a WORD it could not
  // read was carefully recorded two lines below. Unreachable from a real model
  // call (`conditions_observed` is typed `Record<string, number>`) and reachable
  // from a replayed event, which is the same boundary the writer-side
  // `line_type` check exists for.
  if (typeof value !== "number" || !Number.isFinite(value)) return "unreadable_value";
  return values[field] === undefined ? "awaiting_confirmation" : "already_recorded";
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
  /** ADVISORY ONLY — read to be JUDGED and recorded, never to be obeyed (T101, T102). */
  advisory: { modifierCodesSuggested: readonly string[]; conditionsObserved: Readonly<Record<string, number>> },
  /** What `priceProposedLines` refused to write, and what it forced down — recorded, not merely logged (FR-042). */
  refused: { dropped: readonly DroppedLine[]; clampedLineCount: number },
  /** FR-021: the fallback for a catalog row with no markup of its own — see `catalogMarkupFor`. */
  companyDefaultMarkupBps: number,
  db: Database | undefined,
): Promise<{ insertedLineIds: string[]; review: AiSuggestionReview }> {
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
      // THE MODEL'S QUANTITY IS NOW PRE-WASTE, AND THAT TOOK THREE FILES
      // MOVING TOGETHER (T099/T103). contracts/api.md §5 has always specified
      // a `base_quantity` that is "PRE-waste"; what the model was actually
      // ASKED for said the opposite in five places — rule 3 told it to adjust
      // for the "waste factor", rule 4's worked example was "40 ridge ft +
      // 10% waste", the schema field was `quantity`, the assemblies went over
      // with waste-bearing `quantityFormula`s as the model's "primary guide",
      // and evals/runner.ts graded the goldens against those same formulas.
      // Group D implemented the contract against that prompt and applied
      // waste twice, landing on T038's armed-trap number verbatim: 20 squares
      // at 1000 bps gave 66 bundles by hand and 73 through the AI, $245.00
      // over. The double-application guard could not catch it, because that
      // guard reads a FORMULA and this quantity did not come from one.
      //
      // So all of them moved at once: the prompt asks for `base_quantity` and
      // says pre-waste in the rule that used to say the opposite, the schema
      // renamed the field, `buildEstimateDraftPrompt` WITHHOLDS any formula
      // that applies waste itself, and all ten goldens carry pre-waste
      // formulas and pre-waste expectations. The line is therefore priced the
      // way an assembly line is: `manualQuantity` is false, the contractor's
      // own waste factor resolves from their price book, and 66 bundles comes
      // out of a proposed 60 rather than out of the model's arithmetic. NONE
      // of those five may move back alone — any one of them reproduces the
      // overcharge.
      //
      // CONDITIONS ARE STILL THE SERVER'S (contracts/api.md §5.2). Every
      // predicate is evaluated here against the measurement report's own
      // values; nothing the model said is consulted. What changed with T101
      // is that the model's suggestions are now READ — to be judged against
      // the server's own answer and RECORDED on the `ai_event`, accepted and
      // rejected alike (FR-042), including the conditions that applied
      // although the model never named them. The authority for anything that
      // moves money is still a human-entered or verified measurement, and
      // `conditions_observed` still reaches no predicate at all (T102).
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

      // T102. `pricingContext.values` is the REPORT's own values — the ones a
      // human entered or verified — and it is the only thing the predicates
      // will ever be evaluated against. The observations are classified
      // AGAINST it and then set aside; the set below is used to decide which
      // lines to HOLD, never to fill a value in.
      const measurementSuggestions: MeasurementSuggestion[] = [];
      const heldFields = new Set<string>();
      for (const [field, value] of Object.entries(advisory.conditionsObserved)) {
        const status = classifyObservation(field, value, pricingContext.values);
        const recorded = pricingContext.values[field];
        measurementSuggestions.push({
          field,
          // A value that could not be read has no number to keep — `Infinity`
          // does not survive `JSON.stringify` into the `jsonb` column, and a
          // non-number never belonged here at all.
          value: status === "unreadable_value" ? null : (value as number),
          status,
          heldLineCount: 0,
          // The report's own number, so "the AI agrees with you" and "the AI
          // thinks your report is wrong" stop being the same word. Nothing is
          // offered as a swap either way; the disagreement is only SAID.
          recordedValue: status === "already_recorded" && typeof recorded === "number" ? recorded : null,
        });
        // ONLY the fields awaiting confirmation can hold a line, and the test
        // is belt-and-braces rather than load-bearing: a field the report
        // already records has a finite value in `pricingContext.values`, so
        // `evaluateCondition` can read it and it can never appear in a
        // `missingVars` list. Proved by mutation — dropping this condition
        // changes no behaviour, which is why it is a stated intention here
        // rather than a guard something can catch.
        if (status === "awaiting_confirmation") heldFields.add(field);
      }
      const suggestionByField = new Map(measurementSuggestions.map((entry) => [entry.field, entry]));

      // T101. Which codes actually applied, and — for a suggested code that
      // did not — the server's own reason. `selectConditions` reports one per
      // line, and a contractor asking why a suggestion was refused wants the
      // sentence, not one copy per line.
      //
      // THE REASON ABOUT THE ROOF WINS, WHATEVER ORDER THE LINES CAME IN
      // (review J MEDIUM 4). This used to take the FIRST line's reason and
      // argue that the reason is the same sentence on each. It is not: a band
      // scoped to `labor` is refused on a material line with "it applies only
      // to labor items" and on a labour line with the predicate's own verdict,
      // so the recorded reason turned on which line the model happened to list
      // first. The first sentence is true of a LINE and false of the estimate,
      // and FR-042 records it as the server's own reason for refusing the
      // model's suggestion. `UnappliedCondition.about` is the fact to branch
      // on; a `roof` reason is the same on every line that produced one,
      // because it depends only on the predicate and this estimate's report.
      const appliedCodes = new Set<string>();
      const refusalReasonByCode = new Map<string, { reason: string; about: UnappliedCondition["about"] }>();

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
            // PRE-WASTE (T103). `manualQuantity` is deliberately absent: it
            // means "this figure IS the billed quantity" (FR-014, what an
            // estimator types), and forcing it here is what made the model's
            // number final. The model now returns a base quantity, so waste
            // resolves from the contractor's own catalog exactly as it does
            // for an assembly line. `quantityFormula` stays absent too — the
            // number did not come from one, and claiming otherwise would hand
            // the double-application guard a formula to read that had nothing
            // to do with this quantity.
            baseQuantity: line.baseQuantity,
            unit: line.unit,
            base: line.attribution,
            costUnclassified: line.attribution.costUnclassified,
            // Review J HIGH 3b: `insertAssembly` has always passed this and
            // this path never did, so the first step of `resolveWasteBps` was
            // skipped here and the item default was used instead. An assembly
            // item carrying a deliberate `waste_bps: 0` — the documented
            // "no waste on this one" — billed 69 bundles one way and 80 the
            // other, on the same roof.
            assemblyWasteBps: line.assemblyWasteBps,
          },
          pricingContext,
        );

        for (const applied of pricedLine.applied) appliedCodes.add(applied.code);
        for (const entry of pricedLine.unapplied) {
          const held = refusalReasonByCode.get(entry.code);
          // First one in, unless a later line offers a reason about the ROOF
          // where the held one is about the line or the condition. Two `roof`
          // reasons for one code are the same sentence, so nothing here
          // depends on the order the lines arrived in.
          if (held && !(held.about !== "roof" && entry.about === "roof")) continue;
          refusalReasonByCode.set(entry.code, { reason: entry.reason, about: entry.about });
        }

        // T102: a line whose conditions could not be evaluated for want of a
        // field only the MODEL claims to know is held at `low`, whatever the
        // model said about it and whatever the formula clamp concluded. The
        // hold only ever pulls confidence DOWN.
        const held = heldByObservation(pricedLine.unapplied, heldFields);
        if (held) {
          // Counted per SUGGESTION, and only for the fields that can actually
          // hold a line. A predicate may name a variable this product has no
          // column for; if the model happened to "observe" that too, it is
          // recorded as `not_a_measurement_field` and must not accrue a count
          // for a hold some OTHER field caused.
          const counted = new Set<string>();
          for (const entry of pricedLine.unapplied) {
            for (const name of entry.missingVars) {
              if (!heldFields.has(name) || counted.has(name)) continue;
              counted.add(name);
              const suggestion = suggestionByField.get(name);
              if (suggestion) suggestion.heldLineCount += 1;
            }
          }
        }
        const confidence = held ? "low" : line.confidence;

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
            markupBps: catalogMarkupFor(
              { pricingMode: estimateRow?.pricingMode ?? "line_markup" },
              line.itemDefaultMarkupBps,
              companyDefaultMarkupBps,
            ),
            // FR-022 (review J HIGH 1). This is the THIRD writer that knows
            // which catalog row a line was priced from, and the only one that
            // did not carry the flag over — so the column took its default of
            // `true` and a contractor's non-taxable item was taxed on every
            // AI-drafted estimate. `conditions.test.ts` states the principle
            // in its own words: a flag honoured on one path and not the other
            // is the seam shape every Critical on this project has taken.
            taxable: line.taxable,
            confidence,
            lineType: line.lineType,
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

      // T101 / FR-042. THE VERDICT IS BUILT FROM WHAT ACTUALLY HAPPENED —
      // `appliedCodes` is the set of codes that produced an
      // `estimate_line_modifier` row on this run — rather than from a second
      // evaluation of the predicates. Two evaluations are two answers, and
      // the one that is worth recording is the one the money came out of.
      //
      // A suggested code with no refusal reason is one this company's
      // catalog does not contain at all: `selectConditions` only ever reports
      // rows that exist, so a code that appears in neither list was never a
      // condition here. Saying so is the honest reason.
      const suggested = [...new Set(advisory.modifierCodesSuggested)];
      const suggestedSet = new Set(suggested);
      const review: AiSuggestionReview = {
        modifierCodes: {
          suggested,
          accepted: suggested
            .filter((code) => appliedCodes.has(code))
            .map((code) => ({ code, reason: "the measurement report's own values satisfy this condition" })),
          rejected: suggested
            .filter((code) => !appliedCodes.has(code))
            .map((code) => ({
              code,
              reason:
                refusalReasonByCode.get(code)?.reason ??
                "no active condition with this code exists in this company's catalog",
            })),
          appliedUnsuggested: [...appliedCodes].filter((code) => !suggestedSet.has(code)).sort(),
        },
        measurementSuggestions,
        // FR-042's loudest half (review J MEDIUM 1). A line the server REFUSED
        // to write is the plainest thing there is to record about a model
        // suggestion, and it reached nothing but `logger.info` in the Inngest
        // wrapper — not this column, not `audit_log`, not a screen. "Why is
        // there no decking line" had no answer while "the AI thought this roof
        // was steep and we disagreed" had one.
        droppedLines: [...refused.dropped],
        clampedLineCount: refused.clampedLineCount,
      };
      await tx.update(aiEvent).set({ suggestionReview: review }).where(eq(aiEvent.id, aiEventId));

      await writeAudit(tx, {
        companyId: session.companyId,
        entityType: "estimate",
        entityId: estimateId,
        action: "ai_draft_applied",
        actorUserId: session.userId,
        // What the run WROTE and what it REFUSED to write, in one row. The
        // `ai_event` carries the same verdict; the audit row is the one a
        // contractor's own trail keeps, and constitution VII's "what" includes
        // the lines that are not on the estimate.
        newValue: { aiEventId, insertedLineIds, droppedLines: refused.dropped, clampedLineCount: refused.clampedLineCount },
      });

      await notify(tx, {
        companyId: session.companyId,
        userId: session.userId,
        kind: "estimate_draft_ready",
        title: "AI draft ready to review",
        body: `Your AI-drafted estimate lines are ready — ${insertedLineIds.length} line${insertedLineIds.length === 1 ? "" : "s"} to review.`,
        href: `/estimates/${estimateId}/review`,
      });

      return { insertedLineIds, review };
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

    const { insertedLineIds, review } = await applyPricedLines(
      session,
      data.estimateId,
      draft.aiEventId,
      priced,
      { modifierCodesSuggested: draft.modifierCodesSuggested, conditionsObserved: draft.conditionsObserved },
      { dropped, clampedLineCount },
      context.companyDefaultMarkupBps,
      db,
    );

    return { status: "ready", insertedLineIds, droppedItems: dropped, clampedLineCount, suggestionReview: review };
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
