import type {
  NormalisedOpportunity,
  OpportunityRetrievalInput,
  OpportunityRetrievalResult,
  OpportunitySourceAdapter,
} from "./types";

/**
 * The federal contract-opportunities adapter (T086).
 *
 * IT READS THE PUBLISHED BULK EXTRACT, NOT THE PER-REQUEST API, and that is
 * the point of the task rather than a convenience. research.md D13: the daily
 * extract "requires no key and carries no rate limit -- the publisher
 * explicitly directs high-volume consumers there rather than to the API".
 * Reading what a publisher asks high-volume consumers to read is the whole of
 * this product's relationship with the source, and it is also why
 * `OPPORTUNITY_SOURCE_FEDERAL_API_KEY` is not read anywhere in this codebase:
 * the key raises a ceiling on a path we do not take.
 *
 * IT NEVER SCRAPES THE WEB UI. There is no crawler here, no headless browser,
 * no session, and no contractor's credentials -- `OpportunityRetrievalInput`
 * has no room for any of those, and `approved-sources.test.ts` pins its key
 * set so it never grows any.
 *
 * THE FIXTURE, AND WHAT IT IS HONESTLY WORTH. `fixtures/federal-bulk-extract.csv`
 * is authored to the extract's PUBLISHED COLUMN LAYOUT rather than captured
 * from a live download -- this environment has no network, and inventing a
 * capture would have been worse than saying so. That is exactly why this
 * parser looks columns up BY HEADER NAME and refuses loudly when a required
 * one is absent, instead of indexing into fixed positions: a real extract with
 * extra columns, or columns in another order, still parses, and one that has
 * genuinely changed shape fails with the name of the column it wanted rather
 * than silently reading the wrong field into `official_url`.
 *
 * THIS SOURCE IS SEEDED SWITCHED OFF, and `endpointVerified: false` below is
 * what does it. `FEDERAL_BULK_EXTRACT_URL` is a DOCUMENTED DEFAULT, not a
 * verified endpoint: its path, its availability without a key and the exact
 * spelling of every column name in `COLUMNS` are taken from the extract's
 * published description, and this environment has no network to check them
 * with. An enabled source pointed at an address nobody has ever fetched makes
 * the first contractor who presses Refresh the experiment, so the row is
 * created off and stays off until four artefacts exist. They are a checklist
 * that produces evidence rather than a claim, and they are recorded in
 * docs/known-limitations.md:
 *
 *   1. a human downloads the extract once, from a browser, and records the
 *      FINAL URL AFTER REDIRECTS, the HTTP status, the `Content-Length` and
 *      the `Content-Type`;
 *   2. the HEADER ROW of that download is checked in as a second fixture, and
 *      ./federal.test.ts gains a case asserting that every value in `COLUMNS`
 *      appears in it -- that is what turns "documented default" into
 *      "verified endpoint";
 *   3. the measured `Content-Length` sets `MAX_EXTRACT_BYTES` in ./index.ts
 *      with a stated multiple, written beside the number;
 *   4. the recorded URL becomes `defaultBaseUrl`, `endpointVerified` becomes
 *      true, and the source is seeded enabled IN THE SAME CHANGE.
 *
 * Until then the read is bounded rather than uncapped -- ./index.ts streams
 * the body and refuses past 64 MB with a sentence naming the ceiling, and
 * carries a 30-second timeout, because `refreshOpportunities` runs inside the
 * user's request (contracts/events.md D13: there is no job) and an unbounded
 * `response.text()` there is a dead worker rather than a message on a page.
 *
 * `opportunity_source.base_url` is per company, so an operator can repoint
 * this once the right file is known, and the origin lock in ./index.ts means
 * it can only ever be repointed within the approved origin, with no
 * credentials and no query string on it.
 */

/** Roofing (research.md D13). Seeded as a company's trade classification, and the only code this trade bids under. */
export const ROOFING_NAICS_CODE = "238160";

/** The adapter's registry key, and `opportunity.source_key` for everything it produces. */
export const FEDERAL_SOURCE_KEY = "federal_contract_opportunities";

const FEDERAL_ORIGIN = "https://sam.gov";

/**
 * The published daily extract of active contract opportunities.
 *
 * Seeded as the registry row's `base_url`; the row is editable by the company
 * that owns it, and `allowedOrigin` below is what keeps an edit from turning
 * this adapter into a general-purpose fetcher.
 */
const FEDERAL_BULK_EXTRACT_URL = `${FEDERAL_ORIGIN}/api/prod/opps/v3/opportunities/archive/ContractOpportunitiesFullCSV.csv`;

/**
 * The columns this adapter reads, by the names the extract's header row
 * carries. Looked up by name (see the file docstring), so position changes
 * are not a defect and a rename is a loud one.
 */
const COLUMNS = {
  noticeId: "NoticeId",
  title: "Title",
  agency: "Department/Ind.Agency",
  subTier: "Sub-Tier",
  office: "Office",
  postedDate: "PostedDate",
  type: "Type",
  responseDeadline: "ResponseDeadLine",
  naics: "NaicsCode",
  popCity: "PopCity",
  popState: "PopState",
  active: "Active",
  link: "Link",
} as const;

/** Without these there is no opportunity to build, and a header missing one of them means the extract is not the extract. */
const REQUIRED_COLUMNS = [COLUMNS.noticeId, COLUMNS.title, COLUMNS.agency, COLUMNS.naics, COLUMNS.link] as const;

/**
 * Notice types that are NOT an invitation to price work.
 *
 * A DENYLIST rather than an allowlist, deliberately. An allowlist goes silent
 * the day the publisher introduces or renames a type -- a contractor would
 * simply stop seeing a category of work and have no way to know. A denylist
 * over-shows when that happens, which on a work-finding surface is the
 * survivable direction: the notice type is printed on every row, so a reader
 * can dismiss what does not apply, and nothing is hidden from them.
 */
const NON_BIDDABLE_TYPES = new Set(["award notice", "justification", "intent to bundle requirements (dod-funded)"]);

export class FederalExtractError extends Error {
  constructor(
    message: string,
    readonly code: "transport" | "unreadable_extract",
  ) {
    super(message);
    this.name = "FederalExtractError";
  }
}

/**
 * RFC 4180 field splitting: quoted fields may contain commas, doubled quotes
 * and newlines, all three of which the real extract's Description column
 * carries routinely. Written out rather than pulled in as a dependency
 * because plan.md's technical context says this feature adds none.
 */
export function parseCsv(text: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let field = "";
  let quoted = false;
  let i = 0;
  // A leading BOM is ordinary in a Windows-authored CSV and would otherwise
  // become part of the first header name, which is the sort of thing that
  // fails as "no NoticeId column" three steps away from its cause.
  if (text.charCodeAt(0) === 0xfeff) i = 1;

  const endField = () => {
    row.push(field);
    field = "";
  };
  const endRow = () => {
    endField();
    // A trailing newline must not produce a phantom row of one empty field.
    if (!(row.length === 1 && row[0] === "")) rows.push(row);
    row = [];
  };

  while (i < text.length) {
    const char = text[i]!;
    if (quoted) {
      if (char === '"') {
        if (text[i + 1] === '"') {
          field += '"';
          i += 2;
          continue;
        }
        quoted = false;
        i += 1;
        continue;
      }
      field += char;
      i += 1;
      continue;
    }
    if (char === '"') {
      quoted = true;
      i += 1;
      continue;
    }
    if (char === ",") {
      endField();
      i += 1;
      continue;
    }
    if (char === "\r") {
      // CRLF and a bare CR both end the row; the LF is consumed with it.
      if (text[i + 1] === "\n") i += 1;
      endRow();
      i += 1;
      continue;
    }
    if (char === "\n") {
      endRow();
      i += 1;
      continue;
    }
    field += char;
    i += 1;
  }
  if (quoted) {
    throw new FederalExtractError(
      "the extract ended inside a quoted field, so the last row is truncated -- refusing to read half a solicitation.",
      "unreadable_extract",
    );
  }
  if (field.length > 0 || row.length > 0) endRow();
  return rows;
}

/** `2026-08-01T00:00:00-04:00` and `2026-08-01` both mean the first of August. */
function toIsoDate(value: string): string | null {
  const match = /^(\d{4}-\d{2}-\d{2})/.exec(value.trim());
  return match ? match[1]! : null;
}

function toInstant(value: string): Date | null {
  const trimmed = value.trim();
  if (trimmed.length === 0) return null;
  const parsed = new Date(trimmed);
  return Number.isNaN(parsed.getTime()) ? null : parsed;
}

function bump(skipped: Record<string, number>, reason: string): void {
  skipped[reason] = (skipped[reason] ?? 0) + 1;
}

/**
 * Turn the extract's bytes into normalised opportunities, filtered to the
 * company's trade classification.
 *
 * Exported separately from `retrieve` so the parse is testable against the
 * checked-in fixture with no seam, no promise and no network in the picture
 * at all.
 */
export function parseFederalExtract(
  text: string,
  tradeClassificationCodes: readonly string[],
): OpportunityRetrievalResult {
  const rows = parseCsv(text);
  const header = rows[0];
  if (!header) {
    throw new FederalExtractError("the extract was empty -- not even a header row.", "unreadable_extract");
  }
  const index = new Map(header.map((name, position) => [name.trim(), position]));
  const missing = REQUIRED_COLUMNS.filter((name) => !index.has(name));
  if (missing.length > 0) {
    throw new FederalExtractError(
      `the extract is missing the column${missing.length === 1 ? "" : "s"} ${missing.join(", ")} -- ` +
        "its shape has changed, and reading the remaining columns by position would put the wrong data in the right fields.",
      "unreadable_extract",
    );
  }

  const wanted = new Set(tradeClassificationCodes.map((code) => code.trim()).filter((code) => code.length > 0));
  const opportunities: NormalisedOpportunity[] = [];
  const skipped: Record<string, number> = {};
  const seen = new Set<string>();

  for (const row of rows.slice(1)) {
    const cell = (name: string): string => {
      const position = index.get(name);
      return position === undefined ? "" : (row[position] ?? "").trim();
    };

    const naics = cell(COLUMNS.naics);
    if (wanted.size > 0 && !wanted.has(naics)) {
      bump(skipped, "other_trade");
      continue;
    }
    // "Active" is the publisher's own word for "still open". A notice that has
    // gone inactive stops appearing here, which is precisely what FR-036's
    // withdrawal marking is waiting to observe.
    if (cell(COLUMNS.active).toLowerCase() === "no") {
      bump(skipped, "not_active");
      continue;
    }
    const type = cell(COLUMNS.type);
    if (NON_BIDDABLE_TYPES.has(type.toLowerCase())) {
      bump(skipped, "not_biddable");
      continue;
    }
    const externalId = cell(COLUMNS.noticeId);
    if (externalId.length === 0) {
      bump(skipped, "no_notice_id");
      continue;
    }
    const link = cell(COLUMNS.link);
    // SC-007 is 100%, so a row with no official link is not presented at all.
    // Counted rather than dropped in silence: if this number is ever large,
    // the parser is reading the wrong column and the count is what says so.
    if (!link.startsWith("https://")) {
      bump(skipped, "no_official_link");
      continue;
    }
    const title = cell(COLUMNS.title);
    if (title.length === 0) {
      bump(skipped, "no_title");
      continue;
    }
    // The department is the agency of record; the sub-tier and office are how
    // a contractor actually recognises who is buying, so they are carried in
    // the same string rather than discarded.
    const agencyParts = [cell(COLUMNS.agency), cell(COLUMNS.subTier), cell(COLUMNS.office)].filter(
      (part) => part.length > 0,
    );
    if (agencyParts.length === 0) {
      bump(skipped, "no_agency");
      continue;
    }
    // The extract is a daily snapshot and has been known to carry a notice
    // twice; the database's own unique index would refuse the second write, so
    // the count is taken here where it can be reported rather than as an error.
    if (seen.has(externalId)) {
      bump(skipped, "duplicate_notice_id");
      continue;
    }
    seen.add(externalId);

    const city = cell(COLUMNS.popCity);
    const state = cell(COLUMNS.popState).toUpperCase();
    const place = [city, state].filter((part) => part.length > 0).join(", ");

    opportunities.push({
      externalId,
      title,
      agency: agencyParts.join(" - "),
      naicsCode: naics.length > 0 ? naics : null,
      placeOfPerformance: place.length > 0 ? place : null,
      placeOfPerformanceState: /^[A-Z]{2}$/.test(state) ? state : null,
      // The federal extract publishes city and state, never county. A company
      // whose service area is counties alone therefore matches nothing from
      // this source, which the settings surface says in as many words rather
      // than leaving them to conclude the product is broken.
      placeOfPerformanceCounty: null,
      postedOn: toIsoDate(cell(COLUMNS.postedDate)),
      dueAt: toInstant(cell(COLUMNS.responseDeadline)),
      officialUrl: link,
      rawPayload: Object.fromEntries(header.map((name, position) => [name.trim(), row[position] ?? ""])),
    });
  }

  return { opportunities, rowsRead: Math.max(rows.length - 1, 0), skipped };
}

export const federalOpportunityAdapter: OpportunitySourceAdapter = {
  key: FEDERAL_SOURCE_KEY,
  name: "Federal contract opportunities (SAM.gov)",
  accessBasis:
    "Published daily bulk extract of contract opportunities. No key and no rate limit; the publisher directs " +
    "high-volume consumers to the extract in preference to the per-request API. Public record, read as published " +
    "-- no account, no credentials, and the web interface is never scraped.",
  defaultBaseUrl: FEDERAL_BULK_EXTRACT_URL,
  allowedOrigin: FEDERAL_ORIGIN,
  // FALSE until the four artefacts of the launch gate exist (see the file
  // docstring). While it is false every company's registry row is seeded
  // SWITCHED OFF, which is the honest state for a URL nobody has fetched.
  endpointVerified: false,
  // The extract publishes PopCity and PopState and no county at all.
  publishesCounty: false,

  async retrieve({ source, tradeClassificationCodes, fetch }: OpportunityRetrievalInput): Promise<OpportunityRetrievalResult> {
    const response = await fetch(source.baseUrl);
    if (response.status !== 200) {
      throw new FederalExtractError(
        `${source.name} answered ${response.status} for its published extract.`,
        "transport",
      );
    }
    return parseFederalExtract(response.body, tradeClassificationCodes);
  },
};
