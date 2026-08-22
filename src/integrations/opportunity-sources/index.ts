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
 * And a third thing that is not a lock but a leash: `assertPermittedRequest`.
 * `opportunity_source` is a tenant table, so `base_url` is editable by the
 * company that owns the row. Without the origin check, editing that column
 * would turn an approved adapter into a fetcher pointed at any host on the
 * internet -- ingesting from a source absent from the approved list, which is
 * the thing FR-037 forbids, arrived at sideways. It runs on EVERY OUTBOUND
 * REQUEST rather than once on the stored row, because the row is not the
 * thing that leaves the process.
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
      /** The URL carries HTTP basic-auth userinfo. FR-037's second sentence, arrived at through a text column. */
      | "credentials_in_url"
      /** The URL carries a query string. An approved keyless extract needs none, and a key would ride in one. */
      | "query_not_permitted"
      /** The approved origin answered with a redirect. The pin cannot vouch for a host the response chose. */
      | "redirect_not_followed"
      /** The published extract is larger than a request-scoped read can carry. */
      | "extract_too_large"
      /** The registration records no basis on which access is permitted. FR-037's first sentence. */
      | "no_access_basis"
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

/**
 * THE REQUEST IS CHECKED TWICE, AND THE TWO CHECKS ANSWER DIFFERENT QUESTIONS.
 *
 * `assertPermittedRequest` answers "may THIS ADAPTER ask for this?" -- it
 * compares against the one origin that adapter is pinned to, and it runs on
 * every call the adapter makes through the injected seam, so a continuation
 * link out of a response body is refused before the seam is reached.
 *
 * `assertEgressPermitted` answers "may this request LEAVE?" -- it runs inside
 * the one function that names the platform `fetch`, on the exact string that
 * is about to be requested, against the origins of every approved source. It
 * exists because the first check was a claim about an argument somebody passed
 * upstream, and the seam was free to fetch something else entirely.
 *
 * Both share the two refusals that are about the request rather than the host,
 * because `new URL(x).origin` DISCARDS the userinfo and the query:
 * `https://roofco%40example.com:s3cret-password@sam.gov/x.csv` and
 * `https://sam.gov/x.csv?api_key=...` both compare equal to a pinned origin.
 */

/** Read a URL, or refuse by name. A string that is not a URL is not a permitted request. */
function readRequestUrl(subject: string, target: string): URL {
  try {
    return new URL(target);
  } catch {
    throw new OpportunitySourceError(
      `${subject} was asked to read a URL that cannot be read as one, so nothing can be retrieved from it.`,
      "origin_not_permitted",
    );
  }
}

/**
 * The two refusals that are about the REQUEST rather than about which host it
 * names, so they are the same wherever a request is checked.
 */
function assertNoCredentialMaterial(subject: string, url: URL): void {
  if (url.username.length > 0 || url.password.length > 0) {
    // The URL itself is NEVER echoed back: it is the thing carrying the secret.
    throw new OpportunitySourceError(
      `${subject} was asked to read a URL carrying a user name and password. Refused, and the URL is not repeated ` +
        "here because it is the thing carrying the secret. This product never accesses a third-party service using " +
        "a contractor's credentials on their behalf (FR-037); remove the credentials from the source's base URL.",
      "credentials_in_url",
    );
  }
  if (url.search.length > 0) {
    throw new OpportunitySourceError(
      `${subject} was asked to read a URL with a query string on it. Refused: the approved source is a published ` +
        "extract that needs no key and no parameters, so a query here is either a credential or a filter nobody " +
        "approved. Point the source at the extract's own address.",
      "query_not_permitted",
    );
  }
}

function assertPermittedRequest(adapter: OpportunitySourceAdapter, target: string): void {
  const subject = `Opportunity source "${adapter.key}"`;
  const url = readRequestUrl(subject, target);
  assertNoCredentialMaterial(subject, url);
  if (url.origin !== adapter.allowedOrigin) {
    throw new OpportunitySourceError(
      `Opportunity source "${adapter.key}" is approved to read ${adapter.allowedOrigin} and was asked to read ` +
        `${url.origin}. Retrieval refused: ingesting from a source absent from the approved list is what ` +
        "FR-037 forbids, and editing a URL is not how a source gets approved.",
      "origin_not_permitted",
    );
  }
}

declare const checkedAtTheChokePoint: unique symbol;

/**
 * A URL that `assertEgressPermitted` has looked at.
 *
 * There is no other way to produce one, and `egress` below -- the single
 * function in this product that names the platform `fetch` for an opportunity
 * -- takes nothing else. So a call that skips the check does not merely fail a
 * test: it fails to typecheck, because it has no permitted request to hand
 * over. That is the difference between a rule and a habit.
 */
type PermittedRequest = URL & { readonly [checkedAtTheChokePoint]: true };

/**
 * THE CHOKE POINT. Every outbound request for an opportunity is checked HERE,
 * on the exact string that is about to leave the process.
 *
 * Why this exists on top of `assertPermittedRequest`. That function pins what
 * an ADAPTER may ask for, and it is checked on the argument the adapter hands
 * the seam. But the seam is a function like any other, and a seam that took
 * the approved URL and requested a mirror of it instead was green: the check
 * had already happened, upstream, on a string that was no longer the one being
 * fetched. Five cases drove that seam and every one of them asserted the
 * `init` object rather than the URL.
 *
 * So the check moved to where the request actually is. It refuses:
 *
 *   1. USERINFO. FR-037's second sentence is "MUST NOT access any third-party
 *      service using a contractor's credentials on their behalf".
 *      `opportunity_source.base_url` is a `text` column on a tenant table and
 *      the whole argument for the origin leash is that a company can edit it;
 *      a contractor pasting a colleague's "working URL" with a password on it
 *      is the ORDINARY way that column gets filled in, not an exotic attack.
 *   2. A QUERY STRING. Refused deliberately, and it is the arguable one. The
 *      only approved source is a keyless published extract, so no query is
 *      needed to read it -- which means a query is either a credential
 *      (`?api_key=`) or a filter nobody approved, and both are things FR-037
 *      wants a person to look at. A publisher who one day requires a query
 *      parameter is a code change in the adapter, which is the same door
 *      adding a source uses. (A fragment is not refused: it is never sent.)
 *   3. A URL THAT IS NOT A URL.
 *   4. ANY ORIGIN THAT IS NOT AN APPROVED SOURCE'S. Derived from the registry
 *      rather than written down here, so an adapter added tomorrow is
 *      permitted tomorrow and nothing else ever is. Compared exactly --
 *      `origin.includes("sam.gov")` is the shape somebody reaches for and it
 *      passes `sam.gov.evil.example.com`.
 *
 * And redirects are refused in `egress` for the same reason: the approved list
 * names a host a person approved, and a host named by a response is not one.
 */
function assertEgressPermitted(target: string): PermittedRequest {
  const subject = "The opportunity fetch seam";
  const url = readRequestUrl(subject, target);
  assertNoCredentialMaterial(subject, url);
  const approved = approvedOpportunitySources().map((adapter) => adapter.allowedOrigin);
  if (!approved.includes(url.origin)) {
    throw new OpportunitySourceError(
      `${subject} was asked to request ${url.origin}, which is not the origin of any approved source. Refused at ` +
        "the point the request would have left the process: ingesting from a source absent from the approved list " +
        "is what FR-037 forbids, and it is forbidden however the URL was assembled.",
      "origin_not_permitted",
    );
  }
  return url as PermittedRequest;
}

/**
 * How long a published extract has to answer before the read is abandoned.
 *
 * `refreshOpportunities` runs INSIDE THE USER'S REQUEST by design
 * (contracts/events.md D13: there is no job). Without a ceiling, an
 * unresponsive publisher hangs a page render for as long as it likes. Thirty
 * seconds is long for a bulk file and short for a person watching a button.
 */
const EXTRACT_TIMEOUT_MS = 30_000;

/**
 * The most an extract may weigh before the read is refused.
 *
 * A number nobody can justify ships a feature that refuses in production while
 * looking safe; NO number ships one that OOMs a worker while looking safe, and
 * of the two failure modes a refusal is a sentence on a page and an unbounded
 * read is a dead worker. 64 MB is the defensible middle: larger than any daily
 * extract, smaller than a full archive. When the real file has been downloaded
 * once by hand (see `federal.ts` and docs/known-limitations.md), its measured
 * `Content-Length` replaces this with a stated multiple.
 */
const MAX_EXTRACT_BYTES = 64 * 1024 * 1024;

/**
 * Read the body, ABORTING PAST THE CEILING rather than buffering whatever
 * arrives. `await response.text()` on a multi-hundred-megabyte archive is the
 * memory problem this exists to refuse, and it refuses by name so the
 * contractor is told what happened -- `0054` stores the message on the source
 * row and the opportunities page prints it under "A source could not be read".
 */
async function readBoundedBody(body: ReadableStream<Uint8Array> | null, origin: string): Promise<string> {
  if (body === null) return "";
  const reader = body.getReader();
  const decoder = new TextDecoder("utf-8");
  const parts: string[] = [];
  let received = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      received += value.byteLength;
      if (received > MAX_EXTRACT_BYTES) {
        throw new OpportunitySourceError(
          `The extract published by ${origin} is larger than ${Math.round(MAX_EXTRACT_BYTES / (1024 * 1024))} MB, ` +
            "which is more than can be read inside a page request. Point this source's base URL at the daily extract " +
            "rather than the full archive.",
          "extract_too_large",
        );
      }
      parts.push(decoder.decode(value, { stream: true }));
    }
  } finally {
    await reader.cancel().catch(() => {});
  }
  parts.push(decoder.decode());
  return parts.join("");
}

/**
 * THE ONE FUNCTION IN THIS PRODUCT THAT NAMES `fetch` FOR AN OPPORTUNITY.
 *
 * It takes a `PermittedRequest` and nothing else, so there is no way to reach
 * it without having gone through `assertEgressPermitted` first: a caller
 * holding a string, or a `URL` it built itself, has nothing to hand over and
 * does not compile. That is the structural half of FR-037's "no ad-hoc fetch
 * path" -- the walk in `approved-sources.test.ts` is the tripwire half, and
 * this is the one that does not depend on anybody spelling anything a
 * particular way.
 *
 * REDIRECTS ARE NOT FOLLOWED (see the caller). `redirect: "follow"` made the
 * origin pin a claim about the FIRST hop only: a 302 from the approved origin
 * lands wherever it points, and nothing revalidated the final URL. The pin is
 * a statement about a host a person approved, and a host chosen by a response
 * is not one.
 */
function egress(request: PermittedRequest): Promise<Response> {
  return fetch(request.href, {
    method: "GET",
    headers: { accept: "text/csv, text/plain, */*" },
    redirect: "manual",
    signal: AbortSignal.timeout(EXTRACT_TIMEOUT_MS),
  });
}

/**
 * THE ONLY PLACE IN `src/` THAT REACHES THE NETWORK FOR AN OPPORTUNITY.
 *
 * Injected into every adapter rather than imported by any of them, so tests
 * run against a checked-in fixture with no network (T086) and so the tree can
 * be walked for a second fetch path nobody mentioned --
 * `approved-sources.test.ts` does exactly that, and this is the one hit it
 * expects.
 *
 * A 3xx is refused with the origin it wanted -- and only the ORIGIN, because a
 * redirect to object storage carries its signature in the query and that
 * message is printed on a page.
 */
export const defaultOpportunityFetch: OpportunityFetch = async (url) => {
  // The check is HERE, on the string this seam is about to request, and its
  // result is the only thing `egress` accepts. A seam that computed a mirror
  // of the approved URL and fetched that instead used to be green.
  const request = assertEgressPermitted(url);
  const response = await egress(request);
  if (response.status >= 300 && response.status < 400) {
    const location = response.headers.get("location");
    let target = "somewhere it did not name";
    if (location !== null) {
      try {
        target = new URL(location, request).origin;
      } catch {
        target = "an address that cannot be read as a URL";
      }
    }
    throw new OpportunitySourceError(
      `The approved source answered ${response.status} and redirected to ${target}. The redirect is not followed: ` +
        "the approved list names a host a person approved, and a host named by a response is not one. Record the " +
        "final address of the extract as this source's base URL instead.",
      "redirect_not_followed",
    );
  }
  return { status: response.status, body: await readBoundedBody(response.body, request.origin) };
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
  // FR-037's first sentence: "an explicit, recorded list of approved sources,
  // WHERE EACH ENTRY STATES THE BASIS ON WHICH ACCESS IS PERMITTED". That is
  // CHECKed on `opportunity_source.access_basis` in migration `0053` -- on a
  // table this function never reads. It takes a registration LITERAL, so a
  // caller synthesising one in memory bypassed the recorded half of the two
  // locks entirely. An empty basis is not a basis.
  if (source.accessBasis.trim().length === 0) {
    throw new OpportunitySourceError(
      `Opportunity source "${source.key}" was offered with no recorded basis on which access is permitted. ` +
        "FR-037 requires each approved entry to state one, and a blank is not a statement -- retrieval refused.",
      "no_access_basis",
    );
  }
  // Still checked here, before anything is called: a refusal that happens
  // after the request has gone out is not a refusal.
  assertPermittedRequest(adapter, source.baseUrl);

  /**
   * The seam the adapter is handed, with the pin ON EVERY CALL.
   *
   * The origin check above says something about a ROW. This says it about a
   * REQUEST, which is the thing that actually leaves the process. Without it
   * an adapter could follow a continuation link out of a response body, or
   * the `Link` column of every parsed row, to any host on the internet --
   * still one call site, still one fetch seam, still green.
   */
  const pinnedFetch: OpportunityFetch = async (target) => {
    assertPermittedRequest(adapter, target);
    return fetchImpl(target);
  };

  const result = await adapter.retrieve({
    source: buildRegistration(source),
    tradeClassificationCodes,
    fetch: pinnedFetch,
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
