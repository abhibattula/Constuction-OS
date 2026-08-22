import { ESTIMATE_LINE_TYPES } from "@/db/schema/estimate";
import type { EstimateLineWithAmounts } from "@/modules/estimate";
import type { LineConditionExplanation } from "@/modules/estimate/explain";
import { money, percentFromBps } from "@/app/_ui/format";
import { Chip, Field, Notice } from "@/app/_ui/ticket";
import { updateLineDetailAction } from "./actions";

/**
 * T044 — THE "WHY IS THIS NUMBER WHAT IT IS" PANEL, and T043's line editor
 * under it.
 *
 * THE PANEL IS THE TRUST SURFACE OF THE WHOLE FEATURE. Every applied condition
 * prints its name, the reason it applied to THIS roof, and the cents it added
 * — and those amounts sum EXACTLY to the difference between the line's
 * unadjusted and adjusted cost. That exactness is not a rendering convention:
 * the engine rounds each step against the running basis and stores what it
 * did, so `Σ line_delta_cents == post - pre` holds by construction, and a
 * property test over a thousand generated cases says so. A panel whose figures
 * do not add up to the number beside them is not an explanation; it is an
 * invitation to an argument with a customer that nobody can win.
 *
 * THE CONDITIONS THAT DID NOT APPLY ARE HERE TOO, with the reason each did
 * not (SC-003). "Steep-slope did not apply — this report records no storey
 * count" is worth far more than silence, because a charge that is absent looks
 * identical whether it did not apply or could not be checked, and those are
 * different things to tell an estimator. The evaluator returns `missingVars`
 * exactly when the verdict is UNKNOWN, so the two are drawn differently rather
 * than run together.
 *
 * Drawn as a ticket's margin notes rather than as a modal: a ruled list under
 * the line it explains, with the amounts hard against the right margin, and
 * the totals it reconciles to above and below.
 */

const LINE_TYPE_WORDS: Record<(typeof ESTIMATE_LINE_TYPES)[number], string> = {
  standard: "Standard — priced into the estimate",
  unit_price: "Unit price — a rate, billed at actual",
  allowance: "Allowance — a capped figure",
  alternate: "Alternate — priced, outside the base bid",
  optional: "Optional — offered, not included",
  note: "Note — no money",
};

function dollars(cents: number): string {
  return (cents / 100).toFixed(2);
}

const COMPONENT_FIELDS = [
  { name: "materialDollars", label: "Material", key: "materialCostCents" },
  { name: "laborDollars", label: "Labor", key: "laborCostCents" },
  { name: "equipmentDollars", label: "Equipment", key: "equipmentCostCents" },
  { name: "subDollars", label: "Sub", key: "subCostCents" },
  { name: "otherDollars", label: "Other", key: "otherCostCents" },
] as const satisfies readonly { name: string; label: string; key: keyof EstimateLineWithAmounts }[];

export function LineDetail({
  line,
  explanation,
  estimateId,
  isLocked,
}: {
  line: EstimateLineWithAmounts;
  explanation: LineConditionExplanation | undefined;
  estimateId: string;
  isLocked: boolean;
}) {
  const applied = explanation?.applied ?? [];
  const movedCents = applied.reduce((sum, contribution) => sum + contribution.lineDeltaCents, 0);

  return (
    <details className="px-4 py-2">
      <summary className="flex cursor-pointer flex-wrap items-center justify-between gap-3">
        <span className="flex min-w-0 flex-wrap items-center gap-2">
          <span className="text-sm font-medium text-ink">{line.description}</span>
          {applied.length > 0 ? (
            <Chip>
              {applied.length} condition{applied.length === 1 ? "" : "s"}
            </Chip>
          ) : (
            <Chip tone="pencil">No conditions</Chip>
          )}
          {line.costUnclassified && <Chip tone="pencil">Cost not split</Chip>}
          {line.lineType !== "standard" && <Chip>{line.lineType.replace("_", " ")}</Chip>}
          {!line.taxable && <Chip>Not taxed</Chip>}
        </span>
        {/*
          BOTH FIGURES, EACH UNDER ITS OWN NAME (review L2). This column used
          to print a LINE COST on some rows and a CONDITION DELTA on others,
          told apart only by a leading `+` — $1,650.00 beside +$200.00, an
          order of magnitude between them, in a panel whose entire claim is
          that its numbers are unambiguous. The line's cost is always the
          first figure; what the conditions moved is a named term beside it,
          printed only when there is something to name.
        */}
        <span className="flex shrink-0 flex-wrap items-baseline justify-end gap-x-2 gap-y-0.5">
          <span className="t-data text-sm text-ink">{money(explanation?.adjustedLineCostCents ?? line.costCents)}</span>
          {movedCents !== 0 && (
            <>
              <span className="t-label text-ink-soft">conditions</span>
              <span className="t-data text-sm text-ink-soft">{signed(movedCents)}</span>
            </>
          )}
        </span>
      </summary>

      <div className="mt-3 flex flex-col gap-4 border-t border-rule pt-3">
        <WhyPanel line={line} explanation={explanation} />
        {!isLocked && <LineDetailForm line={line} estimateId={estimateId} />}
      </div>
    </details>
  );
}

function signed(cents: number): string {
  return cents > 0 ? `+${money(cents)}` : money(cents);
}

function WhyPanel({
  line,
  explanation,
}: {
  line: EstimateLineWithAmounts;
  explanation: LineConditionExplanation | undefined;
}) {
  if (!explanation) {
    return <p className="text-sm text-ink-soft">No pricing record for this line.</p>;
  }

  const { applied, unapplied, baseLineCostCents, adjustedLineCostCents } = explanation;
  const moved = adjustedLineCostCents - baseLineCostCents;

  return (
    <section className="flex flex-col gap-3" aria-label={`Why ${line.description} costs what it does`}>
      {/*
        h3, not h4 (group K's heading sweep; Group E's review left this open by
        name). The panel is drawn inside `TicketFrame title="Why these
        numbers"`, whose label strip is an `<h2>` — so opening at `<h4>` skipped
        a level and claimed a parent section nobody had drawn. The `<summary>`
        above carries the line's description, but a disclosure control is not a
        heading and a screen reader's heading list never saw it.
      */}
      <h3 className="t-label text-ink-soft">Why this number</h3>

      {applied.length === 0 ? (
        <p className="max-w-[68ch] text-sm text-ink-soft">
          {line.costUnclassified
            ? "This line's cost was entered as a total, so nobody has said what part of it is labor. A condition adjusts a PART of a cost — split it below and the ones that apply to this roof will start reaching it."
            : "No site condition applied to this line. Its cost is the price book's, unadjusted."}
        </p>
      ) : (
        <>
          <dl className="ruled" data-density="ledger">
            <div className="ruled-row flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1 py-2">
              <dt className="t-label text-ink-soft">Before conditions</dt>
              <dd className="t-data text-sm text-ink">{money(baseLineCostCents)}</dd>
            </div>
            {applied.map((contribution) => (
              <div
                key={contribution.code}
                className="ruled-row flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1 py-2"
              >
                <dt className="flex min-w-0 flex-col gap-0.5">
                  <span className="flex flex-wrap items-center gap-2">
                    <span className="text-sm text-ink">{contribution.name}</span>
                    <span className="t-data text-xs text-ink-soft">{contribution.code}</span>
                    {/* The FACTOR is ours, not this contractor's — FR-010
                        blocks a proposal and a bid until a human replaces it,
                        and the word says so beside the money it moved. */}
                    {contribution.baselineLabeled && <Chip tone="pencil">Industry baseline</Chip>}
                  </span>
                  {/* The sentence the evaluator wrote AT PRICING TIME, about
                      this roof. Not re-derived: it is what was true when the
                      money was decided. */}
                  <span className="max-w-[60ch] text-xs text-ink-soft">
                    {contribution.reason} · {percentFromBps(contribution.factorBps, 2)} on{" "}
                    {contribution.target === "all" ? "every component" : contribution.target}
                  </span>
                </dt>
                <dd className="t-data text-sm text-ink">{signed(contribution.lineDeltaCents)}</dd>
              </div>
            ))}
          </dl>
          <div className="flex items-baseline justify-between gap-3 border-t-[3px] border-double border-ink pt-2">
            <span className="t-label">With conditions</span>
            <span className="t-data text-sm font-bold text-ink">{money(adjustedLineCostCents)}</span>
          </div>
          {/*
            SAID OUT LOUD, because it is the panel's whole claim. The figures
            above are not a summary of the movement — they ARE the movement,
            and they reconcile to the cent by construction.
          */}
          <p className="max-w-[68ch] text-xs text-ink-soft">
            {applied.length === 1 ? "That condition" : `Those ${applied.length} conditions`} added{" "}
            <span className="t-data">{signed(moved)}</span> to this line, and the amounts above are exactly what each
            one added — {money(baseLineCostCents)} + {signed(moved)} = {money(adjustedLineCostCents)}. This is the
            line&apos;s cost taken component by component, which is the figure the arithmetic guarantees.
          </p>
        </>
      )}

      {unapplied.length > 0 && (
        <div className="flex flex-col gap-2">
          <h4 className="t-label text-ink-soft">Not applied, as things stand today</h4>
          <ul className="ruled" data-density="ledger">
            {unapplied.map((condition) => (
              <li key={condition.code} className="flex flex-col gap-0.5 py-1.5">
                <span className="flex flex-wrap items-center gap-2">
                  <span className="text-sm text-pencil">{condition.name}</span>
                  <span className="t-data text-xs text-pencil">{condition.code}</span>
                  {/*
                    "DOES NOT APPLY" AND "COULD NOT BE CHECKED" ARE DIFFERENT
                    THINGS to tell an estimator about a charge that is not on
                    their estimate, and `missingVars` is non-empty exactly when
                    the verdict was unknown. Drawn as its own written mark, not
                    as a shade of grey.
                  */}
                  {condition.missingVars.length > 0 && <Chip tone="pencil">Not measured</Chip>}
                </span>
                <span className="max-w-[60ch] text-xs text-ink-soft">
                  {condition.missingVars.length > 0
                    ? `Could not be checked — ${condition.reason}.`
                    : `Did not apply — ${condition.reason}.`}
                </span>
              </li>
            ))}
          </ul>
          <p className="max-w-[68ch] text-xs text-ink-soft">
            Evaluated against the price book and the measurement as they stand now, not as they stood when this line was
            priced — so it answers &ldquo;what would apply today&rdquo;, which is what you want when a charge is
            missing.
          </p>
        </div>
      )}
    </section>
  );
}

/**
 * T043's line editor: the pre-waste quantity and its factor, the line type,
 * the tax flag, and the five components.
 *
 * THE BILLED QUANTITY IS NOT A BLANK HERE. It is derived from the two fields
 * beside it, through the same step-3 arithmetic the assembly path uses, which
 * is the entire point of holding them separately (research.md D7): an
 * estimator can see, defend and override the waste factor instead of finding
 * it multiplied into a number nobody can explain. The ledger row above still
 * takes a billed quantity typed directly — that sets the base to match and the
 * factor to zero, because someone who types 71 means 71 billed.
 */
function LineDetailForm({ line, estimateId }: { line: EstimateLineWithAmounts; estimateId: string }) {
  return (
    <form action={updateLineDetailAction} className="flex flex-col gap-3">
      <input type="hidden" name="estimateId" value={estimateId} />
      <input type="hidden" name="estimateLineId" value={line.id} />

      <fieldset className="flex flex-wrap items-end gap-3 border border-rule p-3">
        <legend className="t-label px-1 text-ink-soft">Quantity and waste</legend>
        <Field label="Before waste" className="w-32">
          <input
            type="number"
            step="0.001"
            min="0"
            name="baseQuantity"
            defaultValue={line.baseQuantity}
            required
            aria-label={`Pre-waste quantity for ${line.description}`}
            className="t-field text-right"
          />
        </Field>
        <Field label="Waste (%)" className="w-28">
          <input
            type="number"
            step="0.01"
            min="0"
            name="wastePercent"
            defaultValue={(line.wasteBps / 100).toFixed(2)}
            aria-label={`Waste factor for ${line.description}`}
            className="t-field text-right"
          />
        </Field>
        <p className="flex flex-col gap-1">
          <span className="t-label text-ink-soft">Billed</span>
          <span className="t-data flex h-9 items-center text-sm text-ink">
            {line.quantity} {line.unit}
          </span>
        </p>
        <Field label="Line type" className="min-w-[16rem] flex-1">
          <select
            name="lineType"
            defaultValue={line.lineType}
            aria-label={`Line type for ${line.description}`}
            className="t-field"
          >
            {ESTIMATE_LINE_TYPES.map((type) => (
              <option key={type} value={type}>
                {LINE_TYPE_WORDS[type]}
              </option>
            ))}
          </select>
        </Field>
        <label className="flex h-9 items-center gap-2 text-sm text-ink">
          <input
            type="checkbox"
            name="taxable"
            defaultChecked={line.taxable}
            aria-label={`${line.description} is taxable`}
            className="h-4 w-4"
          />
          Taxable
        </label>
      </fieldset>

      <fieldset className="flex flex-col gap-2 border border-rule p-3">
        <legend className="t-label px-1 text-ink-soft">Cost components ($ per {line.unit})</legend>
        <div className="flex flex-wrap items-end gap-3">
          {COMPONENT_FIELDS.map((component) => (
            <Field key={component.name} label={component.label} className="w-28">
              <input
                type="number"
                step="0.01"
                min="0"
                name={component.name}
                defaultValue={dollars(line[component.key] as number)}
                aria-label={`${component.label} cost for ${line.description}`}
                className="t-field text-right"
              />
            </Field>
          ))}
          <p className="flex flex-col gap-1">
            <span className="t-label text-ink-soft">Unit cost</span>
            <span className="t-data flex h-9 items-center text-sm text-ink">{money(line.unitCostCents)}</span>
          </p>
        </div>
        {line.costUnclassified ? (
          <Notice tone="pencil" heading="This cost was entered as a total" role="status">
            The whole {money(line.unitCostCents)} sits in &ldquo;other&rdquo; because nobody said what part of it was
            material or labor. Split it and every condition scoped to a component can reach it — and per-labor-hour
            overhead gets a basis instead of a zero.
          </Notice>
        ) : (
          <p className="max-w-[68ch] text-xs text-ink-soft">
            The unit cost is the sum of these five. Saving them makes this cost yours: the conditions recorded above are
            cleared, because they described a price book figure this line would no longer be carrying.
          </p>
        )}
      </fieldset>

      <div>
        <button type="submit" className="t-btn" aria-label={`Save line detail for ${line.description}`}>
          Save line detail
        </button>
      </div>
    </form>
  );
}
