/**
 * T089 / T089a — the opportunities view, RENDERED.
 *
 * The `renderToStaticMarkup` convention, and the reason the brief names it
 * twice: a page no test imports is invisible to every mutation aimed at it.
 * Three things survived `tsc`, `eslint` and 1662 tests on the estimate builder
 * for exactly that reason.
 *
 * Everything the page READS is stubbed; everything it DRAWS is the shipped
 * code. What is checked here is what a contractor can actually see:
 *
 *   - `retrieved_at`, prominently, and "not retrieved yet" when there is
 *     nothing to claim (FR-033b);
 *   - the official public link on every row (SC-007);
 *   - the source named, with the basis on which it is read (FR-038);
 *   - an unconfigured company told WHAT to configure (FR-033d);
 *   - a source failure named, with the list still there (T082);
 *   - the standing statement that nothing watches this in the background
 *     (FR-033c).
 */
import type { ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Opportunity } from "@/db/schema/opportunity";
import type { OpportunityListing, OpportunityListRow, OpportunitySourceStatus } from "@/modules/opportunity";

const h = vi.hoisted(() => {
  // Declared here rather than inline in the factory so the test can THROW one
  // and the page can catch it as the same class.
  class AuthError extends Error {}
  return {
    AuthError,
    requireSession: vi.fn(),
    listOpportunities: vi.fn(),
    notFound: vi.fn(() => {
      throw new Error("notFound()");
    }),
  };
});

vi.mock("next/navigation", () => ({ notFound: h.notFound }));
vi.mock("next/link", () => ({
  default: ({ href, children }: { href: string; children: ReactNode }) => <a href={String(href)}>{children}</a>,
}));
vi.mock("@/lib/auth", () => ({ AuthError: h.AuthError, requireSession: h.requireSession }));
vi.mock("@/lib/env", () => ({ hasIntegration: () => true }));
vi.mock("@/modules/opportunity", async () => {
  const actual = await vi.importActual<typeof import("@/modules/opportunity")>("@/modules/opportunity");
  return { ...actual, listOpportunities: h.listOpportunities };
});
vi.mock("./actions", () => ({
  refreshOpportunitiesAction: async () => {},
  recordOpportunityDecisionAction: async () => {},
}));

const { default: OpportunitiesPage } = await import("./page");
const { OpportunityDomainError } = await import("@/modules/opportunity");

const RETRIEVED_AT = new Date("2026-08-20T14:05:00.000Z");

function opportunity(overrides: Partial<Opportunity> = {}): Opportunity {
  return {
    id: "11111111-1111-4111-8111-111111111111",
    companyId: "company-1",
    createdAt: RETRIEVED_AT,
    updatedAt: RETRIEVED_AT,
    sourceKey: "federal_contract_opportunities",
    externalId: "a1b2c3",
    title: "Roof replacement, Building 4207",
    agency: "DEPT OF DEFENSE - DEPT OF THE ARMY",
    naicsCode: "238160",
    placeOfPerformance: "Killeen, TX",
    placeOfPerformanceState: "TX",
    placeOfPerformanceCounty: null,
    postedOn: "2026-08-03",
    dueAt: new Date("2026-09-15T19:00:00.000Z"),
    officialUrl: "https://sam.gov/opp/a1b2c3/view",
    rawPayload: null,
    retrievedAt: RETRIEVED_AT,
    withdrawnAt: null,
    withdrawnObservedAt: null,
    ...overrides,
  };
}

function listRow(overrides: Partial<OpportunityListRow> = {}): OpportunityListRow {
  return {
    opportunity: opportunity(),
    sourceName: "Federal contract opportunities (SAM.gov)",
    accessBasis: "Published daily bulk extract of contract opportunities. No key and no rate limit.",
    decision: null,
    ...overrides,
  };
}

function sourceStatus(overrides: Partial<OpportunitySourceStatus> = {}): OpportunitySourceStatus {
  return {
    key: "federal_contract_opportunities",
    name: "Federal contract opportunities (SAM.gov)",
    accessBasis: "Published daily bulk extract of contract opportunities. No key and no rate limit.",
    enabled: true,
    lastAttemptedAt: RETRIEVED_AT,
    lastSucceededAt: RETRIEVED_AT,
    lastError: null,
    // The federal extract publishes a city and a state and no county. FR-033d
    // lets a service area be counties alone, and against a source like this
    // one that is a permanently empty list — which the page has to explain.
    publishesCounty: false,
    ...overrides,
  };
}

function listing(overrides: Partial<OpportunityListing> = {}): OpportunityListing {
  return {
    configuration: {
      tradeClassificationCodes: ["238160"],
      serviceAreaStates: ["TX"],
      serviceAreaCounties: [],
      missing: [],
      configured: true,
    },
    sources: [sourceStatus()],
    lastRetrievedAt: RETRIEVED_AT,
    open: [listRow()],
    history: [],
    withdrawnCount: 0,
    retrievedCount: 1,
    ...overrides,
  };
}

function visibleText(html: string): string {
  return html
    .replace(/<[^>]*>/g, " ")
    .replace(/&#x27;|&apos;|&#39;/g, "'")
    .replace(/&amp;/g, "&")
    .replace(/&gt;/g, ">")
    .replace(/\s+/g, " ")
    .trim();
}

beforeEach(() => {
  vi.clearAllMocks();
  h.requireSession.mockResolvedValue({ userId: "user-1", companyId: "company-1", role: "owner_office" });
  h.listOpportunities.mockResolvedValue(listing());
});

async function render(searchParams: Record<string, string> = {}): Promise<string> {
  const element = await OpportunitiesPage({ searchParams: Promise.resolve(searchParams) });
  return renderToStaticMarkup(element as never);
}

describe("FR-033b — when this was retrieved, where it cannot be missed", () => {
  it("prints the retrieval time and how long ago it was", async () => {
    const text = visibleText(await render());
    expect(text).toContain("Retrieved");
    expect(text).toContain("Aug 20, 2026");
  });

  it("says NOT RETRIEVED YET rather than implying a time it does not have", async () => {
    h.listOpportunities.mockResolvedValue(listing({ lastRetrievedAt: null, open: [] }));
    const text = visibleText(await render());
    expect(text).toContain("Not retrieved yet");
    expect(text).not.toContain("Retrieved Aug");
  });

  it("offers a refresh the contractor presses, because nothing presses it for them", async () => {
    const html = await render();
    expect(html).toContain("Refresh now");
    expect(visibleText(html)).toContain("read only when you press Refresh");
  });

  it("does NOT say 'not retrieved yet' over a list it is holding, when every source is switched off", async () => {
    // `lastRetrievedAt` is computed from the ENABLED sources and is null when
    // there are none; the list itself is not filtered by enablement. So a
    // company that switched its only source off saw "Not retrieved yet" above
    // the solicitations it still holds — an FR-033b misstatement in the
    // opposite direction from the one the oldest-not-newest rule protects
    // against.
    h.listOpportunities.mockResolvedValue(
      listing({ lastRetrievedAt: null, sources: [sourceStatus({ enabled: false, lastError: null })] }),
    );
    const text = visibleText(await render());

    expect(text).not.toContain("Not retrieved yet");
    expect(text).toContain("No source is switched on");
    expect(text).toContain("This is not an empty result");
    // ...and the list it is holding is still on the page, said to be what it is.
    expect(text).toContain("Roof replacement, Building 4207");
    expect(text).toContain("nothing has looked at it since");
  });

  it("says why the federal source is off, rather than leaving a dead Refresh button to be discovered", async () => {
    h.listOpportunities.mockResolvedValue(
      listing({ lastRetrievedAt: null, open: [], sources: [sourceStatus({ enabled: false })] }),
    );
    const text = visibleText(await render());
    expect(text).toContain("downloaded once by hand");
    expect(text).toContain("known-limitations");
  });

  it("draws no switched-off block when a source is on", async () => {
    expect(visibleText(await render())).not.toContain("No source is switched on");
  });
});

describe("FR-033d — a counties-only service area is told why its list is empty", () => {
  const countiesOnly = {
    tradeClassificationCodes: ["238160"],
    serviceAreaStates: [],
    serviceAreaCounties: ["TX:Bell"],
    missing: [],
    configured: true,
  };

  it("names the reason: the sources switched on publish no county at all", async () => {
    // "states and/or counties" means counties alone passes the configuration
    // gate — so the company gets no "Not configured yet" notice and a
    // permanently empty list instead, which is the outcome FR-033d exists to
    // forbid, reached through the front door.
    h.listOpportunities.mockResolvedValue(
      listing({ configuration: countiesOnly, open: [], retrievedCount: 12, sources: [sourceStatus()] }),
    );
    const text = visibleText(await render());

    expect(text).toContain("Your service area is counties only");
    expect(text).toContain("publish a city and a state for each solicitation and no county");
    expect(text).toContain("Add the states you cover");
    // Not the same thing as being unconfigured, and it must not say so.
    expect(text).not.toContain("Not configured yet");
  });

  it("says nothing of the sort when the company also covers a state", async () => {
    const text = visibleText(await render());
    expect(text).not.toContain("Your service area is counties only");
  });

  it("says nothing of the sort once a source that publishes counties is switched on", async () => {
    // Derived from the adapter, so the day a state-portal adapter lands the
    // sentence stops printing itself without anyone remembering to delete it.
    h.listOpportunities.mockResolvedValue(
      listing({ configuration: countiesOnly, open: [], sources: [sourceStatus({ publishesCounty: true })] }),
    );
    expect(visibleText(await render())).not.toContain("Your service area is counties only");
  });
});

describe("FR-033c — the page promises no alerting", () => {
  it("states outright that nothing watches this in the background", async () => {
    const text = visibleText(await render());
    expect(text).toContain("Nothing refreshes this in the background");
    expect(text).toContain("Nothing here watches for new solicitations or warns you about a deadline");
    // ...and says where a deadline IS tracked, so the sentence is a
    // signpost rather than only a disclaimer.
    expect(text).toContain("becomes a bid package");
  });
});

describe("SC-007 / FR-038 — every row links to its official public source, and the source is named", () => {
  it("renders the official link on the row, opening away from the app", async () => {
    const html = await render();
    expect(html).toContain('href="https://sam.gov/opp/a1b2c3/view"');
    expect(html).toContain('rel="noreferrer noopener"');
  });

  it("names the source on the row AND prints the basis on which it is read", async () => {
    const text = visibleText(await render());
    expect(text).toContain("Federal contract opportunities (SAM.gov)");
    expect(text).toContain("Published daily bulk extract");
    expect(text).toContain("Where these come from");
  });

  it("says what it does NOT cover, in the lede and beside the sources", async () => {
    const text = visibleText(await render());
    expect(text).toContain("Private bid networks are not included");
    expect(text).toContain("never signs in to any service on your behalf");
  });

  it("prints the solicitation's agency, place and deadline — the four facts US3 scenario 2 asks for", async () => {
    const text = visibleText(await render());
    expect(text).toContain("Roof replacement, Building 4207");
    expect(text).toContain("DEPT OF DEFENSE - DEPT OF THE ARMY");
    expect(text).toContain("Killeen, TX");
    expect(text).toContain("Sep 15, 2026");
  });

  it("says so plainly when a solicitation was published with no deadline", async () => {
    h.listOpportunities.mockResolvedValue(
      listing({ open: [listRow({ opportunity: opportunity({ dueAt: null }) })] }),
    );
    expect(visibleText(await render())).toContain("No deadline published");
  });
});

describe("FR-033d — an unconfigured company is told what to configure", () => {
  it("names both gaps and points at the settings page, instead of an unexplained empty list", async () => {
    h.listOpportunities.mockResolvedValue(
      listing({
        configuration: {
          tradeClassificationCodes: [],
          serviceAreaStates: [],
          serviceAreaCounties: [],
          missing: ["trade_classification", "service_area"],
          configured: false,
        },
        open: [],
        retrievedCount: 0,
        lastRetrievedAt: null,
      }),
    );
    const text = visibleText(await render());

    expect(text).toContain("Not configured yet");
    expect(text).toContain("This is not an empty list");
    expect(text).toContain("238160");
    expect(text).toContain("Set your service area");
    expect(text).toContain("Settings > Company");
  });

  it("names only the gap that is actually open", async () => {
    h.listOpportunities.mockResolvedValue(
      listing({
        configuration: {
          tradeClassificationCodes: ["238160"],
          serviceAreaStates: [],
          serviceAreaCounties: [],
          missing: ["service_area"],
          configured: false,
        },
        open: [],
      }),
    );
    const text = visibleText(await render());
    expect(text).toContain("Set your service area");
    expect(text).not.toContain("Set your trade classification");
  });

  it("a configured company with nothing matching gets a DIFFERENT sentence, and the counts behind it", async () => {
    h.listOpportunities.mockResolvedValue(listing({ open: [], retrievedCount: 12 }));
    const text = visibleText(await render());
    expect(text).not.toContain("Not configured yet");
    expect(text).toContain("No public solicitations currently match");
    // The difference between "nothing was posted" and "nothing near you".
    expect(text).toContain("0 matching your trade and service area, of 12 retrieved");
  });
});

describe("T082 — a source that failed is named, and the list is still there", () => {
  it("prints the failure, when it was tried, and that nothing was withdrawn because of it", async () => {
    h.listOpportunities.mockResolvedValue(
      listing({
        sources: [
          sourceStatus({
            accessBasis: "Published daily bulk extract.",
            lastAttemptedAt: new Date("2026-08-20T15:00:00.000Z"),
            lastError: "answered 503 for its published extract",
          }),
        ],
      }),
    );
    const text = visibleText(await render());

    expect(text).toContain("A source could not be read");
    expect(text).toContain("answered 503");
    expect(text).toContain("Nothing was marked withdrawn");
    // The row is still on the page, which is the actual guarantee.
    expect(text).toContain("Roof replacement, Building 4207");
  });

  it("draws no failure block when every source answered", async () => {
    expect(visibleText(await render())).not.toContain("A source could not be read");
  });
});

describe("decisions on record", () => {
  it("keeps a no-bid with its reason and the date, after it leaves the working list", async () => {
    h.listOpportunities.mockResolvedValue(
      listing({
        open: [],
        history: [
          listRow({
            decision: {
              id: "d1",
              decision: "no_bid",
              reason: "Crew is booked through October.",
              decidedAt: new Date("2026-08-19T12:00:00.000Z"),
              decidedBy: "user-1",
              bidPackageId: null,
            },
          }),
        ],
      }),
    );
    const text = visibleText(await render());
    expect(text).toContain("Decisions on record");
    expect(text).toContain("No bid");
    expect(text).toContain("Crew is booked through October.");
    expect(text).toContain("Aug 19, 2026");
  });

  it("links a pursued solicitation to the bid package it became", async () => {
    h.listOpportunities.mockResolvedValue(
      listing({
        history: [
          listRow({
            decision: {
              id: "d2",
              decision: "pursue",
              reason: null,
              decidedAt: new Date("2026-08-19T12:00:00.000Z"),
              decidedBy: "user-1",
              bidPackageId: "22222222-2222-4222-8222-222222222222",
            },
          }),
        ],
      }),
    );
    expect(await render()).toContain('href="/bids/22222222-2222-4222-8222-222222222222"');
  });

  it("stamps a withdrawn solicitation in the history, so a decision on it still reads correctly", async () => {
    h.listOpportunities.mockResolvedValue(
      listing({
        open: [],
        withdrawnCount: 1,
        history: [
          listRow({
            opportunity: opportunity({
              withdrawnAt: new Date("2026-08-20T14:05:00.000Z"),
              withdrawnObservedAt: RETRIEVED_AT,
            }),
            decision: {
              id: "d3",
              decision: "no_bid",
              reason: "Wrong system for us.",
              decidedAt: new Date("2026-08-18T00:00:00.000Z"),
              decidedBy: "user-1",
              bidPackageId: null,
            },
          }),
        ],
      }),
    );
    expect(visibleText(await render())).toContain("Withdrawn");
  });

  it("names the solicitation in every repeated control, so forty rows are forty distinguishable controls", async () => {
    // Three controls per row, all reading "Pursue" / "Reason" / "No bid" to a
    // screen reader without this. The visible label is contained in the
    // accessible name, so WCAG 2.5.3 holds too.
    const html = await render();
    expect(html).toContain('aria-label="Pursue Roof replacement, Building 4207"');
    expect(html).toContain('aria-label="Reason for not bidding Roof replacement, Building 4207"');
    expect(html).toContain('aria-label="Record no bid on Roof replacement, Building 4207"');
  });

  it("offers both decisions on an undecided row, and requires a reason on the no-bid", async () => {
    const html = await render();
    expect(html).toContain(">Pursue<");
    expect(html).toContain(">No bid<");
    // FR-035's reason, required at the control and not only at the domain.
    // Read out of the tag rather than by attribute order, which React chooses.
    const reasonInput = /<input[^>]*name="reason"[^>]*>/.exec(html)?.[0] ?? "";
    expect(reasonInput, "the no-bid form has no reason input").not.toBe("");
    expect(reasonInput).toContain("required");
    expect(html).toContain('value="11111111-1111-4111-8111-111111111111"');
  });

  it("draws no decision controls on a row that already has one", async () => {
    h.listOpportunities.mockResolvedValue(
      listing({
        open: [
          listRow({
            decision: {
              id: "d4",
              decision: "pursue",
              reason: null,
              decidedAt: new Date("2026-08-19T12:00:00.000Z"),
              decidedBy: "user-1",
              bidPackageId: "33333333-3333-4333-8333-333333333333",
            },
          }),
        ],
      }),
    );
    const html = await render();
    expect(html).not.toContain(">Pursue<");
    expect(html).toContain('href="/bids/33333333-3333-4333-8333-333333333333"');
  });
});

describe("the page's own gates", () => {
  it("surfaces a `?error=` redirect where a screen reader will be told about it", async () => {
    const html = await render({ error: "Public bid opportunities need your service area" });
    expect(html).toContain('role="alert"');
    expect(visibleText(html)).toContain("Public bid opportunities need your service area");
  });

  it("prints what the last refresh actually did, so a no-op refresh does not look like a failure", async () => {
    const text = visibleText(await render({ notice: "0 new, 0 updated, 0 withdrawn." }));
    expect(text).toContain("Last refresh");
    expect(text).toContain("0 new, 0 updated, 0 withdrawn.");
  });

  it("404s for a role the domain refuses, rather than drawing a shell it may not see", async () => {
    h.listOpportunities.mockRejectedValue(new OpportunityDomainError("nope", "forbidden"));
    await expect(render()).rejects.toThrow("notFound()");
    expect(h.notFound).toHaveBeenCalled();
  });

  it("renders nothing at all when there is no session, rather than a half page", async () => {
    h.requireSession.mockRejectedValue(new h.AuthError("no session"));
    const element = await OpportunitiesPage({ searchParams: Promise.resolve({}) });
    expect(element).toBeNull();
  });
});
