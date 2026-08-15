import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { SIGNATURE_VERIFICATION_MODES } from "@/db/schema/contract";
import { identityStepLede, SignPanel } from "./sign-panel";

/**
 * The signing panel is not allowed to promise a message the product will not
 * send.
 *
 * It used to. The panel's first screen rendered "We'll text or email you a
 * short code first, so we know it's you signing." unconditionally — including
 * on `stub`, the `sign_verification_mode` column default that EVERY company
 * starts on, where `requestOtp` returns without attempting any delivery at
 * all. The homeowner on a legally binding signature step was told to expect a
 * text or an email, and then waited for one that was never sent.
 * `docs/manual/proposals-and-signing.md` §10 documented the truth the whole
 * time; the screen was the thing that was wrong.
 *
 * So this file renders the SHIPPED panel (not a copy of its strings) in every
 * mode the column can hold and asserts that what it says about delivery is
 * what the OTP path actually does.
 */

vi.mock("next/navigation", () => ({ useRouter: () => ({ refresh: () => {} }) }));

function renderStartStep(mode: (typeof SIGNATURE_VERIFICATION_MODES)[number]): string {
  return renderToStaticMarkup(<SignPanel token="share-token" verificationMode={mode} />);
}

/** Strip tags and decode the entities React emits for the apostrophes in this copy. */
function visibleText(html: string): string {
  return html
    .replace(/<[^>]*>/g, " ")
    .replace(/&#x27;|&apos;|&#39;/g, "'")
    .replace(/\s+/g, " ")
    .trim();
}

describe("sign panel — the identity step's promise", () => {
  it("promises nothing in stub mode, where nothing is sent", () => {
    const text = visibleText(renderStartStep("stub"));

    expect(text).not.toMatch(/we'll text/i);
    expect(text).not.toMatch(/we'll email/i);
    // The homeowner is left with something to do rather than something to
    // wait for: the contractor is the only holder of a stub-mode code.
    expect(text).toMatch(/contractor/i);
  });

  it("names the text channel, and only that channel, in otp_sms mode", () => {
    const text = visibleText(renderStartStep("otp_sms"));

    expect(text).toMatch(/we'll text you a short code/i);
    expect(text).not.toMatch(/email/i);
  });

  it("names the email channel, and only that channel, in otp_email mode", () => {
    const text = visibleText(renderStartStep("otp_email"));

    expect(text).toMatch(/we'll email you a short code/i);
    expect(text).not.toMatch(/\btext you\b/i);
  });

  it("has a distinct lede for every mode the column can hold", () => {
    const ledes = SIGNATURE_VERIFICATION_MODES.map(identityStepLede);

    expect(new Set(ledes).size).toBe(SIGNATURE_VERIFICATION_MODES.length);
    for (const lede of ledes) {
      expect(lede.length).toBeGreaterThan(0);
    }
  });

  it("renders the lede helper's exact words, so the helper is the shipped copy", () => {
    for (const mode of SIGNATURE_VERIFICATION_MODES) {
      expect(visibleText(renderStartStep(mode))).toContain(identityStepLede(mode));
    }
  });
});
