/**
 * Service area and trade classification, parsed and validated (T089a,
 * FR-033d).
 *
 * A PURE MODULE — no database, no `server-only` — so the company settings
 * domain, the settings action and the opportunities surface all read the same
 * rules rather than each holding an opinion, and so the rules are testable on
 * their own.
 *
 * WHY THIS VALIDATES AT ALL, RATHER THAN STORING WHAT SOMEBODY TYPED. These
 * three lists are the ONLY thing standing between a contractor and an empty
 * opportunities page. A state typed `TZ`, a NAICS code typed `23816`, a county
 * typed `Bell` with no state on it: every one of them stores cleanly, matches
 * nothing, and gives a contractor a blank list with no explanation — which is
 * precisely the outcome FR-033d exists to forbid. A refusal naming the entry
 * is the whole value here.
 */

/** Every USPS state and territory code, so a typo is refused rather than stored and silently matching nothing. */
export const US_STATE_CODES: readonly string[] = [
  "AL", "AK", "AZ", "AR", "CA", "CO", "CT", "DE", "DC", "FL",
  "GA", "HI", "ID", "IL", "IN", "IA", "KS", "KY", "LA", "ME",
  "MD", "MA", "MI", "MN", "MS", "MO", "MT", "NE", "NV", "NH",
  "NJ", "NM", "NY", "NC", "ND", "OH", "OK", "OR", "PA", "RI",
  "SC", "SD", "TN", "TX", "UT", "VT", "VA", "WA", "WV", "WI", "WY",
  // Territories. Federal solicitations are posted for all of them.
  "AS", "GU", "MP", "PR", "VI",
] as const;

const STATE_SET = new Set(US_STATE_CODES);

/**
 * A county is `ST:County Name`. The prefix is not decoration: Washington
 * County exists in thirty states.
 *
 * TWO PATTERNS, and the difference is deliberate. `COUNTY_PATTERN` is the
 * STORED form — upper-case state, no leniency — and it is what the domain
 * layer validates an array against, so nothing can put `tx:Bell` in a column
 * the matcher compares case-sensitively. `COUNTY_INPUT_PATTERN` is what a
 * person is allowed to TYPE; `parseCountyCodes` normalises it into the first.
 */
export const COUNTY_PATTERN = /^([A-Z]{2}):(.+)$/;
const COUNTY_INPUT_PATTERN = /^([A-Za-z]{2}):(.+)$/;

/** NAICS codes are two to six digits. Roofing is 238160. */
export const NAICS_PATTERN = /^\d{2,6}$/;

export class ServiceAreaFormatError extends Error {
  constructor(
    message: string,
    /** The entry that was refused, so the surface can point at it. */
    readonly entry: string,
  ) {
    super(message);
    this.name = "ServiceAreaFormatError";
  }
}

/**
 * Split what somebody typed into entries. Commas, newlines and semicolons all
 * separate, because a contractor pasting a list from a spreadsheet should not
 * have to guess which one this box wants.
 */
export function splitEntries(raw: string): string[] {
  return raw
    .split(/[,;\n\r]+/)
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0);
}

/** Two-letter USPS codes, upper-cased, de-duplicated, order preserved. Null when nothing was entered — which means NOT CONFIGURED. */
export function parseStateCodes(raw: string | readonly string[]): string[] | null {
  const entries = typeof raw === "string" ? splitEntries(raw) : [...raw];
  const seen: string[] = [];
  for (const entry of entries) {
    const code = entry.trim().toUpperCase();
    if (!STATE_SET.has(code)) {
      throw new ServiceAreaFormatError(
        `"${entry}" is not a US state or territory code. Use two-letter codes, for example TX, OK, NM.`,
        entry,
      );
    }
    if (!seen.includes(code)) seen.push(code);
  }
  return seen.length > 0 ? seen : null;
}

/** `ST:County Name`, with the state validated too — a county in a state that does not exist matches nothing. */
export function parseCountyCodes(raw: string | readonly string[]): string[] | null {
  const entries = typeof raw === "string" ? splitEntries(raw) : [...raw];
  const seen: string[] = [];
  for (const entry of entries) {
    const match = COUNTY_INPUT_PATTERN.exec(entry.trim());
    if (!match) {
      throw new ServiceAreaFormatError(
        `"${entry}" is not a county. Write it as STATE:County, for example TX:Bell — the state prefix is required ` +
          "because Washington County exists in thirty states, and a bare name would match all of them.",
        entry,
      );
    }
    const state = match[1]!.toUpperCase();
    if (!STATE_SET.has(state)) {
      throw new ServiceAreaFormatError(`"${entry}" names ${state}, which is not a US state or territory code.`, entry);
    }
    const code = `${state}:${match[2]!.trim()}`;
    if (code.endsWith(":")) {
      throw new ServiceAreaFormatError(`"${entry}" has a state but no county after it.`, entry);
    }
    if (!seen.includes(code)) seen.push(code);
  }
  return seen.length > 0 ? seen : null;
}

/** NAICS codes, digits only. */
export function parseNaicsCodes(raw: string | readonly string[]): string[] | null {
  const entries = typeof raw === "string" ? splitEntries(raw) : [...raw];
  const seen: string[] = [];
  for (const entry of entries) {
    const code = entry.trim();
    if (!NAICS_PATTERN.test(code)) {
      throw new ServiceAreaFormatError(
        `"${entry}" is not a NAICS code. They are two to six digits — roofing contractors are 238160.`,
        entry,
      );
    }
    if (!seen.includes(code)) seen.push(code);
  }
  return seen.length > 0 ? seen : null;
}

/** Render a stored list back into the box it was typed in. */
export function formatEntries(values: readonly string[] | null): string {
  return (values ?? []).join(", ");
}
