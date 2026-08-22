/**
 * The ingestion seam for public bid opportunities (T085, contracts/api.md
 * section 4's ingestion contract, which is normative):
 *
 *   "An adapter receives a source registry row and returns normalised
 *    opportunities. It MUST NOT be given credentials belonging to a
 *    contractor. A source not present in the registry is unreachable --
 *    there is no ad-hoc fetch path."
 *
 * Every type below exists to make one of those three sentences structural
 * rather than aspirational.
 *
 * `OpportunitySourceRegistration` is the WHOLE of what an adapter is handed
 * about a source: four public fields, and no way to reach a `Session`, an
 * `app_user`, a company secret or anything a contractor typed into another
 * product. That is not a comment — `approved-sources.test.ts` asserts the
 * exact key set of the object the registry passes, so a future parameter
 * carrying a token is a red test rather than a quiet capability.
 *
 * `OpportunityFetch` is the ONLY way an adapter reaches the network, and it
 * is injected rather than imported. Two things follow. Tests run with no
 * network at all (T086: "network access in tests: none") against a
 * checked-in fixture of the real extract format. And the single place in
 * `src/` that names the platform `fetch` for this purpose is the default
 * implementation in `./index.ts`, which the same test file pins by walking
 * the tree — a second fetch path added anywhere is what it is looking for.
 *
 * Deliberately thin: no database import, no `server-only`, no `@/lib/env`.
 * An adapter parses bytes into rows and is unit-testable on its own.
 */

/**
 * What an adapter is told about the source it is retrieving from. Exactly
 * the four public columns of `opportunity_source`, and nothing else, ever.
 *
 * `accessBasis` travels because the adapter is entitled to know on what
 * footing it is allowed to be here -- and because the surfaces print it, so
 * a contractor can see for themselves that the product is reading a
 * published extract rather than something it should not be reading (FR-038).
 */
export interface OpportunitySourceRegistration {
  key: string;
  name: string;
  accessBasis: string;
  baseUrl: string;
}

/** One HTTP response, reduced to what a bulk extract needs. Kept minimal so a test double is three lines. */
export interface OpportunityFetchResponse {
  status: number;
  body: string;
}

/** The injected network seam. An adapter has no other way out of the process. */
export type OpportunityFetch = (url: string) => Promise<OpportunityFetchResponse>;

/** Everything an adapter receives. The key set is pinned by test. */
export interface OpportunityRetrievalInput {
  source: OpportunitySourceRegistration;
  /**
   * The company's own configured trade classification (NAICS). The adapter
   * filters the extract down to these codes at the point of reading, so the
   * federal firehose is never carried across the wire into a tenant's rows.
   *
   * This is the company's own setting, not a credential: it says which work
   * they bid, not who they are. Roofing is 238160 (research.md D13).
   */
  tradeClassificationCodes: readonly string[];
  fetch: OpportunityFetch;
}

/**
 * One solicitation, normalised. The shape `opportunity` stores, minus the
 * columns the domain owns (`company_id`, `retrieved_at`, withdrawal).
 *
 * `officialUrl` is not optional and not nullable, here or in the database
 * (FR-034, SC-007). An adapter that cannot produce one for a row does not
 * produce the row.
 */
export interface NormalisedOpportunity {
  externalId: string;
  title: string;
  agency: string;
  naicsCode: string | null;
  /** As the source published it, for a human to read. */
  placeOfPerformance: string | null;
  /** Normalised for matching: two-letter USPS state code, upper case. */
  placeOfPerformanceState: string | null;
  /** Normalised for matching: `ST:County Name`. Null from sources that publish no county. */
  placeOfPerformanceCounty: string | null;
  /** `YYYY-MM-DD`, or null. */
  postedOn: string | null;
  /** Null where the source published no response deadline -- which is common, and which a pursue decision refuses by name rather than guessing at. */
  dueAt: Date | null;
  officialUrl: string;
  /** Exactly what the source published for this row, so a later parser change can be checked against what actually arrived. */
  rawPayload: unknown;
}

/**
 * What one retrieval produced.
 *
 * `skipped` is the half that stops a silent nothing. A filter that ate every
 * row of a 4,000-row extract and an extract that arrived empty look
 * identical from an opportunity count, and the difference is the difference
 * between "no public roofing work was posted this week" and "the product is
 * broken". The counts are reported per source, all the way to the screen.
 */
export interface OpportunityRetrievalResult {
  opportunities: NormalisedOpportunity[];
  /** How many rows the extract held, before any filtering. */
  rowsRead: number;
  /** Rows deliberately not turned into opportunities, keyed by the reason. */
  skipped: Record<string, number>;
}

/**
 * One approved source's reader.
 *
 * `allowedOrigin` is the second half of FR-037's lock. `opportunity_source`
 * is a tenant table, so its `base_url` is editable by the company that owns
 * the row; without this, pointing the federal adapter at another host would
 * be ingesting from a source absent from the approved list, which is exactly
 * what FR-037 forbids. The registry refuses a row whose `base_url` origin is
 * not this value, before the adapter is ever called.
 */
export interface OpportunitySourceAdapter {
  key: string;
  /** The source's name, as the surfaces print it (FR-038: name the source). */
  name: string;
  /** WHY access is permitted. Seeded onto every company's registry row, and printed beside the source. */
  accessBasis: string;
  /** The published endpoint this adapter reads. Seeded as the row's `base_url`. */
  defaultBaseUrl: string;
  /** The one origin this adapter may ever reach. */
  allowedOrigin: string;
  /**
   * Has a person downloaded this endpoint and recorded what came back?
   *
   * `false` means the URL above is a DOCUMENTED default rather than a
   * verified one, and the registry row is seeded SWITCHED OFF. A source
   * pointed at an address nobody has fetched is an experiment, and the first
   * contractor to press Refresh should not be the one running it. What turns
   * this true is a checklist that produces artefacts, not a claim -- see
   * `federal.ts` and docs/known-limitations.md.
   */
  endpointVerified: boolean;
  /**
   * Does this source publish a county for its places of performance?
   *
   * FR-033d lets a service area be states AND/OR counties, so a company may
   * legitimately configure counties alone -- and against a source that
   * publishes none, that is a permanently empty list. The flag is on the
   * ADAPTER so the surfaces can say which it is, and so the sentence becomes
   * automatically correct the day a source that does publish counties lands,
   * rather than being a hard-coded remark about the federal extract.
   */
  publishesCounty: boolean;
  retrieve(input: OpportunityRetrievalInput): Promise<OpportunityRetrievalResult>;
}
