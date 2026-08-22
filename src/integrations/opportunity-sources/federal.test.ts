/**
 * T086 — the federal adapter, against a checked-in fixture of the published
 * bulk extract. **No network, in this file or anywhere under it**: the fetch
 * seam is injected, and `approved-sources.test.ts` walks the tree to prove
 * there is no second way out of the process.
 *
 * The fixture is `fixtures/federal-bulk-extract.csv`, authored to the
 * extract's published column layout (see federal.ts's docstring for what that
 * is honestly worth, and what is still owed). Every row in it exists to make
 * one decision fail if it is reversed — the trade filter, the active filter,
 * the biddable filter, the SC-007 link rule, RFC 4180 quoting, a missing
 * deadline, and a notice the daily snapshot carried twice.
 */
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it, vi } from "vitest";
import {
  FEDERAL_SOURCE_KEY,
  FederalExtractError,
  federalOpportunityAdapter,
  parseCsv,
  parseFederalExtract,
  ROOFING_NAICS_CODE,
} from "./federal";
import type { OpportunitySourceRegistration } from "./types";

const EXTRACT = readFileSync(
  fileURLToPath(new URL("./fixtures/federal-bulk-extract.csv", import.meta.url)),
  "utf8",
);

const ROOFING = [ROOFING_NAICS_CODE];

const REGISTRATION: OpportunitySourceRegistration = {
  key: FEDERAL_SOURCE_KEY,
  name: federalOpportunityAdapter.name,
  accessBasis: federalOpportunityAdapter.accessBasis,
  baseUrl: federalOpportunityAdapter.defaultBaseUrl,
};

describe("the fixture is a real-shaped extract, so nothing below passes vacuously", () => {
  it("is CRLF-delimited with the published header, and carries more rows than the parser keeps", () => {
    expect(EXTRACT).toContain("\r\n");
    expect(EXTRACT.startsWith("NoticeId,Title,")).toBe(true);
    expect(EXTRACT).toContain("Department/Ind.Agency");
    expect(EXTRACT).toContain("ResponseDeadLine");
    const rows = parseCsv(EXTRACT);
    expect(rows[0]).toHaveLength(47);
    // Header plus ten notices, every one of them a different case.
    expect(rows).toHaveLength(11);
    for (const row of rows) expect(row).toHaveLength(rows[0]!.length);
  });
});

describe("RFC 4180, because the real extract needs all of it", () => {
  it("keeps a comma inside a quoted field", () => {
    expect(parseCsv('a,"b,c",d')).toEqual([["a", "b,c", "d"]]);
  });

  it("unescapes a doubled quote", () => {
    expect(parseCsv('a,"say ""hi""",c')).toEqual([["a", 'say "hi"', "c"]]);
  });

  it("keeps a newline inside a quoted field rather than starting a row on it", () => {
    expect(parseCsv('a,"one\r\ntwo",c\r\nd,e,f')).toEqual([["a", "one\r\ntwo", "c"], ["d", "e", "f"]]);
  });

  it("does not invent a row from the trailing newline", () => {
    expect(parseCsv("a,b\r\nc,d\r\n")).toEqual([["a", "b"], ["c", "d"]]);
  });

  it("drops a byte-order mark rather than gluing it to the first column name", () => {
    expect(parseCsv("﻿NoticeId,Title\r\n1,x")[0]).toEqual(["NoticeId", "Title"]);
  });

  it("refuses an extract that ends inside a quoted field instead of returning half a row", () => {
    expect(() => parseCsv('a,"unterminated')).toThrow(FederalExtractError);
  });
});

describe("parsing the extract, filtered to the roofing trade classification", () => {
  const result = parseFederalExtract(EXTRACT, ROOFING);

  it("reads every row it was given, and says so — a filter that ate everything must not look like an empty feed", () => {
    expect(result.rowsRead).toBe(10);
  });

  it("keeps the four biddable roofing notices and no others", () => {
    expect(result.opportunities.map((o) => o.externalId)).toEqual([
      "a1b2c3d4e5f64708a9b0c1d2e3f40501",
      "b2c3d4e5f6a74809b0c1d2e3f4a50612",
      "0a1b2c3d4e5f6a7b8c9d0e1f2a3b4c5d",
      "1b2c3d4e5f6a7b8c9d0e1f2a3b4c5d6e",
    ]);
  });

  it("names why it dropped each of the six it dropped", () => {
    expect(result.skipped).toEqual({
      other_trade: 1,
      not_active: 1,
      not_biddable: 1,
      // TWO: one notice with no link at all, and one whose link is `http://`.
      // The second is the case that separates the two forms of this guard --
      // a check written as "is the link empty" keeps it, and SC-007 asks for a
      // WORKING link to an official public source, which an insecure one on a
      // page a contractor has to trust is not.
      no_official_link: 2,
      duplicate_notice_id: 1,
    });
  });

  it("normalises the solicitation a contractor would actually price", () => {
    const roof = result.opportunities[0]!;
    expect(roof.title).toBe("Roof replacement, Building 4207");
    // Department, sub-tier and office together: the department alone is not
    // how a contractor recognises who is buying.
    expect(roof.agency).toBe("DEPT OF DEFENSE - DEPT OF THE ARMY - W6QM MICC-FT CAVAZOS");
    expect(roof.naicsCode).toBe("238160");
    expect(roof.placeOfPerformance).toBe("Killeen, TX");
    expect(roof.placeOfPerformanceState).toBe("TX");
    expect(roof.postedOn).toBe("2026-08-03");
    expect(roof.dueAt?.toISOString()).toBe("2026-09-15T19:00:00.000Z");
    expect(roof.officialUrl).toBe("https://sam.gov/opp/a1b2c3d4e5f64708a9b0c1d2e3f40501/view");
  });

  it("keeps the whole published row, so a later parser change can be checked against what actually arrived", () => {
    const raw = result.opportunities[0]!.rawPayload as Record<string, string>;
    expect(raw["Sol#"]).toBe("W912DY26R0031");
    expect(raw.ClassificationCode).toBe("Z2AA");
  });

  it("survives the quoting the real extract uses — comma, doubled quote, embedded newline", () => {
    const quoted = result.opportunities.find((o) => o.externalId === "0a1b2c3d4e5f6a7b8c9d0e1f2a3b4c5d")!;
    expect(quoted.title).toBe('Roof, gutter, and downspout replacement - "Building A"');
    expect((quoted.rawPayload as Record<string, string>).Description).toContain("\r\n- tear-off to deck");
  });

  it("keeps a notice with no response deadline, with a null due date rather than a guessed one", () => {
    const sourcesSought = result.opportunities.find((o) => o.externalId === "1b2c3d4e5f6a7b8c9d0e1f2a3b4c5d6e")!;
    expect(sourcesSought.dueAt).toBeNull();
    expect(sourcesSought.postedOn).toBe("2026-08-08");
  });

  it("publishes no county, and says null rather than guessing one from the city", () => {
    // The federal extract carries city and state. A company whose service area
    // is counties alone matches nothing here, which the settings surface states
    // outright — inventing a county from a city name would be worse.
    for (const opportunity of result.opportunities) {
      expect(opportunity.placeOfPerformanceCounty).toBeNull();
    }
  });

  it("carries every opportunity's official public link (SC-007), on all of them, always", () => {
    expect(result.opportunities.length).toBeGreaterThan(0);
    for (const opportunity of result.opportunities) {
      expect(opportunity.officialUrl.startsWith("https://sam.gov/opp/")).toBe(true);
    }
    // Non-vacuity: the extract really did contain a link this rejects, so the
    // loop above is a filter that fired rather than a fixture that never
    // tested it.
    expect(EXTRACT).toContain("http://sam.gov/opp/");
  });

  it("does not filter by trade when no classification is configured — that refusal belongs to the domain, not here", () => {
    const unfiltered = parseFederalExtract(EXTRACT, []);
    expect(unfiltered.opportunities.map((o) => o.naicsCode)).toContain("236220");
  });

  it("still drops the insecure link when nothing is filtered by trade — SC-007 is not a trade rule", () => {
    const unfiltered = parseFederalExtract(EXTRACT, []);
    expect(unfiltered.skipped.no_official_link).toBe(2);
    for (const opportunity of unfiltered.opportunities) {
      expect(opportunity.officialUrl.startsWith("https://")).toBe(true);
    }
  });

  it("filters to whatever the company configured, not to a hard-coded roofing code", () => {
    const other = parseFederalExtract(EXTRACT, ["236220"]);
    expect(other.opportunities.map((o) => o.externalId)).toEqual(["c3d4e5f6a7b8490ac1d2e3f4a5b60723"]);
  });
});

describe("an extract whose shape has changed fails loudly rather than reading the wrong column", () => {
  it("names the required column that is missing", () => {
    const withoutLink = EXTRACT.split("\r\n")
      .map((line, index) => (index === 0 ? line.replace(",Link,", ",NoticeLink,") : line))
      .join("\r\n");
    expect(() => parseFederalExtract(withoutLink, ROOFING)).toThrow(/Link/);
  });

  it("refuses an empty body rather than reporting nothing was posted", () => {
    expect(() => parseFederalExtract("", ROOFING)).toThrow(FederalExtractError);
  });

  it("reads columns by NAME, so reordering the extract changes nothing", () => {
    const rows = parseCsv(EXTRACT);
    const header = rows[0]!;
    const order = [...header.keys()].reverse();
    const reversed = rows
      .map((row) => order.map((position) => row[position] ?? ""))
      .map((row) =>
        row
          .map((value) => (/[",\r\n]/.test(value) ? `"${value.replaceAll('"', '""')}"` : value))
          .join(","),
      )
      .join("\r\n");
    expect(parseFederalExtract(reversed, ROOFING).opportunities.map((o) => o.externalId)).toEqual(
      parseFederalExtract(EXTRACT, ROOFING).opportunities.map((o) => o.externalId),
    );
  });
});

describe("the adapter reads the published bulk extract through the injected seam and nothing else", () => {
  it("fetches exactly the registry row's base URL, once", async () => {
    const fetch = vi.fn(async () => ({ status: 200, body: EXTRACT }));
    const result = await federalOpportunityAdapter.retrieve({
      source: REGISTRATION,
      tradeClassificationCodes: ROOFING,
      fetch,
    });
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(fetch).toHaveBeenCalledWith(REGISTRATION.baseUrl);
    expect(result.opportunities).toHaveLength(4);
  });

  it("prefers the published extract to the per-request API, and records why", () => {
    // research.md D13: the extract needs no key and carries no rate limit, and
    // the publisher directs high-volume consumers to it. If this ever becomes
    // an API call, this assertion is the one that has to be argued with.
    expect(federalOpportunityAdapter.defaultBaseUrl).toContain("ContractOpportunitiesFullCSV.csv");
    expect(federalOpportunityAdapter.accessBasis).toContain("bulk extract");
    expect(federalOpportunityAdapter.accessBasis.toLowerCase()).toContain("no key");
  });

  it("reports a non-200 as a transport failure naming the source, rather than as an empty feed", async () => {
    const fetch = vi.fn(async () => ({ status: 503, body: "" }));
    await expect(
      federalOpportunityAdapter.retrieve({ source: REGISTRATION, tradeClassificationCodes: ROOFING, fetch }),
    ).rejects.toThrow(/503/);
  });
});
