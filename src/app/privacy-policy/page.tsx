import type { Metadata } from "next";
import { PolicyPlaceholder } from "@/app/_legal/placeholder";

export const metadata: Metadata = {
  title: "Privacy Policy — not yet written",
  description: "A placeholder. The operating company must publish its own privacy policy here before launch.",
};

/**
 * `/privacy-policy` — one of the two destinations the hosted lead form's SMS
 * consent disclosure links to (`src/lib/consent-copy.ts`). It existed as a
 * link and not as a route, so every homeowner who clicked it mid-consent got a
 * 404. See `src/app/_legal/placeholder.tsx` for why this is honest emptiness
 * rather than invented policy text.
 */
export default function PrivacyPolicyPage() {
  return (
    <PolicyPlaceholder title="Privacy Policy" documentName="privacy policy">
      <p>
        While there is no policy at this address, here is what the software itself does, plainly,
        so the gap is at least not a silence:
      </p>
      <ul className="ruled border-y border-rule">
        <li className="py-1.5">
          The details you type into a quote request — your name, phone number, email address,
          property address and whatever you write in the notes — are stored for the contracting
          company you sent them to, and are visible to that company&apos;s staff. No other company
          using this software can see them.
        </li>
        <li className="py-1.5">
          If you tick the consent box, that company may text you about your enquiry. Ticking it is
          never required to send the form.
        </li>
        <li className="py-1.5">
          Replying <span className="t-data">STOP</span> to any of those texts ends them. That
          refusal is recorded permanently against your phone number and survives any later enquiry
          from the same number.
        </li>
        <li className="py-1.5">
          Texts are carried by Twilio, and email by Resend. Both see the message and the number or
          address it went to.
        </li>
      </ul>
      <p>
        That is a description of behaviour, not a legal notice, and it is not a substitute for the
        policy that belongs here.
      </p>
    </PolicyPlaceholder>
  );
}
