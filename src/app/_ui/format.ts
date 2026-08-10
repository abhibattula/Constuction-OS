/**
 * One set of formatters for the whole ticket, so a dollar figure is typed the
 * same way on the estimate, the proposal, the print view and the homeowner's
 * canary copy. Previously eight pages each declared their own `Intl` instance
 * with the same options; this is that, deduplicated, with no output change.
 */

const usd = new Intl.NumberFormat("en-US", { style: "currency", currency: "USD" });

/** Money always arrives from the domain layer in integer cents. */
export function money(cents: number): string {
  return usd.format(cents / 100);
}

export const dateTimeFormatter = new Intl.DateTimeFormat("en-US", { dateStyle: "medium", timeStyle: "short" });
export const dateFormatter = new Intl.DateTimeFormat("en-US", { dateStyle: "medium" });

const relativeFormatter = new Intl.RelativeTimeFormat("en-US", { numeric: "auto" });
const RELATIVE_THRESHOLDS: [number, Intl.RelativeTimeFormatUnit][] = [
  [60, "second"],
  [60, "minute"],
  [24, "hour"],
  [30, "day"],
  [12, "month"],
  [Number.POSITIVE_INFINITY, "year"],
];

/** "3 hours ago" / "in 2 days" — the ticket's own clock, in the reader's words. */
export function relativeTime(date: Date | string | number): string {
  let diffSeconds = (new Date(date).getTime() - Date.now()) / 1000;
  let unit: Intl.RelativeTimeFormatUnit = "second";
  for (const [limit, nextUnit] of RELATIVE_THRESHOLDS) {
    if (Math.abs(diffSeconds) < limit) {
      unit = nextUnit;
      break;
    }
    diffSeconds /= limit;
  }
  return relativeFormatter.format(Math.round(diffSeconds), unit);
}

/** Basis points as the percent a contractor actually reads. */
export function percentFromBps(bps: number, digits = 1): string {
  return `${(bps / 100).toFixed(digits)}%`;
}

/** A counter ticket's own number: the short tail of a uuid, in ticket grammar. */
export function ticketNo(id: string, prefix = "NO."): string {
  return `${prefix} ${id.replace(/-/g, "").slice(-8).toUpperCase()}`;
}
