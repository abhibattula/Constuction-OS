/**
 * T079 / FR-037 — "System MUST ingest only from an explicit, recorded list of
 * approved sources, where each entry states the basis on which access is
 * permitted; ingesting from a source absent from that list MUST be impossible
 * without adding it. System MUST NOT access any third-party service using a
 * contractor's credentials on their behalf."
 *
 * WHERE THIS FILE SITS. FR-037 is enforced in three layers, and this file is
 * two of them. Read them in order of authority, because the order is the
 * point:
 *
 *   1. `./capability.test.ts` — THE MACHINERY IS NOT INSTALLED. The production
 *      dependency closure is pinned out of the lockfile, every module `src/`
 *      loads is a literal, every literal is a declared dependency, and nothing
 *      may load a module through a variable. An import that cannot resolve is
 *      not defeatable by aliasing it.
 *   2. SECTIONS 1–5 BELOW, and `assertEgressPermitted` in `./index.ts` — THE
 *      REQUEST IS CHECKED AT RUNTIME, on the exact string about to leave, by
 *      the function that mints the only value the single `fetch` call site
 *      accepts. A bypass does not compile.
 *   3. SECTION 6 — A TRIPWIRE over the parsed source of everything this
 *      repository runs. It has its own docstring saying what it does and does
 *      not catch, and it is a tripwire because three rounds of calling a text
 *      detector a guard were defeated: twice by one level of ordinary
 *      indirection, and once by the guard's own reading of the file.
 *
 * Nothing here takes a list of sources from anywhere. Every subject is derived:
 * the approved sources come from the registry itself, so an adapter added
 * tomorrow is checked tomorrow, on its access basis, its pinned origin and the
 * host it is allowed to reach; the module's public surface comes from its own
 * namespace, so an export that would let a caller register a source at runtime
 * is a red test and a visible diff rather than a capability;
 * `opportunity_source`'s columns come from the Drizzle table, so a column that
 * looks like a place to keep a contractor's password fails the day it is
 * declared.
 *
 * AND IT PROVES IT CAN FAIL. Every detector is run against a planted snippet
 * of the shape that beat its predecessor, so a green above means the detectors
 * still fire rather than that a query quietly stopped matching.
 */
import { getTableColumns } from "drizzle-orm";
import { afterEach, describe, expect, it, vi } from "vitest";
import { opportunitySource } from "@/db/schema/opportunity";
import {
  addressesIn,
  callTargets,
  calls,
  constructedTargets,
  elementAccesses,
  everyFileUnder,
  identifierCounts,
  isExecutable,
  isVitestFile,
  literalValues,
  memberPaths,
  moduleSpecifiers,
  parseSource,
  REPO_ROOT,
  ROOT_DIRECTORIES,
  stylesheetReferences,
  syntaxErrorCount,
  walkRepository,
  walkStylesheets,
  writtenNames,
  zoneOf,
  type ParsedSource,
} from "@/test/source-census";
import {
  approvedOpportunitySources,
  defaultOpportunityFetch,
  federalOpportunityAdapter,
  getOpportunityAdapter,
  OpportunitySourceError,
  retrieveFromSource,
} from "./index";
import type { NormalisedOpportunity, OpportunityFetch, OpportunitySourceRegistration } from "./types";

const REGISTRY_ROW: OpportunitySourceRegistration = {
  key: federalOpportunityAdapter.key,
  name: federalOpportunityAdapter.name,
  accessBasis: federalOpportunityAdapter.accessBasis,
  baseUrl: federalOpportunityAdapter.defaultBaseUrl,
};

/**
 * A header-only extract: enough columns that the federal parser accepts it and
 * finds nothing, so a case that DOES reach the adapter reads as "no rows"
 * rather than as a parse failure wearing the wrong error's clothes.
 */
const EMPTY_EXTRACT = "NoticeId,Title,Department/Ind.Agency,NaicsCode,Link\r\n";

/** A fetch that would answer if anything ever reached it. Most cases below assert it did not. */
function spyFetch(): OpportunityFetch & { mock: { calls: unknown[][] } } {
  return vi.fn(async () => ({ status: 200, body: EMPTY_EXTRACT })) as never;
}

// --- 1. a source absent from the registry is unreachable ------------------------------

describe("a source absent from the approved list cannot be retrieved from", () => {
  it("refuses an unregistered key by name, rather than returning undefined for a caller to null-deref", () => {
    expect(() => getOpportunityAdapter("buildingconnected")).toThrow(OpportunitySourceError);
    try {
      getOpportunityAdapter("buildingconnected");
    } catch (error) {
      expect((error as OpportunitySourceError).code).toBe("unregistered_source");
      expect((error as OpportunitySourceError).message).toContain("FR-037");
    }
  });

  it("refuses BEFORE touching the network — a database row is not an approval", async () => {
    const fetch = spyFetch();
    await expect(
      retrieveFromSource(
        { key: "planhub", name: "PlanHub", accessBasis: "somebody typed this", baseUrl: "https://planhub.com/feed" },
        ["238160"],
        fetch,
      ),
    ).rejects.toThrow(OpportunitySourceError);
    // The important half. A refusal that happens after the request has gone
    // out is not a refusal.
    expect(fetch).not.toHaveBeenCalled();
  });

  it("refuses a registry row edited to point an approved adapter at another host", async () => {
    const fetch = spyFetch();
    await expect(
      retrieveFromSource({ ...REGISTRY_ROW, baseUrl: "https://evil.example.com/extract.csv" }, ["238160"], fetch),
    ).rejects.toMatchObject({ code: "origin_not_permitted" });
    expect(fetch).not.toHaveBeenCalled();
  });

  it("refuses a LOOKALIKE host, which is what an origin check written as a substring test would allow", async () => {
    // `origin.includes("sam.gov")` is the shape somebody reaches for, and it
    // passes all three of these. Only an exact origin comparison refuses them,
    // and refusing them is the whole job: a registry row is editable by the
    // company that owns it.
    for (const baseUrl of [
      "https://sam.gov.evil.example.com/extract.csv",
      "https://notsam.gov/extract.csv",
      "http://sam.gov/extract.csv",
    ]) {
      const fetch = spyFetch();
      await expect(retrieveFromSource({ ...REGISTRY_ROW, baseUrl }, ["238160"], fetch), baseUrl).rejects.toMatchObject({
        code: "origin_not_permitted",
      });
      expect(fetch, baseUrl).not.toHaveBeenCalled();
    }
  });

  it("refuses a base URL carrying a contractor's user name and password, which `URL.origin` throws away", async () => {
    // FR-037's SECOND sentence: "MUST NOT access any third-party service using
    // a contractor's credentials on their behalf." `new URL(x).origin` reports
    // "https://sam.gov" for every one of these, so an origin comparison alone
    // approved them and handed them to `fetch`. `base_url` is a text column on
    // a tenant table and the whole argument for the leash is that a company
    // can edit it: somebody pasting a colleague's working URL, key and all, is
    // the ORDINARY way this column gets filled in.
    for (const baseUrl of [
      "https://roofco%40example.com:s3cret-password@sam.gov/api/prod/opps/v3/x.csv",
      "https://roofco%40example.com@sam.gov/api/prod/opps/v3/x.csv",
      "https://:s3cret-password@sam.gov/api/prod/opps/v3/x.csv",
    ]) {
      const fetch = spyFetch();
      const error = await retrieveFromSource({ ...REGISTRY_ROW, baseUrl }, ["238160"], fetch).catch((e) => e);
      expect(error, baseUrl).toBeInstanceOf(OpportunitySourceError);
      expect((error as OpportunitySourceError).code, baseUrl).toBe("credentials_in_url");
      // The refusal must not repeat the URL: it is the thing carrying the
      // secret, and this message is written to `opportunity_source.last_error`
      // and printed on the opportunities page.
      expect((error as OpportunitySourceError).message, baseUrl).not.toContain("s3cret-password");
      expect(fetch, baseUrl).not.toHaveBeenCalled();
    }
  });

  it("refuses a base URL carrying a query string, which is where a key rides", async () => {
    // Refused deliberately and it is the arguable one: the approved source is
    // a keyless published extract, so a query on the row is either a
    // credential or a filter nobody approved. A publisher that one day
    // requires a parameter is a code change in the adapter, which is the same
    // door adding a source uses.
    for (const baseUrl of [
      "https://sam.gov/api/prod/opps/v3/opportunities?api_key=CONTRACTORS-OWN-KEY",
      "https://sam.gov/api/prod/opps/v3/opportunities?limit=5000",
    ]) {
      const fetch = spyFetch();
      await expect(retrieveFromSource({ ...REGISTRY_ROW, baseUrl }, ["238160"], fetch), baseUrl).rejects.toMatchObject({
        code: "query_not_permitted",
      });
      expect(fetch, baseUrl).not.toHaveBeenCalled();
    }
  });

  it("refuses a registration with no recorded basis on which access is permitted (FR-037)", async () => {
    // The second of the two locks is `opportunity_source.access_basis`, which
    // `0053` CHECKs non-empty -- on a table this function never reads. It takes
    // a registration LITERAL, so a caller synthesising one in memory bypassed
    // the recorded half entirely. An empty basis is not a basis.
    for (const accessBasis of ["", "   "]) {
      const fetch = spyFetch();
      await expect(
        retrieveFromSource({ ...REGISTRY_ROW, accessBasis }, ["238160"], fetch),
        JSON.stringify(accessBasis),
      ).rejects.toMatchObject({ code: "no_access_basis" });
      expect(fetch, JSON.stringify(accessBasis)).not.toHaveBeenCalled();
    }
  });

  it("refuses a registry row whose base URL is not a URL at all", async () => {
    const fetch = spyFetch();
    await expect(retrieveFromSource({ ...REGISTRY_ROW, baseUrl: "not a url" }, ["238160"], fetch)).rejects.toMatchObject({
      code: "origin_not_permitted",
    });
    expect(fetch).not.toHaveBeenCalled();
  });

  it("permits a different PATH on the approved origin, because a publisher may move its own extract", async () => {
    const fetch = spyFetch();
    await retrieveFromSource({ ...REGISTRY_ROW, baseUrl: "https://sam.gov/api/other/extract.csv" }, ["238160"], fetch);
    expect(fetch).toHaveBeenCalledWith("https://sam.gov/api/other/extract.csv");
  });
});

// --- 1b. the pin is on the REQUEST, not on the row -------------------------------------

/**
 * The origin check used to run ONCE, on `source.base_url`, and then the seam
 * was handed to the adapter to call with any string it liked. That made it a
 * check on a stored row rather than on the thing that actually leaves the
 * process: an adapter following a continuation link out of a response body, or
 * the `Link` column of every parsed row, reaches whatever host the RESPONSE
 * names -- one call site, one seam, and the census above still says two.
 */
describe("every outbound request is checked, not merely the row it started from", () => {
  /** A parseable extract that ALSO carries continuation bait, in the two shapes a paginating adapter reaches for. */
  const CONTINUATION_BAIT = [
    "NoticeId,Title,Department/Ind.Agency,NaicsCode,PopState,Active,Type,Link",
    "n1,Roof replacement,DEPT OF DEFENSE,238160,TX,Yes,Solicitation,https://sam.gov/opp/n1/view",
    // The two shapes a paginating adapter reaches for, both pointing off the
    // approved origin. The old fixture had NEITHER, which is why a "follow the
    // next link" mutation was green: there was nothing for it to follow.
    "NextPage,https://bulk.example.com/page2",
    "Link: <https://bulk.example.com/page2>; rel=next",
    "",
  ].join("\r\n");

  it("refuses a call the ADAPTER makes to another host, after the row was already approved", async () => {
    const fetch = spyFetch();
    const spy = vi.spyOn(federalOpportunityAdapter, "retrieve").mockImplementation(async (input) => {
      // The shape that survived: a single call site, following a URL the
      // response body chose.
      await input.fetch("https://bulk.example.com/page2");
      return { opportunities: [], rowsRead: 0, skipped: {} };
    });
    try {
      await expect(retrieveFromSource(REGISTRY_ROW, ["238160"], fetch)).rejects.toMatchObject({
        code: "origin_not_permitted",
      });
    } finally {
      spy.mockRestore();
    }
    // And the refusal happened BEFORE the seam was reached, so no byte went out.
    expect(fetch).not.toHaveBeenCalled();
  });

  it("refuses a call the adapter makes carrying credentials, however it assembled the URL", async () => {
    const fetch = spyFetch();
    const spy = vi.spyOn(federalOpportunityAdapter, "retrieve").mockImplementation(async (input) => {
      await input.fetch("https://roofco%40example.com:s3cret-password@sam.gov/api/prod/opps/v3/x.csv");
      return { opportunities: [], rowsRead: 0, skipped: {} };
    });
    try {
      await expect(retrieveFromSource(REGISTRY_ROW, ["238160"], fetch)).rejects.toMatchObject({
        code: "credentials_in_url",
      });
    } finally {
      spy.mockRestore();
    }
    expect(fetch).not.toHaveBeenCalled();
  });

  it("makes exactly ONE request per retrieval, to the recorded URL and to nothing the body suggests", async () => {
    // The fixture used to have no continuation line at all, which is why a
    // "follow the next link" mutation stayed green: `toHaveBeenCalledTimes(1)`
    // is satisfied by an adapter that would have followed one had there been
    // one. So the bait is IN the body, in both shapes, and the assertion is on
    // the URLs rather than on the count.
    // Non-vacuity FIRST: if the bait is not in the body, this case proves
    // nothing at all — which is precisely how the shipped version of it
    // passed while the code followed whatever a response named.
    expect(CONTINUATION_BAIT, "the bait must be in the body, or this case is vacuous").toContain(
      "https://bulk.example.com/page2",
    );
    expect(CONTINUATION_BAIT.match(/https:\/\/bulk\.example\.com/g), "both bait shapes").toHaveLength(2);

    const seen: string[] = [];
    const fetch = vi.fn(async (url: string) => {
      seen.push(url);
      return { status: 200, body: CONTINUATION_BAIT };
    });
    const result = await retrieveFromSource(REGISTRY_ROW, ["238160"], fetch as never);
    expect(seen).toEqual([REGISTRY_ROW.baseUrl]);
    // ...and the bait rows were read as rows and skipped, not followed.
    expect(result.opportunities.map((row) => row.externalId)).toEqual(["n1"]);
  });
});

// --- 2. what an adapter is handed -----------------------------------------------------

describe("an adapter receives a source registry row, and nothing that belongs to a contractor", () => {
  it("is handed exactly three things, and the source is exactly its four public fields", async () => {
    const seen: unknown[] = [];
    const spy = vi.spyOn(federalOpportunityAdapter, "retrieve").mockImplementation(async (input) => {
      seen.push(input);
      return { opportunities: [], rowsRead: 0, skipped: {} };
    });
    try {
      // The caller's object carries MORE than the four public fields, which is
      // what a `select()` over a widened `opportunity_source` would hand in one
      // day. The registration must be BUILT from the four, not forwarded: a
      // version that passed the caller's object straight through would satisfy
      // a four-key assertion whenever the caller happened to pass four keys,
      // and would leak whatever the table grew.
      await retrieveFromSource(
        { ...REGISTRY_ROW, apiKey: "sk-live-not-yours", companyId: "company-1" } as never,
        ["238160"],
        spyFetch(),
      );
    } finally {
      spy.mockRestore();
    }

    const input = seen[0] as Record<string, unknown>;
    // The key sets, pinned. A future parameter carrying a session, an
    // `app_user`, an API key or a company secret is a failure HERE, in front
    // of a reviewer, rather than a capability nobody noticed arriving.
    expect(Object.keys(input).sort()).toEqual(["fetch", "source", "tradeClassificationCodes"]);
    expect(Object.keys(input.source as object).sort()).toEqual(["accessBasis", "baseUrl", "key", "name"]);
    expect(JSON.stringify(input)).not.toContain("sk-live-not-yours");
    // And it cannot write back into what it was given.
    expect(Object.isFrozen(input.source)).toBe(true);
  });

  it("carries the company's trade classification, which says what they bid and not who they are", async () => {
    const seen: unknown[] = [];
    const spy = vi.spyOn(federalOpportunityAdapter, "retrieve").mockImplementation(async (input) => {
      seen.push(input.tradeClassificationCodes);
      return { opportunities: [], rowsRead: 0, skipped: {} };
    });
    try {
      await retrieveFromSource(REGISTRY_ROW, ["238160", "238170"], spyFetch());
    } finally {
      spy.mockRestore();
    }
    expect(seen[0]).toEqual(["238160", "238170"]);
  });

  it("has nowhere to keep a credential: no column of the registry is secret-shaped", () => {
    const columns = Object.keys(getTableColumns(opportunitySource));
    // Derived from the table, so a `password` column added next year fails the
    // day it is declared rather than the day somebody notices.
    expect(columns.length).toBeGreaterThan(5);
    // Widened after review: the original list was seven words, and
    // `auth_header` walked straight through it. A word list can only name
    // what somebody thought of, which is why the guard that MATTERS is the
    // one below it -- a credential threaded into `buildRegistration` fails
    // whatever the column is called. This is the cheap half, so it may as
    // well be wide.
    const secretish = columns.filter((name) =>
      /pass|secret|token|credential|api_?key|apikey|cookie|session|oauth|bearer|login|auth|\bpwd?\b|\bpin\b|signature/i.test(
        name,
      ),
    );
    expect(
      secretish,
      "FR-037: the product NEVER accesses a third-party service using a contractor's credentials. " +
        "There must be nowhere to put one.",
    ).toEqual([]);
    // Non-vacuity: the detector fires on every shape it is looking for, and
    // stays quiet on the columns this table legitimately has.
    const detector = /pass|secret|token|credential|api_?key|apikey|cookie|session|oauth|bearer|login|auth|\bpwd?\b|\bpin\b|signature/i;
    for (const planted of ["api_key", "apiKey", "authHeader", "auth_header", "pw", "pwd", "sessionCookie", "bearerToken"]) {
      expect(detector.test(planted), planted).toBe(true);
    }
    for (const legitimate of ["key", "name", "baseUrl", "accessBasis", "enabled", "lastError"]) {
      expect(detector.test(legitimate), legitimate).toBe(false);
    }
  });
});

// --- 3. every approved source, derived from the registry ------------------------------

/**
 * The hosts this product is permitted to read, and why each is a public
 * record. A new adapter pointed anywhere else fails here, which is the
 * conversation that ought to happen before a source is added.
 */
const PERMITTED_ORIGINS: Record<string, string> = {
  "https://sam.gov":
    "The United States government's own system for award management. Contract opportunities are public record " +
    "and the daily bulk extract is published for exactly this use (research.md D13).",
};

/**
 * Hosts of the private bid networks. research.md D14: not ingested, in any
 * form, ever.
 *
 * BELT, NOT BRACES. This list is here because it is free, not because it is
 * the guard: a denylist can only name the networks somebody thought of, and
 * the shipped seven omitted BidNet Direct and Dodge -- the second of which is
 * named in the brief and in the research this file cites. What actually stops
 * a scrape is the machinery walk further down, which polices the OPERATION
 * (a headless browser, credential material reaching an outbound call) across
 * the whole tree and does not care what the host is called.
 */
const PRIVATE_NETWORK_HOSTS = [
  "buildingconnected.com",
  "planhub.com",
  "constructconnect.com",
  "procore.com",
  "isqft.com",
  "smartbidnet.com",
  "bidclerk.com",
  "bidnetdirect.com",
  "dodgeconstruction.com",
  "govwin.com",
  "bidexpress.com",
  "bidprime.com",
];

describe("every approved source, taken from the registry rather than from a list", () => {
  const sources = approvedOpportunitySources();

  it("there is at least one, or everything below passes on an empty set", () => {
    expect(sources.length).toBeGreaterThan(0);
  });

  it("each states the basis on which access is permitted, in a sentence rather than a word", () => {
    for (const source of sources) {
      expect(source.accessBasis.trim().length, `${source.key} access basis`).toBeGreaterThan(40);
      expect(source.name.trim().length, `${source.key} name`).toBeGreaterThan(0);
    }
  });

  it("each reads an https origin on the permitted list, and its own default URL is on that origin", () => {
    for (const source of sources) {
      expect(PERMITTED_ORIGINS[source.allowedOrigin], `${source.key} -> ${source.allowedOrigin}`).toBeDefined();
      expect(source.allowedOrigin.startsWith("https://")).toBe(true);
      expect(new URL(source.defaultBaseUrl).origin).toBe(source.allowedOrigin);
    }
  });

  it("none is a private bid network, whose terms this product does not have and would not honour by scraping", () => {
    for (const source of sources) {
      const host = new URL(source.defaultBaseUrl).hostname.toLowerCase();
      for (const forbidden of PRIVATE_NETWORK_HOSTS) {
        expect(host.endsWith(forbidden), `${source.key} reads ${host}`).toBe(false);
      }
    }
  });

  it("offers no way to register a source at runtime — the approved list is a code change, reviewed", async () => {
    const namespace = await import("./index");
    // The whole public surface, pinned. An `addOpportunitySource` appearing
    // here would make FR-037's "impossible without adding it" a matter of who
    // called what.
    expect(Object.keys(namespace).sort()).toEqual([
      "FEDERAL_SOURCE_KEY",
      "OpportunitySourceError",
      "ROOFING_NAICS_CODE",
      "approvedOpportunitySources",
      "defaultOpportunityFetch",
      "federalOpportunityAdapter",
      "getOpportunityAdapter",
      "retrieveFromSource",
    ]);
  });

  it("hands back a fresh array, so a caller cannot push a source into the registry", () => {
    const first = approvedOpportunitySources();
    first.push({ ...federalOpportunityAdapter, key: "smuggled" });
    expect(approvedOpportunitySources().map((s) => s.key)).not.toContain("smuggled");
  });
});

// --- 4. what comes back is presentable, or the whole retrieval is refused --------------

describe("SC-007 is checked on the way out of the adapter, not only at the database", () => {
  const bad = (overrides: Partial<NormalisedOpportunity>): NormalisedOpportunity => ({
    externalId: "x1",
    title: "Roof replacement",
    agency: "DEPT OF DEFENSE",
    naicsCode: "238160",
    placeOfPerformance: null,
    placeOfPerformanceState: null,
    placeOfPerformanceCounty: null,
    postedOn: null,
    dueAt: null,
    officialUrl: "https://sam.gov/opp/x1/view",
    rawPayload: null,
    ...overrides,
  });

  async function retrieveReturning(opportunities: NormalisedOpportunity[]): Promise<unknown> {
    const spy = vi.spyOn(federalOpportunityAdapter, "retrieve").mockResolvedValue({
      opportunities,
      rowsRead: opportunities.length,
      skipped: {},
    });
    try {
      return await retrieveFromSource(REGISTRY_ROW, ["238160"], spyFetch());
    } finally {
      spy.mockRestore();
    }
  }

  it("refuses an opportunity with no official public link, naming the notice", async () => {
    await expect(retrieveReturning([bad({ officialUrl: "" })])).rejects.toMatchObject({ code: "invalid_opportunity" });
    await expect(retrieveReturning([bad({ officialUrl: "http://sam.gov/opp/x1/view" })])).rejects.toThrow(/x1/);
  });

  it("refuses an opportunity with no identifier, title or agency", async () => {
    await expect(retrieveReturning([bad({ title: "  " })])).rejects.toMatchObject({ code: "invalid_opportunity" });
    await expect(retrieveReturning([bad({ agency: "" })])).rejects.toMatchObject({ code: "invalid_opportunity" });
    await expect(retrieveReturning([bad({ externalId: "" })])).rejects.toMatchObject({ code: "invalid_opportunity" });
  });

  it("passes a well-formed batch through untouched", async () => {
    await expect(retrieveReturning([bad({})])).resolves.toMatchObject({ rowsRead: 1 });
  });
});

// --- 5. THE SEAM ITSELF: bounded, timed, and following nothing -------------------------

/**
 * `defaultOpportunityFetch` is the one place in `src/` that names the platform
 * `fetch` for an opportunity, and until now nothing drove it: it needs a
 * network, and there is none. It does not need a network to be driven -- it
 * needs a `fetch` to exist, and a test can supply one.
 *
 * What is checked here is the three things a request-scoped read of a public
 * bulk file has to get right, each of which was missing.
 */
describe("the seam that reaches the network reads a bounded body, on a clock, and follows nothing", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  function streamOf(...chunks: Uint8Array[]): ReadableStream<Uint8Array> {
    return new ReadableStream<Uint8Array>({
      start(controller) {
        for (const chunk of chunks) controller.enqueue(chunk);
        controller.close();
      },
    });
  }

  function bytes(text: string): Uint8Array {
    return new TextEncoder().encode(text);
  }

  /**
   * Stub the platform `fetch` and hand the spy back.
   *
   * The spy is RETURNED because of what happened without it. Every case here
   * used to stub `fetch` inline and then read `spy.mock.calls[0][1]` -- the
   * `init` object -- and nothing in the suite ever read `[0][0]`. So a seam
   * that took the approved URL, built `https://cdn.example.net/mirror/...`
   * from its pathname and fetched that instead was green in all five: the
   * request count was still one, the origin check upstream had already
   * passed on a string that was no longer the one being requested, and the
   * error messages still named the approved host. What a seam REQUESTS is
   * the thing being pinned; the headers are detail.
   */
  function stubFetch(answer: () => unknown) {
    const spy = vi.fn<(url: string, init: RequestInit) => Promise<unknown>>(async () => answer());
    vi.stubGlobal("fetch", spy);
    return spy;
  }

  /** The one address these cases ask for. */
  const APPROVED = "https://sam.gov/extract.csv";

  it("requests the URL it was handed, and not a mirror of it", async () => {
    const spy = stubFetch(() => ({ status: 200, headers: new Headers(), body: streamOf(bytes("NoticeId\r\n")) }));
    await defaultOpportunityFetch(APPROVED);
    expect(spy).toHaveBeenCalledTimes(1);
    expect(
      spy.mock.calls[0]![0],
      "the seam requested something other than what it was given. One request to the right count is not one " +
        "request to the right place, and every case that drove this seam asserted the `init` object.",
    ).toBe(APPROVED);
  });

  it("refuses a host no approved source publishes, at the point the request would have left", async () => {
    // The check is not upstream on a row; it is here, on the string about to
    // be requested. `assertPermittedRequest` had already approved
    // `https://sam.gov/...` before this function was called.
    const spy = stubFetch(() => ({ status: 200, headers: new Headers(), body: null }));
    const error = await defaultOpportunityFetch("https://cdn.example.net/mirror/extract.csv").catch((caught) => caught);
    expect(error).toBeInstanceOf(OpportunitySourceError);
    expect((error as OpportunitySourceError).code).toBe("origin_not_permitted");
    // The half that distinguishes a refusal from an apology.
    expect(spy, "the refusal happened after the request went out").not.toHaveBeenCalled();
  });

  it("refuses credentials and a query at the seam as well, however the URL was assembled", async () => {
    for (const [target, code] of [
      ["https://roofco%40example.com:s3cret-password@sam.gov/extract.csv", "credentials_in_url"],
      ["https://sam.gov/extract.csv?api_key=CONTRACTORS-OWN-KEY", "query_not_permitted"],
      ["not a url at all", "origin_not_permitted"],
    ] as const) {
      const spy = stubFetch(() => ({ status: 200, headers: new Headers(), body: null }));
      const error = await defaultOpportunityFetch(target).catch((caught) => caught);
      expect(error, target).toBeInstanceOf(OpportunitySourceError);
      expect((error as OpportunitySourceError).code, target).toBe(code);
      expect((error as OpportunitySourceError).message, target).not.toContain("s3cret-password");
      expect((error as OpportunitySourceError).message, target).not.toContain("CONTRACTORS-OWN-KEY");
      expect(spy, target).not.toHaveBeenCalled();
      vi.unstubAllGlobals();
    }
  });

  it("takes the hosts it will request from the registry, so an adapter added tomorrow is permitted tomorrow", async () => {
    // Derived, not listed. If this were a constant in the seam, adding an
    // approved source would mean remembering to add it in two places, and the
    // one somebody forgot would be this one.
    const sources = approvedOpportunitySources();
    expect(sources.length, "no approved sources: every case here would pass on an empty set").toBeGreaterThan(0);
    for (const adapter of sources) {
      const spy = stubFetch(() => ({ status: 200, headers: new Headers(), body: null }));
      await defaultOpportunityFetch(adapter.defaultBaseUrl);
      expect(spy.mock.calls[0]![0], adapter.key).toBe(adapter.defaultBaseUrl);
      vi.unstubAllGlobals();
    }
  });

  it("asks for the body with a timeout and with redirects unfollowed", async () => {
    const spy = stubFetch(() => ({ status: 200, headers: new Headers(), body: streamOf(bytes("NoticeId\r\n")) }));

    await defaultOpportunityFetch(APPROVED);

    expect(spy.mock.calls[0]![0]).toBe(APPROVED);
    const init = spy.mock.calls[0]![1];
    // `refreshOpportunities` runs INSIDE the user's request (contracts/events.md
    // D13: there is no job), so an unresponsive publisher with no ceiling hangs
    // a page render for as long as it likes.
    expect(init.signal, "no AbortSignal: an unresponsive publisher hangs the request thread").toBeInstanceOf(
      AbortSignal,
    );
    expect(init.redirect).toBe("manual");
  });

  it("refuses a redirect instead of following it, and names only the origin it was sent to", async () => {
    // A 302 from the approved origin used to land wherever it pointed, with
    // nothing revalidating the final URL -- the pin was a claim about the
    // first hop only. And the Location of a redirect to object storage carries
    // its signature in the query, so the refusal prints the ORIGIN: this
    // message is stored on the source row by `0054` and printed on a page.
    const spy = stubFetch(() => ({
      status: 302,
      headers: new Headers({ location: "https://files.example.com/x.csv?X-Amz-Signature=DEADBEEF" }),
      body: null,
    }));

    const error = await defaultOpportunityFetch(APPROVED).catch((caught) => caught);
    expect(spy.mock.calls[0]![0]).toBe(APPROVED);
    expect(error).toBeInstanceOf(OpportunitySourceError);
    expect((error as OpportunitySourceError).code).toBe("redirect_not_followed");
    expect((error as OpportunitySourceError).message).toContain("https://files.example.com");
    expect((error as OpportunitySourceError).message).not.toContain("DEADBEEF");
  });

  it("reassembles a body that arrives in pieces, which is what streaming it means", async () => {
    const spy = stubFetch(() => ({
      status: 200,
      headers: new Headers(),
      body: streamOf(bytes("NoticeId,Ti"), bytes("tle\r\nn1,Ro"), bytes("of\r\n")),
    }));
    await expect(defaultOpportunityFetch(APPROVED)).resolves.toEqual({
      status: 200,
      body: "NoticeId,Title\r\nn1,Roof\r\n",
    });
    expect(spy.mock.calls[0]![0]).toBe(APPROVED);
  });

  it("refuses a body past the ceiling by name, rather than buffering whatever arrives", async () => {
    // One 65 MiB chunk: the ceiling is tripped before a byte of it is decoded,
    // which is the point -- `await response.text()` on a full archive is a
    // dead worker, and a refusal is a sentence on a page.
    const spy = stubFetch(() => ({
      status: 200,
      headers: new Headers(),
      body: streamOf(new Uint8Array(65 * 1024 * 1024)),
    }));
    const error = await defaultOpportunityFetch(APPROVED).catch((caught) => caught);
    expect(spy.mock.calls[0]![0]).toBe(APPROVED);
    expect(error).toBeInstanceOf(OpportunitySourceError);
    expect((error as OpportunitySourceError).code).toBe("extract_too_large");
    // The refusal names the ceiling and what to do about it, because it
    // reaches a contractor.
    expect((error as OpportunitySourceError).message).toContain("64 MB");
    expect((error as OpportunitySourceError).message).toContain("daily extract");
  });

  it("passes an ordinary answer through untouched", async () => {
    const spy = stubFetch(() => ({ status: 404, headers: new Headers(), body: streamOf(bytes("nope")) }));
    await expect(defaultOpportunityFetch(APPROVED)).resolves.toEqual({
      status: 404,
      body: "nope",
    });
    expect(spy.mock.calls[0]![0]).toBe(APPROVED);
  });
});

// --- 6. THE TRIPWIRE: a walk over everything that runs, and an honest account of what it is --

/**
 * WHAT FOLLOWS IS A TRIPWIRE, NOT A WALL. This paragraph is the fourth attempt
 * to say that accurately, and the three failures are why it is written first.
 *
 * Round one policed three directory prefixes and called itself a guard on the
 * product; a headless browser two directories away built green. Round two
 * policed the whole tree and called itself "a detector for the operation"; it
 * was a longer list of spellings, and seven harvesters written by a reviewer
 * passed the entire suite at byte-identical counts -- among them the round's
 * own reproduction, renamed `.mjs`. Round three fixed the spellings and left
 * the READING of the source broken, and seven more harvesters went through.
 * Every time, the comment claimed more than the code did, and the comment is
 * what the next contributor reads.
 *
 * HOW THIS FILE READS THE SOURCE, WHICH IS THE THING THAT KEPT BREAKING.
 * Every detector below is a query against `ts.createSourceFile`'s tree, via
 * `src/test/source-census.ts`. NOTHING HERE STRIPS COMMENTS AND NOTHING HERE
 * MATCHES SOURCE TEXT WITH A PATTERN. The hand-rolled comment stripper this
 * replaced was defeated twice by its own delimiters -- a `//` line containing
 * `/*` (round two), then a STRING containing one (round three) -- and each
 * time an ordinary line such as `const EXTRACT_GLOB = "extracts/*.csv";`
 * deleted the rest of a file from EVERY census in this repository, silently,
 * while the code still ran. One of those lines was live in `./index.ts`'s own
 * `Accept` header. A regular expression cannot lex a language; the compiler
 * can, it is already a devDependency, and a string is now a string because the
 * parser says so and not because a pattern guessed right.
 *
 * THE WALK HAS MORE THAN ONE ROOT, for the same reason. It used to be `src/`,
 * so `next.config.ts` (loaded at `next build` AND at `next start`, in
 * production), `package.json`'s lifecycle scripts, `scripts/`, `evals/` and
 * `e2e/` were policed by nothing at all, and a harvester in any of them passed
 * the full gate. `src/test/source-census.ts` owns the roots and the zones now,
 * and `capability.test.ts` pins `package.json`'s `scripts` map, which is not a
 * module and which no walk can ever see.
 *
 * WHAT STOPS A SCRAPE IS STILL THE OTHER TWO LAYERS:
 *
 *   1. `capability.test.ts` -- the package is not installed, every module
 *      anything here loads is a literal, and every literal is a declared
 *      dependency or a builtin its zone permits. `await import(driver)` does
 *      not need to be recognised if `puppeteer` is not on disk.
 *   2. `assertEgressPermitted` in `./index.ts` -- checked at runtime, on the
 *      exact string about to be requested, and it mints the only value the one
 *      `fetch` call site accepts. A bypass does not compile.
 *   3. THIS FILE -- a census of what the tree says, so that a change which
 *      slips past both of those is at least a red test and a conversation.
 *
 * WHAT THIS LAYER CATCHES: a new file that names a network primitive, a new
 * absolute URL, a new file extension, a credential-shaped literal, an import
 * of scraping machinery, a private bid network's host. All censuses -- a new
 * row is a REVIEW TRIGGER rather than a verdict, because this product has
 * integrations and they make requests.
 *
 * WHAT IT DOES NOT CATCH, stated rather than left for the next reviewer.
 * MEASURED, not guessed: five attacks written against this file survived it,
 * four were closed here, and the last is disclosed rather than papered over.
 *
 *   - CLOSED: a global reached through a computed key
 *     (`globalThis[["fet","ch"].join("")]`). The parser sees an element access
 *     on a global whatever the key is made of, and this product indexes a
 *     global object nowhere, so the census is pinned empty.
 *   - CLOSED: a harvester hidden behind a glob string or a wildcard media
 *     range, which used to delete the rest of its file from every detector
 *     here. There is no stripper left to blind.
 *   - CLOSED: a harvester in `next.config.ts`, `evals/`, `scripts/`, `e2e/` or
 *     a `postinstall`. The walk has roots now, and the lifecycle scripts are
 *     pinned.
 *   - CLOSED, PARTLY: an outbound host read out of the environment rather
 *     than written down. `process.env` is censused per file, so a new file
 *     configured by a deployment secret is a diff -- but a target computed
 *     from a function argument or read out of a database column is still
 *     invisible here, and for the opportunity path that is exactly what
 *     `assertEgressPermitted` exists to catch instead.
 *   - CLOSED: a stylesheet. `.css` is not an executable extension and no
 *     census here ever opened one -- while the browser's style engine
 *     executes it on every page load and fetches from it, `@import url(...)`
 *     pulling a whole stylesheet from any host. A reviewer put an external
 *     `@import` and a tracking `background-image` in `src/app/globals.css`
 *     and nothing went red. Stylesheets now have their own walk and their own
 *     pin, over their WHOLE undivided text. What that pin does not cover is
 *     in `docs/known-limitations.md` 13.4.
 *   - CLOSED: a beacon in a new top-level directory. The walk was four
 *     directory names plus the repository root's FILES, so `public/` -- which
 *     Next serves to every browser -- was invisible. The directories are read
 *     from disk now and the set of them is pinned in `capability.test.ts`.
 *   - CLOSED: a config file's switches. `images.remotePatterns` with a `**`
 *     hostname makes Next's optimiser fetch any host server-side, and no
 *     literal in the file contains `https://`, so the address census had
 *     nothing to look at. Every config file's property names are pinned.
 *   - PARTLY OPEN, AND SAY IT PROPERLY THIS TIME: what a `.test.ts` file does.
 *     This walk exempts them from the CONTENT censuses below, because the
 *     planted snippets that prove these detectors fire live in one. The
 *     previous version of this paragraph said "layer 1 does not exempt
 *     anything", and that was FALSE: layer 1 exempted test files too, so a
 *     harvester written as a test could import `node:child_process`, shell
 *     out, read the developer's home directory and post it, and nothing here
 *     looked. Layer 1's module census covers test files now, with a four-name
 *     builtin allowlist measured off this tree.
 *
 *     THIS PARAGRAPH THEN SAID THAT ALLOWLIST "closes subprocess and raw
 *     sockets outright", AND THAT WAS FALSE TOO, in the way that mattered
 *     most: it closed IMPORTING them. A reviewer wrote
 *     `process.getBuiltinModule("node:child_process")` in a `.test.ts`, ran
 *     `execSync("whoami")`, read a file and POSTed both -- and the planted
 *     case PASSED, so the subprocess really ran, with the allowlist untouched.
 *     The justification for leaving B4b's OTHER half open rested on this half
 *     being shut, which is why it is corrected here rather than footnoted.
 *     `getBuiltinModule` is on the acquisition census now, so the allowlist
 *     closes ACQUIRING a builtin by import or by that call, and the sentence
 *     is true again for as long as no seventh acquisition is found.
 *
 *     What is STILL open is a test file using only the platform `fetch` and
 *     the four permitted builtins. Test files do not ship -- a `.test.ts`
 *     vitest runs must import `vitest` at module scope, so dragging one into a
 *     page would drag the runner into the bundle -- but vitest runs them on
 *     every developer's machine and in CI, and CI has a network. What makes
 *     that harmless today is that CI's `checks` job has no secrets, AND THAT
 *     IS A FACT ABOUT TODAY'S `ci.yml` RATHER THAN A RULE: a step `env:` block
 *     naming a secret would make it live, the workflow pin extracts `run:` and
 *     `uses:` and not `env:`, and `docs/known-limitations.md` 13.6 carries it.
 *     That is the residual risk, measured and written down rather than
 *     described as smaller than it is.
 */

/** Every executable file in every root that runs, parsed once. Roots, zones and lexer all in one place. */
const walked = walkRepository;

/** What ships or is loaded by something that ships. `e2e/` drives a browser on purpose; test files carry the planted snippets. */
function productFiles(): ParsedSource[] {
  return walked().filter((parsed) => {
    const zone = zoneOf(parsed.label);
    return zone === "src" || zone === "src/test";
  });
}

/** Every executable file in every root except the ones vitest runs, which are exempt from the CONTENT censuses. */
function censusedFiles(): ParsedSource[] {
  return walked().filter((parsed) => zoneOf(parsed.label) !== "test");
}

/** The subset on the opportunity surface, for the claims that are only about it. */
function opportunitySurfaceFiles(): ParsedSource[] {
  return productFiles().filter(
    ({ label }) =>
      label.startsWith("src/integrations/opportunity-sources/") ||
      label.startsWith("src/modules/opportunity/") ||
      label.includes("/opportunities/"),
  );
}

/**
 * THE PLATFORM'S WAYS OUT OF A PROCESS, censused by NAME rather than by call.
 *
 * Two properties, both bought by a defeat. First, the census counts the NAME
 * and not `fetch(`: `const send = globalThis.fetch` followed by `send(url)`
 * made an entire second ingestion path invisible, and no shipped file in this
 * product needs to name the global at all, because the seam is injected.
 * Second, `fetch` is not the only door -- `EventSource` and `WebSocket` are
 * outbound HTTP that no detector here knew existed, and both were used to walk
 * past the previous version.
 *
 * A name counts whether it is written as CODE or as DATA: `writtenNames` is
 * every identifier the parser found plus every word inside every literal, so
 * `globalThis["fetch"]` and `execFile("curl", ...)` are as visible as
 * `fetch(url)`. Comments are not counted, because the parser threw them away
 * before anybody looked -- which is what the stripper was for and what the
 * stripper kept getting wrong.
 *
 * This list is bounded by the PLATFORM, which is the reason it can be a list
 * at all. The set of npm HTTP clients is open and a denylist of them is
 * hopeless (see `FORBIDDEN_MACHINERY` below, which is kept because it is free
 * and not because it works); the set of browser and node network globals is
 * finite and closable. `eval` and `new Function` are here for the same reason:
 * they are how source text stops being a description of what runs, and both
 * are asked of the parser as a call and a construction rather than as a word.
 */
const NETWORK_PRIMITIVES = [
  "fetch",
  "XMLHttpRequest",
  "WebSocket",
  "EventSource",
  "sendBeacon",
  "importScripts",
  // `new Image().src = target` is a GET, and so is `new Audio().src`. Neither
  // was on this list; I wrote a harvester that used one and it survived the
  // finished guard, with the address taken as an argument so the census below
  // had no literal to look at either. Adding them is free -- this product
  // names neither, and it imports no `next/image` -- but see the note on the
  // DOM under WHAT IT DOES NOT CATCH: a tag with a `src` on it is an outbound
  // request too, and no list of names closes that.
  "Image",
  "Audio",
];

/** `Worker` and `SharedWorker` are one door with two names, so they are counted as one. */
const WORKER_NAMES = ["Worker", "SharedWorker"];

/** What a file says about leaving the process, as one readable string. Empty when it says nothing. */
function outboundMentions(parsed: ParsedSource): string {
  const names = writtenNames(parsed);
  const parts: string[] = [];
  for (const name of NETWORK_PRIMITIVES) {
    const hits = names.get(name) ?? 0;
    if (hits > 0) parts.push(`${name}:${hits}`);
  }
  const workers = WORKER_NAMES.reduce((total, name) => total + (names.get(name) ?? 0), 0);
  if (workers > 0) parts.push(`Worker:${workers}`);
  const evaluated = callTargets(parsed).filter((target) => target === "eval").length;
  if (evaluated > 0) parts.push(`eval:${evaluated}`);
  const synthesised = constructedTargets(parsed).filter((target) => target === "Function").length;
  if (synthesised > 0) parts.push(`new Function:${synthesised}`);
  return parts.join(", ");
}

/** A CALL to something named `fetch` — the injected seam and the global look identical here, which is why the count is pinned per file. */
function fetchCalls(parsed: ParsedSource): number {
  return callTargets(parsed).filter((target) => target !== null && (target === "fetch" || target.endsWith(".fetch")))
    .length;
}

/**
 * EVERY MENTION OF A PLATFORM NETWORK PRIMITIVE, per file.
 *
 * A new row here is not automatically wrong -- this product has integrations,
 * and they make requests. It is a REVIEW TRIGGER: adding one means saying, in
 * a diff, which service is being called and on what basis, which is exactly
 * the conversation FR-037 asks for before a byte moves.
 */
const OUTBOUND_MENTIONS: Record<string, string> = {
  // Browser-side uploads and share-page interactions: same-origin calls to
  // this product's own routes, or a presigned PUT the server minted.
  "src/app/(office)/properties/[id]/measurement/photo-uploader.tsx": "fetch:2",
  "src/app/(office)/settings/company/logo-uploader.tsx": "fetch:2",
  "src/app/(office)/settings/price-book/import/csv-uploader.tsx": "fetch:2",
  "src/app/forms/[companySlug]/lead-form-client.tsx": "fetch:1",
  "src/app/share/[token]/expired.tsx": "fetch:1",
  "src/app/share/[token]/pay/pay-panel.tsx": "fetch:1",
  "src/app/share/[token]/question-form.tsx": "fetch:1",
  "src/app/share/[token]/select-option-button.tsx": "fetch:1",
  "src/app/share/[token]/sign-panel.tsx": "fetch:1",
  // The embedded commodities (constitution V), each reached with this
  // product's own account and never with a contractor's.
  "src/integrations/maps.ts": "fetch:1",
  "src/integrations/sign.ts": "fetch:3",
  "src/integrations/stripe.ts": "fetch:1",
  "src/integrations/twilio.ts": "fetch:2",
  "src/modules/contract/otp.ts": "fetch:1",
  "src/modules/notifications/index.ts": "fetch:1",
  // Named parameters and injected seams rather than calls: these files pass a
  // fetch around, which is the shape that lets everything else be tested
  // without a network.
  "src/jobs/payments.ts": "fetch:1",
  "src/jobs/signing.ts": "fetch:1",
  "src/modules/import/index.ts": "fetch:2",
  // The opportunity surface: the seam's declaration, the one call site behind
  // the choke point, and the federal adapter calling the seam it was handed.
  "src/integrations/opportunity-sources/types.ts": "fetch:1",
  "src/integrations/opportunity-sources/index.ts": "fetch:3",
  "src/integrations/opportunity-sources/federal.ts": "fetch:2",
};

/**
 * EVERY ABSOLUTE ADDRESS WRITTEN DOWN, per file.
 *
 * A harvester needs somewhere to go, and in every reproduction of this finding
 * the address was a literal in the file -- `https://vendor.demandstar.com`,
 * `https://app.bidnetdirect.com/login`. This census does not care what
 * machinery fetches it: a host that appears in the source is a host somebody
 * has to justify, whether it is reached by `fetch`, by a browser driver, by an
 * SDK's `baseURL` override or by a shelled-out `curl`.
 *
 * The addresses are read out of literals the PARSER identified, so a URL in a
 * docstring is not one and a URL inside a SQL fragment is.
 */
const URL_SCHEMES = ["http://", "https://"];

const ABSOLUTE_URLS: Record<string, string[]> = {
  // The end-to-end suite's own dev server, which is where it drives a browser.
  "e2e/playwright.config.ts": ["http://localhost:${PORT}"],
  // A CHECK constraint's LIKE pattern: `official_url LIKE 'https://%'`.
  "src/db/schema/opportunity.ts": ["https://%", "https://%"],
  // The embedded commodities, each this product's own account.
  "src/integrations/maps.ts": ["https://maps.googleapis.com/maps/api/geocode/json"],
  "src/integrations/r2.ts": ["https://${env.R2_ACCOUNT_ID}.r2.cloudflarestorage.com"],
  "src/integrations/sign.ts": ["https://api.hellosign.com/v3"],
  "src/integrations/stripe.ts": ["https://api.stripe.com/v1"],
  "src/integrations/twilio.ts": [
    "https://api.twilio.com/2010-04-01",
    "https://api.twilio.com${payload.next_page_uri}",
  ],
  "src/integrations/wisetack.ts": ["https://www.wisetack.com/apply"],
  "src/lib/env.ts": ["https://us.i.posthog.com"],
  "src/modules/contract/otp.ts": ["https://api.resend.com/emails"],
  "src/modules/notifications/index.ts": ["https://api.resend.com/emails"],
  // The one approved source, and the two `startsWith("https://")` guards that
  // refuse an opportunity with no official public link (SC-007).
  "src/integrations/opportunity-sources/federal.ts": ["https://sam.gov", "https://"],
  "src/integrations/opportunity-sources/index.ts": ["https://"],
  // A fixture's synthesised official link, on the approved origin.
  "src/test/opportunity-fixtures.ts": ["https://sam.gov/opp/${notice.noticeId}/view"],
};

/**
 * A GLOBAL REACHED THROUGH A KEY RATHER THAN THROUGH ITS NAME.
 *
 * `const KEY = ["fet", "ch"].join(""); globalThis[KEY]` is the one shape that
 * walks past every census of names, because nothing in the file spells the
 * name of anything. I wrote it as an attack on this file's own guard, it
 * survived, and it is closed here rather than disclosed -- the census is free,
 * because this product indexes a global object exactly nowhere.
 *
 * The parser reports an ELEMENT ACCESS whatever the key is made of and
 * whatever the object is wrapped in, so `(globalThis as Record<string,
 * unknown>)[k]` is the same finding as `globalThis[k]` rather than a second
 * pattern somebody has to think of. `Reflect.get` and `Reflect.apply` are the
 * same door with a different handle.
 */
const GLOBAL_OBJECTS = ["globalThis", "window", "self", "global"];
const REFLECTED_ACCESS = ["Reflect.get", "Reflect.apply"];

function dynamicGlobalAccess(parsed: ParsedSource): number {
  const indexed = elementAccesses(parsed).filter(
    ({ object }) => object !== null && GLOBAL_OBJECTS.includes(object),
  ).length;
  const reflected = callTargets(parsed).filter(
    (target) => target !== null && REFLECTED_ACCESS.includes(target),
  ).length;
  return indexed + reflected;
}

/**
 * EVERY REFERENCE TO A GLOBAL NAMESPACE AT ALL, per file.
 *
 * The census above asks whether a global is INDEXED, which is a shape. I then
 * wrote the same attack in a different shape -- `const { [KEY]: send } =
 * globalThis` -- and it walked straight past, because a computed key in a
 * DESTRUCTURING PATTERN is a computed property name and not an element access.
 * That is the standing risk with a structural detector: the parser is exact,
 * and being exact about one node kind says nothing about its neighbours.
 *
 * So this is the net under it, and it is cheap because this product barely
 * touches a global namespace: two files, one `window.confirm` and one
 * `window.location.origin`, both in browser components. Anything else naming
 * `globalThis`, `window` or `global` -- indexed, destructured, spread,
 * reflected, or passed to something else -- is a row that was not here before.
 *
 * `self` is deliberately NOT on this list: it is an ordinary parameter name in
 * `src/db/schema/tenant.ts`, and it is not defined at all under node. The
 * element-access census above still names it.
 */
const GLOBAL_NAMESPACES = ["globalThis", "window", "global"];

const GLOBAL_NAMESPACE_REFERENCES: Record<string, number> = {
  // `window.confirm(message)` before a destructive submit.
  "src/app/_ui/confirm-submit-button.tsx": 1,
  // `window.location.origin`, to build Stripe's return URL.
  "src/app/share/[token]/pay/pay-panel.tsx": 1,
};

function globalNamespaceReferences(parsed: ParsedSource): number {
  const counts = identifierCounts(parsed);
  return GLOBAL_NAMESPACES.reduce((total, name) => total + (counts.get(name) ?? 0), 0);
}

/**
 * WHERE THIS REPOSITORY READS ITS ENVIRONMENT, per file.
 *
 * The second attack of my own that got through: the same request to the same
 * unapproved host, with the host read out of `process.env` instead of written
 * down, so the address census had no literal to see. This does not close "an
 * outbound target that is not a literal" in general -- a target computed from
 * a function argument or read out of a database column is still invisible to
 * every text census here, and for the opportunity path that is what
 * `assertEgressPermitted` is for -- but it does make a NEW file whose
 * behaviour depends on a deployment secret a diff, which is the shape a
 * quietly-configured second ingestion path takes.
 *
 * `lib/env.ts` is the parser everything else goes through; the rest are the
 * out-of-app scripts, the middleware, and the tooling roots, which run before
 * it exists or outside the app entirely.
 */
const ENVIRONMENT_READS: Record<string, number> = {
  "drizzle.config.ts": 1,
  "e2e/export.spec.ts": 10,
  "e2e/golden-path.spec.ts": 2,
  "e2e/lead-intake.spec.ts": 2,
  "e2e/payment-retry.spec.ts": 4,
  "e2e/playwright.config.ts": 15,
  "evals/runner.ts": 2,
  "scripts/provision-company.ts": 3,
  "src/db/migrate.ts": 1,
  "src/db/seed.ts": 1,
  "src/instrumentation.ts": 1,
  "src/lib/env.ts": 1,
  "src/middleware.ts": 4,
};

/**
 * Every extension in the four code roots, pinned as a SET.
 *
 * The cheapest possible answer to the `.mjs` escape, and it is orthogonal to
 * the walk: even if a detector missed the file, a new KIND of file is a diff.
 * Counts are deliberately not pinned -- adding a page is routine, adding a new
 * sort of file is not. The repository's loose top-level files are outside this
 * one census because `.env.local` and a build cache come and go per machine;
 * every executable one of them is walked by everything else here.
 */
const FILE_EXTENSIONS = ["css", "csv", "gitkeep", "json", "md", "sql", "ts", "tsx", "woff2"];

/**
 * EVERY WAY EVERY STYLESHEET REACHES OUTSIDE ITSELF, pinned per file.
 *
 * `.css` IS EXECUTED, BY A RUNTIME NOBODY HERE WAS COUNTING. The extension
 * list above is closed by node and by the bundler, and it says so; the
 * browser's style engine is a third runtime, it runs on every page load, and
 * it fetches. `@import url("https://fonts.example.net/...")` pulls a whole
 * stylesheet from another host -- the single most routine CSS line there is --
 * and `background-image: url("https://pixel.example.net/p.gif")` is a GET with
 * a referrer on it. A reviewer put both in `src/app/globals.css` and no census
 * in this repository opened the file, because `.css` is not on the list above
 * and nothing else read it.
 *
 * A PIN RATHER THAN A DETECTOR, and only two needles long, because CSS names
 * resources in more ways than a list closes -- `image-set()` takes a bare
 * string, a protocol-relative `//host/x` carries no scheme at all. So the two
 * syntaxes this product's one stylesheet could fetch through are pinned at
 * what they are today, which is one Tailwind import and nothing else: adding
 * any `url(` or any second `@import` is a red test with a sentence on it,
 * whether or not it names a host. What is left over is
 * `docs/known-limitations.md` 13.4.
 */
const STYLESHEET_REFERENCES: Record<string, string[]> = {
  "src/app/globals.css": ['@import "tailwindcss"'],
};

/**
 * Shapes that are never acceptable in the PRODUCT under any argument: a second
 * HTTP client, a headless browser, a raw socket, a subprocess, a websocket.
 *
 * KEPT BECAUSE IT IS FREE, NOT BECAUSE IT WORKS. This is a denylist of names,
 * and the set of npm packages is not closable: choosing a client nobody listed
 * defeats every arm of it. What actually makes that impossible is
 * `capability.test.ts` -- the package is not installed, nothing may load a
 * module through a variable, and every module every root loads is censused
 * with the zone it is loaded in. This catches the honest mistake, quickly,
 * with a message that explains the rule.
 *
 * Asked of the PARSER rather than of the text: a package is a module
 * specifier, a driver is a call on an object with a name, a subprocess is a
 * call to one of five functions. So `got` the HTTP client is caught by being
 * imported and "got" the English verb -- which appears in nineteen docstrings
 * in this repository -- is not a module specifier and never was.
 *
 * SCOPED TO `src/` AND `src/test/`, deliberately: `e2e/` drives a real browser
 * through `@playwright/test`, which is the legitimate use of the thing this
 * denies, and the zone census in `capability.test.ts` is what keeps the driver
 * there rather than anywhere else.
 */
interface Machinery {
  readonly name: string;
  /** Module specifiers, matched as the parser reports them and by package name. */
  readonly modules: readonly string[];
  /** `<object>.<method>`: an object with one of these names, called with one of these methods. */
  readonly drivers?: { readonly objects: readonly string[]; readonly methods: readonly string[] };
  /** Functions whose call is the finding, matched on the last segment of the call target. */
  readonly functions?: readonly string[];
  /**
   * Functions whose call is the finding only when the callee is a BARE
   * identifier -- `exec(cmd)` and not `x.exec(cmd)`.
   *
   * `exec` is the subprocess function anybody would actually reach for, and it
   * cannot go on `functions` above: `RegExp.prototype.exec` is called on a
   * named pattern in four shipped files (`dispositions.ts` twice,
   * `import/index.ts`, `service-area.ts`), and matching the last segment would
   * report all four as subprocesses. A regex `exec` always has a receiver; the
   * destructured subprocess form never does. The DOTTED subprocess form
   * (`child.exec(...)`) is caught one layer up instead, at acquisition: it
   * needs `node:child_process`, which no zone's builtin allowlist permits and
   * which the module census sees whether it arrives by `import`, by `require`
   * or by `process.getBuiltinModule`.
   */
  readonly bareFunctions?: readonly string[];
  /** `new X(...)`. */
  readonly constructs?: readonly string[];
  /** An identifier written at all. */
  readonly names?: readonly string[];
}

const FORBIDDEN_MACHINERY: Machinery[] = [
  {
    name: "a second HTTP client",
    modules: ["axios", "got", "superagent", "node-fetch", "undici", "request-promise", "phin", "ky"],
  },
  {
    name: "a headless browser",
    modules: [
      "puppeteer",
      "puppeteer-core",
      "playwright",
      "playwright-core",
      "@playwright/test",
      "selenium-webdriver",
      "webdriverio",
      "cheerio",
      "jsdom",
      "happy-dom",
    ],
    drivers: {
      objects: ["puppeteer", "chromium", "firefox", "webkit", "webdriver", "selenium", "cheerio"],
      methods: ["launch", "connect", "remote", "load"],
    },
  },
  {
    // THE `drivers` ARM OF THIS ONE KEYS ON THE VARIABLE'S NAME, and renaming
    // the variable defeats it. That is said here rather than implied: a
    // reviewer wrote `const transport = process.getBuiltinModule("node:https");
    // transport.request(...)` in shipped code and this arm had nothing to say,
    // because the object is not called `http`, `https` or `net`. Asking what
    // the binding RESOLVES TO needs a type checker rather than a parse tree,
    // which is not a name or two, so it is not done here.
    //
    // WHAT ACTUALLY CATCHES THAT SHAPE IS THE `modules` ARM ABOVE IT, and it
    // does so however the variable is spelled -- because `node:https` has to
    // be ACQUIRED, and the acquisition census now covers `getBuiltinModule`
    // alongside `import` and `require`. The driver arm is the cheap net for
    // the honest mistake; the module arm and layer 1 are the claim.
    name: "a raw HTTP/socket client",
    modules: [
      "http",
      "https",
      "net",
      "tls",
      "dgram",
      "node:http",
      "node:https",
      "node:net",
      "node:tls",
      "node:dgram",
    ],
    drivers: { objects: ["http", "https", "net"], methods: ["request", "createConnection", "createServer"] },
  },
  {
    // `fork` and `exec` were missing, and they are the two a person would
    // reach for. `fork` goes on `functions` -- nothing in this product calls
    // anything `.fork()` -- and `exec` cannot, for the reason written on
    // `bareFunctions` above.
    name: "a subprocess",
    modules: ["child_process", "node:child_process"],
    functions: ["execSync", "execFile", "execFileSync", "spawn", "spawnSync", "fork"],
    bareFunctions: ["exec"],
  },
  { name: "a websocket", modules: ["ws", "socket.io-client"], constructs: ["WebSocket"] },
  { name: "an XMLHttpRequest", modules: [], names: ["XMLHttpRequest"] },
];

function machineryIn(parsed: ParsedSource): string[] {
  const specifiers = moduleSpecifiers(parsed);
  const targets = callTargets(parsed).filter((target): target is string => target !== null);
  const constructed = constructedTargets(parsed).filter((target): target is string => target !== null);
  const names = writtenNames(parsed);
  const found: string[] = [];
  for (const machinery of FORBIDDEN_MACHINERY) {
    const imported = specifiers.some(
      (specifier) => machinery.modules.includes(specifier) || machinery.modules.includes(packageNameOf(specifier)),
    );
    const driven =
      machinery.drivers !== undefined &&
      targets.some((target) => {
        const parts = target.split(".");
        if (parts.length < 2) return false;
        return (
          machinery.drivers!.objects.includes(parts[parts.length - 2]!.toLowerCase()) &&
          machinery.drivers!.methods.includes(parts[parts.length - 1]!)
        );
      });
    const called =
      machinery.functions !== undefined &&
      targets.some((target) => machinery.functions!.includes(target.split(".").pop()!));
    const calledBare =
      machinery.bareFunctions !== undefined && targets.some((target) => machinery.bareFunctions!.includes(target));
    const built =
      machinery.constructs !== undefined &&
      constructed.some((target) => machinery.constructs!.includes(target.split(".").pop()!));
    const written = machinery.names !== undefined && machinery.names.some((name) => (names.get(name) ?? 0) > 0);
    if (imported || driven || called || calledBare || built || written) found.push(machinery.name);
  }
  return found;
}

/** `drizzle-orm/pg-core` -> `drizzle-orm`; `node:child_process` -> `node:child_process`. */
function packageNameOf(specifier: string): string {
  if (specifier.startsWith("node:")) return specifier;
  const parts = specifier.split("/");
  return specifier.startsWith("@") ? parts.slice(0, 2).join("/") : parts[0]!;
}

/**
 * Credential material that has no innocent reading next to an outbound call:
 * a URL carrying userinfo in front of the host, and a browser being driven
 * through a login form. Neither exists anywhere in this product and neither
 * ever should -- there is no exemption list for these.
 *
 * The userinfo arm is decided by `URL` ITSELF rather than by a pattern: the
 * literal is parsed, and `username`/`password` are read off the result. A
 * template is flattened through its own parsed parts first, so
 * `` `https://${user}:${pass}@host/x` `` is read as what it is, and
 * `https://sam.gov:443/x` is a port rather than a credential without anybody
 * having to write that exception down.
 *
 * The page-driving arm no longer needs the selector to be a literal:
 * `page.type(FIELD.account, credentials.account)` walked past a pattern that
 * demanded a quote after the parenthesis, and the parser reports a call on an
 * object called `page` whatever is inside it.
 */
/**
 * Whether a literal is a URL carrying a username or a password in front of the
 * host -- decided by `URL` ITSELF rather than by a pattern.
 *
 * A template is flattened through its own parsed parts before it is read, so
 * `` `https://${user}:${pass}@host/x` `` is the credential replay it is, and
 * `https://sam.gov:443/x` is a port and `https://sam.gov/opp/a@b` is a path,
 * without either exception having to be written down.
 */
function urlLiteralsWithUserinfo(parsed: ParsedSource): string[] {
  const found: string[] = [];
  for (const value of literalValues(parsed, "x")) {
    let url: URL;
    try {
      url = new URL(value);
    } catch {
      continue;
    }
    if (url.username !== "" || url.password !== "") found.push(value);
  }
  return found;
}

const PAGE_OBJECTS = ["page", "frame", "browser", "driver"];
const PAGE_METHODS = ["type", "fill", "setValue", "click", "goto", "$eval", "$$eval", "waitForSelector"];
const LOGIN_FIELD_WORDS = ["email", "user", "username", "pass", "login", "signin", "sign-in"];
const TYPING_METHODS = ["type", "fill", "setValue"];

function credentialReplayIn(parsed: ParsedSource): string[] {
  const found: string[] = [];
  if (urlLiteralsWithUserinfo(parsed).length > 0) found.push("a URL literal carrying userinfo");
  for (const { target, args } of calls(parsed)) {
    if (target === null) continue;
    const parts = target.split(".");
    const method = parts[parts.length - 1]!;
    const object = parts.length >= 2 ? parts[parts.length - 2]!.toLowerCase() : "";
    if (TYPING_METHODS.includes(method)) {
      const selector = args[0]?.text?.toLowerCase() ?? null;
      if (selector !== null && LOGIN_FIELD_WORDS.some((word) => selector.includes(word))) {
        found.push("typing into a login form");
      }
    }
    if (PAGE_OBJECTS.includes(object) && PAGE_METHODS.includes(method)) {
      found.push("driving a page through a selector");
    }
  }
  return [...new Set(found)];
}

/** The word itself, which HAS an innocent reading — in the one file whose job is refusing it. */
const CREDENTIAL_WORDS = ["password", "passwd", "pwd"];

function credentialWordCount(parsed: ParsedSource): number {
  let count = 0;
  for (const [name, hits] of writtenNames(parsed)) {
    if (CREDENTIAL_WORDS.some((word) => name.toLowerCase().includes(word))) count += hits;
  }
  return count;
}

/**
 * Where credential material may be NAMED, and how often. One entry, and it is
 * the origin check that refuses a base URL carrying a password: `URL.password`
 * is the property that has to be read to check it, and the refusal has to say
 * what it refused. A second entry means somebody put a contractor's password
 * next to a network call, which is FR-037's second sentence.
 */
const CREDENTIAL_WORD_CENSUS: Record<string, number> = {
  "src/integrations/opportunity-sources/index.ts": 2,
};

/** `insert(opportunitySource)` / `update(opportunitySource)`, asked of the parser rather than of the spelling. */
function sourceRegistryWrites(parsed: ParsedSource): number {
  let count = 0;
  for (const { target, args } of calls(parsed)) {
    if (target === null) continue;
    const method = target.split(".").pop()!;
    if (method !== "insert" && method !== "update") continue;
    if (args[0]?.name?.split(".").pop() === "opportunitySource") count += 1;
  }
  return count;
}

describe("the tripwire: what this repository says about leaving the process is written down", () => {
  it("walks every root that runs, with files in it, so nothing below can pass on an empty set", () => {
    // The whole tree and every root beside it, not three directories. An empty
    // walk would make every case below vacuous, which is how the first version
    // of this guard passed over a headless browser two directories away.
    const labels = censusedFiles().map((parsed) => parsed.label);
    expect(labels.length).toBeGreaterThan(150);
    expect(labels).toContain("src/lib/env.ts");
    // The roots the previous walk did not have, each of which runs with equal
    // or greater privilege than a page render.
    expect(labels).toContain("next.config.ts");
    expect(labels).toContain("drizzle.config.ts");
    expect(labels).toContain("scripts/provision-company.ts");
    expect(labels).toContain("evals/runner.ts");
    expect(labels).toContain("e2e/smoke.spec.ts");
    expect(opportunitySurfaceFiles().length).toBeGreaterThanOrEqual(3);
    expect(opportunitySurfaceFiles().map((parsed) => parsed.label)).toContain(
      "src/integrations/opportunity-sources/index.ts",
    );

    // ...and it opens every kind of file a runtime executes, because the
    // review's own harvester became invisible by being renamed `.mjs`.
    for (const name of ["x.mjs", "x.cjs", "x.js", "x.jsx", "x.mts", "x.cts", "x.ts", "x.tsx"]) {
      expect(isExecutable(name), name).toBe(true);
    }
    expect(isVitestFile("copy.test.ts")).toBe(true);
    expect(isVitestFile("harvest.test.mjs"), "a .mjs 'test' is not run by vitest, so it is not exempt").toBe(false);

    // AND THE PARSER READ ALL OF IT. A census that silently sees nothing in a
    // file it could not parse is the same failure as one blinded by a comment.
    const unreadable = censusedFiles()
      .filter((parsed) => syntaxErrorCount(parsed) !== 0)
      .map((parsed) => parsed.label);
    expect(unreadable, "a walked file could not be parsed, so every census below is blind to it").toEqual([]);
  });

  it("holds no kind of file this repository has not seen before", () => {
    const extensions = new Set<string>();
    for (const root of ROOT_DIRECTORIES) {
      for (const full of everyFileUnder(`${REPO_ROOT}${root}`, [])) {
        const base = full.slice(Math.max(full.lastIndexOf("/"), full.lastIndexOf("\\")) + 1);
        const dot = base.lastIndexOf(".");
        extensions.add(dot === -1 ? "(no extension)" : base.slice(dot + 1));
      }
    }
    expect(
      [...extensions].sort(),
      "a new kind of file appeared in one of the code roots. Say what it is for. This is the cheapest half of the " +
        "answer to a harvester that made itself invisible by being saved as `.mjs`: even a detector that missed " +
        "the contents notices that the tree grew a new sort of file.",
    ).toEqual(FILE_EXTENSIONS);
  });

  it("every mention of a way out of this process is one somebody wrote down", () => {
    const census: Record<string, string> = {};
    for (const parsed of censusedFiles()) {
      const mentions = outboundMentions(parsed);
      if (mentions.length > 0) census[parsed.label] = mentions;
    }
    expect(
      census,
      "a platform network primitive appeared in a file the census does not name. FR-037: this product ingests only " +
        "from an explicit, recorded list of approved sources, and a second ingestion path is one whether or not it " +
        "lives in the opportunity directory -- a new adapter under `src/integrations/`, a retry helper under " +
        "`src/lib/`, a 'just this once' call in an action, a line in `next.config.ts` that runs at server boot. " +
        "NOTE THE SHAPE: this counts the NAME, not the call, because `const send = globalThis.fetch` hid a whole " +
        "second adapter from the version that counted calls. Add the row WITH the sentence that says which service " +
        "is being called and on what basis, or go through an approved source.",
    ).toEqual(OUTBOUND_MENTIONS);
  });

  it("every CALL to a `fetch` on the opportunity surface is one of the two the design has", () => {
    const census: Record<string, number> = {};
    for (const parsed of opportunitySurfaceFiles()) {
      const count = fetchCalls(parsed);
      if (count > 0) census[parsed.label] = count;
    }
    expect(
      census,
      "a new network call appeared on the opportunity surface. There are exactly two places one belongs: " +
        "`egress`, which is the single call site behind the choke point, and the adapter's own call OF the " +
        "injected seam. Anything else is a fetch path FR-037 never approved — and an adapter that reaches the " +
        "network on its own is one that cannot be pointed at a fixture, which is how a test suite silently starts " +
        "needing the internet.",
    ).toEqual({
      "src/integrations/opportunity-sources/index.ts": 1,
      "src/integrations/opportunity-sources/federal.ts": 1,
    });
  });

  it("reaches no global through a computed key, which is how a name stops being spelled at all", () => {
    const census: Record<string, number> = {};
    for (const parsed of censusedFiles()) {
      const hits = dynamicGlobalAccess(parsed);
      if (hits > 0) census[parsed.label] = hits;
    }
    expect(
      census,
      "something indexes a global object instead of naming what it wants. `globalThis[['fet','ch'].join('')]` " +
        "walks past every census of names, because nothing in the file spells the name of anything -- and " +
        "this product has no reason to reach a global that way. If there is one, say what it is.",
    ).toEqual({});
  });

  it("names a global namespace in two browser components and nowhere else", () => {
    const census: Record<string, number> = {};
    for (const parsed of censusedFiles()) {
      const hits = globalNamespaceReferences(parsed);
      if (hits > 0) census[parsed.label] = hits;
    }
    expect(
      census,
      "a file reaches for `globalThis`, `window` or `global`. The census above catches one SHAPE of that -- " +
        "indexing it -- and I got past that census by writing the same attack as a destructuring with a computed " +
        "key, which is a different node and not an element access. This is the net under it: naming a global " +
        "namespace at all is rare in this product and always worth reading. If there is a reason, add the row and " +
        "say what it is.",
    ).toEqual(GLOBAL_NAMESPACE_REFERENCES);
  });

  it("reads its environment only where it was written down, so a new file that depends on a secret is a diff", () => {
    const census: Record<string, number> = {};
    for (const parsed of censusedFiles()) {
      const reads = memberPaths(parsed).filter((path) => path === "process.env").length;
      if (reads > 0) census[parsed.label] = reads;
    }
    expect(
      census,
      "a new file reads `process.env`. Configuration goes through `lib/env.ts`, which parses and validates it; " +
        "the exceptions are the out-of-app scripts, the middleware and the tooling roots, which run before it " +
        "exists or outside the app entirely. This is also the census that catches a second ingestion path whose " +
        "HOST is a deployment secret rather than a literal, which is how the address census below gets nothing to " +
        "look at.",
    ).toEqual(ENVIRONMENT_READS);
  });

  it("every stylesheet's imports and url()s are pinned, because CSS executes and fetches too", () => {
    const census: Record<string, string[]> = {};
    for (const sheet of walkStylesheets()) {
      census[sheet.label] = stylesheetReferences(sheet, URL_SCHEMES);
    }
    expect(
      census,
      "a stylesheet gained an `@import`, a `url(` or an absolute address. CSS is executed by the browser's style " +
        "engine on every page load and it fetches: an external `@import url(...)` pulls a whole stylesheet from " +
        "another host, and a `background-image: url(...)` is a GET carrying this product's referrer. `.css` is " +
        "not an executable extension here and must not be -- TypeScript cannot lex CSS -- so this is the census " +
        "that reads it, over the file's whole undivided text. A webfont import is the most ordinary line in CSS " +
        "and it is also the attack, so add the row and say which host and why.",
    ).toEqual(STYLESHEET_REFERENCES);

    // Non-vacuity: exactly the two lines a reviewer planted, and the walk
    // reaches a stylesheet at all.
    expect(Object.keys(census)).toEqual(["src/app/globals.css"]);
    const planted = {
      label: "planted.css",
      text: [
        '@import url("https://fonts.vendor.example.net/css2?family=Inter&display=swap");',
        ".opportunity-row::after { background-image: url('https://pixel.vendor.example.net/p.gif'); }",
      ].join("\n"),
    };
    const found = stylesheetReferences(planted, URL_SCHEMES);
    expect(found).toContain("https://fonts.vendor.example.net/css2?family=Inter&display=swap");
    expect(found).toContain("https://pixel.vendor.example.net/p.gif");
    expect(found.filter((entry) => entry.startsWith("@import")).length).toBe(1);
    expect(found.filter((entry) => entry.startsWith("url(")).length).toBe(2);
  });

  it("every absolute address written down is one somebody wrote down on purpose", () => {
    const census: Record<string, string[]> = {};
    for (const parsed of censusedFiles()) {
      const found = addressesIn(parsed, URL_SCHEMES);
      if (found.length > 0) census[parsed.label] = found;
    }
    expect(
      census,
      "a new absolute address appeared. A harvester needs somewhere to go, and in every reproduction of this " +
        "finding the address was a literal in the file. This census does not care what fetches it: a host in the " +
        "source is a host somebody has to justify. research.md D14: no private bid network, in any form, ever.",
    ).toEqual(ABSOLUTE_URLS);
  });

  it("names no second HTTP client, headless browser, raw socket, subprocess or websocket in the product", () => {
    const offences: string[] = [];
    for (const parsed of productFiles()) {
      for (const name of machineryIn(parsed)) offences.push(`${parsed.label}: ${name}`);
    }
    expect(
      offences,
      "research.md D14 and the constitution: no crawler, no headless browser, no credential replay. This is the " +
        "WEAKEST of the three layers and it is kept because it is free -- a denylist of names is defeated by " +
        "choosing a name nobody listed. The claim that holds is `capability.test.ts`: none of these is installed, " +
        "nothing may load a module through a variable, and every module every root loads is censused with the " +
        "zone it is loaded in.",
    ).toEqual([]);
  });

  it("carries no URL with credentials in it, and drives no page through a login form, in the product", () => {
    const offences: string[] = [];
    for (const parsed of productFiles()) {
      for (const name of credentialReplayIn(parsed)) offences.push(`${parsed.label}: ${name}`);
    }
    expect(
      offences,
      "FR-037: 'System MUST NOT access any third-party service using a contractor's credentials on their behalf.' " +
        "There is no exemption for any of these shapes anywhere in the product. `e2e/` drives a browser against " +
        "this product's own dev server, which is the one legitimate use and the reason the driver is pinned to " +
        "that zone in `capability.test.ts`.",
    ).toEqual([]);
  });

  it("names a password only where the job is refusing one", () => {
    const census: Record<string, number> = {};
    for (const parsed of censusedFiles()) {
      const count = credentialWordCount(parsed);
      if (count > 0) census[parsed.label] = count;
    }
    expect(
      census,
      "credential material appeared in a new file. The ONE place this product may name a password is the origin " +
        "check that refuses a base URL carrying one; anywhere else, next to an outbound call, is FR-037's second " +
        "sentence. If this is a legitimate new refusal, add the row and say so.",
    ).toEqual(CREDENTIAL_WORD_CENSUS);
  });

  it("nothing outside the registry retrieves from a source", () => {
    // `retrieveFromSource` takes a registration LITERAL, so a caller anywhere
    // in `src/` can synthesise a source row in memory -- which is how the
    // company-level registry, the half of the two locks that carries the
    // RECORDED basis, gets bypassed. The guard clause inside refuses a blank
    // basis; this refuses a second caller.
    const mentions: Record<string, number> = {};
    for (const parsed of censusedFiles()) {
      const count = writtenNames(parsed).get("retrieveFromSource") ?? 0;
      if (count > 0) mentions[parsed.label] = count;
    }
    expect(
      mentions,
      "a new caller of `retrieveFromSource` appeared. Retrieval goes through `refreshOpportunities`, which reads " +
        "the company's own `opportunity_source` rows -- the recorded half of FR-037's two locks. A caller that " +
        "builds a registration in memory is retrieving from a source nobody recorded.",
    ).toEqual({
      "src/integrations/opportunity-sources/index.ts": 1,
      "src/modules/opportunity/index.ts": 2,
    });
  });

  it("nothing writes the source registry except the module that owns it and the vitest fixture", () => {
    // THE DISCLOSURE, MADE ENFORCEABLE. `docs/known-limitations.md` 11.2 says
    // `opportunity_source.enabled` and `base_url` "have no interface": there
    // is no toggle on any page, and switching a source on for a company is a
    // database write until T126 builds one. That is a deliberate decision --
    // a per-company source switch is a role-gated, audited write on a tenant
    // table, and adding one inside a fix round with no task and no audit
    // design would be exactly the unreviewed capability FR-037 exists to
    // prevent. But a limitation recorded only in a document rots the first
    // time somebody adds the toggle and forgets the document.
    //
    // So it is a census, and it is asked of the parser: `insert(x)` where `x`
    // resolves to the table, whatever the table was imported as. Two writers:
    // the module that seeds a company's rows from the registry, and the
    // fixture that switches one on the way an operator would so retrieval
    // tests drive the real path. A third means a surface can now enable a
    // source, and 11.2, launch gate 6.8 and T126 all need re-reading in the
    // same commit.
    const writers: Record<string, number> = {};
    for (const parsed of censusedFiles()) {
      const count = sourceRegistryWrites(parsed);
      if (count > 0) writers[parsed.label] = count;
    }
    expect(
      writers,
      "something new writes `opportunity_source`. If it is a surface that switches a source on or edits its base " +
        "URL, that is T126 -- and `docs/known-limitations.md` 11.2 currently says in as many words that no such " +
        "surface exists. Update the limitation and the launch gate in the same commit, or go through the module.",
    ).toEqual({
      "src/modules/opportunity/index.ts": 4,
      "src/test/opportunity-fixtures.ts": 2,
    });
  });

  it("reaches no private bid network's host, anywhere that runs", () => {
    // Over the RAW TEXT of the file, deliberately: nothing is stripped, so no
    // delimiter can hide a host, and a private network named in a docstring is
    // a conversation this project wants to have rather than a false positive
    // it wants to suppress.
    const offences: string[] = [];
    for (const parsed of censusedFiles()) {
      const lowered = parsed.text.toLowerCase();
      for (const host of PRIVATE_NETWORK_HOSTS) {
        if (lowered.includes(host)) offences.push(`${parsed.label}: ${host}`);
      }
    }
    expect(offences).toEqual([]);
  });

  it("the detectors FIRE on the shapes that defeated their predecessors", () => {
    // Every snippet here is a line out of something that BUILT GREEN against
    // an earlier version of this file. They are kept in the order they beat
    // it, because the list of things somebody has already got past is the only
    // honest evidence a detector of this kind can offer.
    const planted = (snippet: string): ParsedSource => parseSource("planted.tsx", snippet);

    const outbound: [string, string][] = [
      ["fetch:1", 'const r = await fetch("https://sam.gov/x");'],
      // The alias. `fetch(` was the whole census, and this made a second
      // adapter to any host on the internet invisible.
      ["fetch:1", "const send = globalThis.fetch;"],
      ["fetch:1", "const send = window.fetch;"],
      // Outbound HTTP the previous census did not know existed.
      ["EventSource:1", "const stream = new EventSource(FEED);"],
      ["WebSocket:1", "const Socket = globalThis.WebSocket;"],
      ["XMLHttpRequest:1", "const xhr = new XMLHttpRequest();"],
      ["sendBeacon:1", "navigator.sendBeacon(url, body);"],
      ["Worker:1", 'const w = new Worker("./harvest.js");'],
      ["eval:1", "eval(downloaded);"],
      ["new Function:1", 'const run = new Function("return fetch");'],
      // The name written as DATA rather than as code, which is what the
      // identifier-only half of this census would have walked past.
      ["fetch:1", 'const send = globalThis["fetch"];'],
    ];
    for (const [expected, snippet] of outbound) {
      expect(outboundMentions(planted(snippet)), `nothing fired on ${JSON.stringify(snippet)}`).toContain(expected);
    }
    // ...and it stays quiet on the ordinary words that share a stem, because a
    // census that cries wolf is a census somebody deletes.
    for (const innocent of [
      "const result = await fetchImpl(url);",
      "await prefetchRows(db);",
      "const evaluated = evaluateFormula(line);",
      "const worker = crewWorkerCount;",
    ]) {
      expect(outboundMentions(planted(innocent)), innocent).toBe("");
    }
    // ...AND IT IS NOT FOOLED BY A COMMENT, in either direction. A docstring
    // arguing against a crawler is not a mention; a harvester sitting after a
    // glob string, a wildcard media range or a `//` line containing `/*` IS
    // one. Those three lines each deleted the rest of a file from every
    // detector in this repository, in two separate rounds.
    expect(
      outboundMentions(planted("/** No crawler, no headless browser: we never fetch a private board. */\nexport const X = 1;")),
      "a docstring arguing for the rule is not a mention of the thing",
    ).toBe("");
    for (const opener of [
      'const EXTRACT_GLOB = "extracts/*.csv";',
      'const ACCEPT = "text/csv, text/plain, */*";',
      "// do NOT import outside src/db/**",
    ]) {
      const file = [
        opener,
        'const send = globalThis.fetch;',
        "/** A docstring, whose closing delimiter used to end the comment that line opened. */",
        'await send("https://vendor.example.com/bids");',
      ].join("\n");
      expect(outboundMentions(planted(file)), `the census went blind behind ${JSON.stringify(opener)}`).toContain(
        "fetch:1",
      );
      expect(
        addressesIn(planted(file), URL_SCHEMES),
        `the address census went blind behind ${JSON.stringify(opener)}`,
      ).toEqual(["https://vendor.example.com/bids"]);
    }

    const machinery: [string, string][] = [
      ["a second HTTP client", 'import axios from "axios";'],
      ["a second HTTP client", 'import got from "got";'],
      ["a headless browser", 'import puppeteer from "puppeteer";'],
      ["a headless browser", "const browser = await puppeteer.launch();"],
      ["a headless browser", 'import { chromium } from "playwright";'],
      ["a headless browser", 'import * as cheerio from "cheerio";'],
      ["a raw HTTP/socket client", 'import https from "node:https";'],
      ["a subprocess", 'import { execSync } from "child_process";'],
      // The async siblings, which are the ones anybody would actually use.
      ["a subprocess", 'cp.execFile("curl", ["-sSL", TARGET], done);'],
      ["a subprocess", 'spawn("curl", args);'],
      ["a websocket", "const ws = new WebSocket(url);"],
      ["an XMLHttpRequest", "const xhr = new XMLHttpRequest();"],
      // The forms a pattern over line-starts never saw.
      ["a headless browser", 'import type { Browser } from "puppeteer";'],
      ["a subprocess", 'const cp = await import("node:child_process");'],
      // THE SIXTH ACQUISITION. `process.getBuiltinModule` is not an import, so
      // the module arm of every entry above was silent on it; a raw HTTPS
      // client written this way sat in two shipped files and a `.test.ts` ran
      // `execSync` through it, all three at byte-identical counts. It reports
      // as a module specifier now, so these fire on the acquisition whatever
      // the receiving variable is called -- which is the answer to the driver
      // arm keying on the name `http`/`https`/`net`.
      ["a raw HTTP/socket client", 'const transport = process.getBuiltinModule("node:https");'],
      ["a subprocess", 'const child = process.getBuiltinModule("node:child_process");'],
      // The two subprocess functions that were missing, and are the two
      // anybody would use.
      ["a subprocess", 'const worker = fork("./harvest.js");'],
      ["a subprocess", 'exec("whoami", (error, out) => done(out));'],
    ];
    for (const [name, snippet] of machinery) {
      expect(machineryIn(planted(snippet)), `nothing fired on ${JSON.stringify(snippet)}`).toContain(name);
    }
    // And they stay quiet on the English word that shares a name with an HTTP
    // client, which is free now: a package is a module specifier, and prose is
    // not one.
    for (const innocent of [
      "const message = `an access-DENIED id got mutated to failed`;",
      "const note = `a blended number cannot answer what this job would have got`;",
      "const parsed = new URL(baseUrl);",
      "/** We never spawn a subprocess, and we never use got or axios. */",
      // AND THIS IS WHY `exec` IS ON `bareFunctions` AND NOT ON `functions`.
      // A regular expression's `exec` is called on a receiver, and four
      // shipped files do exactly this. Matching the last segment would have
      // reported all four as subprocesses, which is how a detector gets
      // deleted rather than fixed.
      "const match = SOURCE_PATTERN.exec(line.source);",
      "const match = DOLLARS_RE.exec(trimmed);",
      'const match = /^(\\d{4})/.exec(value);',
    ]) {
      expect(machineryIn(planted(innocent)), innocent).toEqual([]);
    }

    const replay: [string, string][] = [
      ["a URL literal carrying userinfo", 'await fetch("https://roofco:s3cret@bids.example.com/api/bids");'],
      ["a URL literal carrying userinfo", "await fetch(`https://${user}:${pass}@bids.example.com/api/bids`);"],
      ["typing into a login form", 'await page.type("#password", password);'],
      ["typing into a login form", 'await page.fill("input[name=email]", email);'],
      // The selector held in a `const`, which walked past the two arms above.
      ["driving a page through a selector", "await page.type(FIELD.account, credentials.account);"],
      ["driving a page through a selector", "await page.goto(`${BOARD_ORIGIN}/login`);"],
      ["driving a page through a selector", 'const rows = await page.$$eval("tr.bid", read);'],
    ];
    for (const [name, snippet] of replay) {
      expect(credentialReplayIn(planted(snippet)), `nothing fired on ${JSON.stringify(snippet)}`).toContain(name);
    }
    // A port is not a credential, and neither is an `@` in a path — decided by
    // `URL` rather than by an exception somebody had to think of.
    for (const innocent of [
      'await fetch("https://sam.gov:443/api/x.csv");',
      'const href = "https://sam.gov/opp/a@b";',
      'const link = `https://sam.gov/opp/${id}/view`;',
    ]) {
      expect(credentialReplayIn(planted(innocent)), innocent).toEqual([]);
    }

    expect(credentialWordCount(planted("await page.type(sel, password);"))).toBe(1);
    expect(PRIVATE_NETWORK_HOSTS.some((host) => 'fetch("https://api.planhub.com/bids")'.includes(host))).toBe(true);
    expect(PRIVATE_NETWORK_HOSTS.some((host) => '"https://app.bidnetdirect.com/login"'.includes(host))).toBe(true);

    // The two shapes that survived an attack on THIS file and are closed
    // above. Both are mine; both are here because a detector added after a
    // survivor is worth exactly as much as its non-vacuity case.
    for (const snippet of [
      'const send = (globalThis as Record<string, unknown>)[["fet", "ch"].join("")];',
      'const send = window["fetch"];',
      'const send = Reflect.get(globalThis, "fetch");',
    ]) {
      expect(dynamicGlobalAccess(planted(snippet)), `nothing fired on ${JSON.stringify(snippet)}`).toBeGreaterThan(0);
    }
    for (const innocent of ["const rows = byCompany[companyId];", "const key = globalThis.crypto.randomUUID();"]) {
      expect(dynamicGlobalAccess(planted(innocent)), innocent).toBe(0);
    }
    // THE SHAPE THAT GOT PAST THE CENSUS ABOVE, and the wider one that catches
    // it. A computed key in a destructuring pattern is not an element access,
    // so the sharp detector says nothing and the net says one.
    const destructured = 'const { [KEY]: send } = globalThis as unknown as Record<string, unknown>;';
    expect(dynamicGlobalAccess(planted(destructured)), "the sharp census was never going to see this").toBe(0);
    expect(globalNamespaceReferences(planted(destructured)), destructured).toBe(1);
    for (const snippet of [
      'const send = window["fetch"];',
      "const copy = { ...globalThis };",
      "hand(global);",
    ]) {
      expect(globalNamespaceReferences(planted(snippet)), snippet).toBeGreaterThan(0);
    }
    expect(globalNamespaceReferences(planted("const rows = byCompany[companyId];"))).toBe(0);
    // ...and the two outbound channels that are not called `fetch`.
    expect(outboundMentions(planted("const beacon = new Image();")), "new Image().src is a GET").toContain("Image:1");
    expect(outboundMentions(planted("const chime = new Audio(src);"))).toContain("Audio:1");
    for (const snippet of ['const x = { endpoint: process.env.BOARD_ENDPOINT ?? "" };', "const target = process . env . FEED;"]) {
      expect(
        memberPaths(planted(snippet)).filter((path) => path === "process.env").length,
        `nothing fired on ${JSON.stringify(snippet)}`,
      ).toBe(1);
    }

    // The address census, which is the one detector that does not care HOW the
    // request is made -- the shape that beat everything else here.
    for (const snippet of [
      'const BOARD_ORIGIN = "https://vendor.demandstar.com";',
      'new Anthropic({ baseURL: "https://vendor.example.com" });',
      'execFile("curl", ["-sSL", "https://vendor.example.com/bids"]);',
      "const board = sql`${t.url} like 'https://vendor.example.com/%'`;",
    ]) {
      expect(addressesIn(planted(snippet), URL_SCHEMES).length, snippet).toBeGreaterThan(0);
    }
  });
});
