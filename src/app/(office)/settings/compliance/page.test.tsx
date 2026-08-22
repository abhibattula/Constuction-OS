/**
 * T097 — the compliance settings sheet, RENDERED.
 *
 * A page no test imports is invisible to every mutation aimed at it, so the
 * `renderToStaticMarkup` convention applies here as everywhere else. What is
 * under test is the thing this group exists to make visible: migration 0056
 * is the moment `submitBid` starts giving a real answer, and a submission
 * that silently starts refusing for a reason nobody surfaced is the worst way
 * for a contractor to learn that. So the page must say, in one place, WHAT IS
 * DESIGNATED and WHAT IS ON FILE AGAINST IT — and it must say so loudly when
 * the two do not line up.
 *
 * The pencil and stamp grammar is asserted too (DESIGN.md): a document
 * recorded without its file is a blank somebody has not filled in, not an
 * error; a lapsed one is a settled bad fact, which is what a stamp is for.
 */
import type { ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ComplianceDocumentView, ComplianceRequirementStatus } from "@/modules/compliance";

const h = vi.hoisted(() => {
  class AuthError extends Error {}
  return {
    AuthError,
    requireRole: vi.fn(),
    getComplianceRequirementStatus: vi.fn(),
    listComplianceDocuments: vi.fn(),
    listSupersededComplianceDocuments: vi.fn(),
  };
});

vi.mock("next/link", () => ({
  default: ({ href, children }: { href: string; children: ReactNode }) => <a href={String(href)}>{children}</a>,
}));
vi.mock("@/lib/auth", () => ({ AuthError: h.AuthError, requireRole: h.requireRole }));
vi.mock("@/lib/env", () => ({ hasIntegration: () => true }));
vi.mock("@/modules/compliance", () => ({
  getComplianceRequirementStatus: h.getComplianceRequirementStatus,
  listComplianceDocuments: h.listComplianceDocuments,
  listSupersededComplianceDocuments: h.listSupersededComplianceDocuments,
}));
vi.mock("./actions", () => ({
  deleteComplianceDocumentAction: async () => {},
  fileComplianceDocumentAction: async () => {},
  setBidRequiredDocumentKindsAction: async () => {},
  supersedeComplianceDocumentAction: async () => {},
  updateComplianceDocumentAction: async () => {},
}));

const { default: CompliancePage } = await import("./page");

const KINDS = [
  "insurance_certificate",
  "additional_insured_endorsement",
  "w9",
  "license",
  "safety_rating",
  "bonding_capacity",
  "other",
] as const;

const LABELS: Record<string, string> = {
  insurance_certificate: "certificate of insurance",
  additional_insured_endorsement: "additional-insured endorsement",
  w9: "tax identification (W-9)",
  license: "contractor licence",
  safety_rating: "safety rating",
  bonding_capacity: "bonding capacity letter",
  other: "other document",
};

function requirements(overrides: Partial<Record<string, Partial<ComplianceRequirementStatus>>> = {}): ComplianceRequirementStatus[] {
  return KINDS.map((kind) => ({
    kind,
    label: LABELS[kind]!,
    required: ["insurance_certificate", "additional_insured_endorsement", "w9", "license"].includes(kind),
    onFile: 0,
    satisfied: false,
    soonestExpiry: null,
    ...(overrides[kind] ?? {}),
  }));
}

function documentView(overrides: Partial<ComplianceDocumentView> = {}): ComplianceDocumentView {
  return {
    id: "doc-1",
    companyId: "company-1",
    createdAt: new Date("2026-07-01T00:00:00Z"),
    updatedAt: new Date("2026-07-01T00:00:00Z"),
    kind: "insurance_certificate",
    label: "General liability 2026-27",
    issuer: "Travelers",
    reference: "GL-1042",
    issuedOn: "2026-07-01",
    expiresOn: "2027-06-30",
    storageKey: "company-1/document/coi.pdf",
    notes: null,
    supersededBy: null,
    supersededAt: null,
    createdBy: "user-1",
    kindLabel: "certificate of insurance",
    superseded: false,
    daysUntilExpiry: 302,
    expired: false,
    required: true,
    ...overrides,
  };
}

function visibleText(html: string): string {
  return html
    .replace(/<[^>]*>/g, " ")
    .replace(/&#x27;|&apos;|&#39;/g, "'")
    .replace(/&amp;/g, "&")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/\s+/g, " ")
    .trim();
}

beforeEach(() => {
  vi.clearAllMocks();
  h.requireRole.mockResolvedValue({ userId: "user-1", companyId: "company-1", role: "owner_office" });
  h.getComplianceRequirementStatus.mockResolvedValue(requirements());
  h.listComplianceDocuments.mockResolvedValue([]);
  h.listSupersededComplianceDocuments.mockResolvedValue([]);
});

async function render(): Promise<string> {
  const element = await CompliancePage({ searchParams: Promise.resolve({}) });
  return renderToStaticMarkup(element as never);
}

describe("T097 / FR-032a — the page says what is designated", () => {
  it("draws every document kind with a checkbox, ticked for the ones that block a submission", async () => {
    const html = await render();

    for (const kind of KINDS) {
      const tag = new RegExp(`<input[^>]*value="${kind}"[^>]*>`).exec(html)?.[0] ?? "";
      expect(tag, `${kind} has no checkbox`).not.toBe("");
      expect(tag).toContain('name="requiredKinds"');
    }

    // The four FR-032a defaults are ticked and the other three are not, so
    // the form posts back what is actually designated rather than everything.
    const checked = (kind: string) =>
      (new RegExp(`<input[^>]*value="${kind}"[^>]*>`).exec(html)?.[0] ?? "").includes("checked");
    expect(checked("insurance_certificate")).toBe(true);
    expect(checked("additional_insured_endorsement")).toBe(true);
    expect(checked("w9")).toBe(true);
    expect(checked("license")).toBe(true);
    expect(checked("safety_rating")).toBe(false);
    expect(checked("bonding_capacity")).toBe(false);
    expect(checked("other")).toBe(false);
  });

  it("says the endorsement is its own line, because a certificate does not confer additional-insured status (FR-031)", async () => {
    const text = visibleText(await render());
    expect(text).toContain("additional-insured endorsement");
    expect(text).toContain("does not itself confer additional-insured status");
  });

  it("says out loud that ticking nothing is a legal answer, so a contractor whose GCs ask for nothing is not stuck", async () => {
    const text = visibleText(await render());
    expect(text).toContain("Only the kinds you tick here stop a submission");
  });
});

describe("T097 — the page says what is ON FILE against each designated kind", () => {
  it("reports 'nothing on file' against a designated kind with no document", async () => {
    const text = visibleText(await render());
    expect(text).toContain("nothing on file");
  });

  it("stamps a designated kind whose every document has lapsed, and says how many are on file", async () => {
    h.getComplianceRequirementStatus.mockResolvedValue(
      requirements({
        insurance_certificate: { onFile: 1, satisfied: false, soonestExpiry: "2026-06-30" },
      }),
    );
    const text = visibleText(await render());
    expect(text).toContain("1 on file, lapsed");
    expect(text.toLowerCase()).toContain("expired");
  });

  it("reports the next expiry against a kind that IS satisfied, rather than saying nothing at all", async () => {
    h.getComplianceRequirementStatus.mockResolvedValue(
      requirements({ insurance_certificate: { onFile: 2, satisfied: true, soonestExpiry: "2027-06-30" } }),
    );
    const text = visibleText(await render());
    expect(text).toContain("2 on file");
    expect(text).toContain("next expires 2027-06-30");
  });

  /**
   * THE TRANSITION, MADE VISIBLE. This is the sentence that stops a
   * contractor discovering migration 0056 through a Submit button.
   */
  it("leads with a red notice naming every designated document that is not in force", async () => {
    h.getComplianceRequirementStatus.mockResolvedValue(
      requirements({
        insurance_certificate: { onFile: 1, satisfied: false, soonestExpiry: "2026-06-30" },
        additional_insured_endorsement: { onFile: 0, satisfied: false },
        w9: { onFile: 1, satisfied: true },
        license: { onFile: 1, satisfied: true },
      }),
    );
    const text = visibleText(await render());
    expect(text).toContain("A bid cannot be submitted right now");
    expect(text).toContain("certificate of insurance");
    expect(text).toContain("additional-insured endorsement");
    // ...and it does not name the two that ARE in force.
    expect(text).not.toContain("tax identification (W-9) is required to submit");
  });

  it("says nothing alarming when every designated document is in force", async () => {
    h.getComplianceRequirementStatus.mockResolvedValue(
      requirements({
        insurance_certificate: { onFile: 1, satisfied: true, soonestExpiry: "2027-06-30" },
        additional_insured_endorsement: { onFile: 1, satisfied: true },
        w9: { onFile: 1, satisfied: true },
        license: { onFile: 1, satisfied: true },
      }),
    );
    const text = visibleText(await render());
    expect(text).not.toContain("A bid cannot be submitted right now");
  });
});

describe("T097 — the vault list, in the world's own grammar", () => {
  it("renders an empty vault as ruled blanks with a sentence, not as a grey box", async () => {
    const html = await render();
    expect(html).toContain("ruled-blank");
    expect(visibleText(html)).toContain("Nothing on file yet");
  });

  it("marks a document with no file attached in pencil, with the state written in words", async () => {
    h.listComplianceDocuments.mockResolvedValue([documentView({ storageKey: null })]);
    const html = await render();
    expect(html).toContain("pencil-mark");
    expect(visibleText(html)).toContain("No file attached");
  });

  it("stamps a lapsed document EXPIRED and chips a live one with the days left — a stamp is for settled state, a chip for anything in flight", async () => {
    h.listComplianceDocuments.mockResolvedValue([
      documentView({ id: "doc-lapsed", label: "GL 2025-26", expiresOn: "2026-06-30", expired: true, daysUntilExpiry: -63 }),
      documentView({ id: "doc-soon", label: "Auto 2026", expiresOn: "2026-09-13", expired: false, daysUntilExpiry: 12 }),
    ]);
    const text = visibleText(await render());
    expect(text).toContain("Expired");
    expect(text).toContain("12 days left");
  });

  it("prints an unrecorded field as an unfilled blank with the state in words, never as a bare dash", async () => {
    h.listComplianceDocuments.mockResolvedValue([documentView({ expiresOn: null, issuer: null })]);
    const html = await render();
    expect(html).toContain("unfilled");
    const text = visibleText(html);
    expect(text).toContain("does not expire");
    expect(text).toContain("not recorded");
  });

  it("shows replaced documents as the record, with the window they covered", async () => {
    h.listSupersededComplianceDocuments.mockResolvedValue([
      {
        id: "doc-old",
        companyId: "company-1",
        createdAt: new Date("2025-07-01T00:00:00Z"),
        updatedAt: new Date("2026-07-01T00:00:00Z"),
        kind: "insurance_certificate",
        label: "General liability 2025-26",
        issuer: "Travelers",
        reference: "GL-991",
        issuedOn: "2025-07-01",
        expiresOn: "2026-06-30",
        storageKey: null,
        notes: null,
        supersededBy: "doc-1",
        supersededAt: new Date("2026-07-01T10:00:00Z"),
        createdBy: "user-1",
      },
    ]);
    const text = visibleText(await render());
    expect(text).toContain("Replaced");
    expect(text).toContain("General liability 2025-26");
    expect(text).toContain("2025-07-01 to 2026-06-30");
  });

  it("keeps exactly one stamp-red primary action on the surface (DESIGN.md)", async () => {
    h.listComplianceDocuments.mockResolvedValue([documentView(), documentView({ id: "doc-2", label: "Auto 2026" })]);
    const html = await render();
    expect(html.match(/t-btn-stamp/g) ?? []).toHaveLength(1);
  });

  it("tells the reader the warning cadence, so the absence of a daily nag reads as a decision", async () => {
    const text = visibleText(await render());
    expect(text).toContain("60, 30, 7 days");
    expect(text).toContain("once per document per threshold");
  });
});
