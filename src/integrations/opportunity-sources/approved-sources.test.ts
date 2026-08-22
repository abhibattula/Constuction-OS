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
 *   3. SECTION 6 — A TRIPWIRE over the source text. It has its own docstring
 *      saying what it does and does not catch, and it is a tripwire because
 *      two rounds of calling a text detector a guard were both defeated by one
 *      level of ordinary indirection.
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
 * still fire rather than that the regexes quietly stopped matching.
 */
import { readdirSync, readFileSync, statSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { getTableColumns } from "drizzle-orm";
import { afterEach, describe, expect, it, vi } from "vitest";
import { opportunitySource } from "@/db/schema/opportunity";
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

// --- 6. THE TRIPWIRE: a walk over `src/`, and an honest account of what it is ----------

/**
 * WHAT FOLLOWS IS A TRIPWIRE, NOT A WALL. This paragraph is the third attempt
 * to say that accurately, and the two failures are why it is written first.
 *
 * Round one policed three directory prefixes and called itself a guard on the
 * product; a headless browser two directories away built green. Round two
 * policed the whole tree and called itself "a detector for the operation"; it
 * was a longer list of spellings, and seven harvesters written by a reviewer
 * passed the entire suite at byte-identical counts -- among them the round's
 * own reproduction, renamed `.mjs`. Both times the comment claimed more than
 * the code did, and the comment is what the next contributor reads.
 *
 * So: EVERY DETECTOR BELOW IS A PATTERN OVER SOURCE TEXT, AND SOURCE TEXT CAN
 * BE SPELLED ANOTHER WAY. What stops a scrape is the other two layers:
 *
 *   1. `capability.test.ts` -- the package is not installed, every module
 *      `src/` loads is a literal, and every literal is a declared dependency
 *      or a two-name builtin allowlist. `await import(driver)` does not need
 *      to be recognised if `puppeteer` is not on disk and nothing may load a
 *      module through a variable.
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
 * MEASURED, not guessed: three attacks written against this file survived it,
 * two were closed here, and the third is disclosed rather than papered over.
 *
 *   - CLOSED: a global reached through a computed key
 *     (`globalThis[["fet","ch"].join("")]`). Censused below at zero, because
 *     this product indexes a global object nowhere.
 *   - CLOSED, PARTLY: an outbound host read out of the environment rather
 *     than written down. `process.env` is censused per file, so a new file
 *     configured by a deployment secret is a diff -- but a target computed
 *     from a function argument or read out of a database column is still
 *     invisible here, and for the opportunity path that is exactly what
 *     `assertEgressPermitted` exists to catch instead.
 *   - OPEN: anything a `.test.ts` file does. Vitest runs them and this walk
 *     exempts them, because the planted snippets that prove these detectors
 *     fire live in one. A harvester written as a test still fails if it needs
 *     a package -- layer 1 does not exempt anything, and a `.test.ts`
 *     importing `puppeteer` dies on module resolution -- but one that uses
 *     only the platform `fetch` runs in CI and nothing here sees it. Test
 *     files do not ship; CI has a network; that is the residual risk, and it
 *     is written down rather than closed.
 */

const SRC = fileURLToPath(new URL("../../", import.meta.url));

/** Every file under `src/`, whatever it is called -- the extension census below needs all of them. */
function everyFileUnder(dir: string, acc: string[] = []): string[] {
  for (const entry of readdirSync(dir)) {
    const full = `${dir}${entry}`;
    if (statSync(full).isDirectory()) {
      everyFileUnder(`${full}/`, acc);
      continue;
    }
    acc.push(full);
  }
  return acc;
}

/**
 * Anything a JavaScript runtime will execute.
 *
 * This used to be `/\.tsx?$/`, and the review's own harvester -- the same
 * bytes, byte for byte -- became invisible to every detector below by being
 * saved as `.mjs`. The extension is a property of the file name, and a file
 * name is not a guard. The family is closed by the runtime rather than by
 * imagination, which is the difference between this and a denylist.
 */
const EXECUTABLE = /\.[cm]?[jt]sx?$/;

/** What vitest actually runs (see the include glob in `vitest.config.ts`), and therefore all that is exempt. */
const VITEST_RUNS = /\.test\.tsx?$/;

function sourceFiles(dir: string): string[] {
  return everyFileUnder(dir).filter((full) => EXECUTABLE.test(full) && !VITEST_RUNS.test(full));
}

/** EVERY executable non-test file in `src/`, labelled by its path. */
function allSourceFiles(): { label: string; source: string }[] {
  return sourceFiles(SRC)
    .map((full) => ({ label: full.slice(SRC.length).replaceAll("\\", "/"), source: readFileSync(full, "utf8") }))
    .sort((a, b) => a.label.localeCompare(b.label));
}

/** The subset of those on the opportunity surface, for the claims that are only about it. */
function opportunitySurfaceFiles(): { label: string; source: string }[] {
  return allSourceFiles().filter(
    ({ label }) =>
      label.startsWith("integrations/opportunity-sources/") ||
      label.startsWith("modules/opportunity/") ||
      label.includes("/opportunities/"),
  );
}

/**
 * The code with its reasoning taken out. Half of the files below argue in
 * their docstrings for the rules these detectors enforce -- "no crawler, no
 * headless browser", "MUST NOT access any third-party service using a
 * contractor's credentials" -- and a detector that fired on the argument for
 * a rule is a detector somebody deletes.
 *
 * LINE COMMENTS COME OFF FIRST, AND THE ORDER IS THE WHOLE POINT. Stripping
 * block comments first treats the `/*` inside a `//` comment as an opening
 * delimiter, and everything from there to the next `*` `/` in the file
 * disappears. That is not hypothetical: `src/db/client.ts`'s header says "do
 * NOT import outside src/db/**", the `b/**` in that sentence opened a comment
 * that ran to the next docstring, and 341 characters of real code -- six
 * import statements among them -- were invisible to every detector in this
 * repository. One line of a comment, and a file drops out of the census.
 */
function withoutComments(source: string): string {
  return source.replace(/^[ \t]*\/\/.*$/gm, " ").replace(/\/\*[\s\S]*?\*\//g, " ");
}

/**
 * THE PLATFORM'S WAYS OUT OF A PROCESS, censused by NAME rather than by call.
 *
 * Two changes from the version that was defeated. First, the census counts the
 * IDENTIFIER and not `fetch(`: `const send = globalThis.fetch` followed by
 * `send(url)` made an entire second ingestion path invisible, and no shipped
 * file in this product needs to name the global at all, because the seam is
 * injected. Second, `fetch` is not the only door -- `EventSource` and
 * `WebSocket` are outbound HTTP that no detector here knew existed, and both
 * were used to walk past the previous version.
 *
 * This list is bounded by the PLATFORM, which is the reason it can be a list
 * at all. The set of npm HTTP clients is open and a denylist of them is
 * hopeless (see `FORBIDDEN_MACHINERY` below, which is kept because it is free
 * and not because it works); the set of browser and node network globals is
 * finite and closable. `eval` and `new Function` are here for the same reason:
 * they are how source text stops being a description of what runs.
 */
const NETWORK_PRIMITIVES: { name: string; pattern: RegExp }[] = [
  { name: "fetch", pattern: /\bfetch\b/g },
  { name: "XMLHttpRequest", pattern: /\bXMLHttpRequest\b/g },
  { name: "WebSocket", pattern: /\bWebSocket\b/g },
  { name: "EventSource", pattern: /\bEventSource\b/g },
  { name: "sendBeacon", pattern: /\bsendBeacon\b/g },
  { name: "Worker", pattern: /\b(?:Shared)?Worker\b/g },
  { name: "importScripts", pattern: /\bimportScripts\b/g },
  { name: "eval", pattern: /\beval\s*\(/g },
  { name: "new Function", pattern: /\bnew\s+Function\b/g },
];

/** What a file says about leaving the process, as one readable string. Empty when it says nothing. */
function outboundMentions(source: string): string {
  const code = withoutComments(source);
  return NETWORK_PRIMITIVES.map(({ name, pattern }) => ({ name, hits: code.match(pattern)?.length ?? 0 }))
    .filter(({ hits }) => hits > 0)
    .map(({ name, hits }) => `${name}:${hits}`)
    .join(", ");
}

/** A call to something named `fetch` — the injected seam AND the global look identical here, which is why the count is pinned per file. */
const FETCH_CALL = /\bfetch\s*\(/g;

/**
 * EVERY MENTION OF A PLATFORM NETWORK PRIMITIVE IN `src/`, per file.
 *
 * A new row here is not automatically wrong -- this product has integrations,
 * and they make requests. It is a REVIEW TRIGGER: adding one means saying, in
 * a diff, which service is being called and on what basis, which is exactly
 * the conversation FR-037 asks for before a byte moves.
 */
const OUTBOUND_MENTIONS: Record<string, string> = {
  // Browser-side uploads and share-page interactions: same-origin calls to
  // this product's own routes, or a presigned PUT the server minted.
  "app/(office)/properties/[id]/measurement/photo-uploader.tsx": "fetch:2",
  "app/(office)/settings/company/logo-uploader.tsx": "fetch:2",
  "app/(office)/settings/price-book/import/csv-uploader.tsx": "fetch:2",
  "app/forms/[companySlug]/lead-form-client.tsx": "fetch:1",
  "app/share/[token]/expired.tsx": "fetch:1",
  "app/share/[token]/pay/pay-panel.tsx": "fetch:1",
  "app/share/[token]/question-form.tsx": "fetch:1",
  "app/share/[token]/select-option-button.tsx": "fetch:1",
  "app/share/[token]/sign-panel.tsx": "fetch:1",
  // The embedded commodities (constitution V), each reached with this
  // product's own account and never with a contractor's.
  "integrations/maps.ts": "fetch:1",
  "integrations/sign.ts": "fetch:3",
  "integrations/stripe.ts": "fetch:1",
  "integrations/twilio.ts": "fetch:2",
  "modules/contract/otp.ts": "fetch:1",
  "modules/notifications/index.ts": "fetch:1",
  // Named parameters and injected seams rather than calls: these files pass a
  // fetch around, which is the shape that lets everything else be tested
  // without a network.
  "jobs/payments.ts": "fetch:1",
  "jobs/signing.ts": "fetch:1",
  "modules/import/index.ts": "fetch:2",
  // The opportunity surface: the seam's declaration, the one call site behind
  // the choke point, and the federal adapter calling the seam it was handed.
  "integrations/opportunity-sources/types.ts": "fetch:1",
  "integrations/opportunity-sources/index.ts": "fetch:3",
  "integrations/opportunity-sources/federal.ts": "fetch:2",
};

/**
 * EVERY ABSOLUTE URL WRITTEN DOWN IN `src/`.
 *
 * A harvester needs somewhere to go, and in every reproduction of this finding
 * the address was a literal in the file -- `https://vendor.demandstar.com`,
 * `https://app.bidnetdirect.com/login`. This census does not care what
 * machinery fetches it: a host that appears in the source is a host somebody
 * has to justify, whether it is reached by `fetch`, by a browser driver, by an
 * SDK's `baseURL` override or by a shelled-out `curl`.
 */
const ABSOLUTE_URL = /["'`](https?:\/\/[^"'`\s]*)/g;

const ABSOLUTE_URLS: Record<string, string[]> = {
  // A CHECK constraint's LIKE pattern: `official_url LIKE 'https://%'`.
  "db/schema/opportunity.ts": ["https://%", "https://%"],
  // The embedded commodities, each this product's own account.
  "integrations/maps.ts": ["https://maps.googleapis.com/maps/api/geocode/json"],
  "integrations/r2.ts": ["https://${env.R2_ACCOUNT_ID}.r2.cloudflarestorage.com"],
  "integrations/sign.ts": ["https://api.hellosign.com/v3"],
  "integrations/stripe.ts": ["https://api.stripe.com/v1"],
  "integrations/twilio.ts": ["https://api.twilio.com/2010-04-01", "https://api.twilio.com${payload.next_page_uri}"],
  "integrations/wisetack.ts": ["https://www.wisetack.com/apply"],
  "lib/env.ts": ["https://us.i.posthog.com"],
  "modules/contract/otp.ts": ["https://api.resend.com/emails"],
  "modules/notifications/index.ts": ["https://api.resend.com/emails"],
  // The one approved source, and the two `startsWith("https://")` guards that
  // refuse an opportunity with no official public link (SC-007).
  "integrations/opportunity-sources/federal.ts": ["https://sam.gov", "https://"],
  "integrations/opportunity-sources/index.ts": ["https://"],
  // A fixture's synthesised official link, on the approved origin.
  "test/opportunity-fixtures.ts": ["https://sam.gov/opp/${notice.noticeId}/view"],
};

/**
 * A GLOBAL REACHED THROUGH A KEY RATHER THAN THROUGH ITS NAME.
 *
 * `const KEY = ["fet", "ch"].join(""); globalThis[KEY]` is the one shape that
 * walks past every census above, because nothing in the file spells the name
 * of anything. I wrote it as an attack on this file's own guard, it survived,
 * and it is closed here rather than disclosed -- the census is free, because
 * this product indexes a global object exactly nowhere.
 *
 * `Reflect.get` and `Reflect.apply` are the same door with a different handle.
 */
const DYNAMIC_GLOBAL_ACCESS =
  /\b(?:globalThis|window|self|global)\b(?:\s+as\s+[^\n[]*)?\s*\)*\s*\[|\bReflect\s*\.\s*(?:get|apply)\s*\(/g;

/**
 * WHERE THIS PRODUCT READS ITS ENVIRONMENT, per file.
 *
 * The second attack of my own that got through: the same request to the same
 * unapproved host, with the host read out of `process.env` instead of written
 * down, so the address census had no literal to see. This does not close
 * "an outbound target that is not a literal" in general -- a target computed
 * from a function argument or read out of a database column is still
 * invisible to every text census here, and for the opportunity path that is
 * what `assertEgressPermitted` is for -- but it does make a NEW file whose
 * behaviour depends on a deployment secret a diff, which is the shape a
 * quietly-configured second ingestion path takes.
 *
 * `lib/env.ts` is the parser everything else goes through; the other four are
 * the out-of-app scripts and the middleware, which run before it exists.
 */
const ENVIRONMENT_READS: Record<string, number> = {
  "db/migrate.ts": 1,
  "db/seed.ts": 1,
  "instrumentation.ts": 1,
  "lib/env.ts": 1,
  "middleware.ts": 4,
};

/**
 * Every extension under `src/`, pinned as a SET.
 *
 * The cheapest possible answer to the `.mjs` escape, and it is orthogonal to
 * the one above: even if a detector missed the file, a new KIND of file under
 * `src/` is a diff. Counts are deliberately not pinned -- adding a page is
 * routine, adding a new sort of file is not.
 */
const FILE_EXTENSIONS = ["css", "csv", "gitkeep", "json", "sql", "ts", "tsx", "woff2"];

/**
 * Shapes that are never acceptable ANYWHERE in this product under any
 * argument: a second HTTP client, a headless browser, a raw socket, a
 * subprocess, a websocket.
 *
 * KEPT BECAUSE IT IS FREE, NOT BECAUSE IT WORKS. This is a denylist of npm
 * package names, and the set of npm packages is not closable: `const DRIVER =
 * "puppeteer"; await import(DRIVER)` defeats every arm of it, and so does
 * choosing a client nobody listed. What actually makes those two impossible is
 * `capability.test.ts` -- the package is not installed, and nothing may load a
 * module through a variable. This catches the honest mistake, quickly, with a
 * message that explains the rule.
 *
 * Matched on IMPORT SPECIFIERS rather than on bare words, so `got` the HTTP
 * client is caught and "got" the English verb -- which appears in nineteen
 * docstrings in this repository -- is not.
 */
const FORBIDDEN_MACHINERY: { name: string; pattern: RegExp }[] = [
  {
    name: "a second HTTP client",
    pattern:
      /(?:from|require\s*\(|import\s*\()\s*["'](?:axios|got|superagent|node-fetch|undici|request-promise|phin|ky)["']/,
  },
  {
    name: "a headless browser",
    pattern:
      /(?:from|require\s*\(|import\s*\()\s*["'](?:puppeteer|puppeteer-core|playwright|playwright-core|selenium-webdriver|webdriverio|cheerio|jsdom|happy-dom)["']|\b(?:puppeteer|chromium|webdriver|selenium|cheerio)\s*\.\s*(?:launch|connect|remote|load)\b/i,
  },
  {
    name: "a raw HTTP/socket client",
    pattern:
      /(?:from|require\s*\(|import\s*\()\s*["'](?:node:)?(?:http|https|net|tls|dgram)["']|\b(?:https?|net)\.request\s*\(/,
  },
  {
    name: "a subprocess",
    pattern:
      /(?:from|require\s*\(|import\s*\()\s*["'](?:node:)?child_process["']|\b(?:execSync|execFile|execFileSync|spawn|spawnSync)\s*\(/,
  },
  { name: "a websocket", pattern: /\bnew\s+WebSocket\b|(?:from|require\s*\()\s*["'](?:ws|socket\.io-client)["']/ },
  { name: "an XMLHttpRequest", pattern: /\bXMLHttpRequest\b/ },
];

/**
 * Credential material that has no innocent reading next to an outbound call:
 * a URL literal with userinfo in front of the host, and a browser being typed
 * into on a login form. Neither exists anywhere in this product and neither
 * ever should -- there is no exemption list for these two.
 *
 * The login-form arm no longer requires the selector to be a literal:
 * `page.type(FIELD.account, credentials.account)` walked past a pattern that
 * demanded a quote immediately after the parenthesis, and a selector held in a
 * `const` is what anybody writing this would actually do.
 */
const CREDENTIAL_REPLAY: { name: string; pattern: RegExp }[] = [
  { name: "a URL literal carrying userinfo", pattern: /["'`]https?:\/\/[^"'`\s/]*:[^"'`\s@/]*@/ },
  {
    name: "typing into a login form",
    pattern: /\.\s*(?:type|fill|setValue)\s*\(\s*["'`][^"'`]*(?:email|user(?:name)?|pass|login|signin|sign-in)/i,
  },
  {
    name: "driving a page through a selector",
    pattern: /\b(?:page|frame|browser|driver)\s*\.\s*(?:type|fill|setValue|click|goto|\$\$?eval|waitForSelector)\s*\(/i,
  },
];

/** The word itself, which HAS an innocent reading — in the one file whose job is refusing it. */
const CREDENTIAL_WORD = /\bpass(?:word|wd)\b|\bpwd\b/gi;

/**
 * Where credential material may be NAMED, and how often. One entry, and it is
 * the origin check that refuses a base URL carrying a password: `URL.password`
 * is the property that has to be read to check it, and the refusal has to say
 * what it refused. A second entry means somebody put a contractor's password
 * next to a network call, which is FR-037's second sentence.
 */
const CREDENTIAL_WORD_CENSUS: Record<string, number> = {
  "integrations/opportunity-sources/index.ts": 2,
};

describe("the tripwire: what src/ says about leaving this process is written down", () => {
  it("walks a tree with files in it, so nothing below can pass on an empty set", () => {
    // The whole tree, not three directories. An empty walk would make every
    // case below vacuous, which is how the first version of this guard passed
    // over a headless browser two directories away.
    expect(allSourceFiles().length).toBeGreaterThan(150);
    expect(allSourceFiles().map((f) => f.label)).toContain("lib/env.ts");
    expect(opportunitySurfaceFiles().length).toBeGreaterThanOrEqual(3);
    expect(opportunitySurfaceFiles().map((f) => f.label)).toContain("integrations/opportunity-sources/index.ts");

    // ...and it opens every kind of file a runtime executes, because the
    // review's own harvester became invisible by being renamed `.mjs`.
    for (const name of ["x.mjs", "x.cjs", "x.js", "x.jsx", "x.mts", "x.cts", "x.ts", "x.tsx"]) {
      expect(EXECUTABLE.test(name), name).toBe(true);
    }
    expect(VITEST_RUNS.test("copy.test.ts")).toBe(true);
    expect(VITEST_RUNS.test("harvest.test.mjs"), "a .mjs 'test' is not run by vitest, so it is not exempt").toBe(false);
  });

  it("holds no kind of file this repository has not seen before", () => {
    const extensions = new Set<string>();
    for (const full of everyFileUnder(SRC)) extensions.add(/\.([^.\\/]+)$/.exec(full)?.[1] ?? "(no extension)");
    expect(
      [...extensions].sort(),
      "a new kind of file appeared under `src/`. Say what it is for. This is the cheapest half of the answer to a " +
        "harvester that made itself invisible by being saved as `.mjs`: even a detector that missed the contents " +
        "notices that the tree grew a new sort of file.",
    ).toEqual(FILE_EXTENSIONS);
  });

  it("every mention of a way out of this process is one somebody wrote down", () => {
    const census: Record<string, string> = {};
    for (const { label, source } of allSourceFiles()) {
      const mentions = outboundMentions(source);
      if (mentions.length > 0) census[label] = mentions;
    }
    expect(
      census,
      "a platform network primitive appeared in a file the census does not name. FR-037: this product ingests only " +
        "from an explicit, recorded list of approved sources, and a second ingestion path is one whether or not it " +
        "lives in the opportunity directory -- a new adapter under `src/integrations/`, a retry helper under " +
        "`src/lib/`, a 'just this once' call in an action. NOTE THE SHAPE: this counts the NAME, not the call, " +
        "because `const send = globalThis.fetch` hid a whole second adapter from the version that counted calls. " +
        "Add the row WITH the sentence that says which service is being called and on what basis, or go through " +
        "an approved source.",
    ).toEqual(OUTBOUND_MENTIONS);
  });

  it("every CALL to a `fetch` on the opportunity surface is one of the two the design has", () => {
    const calls: Record<string, number> = {};
    for (const { label, source } of opportunitySurfaceFiles()) {
      const matches = withoutComments(source).match(FETCH_CALL);
      if (matches) calls[label] = matches.length;
    }
    expect(
      calls,
      "a new network call appeared on the opportunity surface. There are exactly two places one belongs: " +
        "`egress`, which is the single call site behind the choke point, and the adapter's own call OF the " +
        "injected seam. Anything else is a fetch path FR-037 never approved — and an adapter that reaches the " +
        "network on its own is one that cannot be pointed at a fixture, which is how a test suite silently starts " +
        "needing the internet.",
    ).toEqual({
      "integrations/opportunity-sources/index.ts": 1,
      "integrations/opportunity-sources/federal.ts": 1,
    });
  });

  it("reaches no global through a computed key, which is how a name stops being spelled at all", () => {
    const census: Record<string, number> = {};
    for (const { label, source } of allSourceFiles()) {
      const matches = withoutComments(source).match(DYNAMIC_GLOBAL_ACCESS);
      if (matches) census[label] = matches.length;
    }
    expect(
      census,
      "something indexes a global object instead of naming what it wants. `globalThis[['fet','ch'].join('')]` " +
        "walks past every census in this file, because nothing in the file spells the name of anything -- and " +
        "this product has no reason to reach a global that way. If there is one, say what it is.",
    ).toEqual({});
  });

  it("reads its environment in five places, so a new file whose behaviour depends on a secret is a diff", () => {
    const census: Record<string, number> = {};
    for (const { label, source } of allSourceFiles()) {
      const matches = withoutComments(source).match(/\bprocess\s*\.\s*env\b/g);
      if (matches) census[label] = matches.length;
    }
    expect(
      census,
      "a new file reads `process.env`. Configuration goes through `lib/env.ts`, which parses and validates it; " +
        "the exceptions are the out-of-app scripts and the middleware, which run before it exists. This is also " +
        "the census that catches a second ingestion path whose HOST is a deployment secret rather than a literal, " +
        "which is how the address census below gets nothing to look at.",
    ).toEqual(ENVIRONMENT_READS);
  });

  it("every absolute address written down in src/ is one somebody wrote down on purpose", () => {
    const census: Record<string, string[]> = {};
    for (const { label, source } of allSourceFiles()) {
      const found = [...withoutComments(source).matchAll(ABSOLUTE_URL)].map((match) => match[1]!);
      if (found.length > 0) census[label] = found;
    }
    expect(
      census,
      "a new absolute address appeared in `src/`. A harvester needs somewhere to go, and in every reproduction of " +
        "this finding the address was a literal in the file. This census does not care what fetches it: a host in " +
        "the source is a host somebody has to justify. research.md D14: no private bid network, in any form, ever.",
    ).toEqual(ABSOLUTE_URLS);
  });

  it("names no second HTTP client, headless browser, raw socket, subprocess or websocket ANYWHERE in src/", () => {
    const offences: string[] = [];
    for (const { label, source } of allSourceFiles()) {
      const code = withoutComments(source);
      for (const { name, pattern } of FORBIDDEN_MACHINERY) {
        if (pattern.test(code)) offences.push(`${label}: ${name}`);
      }
    }
    expect(
      offences,
      "research.md D14 and the constitution: no crawler, no headless browser, no credential replay. This is the " +
        "WEAKEST of the three layers and it is kept because it is free -- a denylist of package names is defeated " +
        "by putting the name in a const. The claim that holds is `capability.test.ts`: none of these is installed, " +
        "and nothing in `src/` may load a module through a variable.",
    ).toEqual([]);
  });

  it("no file in src/ carries a URL with credentials in it, or drives a page through a login form", () => {
    const offences: string[] = [];
    for (const { label, source } of allSourceFiles()) {
      const code = withoutComments(source);
      for (const { name, pattern } of CREDENTIAL_REPLAY) {
        if (pattern.test(code)) offences.push(`${label}: ${name}`);
      }
    }
    expect(
      offences,
      "FR-037: 'System MUST NOT access any third-party service using a contractor's credentials on their behalf.' " +
        "There is no exemption for any of these shapes, anywhere in this product.",
    ).toEqual([]);
  });

  it("names a password only where the job is refusing one", () => {
    const census: Record<string, number> = {};
    for (const { label, source } of allSourceFiles()) {
      const matches = withoutComments(source).match(CREDENTIAL_WORD);
      if (matches) census[label] = matches.length;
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
    for (const { label, source } of allSourceFiles()) {
      const matches = withoutComments(source).match(/\bretrieveFromSource\b/g);
      if (matches) mentions[label] = matches.length;
    }
    expect(
      mentions,
      "a new caller of `retrieveFromSource` appeared. Retrieval goes through `refreshOpportunities`, which reads " +
        "the company's own `opportunity_source` rows -- the recorded half of FR-037's two locks. A caller that " +
        "builds a registration in memory is retrieving from a source nobody recorded.",
    ).toEqual({
      "integrations/opportunity-sources/index.ts": 1,
      "modules/opportunity/index.ts": 2,
    });
  });

  it("nothing in src/ writes the source registry except the module that owns it and the vitest fixture", () => {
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
    // So it is a census. Two writers: the module that seeds a company's rows
    // from the registry, and the fixture that switches one on the way an
    // operator would so retrieval tests drive the real path. A third means a
    // surface can now enable a source, and 11.2, launch gate 6.8 and T126 all
    // need re-reading in the same commit.
    const writers: Record<string, number> = {};
    for (const { label, source } of allSourceFiles()) {
      const matches = withoutComments(source).match(/\b(?:insert|update)\s*\(\s*(?:\w+\.)?opportunitySource\s*\)/g);
      if (matches) writers[label] = matches.length;
    }
    expect(
      writers,
      "something new writes `opportunity_source`. If it is a surface that switches a source on or edits its base " +
        "URL, that is T126 -- and `docs/known-limitations.md` 11.2 currently says in as many words that no such " +
        "surface exists. Update the limitation and the launch gate in the same commit, or go through the module.",
    ).toEqual({
      "modules/opportunity/index.ts": 4,
      "test/opportunity-fixtures.ts": 2,
    });
  });

  it("reaches no private bid network's host, anywhere in src/", () => {
    const offences: string[] = [];
    for (const { label, source } of allSourceFiles()) {
      const lowered = source.toLowerCase();
      for (const host of PRIVATE_NETWORK_HOSTS) {
        if (lowered.includes(host)) offences.push(`${label}: ${host}`);
      }
    }
    expect(offences).toEqual([]);
  });

  it("the detectors FIRE on the shapes that defeated their predecessors", () => {
    // Every snippet here is a line out of something that BUILT GREEN against
    // an earlier version of this file. They are kept in the order they beat
    // it, because the list of things somebody has already got past is the only
    // honest evidence a text detector can offer.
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
    ];
    for (const [expected, snippet] of outbound) {
      expect(outboundMentions(snippet), `nothing fired on ${JSON.stringify(snippet)}`).toContain(expected);
    }
    // ...and it stays quiet on the ordinary words that share a stem, because a
    // census that cries wolf is a census somebody deletes.
    for (const innocent of [
      "const result = await fetchImpl(url);",
      "await prefetchRows(db);",
      "const evaluated = evaluateFormula(line);",
      "const worker = crewWorkerCount;",
    ]) {
      expect(outboundMentions(innocent), innocent).toBe("");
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
    ];
    for (const [name, snippet] of machinery) {
      const fired = FORBIDDEN_MACHINERY.filter(({ pattern }) => pattern.test(snippet)).map((entry) => entry.name);
      expect(fired, `nothing fired on ${JSON.stringify(snippet)}`).toContain(name);
    }
    // And they stay quiet on the English word that shares a name with an HTTP
    // client, which is why this is matched on import specifiers.
    for (const innocent of [
      "an access-DENIED id got mutated to `failed`",
      "a blended number cannot answer what this job would have got",
      "const parsed = new URL(baseUrl);",
    ]) {
      expect(
        FORBIDDEN_MACHINERY.filter(({ pattern }) => pattern.test(innocent)).map((entry) => entry.name),
        innocent,
      ).toEqual([]);
    }

    const replay: [string, string][] = [
      ["a URL literal carrying userinfo", 'await fetch("https://roofco:s3cret@bids.example.com/api/bids");'],
      ["a URL literal carrying userinfo", "await fetch(`https://${user}:${pass}@bids.example.com/api/bids`);"],
      ["typing into a login form", 'await page.type("#password", password);'],
      ["typing into a login form", 'await page.fill("input[name=email]", email);'],
      // The selector held in a `const`, which walked past the two arms above.
      ["driving a page through a selector", "await page.type(FIELD.account, credentials.account);"],
      ["driving a page through a selector", 'await page.goto(`${BOARD_ORIGIN}/login`);'],
      ["driving a page through a selector", 'const rows = await page.$$eval("tr.bid", read);'],
    ];
    for (const [name, snippet] of replay) {
      const fired = CREDENTIAL_REPLAY.filter(({ pattern }) => pattern.test(snippet)).map((entry) => entry.name);
      expect(fired, `nothing fired on ${JSON.stringify(snippet)}`).toContain(name);
    }
    for (const innocent of ['await fetch("https://sam.gov:443/api/x.csv");', 'const href = "https://sam.gov/opp/a@b";']) {
      expect(
        CREDENTIAL_REPLAY.filter(({ pattern }) => pattern.test(innocent)).map((entry) => entry.name),
        innocent,
      ).toEqual([]);
    }

    expect("await page.type(sel, password);".match(CREDENTIAL_WORD)).toHaveLength(1);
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
      expect(snippet.match(DYNAMIC_GLOBAL_ACCESS), `nothing fired on ${JSON.stringify(snippet)}`).not.toBeNull();
    }
    for (const innocent of ["const rows = byCompany[companyId];", "const key = globalThis.crypto.randomUUID();"]) {
      expect(innocent.match(DYNAMIC_GLOBAL_ACCESS), innocent).toBeNull();
    }
    for (const snippet of ['endpoint: process.env.BOARD_ENDPOINT ?? "",', "const target = process . env . FEED;"]) {
      expect(snippet.match(/\bprocess\s*\.\s*env\b/g), `nothing fired on ${JSON.stringify(snippet)}`).not.toBeNull();
    }

    // THE COMMENT STRIPPER'S ORDER, which is a detector in its own right.
    //
    // Stripping block comments first reads the `/*` inside a `//` line as an
    // opening delimiter and loses everything up to the next closing one. Found
    // in this repository, not imagined: `src/db/client.ts`'s header sentence
    // "do NOT import outside src/db/**" hid its own six import statements from
    // every census here. Anything a contributor writes after such a line is
    // invisible, and the line reads as ordinary prose.
    const hiddenBehindALineComment = [
      "// do NOT import outside src/db/**",
      "const send = globalThis.fetch;",
      "/** A docstring, whose closing delimiter used to end the comment that line opened. */",
      'await send("https://vendor.example.com/bids");',
    ].join("\n");
    expect(outboundMentions(hiddenBehindALineComment), "the census went blind behind a line comment").toContain(
      "fetch:1",
    );
    expect([...withoutComments(hiddenBehindALineComment).matchAll(ABSOLUTE_URL)].map((match) => match[1])).toEqual([
      "https://vendor.example.com/bids",
    ]);
    // The control: the order this replaced really did lose it, so the case
    // above is a repair and not a decoration.
    expect(
      hiddenBehindALineComment.replace(/\/\*[\s\S]*?\*\//g, " ").replace(/^[ \t]*\/\/.*$/gm, " "),
      "block comments first: the harvester between the two delimiters disappears",
    ).not.toContain("globalThis.fetch");

    // The address census, which is the one detector that does not care HOW the
    // request is made -- the shape that beat everything else here.
    for (const snippet of [
      'const BOARD_ORIGIN = "https://vendor.demandstar.com";',
      'new Anthropic({ baseURL: "https://vendor.example.com" });',
      'execFile("curl", ["-sSL", "https://vendor.example.com/bids"]);',
    ]) {
      expect([...snippet.matchAll(ABSOLUTE_URL)].length, snippet).toBeGreaterThan(0);
    }
  });
});
