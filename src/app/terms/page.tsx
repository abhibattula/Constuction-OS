import type { Metadata } from "next";
import { PolicyPlaceholder } from "@/app/_legal/placeholder";

export const metadata: Metadata = {
  title: "Terms — not yet written",
  description: "A placeholder. The operating company must publish its own terms here before launch.",
};

/**
 * `/terms` — the second destination the hosted lead form's SMS consent
 * disclosure links to (`src/lib/consent-copy.ts`). Same story as
 * `/privacy-policy`: linked, never routed, 404 on click. See
 * `src/app/_legal/placeholder.tsx`.
 */
export default function TermsPage() {
  return (
    <PolicyPlaceholder title="Terms" documentName="set of terms">
      <p>
        There are no terms of service published here. What you agree to when you tick the consent
        box on a quote request is narrow, and it is written out in full beside the box itself: that
        the company may send you SMS messages about your enquiry, that message and data rates may
        apply, that frequency varies, and that <span className="t-data">STOP</span> ends them and{" "}
        <span className="t-data">HELP</span> asks for help.
      </p>
      <p>
        The work itself — price, scope, schedule, warranty — is governed by the contract the
        contracting company puts in front of you, not by anything on this page. If you are looking
        at a proposal, its terms are printed on the proposal.
      </p>
    </PolicyPlaceholder>
  );
}
