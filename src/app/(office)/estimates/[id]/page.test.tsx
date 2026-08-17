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
vi.mock("@/modules/estimate", () => ({ getWithLines: h.getWithLines, isAiDraftStale: () => false }));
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
  submitForReviewAction: async () => {},
  updateLineAction: async () => {},
  updateLineDetailAction: async () => {},
}));
vi.mock("../../proposals/actions", () => ({ createProposalFromEstimateAction: async () => {} }));

const { default: EstimatePage } = await import("./page");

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
});
