import { existsSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { PRIVACY_POLICY_HREF, smsConsentDisclosure, TERMS_HREF } from "@/lib/consent-copy";
import { LeadFormClient } from "./lead-form-client";

/**
 * The SMS consent disclosure is two things at once: TCPA-bound copy shown to a
 * homeowner, and the exact text a contractor's attorney files in an A2P 10DLC
 * campaign application, which carriers then review against the live form.
 *
 * Settings > Messaging used to present its own hardcoded `CONSENT_SNIPPET`
 * reading "By submitting this form…", against a form that has always said "By
 * checking this box…" — because consent here is captured by the checkbox, not
 * by submitting. That screen is exactly where a campaign application gets
 * copied from, so the two disagreeing was a filing that did not match the form
 * it was filed for.
 *
 * Both now render from `src/lib/consent-copy.ts`. These tests pin the two
 * properties that keep that true:
 *
 *   1. the SHIPPED form's rendered sentence is byte-identical to
 *      `smsConsentDisclosure()`, which is what the settings screen prints; and
 *   2. the settings page holds no second copy of the sentence to drift.
 */

const SETTINGS_PAGE = readFileSync(
  fileURLToPath(new URL("../../(office)/settings/messaging/page.tsx", import.meta.url)),
  "utf8",
);

/** The rendered text of the consent `<label>` — everything after the checkbox, tags stripped and entities decoded. */
function renderedConsentSentence(companyName: string): string {
  const html = renderToStaticMarkup(<LeadFormClient companySlug="acme" companyName={companyName} />);
  const label = /name="smsConsent"[^>]*>([\s\S]*?)<\/label>/.exec(html);
  if (!label) throw new Error("lead form no longer renders an smsConsent checkbox inside a <label>");
  return label[1]!
    .replace(/<[^>]*>/g, "")
    .replace(/&#x27;|&apos;|&#39;/g, "'")
    .replace(/&amp;/g, "&")
    .trim();
}

describe("hosted lead form — SMS consent disclosure", () => {
  it("renders the disclosure byte-identically to the one the settings page prints", () => {
    expect(renderedConsentSentence("Acme Roofing")).toBe(smsConsentDisclosure("Acme Roofing"));
  });

  it("still says 'By checking this box' — the wording the checkbox capture requires", () => {
    const sentence = renderedConsentSentence("Acme Roofing");

    expect(sentence).toBe(
      "By checking this box, you agree to receive SMS messages from Acme Roofing about your roofing inquiry. " +
        "Message and data rates may apply. Message frequency varies. Reply STOP to unsubscribe, HELP for help. " +
        "See our Privacy Policy and Terms.",
    );
    expect(sentence).not.toMatch(/by submitting this form/i);
  });

  it("keeps the consent checkbox un-required — consent is never a condition of service", () => {
    const html = renderToStaticMarkup(<LeadFormClient companySlug="acme" companyName="Acme Roofing" />);
    const checkbox = html.match(/<input[^>]*name="smsConsent"[^>]*>/)?.[0] ?? "";

    expect(checkbox).not.toContain("required");
  });

  it("links both disclosure destinations", () => {
    const html = renderToStaticMarkup(<LeadFormClient companySlug="acme" companyName="Acme Roofing" />);

    expect(html).toContain(`href="${PRIVACY_POLICY_HREF}"`);
    expect(html).toContain(`href="${TERMS_HREF}"`);
  });

  /**
   * Both links pointed at routes that did not exist, so a homeowner who
   * clicked one WHILE BEING ASKED TO CONSENT got a Page Not Found. A consent
   * disclosure pointing at a dead link is worse for a carrier review than one
   * pointing at a placeholder.
   */
  it.each([PRIVACY_POLICY_HREF, TERMS_HREF])("%s is a route that exists, not a dead link", (href) => {
    const routeFile = fileURLToPath(new URL(`../..${href}/page.tsx`, import.meta.url));

    expect(existsSync(routeFile), `${href} is linked from the SMS consent disclosure but has no page`).toBe(true);
  });

  it("leaves the settings page no second copy of the sentence to drift from", () => {
    expect(SETTINGS_PAGE).toMatch(/from "@\/lib\/consent-copy"/);
    expect(SETTINGS_PAGE).not.toMatch(/By submitting this form/i);
    expect(SETTINGS_PAGE).not.toMatch(/By checking this box/i);
    // It also described the disclosure as sitting near the phone field. It
    // sits below the notes field, above the submit button.
    expect(SETTINGS_PAGE).not.toMatch(/near the phone field/i);
  });
});
