import type { ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { EstimateWithLines, EstimateLineWithAmounts } from "@/modules/estimate";

/**
 * T043b — THE AI REVIEW SCREEN, RENDERED (review H3).
 *
 * This is the screen where a quantity is likeliest to be nudged: "Change it"
 * re-prices the line from the price book, so an edit that only meant to move a
 * quantity can pick up a catalog price that changed since the draft landed.
 * `editLine` threads the movement through for exactly this reason and
 * `actions.redirect.test.ts` proves it reaches the query string — and then
 * nothing at all proved this page did anything with it. Pointing
 * `parseMovedCents(costMovedFrom)` at `undefined`, or deleting the
 * `<CostMovedNotice>` block, left the whole gate green.
 */

const h = vi.hoisted(() => ({
  requireSession: vi.fn(),
  getWithLines: vi.fn(),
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
vi.mock("@/integrations/r2", () => ({ presignMediaUrl: async () => null }));
vi.mock("@/modules/estimate", () => ({ getWithLines: h.getWithLines }));
vi.mock("@/modules/measurement", () => ({ getMeasurementReport: async () => null }));
vi.mock("@/modules/measurement/photos", () => ({ listPropertyPhotos: async () => [] }));
vi.mock("./actions", () => ({
  acceptAllHighConfidenceAction: async () => {},
  acceptLineAction: async () => {},
  editLineAction: async () => {},
  rejectLineAction: async () => {},
}));
// A client component that polls; it has nothing to do with the notice and it
// never mounts on a `ready` draft anyway.
vi.mock("./draft-status-poller", () => ({ DraftStatusPoller: () => null }));

const { default: EstimateReviewPage } = await import("./page");

function visibleText(html: string): string {
  return html
    .replace(/<[^>]*>/g, " ")
    .replace(/&#x27;|&apos;|&#39;/g, "'")
    .replace(/&amp;/g, "&")
    .replace(/\s+/g, " ")
    .trim();
}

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
  confidence: "high",
  source: "price_book:item-1",
  reviewState: "unreviewed",
  // No linked AI event, so the page's rationale lookup returns early rather
  // than issuing a query — the notice is what is under test here.
  aiEventId: null,
  updatedBy: "user-1",
  costCents: 180_000,
  customerPriceCents: 180_000,
  // Equal to `customerPriceCents` under `line_markup` -- see
  // `EstimateLineWithAmounts`. The two only differ under `cost_plus`.
  allocatedPriceCents: 180_000,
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
    measurementReportId: null,
    revision: 1,
    status: "draft",
    taxRateBps: 0,
    draftStatus: "ready",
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

beforeEach(() => {
  vi.clearAllMocks();
  h.requireSession.mockResolvedValue({ userId: "user-1", companyId: "company-1", role: "owner_office" });
  h.getWithLines.mockResolvedValue(WITH_LINES);
});

async function render(searchParams: Record<string, string> = {}): Promise<string> {
  const element = await EstimateReviewPage({
    params: Promise.resolve({ id: "estimate-1" }),
    searchParams: Promise.resolve(searchParams),
  });
  return renderToStaticMarkup(element);
}

describe("the AI draft review screen, rendered", () => {
  it("prints the moved-cost notice when `editLine` carried the two figures across the redirect", async () => {
    const text = visibleText(await render({ costMovedLineId: "line-1", costMovedFrom: "8000", costMovedTo: "9000" }));

    expect(text).toContain("The catalog price moved under this line");
    expect(text).toContain("Install Labor");
    expect(text).toContain("$80.00");
    expect(text).toContain("$90.00");
    expect(text).toContain("up $10.00");
  });

  it("prints no such notice on an ordinary visit", async () => {
    const text = visibleText(await render());

    // The screen still renders — this is the absence of the notice, not the
    // absence of the page.
    expect(text).toContain("AI draft review");
    expect(text).not.toContain("The catalog price moved under this line");
  });

  it("prints no such notice for a figure that is not whole non-negative cents", async () => {
    for (const [from, to] of [
      ["oops", "9000"],
      ["8000", "-1"],
      ["8000", "90.5"],
      [" ", "9000"],
    ]) {
      const text = visibleText(await render({ costMovedLineId: "line-1", costMovedFrom: from, costMovedTo: to }));
      expect(text, `?costMovedFrom=${from}&costMovedTo=${to} must not print a notice`).not.toContain(
        "The catalog price moved under this line",
      );
    }
  });
});
