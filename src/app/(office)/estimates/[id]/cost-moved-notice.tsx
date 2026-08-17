import { money } from "@/app/_ui/format";
import { Notice } from "@/app/_ui/ticket";

/**
 * T043a / T043b — THE PRICE THAT MOVED UNDERNEATH THE ESTIMATOR.
 *
 * A quantity edit re-reads the catalog row, because the per-component
 * pre-condition base genuinely cannot be recovered from the stored snapshot:
 * `estimate_line_modifier` records the AGGREGATE delta per condition, not the
 * per-component breakdown, so a `target: all` modifier cannot be inverted back
 * to the costs it started from. Without a base there is nothing to re-apply
 * the conditions to, and without re-applying them the line deltas cannot be
 * recomputed — which the "why is this number" panel rests on.
 *
 * So the re-read is necessary, and the answer is not to stop doing it but to
 * stop doing it SILENTLY. Measured on this codebase: a quantity change from 20
 * to 21 moved a subtotal from $1,650.00 to $2,194.50, where the quantity alone
 * accounts for $1,732.50 — a $462.00 jump, +26.7%, arriving on an act the
 * estimator understood as "change a quantity", with `review_state` untouched
 * and nothing on screen saying so.
 *
 * PENCIL, NOT STAMP RED. Nothing is blocked and nothing is wrong: the new
 * price is the current one, and the estimate is correct. What the estimator
 * needs is to be TOLD, in the world's own mark for "this number is not what
 * you think it is yet" — graphite, a dashed frame, and the movement written
 * out in words and figures.
 */
/**
 * A cost-movement figure off the query string, or `null` when it is not a
 * whole number of non-negative cents.
 *
 * VALIDATED RATHER THAN TRUSTED, because a query string is user input: without
 * this, `?costMovedFrom=oops` prints "$NaN moved to $NaN" on an estimate, and
 * a hand-edited URL could put any two figures beside a real line's name. It
 * lives beside the notice rather than in either page so both surfaces read the
 * same rule.
 */
export function parseMovedCents(raw: string | undefined): number | null {
  // `Number("")` and `Number(" ")` are BOTH 0, so an absent or blank parameter
  // would otherwise print "$0.00 moved to $0.00" on a line nothing happened to.
  if (raw === undefined || raw.trim() === "") return null;
  const value = Number(raw);
  return Number.isInteger(value) && value >= 0 ? value : null;
}

/**
 * The other half of the same seam: the query string an action redirects to
 * after a line edit.
 *
 * PURE, AND EXPORTED, so the wiring can be tested. A server action's own body
 * ends in `redirect(...)` and is awkward to assert on; the failure this guards
 * against is not awkward at all — it is `unitCostChange` being computed,
 * returned, and then quietly dropped on the way to the screen, which is
 * exactly what `editLine` did until review R-2 caught it. An empty string
 * means "nothing moved", which is the ordinary case.
 */
export function costMovedSearch(
  lineId: string,
  change: { fromCents: number; toCents: number } | undefined,
): string {
  if (!change) return "";
  const params = new URLSearchParams({
    costMovedLineId: lineId,
    costMovedFrom: String(change.fromCents),
    costMovedTo: String(change.toCents),
  });
  return `?${params.toString()}`;
}

export function CostMovedNotice({
  description,
  fromCents,
  toCents,
}: {
  /** The line's own name, so the notice names the row rather than "a line". */
  description: string | null;
  fromCents: number;
  toCents: number;
}) {
  const rose = toCents > fromCents;
  return (
    <Notice tone="pencil" heading="The catalog price moved under this line" role="status">
      <p className="max-w-[68ch]">
        {description ? <span className="font-medium">{description}</span> : "This line"} was priced at{" "}
        <span className="t-data">{money(fromCents)}</span> a unit and is now{" "}
        <span className="t-data">{money(toCents)}</span> — {rose ? "up" : "down"}{" "}
        <span className="t-data">{money(Math.abs(toCents - fromCents))}</span> a unit. Changing the quantity re-priced
        it from the price book, which has changed since this line was added. Nothing else about the line moved, and the
        new figure is the current one.
      </p>
    </Notice>
  );
}
