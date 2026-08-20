import type { ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ProposalBuilderData } from "@/modules/proposal";

/**
 * THE PROPOSAL BUILDER'S LINE x TIER MATRIX, RENDERED.
 *
 * The matrix is six checkboxes per line, and what they decide is what a
 * homeowner is quoted — i.e. what the contract is worth — on a one-way-door
 * send with no undo. Until this file nothing imported the page at all, which
 * is the same gap that let two surfaces print bare cost through 164 green
 * tests one group earlier.
 *
 * What it pins is the half of C1 the domain cannot: a tier may only contain
 * base-bid lines, and `validateOptionLines` refusing one on Save is not the
 * same as the matrix never offering it. A checkbox the domain will always
 * refuse is an interface whose only feedback is an error.
 */

const h = vi.hoisted(() => ({
  requireSession: vi.fn(),
  getProposalBuilderData: vi.fn(),
  listProposalEvents: vi.fn(),
  getLatestPaymentStatusForProposal: vi.fn(),
  notFound: vi.fn(() => {
    throw new Error("notFound()");
  }),
}));

vi.mock("next/navigation", () => ({ notFound: h.notFound }));
vi.mock("next/link", () => ({
  default: ({ href, children }: { href: string; children: ReactNode }) => <a href={String(href)}>{children}</a>,
}));
vi.mock("@/lib/auth", () => ({
  AuthError: class AuthError extends Error {},
  requireSession: h.requireSession,
}));
vi.mock("@/lib/env", () => ({ hasIntegration: () => true }));
// The tier list is the REAL one — it decides how many columns the header
// spans and how many checkboxes each row draws, so a stub would be testing
// the stub.
vi.mock("@/modules/proposal", () => ({
  PROPOSAL_OPTION_TIERS: ["good", "better", "best"] as const,
  getProposalBuilderData: h.getProposalBuilderData,
  listProposalEvents: h.listProposalEvents,
}));
vi.mock("@/modules/payment/pay", () => ({ getLatestPaymentStatusForProposal: h.getLatestPaymentStatusForProposal }));
vi.mock("./actions", () => ({
  approveAndSendAction: async () => {},
  saveOptionsAction: async () => {},
}));
vi.mock("./activity", () => ({ ActivityFeed: () => null }));
vi.mock("./copy-link-button", () => ({ CopyLinkButton: () => null }));

const { default: ProposalPage } = await import("./page");

function visibleText(html: string): string {
  return html
    .replace(/<[^>]*>/g, " ")
    .replace(/&#x27;|&apos;|&#39;/g, "'")
    .replace(/&amp;/g, "&")
    .replace(/\s+/g, " ")
    .trim();
}

const BASE_LINE = {
  id: "line-standard",
  description: "Tear-off and re-roof",
  quantity: 20,
  unit: "sq",
  allocatedPriceCents: 100_000,
  lineType: "standard" as const,
  eligibleForOption: true,
};

const ALTERNATE_LINE = {
  id: "line-alternate",
  description: "Ridge vent upgrade",
  quantity: 10,
  unit: "ea",
  allocatedPriceCents: 50_000,
  lineType: "alternate" as const,
  eligibleForOption: false,
};

const DATA: ProposalBuilderData = {
  proposal: {
    id: "proposal-1",
    companyId: "company-1",
    createdAt: new Date("2026-08-01T00:00:00Z"),
    updatedAt: new Date("2026-08-01T00:00:00Z"),
    estimateId: "estimate-1",
    leadId: null,
    version: 1,
    supersededBy: null,
    status: "draft",
    shareToken: "token-1",
    expiresAt: null,
    sentAt: null,
    approvedBy: null,
    termsSnapshot: "Terms.",
    paymentSchedule: [{ label: "Due on completion", percentBps: 10_000 }],
    expiringSoonNotifiedAt: null,
  },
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
    status: "approved",
    taxRateBps: 0,
    draftStatus: "none",
    draftError: null,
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
  options: [
    {
      id: "option-good",
      tier: "good",
      title: "Good",
      description: null,
      includedLineIds: [BASE_LINE.id],
      upgradeLineIds: [],
      totalPriceCents: 100_000,
      selected: false,
    },
  ],
  lines: [BASE_LINE, ALTERNATE_LINE],
};

beforeEach(() => {
  vi.clearAllMocks();
  h.requireSession.mockResolvedValue({ userId: "user-1", companyId: "company-1", role: "owner_office" });
  h.getProposalBuilderData.mockResolvedValue(DATA);
  h.listProposalEvents.mockResolvedValue([]);
  h.getLatestPaymentStatusForProposal.mockResolvedValue(null);
});

async function render(searchParams: Record<string, string> = {}): Promise<string> {
  const element = await ProposalPage({
    params: Promise.resolve({ id: "proposal-1" }),
    searchParams: Promise.resolve(searchParams),
  });
  return renderToStaticMarkup(element);
}

describe("the proposal builder's line x tier matrix, rendered", () => {
  it("draws the six checkboxes for a base-bid line", async () => {
    const html = await render();

    for (const tier of ["good", "better", "best"]) {
      expect(html).toContain(`name="included-${tier}-${BASE_LINE.id}"`);
      expect(html).toContain(`name="upgrade-${tier}-${BASE_LINE.id}"`);
    }
    // The tier it is already in comes back checked.
    expect(html).toMatch(/name="included-good-line-standard"[^>]*checked/);
  });

  it("draws NONE for a line no tier may contain, and says why beside its price", async () => {
    const html = await render();

    for (const tier of ["good", "better", "best"]) {
      expect(html).not.toContain(`name="included-${tier}-${ALTERNATE_LINE.id}"`);
      expect(html).not.toContain(`name="upgrade-${tier}-${ALTERNATE_LINE.id}"`);
    }
    const text = visibleText(html);
    expect(text).toContain("Not offered in a proposal");
    // Still drawn, with its own price and its type: the line is on the
    // estimate and priced on the bid form, and dropping the row would answer
    // "where did my alternate go?" with nothing.
    expect(text).toContain("Ridge vent upgrade");
    expect(text).toContain("$500.00");
    expect(text).toContain("alternate");
  });

  it("prints the ALLOCATED price beside each line, which is what the tier is priced from", async () => {
    const text = visibleText(await render());

    expect(text).toContain("$1,000.00");
    expect(text).toContain("$500.00");
  });
});
