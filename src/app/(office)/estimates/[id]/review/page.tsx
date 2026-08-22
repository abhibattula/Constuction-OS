import type { CSSProperties } from "react";
import Link from "next/link";
import { inArray } from "drizzle-orm";
import { notFound } from "next/navigation";
import { withCompany } from "@/db";
import { aiEvent } from "@/db/schema/ai";
import { AuthError, requireSession, type Session } from "@/lib/auth";
import { hasIntegration } from "@/lib/env";
import { presignMediaUrl } from "@/integrations/r2";
import { estimateDraftRationaleSchema } from "@/modules/ai/prompts/estimate";
import {
  aiSuggestionReviewSchema,
  droppedLineWords,
  measurementFieldWords,
  suggestionReviewHasContent,
  type AiSuggestionReview,
} from "@/modules/ai/suggestion-review";
import { priceBookItem } from "@/db/schema/pricebook";
import { getWithLines, type EstimateLineWithAmounts } from "@/modules/estimate";
import { getMeasurementReport } from "@/modules/measurement";
import { listPropertyPhotos } from "@/modules/measurement/photos";
import { money, ticketNo } from "@/app/_ui/format";
import { MeasurementPlate } from "@/app/_ui/plate";
import { ErrorNotice } from "@/app/_ui/error-notice";
import { Chip, Masthead, Stamp, TicketBlock, TicketFrame } from "@/app/_ui/ticket";
import { CostMovedNotice, parseMovedCents } from "../cost-moved-notice";
import { acceptAllHighConfidenceAction, acceptLineAction, editLineAction, rejectLineAction } from "./actions";
import { DraftStatusPoller } from "./draft-status-poller";

interface ReviewPageProps {
  params: Promise<{ id: string }>;
  searchParams: Promise<{
    error?: string;
    /** T043b — the unit-cost movement `editLine` picked up, carried across the action's redirect. */
    costMovedLineId?: string;
    costMovedFrom?: string;
    costMovedTo?: string;
  }>;
}

/**
 * Confidence is an inspection tag, not a vibe: the word is the label, and the
 * tone only reinforces what the word already says. Low confidence gets the same
 * stamp red as everything else on this ticket that needs a human.
 */
const CONFIDENCE_TONE: Record<string, "ink" | "pencil" | "red"> = {
  high: "ink",
  medium: "pencil",
  low: "red",
};

const REVIEW_STATE_SECTIONS = [
  { key: "unreviewed", label: "In pencil", blurb: "Drafted by AI. Nothing here counts until you re-ink it." },
  { key: "accepted", label: "Inked", blurb: null },
  { key: "edited", label: "Inked — you changed it", blurb: null },
  { key: "rejected", label: "Struck", blurb: "Deleted lines. They count for nothing in the estimate — put one back to restore it." },
] as const;

/** The one sentence the persistent live region carries through every draft phase. */
const DRAFT_PHASE_SENTENCE: Record<string, string> = {
  queued: "Your AI draft is queued…",
  drafting: "Drafting line items from the linked measurement and price book…",
  ready: "The draft is ready — every line landed in pencil and is waiting for your review.",
  failed: "The AI draft failed. The estimate is untouched and fully editable.",
  none: "",
};

interface RationaleLookup {
  /** estimate_line.id -> the model's own account of that line. */
  byLineId: Map<string, string>;
  /**
   * `ai_event` ids whose stored `output` this screen could not read AT ALL.
   * Every line belonging to one of these gets a sentence saying so, instead of
   * quietly looking like a line the model had no reason for.
   */
  unreadableEventIds: Set<string>;
}

/**
 * Map each AI-drafted line to the rationale the model gave for it. One
 * `ai_event` row covers every line from a single draft RUN (its `output`
 * carries a `lines` array, each entry naming a `price_book_item_id` and a
 * `rationale` — see `estimateDraftRationaleSchema`) — a line's own `source`
 * embeds the price_book_item_id (`price_book:<id>`), so joining line -> event
 * -> rationale is a lookup, not a query per line.
 *
 * IT PARSES WITH THE READ SCHEMA, AND A FAILURE IS VISIBLE (review J HIGH 2).
 * This used to parse the stored blob with `estimateDraftOutputSchema` — the
 * WRITE-side contract — and `continue` past a failure. T099 renamed the
 * model's `quantity` field to `base_quantity`, so every blob written before
 * that deploy stopped validating, and every pre-deploy AI draft lost its
 * per-line rationale on this screen with no log line and nothing on the page.
 * The narrow schema is what stops the next rename reaching a reader; the set
 * below is what stops a blob this screen genuinely cannot read from looking
 * like a model that simply said nothing.
 */
async function loadRationaleByLineId(session: Session, lines: EstimateLineWithAmounts[]): Promise<RationaleLookup> {
  const aiEventIds = [...new Set(lines.map((line) => line.aiEventId).filter((id): id is string => id !== null))];
  if (aiEventIds.length === 0) return { byLineId: new Map(), unreadableEventIds: new Set() };

  const rows = await withCompany(session.companyId, (tx) =>
    tx.select({ id: aiEvent.id, output: aiEvent.output }).from(aiEvent).where(inArray(aiEvent.id, aiEventIds)),
  );

  const rationalesByEvent = new Map<string, Map<string, string>>();
  const unreadableEventIds = new Set<string>();
  for (const row of rows) {
    const parsed = estimateDraftRationaleSchema.safeParse(row.output);
    if (!parsed.success) {
      unreadableEventIds.add(row.id);
      continue;
    }
    rationalesByEvent.set(row.id, new Map(parsed.data.lines.map((line) => [line.price_book_item_id, line.rationale])));
  }

  const byLineId = new Map<string, string>();
  for (const line of lines) {
    if (!line.aiEventId || !line.source.startsWith("price_book:")) continue;
    const priceBookItemId = line.source.slice("price_book:".length);
    const rationale = rationalesByEvent.get(line.aiEventId)?.get(priceBookItemId);
    if (rationale) byLineId.set(line.id, rationale);
  }
  return { byLineId, unreadableEventIds };
}

/**
 * T107 / known-limitations 1.36 — WHAT THE SERVER DID WITH EVERYTHING THE
 * MODEL ONLY SUGGESTED.
 *
 * `ai_event.suggestion_review` has been written on every draft since T101/T102
 * and read by nothing. That is not a cosmetic gap: when the model claims to
 * have observed a measurement the report does not record, the server refuses
 * to price from it AND holds every line whose conditions turn on that field at
 * `low` confidence — so an estimator met a line marked low, with a rationale
 * that reads fine, and no way at all to learn that the reason was a layer
 * count nobody has confirmed. The hold was a dead end because the
 * confirmation had no front door.
 *
 * One row per draft run, so this reads the NEWEST event among the lines on
 * screen — a re-draft's verdict supersedes the one before it, exactly as its
 * lines do. Parsed, never cast: the column is `jsonb`, and a row written by an
 * older shape must make this block say less rather than say something wrong.
 */
async function loadSuggestionReview(
  session: Session,
  lines: EstimateLineWithAmounts[],
): Promise<AiSuggestionReview | null> {
  const aiEventIds = [...new Set(lines.map((line) => line.aiEventId).filter((id): id is string => id !== null))];
  if (aiEventIds.length === 0) return null;

  const rows = await withCompany(session.companyId, (tx) =>
    tx
      .select({ createdAt: aiEvent.createdAt, suggestionReview: aiEvent.suggestionReview })
      .from(aiEvent)
      .where(inArray(aiEvent.id, aiEventIds)),
  );
  const newest = rows.reduce<(typeof rows)[number] | null>(
    (best, row) => (best === null || row.createdAt > best.createdAt ? row : best),
    null,
  );
  if (!newest?.suggestionReview) return null;

  const parsed = aiSuggestionReviewSchema.safeParse(newest.suggestionReview);
  if (!parsed.success) return null;
  return suggestionReviewHasContent(parsed.data) ? parsed.data : null;
}

/**
 * Catalog names for the lines the server REFUSED to write (review J MEDIUM 1).
 *
 * A dropped line has no `estimate_line` row to take a description from — that
 * is what "dropped" means — so the only handle on it is the
 * `price_book_item_id` the model named. Looked up ONLY when there is something
 * to look up, and an id with no row behind it is left as the id, which for the
 * `unknown_item` case is precisely the fact being reported.
 */
async function loadDroppedLineNames(session: Session, review: AiSuggestionReview | null): Promise<Map<string, string>> {
  const ids = [...new Set((review?.droppedLines ?? []).map((line) => line.priceBookItemId))];
  if (ids.length === 0) return new Map();

  const rows = await withCompany(session.companyId, (tx) =>
    tx.select({ id: priceBookItem.id, name: priceBookItem.name }).from(priceBookItem).where(inArray(priceBookItem.id, ids)),
  );
  return new Map(rows.filter((row) => typeof row.name === "string").map((row) => [row.id, row.name]));
}

/**
 * The plate's own data, from the reads the measurement page already exports:
 * the linked report's quantities plus the newest property photo, presigned at
 * render time because the bucket is private.
 */
async function loadPlate(session: Session, measurementReportId: string | null, propertyId: string) {
  if (!measurementReportId) return null;
  const report = await getMeasurementReport(session, measurementReportId);
  if (!report) return null;
  const photos = await listPropertyPhotos(session, propertyId);
  const photoSrc = photos[0] ? await presignMediaUrl(session.companyId, photos[0].storageKey) : null;
  return {
    photoSrc,
    provenance: `${report.provenance} · ${report.status}`,
    verified: report.verifiedBy !== null,
    quantities: {
      totalAreaSqft: report.totalAreaSqft,
      squares: report.squares,
      predominantPitch: report.predominantPitch,
      ridgeFt: report.ridgeFt,
      hipFt: report.hipFt,
      valleyFt: report.valleyFt,
      eaveFt: report.eaveFt,
      rakeFt: report.rakeFt,
      penetrationsCount: report.penetrationsCount,
    },
  };
}

/**
 * THE SIGNATURE MOMENT — "the estimate assembles itself."
 *
 * The ticket prints. While the draft is queued or drafting, the roll advances
 * over blank ruled lines waiting to be filled — real state, polled, not a fake
 * progress bar. When it lands, the lines feed in one at a time IN PENCIL, each
 * with its confidence tag and source note in the margin, and every "Ink it" is
 * a real server round trip that re-inks exactly one line pencil -> ink. When no
 * line is left in pencil, a REVIEWED stamp hits the ticket.
 *
 * Nothing here is decorative: the stagger is the arrival of data that genuinely
 * arrived together, pencil is a review state the domain layer stores, and under
 * `prefers-reduced-motion` (globals.css) the whole composition appears settled
 * with every state intact.
 */
/** The plate's measured values as ticket rows — what types into the blanks while a first draft is still running. */
function plateRowsFor(plate: Awaited<ReturnType<typeof loadPlate>>): { label: string; value: string }[] {
  if (!plate) return [];
  const q = plate.quantities;
  const measured: { label: string; amount: number | null; unit: string }[] = [
    { label: "Squares", amount: q.squares, unit: "sq" },
    { label: "Total area", amount: q.totalAreaSqft, unit: "sqft" },
    { label: "Ridge", amount: q.ridgeFt, unit: "ft" },
    { label: "Hip", amount: q.hipFt, unit: "ft" },
    { label: "Valley", amount: q.valleyFt, unit: "ft" },
    { label: "Eave", amount: q.eaveFt, unit: "ft" },
    { label: "Rake", amount: q.rakeFt, unit: "ft" },
    { label: "Penetrations", amount: q.penetrationsCount, unit: "" },
  ];
  return measured
    .filter((row) => row.amount != null)
    .slice(0, 5)
    .map((row) => ({ label: row.label, value: row.unit ? `${row.amount} ${row.unit}` : String(row.amount) }));
}

export default async function EstimateReviewPage({ params, searchParams }: ReviewPageProps) {
  let session;
  try {
    session = await requireSession();
  } catch (error) {
    if (error instanceof AuthError) {
      return null;
    }
    throw error;
  }

  const { id: estimateId } = await params;
  const { error, costMovedLineId, costMovedFrom, costMovedTo } = await searchParams;

  if (!hasIntegration("database")) {
    notFound();
  }

  const result = await getWithLines(session, estimateId);
  if (!result) {
    notFound();
  }
  const { estimate, lines } = result;
  const isLocked = estimate.status === "approved";

  const [rationaleByLineId, suggestionReview, plate] = await Promise.all([
    estimate.draftStatus === "ready"
      ? loadRationaleByLineId(session, lines)
      : Promise.resolve<RationaleLookup>({ byLineId: new Map(), unreadableEventIds: new Set() }),
    estimate.draftStatus === "ready" ? loadSuggestionReview(session, lines) : Promise.resolve(null),
    // The plate the estimate is priced from. Composed from the same scoped
    // reads the measurement page already uses — no new domain query — and only
    // fetched when this estimate actually has a measurement linked.
    loadPlate(session, estimate.measurementReportId, estimate.propertyId),
  ]);
  const droppedLineNames = await loadDroppedLineNames(session, suggestionReview);

  const movedFromCents = parseMovedCents(costMovedFrom);
  const movedToCents = parseMovedCents(costMovedTo);
  const hasUnreviewedHighConfidence = lines.some((line) => line.reviewState === "unreviewed" && line.confidence === "high");
  const pencilCount = lines.filter((line) => line.reviewState === "unreviewed").length;
  const inkedCount = lines.filter((line) => line.reviewState === "accepted" || line.reviewState === "edited").length;
  const printing = estimate.draftStatus === "queued" || estimate.draftStatus === "drafting";
  // What the roll has actually put on the ticket so far. On a re-draft the
  // estimate already carries lines; on the ordinary path — a new estimate whose
  // first draft is still running — it carries none, so what prints is the
  // measurement quantities feeding off the plate into the blanks. Either way the
  // block shows real values landing rather than an empty box behind a bar.
  const printedRows = lines.length > 0
    ? lines.slice(0, 4).map((line) => ({ label: line.description, value: money(line.allocatedPriceCents) }))
    : plateRowsFor(plate);

  // Fix round 3 (review N8): the REJECTED section — the only surface that
  // can restore a soft-deleted line — is not gated on a draft being `ready`.
  // The builder filters rejected lines out of its live rows and links here, so
  // gating this behind `draft_status = 'ready'` left lines with no surface at
  // all whenever a later re-draft was queued, drafting or failed: struck on
  // the builder, invisible here, and the builder's restore link led nowhere.
  // Restoring a line the contractor struck has nothing to do with whether a
  // NEW draft succeeded. The rest of the review workflow stays gated.
  const visibleSections = REVIEW_STATE_SECTIONS.filter(
    (section) => estimate.draftStatus === "ready" || section.key === "rejected",
  );

  return (
    <div className="flex flex-col gap-6">
      <Masthead
        backHref={`/estimates/${estimate.id}`}
        backLabel="Back to builder"
        title="AI draft review"
        meta={ticketNo(estimate.id)}
        chips={
          <>
            {pencilCount > 0 ? (
              <Chip tone="pencil">{pencilCount} in pencil</Chip>
            ) : inkedCount > 0 && estimate.draftStatus === "ready" ? (
              <Stamp>Reviewed</Stamp>
            ) : null}
            {inkedCount > 0 && <Chip>{inkedCount} inked</Chip>}
          </>
        }
        lede="AI drafts in pencil. A line counts only once a human re-inks it — that approval is the product's spine, and it is recorded against the draft that produced it."
      />

      {error && <ErrorNotice heading="Not saved">{error}</ErrorNotice>}

      {/*
        T043b — THE MOVEMENT, ON THE SCREEN WHERE A QUANTITY IS LIKELIEST TO BE
        NUDGED. "Change it" re-prices the line from the price book, so an edit
        that only meant to move a quantity can pick up a catalog price that
        changed since the draft landed. `editLine` threads the movement through
        for exactly this; unrendered, the estimator sees only a total that no
        longer matches their arithmetic.
      */}
      {movedFromCents !== null && movedToCents !== null && (
        <CostMovedNotice
          description={lines.find((line) => line.id === costMovedLineId)?.description ?? null}
          fromCents={movedFromCents}
          toCents={movedToCents}
        />
      )}

      {/* One live region at a stable position, filled as the draft's real state
          changes under the poller (polish audit I14) — never a fresh status
          paragraph mounted alongside its own text. */}
      <div role="status" aria-live="polite" aria-atomic="true">
        {DRAFT_PHASE_SENTENCE[estimate.draftStatus] ? (
          <p className="text-sm text-ink-soft">{DRAFT_PHASE_SENTENCE[estimate.draftStatus]}</p>
        ) : null}
      </div>

      {/* While the ticket is printing the plate LEADS: it is the document every
          line is being read from. Once the draft is ready it drops to the foot
          of the sheet, so the action this screen exists for — inking the
          lines — stays in the first viewport. */}
      {plate && printing && (
        <MeasurementPlate
          photoSrc={plate.photoSrc}
          quantities={plate.quantities}
          provenance={plate.provenance}
          verified={plate.verified}
          printing
        />
      )}

      {printing && (
        <TicketBlock title="The ticket is printing" tone="pencil">
          <div className="flex flex-col gap-3">
            {/* The roll advancing — bounded, transform-only, and gone the
                moment the poller stops. */}
            <div aria-hidden="true" className="advancing relative h-1 overflow-hidden bg-ground-sunk" />
            {/* The lines already on the ticket keep printing; the blanks under
                them are the ones still to come off the roll. */}
            <ul aria-hidden="true" className="ruled">
              {printedRows.map((row, index) => (
                <li
                  key={row.label}
                  className="feeds-in ruled-row flex items-baseline justify-between gap-4 py-1.5"
                  style={{ "--feed-index": index } as CSSProperties}
                >
                  <span className="pencil-mark text-sm">{row.label}</span>
                  <span className="t-data pencil-mark text-sm">{row.value}</span>
                </li>
              ))}
            </ul>
            <div aria-hidden="true" className="ruled-blank h-24 border-t border-dashed border-pencil" />
            <DraftStatusPoller estimateId={estimate.id} updatedAt={estimate.updatedAt.toISOString()} />
          </div>
        </TicketBlock>
      )}

      {estimate.draftStatus === "none" && (
        <TicketBlock title="No draft requested" tone="pencil">
          <p className="text-sm text-ink-soft">
            No AI draft has been requested for this estimate yet.{" "}
            <Link href={`/estimates/${estimate.id}`} className="t-link">
              Go to the builder
            </Link>{" "}
            to draft one.
          </p>
        </TicketBlock>
      )}

      {estimate.draftStatus === "failed" && (
        <TicketBlock title="Draft failed" tone="stamp">
          <div className="flex flex-col items-start gap-3">
            <p className="text-sm text-ink">{estimate.draftError ?? "An unexpected error occurred."}</p>
            <p className="text-sm text-ink">The estimate is untouched and fully editable — build it manually instead.</p>
            <Link href={`/estimates/${estimate.id}`} className="t-btn-stamp">
              Build manually
            </Link>
          </div>
        </TicketBlock>
      )}

      {suggestionReview && (
        <SuggestionReviewBlock
          review={suggestionReview}
          measurementReportId={estimate.measurementReportId}
          propertyId={estimate.propertyId}
          droppedLineNames={droppedLineNames}
        />
      )}

      {estimate.draftStatus === "ready" && hasUnreviewedHighConfidence && !isLocked && (
        <form action={acceptAllHighConfidenceAction}>
          <input type="hidden" name="estimateId" value={estimate.id} />
          <button type="submit" className="t-btn-stamp">
            Ink every high-confidence line
          </button>
        </form>
      )}

      {visibleSections.map((section) => {
        const sectionLines = lines.filter((line) => line.reviewState === section.key);
        if (sectionLines.length === 0) return null;
        return (
          <TicketFrame
            key={section.key}
            title={section.label}
            note={`${sectionLines.length} line${sectionLines.length === 1 ? "" : "s"}`}
            tone={section.key === "rejected" ? "stock" : section.key === "unreviewed" ? "pencil" : "stock"}
          >
            {section.blurb && <p className="border-b border-rule px-4 py-2 text-sm text-ink-soft">{section.blurb}</p>}
            <div className="overflow-x-auto" data-density="ledger">
              <table className="w-full min-w-[860px] border-collapse text-left text-sm">
                <thead className="border-b border-ink bg-ground-sunk">
                  <tr>
                    <th scope="col" className="t-label px-2 py-2">
                      Line
                    </th>
                    <th scope="col" className="t-label px-2 py-2">
                      Confidence
                    </th>
                    <th scope="col" className="t-label px-2 py-2 text-right">
                      Qty
                    </th>
                    <th scope="col" className="t-label px-2 py-2 text-right">
                      Unit cost
                    </th>
                    <th scope="col" className="t-label px-2 py-2 text-right">
                      Price
                    </th>
                    {!isLocked && (
                      <th scope="col" className="t-label px-2 py-2">
                        Actions
                      </th>
                    )}
                  </tr>
                </thead>
                <tbody>
                  {sectionLines.map((line, index) => (
                    <ReviewLineRow
                      key={line.id}
                      line={line}
                      index={index}
                      estimateId={estimate.id}
                      isLocked={isLocked}
                      rationale={rationaleByLineId.byLineId.get(line.id)}
                      rationaleUnreadable={
                        line.aiEventId !== null && rationaleByLineId.unreadableEventIds.has(line.aiEventId)
                      }
                    />
                  ))}
                </tbody>
              </table>
            </div>
          </TicketFrame>
        );
      })}

      {plate && !printing && (
        <MeasurementPlate
          photoSrc={plate.photoSrc}
          quantities={plate.quantities}
          provenance={plate.provenance}
          verified={plate.verified}
        />
      )}
    </div>
  );
}

/**
 * The block itself. Three things, in the order an estimator needs them:
 *
 *   1. WHAT THE MODEL CLAIMS TO HAVE SEEN, and what it cost — because a
 *      measurement the model asserts is the only one of these that is holding
 *      lines back, and the fix is a human editing the report. The link goes to
 *      the measurement page and the sentence says what editing it does, which
 *      is clear the verification: an estimator who confirms a number the model
 *      guessed should know they are signing for it.
 *   2. WHICH SITE CONDITIONS THE MODEL NAMED and what the server decided about
 *      each, independently. A rejection carries the server's own reason, which
 *      is the sentence FR-042 exists to make available: "the AI thought this
 *      roof was steep and the report does not support it."
 *   3. WHICH CONDITIONS APPLIED THAT THE MODEL NEVER NAMED — the other
 *      direction, and the one that says the money moved on the report's
 *      evidence rather than on the model's opinion.
 *
 * It is drawn in pencil, because every word of it is something a machine said.
 * There is no control on it at all: nothing here changes a number, and the one
 * action it points at lives on the measurement report, where the existing
 * "editing quantities clears verification" path can audit it.
 */
function SuggestionReviewBlock({
  review,
  measurementReportId,
  propertyId,
  droppedLineNames,
}: {
  review: AiSuggestionReview;
  measurementReportId: string | null;
  propertyId: string;
  /** price_book_item_id -> catalog name, for the lines the server refused to write. */
  droppedLineNames: Map<string, string>;
}) {
  const { accepted, rejected, appliedUnsuggested } = review.modifierCodes;
  const observed = review.measurementSuggestions;
  const dropped = review.droppedLines;

  return (
    <TicketBlock title="What the AI suggested, and what the server did" tone="pencil">
      <div className="flex flex-col gap-4">
        <p className="max-w-[68ch] text-sm text-ink-soft">
          None of this priced anything. The model may point at a site condition, or say what it thinks it can see on
          the roof; the server checks every one of those against your own measurement report and records what it
          decided, which is what you are reading.
        </p>

        {observed.length > 0 && (
          <div className="flex flex-col gap-2">
            <h3 className="t-label text-ink-soft">Measurements the model says it observed</h3>
            <ul className="ruled" data-density="ledger">
              {observed.map((suggestion) => (
                <li key={suggestion.field} className="flex flex-col gap-0.5 py-1.5">
                  <span className="flex flex-wrap items-center gap-2">
                    <span className="text-sm text-ink">
                      {measurementFieldWords(suggestion.field)}{" "}
                      {suggestion.value !== null && <span className="t-data">{suggestion.value}</span>}
                    </span>
                    {suggestion.status === "awaiting_confirmation" && <Chip tone="pencil">Not confirmed</Chip>}
                    {suggestion.status === "already_recorded" &&
                      (suggestion.recordedValue !== null && suggestion.recordedValue !== suggestion.value ? (
                        <Chip tone="red">Disagrees with your report</Chip>
                      ) : (
                        <Chip>Already measured</Chip>
                      ))}
                    {suggestion.status === "not_a_measurement_field" && <Chip tone="pencil">Not a measurement</Chip>}
                    {suggestion.status === "unreadable_value" && <Chip tone="pencil">Unreadable</Chip>}
                    {suggestion.heldLineCount > 0 && (
                      <Chip tone="red">
                        {suggestion.heldLineCount} line{suggestion.heldLineCount === 1 ? "" : "s"} held
                      </Chip>
                    )}
                  </span>
                  <span className="max-w-[68ch] text-xs text-ink-soft">
                    {suggestion.status === "already_recorded"
                      ? suggestion.recordedValue !== null && suggestion.recordedValue !== suggestion.value
                        ? `Your report records ${suggestion.recordedValue} and the model says it saw ${suggestion.value}. The price came off YOUR number — nothing here changed a thing. If the model is right, go and measure the roof; nothing on this screen will do it for you.`
                        : "Your report already records this, so nothing was done with it. The price came off your number, not the model's."
                      : suggestion.status === "not_a_measurement_field"
                        ? "This is not a measurement this product stores, so nothing could be done with it."
                        : suggestion.status === "unreadable_value"
                          ? "The model named a real measurement field and the value beside it could not be read, so nothing could be done with it."
                          : suggestion.heldLineCount > 0
                            ? `Nothing was priced from this. ${suggestion.heldLineCount} line${suggestion.heldLineCount === 1 ? " is" : "s are"} held at low confidence because a site condition could not be checked without it — that is why those lines read low, and it does not clear until somebody measures the roof.`
                            : "Nothing was priced from this. No site condition on your price book reads it, so no line moved either way."}
                  </span>
                </li>
              ))}
            </ul>
            {observed.some((suggestion) => suggestion.status === "awaiting_confirmation") && measurementReportId && (
              <p className="max-w-[68ch] text-xs text-ink-soft">
                If you check the roof and the model was right, put the number on the report yourself:{" "}
                <Link href={`/properties/${propertyId}/measurement`} className="t-link">
                  open the measurement
                </Link>
                . Saving a quantity clears that report&rsquo;s verification, so somebody has to verify it again — which
                is the point. A number nobody has stood behind must not price a job.
              </p>
            )}
          </div>
        )}

        {(accepted.length > 0 || rejected.length > 0) && (
          <div className="flex flex-col gap-2">
            <h3 className="t-label text-ink-soft">Site conditions the model named</h3>
            <ul className="ruled" data-density="ledger">
              {accepted.map((verdict) => (
                <li key={`accepted-${verdict.code}`} className="flex flex-col gap-0.5 py-1.5">
                  <span className="flex flex-wrap items-center gap-2">
                    <span className="t-data text-sm text-ink">{verdict.code}</span>
                    <Chip>Applied</Chip>
                  </span>
                  <span className="max-w-[68ch] text-xs text-ink-soft">{verdict.reason}</span>
                </li>
              ))}
              {rejected.map((verdict) => (
                <li key={`rejected-${verdict.code}`} className="flex flex-col gap-0.5 py-1.5">
                  <span className="flex flex-wrap items-center gap-2">
                    <span className="t-data text-sm text-pencil">{verdict.code}</span>
                    <Chip tone="pencil">Not applied</Chip>
                  </span>
                  <span className="max-w-[68ch] text-xs text-ink-soft">{verdict.reason}</span>
                </li>
              ))}
            </ul>
          </div>
        )}

        {(dropped.length > 0 || review.clampedLineCount > 0) && (
          <div className="flex flex-col gap-2">
            <h3 className="t-label text-ink-soft">Lines the server would not write</h3>
            {dropped.length > 0 && (
              <ul className="ruled" data-density="ledger">
                {dropped.map((line, index) => (
                  <li key={`${line.priceBookItemId}-${index}`} className="flex flex-col gap-0.5 py-1.5">
                    <span className="flex flex-wrap items-center gap-2">
                      <span className="text-sm text-pencil">
                        {droppedLineNames.get(line.priceBookItemId) ?? line.priceBookItemId}
                      </span>
                      <Chip tone="pencil">Not written</Chip>
                    </span>
                    <span className="max-w-[68ch] text-xs text-ink-soft">
                      The model proposed this line and the server refused it: {droppedLineWords(line.reason)}.
                    </span>
                  </li>
                ))}
              </ul>
            )}
            {review.clampedLineCount > 0 && (
              <p className="max-w-[68ch] text-xs text-ink-soft">
                {review.clampedLineCount === 1 ? "One line is" : `${review.clampedLineCount} lines are`} marked low
                confidence because the quantity the model gave was more than ten times what your own assembly formula
                produces for this roof. {review.clampedLineCount === 1 ? "It is" : "They are"} on the estimate — check{" "}
                {review.clampedLineCount === 1 ? "it" : "them"} before inking.
              </p>
            )}
          </div>
        )}

        {appliedUnsuggested.length > 0 && (
          <div className="flex flex-col gap-2">
            <h3 className="t-label text-ink-soft">Applied without the model asking</h3>
            <p className="max-w-[68ch] text-xs text-ink-soft">
              Your measurement earned {appliedUnsuggested.length === 1 ? "this band" : "these bands"} and the model
              never mentioned {appliedUnsuggested.length === 1 ? "it" : "them"}:{" "}
              <span className="t-data">{appliedUnsuggested.join(", ")}</span>. Every condition is decided against the
              report, whatever the model does or does not say.
            </p>
          </div>
        )}
      </div>
    </TicketBlock>
  );
}

function ReviewLineRow({
  line,
  index,
  estimateId,
  isLocked,
  rationale,
  rationaleUnreadable = false,
}: {
  line: EstimateLineWithAmounts;
  index: number;
  estimateId: string;
  isLocked: boolean;
  rationale?: string;
  /** The draft's stored record could not be read at all — see `loadRationaleByLineId`. */
  rationaleUnreadable?: boolean;
}) {
  const isAiLine = line.aiEventId !== null;
  const isRejected = line.reviewState === "rejected";
  const inPencil = line.reviewState === "unreviewed";
  const struck = isRejected ? "line-through text-pencil" : "";
  const valueClass = `t-data ${inPencil ? "pencil-mark" : isRejected ? "text-pencil" : "text-ink"}`;

  return (
    <tr
      className="feeds-in ruled-row border-b border-rule align-top last:border-0"
      style={{ "--feed-index": index } as CSSProperties}
    >
      <th scope="row" className="px-2 py-2 text-left font-normal">
        <span className="flex flex-col gap-1">
          <span className={`font-medium ${inPencil ? "pencil-mark" : isRejected ? "text-pencil" : "text-ink"} ${struck}`}>
            {line.description}
          </span>
          {/* The margin note: whose hand wrote this line, and what it was
              priced from. */}
          <span className="t-data text-xs text-ink-soft">
            {isAiLine ? "AI suggested" : "Manual"}
            {line.source ? ` · ${line.source}` : ""}
          </span>
          {rationale ? (
            <details className="text-xs text-ink-soft">
              <summary className="t-label w-fit cursor-pointer select-none text-ink-soft">Why?</summary>
              <p className="mt-1 max-w-[52ch] leading-relaxed">{rationale}</p>
            </details>
          ) : (
            rationaleUnreadable && (
              /* An absent reason and an UNREADABLE one are different facts, and
                 the second one used to look exactly like the first. This draft's
                 stored record predates the current shape, so say so rather than
                 let the line read as one the model never explained. */
              <span className="max-w-[52ch] text-xs leading-relaxed text-pencil">
                This draft was recorded in an older format, so the model&rsquo;s reason for this line cannot be
                shown. Re-draft the estimate to get it back.
              </span>
            )
          )}
        </span>
      </th>
      <td className="px-2 py-2">
        {line.confidence ? (
          <Chip tone={CONFIDENCE_TONE[line.confidence] ?? "ink"}>{line.confidence}</Chip>
        ) : (
          <span className="t-data text-xs text-ink-soft">
            &mdash;<span className="sr-only">no confidence recorded</span>
          </span>
        )}
      </td>
      <td className={`px-2 py-2 text-right ${struck}`}>
        <span className={valueClass}>
          {line.quantity} {line.unit}
        </span>
      </td>
      <td className={`px-2 py-2 text-right ${struck}`}>
        <span className={valueClass}>{money(line.unitCostCents)}</span>
      </td>
      {/*
       * The allocated price, not the line's own (contracts/api.md §1 step
       * 18): under `cost_plus` a line's `customerPriceCents` is BARE COST,
       * because the margin is recovered at the estimate and reaches the line
       * only as its share of the subtotal. A note carries nothing here, which
       * is exactly what it contributes to the document this screen is
       * approving.
       *
       * A STRUCK LINE PRINTS A DASH, NOT $0.00 (review L-5). A rejected line
       * is excluded from the allocation, so the field really is 0 — but
       * "$0.00" in a Price column reads as a line worth nothing rather than a
       * line that is not in this bid, and it sat in a struck row that offers
       * "Put back" beside it. The dash is the same idiom the confidence cell
       * two columns over already uses for "no figure here".
       */}
      <td className={`px-2 py-2 text-right ${struck}`}>
        {isRejected ? (
          <span className={valueClass}>
            &mdash;<span className="sr-only">struck — not in this estimate&apos;s total</span>
          </span>
        ) : (
          <span className={`${valueClass} ${inPencil ? "" : "font-bold"}`}>{money(line.allocatedPriceCents)}</span>
        )}
      </td>
      {!isLocked && (
        <td className="px-2 py-2">
          <div className="flex flex-wrap items-center gap-2">
            {line.reviewState !== "accepted" && (
              <form action={acceptLineAction} className="contents">
                <input type="hidden" name="estimateId" value={estimateId} />
                <input type="hidden" name="estimateLineId" value={line.id} />
                <button type="submit" className="t-btn" aria-label={`${isRejected ? "Put back" : "Ink"} ${line.description}`}>
                  {isRejected ? "Put back" : "Ink it"}
                </button>
              </form>
            )}
            {line.reviewState !== "rejected" && (
              <form action={rejectLineAction} className="contents">
                <input type="hidden" name="estimateId" value={estimateId} />
                <input type="hidden" name="estimateLineId" value={line.id} />
                <button type="submit" className="t-btn-void" aria-label={`Strike ${line.description}`}>
                  Strike
                </button>
              </form>
            )}
            {!isRejected && (
              <details className="w-full">
                <summary className="t-btn w-fit cursor-pointer select-none">Change it</summary>
                <form action={editLineAction} className="mt-2 flex flex-wrap items-end gap-2">
                  <input type="hidden" name="estimateId" value={estimateId} />
                  <input type="hidden" name="estimateLineId" value={line.id} />
                  <label className="flex flex-col gap-1">
                    <span className="t-label text-ink-soft">Qty</span>
                    <input
                      type="number"
                      step="0.001"
                      name="quantity"
                      defaultValue={line.quantity}
                      aria-label={`Quantity for ${line.description}`}
                      className="t-field w-24 text-right"
                    />
                  </label>
                  <label className="flex flex-col gap-1">
                    <span className="t-label text-ink-soft">Unit cost ($)</span>
                    <input
                      type="number"
                      step="0.01"
                      name="unitCostDollars"
                      defaultValue={(line.unitCostCents / 100).toFixed(2)}
                      aria-label={`Unit cost for ${line.description}`}
                      className="t-field w-28 text-right"
                    />
                  </label>
                  <button type="submit" className="t-btn" aria-label={`Save ${line.description}`}>
                    Save
                  </button>
                </form>
              </details>
            )}
          </div>
        </td>
      )}
    </tr>
  );
}
