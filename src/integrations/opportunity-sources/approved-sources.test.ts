/**
 * T079 / FR-037 — "System MUST ingest only from an explicit, recorded list of
 * approved sources, where each entry states the basis on which access is
 * permitted; ingesting from a source absent from that list MUST be impossible
 * without adding it. System MUST NOT access any third-party service using a
 * contractor's credentials on their behalf."
 *
 * THE BRIEF'S WORDS: "write it so a new fetch path nobody told it about
 * fails, not a string search." So nothing below takes a list of sources from
 * anywhere. Every subject is derived:
 *
 *   - the approved sources come from the registry itself, so an adapter added
 *     tomorrow is checked tomorrow, on its access basis, its pinned origin
 *     and the host it is allowed to reach;
 *   - the module's public surface comes from its own namespace, so an export
 *     that would let a caller register a source at runtime is a red test and
 *     a visible diff, rather than a capability;
 *   - `opportunity_source`'s columns come from the Drizzle table, so a column
 *     that looks like a place to keep a contractor's password fails the day
 *     it is declared;
 *   - the network calls come from WALKING `src/`, counted per file against a
 *     checked-in map. A second fetch path — a new adapter, a retry helper, a
 *     "just this once" call in an action — changes that map, which is the
 *     whole point.
 *
 * AND IT PROVES IT CAN FAIL. The walker is run against a planted snippet of
 * each forbidden shape, so a green above means the detectors still fire
 * rather than that the regexes quietly stopped matching.
 */
import { readdirSync, readFileSync, statSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { getTableColumns } from "drizzle-orm";
import { describe, expect, it, vi } from "vitest";
import { opportunitySource } from "@/db/schema/opportunity";
import {
  approvedOpportunitySources,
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
    const secretish = columns.filter((name) =>
      /pass|secret|token|credential|api_?key|apikey|cookie|session|oauth|bearer|login/i.test(name),
    );
    expect(
      secretish,
      "FR-037: the product NEVER accesses a third-party service using a contractor's credentials. " +
        "There must be nowhere to put one.",
    ).toEqual([]);
    // Non-vacuity: the detector fires on the shape it is looking for.
    expect(["key", "api_key"].filter((name) => /api_?key/i.test(name))).toEqual(["api_key"]);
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

/** Hosts of the private bid networks. research.md D14: not ingested, in any form, ever. */
const PRIVATE_NETWORK_HOSTS = [
  "buildingconnected.com",
  "planhub.com",
  "constructconnect.com",
  "procore.com",
  "isqft.com",
  "smartbidnet.com",
  "bidclerk.com",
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

// --- 5. THE WALK: there is no ad-hoc fetch path -----------------------------------------

const SRC = fileURLToPath(new URL("../../", import.meta.url));

function sourceFiles(dir: string, acc: string[] = []): string[] {
  for (const entry of readdirSync(dir)) {
    const full = `${dir}${entry}`;
    if (statSync(full).isDirectory()) {
      sourceFiles(`${full}/`, acc);
      continue;
    }
    if (!/\.tsx?$/.test(entry) || /\.test\.tsx?$/.test(entry)) continue;
    acc.push(full);
  }
  return acc;
}

/** Every non-test source file whose path is part of the opportunity surface. */
function opportunitySurfaceFiles(): { label: string; source: string }[] {
  return sourceFiles(SRC)
    .filter((full) => {
      const rel = full.slice(SRC.length).replaceAll("\\", "/");
      return (
        rel.startsWith("integrations/opportunity-sources/") ||
        rel.startsWith("modules/opportunity/") ||
        rel.includes("/opportunities/")
      );
    })
    .map((full) => ({ label: full.slice(SRC.length).replaceAll("\\", "/"), source: readFileSync(full, "utf8") }))
    .sort((a, b) => a.label.localeCompare(b.label));
}

/** A call to something named `fetch` — the injected seam AND the global look identical here, which is why the count is pinned per file rather than merely being zero somewhere. */
const FETCH_CALL = /\bfetch\s*\(/g;

/**
 * Shapes that are never acceptable on this surface under any argument: a
 * second HTTP client, a headless browser, a raw socket, a subprocess. Scraping
 * a bid network needs one of these, and none of them has an honest use here.
 */
const FORBIDDEN_MACHINERY: { name: string; pattern: RegExp }[] = [
  { name: "a second HTTP client", pattern: /\b(axios|got|superagent|node-fetch|undici|request-promise)\b/ },
  { name: "a headless browser", pattern: /\b(puppeteer|playwright|chromium|webdriver|selenium|cheerio|jsdom)\b/i },
  { name: "a raw HTTP/socket client", pattern: /\bfrom\s+["'](node:)?(http|https|net|tls)["']|\b(https?|net)\.request\s*\(/ },
  { name: "a subprocess", pattern: /\bchild_process\b|\bexecSync\s*\(|\bspawn\s*\(/ },
  { name: "a websocket", pattern: /\bnew\s+WebSocket\b/ },
  { name: "an XMLHttpRequest", pattern: /\bXMLHttpRequest\b/ },
];

describe("there is no ad-hoc fetch path, and the walk is what says so", () => {
  it("walks a surface that actually has files in it", () => {
    const files = opportunitySurfaceFiles();
    expect(files.length).toBeGreaterThanOrEqual(3);
    expect(files.map((f) => f.label)).toContain("integrations/opportunity-sources/index.ts");
  });

  it("every call to a `fetch` on the opportunity surface is one of the two the design has", () => {
    const calls: Record<string, number> = {};
    for (const { label, source } of opportunitySurfaceFiles()) {
      const matches = source.match(FETCH_CALL);
      if (matches) calls[label] = matches.length;
    }
    expect(
      calls,
      "a new network call appeared on the opportunity surface. There are exactly two places one belongs: " +
        "`defaultOpportunityFetch`, which is the single seam, and the adapter's own call OF that injected seam. " +
        "Anything else is a fetch path FR-037 never approved — and an adapter that reaches the network on its own " +
        "is one that cannot be pointed at a fixture, which is how a test suite silently starts needing the internet.",
    ).toEqual({
      // The one place the platform `fetch` is named. Everything else is given
      // this, or a test double of it.
      "integrations/opportunity-sources/index.ts": 1,
      // The federal adapter CALLING the seam it was handed. A second call here
      // would mean a second endpoint, which is a second thing to approve.
      "integrations/opportunity-sources/federal.ts": 1,
    });
  });

  it("names no second HTTP client, headless browser, raw socket or subprocess anywhere on the surface", () => {
    const offences: string[] = [];
    for (const { label, source } of opportunitySurfaceFiles()) {
      for (const { name, pattern } of FORBIDDEN_MACHINERY) {
        if (pattern.test(source)) offences.push(`${label}: ${name}`);
      }
    }
    expect(
      offences,
      "research.md D14: no crawler, no headless browser, no credential replay. Every one of these is the " +
        "machinery that would be needed to scrape a private bid network, and none has an honest use here.",
    ).toEqual([]);
  });

  it("reaches no private bid network's host, anywhere in src/", () => {
    // Across the WHOLE tree, not just this surface: the point is that no part
    // of this product talks to one, however it got there.
    const offences: string[] = [];
    for (const full of sourceFiles(SRC)) {
      const source = readFileSync(full, "utf8").toLowerCase();
      for (const host of PRIVATE_NETWORK_HOSTS) {
        if (source.includes(host)) offences.push(`${full.slice(SRC.length).replaceAll("\\", "/")}: ${host}`);
      }
    }
    expect(offences).toEqual([]);
  });

  it("the detectors FIRE on planted snippets, so a green above is not a regex that stopped matching", () => {
    const planted = [
      'const r = await fetch("https://sam.gov/x");',
      'import axios from "axios";',
      'import puppeteer from "puppeteer";',
      'import https from "node:https";',
      "const ws = new WebSocket(url);",
      "const xhr = new XMLHttpRequest();",
      'import { execSync } from "child_process";',
    ];
    expect(planted[0]!.match(FETCH_CALL)).toHaveLength(1);
    for (const snippet of planted.slice(1)) {
      expect(
        FORBIDDEN_MACHINERY.some(({ pattern }) => pattern.test(snippet)),
        `no detector fires on ${JSON.stringify(snippet)}`,
      ).toBe(true);
    }
    expect(PRIVATE_NETWORK_HOSTS.some((host) => 'fetch("https://api.planhub.com/bids")'.includes(host))).toBe(true);
  });
});
