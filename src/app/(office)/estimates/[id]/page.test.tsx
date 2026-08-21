import type { ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { EstimateWithLines, EstimateLineWithAmounts } from "@/modules/estimate";
import type { LineConditionExplanation } from "@/modules/estimate/explain";

/**
 * T043a / T044 — THE BUILDER PAGE, RENDERED (review H3).
 *
 * The seam this closes is the browser half of "the movement is computed,
 * returned, and then quietly dropped on the way to the screen". The server
 * half is pinned twice over — `actions.redirect.test.ts` drives both actions
 * for real and asserts the query string, `cost-moved.test.ts` drives the pure
 * pair in both directions — and the panel's arithmetic survives every mutation
 * aimed at it. But nothing imported this page, so all three of these survived
 * `tsc`, `eslint` and 1662 tests:
 *
 *   - `parseMovedCents(costMovedFrom)` -> `parseMovedCents(undefined)`, after
 *     which the notice can never appear;
 *   - deleting the `<CostMovedNotice>` block outright;
 *   - `explanation={undefined}` on `<LineDetail>`, after which every line on
 *     every estimate reads "No pricing record for this line".
 *
 * The page is an async server component, so it is awaited into an element and
 * rendered with `renderToStaticMarkup` — the same mechanism
 * `sign-panel.test.tsx` and `lead-form-client.test.tsx` use. Everything it
 * READS is stubbed; everything it DRAWS is the shipped code.
 */

const h = vi.hoisted(() => ({
  requireSession: vi.fn(),
  getWithLines: vi.fn(),
  getConditionExplanations: vi.fn(),
  getProposalReadiness: vi.fn(),
  listAssemblies: vi.fn(),
  withCompany: vi.fn(),
  notFound: vi.fn(() => {
    throw new Error("notFound()");
  }),
}));

vi.mock("next/navigation", () => ({ notFound: h.notFound }));
vi.mock("next/link", () => ({
  default: ({ href, children }: { href: string; children: ReactNode }) => <a href={String(href)}>{children}</a>,
}));
vi.mock("@/db", () => ({ withCompany: h.withCompany }));
vi.mock("@/lib/auth", () => ({
  AuthError: class AuthError extends Error {},
  requireSession: h.requireSession,
}));
vi.mock("@/lib/env", () => ({ hasIntegration: () => true }));
// `isAccessible` is the domain's own visibility predicate, which the page now
// CALLS rather than restating (T068: the hand-written copy said it "matches
// isAccessible" and stopped being true the day the estimator role was added).
// Stubbed to true here because these cases are about what the page DRAWS; the
// predicate itself is driven for real, with all three roles, in
// src/lib/auth.roles.test.ts.
vi.mock("@/modules/estimate", () => ({
  getWithLines: h.getWithLines,
  isAiDraftStale: () => false,
  isAccessible: () => true,
}));
vi.mock("@/modules/estimate/dispositions", () => ({ getProposalReadiness: h.getProposalReadiness }));
vi.mock("@/modules/estimate/explain", () => ({ getConditionExplanations: h.getConditionExplanations }));
vi.mock("@/modules/pricebook", () => ({ listAssemblies: h.listAssemblies }));
// Server actions: their import graph reaches the job queue and the AI client,
// and what they do is pinned in `actions.redirect.test.ts`. Here they only
// need to be functions a `<form action=…>` will accept.
vi.mock("./actions", () => ({
  addLineAction: async () => {},
  approveAction: async () => {},
  deleteLineAction: async () => {},
  insertAssemblyAction: async () => {},
  newRevisionAction: async () => {},
  requestAiDraftAction: async () => {},
  setEstimatePricingAction: async () => {},
  setPricingModeAction: async () => {},
  submitForReviewAction: async () => {},
  updateLineAction: async () => {},
  updateLineDetailAction: async () => {},
}));
vi.mock("../../proposals/actions", () => ({ createProposalFromEstimateAction: async () => {} }));

const { default: EstimatePage } = await import("./page");

/** The ledger — the page's one `<table>`, isolated from the drawers and the tape below it. */
function linesTable(html: string): string {
  const start = html.indexOf("<table");
  const end = html.indexOf("</table>", start);
  if (start < 0 || end < 0) throw new Error("the builder page rendered no lines table");
  return html.slice(start, end);
}

function visibleText(html: string): string {
  return html
    .replace(/<[^>]*>/g, " ")
    .replace(/&#x27;|&apos;|&#39;/g, "'")
    .replace(/&amp;/g, "&")
    .replace(/\s+/g, " ")
    .trim();
}

/** A 20-square labour line at $90.00 a square, priced from $80.00 by one +12.5% band. */
const LINE: EstimateLineWithAmounts = {
  id: "line-1",
  companyId: "company-1",
  createdAt: new Date("2026-08-01T00:00:00Z"),
  updatedAt: new Date("2026-08-01T00:00:00Z"),
  estimateId: "estimate-1",
  position: 1,
  description: "Install Labor",
  quantity: 20,
  unit: "sq",
  unitCostCents: 9000,
  markupBps: 0,
  materialCostCents: 0,
  laborCostCents: 9000,
  equipmentCostCents: 0,
  subCostCents: 0,
  otherCostCents: 0,
  costUnclassified: false,
  baseQuantity: 20,
  wasteBps: 0,
  laborHours: 0,
  lineType: "standard",
  taxable: true,
  priceBookItemId: "item-1",
  confidence: null,
  source: "price_book:item-1",
  reviewState: "accepted",
  aiEventId: null,
  updatedBy: "user-1",
  costCents: 180_000,
  customerPriceCents: 180_000,
  // Equal to `customerPriceCents` under `line_markup` -- see
  // `EstimateLineWithAmounts`. The two only differ under `cost_plus`.
  allocatedPriceCents: 180_000,
};

const EXPLANATION: LineConditionExplanation = {
  estimateLineId: "line-1",
  adjustedLineCostCents: 180_000,
  baseLineCostCents: 160_000,
  applied: [
    {
      code: "HIGH_2STORY",
      name: "Two storeys or more",
      reason: "the number of stories is 2, which is at least 2",
      target: "labor",
      factorBps: 1250,
      applyOrder: 20,
      basisCents: 8000,
      deltaCents: 1000,
      lineDeltaCents: 20_000,
      source: "auto",
      baselineLabeled: false,
    },
  ],
  unapplied: [],
  costUnclassified: false,
};

const WITH_LINES: EstimateWithLines = {
  estimate: {
    id: "estimate-1",
    companyId: "company-1",
    createdAt: new Date("2026-08-01T00:00:00Z"),
    updatedAt: new Date("2026-08-01T00:00:00Z"),
    propertyId: "property-1",
    leadId: null,
    createdBy: "user-1",
    jobType: "replacement",
    measurementReportId: "report-1",
    revision: 1,
    status: "draft",
    taxRateBps: 0,
    draftStatus: "none",
    draftError: null,
    // Migration 0050's neutral pricing row, spelled out because the fixture
    // is a whole `estimate` row: `line_markup` + no overhead + no
    // contingency + no profit is what every existing estimate carries, and
    // it prices exactly as it did before feature 002 (FR-038b).
    pricingMode: "line_markup",
    overheadMethod: "none",
    overheadRateCentsPerHour: 0,
    overheadBps: 0,
    profitMethod: "markup",
    profitBps: 0,
    contingencyBps: 0,
    taxBasis: "full_subtotal",
    deletedAt: null,
  },
  lines: [LINE],
  totals: {
    subtotalCents: 180_000,
    taxBaseCents: 180_000,
    taxCents: 0,
    totalCents: 180_000,
    totalCostCents: 180_000,
    totalLaborCostCents: 180_000,
    totalLaborHours: 0,
    grossProfitCents: 0,
    marginBps: 0,
    // Zero under `line_markup`, always: the margin lives on the lines and
    // contracts/api.md §1 step 18 says the estimate-level three are 0 there.
    contingencyCents: 0,
    overheadCents: 0,
    burdenedCostCents: 180_000,
    profitCents: 0,
    alternateTotalCents: 0,
    optionalTotalCents: 0,
    unitPriceTotalCents: 0,
    linePriceCents: [180_000],
    lineCount: 1,
  },
};

/** Everything the page reads, primed. One render consumes exactly one set. */
function primeReads(): void {
  vi.clearAllMocks();
  h.requireSession.mockResolvedValue({ userId: "user-1", companyId: "company-1", role: "owner_office" });
  h.getWithLines.mockResolvedValue(WITH_LINES);
  h.getConditionExplanations.mockResolvedValue(new Map([[LINE.id, EXPLANATION]]));
  h.getProposalReadiness.mockResolvedValue(null);
  h.listAssemblies.mockResolvedValue([]);
  // The page's four scoped reads, in the order its `Promise.all` builds them:
  // the property, the company's tax rate, the line authors, the live
  // condition count.
  h.withCompany
    .mockResolvedValueOnce({ addressLine1: "1 Steep Ln", city: "Austin", state: "TX" })
    .mockResolvedValueOnce({ taxRateBps: 825 })
    .mockResolvedValueOnce([{ id: "user-1", name: "Owner" }])
    .mockResolvedValueOnce(1);
}

beforeEach(primeReads);

async function render(searchParams: Record<string, string> = {}): Promise<string> {
  const element = await EstimatePage({
    params: Promise.resolve({ id: "estimate-1" }),
    searchParams: Promise.resolve(searchParams),
  });
  return renderToStaticMarkup(element);
}

describe("the estimate builder, rendered", () => {
  it("prints the moved-cost notice when the redirect carried the two figures", async () => {
    const text = visibleText(
      await render({ costMovedLineId: "line-1", costMovedFrom: "8000", costMovedTo: "9000" }),
    );

    expect(text).toContain("The catalog price moved under this line");
    // The LINE is named — the notice looks the row up by the id in the query
    // string, which is the half a bare "a line changed" banner would lose.
    expect(text).toContain("Install Labor");
    expect(text).toContain("$80.00");
    expect(text).toContain("$90.00");
    expect(text).toContain("up $10.00");
  });

  it("prints no such notice when the redirect carried nothing", async () => {
    const text = visibleText(await render());

    expect(text).not.toContain("The catalog price moved under this line");
  });

  it("prints no such notice when only one of the two figures survives the query string", async () => {
    // Both or neither. One figure alone would print "$80.00 moved to $0.00".
    const text = visibleText(await render({ costMovedLineId: "line-1", costMovedFrom: "8000" }));

    expect(text).not.toContain("The catalog price moved under this line");
  });

  it("prints no such notice for a figure that is not whole non-negative cents", async () => {
    for (const [from, to] of [
      ["oops", "9000"],
      ["8000", "-1"],
      ["8000", "90.5"],
      ["", "9000"],
    ]) {
      primeReads();
      const text = visibleText(await render({ costMovedLineId: "line-1", costMovedFrom: from, costMovedTo: to }));
      expect(text, `?costMovedFrom=${from}&costMovedTo=${to} must not print a notice`).not.toContain(
        "The catalog price moved under this line",
      );
    }
  });

  it("hands each line its own explanation, so the panel says why the number is what it is", async () => {
    const text = visibleText(await render());

    expect(text).toContain("Why these numbers");
    // The panel's own content, which only appears if the page passed the
    // explanation down: the condition, its pricing-time reason, and the cents
    // it added to THIS line.
    expect(text).toContain("Two storeys or more");
    expect(text).toContain("the number of stories is 2");
    expect(text).toContain("+$200.00");
    expect(text).toContain("$1,600.00");
    // And never the sentence a line with no explanation gets.
    expect(text).not.toContain("No pricing record for this line");
  });

  it("says a line has no pricing record only when the read genuinely returned none", async () => {
    h.getConditionExplanations.mockResolvedValue(new Map());

    const text = visibleText(await render());

    expect(text).toContain("No pricing record for this line");
    expect(text).not.toContain("Two storeys or more");
  });

  /**
   * H1 — THE PRICE COLUMN ADDS UP TO THE SUBTOTAL PRINTED BESIDE IT (SC-004).
   *
   * Under `cost_plus` a line's own `customerPriceCents` is BARE COST: the
   * line's markup is zero and the margin is recovered at the estimate,
   * reaching the line only as its share of the allocated subtotal
   * (contracts/api.md §1 step 18). Printing that field gave a Price column
   * adding to $1,500.00 beside a Subtotal of $1,980.00 on this same screen.
   * Both fields are on the row and either renders green, which is why this
   * case exists.
   */
  it("prints each line's ALLOCATED price, so the Price column adds up to the Subtotal on a cost-plus estimate", async () => {
    h.getWithLines.mockResolvedValue(COST_PLUS);
    h.getConditionExplanations.mockResolvedValue(new Map());

    const html = await render();
    const ledger = visibleText(linesTable(html));

    // The fixture, checked against itself first — the claim is an equality,
    // not two strings.
    expect(COST_PLUS.lines.reduce((sum, line) => sum + line.allocatedPriceCents, 0)).toBe(COST_PLUS.totals.subtotalCents);
    expect(ledger).toContain("$1,320.00");
    expect(ledger).toContain("$660.00");
    // ...and the ledger never carries the bare-cost figures, which is what
    // its Price column used to print. Asserted over the LINES TABLE rather
    // than the whole page: the drawer below it prints each line's COST under
    // its own name ($1,000.00 / $500.00 here), which is a different figure
    // legitimately on the same screen.
    expect(ledger).not.toContain("$1,000.00");
    expect(ledger).not.toContain("$500.00");
    // And the number the column adds up to is printed beside it.
    expect(visibleText(html)).toContain("Subtotal $1,980.00");
  });

  /**
   * M3 — WHERE THE MONEY WENT WHEN A LINE LEFT THE BASE BID.
   *
   * An `alternate` is priced as its own small bid and added to no total, so
   * setting a line to one drops the Subtotal by its price. Until this block
   * the ticket said nothing at all about that: the row kept printing a price
   * and the Subtotal simply fell.
   */
  it("prints the out-of-base rollups beside the totals, and marks the line that left the base bid", async () => {
    h.getWithLines.mockResolvedValue(WITH_AN_ALTERNATE);
    h.getConditionExplanations.mockResolvedValue(new Map());

    const html = await render();
    const text = visibleText(html);

    expect(text).toContain("Not in this total");
    expect(text).toContain("Alternates $500.00");
    // The ledger row itself says which kind of line it is, so both halves of
    // the sentence are on the same screen: this line is an alternate, and the
    // alternates add up over there.
    expect(visibleText(linesTable(html))).toContain("alternate");
    // The base bid is what the Subtotal reports, and the alternate is not in
    // it: $1,000.00 of base work, $500.00 of alternate, no total holding both.
    expect(text).toContain("Subtotal $1,000.00");
    expect(text).not.toContain("$1,500.00");
  });

  it("prints no such block on an ordinary estimate, which carries none of the three", async () => {
    const text = visibleText(await render());

    expect(text).not.toContain("Not in this total");
    expect(text).not.toContain("Alternates");
  });

  /**
   * T077 — the pricing controls, and the two labelling rules they carry.
   *
   * `marginBps` is GROSS margin: under cost-plus it includes the overhead
   * recovery, so it is LARGER than the configured profit rate (T120 — two of
   * group F's own tests asserted the wrong thing before the arithmetic was
   * derived). The tape must say "Gross margin", the word "Profit" is
   * reserved for the configured rate, and the sheet itself says why.
   */
  it("prints the cost-plus buildup with its own figures, and the margin as GROSS margin — never as profit", async () => {
    h.getWithLines.mockResolvedValue(COST_PLUS);
    h.getConditionExplanations.mockResolvedValue(new Map());

    const text = visibleText(await render());

    // The buildup, each figure the engine's own: 150000 direct, 10% overhead
    // of cost = 15000, burdened 165000, 20% markup profit = 33000.
    expect(text).toContain("Pricing");
    expect(text).toContain("Direct cost $1,500.00");
    expect(text).toContain("Overhead (10.00% of cost) $150.00");
    expect(text).toContain("Burdened cost $1,650.00");
    expect(text).toContain("Profit (markup on cost, 20.00%) $330.00");
    // The buildup's rows pinned as ONE ORDERED RUN, ending at the Subtotal.
    // Review mutation RV10 deleted the Subtotal row — the number the rows
    // above it exist to arrive at — and stayed green, because the tape
    // elsewhere on the page prints the same figure and a bare toContain
    // cannot tell the two apart (G2 review, L7). A deleted or reordered row
    // breaks the run.
    expect(text).toMatch(
      /Direct cost \$1,500\.00 Contingency \(0\.00%\) \$0\.00 Overhead \(10\.00% of cost\) \$150\.00 Burdened cost \$1,650\.00 Profit \(markup on cost, 20\.00%\) \$330\.00 Subtotal \$1,980\.00 Tax basis full subtotal/,
    );
    // The tape's decomposition is labelled GROSS margin (2424 bps), with the
    // warning sentence on the sheet.
    expect(text).toContain("Gross margin 24.2%");
    expect(text).toContain("It is not the profit rate.");
    expect(text).not.toContain("Margin 24.2%");
  });

  it("draws no markup blank under cost-plus — the column is a dash, and the add-line form has no markup field", async () => {
    h.getWithLines.mockResolvedValue(COST_PLUS);
    h.getConditionExplanations.mockResolvedValue(new Map());

    const html = await render();

    // A blank that invites a number the domain will refuse is a trap, not a
    // control: no markup input anywhere on the page.
    expect(html).not.toContain('name="markupPercent"');
    expect(html).toContain("no per-line markup under cost-plus pricing");
  });

  it("offers per-line pricing its markup blanks and only the tax basis of the estimate-level controls", async () => {
    const html = await render();
    const text = visibleText(html);

    expect(html).toContain('name="markupPercent"');
    expect(text).toContain("per-line markup");
    expect(text).toContain("Tax basis full subtotal");
    // No cost-plus buildup on a line-markup estimate: those figures are 0 by
    // contract and printing them would be noise claiming meaning.
    expect(text).not.toContain("Burdened cost");
    expect(text).toContain("Switch to cost-plus pricing");
  });
});

/**
 * A cost-plus estimate, hand-derived (contracts/api.md §1 steps 12-18):
 *
 *   12 direct      100 000 + 50 000                = 150 000
 *   14 contingency 0 bps                           =       0
 *   15 overhead    percent_of_cost 1000 bps of 150 000
 *                                                  =  15 000
 *   16 burdened    150 000 + 0 + 15 000            = 165 000
 *   17 profit      markup 2000 bps of 165 000      =  33 000
 *      subtotal    165 000 + 33 000                = 198 000
 *   18 allocation  198 000 x 100 000/150 000       = 132 000
 *                  198 000 x  50 000/150 000       =  66 000
 *   22 gross       198 000 - 150 000               =  48 000
 *      margin_bps  round(48 000 x 10000/198 000)   =    2424
 */
const COST_PLUS: EstimateWithLines = {
  estimate: {
    ...WITH_LINES.estimate,
    pricingMode: "cost_plus",
    overheadMethod: "percent_of_cost",
    overheadBps: 1000,
    profitMethod: "markup",
    profitBps: 2000,
  },
  lines: [
    { ...LINE, id: "line-1", description: "Tear-off", quantity: 10, unitCostCents: 10_000, materialCostCents: 0, laborCostCents: 10_000, costCents: 100_000, customerPriceCents: 100_000, allocatedPriceCents: 132_000 },
    { ...LINE, id: "line-2", position: 2, description: "Ridge cap", quantity: 5, unitCostCents: 10_000, materialCostCents: 10_000, laborCostCents: 0, costCents: 50_000, customerPriceCents: 50_000, allocatedPriceCents: 66_000 },
  ],
  totals: {
    ...WITH_LINES.totals,
    subtotalCents: 198_000,
    taxBaseCents: 198_000,
    taxCents: 0,
    totalCents: 198_000,
    totalCostCents: 150_000,
    totalLaborCostCents: 100_000,
    grossProfitCents: 48_000,
    marginBps: 2424,
    overheadCents: 15_000,
    burdenedCostCents: 165_000,
    profitCents: 33_000,
    linePriceCents: [132_000, 66_000],
    lineCount: 2,
  },
};

/**
 * The shipped `line_markup` mode, with one line moved out of the base bid:
 * $1,000.00 of standard work in the Subtotal and a $500.00 alternate in no
 * total at all.
 */
const WITH_AN_ALTERNATE: EstimateWithLines = {
  estimate: WITH_LINES.estimate,
  lines: [
    { ...LINE, id: "line-1", description: "Tear-off", quantity: 10, unitCostCents: 10_000, materialCostCents: 0, laborCostCents: 10_000, costCents: 100_000, customerPriceCents: 100_000, allocatedPriceCents: 100_000 },
    { ...LINE, id: "line-2", position: 2, description: "Ridge vent upgrade", lineType: "alternate", quantity: 10, unitCostCents: 5_000, materialCostCents: 5_000, laborCostCents: 0, costCents: 50_000, customerPriceCents: 50_000, allocatedPriceCents: 50_000 },
  ],
  totals: {
    ...WITH_LINES.totals,
    subtotalCents: 100_000,
    taxBaseCents: 100_000,
    totalCents: 100_000,
    totalCostCents: 100_000,
    totalLaborCostCents: 100_000,
    burdenedCostCents: 100_000,
    alternateTotalCents: 50_000,
    linePriceCents: [100_000, 50_000],
    lineCount: 2,
  },
};
