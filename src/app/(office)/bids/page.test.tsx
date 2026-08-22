/**
 * T070 — the bid packages list, RENDERED (the `renderToStaticMarkup`
 * convention — a page no test imports is invisible to every mutation aimed
 * at it).
 */
import type { ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { BidPackage } from "@/db/schema/bidding";

const h = vi.hoisted(() => ({
  requireSession: vi.fn(),
  listBidPackages: vi.fn(),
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
vi.mock("@/modules/bidding", async () => {
  const actual = await vi.importActual<typeof import("@/modules/bidding")>("@/modules/bidding");
  return { ...actual, listBidPackages: h.listBidPackages };
});
vi.mock("./actions", () => ({ createBidPackageAction: async () => {} }));

const { default: BidsPage } = await import("./page");
const { BidDomainError } = await import("@/modules/bidding");

function pkg(overrides: Partial<BidPackage>): BidPackage {
  return {
    id: "11111111-1111-4111-8111-111111111111",
    companyId: "company-1",
    createdAt: new Date("2026-08-01T00:00:00Z"),
    updatedAt: new Date("2026-08-01T00:00:00Z"),
    estimateId: null,
    leadId: null,
    opportunityId: null,
    generalContractorName: "Turner Construction",
    projectName: "Riverside parking structure",
    officialUrl: null,
    dueAt: new Date("2026-10-01T14:00:00.000Z"),
    status: "bidding",
    bidNoBidReason: null,
    submittedAt: null,
    submittedBy: null,
    outcome: null,
    outcomeRecordedAt: null,
    subcontractValueCents: null,
    subcontractExecutedOn: null,
    createdBy: "user-1",
    ...overrides,
  };
}

function visibleText(html: string): string {
  return html
    .replace(/<[^>]*>/g, " ")
    .replace(/&#x27;|&apos;|&#39;/g, "'")
    .replace(/&amp;/g, "&")
    .replace(/\s+/g, " ")
    .trim();
}

beforeEach(() => {
  vi.clearAllMocks();
  h.requireSession.mockResolvedValue({ userId: "user-1", companyId: "company-1", role: "owner_office" });
  h.listBidPackages.mockResolvedValue([]);
});

async function render(searchParams: Record<string, string> = {}): Promise<string> {
  const element = await BidsPage({ searchParams: Promise.resolve(searchParams) });
  return renderToStaticMarkup(element as never);
}

describe("the bid packages ledger", () => {
  it("prints each package as a ruled line: project, GC, state, deadline, subcontract", async () => {
    h.listBidPackages.mockResolvedValue([
      pkg({ status: "bidding" }),
      pkg({
        id: "22222222-2222-4222-8222-222222222222",
        projectName: "County annex reroof",
        generalContractorName: "Skanska",
        status: "awarded",
        submittedAt: new Date("2026-09-20T15:00:00Z"),
        submittedBy: "user-1",
        outcome: "awarded",
        outcomeRecordedAt: new Date("2026-09-25T15:00:00Z"),
        subcontractValueCents: 48_500_000,
        subcontractExecutedOn: "2026-11-20",
      }),
    ]);

    const html = await render();
    const text = visibleText(html);

    expect(text).toContain("Riverside parking structure");
    expect(text).toContain("Turner Construction");
    expect(text).toContain("County annex reroof");
    expect(text).toContain("Skanska");
    // An in-flight state is a written chip; a settled one is a stamp — and
    // the settled subcontract prints its transcribed value.
    expect(text).toContain("bidding");
    expect(text).toContain("awarded");
    expect(text).toContain("$485,000.00");
    // Each row links to its package.
    expect(html).toContain('href="/bids/11111111-1111-4111-8111-111111111111"');
  });

  it("prints the empty state as ruled blanks, and always offers the invitation form", async () => {
    const text = visibleText(await render());

    expect(text).toContain("No bid packages yet");
    expect(text).toContain("Record an invitation");
    expect(text).toContain("Bids due");
  });

  it("prints the error the actions redirected back with", async () => {
    const text = visibleText(await render({ error: "A bid package needs the general contractor's name." }));

    expect(text).toContain("Not saved");
    expect(text).toContain("general contractor's name");
  });

  it("folds the domain's role refusal into notFound — sales sees no bid surface, not a different error page", async () => {
    h.listBidPackages.mockRejectedValue(
      new BidDomainError("listBidPackages: assembling a bid package requires the owner/office or estimator role.", "forbidden"),
    );

    await expect(render()).rejects.toThrow("notFound()");
    expect(h.notFound).toHaveBeenCalled();
  });
});
