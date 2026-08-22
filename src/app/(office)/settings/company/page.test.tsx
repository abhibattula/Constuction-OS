/**
 * T089a — the company settings sheet, RENDERED, for the three fields group H
 * added to it.
 *
 * The `renderToStaticMarkup` convention again, and for the reason the brief
 * gives: a page no test imports is invisible to every mutation aimed at it.
 * The rest of this page shipped with feature 001 and is not under test here;
 * what is under test is that the service area and the trade classification are
 * actually DRAWN, pre-filled with what is stored, and labelled with the two
 * things a contractor cannot guess — that a county needs its state prefix, and
 * that roofing is 238160.
 */
import type { ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { CompanySettings } from "@/modules/company";

const h = vi.hoisted(() => {
  class AuthError extends Error {}
  return {
    AuthError,
    requireRole: vi.fn(),
    getCompanySettings: vi.fn(),
    presignMediaUrl: vi.fn(),
  };
});

vi.mock("next/link", () => ({
  default: ({ href, children }: { href: string; children: ReactNode }) => <a href={String(href)}>{children}</a>,
}));
vi.mock("@/lib/auth", () => ({ AuthError: h.AuthError, requireRole: h.requireRole }));
vi.mock("@/lib/env", () => ({ hasIntegration: () => true }));
vi.mock("@/integrations/r2", () => ({ presignMediaUrl: h.presignMediaUrl }));
vi.mock("@/modules/company", () => ({ getCompanySettings: h.getCompanySettings }));
vi.mock("./actions", () => ({ updateSettingsAction: async () => {}, setLogoAction: async () => {} }));
vi.mock("./logo-uploader", () => ({ LogoUploader: () => <div /> }));

const { default: CompanySettingsPage } = await import("./page");

function settings(overrides: Partial<CompanySettings> = {}): CompanySettings {
  return {
    id: "company-1",
    name: "Halfway Roofing",
    logoUrl: null,
    brandColor: null,
    termsText: "Standard attorney-approved terms.",
    depositType: null,
    depositValue: null,
    taxRateBps: null,
    proposalExpiryDays: 30,
    ackMessageTemplate: null,
    assignmentRule: null,
    signVerificationMode: "stub",
    twilioNumber: null,
    quietHoursStart: "21:00",
    quietHoursEnd: "08:00",
    defaultAssigneeUserId: null,
    serviceAreaStates: null,
    serviceAreaCounties: null,
    tradeClassificationCodes: null,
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
  h.requireRole.mockResolvedValue({ userId: "user-1", companyId: "company-1", role: "owner_office" });
  h.getCompanySettings.mockResolvedValue(settings());
  h.presignMediaUrl.mockResolvedValue(null);
});

async function render(): Promise<string> {
  const element = await CompanySettingsPage({ searchParams: Promise.resolve({}) });
  return renderToStaticMarkup(element as never);
}

describe("the opportunity configuration is on the settings sheet", () => {
  it("draws all three fields, under a heading that says what they are for", async () => {
    const html = await render();
    expect(visibleText(html)).toContain("Public bid opportunities");
    expect(html).toContain('name="tradeClassification"');
    expect(html).toContain('name="serviceAreaStates"');
    expect(html).toContain('name="serviceAreaCounties"');
  });

  it("pre-fills what is stored, so saving the form does not erase the other two", async () => {
    h.getCompanySettings.mockResolvedValue(
      settings({
        tradeClassificationCodes: ["238160", "238170"],
        serviceAreaStates: ["TX", "OK"],
        serviceAreaCounties: ["NM:Bernalillo"],
      }),
    );
    const html = await render();
    expect(html).toContain('value="238160, 238170"');
    expect(html).toContain('value="TX, OK"');
    expect(html).toContain('value="NM:Bernalillo"');
  });

  it("renders an unconfigured company's boxes empty rather than printing the word null", async () => {
    const html = await render();
    // Read the three tags out, rather than searching the whole document:
    // React's own form-replay script contains the word `null`, and an
    // assertion over the page would be about that instead of about these.
    for (const name of ["tradeClassification", "serviceAreaStates", "serviceAreaCounties"]) {
      const tag = new RegExp(`<input[^>]*name="${name}"[^>]*>`).exec(html)?.[0] ?? "";
      expect(tag, `${name} is not on the page`).not.toBe("");
      expect(tag, name).toContain('value=""');
      expect(tag, name).not.toContain("null");
    }
  });

  it("says the two things a contractor cannot guess: the county prefix, and roofing's code", async () => {
    const text = visibleText(await render());
    expect(text).toContain("238160");
    expect(text).toContain("STATE:County");
    expect(text).toContain("TX:Bell");
    // The federal source's real limitation, said where the decision is made
    // rather than left to be discovered as an empty list.
    expect(text).toContain("a county-only service area matches nothing from it");
  });

  it("explains that BOTH are needed before anything can be matched (FR-033d)", async () => {
    const text = visibleText(await render());
    expect(text).toContain("Both are required before public bid opportunities can be matched");
    expect(text).toContain("the opportunities page tells you so rather than showing an empty list");
  });
});
