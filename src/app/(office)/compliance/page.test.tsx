/**
 * T127 — the read-only vault, RENDERED, and its role test.
 *
 * The gap this closes is a capability that existed and could not be reached:
 * `COMPLIANCE_READ_ROLES` admits an estimator, data-model.md section 8 gives
 * them `read`, and the only vault in the product sat under `/settings`, whose
 * layout redirects every non-owner to `/`. So the whole point of this page is
 * two claims that have to be true at once — an estimator can SEE the
 * documents, and an estimator can change NOTHING about them — and neither is
 * visible in a diff. Both are asserted below, the second by walking the
 * rendered markup for anything that could submit.
 */
import type { ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ComplianceDocumentView, ComplianceRequirementStatus } from "@/modules/compliance";

const h = vi.hoisted(() => {
  class AuthError extends Error {}
  class ComplianceDomainError extends Error {
    constructor(
      message: string,
      readonly code: string,
    ) {
      super(message);
    }
  }
  return {
    AuthError,
    ComplianceDomainError,
    requireSession: vi.fn(),
    getComplianceRequirementStatus: vi.fn(),
    listComplianceDocuments: vi.fn(),
    listSupersededComplianceDocuments: vi.fn(),
  };
});

vi.mock("next/link", () => ({
  default: ({ href, children }: { href: string; children: ReactNode }) => <a href={String(href)}>{children}</a>,
}));
vi.mock("next/navigation", () => ({
  notFound: () => {
    throw new Error("notFound()");
  },
}));
vi.mock("@/lib/auth", () => ({ AuthError: h.AuthError, requireSession: h.requireSession }));
vi.mock("@/lib/env", () => ({ hasIntegration: () => true }));
vi.mock("@/modules/compliance", () => ({
  ComplianceDomainError: h.ComplianceDomainError,
  // The real predicate, not a stub — this page's whole job is to draw one
  // control for one role, and a mocked answer would prove nothing about which.
  canFileComplianceDocuments: (role: string) => role === "owner_office",
  getComplianceRequirementStatus: h.getComplianceRequirementStatus,
  listComplianceDocuments: h.listComplianceDocuments,
  listSupersededComplianceDocuments: h.listSupersededComplianceDocuments,
}));

const { default: ComplianceVaultPage } = await import("./page");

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
    .replace(/&rsquo;/g, "'")
    .replace(/\s+/g, " ")
    .trim();
}

beforeEach(() => {
  vi.clearAllMocks();
  h.requireSession.mockResolvedValue({ userId: "user-2", companyId: "company-1", role: "estimator" });
  h.getComplianceRequirementStatus.mockResolvedValue(requirements());
  h.listComplianceDocuments.mockResolvedValue([]);
  h.listSupersededComplianceDocuments.mockResolvedValue([]);
});

async function render(): Promise<string> {
  const element = await ComplianceVaultPage();
  return renderToStaticMarkup(element as never);
}

describe("T127 — an estimator can read the vault", () => {
  it("shows the documents, their expiry and the reference a GC asks for", async () => {
    h.listComplianceDocuments.mockResolvedValue([documentView()]);

    const text = visibleText(await render());

    expect(text).toContain("General liability 2026-27");
    expect(text).toContain("certificate of insurance");
    expect(text).toContain("GL-1042");
    expect(text).toContain("2027-06-30");
  });

  it("stamps a lapsed document and says a bid cannot be submitted", async () => {
    h.getComplianceRequirementStatus.mockResolvedValue(
      requirements({ insurance_certificate: { onFile: 1, satisfied: false } }),
    );
    h.listComplianceDocuments.mockResolvedValue([
      documentView({ expiresOn: "2026-06-30", expired: true, daysUntilExpiry: -53 }),
    ]);

    const text = visibleText(await render());

    expect(text).toContain("A bid cannot be submitted right now");
    expect(text).toContain("certificate of insurance");
    // The stamp's caps are CSS; the word in the markup is what is asserted.
    expect(text).toContain("Expired");
  });

  it("renders a document with no PDF in pencil rather than hiding or failing it", async () => {
    h.listComplianceDocuments.mockResolvedValue([documentView({ storageKey: null })]);

    const html = await render();

    expect(html).toContain("pencil-mark");
    expect(visibleText(html)).toContain("No file attached");
  });

  it("keeps the replaced chain, which is what a GC asks for after a claim", async () => {
    h.listSupersededComplianceDocuments.mockResolvedValue([
      {
        ...documentView({ id: "doc-0", label: "General liability 2025-26", expiresOn: "2026-06-30" }),
        supersededBy: "doc-1",
        supersededAt: new Date("2026-07-01T00:00:00Z"),
      },
    ]);

    const text = visibleText(await render());
    expect(text).toContain("Replaced");
    expect(text).toContain("General liability 2025-26");
  });
});

describe("T127 / FR-029g — and can change nothing about it", () => {
  /**
   * THE ASSERTION THAT MATTERS, and it is deliberately structural rather than
   * a list of labels: a write control added to this page later would not have
   * to be named "File" to be a write. So the markup is searched for anything
   * that could POST at all.
   */
  it("renders no form, no submit and no write control of any kind", async () => {
    h.listComplianceDocuments.mockResolvedValue([documentView()]);
    h.getComplianceRequirementStatus.mockResolvedValue(
      requirements({ insurance_certificate: { onFile: 1, satisfied: true } }),
    );

    const html = await render();

    expect(html).not.toContain("<form");
    expect(html).not.toContain("<button");
    expect(html).not.toContain("<input");
    expect(html).not.toContain("<textarea");
    expect(html).not.toContain("<select");
  });

  it("tells an estimator whose job the renewal is, and offers no settings link they would bounce off", async () => {
    h.getComplianceRequirementStatus.mockResolvedValue(
      requirements({ insurance_certificate: { onFile: 0, satisfied: false } }),
    );

    const html = await render();

    expect(html).not.toContain('href="/settings/compliance"');
    expect(visibleText(html)).toContain("An owner or office user files the renewal in Settings → Compliance");
  });

  it("sends an owner on to the sheet they can act on", async () => {
    h.requireSession.mockResolvedValue({ userId: "user-1", companyId: "company-1", role: "owner_office" });
    h.getComplianceRequirementStatus.mockResolvedValue(
      requirements({ insurance_certificate: { onFile: 0, satisfied: false } }),
    );

    const html = await render();

    expect(html).toContain('href="/settings/compliance"');
  });

  /**
   * `sales` is on neither half of FR-029g. The domain refuses the read, and
   * the page folds that into a 404 rather than a redirect — the same shape a
   * bid package gives them, because a refusal that names a surface tells them
   * it exists.
   */
  it("folds the domain's refusal into notFound, so sales never learns the surface is there", async () => {
    h.requireSession.mockResolvedValue({ userId: "user-3", companyId: "company-1", role: "sales" });
    h.listComplianceDocuments.mockRejectedValue(
      new h.ComplianceDomainError("listComplianceDocuments: reading compliance documents requires…", "forbidden"),
    );

    await expect(render()).rejects.toThrow("notFound()");
  });
});
