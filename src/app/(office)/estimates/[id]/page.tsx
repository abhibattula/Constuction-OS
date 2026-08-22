import type { CSSProperties } from "react";
import Link from "next/link";
import { and, eq, isNull } from "drizzle-orm";
import { notFound } from "next/navigation";
import { withCompany } from "@/db";
import { company } from "@/db/schema/company";
import { conditionModifier } from "@/db/schema/conditions";
import type { EstimateLineType } from "@/db/schema/estimate";
import { property } from "@/db/schema/property";
import { appUser } from "@/db/schema/user";
import { AuthError, requireSession } from "@/lib/auth";
import { hasIntegration } from "@/lib/env";
import { getWithLines, isAccessible, isAiDraftStale, type EstimateLineWithAmounts, type EstimateWithLines } from "@/modules/estimate";
import { getProposalReadiness } from "@/modules/estimate/dispositions";
import { getConditionExplanations } from "@/modules/estimate/explain";
import { listAssemblies } from "@/modules/pricebook";
import { money, percentFromBps, relativeTime, ticketNo } from "@/app/_ui/format";
import { ConfirmSubmitButton } from "@/app/_ui/confirm-submit-button";
import { ErrorNotice } from "@/app/_ui/error-notice";
import { Chip, Entry, Field, Masthead, Notice, Stamp, Tape, TicketBlock, TicketFrame } from "@/app/_ui/ticket";
import { CostMovedNotice, parseMovedCents } from "./cost-moved-notice";
import { LineDetail } from "./line-detail";
import { createProposalFromEstimateAction } from "../../proposals/actions";
import {
  addLineAction,
  approveAction,
  deleteLineAction,
  insertAssemblyAction,
  newRevisionAction,
  requestAiDraftAction,
  setEstimatePricingAction,
  setPricingModeAction,
  submitForReviewAction,
  updateLineAction,
} from "./actions";

interface EstimatePageProps {
  params: Promise<{ id: string }>;
  searchParams: Promise<{
    error?: string;
    /** T043a — the unit-cost movement a quantity edit picked up, carried across the action's redirect. */
    costMovedLineId?: string;
    costMovedFrom?: string;
    costMovedTo?: string;
  }>;
}


/** Human names for the five editable blanks — used verbatim inside each input's accessible name (polish audit C8). */
const LINE_FIELD_LABELS = {
  description: "Description",
  quantity: "Quantity",
  unit: "Unit",
  unitCostDollars: "Unit cost",
  markupPercent: "Markup",
} as const;

export default async function EstimatePage({ params, searchParams }: EstimatePageProps) {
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
  const { estimate, lines, totals } = result;

  // Polish audit M2 (minimum fix): `getProposalReadiness` only depends on
  // `isLocked`, known before this Promise.all — run it here instead of
  // serialized after (a full collapse into one withCompany transaction is
  // deferred; each of these helpers still opens its own).
  const isLockedForReadiness = estimate.status === "approved";
  const [propertyRow, companyRow, assemblies, lineAuthors, readiness, explanations, liveConditionCount] = await Promise.all([
    withCompany(session.companyId, async (tx) => {
      const [row] = await tx
        .select({ addressLine1: property.addressLine1, city: property.city, state: property.state })
        .from(property)
        .where(eq(property.id, estimate.propertyId))
        .limit(1);
      return row ?? null;
    }),
    withCompany(session.companyId, async (tx) => {
      const [row] = await tx.select({ taxRateBps: company.taxRateBps }).from(company).where(eq(company.id, session.companyId)).limit(1);
      return row ?? null;
    }),
    listAssemblies(session),
    withCompany(session.companyId, (tx) => tx.select({ id: appUser.id, name: appUser.name }).from(appUser)),
    isLockedForReadiness ? getProposalReadiness(session, estimateId) : Promise.resolve(null),
    // T044 — the panel's own read: every line's applied conditions from its
    // snapshot rows, and the ones that would not apply today with the reason.
    getConditionExplanations(session, estimateId),
    // T042a's second half: something that surfaces the conditions page to a
    // company that has none. This is the surface where it matters — an
    // estimate priced with no bands reflects nothing about the job, and the
    // contractor has no way to know that is why.
    withCompany(session.companyId, async (tx) => {
      const rows = await tx
        .select({ id: conditionModifier.id })
        .from(conditionModifier)
        .where(and(isNull(conditionModifier.deletedAt), eq(conditionModifier.active, true)))
        .limit(1);
      return rows.length;
    }),
  ]);

  const authorNameById = new Map(lineAuthors.map((u) => [u.id, u.name]));
  // Fix round 2 (review N1): a `rejected` line is a DELETED line here — the
  // totals below already exclude it (getWithLines), so rendering it as an
  // ordinary editable row made the table disagree with its own subtotal, and
  // its live Save silently put the money back.
  //
  // Group P (inherited UX defect 2): rather than hiding those lines behind a
  // footnote, the ticket now prints them as what they are — a STRUCK line,
  // voided, priced at nothing, with no live control on it and a route back to
  // the review screen that owns the audited restore. The table and its
  // subtotal agree, and a contractor can see exactly what was taken off.
  const liveLines = lines.filter((line) => line.reviewState !== "rejected");
  const voidedLines = lines.filter((line) => line.reviewState === "rejected");
  const isLocked = estimate.status === "approved";
  // THE DOMAIN GATE ITSELF, not a copy of it. This line used to restate the
  // predicate ("owner_office, or the estimate's creator") in a comment that
  // claimed to match `isAccessible` — and the day T068 added the `estimator`
  // role to `isAccessible`, the comment was still true and the code was not:
  // an estimator could open every estimate in the company and see no button on
  // any of them. Calling the exported predicate is the only version of this
  // that cannot drift.
  const canTransitionStatus = !isLocked && isAccessible(session, estimate);
  const canSubmitForReview = canTransitionStatus && estimate.status === "draft";
  const taxNotConfigured = companyRow?.taxRateBps == null;
  // T077 — the estimate-level pricing controls are the owner's
  // (`setPricingMode` / `setEstimatePricing` refuse anyone else); this only
  // decides whether the FORMS are drawn. Everyone else reads the values.
  const isOwner = session.role === "owner_office";
  const costPlus = estimate.pricingMode === "cost_plus";

  // Mirrors requestAiDraft's own guard (group-H-brief.md binding decision 1;
  // group-H fix-round-1 Finding 1b: a stale queued/drafting draft no longer
  // counts as "in flight") — this is only the UI's "should I show the
  // button" reflection of that rule; requestAiDraft enforces it server-side
  // regardless.
  const draftInFlight =
    (estimate.draftStatus === "queued" || estimate.draftStatus === "drafting") && !isAiDraftStale(estimate.updatedAt);
  const canRequestAiDraft = estimate.jobType === "replacement" && Boolean(estimate.measurementReportId) && !isLocked && !draftInFlight;

  // "Create proposal" (group-I-brief.md binding decision 3): visible only
  // once the estimate is approved AND FR-008-ready — mirrors the SAME gate
  // src/modules/proposal's `createProposal` enforces server-side; this is
  // only the UI's "should I show the button" reflection of it. (Fetched in
  // the Promise.all above — polish audit M2.)
  const canCreateProposal = isLocked && (readiness?.ready ?? false);
  const unreviewedCount = liveLines.filter((line) => line.reviewState === "unreviewed").length;
  const movedFromCents = parseMovedCents(costMovedFrom);
  const movedToCents = parseMovedCents(costMovedTo);
  // Priced, and deliberately part of no total — each printed only when the
  // estimate actually carries one. See the second tape below.
  const outOfBaseRows = [
    { label: "Alternates", value: money(totals.alternateTotalCents), cents: totals.alternateTotalCents },
    { label: "Optional", value: money(totals.optionalTotalCents), cents: totals.optionalTotalCents },
    { label: "Unit price", value: money(totals.unitPriceTotalCents), cents: totals.unitPriceTotalCents },
  ]
    .filter((row) => row.cents !== 0)
    .map(({ label, value }) => ({ label, value }));

  return (
    <div className="flex flex-col gap-6">
      <Masthead
        backHref={`/properties/${estimate.propertyId}`}
        backLabel={propertyRow ? `${propertyRow.addressLine1}, ${propertyRow.city} ${propertyRow.state}` : "Property"}
        title={`Estimate · ${estimate.jobType}`}
        meta={
          <span className="flex flex-wrap items-center gap-x-3">
            <span>{ticketNo(estimate.id)}</span>
            <span aria-hidden="true">·</span>
            <span>REV {estimate.revision}</span>
          </span>
        }
        chips={
          <>
            <Stamp tone={isLocked ? "ink" : "pencil"}>{estimate.status}</Stamp>
            {estimate.draftStatus !== "none" && (
              <Link href={`/estimates/${estimate.id}/review`} className="t-link text-sm">
                AI draft: {estimate.draftStatus}
              </Link>
            )}
            {unreviewedCount > 0 && (
              <Chip tone="pencil">
                {unreviewedCount} in pencil
              </Chip>
            )}
          </>
        }
      />

      {error && <ErrorNotice heading="Not saved">{error}</ErrorNotice>}

      {/* T043a — rendered here, at the top of the sheet, because the estimator
          has just pressed Save on a row further down and the number that moved
          is not the one they touched. */}
      {movedFromCents !== null && movedToCents !== null && (
        <CostMovedNotice
          description={lines.find((line) => line.id === costMovedLineId)?.description ?? null}
          fromCents={movedFromCents}
          toCents={movedToCents}
        />
      )}

      {liveConditionCount === 0 && (
        <Notice tone="pencil" heading="No site conditions configured" role="status">
          Nothing on this estimate reflects pitch, storey height or layer count — every line is priced at its flat
          catalog cost.{" "}
          <Link href="/settings/conditions" className="t-link">
            Set up site conditions
          </Link>{" "}
          to price the jobs that are harder than the square footage says.
        </Notice>
      )}

      {taxNotConfigured && (
        <Notice tone="pencil" heading="Tax rate not filled in" role="status">
          This estimate is untaxed until a rate is set.{" "}
          <Link href="/settings/company" className="t-link">
            Configure it in Settings
          </Link>
          .
        </Notice>
      )}

      {isLocked && (
        <TicketBlock title="Approved" tone="stock">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <p className="text-sm text-ink">Approved — create a new revision to edit its lines.</p>
            <form action={newRevisionAction}>
              <input type="hidden" name="estimateId" value={estimate.id} />
              <button type="submit" className="t-btn">
                Create new revision
              </button>
            </form>
          </div>
        </TicketBlock>
      )}

      {isLocked && !canCreateProposal && readiness && readiness.blockers.length > 0 && (
        <Notice tone="pencil" heading="Still in pencil" role="status">
          {readiness.blockers.length} line{readiness.blockers.length === 1 ? "" : "s"} still need review (unreviewed or
          industry-baseline) before a proposal can be created.
        </Notice>
      )}

      {canRequestAiDraft && (
        <TicketBlock title="Draft this estimate with AI" tone="pencil">
          <form action={requestAiDraftAction} className="flex flex-wrap items-center justify-between gap-4">
            <p className="max-w-[52ch] text-sm text-ink-soft">
              Proposes line items from the linked measurement and your price book. Every line lands{" "}
              <span className="pencil-mark">in pencil</span> — you re-ink each one before it counts.
            </p>
            <input type="hidden" name="estimateId" value={estimate.id} />
            <button type="submit" className="t-btn">
              Draft with AI
            </button>
          </form>
        </TicketBlock>
      )}

      {canCreateProposal && (
        <TicketBlock title="Ready for the customer's copy" tone="canary">
          <form action={createProposalFromEstimateAction} className="flex flex-wrap items-center justify-between gap-4">
            <p className="max-w-[52ch] text-sm text-ink">
              Creates a starter Good option from every line here — refine tiers, upgrades, and pricing in the builder.
            </p>
            <input type="hidden" name="estimateId" value={estimate.id} />
            <button type="submit" className="t-btn-stamp">
              Create proposal
            </button>
          </form>
        </TicketBlock>
      )}

      <div className="grid gap-6 2xl:grid-cols-[minmax(0,1fr)_16rem] 2xl:items-start">
        <div className="flex min-w-0 flex-col gap-4">
          <TicketFrame
            title="Lines"
            note={`${liveLines.length} live${voidedLines.length > 0 ? ` · ${voidedLines.length} void` : ""}`}
          >
            <div className="overflow-x-auto" data-density="ledger">
              <table className="w-full min-w-[820px] border-collapse text-left text-sm">
                <thead className="border-b border-ink bg-ground-sunk">
                  <tr>
                    <th scope="col" className="t-label px-2 py-2">
                      Description
                    </th>
                    <th scope="col" className="t-label px-2 py-2 text-right">
                      Qty
                    </th>
                    <th scope="col" className="t-label px-2 py-2">
                      Unit
                    </th>
                    <th scope="col" className="t-label px-2 py-2 text-right">
                      Unit cost
                    </th>
                    <th scope="col" className="t-label px-2 py-2 text-right">
                      Markup
                    </th>
                    <th scope="col" className="t-label px-2 py-2 text-right">
                      Price
                    </th>
                    <th scope="col" className="t-label px-2 py-2">
                      Source
                    </th>
                    <th scope="col" className="t-label px-2 py-2">
                      Updated
                    </th>
                    {!isLocked && (
                      <th scope="col" className="px-2 py-2">
                        <span className="sr-only">Actions</span>
                      </th>
                    )}
                  </tr>
                </thead>
                <tbody>
                  {liveLines.length === 0 && voidedLines.length === 0 ? (
                    <tr>
                      <td colSpan={isLocked ? 8 : 9} className="ruled-blank px-4 py-6 text-sm text-ink-soft">
                        No lines yet — add one below, or draft the ticket with AI.
                      </td>
                    </tr>
                  ) : (
                    <>
                      {liveLines.map((line, index) => (
                        <EstimateLineRow
                          key={line.id}
                          line={line}
                          index={index}
                          estimateId={estimate.id}
                          isLocked={isLocked}
                          costPlus={costPlus}
                          authorNameById={authorNameById}
                        />
                      ))}
                      {voidedLines.map((line) => (
                        <VoidedLineRow key={line.id} line={line} estimateId={estimate.id} isLocked={isLocked} />
                      ))}
                    </>
                  )}
                </tbody>
              </table>
            </div>
          </TicketFrame>

          {voidedLines.length > 0 && (
            <p className="text-sm text-ink-soft">
              Struck lines count for nothing in the totals.{" "}
              <Link href={`/estimates/${estimate.id}/review`} className="t-link">
                Put one back from AI draft review
              </Link>
              .
            </p>
          )}

          {/*
            T044 / T043 — the margin notes. One drawer per line: why its number
            is what it is, and (while the estimate is still open) the whole
            line underneath — the pre-waste quantity and its factor, the line
            type, the tax flag, and the five cost components.

            Under the ledger rather than inside it, and for a reason: the table
            is a ledger an estimator scans forty rows of, and a second row per
            line would double its length and break table navigation for
            everyone reading it a cell at a time. The explanation reads BELOW
            the sheet, the way a ticket's notes do.
          */}
          {liveLines.length > 0 && (
            <TicketFrame
              title="Why these numbers"
              note={`${liveLines.length} line${liveLines.length === 1 ? "" : "s"}`}
            >
              <p className="border-b border-rule px-4 py-2 text-sm text-ink-soft">
                Each condition that moved a line, the reason it applied to this roof, and the cents it added — and the
                amounts add up to the line exactly, because each one was rounded against the running cost and recorded
                as it was applied.
              </p>
              <ul className="ruled">
                {liveLines.map((line) => (
                  <li key={line.id}>
                    <LineDetail
                      line={line}
                      explanation={explanations.get(line.id)}
                      estimateId={estimate.id}
                      isLocked={isLocked}
                    />
                  </li>
                ))}
              </ul>
            </TicketFrame>
          )}

          {!isLocked && (
            <TicketBlock title="Write a line" tone="stock">
              <form action={addLineAction} className="flex flex-wrap items-end gap-3">
                <input type="hidden" name="estimateId" value={estimate.id} />
                <Field label="Description" className="min-w-[14rem] flex-1">
                  <input type="text" name="description" required className="t-field" />
                </Field>
                <Field label="Qty" className="w-24">
                  <input type="number" step="0.001" name="quantity" required className="t-field" />
                </Field>
                <Field label="Unit" className="w-20">
                  <input type="text" name="unit" required className="t-field" />
                </Field>
                <Field label="Unit cost ($)" className="w-28">
                  <input type="number" step="0.01" name="unitCostDollars" required className="t-field" />
                </Field>
                {/* Under cost-plus a line markup is refused by invariant
                    (FR-021) — the blank is not drawn, rather than drawn and
                    refused on submit. */}
                {!costPlus && (
                  <Field label="Markup (%)" className="w-24">
                    <input type="number" step="0.01" name="markupPercent" defaultValue={0} className="t-field" />
                  </Field>
                )}
                <button type="submit" className="t-btn">
                  Add line
                </button>
              </form>
            </TicketBlock>
          )}

          {!isLocked && (
            <TicketBlock title="Insert an assembly" tone="stock">
              <form action={insertAssemblyAction} className="flex flex-wrap items-end gap-3">
                <input type="hidden" name="estimateId" value={estimate.id} />
                <Field
                  label="Assembly"
                  className="min-w-[16rem] flex-1"
                  hintId="insert-assembly-hint"
                  hint={!estimate.measurementReportId ? "Link a measurement to this estimate to insert assemblies." : undefined}
                >
                  <select
                    name="assemblyId"
                    required
                    aria-describedby={!estimate.measurementReportId ? "insert-assembly-hint" : undefined}
                    className="t-field"
                    disabled={!estimate.measurementReportId}
                  >
                    <option value="">Choose an assembly&hellip;</option>
                    {assemblies.map((asm) => (
                      <option key={asm.id} value={asm.id}>
                        {asm.name} ({asm.jobType})
                      </option>
                    ))}
                  </select>
                </Field>
                <button type="submit" className="t-btn" disabled={!estimate.measurementReportId}>
                  Insert
                </button>
              </form>
            </TicketBlock>
          )}
        </div>

        <div className="flex flex-col gap-4">
        <Tape
          title="Totals"
          rows={[
            { label: "Subtotal", value: money(totals.subtotalCents) },
            { label: "Tax", value: money(totals.taxCents) },
            { label: "Cost", value: money(totals.totalCostCents), muted: true },
            { label: "Gross profit", value: money(totals.grossProfitCents), muted: true },
            // GROSS margin, and the word matters (T120): under cost-plus this
            // figure carries the overhead recovery as well as the profit, so
            // it reads LARGER than the profit rate configured in the Pricing
            // block — a contractor reading it as profit underbids the next
            // job. Never printed beside the word "profit rate".
            { label: "Gross margin", value: percentFromBps(totals.marginBps), muted: true },
          ]}
          total={{ label: "Total", value: money(totals.totalCents) }}
          // Cost, gross profit and margin are decompositions of the total, not
          // addends of it (`totals.ts`: total = subtotal + tax) — printed above
          // the double rule they made the visible column add to twice the
          // printed TOTAL. They tear off below it under their own name.
          asideLabel="Cost basis"
          stamp={isLocked ? <Stamp size="lg">Approved</Stamp> : null}
        />

        {/*
         * THE THREE ROLLUPS THAT ARE PART OF NO TOTAL (review M3, FR-016).
         * An alternate, an optional item and a unit-price rate are each
         * priced as their own small bid and added to nothing — so the moment
         * an estimator sets a line to one of them, the Subtotal falls by that
         * line's price. Before this block the money simply vanished from the
         * screen: the row still printed a price, the Subtotal no longer
         * included it, and nothing said where it went. It prints only when
         * there is something to print, so an ordinary residential estimate
         * looks exactly as it did.
         */}
        {outOfBaseRows.length > 0 && <Tape title="Not in this total" rows={outOfBaseRows} />}

        <PricingBlock estimate={estimate} totals={totals} isOwner={isOwner} isLocked={isLocked} />
        </div>
      </div>

      {(canSubmitForReview || canTransitionStatus) && (
        <div className="flex flex-wrap gap-3 border-t-[3px] border-double border-ink pt-4">
          {canSubmitForReview && (
            <form action={submitForReviewAction}>
              <input type="hidden" name="estimateId" value={estimate.id} />
              <button type="submit" className="t-btn">
                Submit for review
              </button>
            </form>
          )}
          {canTransitionStatus && (
            <form action={approveAction}>
              <input type="hidden" name="estimateId" value={estimate.id} />
              <button type="submit" className="t-btn-stamp">
                Approve
              </button>
            </form>
          )}
        </div>
      )}
    </div>
  );
}

/**
 * WHAT KIND OF LINE THIS IS, WRITTEN ON THE ROW — and only when it is not the
 * ordinary kind, so a residential ticket carries no new marks at all.
 *
 * Four of the six types are priced outside the base bid (or carry no money at
 * all), so their Price cell is real and their contribution to the Subtotal is
 * nothing. The word here and the "Not in this total" tape beside the Totals
 * are the two halves of the same sentence: this line is an alternate, and
 * here is where the alternates add up. The drawer below the table already
 * marks the same fact the same way (`line-detail.tsx`); this is the ledger's
 * copy of it, where the money that does not add up is being read.
 */
function LineTypeMark({ lineType }: { lineType: EstimateLineType }) {
  if (lineType === "standard") return null;
  return (
    <Chip className="w-fit">
      {lineType.replace("_", " ")}
    </Chip>
  );
}

/**
 * One ruled line of the estimate.
 *
 * Polish audit C8: every one of the five blanks now carries an accessible name
 * built from the field and the line it belongs to, so a screen reader user
 * hears "Unit cost for Ridge cap, edit" rather than five identical "edit,
 * blank"s on a figure that drives what the customer is charged.
 */
function EstimateLineRow({
  line,
  index,
  estimateId,
  isLocked,
  costPlus,
  authorNameById,
}: {
  line: EstimateLineWithAmounts;
  index: number;
  estimateId: string;
  isLocked: boolean;
  /** T077: under cost-plus every line markup is zero BY INVARIANT, so the column draws a dash and no input — a blank that invites a number the domain will refuse is a trap, not a control. */
  costPlus: boolean;
  authorNameById: Map<string, string>;
}) {
  const formId = `line-${line.id}`;
  // Pencil is AI's hand: a line the model drafted that no human has re-inked.
  // Marked by graphite, by a dotted stroke under the value, AND by the word in
  // the margin — never by color alone.
  const inPencil = line.reviewState === "unreviewed";
  const valueClass = `t-data ${inPencil ? "pencil-mark" : "text-ink"}`;
  // Which delete this row actually performs. `deleteLine` soft-marks an
  // AI-drafted line `rejected` (restorable, and it prints below as a Void row);
  // a line with no `aiEventId` — anything a human wrote or an assembly
  // inserted — is removed outright. See the action cell at the foot of the row.
  const isAiLine = line.aiEventId !== null;

  return (
    <tr
      className="feeds-in ruled-row border-b border-rule align-middle last:border-0"
      style={{ "--feed-index": index } as CSSProperties}
    >
      {/* Polish audit C8's remaining sub-item (review P-12): on an APPROVED
          estimate every cell in this row is a bare `<span>` and the
          `${FIELD} for ${description}` names live only on the editable
          inputs — so line identity vanished entirely for table navigation.
          The locked description cell is the row's header, as it already is in
          `VoidedLineRow` and on the review screen. The editable branch stays a
          `<td>`: the row's form and its hidden inputs live in it. */}
      {isLocked ? (
        <th scope="row" className="px-2 py-1 text-left font-normal">
          <span className="flex flex-col gap-0.5">
            <span className={inPencil ? "pencil-mark" : "text-ink"}>{line.description}</span>
            {inPencil && <span className="t-label text-pencil">Pencil · unverified</span>}
            <LineTypeMark lineType={line.lineType} />
          </span>
        </th>
      ) : (
        <td className="px-2 py-1">
          {/*
           * Empty `<form>` with the row's inputs/buttons wired to it via the
           * HTML `form="line-<id>"` attribute rather than DOM nesting — a
           * `<form>` cannot itself wrap a `<tr>`/span across `<td>`
           * boundaries (only `<td>`/`<th>` may be a direct child of `<tr>`),
           * so this is the standard "one form per table row" technique: the
           * (empty, invisible) form element just needs to exist somewhere
           * valid in the document; every cell's input/button below points at
           * it by id regardless of DOM position.
           */}
          <form action={updateLineAction} id={formId} />
          <input type="hidden" name="estimateId" value={estimateId} form={formId} />
          <input type="hidden" name="estimateLineId" value={line.id} form={formId} />
          <span className="flex flex-col gap-0.5">
            <input
              type="text"
              name="description"
              defaultValue={line.description}
              form={formId}
              aria-label={`${LINE_FIELD_LABELS.description} for ${line.description}`}
              className="t-field w-full min-w-[10rem]"
            />
            {inPencil && <span className="t-label text-pencil">Pencil · unverified</span>}
            <LineTypeMark lineType={line.lineType} />
          </span>
        </td>
      )}
      <td className="px-2 py-1 text-right">
        {isLocked ? (
          <span className={valueClass}>{line.quantity}</span>
        ) : (
          <input
            type="number"
            step="0.001"
            name="quantity"
            defaultValue={line.quantity}
            form={formId}
            aria-label={`${LINE_FIELD_LABELS.quantity} for ${line.description}`}
            className="t-field w-20 text-right"
          />
        )}
      </td>
      <td className="px-2 py-1">
        {isLocked ? (
          <span className={valueClass}>{line.unit}</span>
        ) : (
          <input
            type="text"
            name="unit"
            defaultValue={line.unit}
            form={formId}
            aria-label={`${LINE_FIELD_LABELS.unit} for ${line.description}`}
            className="t-field w-16"
          />
        )}
      </td>
      <td className="px-2 py-1 text-right">
        {isLocked ? (
          <span className={valueClass}>{money(line.unitCostCents)}</span>
        ) : (
          <input
            type="number"
            step="0.01"
            name="unitCostDollars"
            defaultValue={(line.unitCostCents / 100).toFixed(2)}
            form={formId}
            aria-label={`${LINE_FIELD_LABELS.unitCostDollars} for ${line.description}`}
            className="t-field w-24 text-right"
          />
        )}
      </td>
      <td className="px-2 py-1 text-right">
        {costPlus ? (
          <span className="t-data text-ink-soft">
            &mdash;<span className="sr-only">no per-line markup under cost-plus pricing</span>
          </span>
        ) : isLocked ? (
          <span className={valueClass}>{percentFromBps(line.markupBps)}</span>
        ) : (
          <input
            type="number"
            step="0.01"
            name="markupPercent"
            defaultValue={(line.markupBps / 100).toFixed(2)}
            form={formId}
            aria-label={`${LINE_FIELD_LABELS.markupPercent} for ${line.description}`}
            className="t-field w-20 text-right"
          />
        )}
      </td>
      {/*
       * THE PRICE THIS LINE CARRIES IN THE DOCUMENT — its allocated share of
       * the subtotal, not its own markup arithmetic (contracts/api.md §1 step
       * 18). Under `line_markup` the two are the same number; under
       * `cost_plus` every line's markup is zero and `customerPriceCents` is
       * BARE COST, so printing it put a Price column adding to $1,500.00
       * beside a Subtotal of $1,980.00 on this same screen. SC-004 is that
       * the column adds up to the number on the bid.
       */}
      <td className={`px-2 py-1 text-right ${inPencil ? "" : "font-bold"}`}>
        <span className={valueClass}>{money(line.allocatedPriceCents)}</span>
      </td>
      <td className="px-2 py-1 text-xs text-ink-soft">{line.source}</td>
      <td className="t-data px-2 py-1 text-xs text-ink-soft">
        {authorNameById.get(line.updatedBy) ?? "unknown"} · {relativeTime(line.updatedAt)}
      </td>
      {!isLocked && (
        // Polish audit C8: this cell used to be `<td className="flex …">`,
        // which overrides `display: table-cell` and strips the implicit `cell`
        // role in every major browser — the row then exposed 8 cells against a
        // 9-column header and table navigation derailed from there down,
        // dropping exactly the cell holding Save and Delete. The flexbox moved
        // inward.
        <td className="px-2 py-1">
          <div className="flex items-center gap-3">
            <button type="submit" form={formId} className="t-btn" aria-label={`Save ${line.description}`}>
              Save
            </button>
            {/*
             * Two different acts behind one button, so they carry two
             * different words (review P-6). `deleteLine` soft-marks an
             * AI-drafted line `rejected`: it stays on the ticket as a Void
             * row, counts for nothing, and the review screen puts it back.
             * That is what "Strike" means in this product — the footnote
             * under this table says so. A line with no `aiEventId` — anything
             * typed into "Write a line", anything an assembly inserted with a
             * quantity derived from the measurement report — takes the other
             * branch and is removed outright: no Void row, no restore, no
             * undo. Calling that "Strike" told an estimator their line was
             * recoverable at the moment it stopped being. Domain behaviour is
             * unchanged; this is the label telling the truth about it, with a
             * confirmation in front of the irreversible branch.
             */}
            <form action={deleteLineAction} className="contents">
              <input type="hidden" name="estimateId" value={estimateId} />
              <input type="hidden" name="estimateLineId" value={line.id} />
              {isAiLine ? (
                <button type="submit" className="t-btn-void" aria-label={`Strike ${line.description}`}>
                  Strike
                </button>
              ) : (
                <ConfirmSubmitButton
                  className="t-btn-void"
                  ariaLabel={`Delete ${line.description}`}
                  message={`Delete "${line.description}"? This line was written by hand, so it is removed outright — it cannot be put back.`}
                >
                  Delete
                </ConfirmSubmitButton>
              )}
            </form>
          </div>
        </td>
      )}
    </tr>
  );
}

/**
 * A struck line: deleted from the estimate, still on the ticket.
 *
 * Inherited UX defect 2. A rejected line is excluded from every total, so it
 * must not look editable and live — it carries no input, no Save, no price.
 * Printing it struck rather than hiding it is the honest version: the
 * contractor sees what came off, and the table agrees with its own subtotal.
 */
function VoidedLineRow({
  line,
  estimateId,
  isLocked,
}: {
  line: EstimateLineWithAmounts;
  estimateId: string;
  isLocked: boolean;
}) {
  return (
    <tr className="border-b border-rule bg-ground-sunk align-middle last:border-0">
      <th scope="row" className="px-2 py-1.5 text-left font-normal">
        <span className="flex flex-col gap-0.5">
          <span className="text-pencil line-through">{line.description}</span>
          <Stamp tone="red" className="w-fit">
            Void
          </Stamp>
        </span>
      </th>
      <td className="t-data px-2 py-1.5 text-right text-pencil line-through">{line.quantity}</td>
      <td className="t-data px-2 py-1.5 text-pencil line-through">{line.unit}</td>
      <td className="t-data px-2 py-1.5 text-right text-pencil line-through">{money(line.unitCostCents)}</td>
      <td className="t-data px-2 py-1.5 text-right text-pencil line-through">{percentFromBps(line.markupBps)}</td>
      <td className="t-data px-2 py-1.5 text-right text-pencil">
        &mdash;<span className="sr-only">counts nothing</span>
      </td>
      <td className="px-2 py-1 text-xs text-pencil">{line.source}</td>
      <td className="px-2 py-1 text-xs text-pencil">struck</td>
      {!isLocked && (
        <td className="px-2 py-1">
          <Link href={`/estimates/${estimateId}/review`} className="t-link text-sm">
            Put back
          </Link>
        </td>
      )}
    </tr>
  );
}

const TAX_BASIS_LABELS: Record<EstimateWithLines["estimate"]["taxBasis"], string> = {
  full_subtotal: "full subtotal",
  material_only: "materials only",
  none: "none",
};

function overheadTerm(estimate: EstimateWithLines["estimate"]): string {
  switch (estimate.overheadMethod) {
    case "per_labor_hour":
      return `Overhead (${money(estimate.overheadRateCentsPerHour)}/labor hour)`;
    case "percent_of_cost":
      return `Overhead (${percentFromBps(estimate.overheadBps, 2)} of cost)`;
    case "none":
      return "Overhead (none)";
  }
}

/**
 * T077 — the estimate-level pricing controls: mode, overhead method, profit
 * method, contingency, tax basis (FR-017/FR-018/FR-019/FR-022).
 *
 * TWO RULES THIS BLOCK IS BUILT AROUND:
 *
 *   - The MODE has its own form and its own refusals (FR-021): switching to
 *     cost-plus is refused while any line carries a markup, NAMING the
 *     lines; switching back is refused while estimate-level overhead,
 *     contingency or profit is set. Both land here verbatim via `?error=`.
 *   - THE WORD "PROFIT" IS RESERVED FOR THE CONFIGURED RATE (T120). The
 *     tape's gross margin includes the overhead recovery, so under
 *     cost-plus it reads LARGER than the profit rate — a contractor who
 *     reads their overhead recovery as profit underbids the next job, and
 *     the sentence below the buildup says so on the sheet itself.
 */
function PricingBlock({
  estimate,
  totals,
  isOwner,
  isLocked,
}: {
  estimate: EstimateWithLines["estimate"];
  totals: EstimateWithLines["totals"];
  isOwner: boolean;
  isLocked: boolean;
}) {
  const costPlus = estimate.pricingMode === "cost_plus";
  const editable = isOwner && !isLocked;

  return (
    <TicketBlock title="Pricing" tone="stock" note={costPlus ? "cost-plus" : "per-line markup"}>
      {costPlus ? (
        <>
          {/* The buildup, in the computation order that is normative
              (contracts/api.md section 1 steps 12-17) — the same figures the
              totals engine produced, never a re-derivation. */}
          <dl>
            <Entry term="Direct cost">{money(totals.totalCostCents)}</Entry>
            <Entry term={`Contingency (${percentFromBps(estimate.contingencyBps, 2)})`}>
              {money(totals.contingencyCents)}
            </Entry>
            <Entry term={overheadTerm(estimate)}>{money(totals.overheadCents)}</Entry>
            <Entry term="Burdened cost">{money(totals.burdenedCostCents)}</Entry>
            <Entry
              term={`Profit (${estimate.profitMethod === "margin" ? "margin on price" : "markup on cost"}, ${percentFromBps(estimate.profitBps, 2)})`}
            >
              {money(totals.profitCents)}
            </Entry>
            <Entry term="Subtotal">{money(totals.subtotalCents)}</Entry>
            <Entry term="Tax basis">{TAX_BASIS_LABELS[estimate.taxBasis]}</Entry>
          </dl>
          <p className="mt-2 max-w-[52ch] text-xs text-ink-soft">
            The tape&rsquo;s gross margin includes the overhead recovery as well as this profit rate, so it
            reads larger than the rate set here. It is not the profit rate.
          </p>
        </>
      ) : (
        <>
          <p className="max-w-[52ch] text-sm text-ink-soft">
            Margin is carried on each line&rsquo;s markup. Estimate-level overhead, contingency and profit are
            not applied under per-line pricing.
          </p>
          <dl>
            <Entry term="Tax basis">{TAX_BASIS_LABELS[estimate.taxBasis]}</Entry>
          </dl>
        </>
      )}

      {editable && costPlus && (
        <form action={setEstimatePricingAction} className="mt-3 flex flex-col gap-3 border-t border-rule pt-3">
          <input type="hidden" name="estimateId" value={estimate.id} />
          <div className="flex flex-wrap items-end gap-3">
            <Field label="Overhead method">
              <select name="overheadMethod" defaultValue={estimate.overheadMethod} className="t-field">
                <option value="none">None</option>
                <option value="per_labor_hour">Per labor hour</option>
                <option value="percent_of_cost">Percent of cost</option>
              </select>
            </Field>
            <Field label="Overhead (%)" className="w-24">
              <input
                type="number"
                step="0.01"
                name="overheadPercent"
                defaultValue={(estimate.overheadBps / 100).toFixed(2)}
                className="t-field"
              />
            </Field>
            <Field label="Overhead ($/h)" className="w-28">
              <input
                type="number"
                step="0.01"
                name="overheadRatePerHourDollars"
                defaultValue={(estimate.overheadRateCentsPerHour / 100).toFixed(2)}
                className="t-field"
              />
            </Field>
          </div>
          <div className="flex flex-wrap items-end gap-3">
            <Field
              label="Profit method"
              hintId="profit-method-hint"
              hint="20% markup on $100 of cost is $20; a 20% margin on price is $25. The method is half the number."
            >
              <select
                name="profitMethod"
                defaultValue={estimate.profitMethod}
                aria-describedby="profit-method-hint"
                className="t-field"
              >
                <option value="markup">Markup on cost</option>
                <option value="margin">Margin on price</option>
              </select>
            </Field>
            <Field label="Profit (%)" className="w-24">
              <input
                type="number"
                step="0.01"
                name="profitPercent"
                defaultValue={(estimate.profitBps / 100).toFixed(2)}
                className="t-field"
              />
            </Field>
            <Field label="Contingency (%)" className="w-24">
              <input
                type="number"
                step="0.01"
                name="contingencyPercent"
                defaultValue={(estimate.contingencyBps / 100).toFixed(2)}
                className="t-field"
              />
            </Field>
            <Field label="Tax basis">
              <select name="taxBasis" defaultValue={estimate.taxBasis} className="t-field">
                <option value="full_subtotal">Full subtotal</option>
                <option value="material_only">Materials only</option>
                <option value="none">None</option>
              </select>
            </Field>
            <button type="submit" className="t-btn">
              Save pricing
            </button>
          </div>
        </form>
      )}

      {editable && !costPlus && (
        <form action={setEstimatePricingAction} className="mt-3 flex flex-wrap items-end gap-3 border-t border-rule pt-3">
          <input type="hidden" name="estimateId" value={estimate.id} />
          {/* Only the tax basis is settable under per-line pricing (FR-022 —
              it narrows what is taxed, never a second recovery of margin);
              the rest post their neutral values so one action serves both
              modes. */}
          <input type="hidden" name="overheadMethod" value="none" />
          <input type="hidden" name="overheadPercent" value="0" />
          <input type="hidden" name="overheadRatePerHourDollars" value="0" />
          <input type="hidden" name="profitMethod" value={estimate.profitMethod} />
          <input type="hidden" name="profitPercent" value="0" />
          <input type="hidden" name="contingencyPercent" value="0" />
          <Field label="Tax basis">
            <select name="taxBasis" defaultValue={estimate.taxBasis} className="t-field">
              <option value="full_subtotal">Full subtotal</option>
              <option value="material_only">Materials only</option>
              <option value="none">None</option>
            </select>
          </Field>
          <button type="submit" className="t-btn">
            Save tax basis
          </button>
        </form>
      )}

      {editable && (
        <form action={setPricingModeAction} className="mt-3 border-t border-rule pt-3">
          <input type="hidden" name="estimateId" value={estimate.id} />
          <input type="hidden" name="pricingMode" value={costPlus ? "line_markup" : "cost_plus"} />
          <button type="submit" className="t-btn">
            {costPlus ? "Switch to per-line markup" : "Switch to cost-plus pricing"}
          </button>
        </form>
      )}
    </TicketBlock>
  );
}
