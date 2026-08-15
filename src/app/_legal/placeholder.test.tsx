import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import PrivacyPolicyPage from "@/app/privacy-policy/page";
import TermsPage from "@/app/terms/page";

/**
 * The SMS consent disclosure on every hosted lead form links to a privacy
 * policy and to terms. Neither route existed: a homeowner who clicked one
 * while being asked to consent got a Page Not Found — worse for a carrier
 * review than a placeholder, and worse for the homeowner.
 *
 * The pages exist now and say plainly that they are placeholders the
 * operating company must replace. That is the whole claim; the launch gate
 * stays open. This file asserts they stay honest about it and never quietly
 * grow into invented legal text. That the two hrefs have routes at all, and
 * are reachable without a session, is pinned where it can fail as an
 * ASSERTION rather than as an unresolvable import — see
 * `src/app/forms/[companySlug]/lead-form-client.test.tsx` and
 * `src/middleware.test.ts`.
 */

function text(node: React.ReactElement): string {
  return renderToStaticMarkup(node)
    .replace(/<[^>]*>/g, " ")
    .replace(/&#x27;|&apos;|&#39;/g, "'")
    .replace(/&amp;/g, "&")
    .replace(/\s+/g, " ")
    .trim();
}

describe("the two placeholder pages are honest about being placeholders", () => {
  it.each([
    ["privacy policy", PrivacyPolicyPage],
    ["terms", TermsPage],
  ])("the %s page says so, and says who has to replace it", (_name, Page) => {
    const rendered = text(<Page />);

    expect(rendered).toMatch(/placeholder/i);
    expect(rendered).toMatch(/has to write its own|no terms of service published/i);
    // The operator instruction is on the page rather than only in a comment.
    expect(rendered).toMatch(/replace it with your own\s+before launch/i);
  });

  it("neither page pretends to be a policy", () => {
    for (const rendered of [text(<PrivacyPolicyPage />), text(<TermsPage />)]) {
      expect(rendered).not.toMatch(/last updated/i);
      expect(rendered).not.toMatch(/effective date/i);
      expect(rendered).not.toMatch(/we reserve the right/i);
    }
  });
});
