/**
 * T072 — the print-ready bid document view, RENDERED (`renderToStaticMarkup`,
 * the convention `estimates/[id]/page.test.tsx` set — a page no test imports
 * is invisible to every mutation aimed at it, which has been a finding on
 * this feature twice).
 *
 * THE LOAD-BEARING ASSERTION IS THE ORDER. contracts/api.md section 3's
 * section order is normative, and this is the surface a general contractor
 * actually reads — so the order is asserted on the RENDERED PAGE, as
 * ascending positions of the section headings, written from the contract.
 */
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { BidDocument } from "@/modules/bidding/render";

const h = vi.hoisted(() => ({
  requireSession: vi.fn(),
  renderBidDocument: vi.fn(),
  notFound: vi.fn(() => {
    throw new Error("notFound()");
  }),
}));

vi.mock("next/navigation", () => ({ notFound: h.notFound }));
vi.mock("@/lib/auth", () => ({
  AuthError: class AuthError extends Error {},
  requireSession: h.requireSession,
}));
vi.mock("@/lib/env", () => ({ hasIntegration: () => true }));
vi.mock("@/modules/bidding", async () => {
  const actual = await vi.importActual<typeof import("@/modules/bidding")>("@/modules/bidding");
  return actual;
});
vi.mock("@/modules/bidding/render", async () => {
  const actual = await vi.importActual<typeof import("@/modules/bidding/render")>("@/modules/bidding/render");
  return { ...actual, renderBidDocument: h.renderBidDocument };
});

const { default: BidPrintPage } = await import("./page");
const { BidDomainError } = await import("@/modules/bidding");
const { bidDocumentHtml, formatBidDeadline } = await import("@/modules/bidding/document-html");

/** A document exercising every section — the same shape render.test.ts derives from the contract. */
export const PRINT_DOCUMENT: BidDocument = {
  letterhead: { companyName: "Summit Roofing Co" },
  identification: {
    projectName: "Riverside parking structure",
    generalContractorName: "Turner Construction",
    officialUrl: "https://plans.example/inv/77",
    dueAt: "2026-10-01T14:00:00.000Z",
  },
  baseBid: {
    lines: [
      { description: "Tear-off and install", quantity: 10, unit: "sq", priceCents: 132_000, lineType: "standard" },
      { description: "Flashing allowance", quantity: 1, unit: "ea", priceCents: 66_000, lineType: "allowance" },
      { description: "Crane from the north lot", quantity: 1, unit: "ea", priceCents: null, lineType: "note" },
    ],
    subtotalCents: 198_000,
    taxCents: 19_800,
    totalCents: 217_800,
  },
  alternates: [
    { description: "Standing-seam upgrade", quantity: 5, unit: "sq", priceCents: 66_000, direction: "add" },
  ],
  optionalItems: [
    { description: "Walkway pads", quantity: 2, unit: "ea", priceCents: 66_000, lineType: "optional" },
  ],
  unitPriceSchedule: {
    lines: [
      { description: "Deck replacement", unit: "lf", rateCents: 1_320, assumedQuantity: 17, extendedCents: 22_440 },
    ],
    billsAtActual:
      "Unit-price work is billed at the actual quantity measured in the field, at the rate quoted; the extended amounts shown assume the estimated quantities and are not part of the base bid.",
  },
  allowances: [{ description: "Flashing allowance", capCents: 66_000 }],
  scope: {
    inclusions: ["All field membrane and insulation."],
    exclusions: ["Structural deck repair beyond 17 lf."],
    clarifications: [],
    assumptions: ["Existing drains are serviceable."],
  },
  addendaAcknowledged: [{ number: "2A", issuedOn: "2026-09-01" }],
  validity: { statedDays: null },
  execution: { subcontractorName: "Summit Roofing Co" },
};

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
  h.renderBidDocument.mockResolvedValue({ document: PRINT_DOCUMENT, documentHash: "sha256:print" });
});

async function render(): Promise<string> {
  const element = await BidPrintPage({ params: Promise.resolve({ id: "bid-1" }) });
  return renderToStaticMarkup(element as never);
}

describe("the print-ready bid document", () => {
  it("renders the sections in exactly the contract's order", async () => {
    const text = visibleText(await render());

    // Written from contracts/api.md section 3 — letterhead; identification;
    // base bid; alternates; (optional items, the recorded addition);
    // unit-price schedule; allowances; scope; addenda; validity; signature.
    const order = [
      "Summit Roofing Co",
      "Project",
      "Base bid",
      "Alternates",
      "Optional items",
      "Unit-price schedule",
      "Allowances",
      "Scope of work",
      "Addenda acknowledged",
      "Validity",
      "Signature",
    ];
    const positions = order.map((heading) => text.indexOf(heading));
    for (const [index, position] of positions.entries()) {
      expect(position, `"${order[index]}" must appear on the document`).toBeGreaterThanOrEqual(0);
    }
    for (let i = 1; i < positions.length; i++) {
      expect(
        positions[i]!,
        `"${order[i]}" must come after "${order[i - 1]}" — the section order is normative`,
      ).toBeGreaterThan(positions[i - 1]!);
    }
  });

  it("prints the priced content: allocated figures, the add direction, the rate with its bills-at-actual statement, and the allowance cap", async () => {
    const text = visibleText(await render());

    expect(text).toContain("$1,320.00");
    expect(text).toContain("Base bid total $2,178.00");
    expect(text).toContain("ADD");
    expect(text).toContain("$13.20 / lf");
    expect(text).toContain("billed at the actual quantity");
    expect(text).toContain("capped at $660.00");
    expect(text).toContain("Addendum 2A, issued 2026-09-01");
    // The note line carries no money at all.
    expect(text).toContain("Crane from the north lot");
  });

  it("renders the signature block as the SUBCONTRACTOR's own ruled blanks — no e-signature request, no share link, no payment affordance (FR-029a)", async () => {
    const html = await render();
    const text = visibleText(html);

    expect(text).toContain("Submitted by Summit Roofing Co");
    expect(text).toContain("Authorized signature");
    // The three forbidden affordances, checked as rendered artifacts: no
    // link but the solicitation's own URL, no token, no payment word.
    expect(html).not.toMatch(/share[_-]?token|\/share\//i);
    expect(text).not.toMatch(/\b(deposit|payment|pay now|checkout)\b/i);
    expect(html).not.toContain("docusign");
  });

  it("prints the deadline as the SAME zone-labelled string the downloaded/emailed artifact carries — one formatter, one clock (G2 review, M1)", async () => {
    // Forced to the review's repro zone: on a UTC machine the print view's
    // old server-local render and the artifact's old UTC render COINCIDED
    // by accident, which is exactly the coincidence this test exists to
    // remove. `formatBidDeadline` constructs its formatter per call, so the
    // flip is honoured; restored in `finally` so nothing leaks to the next
    // test. 2026-10-01T14:00Z in America/Chicago is 9:00 AM CDT — the
    // review's reproduction had the page saying 9:00 AM while the artifact
    // in the GC's inbox said 2:00 PM UTC, same package, same hash.
    const originalTz = process.env.TZ;
    try {
      process.env.TZ = "America/Chicago";
      const pageText = visibleText(await render());
      const artifactText = visibleText(bidDocumentHtml(PRINT_DOCUMENT));

      // "Bids due <date>, <time> <zone>" — the zone token is part of the
      // match, so an unlabelled clock time fails here, not just a diverging
      // one.
      const dueRow = /Bids due (.*?[AP]M \S+)/;
      const onPage = dueRow.exec(pageText)?.[1];
      const onArtifact = dueRow.exec(artifactText)?.[1];
      expect(onPage, "the print view must label the deadline's zone").toBeTruthy();
      expect(onArtifact, "the artifact must label the deadline's zone").toBeTruthy();
      expect(onPage).toBe(onArtifact);
      expect(onPage).toBe(visibleText(formatBidDeadline(PRINT_DOCUMENT.identification.dueAt)));
      expect(onPage).toBe("Oct 1, 2026, 9:00 AM CDT");
    } finally {
      if (originalTz === undefined) {
        delete process.env.TZ;
      } else {
        process.env.TZ = originalTz;
      }
    }
  });

  it("says plainly when there is nothing to print yet, instead of a bare 404", async () => {
    h.renderBidDocument.mockRejectedValue(
      new BidDomainError("Bid package bid-1 has no estimate attached — attach an approved estimate first.", "not_ready"),
    );

    const text = visibleText(await render());

    expect(text).toContain("Nothing to print yet");
    expect(text).toContain("no estimate attached");
  });
});
