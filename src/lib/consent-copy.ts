/**
 * The SMS consent disclosure, in one place, because two places is how it went
 * wrong.
 *
 * This string is TCPA-bound and it is also the string a contractor's attorney
 * copies into the A2P 10DLC campaign application. Carriers review that
 * application against the live form. So the wording that ships on
 * `src/app/forms/[companySlug]/lead-form-client.tsx` and the wording quoted on
 * `src/app/(office)/settings/messaging/page.tsx` have to be the same wording,
 * and "have to" is not something a comment can enforce.
 *
 * They were not. The settings page carried its own `CONSENT_SNIPPET` reading
 * "By **submitting this form**…" — the suggested copy from an early draft of
 * `docs/ops/10dlc.md` — while the form has always said "By **checking this
 * box**…", because consent here is captured by a checkbox and not by the act
 * of submitting. The settings page additionally described the disclosure as
 * sitting near the phone field; it sits below the notes field and above the
 * submit button. A campaign application copied off that screen would not have
 * matched the form it was filed for.
 *
 * There is now one definition. The form renders `disclosureLead` +
 * `<a>{PRIVACY_POLICY_LABEL}</a>` + `disclosureBetween` +
 * `<a>{TERMS_LABEL}</a>` + `DISCLOSURE_TAIL`; `smsConsentDisclosure()`
 * concatenates the identical pieces into the flat sentence the settings page
 * shows and a campaign application takes. Changing the wording changes both,
 * in one edit, or it changes neither.
 *
 * DELIBERATELY DEPENDENCY-FREE and NOT `server-only`: the lead form is a
 * client component and must be able to import this.
 */

/** Link labels — rendered as anchors on the form, as bare words in the flat sentence. */
export const PRIVACY_POLICY_LABEL = "Privacy Policy";
export const TERMS_LABEL = "Terms";

/**
 * Placeholder destinations (code review fix round 1, IMPORTANT 7). This app
 * has no per-company privacy-policy/terms URL field yet, so both point at
 * app-level routes that state plainly they are placeholders — see
 * `src/app/privacy-policy/page.tsx` and `src/app/terms/page.tsx`. FOUNDER
 * ACTION before public launch: real destinations, per `docs/ops/10dlc.md`'s
 * status tracker.
 */
export const PRIVACY_POLICY_HREF = "/privacy-policy";
export const TERMS_HREF = "/terms";

/** Everything before the Privacy Policy link. Trailing space is significant — the anchor follows it directly. */
export function disclosureLead(companyName: string): string {
  return (
    `By checking this box, you agree to receive SMS messages from ${companyName} about your roofing inquiry. ` +
    "Message and data rates may apply. Message frequency varies. Reply STOP to unsubscribe, HELP for help. See our "
  );
}

/** Between the two links. Leading and trailing spaces are significant. */
export const DISCLOSURE_BETWEEN = " and ";

/** After the Terms link. */
export const DISCLOSURE_TAIL = ".";

/**
 * The whole disclosure as one flat sentence — what the settings page displays
 * and what goes into a campaign application. Byte-identical to what the form
 * renders, by construction rather than by discipline.
 *
 * `companyName` is substituted the same way the form substitutes it; pass the
 * `{company}` placeholder when the copy is being quoted generically rather
 * than for one named company.
 */
export function smsConsentDisclosure(companyName: string): string {
  return (
    disclosureLead(companyName) + PRIVACY_POLICY_LABEL + DISCLOSURE_BETWEEN + TERMS_LABEL + DISCLOSURE_TAIL
  );
}
