import { federalOpportunityAdapter } from "./federal";
import type {
  OpportunityFetch,
  OpportunityRetrievalResult,
  OpportunitySourceAdapter,
  OpportunitySourceRegistration,
} from "./types";

/**
 * THE APPROVED-SOURCE REGISTRY (T085, FR-037).
 *
 * "System MUST ingest only from an explicit, recorded list of approved
 * sources, where each entry states the basis on which access is permitted;
 * ingesting from a source absent from that list MUST be impossible without
 * adding it. System MUST NOT access any third-party service using a
 * contractor's credentials on their behalf."
 *
 * That requirement is enforced by TWO LOCKS, and neither opens the other:
 *
 *   1. THIS FILE. `ADAPTERS` is the approved list. A key with no adapter
 *      cannot be retrieved from, whatever a database row says, and adding one
 *      is a code change somebody reviews. There is no lookup by URL, no
 *      "generic HTTP source" adapter, and no way to pass a URL in.
 *   2. `opportunity_source`, per company: a row must exist and be `enabled`,
 *      and it records the basis on which access is permitted as data. The
 *      module iterates that table; nothing else reaches this function.
 *
 * And a third thing that is not a lock but a leash: `assertPermittedOrigin`.
 * `opportunity_source` is a tenant table, so `base_url` is editable by the
 * company that owns the row. Without the origin check, editing that column
 * would turn an approved adapter into a fetcher pointed at any host on the
 * internet -- ingesting from a source absent from the approved list, which is
 * the thing FR-037 forbids, arrived at sideways.
 *
 * NO CONTRACTOR'S CREDENTIALS, EVER. `buildRegistration` below is the only
 * thing that constructs what an adapter sees, and it constructs exactly four
 * public fields. There is no session in scope here, no `app_user`, no company
 * secret, and no parameter through which one could arrive.
 *
 * NO PRIVATE BID NETWORK IS OR WILL BE REGISTERED (research.md D14).
 * BuildingConnected, PlanHub, ConstructConnect, Dodge and their peers
 * prohibit automated collection; several additionally prohibit repackaging
 * their data. Adding one here would be adding it to an approved list it is
 * not approved for, and logging in as a customer to pull their bid board gets
 * THEIR account banned -- a churn event we would have caused.
 */

export class OpportunitySourceError extends Error {
  constructor(
    message: string,
    readonly code:
      /** No adapter is registered under this key. The source is unreachable, which is the intended answer. */
      | "unregistered_source"
      /** The registry row's `base_url` is not on the adapter's pinned origin. */
      | "origin_not_permitted"
      /** The adapter returned something that is not presentable -- an opportunity with no link, an empty title. */
      | "invalid_opportunity",
  ) {
    super(message);
    this.name = "OpportunitySourceError";
  }
}

/**
 * Every approved source, by key. Frozen because a registry a caller can push
 * to is not a registry.
 */
const ADAPTERS: Readonly<Record<string, OpportunitySourceAdapter>> = Object.freeze({
  [federalOpportunityAdapter.key]: federalOpportunityAdapter,
});

/** The approved list itself, for the module that seeds a company's registry rows from it and for the surfaces that name the source. */
export function approvedOpportunitySources(): OpportunitySourceAdapter[] {
  return Object.values(ADAPTERS);
}

/**
 * Resolve an adapter by key. FAILS CLOSED and says why: a source absent from
 * the approved list is unreachable, and a caller holding a row for it gets a
 * refusal naming the key rather than `undefined` to null-deref.
 */
export function getOpportunityAdapter(key: string): OpportunitySourceAdapter {
  const adapter = ADAPTERS[key];
  if (!adapter) {
    throw new OpportunitySourceError(
      `No adapter is registered for opportunity source "${key}". A source absent from the approved list is ` +
        "unreachable (FR-037); adding one is a code change, not a database row.",
      "unregistered_source",
    );
  }
  return adapter;
}

/** The row's `base_url` must live on the adapter's own origin. See the file docstring. */
function assertPermittedOrigin(adapter: OpportunitySourceAdapter, baseUrl: string): void {
  let origin: string;
  try {
    origin = new URL(baseUrl).origin;
  } catch {
    throw new OpportunitySourceError(
      `Opportunity source "${adapter.key}" has an unreadable base URL, so nothing can be retrieved from it.`,
      "origin_not_permitted",
    );
  }
  if (origin !== adapter.allowedOrigin) {
    throw new OpportunitySourceError(
      `Opportunity source "${adapter.key}" is approved to read ${adapter.allowedOrigin} and its recorded base URL ` +
        `points at ${origin}. Retrieval refused: ingesting from a source absent from the approved list is what ` +
        "FR-037 forbids, and editing a URL is not how a source gets approved.",
      "origin_not_permitted",
    );
  }
}

/**
 * THE ONLY PLACE IN `src/` THAT REACHES THE NETWORK FOR AN OPPORTUNITY.
 *
 * Injected into every adapter rather than imported by any of them, so tests
 * run against a checked-in fixture with no network (T086) and so the tree can
 * be walked for a second fetch path nobody mentioned --
 * `approved-sources.test.ts` does exactly that, and this is the one hit it
 * expects.
 */
export const defaultOpportunityFetch: OpportunityFetch = async (url) => {
  const response = await fetch(url, {
    method: "GET",
    headers: { accept: "text/csv, text/plain, */*" },
    redirect: "follow",
  });
  return { status: response.status, body: await response.text() };
};

/**
 * Exactly what an adapter is told about a source. Four public fields, built
 * here and nowhere else, frozen so an adapter cannot write back into it.
 */
function buildRegistration(source: OpportunitySourceRegistration): OpportunitySourceRegistration {
  return Object.freeze({
    key: source.key,
    name: source.name,
    accessBasis: source.accessBasis,
    baseUrl: source.baseUrl,
  });
}

/**
 * Retrieve from ONE approved source: resolve the adapter, check the origin,
 * hand it the four public fields and the fetch seam, and check what comes
 * back before anyone stores it.
 *
 * The output check is not defensive tidiness. `opportunity.official_url` is
 * `NOT NULL` and CHECKed https at the database, so a bad row would fail as a
 * constraint violation halfway through a batch; catching it here means the
 * refusal names the adapter and the notice, and the caller reports it against
 * that source rather than losing the whole refresh.
 */
export async function retrieveFromSource(
  source: OpportunitySourceRegistration,
  tradeClassificationCodes: readonly string[],
  fetchImpl: OpportunityFetch = defaultOpportunityFetch,
): Promise<OpportunityRetrievalResult> {
  const adapter = getOpportunityAdapter(source.key);
  assertPermittedOrigin(adapter, source.baseUrl);

  const result = await adapter.retrieve({
    source: buildRegistration(source),
    tradeClassificationCodes,
    fetch: fetchImpl,
  });

  for (const candidate of result.opportunities) {
    if (!candidate.officialUrl.startsWith("https://")) {
      throw new OpportunitySourceError(
        `Adapter "${adapter.key}" returned notice ${JSON.stringify(candidate.externalId)} with no official public ` +
          "link. SC-007 requires one on every presented opportunity, so the whole retrieval is refused rather than " +
          "storing a solicitation nobody can check.",
        "invalid_opportunity",
      );
    }
    if (candidate.externalId.trim().length === 0 || candidate.title.trim().length === 0 || candidate.agency.trim().length === 0) {
      throw new OpportunitySourceError(
        `Adapter "${adapter.key}" returned an opportunity missing its identifier, title or agency.`,
        "invalid_opportunity",
      );
    }
  }

  return result;
}

export { federalOpportunityAdapter, FEDERAL_SOURCE_KEY, ROOFING_NAICS_CODE } from "./federal";
export type {
  NormalisedOpportunity,
  OpportunityFetch,
  OpportunityFetchResponse,
  OpportunityRetrievalInput,
  OpportunityRetrievalResult,
  OpportunitySourceAdapter,
  OpportunitySourceRegistration,
} from "./types";
