import Link from "next/link";
import { CONDITION_CATEGORIES, CONDITION_TARGETS, type conditionModifier } from "@/db/schema/conditions";
import { PRICE_BOOK_ITEM_KINDS } from "@/db/schema/pricebook";
import { AuthError, requireRole } from "@/lib/auth";
import { hasIntegration } from "@/lib/env";
import { listConditionModifiers } from "@/modules/pricebook";
import { BASELINE_CONDITION_MODIFIERS } from "@/modules/pricebook/baseline";
import {
  CONDITION_COMPARE_OPS,
  conditionFormOf,
  describeCondition,
  variableLabel,
  type ConditionCompareOp,
  type ConditionForm,
} from "@/modules/pricebook/conditions";
import { MEASUREMENT_FORMULA_KEYS } from "@/modules/pricebook/formula";
import { ConfirmSubmitButton } from "@/app/_ui/confirm-submit-button";
import { ErrorNotice } from "@/app/_ui/error-notice";
import { Blanks, Chip, Field, Masthead, Notice, TicketBlock, TicketFrame } from "@/app/_ui/ticket";
import {
  addIndustryBandsAction,
  createConditionAction,
  deleteConditionAction,
  updateConditionAction,
} from "./actions";

interface ConditionsPageProps {
  searchParams: Promise<{ error?: string }>;
}

type Condition = typeof conditionModifier.$inferSelect;

/** The comparison words a contractor reads, in the order a form offers them. */
const OP_WORDS: Record<ConditionCompareOp, string> = {
  gte: "is at least",
  gt: "is more than",
  lte: "is at most",
  lt: "is less than",
  eq: "is exactly",
  neq: "is anything but",
};

/**
 * Which measurements a band can look at. Every whitelisted identifier the
 * formula evaluator knows, minus the two that are not facts about the roof:
 * `waste_bps` is a pricing setting rather than a measurement, and
 * `pitch_multiplier`/`field_squares` are DERIVED — a band keyed on a derived
 * value would be true of a roof nobody measured differently.
 */
const CONDITION_VARIABLES = MEASUREMENT_FORMULA_KEYS.filter(
  (key) => key !== "waste_bps" && key !== "pitch_multiplier" && key !== "field_squares",
);

/** A factor as a contractor writes it: +25%, -10%, 0 for neutral. */
function signedPercent(bps: number): string {
  const value = (bps / 100).toFixed(2);
  return bps > 0 ? `+${value}%` : `${value}%`;
}

/**
 * Site conditions (T042, T042a) — the named, banded adjustments that make a
 * price reflect the job rather than the roof's area.
 *
 * THE PREDICATE IS A FORM, NOT A TEXT FIELD, and that is research.md D6's
 * whole argument rather than a styling choice: a condition has to be
 * renderable, explainable and AUTHORABLE BY A NON-PROGRAMMER. A `<textarea>`
 * of JSON would be a mini-language with worse ergonomics and no validation —
 * exactly what structured predicates were chosen over.
 *
 * The form covers one clause, because every band the industry actually uses is
 * one clause: Xactimate's `RFG STEEP` is 7/12-9/12, `RFG HIGH` is storeys at
 * least 2, `ARMV` is layers exactly 2. A stored predicate the form cannot
 * represent — nested `all`/`any`/`not`, which nothing in this product can
 * currently author — is shown READ-ONLY in its own words, and its Save leaves
 * `condition` out of the patch entirely rather than flattening it.
 */
export default async function ConditionsPage({ searchParams }: ConditionsPageProps) {
  let session;
  try {
    session = await requireRole("owner_office");
  } catch (error) {
    if (error instanceof AuthError) {
      return null;
    }
    throw error;
  }
  const { error } = await searchParams;

  if (!hasIntegration("database")) {
    return (
      <div className="flex flex-col gap-6">
        <Masthead title="Site conditions" />
        <Blanks lines={3}>Database is not configured.</Blanks>
      </div>
    );
  }

  const conditions = await listConditionModifiers(session);
  const heldCodes = new Set(conditions.map((row) => row.code));
  const missingBaselineCodes = BASELINE_CONDITION_MODIFIERS.filter((band) => !heldCodes.has(band.code));
  const activeCount = conditions.filter((row) => row.active).length;

  return (
    <div className="flex flex-col gap-6">
      <Masthead
        title="Site conditions"
        meta={`${activeCount} of ${conditions.length} live`}
        lede="A steep, two-storey, two-layer roof costs more LABOR and not one cent more shingle. A condition names that fact, says which measurement decides it, and multiplies the cost component it actually drives — so every adjustment on an estimate can be shown to a customer with the reason it applied."
      />

      {error && <ErrorNotice heading="Not saved">{error}</ErrorNotice>}

      {/*
        T042a. Every company provisioned before this feature has zero bands,
        permanently, and nothing told them: the seed skips a company that
        already has a catalog and no migration backfills — deliberately,
        because a change to a contractor's pricing configuration must be an
        explicit, audited human act and never a migration side effect.
        This is that act.
      */}
      {missingBaselineCodes.length > 0 && (
        <Notice
          tone="pencil"
          heading={conditions.length === 0 ? "No conditions configured" : "The industry bands are not all here"}
          role="status"
        >
          <div className="flex flex-col gap-3">
            <p className="max-w-[68ch]">
              {conditions.length === 0
                ? "Nothing on your estimates currently reflects pitch, storey height or layer count. The trade's standard bands are known — Xactimate carries them, and so does NECA's labor-unit manual — and they can be added here as a starting point."
                : "Some of the trade's standard bands are missing from your catalog."}{" "}
              They land <span className="pencil-mark">in pencil</span>: labelled industry baseline, so an estimate
              using one needs a human to look at the percentage before it can go out as a proposal or a bid.
            </p>
            <ul className="ruled" data-density="ledger">
              {missingBaselineCodes.map((band) => (
                <li key={band.code} className="flex flex-wrap items-baseline justify-between gap-3 py-1.5 text-sm">
                  <span className="text-ink">
                    {band.name} <span className="t-data text-xs text-ink-soft">{band.code}</span>
                  </span>
                  <span className="t-data text-sm text-ink-soft">
                    {signedPercent(band.factorBps)} on {band.target}
                    {band.active ? "" : " · off until you turn it on"}
                  </span>
                </li>
              ))}
            </ul>
            <form action={addIndustryBandsAction}>
              <button type="submit" className="t-btn-stamp">
                Add the industry bands
              </button>
            </form>
          </div>
        </Notice>
      )}

      <TicketFrame title="Conditions" note={conditions.length > 0 ? `${conditions.length}` : undefined}>
        {conditions.length === 0 ? (
          <div className="p-4">
            <Blanks lines={3}>
              No conditions yet — add the industry bands above, or write your own below.
            </Blanks>
          </div>
        ) : (
          <ul className="ruled" data-density="ledger">
            {conditions.map((condition) => (
              <li key={condition.id} className="px-4 py-2">
                <ConditionRow condition={condition} />
              </li>
            ))}
          </ul>
        )}
      </TicketFrame>

      <TicketBlock title="Write a new condition">
        <form action={createConditionAction} className="flex flex-col gap-4">
          <div className="flex flex-wrap items-end gap-3">
            <Field label="Code" className="w-40" hintId="new-code-hint" hint="What a bid document prints. STEEP_GT, HIGH_2STORY.">
              <input type="text" name="code" required aria-describedby="new-code-hint" className="t-field" />
            </Field>
            <Field label="Name" className="min-w-[14rem] flex-1">
              <input type="text" name="name" required className="t-field" />
            </Field>
            <Field label="Kind of condition" className="w-40">
              <select name="category" defaultValue="pitch" className="t-field" required>
                {CONDITION_CATEGORIES.map((category) => (
                  <option key={category} value={category}>
                    {category}
                  </option>
                ))}
              </select>
            </Field>
          </div>

          <div className="flex flex-wrap items-end gap-3">
            <Field label="Adjusts" className="w-40" hintId="new-target-hint" hint="Which part of the cost this moves.">
              <select name="target" defaultValue="labor" className="t-field" required aria-describedby="new-target-hint">
                {CONDITION_TARGETS.map((target) => (
                  <option key={target} value={target}>
                    {target === "all" ? "every component" : target}
                  </option>
                ))}
              </select>
            </Field>
            <Field label="By (%)" className="w-32" hintId="new-factor-hint" hint="+25 adds a quarter. A negative number is a discount.">
              <input
                type="number"
                step="0.01"
                name="factorPercent"
                defaultValue="0"
                required
                aria-describedby="new-factor-hint"
                className="t-field text-right"
              />
            </Field>
            <Field label="Order" className="w-28" hintId="new-order-hint" hint="Low first. Conditions stack multiplicatively, so order decides cents.">
              <input
                type="number"
                step="1"
                name="applyOrder"
                defaultValue="100"
                required
                aria-describedby="new-order-hint"
                className="t-field text-right"
              />
            </Field>
          </div>

          <PredicateFields idPrefix="new" form={{ kind: "always" }} />
          <KindScope idPrefix="new" appliesToKinds={null} />

          <div>
            <button type="submit" className="t-btn">
              Add condition
            </button>
          </div>
        </form>
      </TicketBlock>
    </div>
  );
}

function ConditionRow({ condition }: { condition: Condition }) {
  const form = conditionFormOf(condition.condition);
  const readOnlyPredicate = form === null;

  return (
    <details>
      <summary className="flex cursor-pointer flex-wrap items-center justify-between gap-3">
        <span className="flex min-w-0 flex-wrap items-center gap-2">
          <span className={`text-sm font-medium ${condition.baselineLabeled ? "pencil-mark" : "text-ink"}`}>
            {condition.name}
          </span>
          <span className="t-data text-xs text-ink-soft">{condition.code}</span>
          {condition.baselineLabeled && <Chip tone="pencil">Industry baseline</Chip>}
          {/* Not a stamp: `active` is a switch a human flips back and forth,
              not a state anything has committed to. */}
          {!condition.active && <Chip tone="pencil">Switched off</Chip>}
        </span>
        <span className="t-data text-sm text-ink">
          {signedPercent(condition.factorBps)} on {condition.target === "all" ? "every component" : condition.target}
        </span>
      </summary>

      <div className="mt-3 flex flex-col gap-4 border-t border-rule pt-3">
        <p className="max-w-[68ch] text-sm text-ink-soft">
          {describeCondition(condition.condition)}
          {condition.appliesToKinds
            ? `, on ${condition.appliesToKinds.join(", ")} items only`
            : ", on every kind of item"}
          .
        </p>

        <form action={updateConditionAction} className="flex flex-col gap-4">
          <input type="hidden" name="conditionModifierId" value={condition.id} />
          <input type="hidden" name="predicateReadOnly" value={readOnlyPredicate ? "on" : ""} />

          <div className="flex flex-wrap items-end gap-3">
            <Field label="Name" className="min-w-[14rem] flex-1">
              <input
                type="text"
                name="name"
                defaultValue={condition.name}
                required
                aria-label={`Name for ${condition.name}`}
                className="t-field"
              />
            </Field>
            <Field label="Adjusts" className="w-40">
              <select
                name="target"
                defaultValue={condition.target}
                aria-label={`What ${condition.name} adjusts`}
                className="t-field"
              >
                {CONDITION_TARGETS.map((target) => (
                  <option key={target} value={target}>
                    {target === "all" ? "every component" : target}
                  </option>
                ))}
              </select>
            </Field>
            <Field label="By (%)" className="w-32">
              <input
                type="number"
                step="0.01"
                name="factorPercent"
                defaultValue={(condition.factorBps / 100).toFixed(2)}
                required
                aria-label={`Percentage for ${condition.name}`}
                className="t-field text-right"
              />
            </Field>
            <Field label="Order" className="w-28">
              <input
                type="number"
                step="1"
                name="applyOrder"
                defaultValue={condition.applyOrder}
                required
                aria-label={`Apply order for ${condition.name}`}
                className="t-field text-right"
              />
            </Field>
            <label className="flex h-9 items-center gap-2 text-sm text-ink">
              <input
                type="checkbox"
                name="active"
                defaultChecked={condition.active}
                aria-label={`${condition.name} is switched on`}
                className="h-4 w-4"
              />
              Switched on
            </label>
          </div>

          {readOnlyPredicate ? (
            <Notice tone="pencil" heading="This condition is written as a combination" role="status">
              {describeCondition(condition.condition)}. The form here writes one clause at a time, so this one is shown
              rather than edited — saving leaves it exactly as it is. Everything else on this row is still editable.
            </Notice>
          ) : (
            <PredicateFields idPrefix={condition.id} form={form} />
          )}

          <KindScope idPrefix={condition.id} appliesToKinds={condition.appliesToKinds} />

          <div>
            <button type="submit" className="t-btn" aria-label={`Save ${condition.name}`}>
              Save
            </button>
          </div>
        </form>

        <form action={deleteConditionAction}>
          <input type="hidden" name="conditionModifierId" value={condition.id} />
          <ConfirmSubmitButton
            className="t-btn-void"
            ariaLabel={`Retire ${condition.name}`}
            message={`Retire "${condition.name}"? It stops applying to new pricing. Estimates already priced keep their own copy of the factor and the reason, so nothing you have quoted moves.`}
          >
            Retire condition
          </ConfirmSubmitButton>
        </form>
      </div>
    </details>
  );
}

/**
 * THE PREDICATE EDITOR. Four choices, then the fields the chosen one needs.
 *
 * Every field is rendered rather than revealed by script: this is a server
 * component and the page must work with no client JS at all, so the unused
 * inputs are simply ignored by the action according to the kind that was
 * chosen. The `<optgroup>`-free variable list is the measurement vocabulary
 * the evaluator actually knows — a name it has never heard of would produce a
 * condition that can never fire.
 */
function PredicateFields({ idPrefix, form }: { idPrefix: string; form: ConditionForm }) {
  return (
    // THE HINT IS ASSOCIATED, not merely adjacent (review L3). `idPrefix`
    // built an id here that nothing pointed at, so the paragraph below was
    // text a screen-reader user met in reading order and never as the
    // description of the controls it constrains.
    //
    // On the FIELDSET rather than on each control, and deliberately unlike the
    // per-field `hintId`/`hint` pattern the create form's own blanks use: this
    // paragraph is about the whole group — what "by hand only" means against
    // "every job", and that a band includes both its ends — so hanging it off
    // four separate inputs would read the same three sentences out four
    // times. A `<fieldset>` exposes `role="group"`, which takes a description.
    <fieldset
      className="flex flex-col gap-3 border border-rule p-3"
      aria-describedby={`${idPrefix}-predicate-hint`}
    >
      <legend className="t-label px-1 text-ink-soft">When does it apply?</legend>
      <div className="flex flex-wrap items-end gap-3">
        <Field label="Applies" className="w-52">
          <select
            name="predicateKind"
            defaultValue={form.kind}
            aria-label="When this condition applies"
            className="t-field"
          >
            <option value="compare">when a measurement compares</option>
            <option value="between">when a measurement is in a band</option>
            <option value="always">to every job</option>
            <option value="manual">by hand only</option>
          </select>
        </Field>
        <Field label="Measurement" className="w-56">
          <select
            name="predicateVar"
            defaultValue={form.var ?? "pitch_rise"}
            aria-label="Which measurement this condition looks at"
            className="t-field"
          >
            {CONDITION_VARIABLES.map((key) => (
              <option key={key} value={key}>
                {variableLabel(key)}
              </option>
            ))}
          </select>
        </Field>
        <Field label="Comparison" className="w-44">
          <select
            name="predicateOp"
            defaultValue={form.op ?? "gte"}
            aria-label="How to compare it"
            className="t-field"
          >
            {CONDITION_COMPARE_OPS.map((op) => (
              <option key={op} value={op}>
                {OP_WORDS[op]}
              </option>
            ))}
          </select>
        </Field>
        <Field label="Value" className="w-28">
          <input
            type="number"
            step="0.01"
            name="predicateValue"
            defaultValue={form.value ?? ""}
            aria-label="The number to compare against"
            className="t-field text-right"
          />
        </Field>
        <Field label="Band low" className="w-28">
          <input
            type="number"
            step="0.01"
            name="predicateLower"
            defaultValue={form.lower ?? ""}
            aria-label="Low end of the band"
            className="t-field text-right"
          />
        </Field>
        <Field label="Band high" className="w-28">
          <input
            type="number"
            step="0.01"
            name="predicateUpper"
            defaultValue={form.upper ?? ""}
            aria-label="High end of the band"
            className="t-field text-right"
          />
        </Field>
      </div>
      <p id={`${idPrefix}-predicate-hint`} className="max-w-[68ch] text-xs text-ink-soft">
        A band includes both ends: 7 to 9 covers a 9/12 roof. &ldquo;By hand only&rdquo; means the condition never fires
        on its own — deliberately different from &ldquo;every job&rdquo;, so a blank rule cannot become a charge on every
        estimate.
      </p>
    </fieldset>
  );
}

/**
 * Which catalog items a condition reaches.
 *
 * Every box ticked is stored as NULL — the column's own spelling for "no
 * restriction" — rather than as a five-element array, because a list that
 * shrank to nothing would silently change meaning.
 */
function KindScope({ idPrefix, appliesToKinds }: { idPrefix: string; appliesToKinds: string[] | null }) {
  const chosen = new Set(appliesToKinds ?? PRICE_BOOK_ITEM_KINDS);
  return (
    // Same association, same reasoning as `PredicateFields` above (review L3):
    // the paragraph describes the checkbox SET, not any one box, so it hangs
    // off the group rather than off five identical controls.
    <fieldset
      className="flex flex-wrap items-center gap-4 border border-rule p-3"
      aria-describedby={`${idPrefix}-kinds-hint`}
    >
      <legend className="t-label px-1 text-ink-soft">Which items does it reach?</legend>
      {PRICE_BOOK_ITEM_KINDS.map((kind) => (
        <label key={kind} className="flex items-center gap-2 text-sm text-ink">
          <input
            type="checkbox"
            name="appliesToKinds"
            value={kind}
            defaultChecked={chosen.has(kind)}
            aria-label={`Applies to ${kind} items`}
            className="h-4 w-4"
          />
          {kind}
        </label>
      ))}
      <p id={`${idPrefix}-kinds-hint`} className="w-full max-w-[68ch] text-xs text-ink-soft">
        A steep roof costs more labor and not one cent more shingle, so a pitch band belongs on labor alone. An
        unrestricted band also writes a zero-cent line into the explanation of every material line on the estimate,
        which is noise in a panel whose whole job is to explain.{" "}
        <Link href="/settings/price-book" className="t-link">
          The price book
        </Link>{" "}
        is where an item&apos;s kind is set.
      </p>
    </fieldset>
  );
}
