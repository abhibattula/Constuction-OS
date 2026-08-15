# Twilio A2P 10DLC registration runbook + status tracker

**Status: PENDING — founder action.** A2P 10DLC (Application-to-Person, 10-Digit Long Code)
brand + campaign registration is a compliance requirement to send SMS to US consumers at volume,
and carrier review has a **weeks-long external lead time** (this is why T009 starts it during
Phase 1 Setup, in parallel with everything else, rather than waiting until the SMS-sending code
exists). Registration itself is founder business-development/compliance work — outside what an
agent can do (it requires legal business identity, EIN, and carrier vetting) — so this document
is the runbook + tracker, not a completed registration.

Why this matters here: speed-to-lead SMS acknowledgment (FR-003) and homeowner reply threads
(US3) both ride on SMS (research.md D6); unregistered/unverified A2P traffic gets filtered or
blocked by carriers, and non-compliant messaging is a constitution-level release gate.

## What "10DLC" means, in order

1. **Brand registration** — register the company as a legal business entity with The Campaign
   Registry (via Twilio). One brand per company (Construction OS as the platform operator).
2. **Campaign registration** — register a _use case_ under that brand. Each campaign describes
   what kind of messages will be sent and to whom.
3. **Number assignment** — link Twilio phone number(s) / the Messaging Service to the approved
   campaign. Only numbers linked to an approved campaign get standard A2P throughput; unlinked
   numbers are heavily throttled/filtered by carriers.

## Recommended campaign use case

**Customer Care + Account Notifications** (a single platform-wide campaign covering the beta,
per D6's "one platform campaign for the beta with per-company sender numbers"):

- Lead acknowledgment texts ("Thanks for reaching out, [Company] will call you shortly")
- Appointment/estimate status notifications
- Homeowner reply threads (two-way conversation tied to a lead)
- Proposal-ready / signature / payment status notifications

This is **not** a marketing/promotional campaign — do not mix promotional blasts into this
campaign; that requires separate registration and materially changes carrier review and
throughput rules.

## Steps (Twilio Console)

1. Twilio Console → Messaging → Regulatory Compliance → **A2P 10DLC** → Register Brand.
   - Requires: legal business name, EIN/Tax ID, business address, website, contact info.
   - Twilio charges a one-time brand registration fee (billed to the Twilio account) plus a
     recurring campaign vetting fee — see current Twilio pricing before starting.
2. After brand approval → **Register Campaign** → use case "Customer Care" (or "Mixed" if
   account notifications don't fit cleanly under Customer Care alone — pick the closest fit and
   describe the notification use case explicitly in the campaign description).
3. Provide **sample messages** for the campaign application, e.g.:
   - `"Hi {name}, thanks for reaching out to {company} about your roof. We'll call you within
15 minutes. Reply STOP to opt out."`
   - `"{company}: your estimate is ready — view it here: {link}. Reply STOP to opt out."`
4. Provide the **consent language** used on the lead capture form (below) as part of the
   campaign application — carriers require proof of documented opt-in.
5. Once the campaign is approved, link the Twilio Messaging Service (`TWILIO_MESSAGING_SERVICE_SID`)
   used by the app to the approved campaign in the Twilio Console.
6. Record the approved Brand ID, Campaign ID, and approval date in the status table below.

## Expected timelines

| Step               | Typical duration                                                                                         |
| ------------------ | -------------------------------------------------------------------------------------------------------- |
| Brand registration | Minutes to same-day (automated identity check against business registries)                               |
| Campaign vetting   | **1–4 weeks** (manual carrier/aggregator review; can extend if the application is incomplete or flagged) |
| Number linking     | Immediate once campaign is approved                                                                      |

Total: budget **2–6 weeks** end to end. Start this the moment the company's legal entity
details are finalized — do not wait for the SMS-sending code to exist first.

## Consent language requirements for the lead capture form

The lead form (and any other flow that collects a phone number for SMS) must show clear,
unambiguous consent language **before or at the point of submission**, not buried in a separate
terms page only. Required elements:

- What the consumer is consenting to: receiving SMS from the company about their inquiry
  (lead status, appointment, estimate, proposal, payment).
- Message frequency disclosure (e.g., "message frequency varies").
- **"Message and data rates may apply."**
- **Opt-out instructions**: "Reply STOP to unsubscribe."
- Link to a privacy policy and (recommended) terms of service.
- Consent must **not** be a condition of purchase/service. An unchecked-by-default checkbox that
  does **not** block submission is fine — a checkbox marked `required`, which refuses to submit
  the form until it is ticked, makes consent a condition of service and is exactly what this rule
  prohibits. Bundling consent into a single unrelated "I agree to terms" checkbox without
  SMS-specific language is also not acceptable.

**As built:** `src/app/forms/[companySlug]/lead-form-client.tsx:175` deliberately carries no
`required` attribute — the form submits whether the box is ticked or not, and an unticked box
routes the lead into the manual-follow-up branch instead of an acknowledgement text. Do not "fix"
this by adding `required`; the omission is the compliance posture, and the file's own docstring
says so.

Exact copy shipped on the lead form (`lead-form-client.tsx:177`, below the notes field and above
the submit button):

> By checking this box, you agree to receive SMS messages from {company} about your roofing
> inquiry. Message and data rates may apply. Message frequency varies. Reply STOP to
> unsubscribe, HELP for help. See our [Privacy Policy] and [Terms].

Because the consent is captured by a checkbox rather than by the act of submitting, the copy says
"By checking this box" — a campaign application that quotes "By submitting this form" does not
match the live form, and carriers check that. Whatever is submitted in the Twilio campaign
application's consent/opt-in documentation must be the copy actually shipped; keep them in sync if
either changes.

**Settings > Messaging is a safe place to copy it from.** That screen used to print its own
`CONSENT_SNIPPET` beginning "By submitting this form" and describe it as sitting "near the phone
field" — both wrong about the live form, on the one screen a campaign application actually gets
copied off. Form and screen now render from a single definition, `src/lib/consent-copy.ts`, and
`src/app/forms/[companySlug]/lead-form-client.test.tsx` asserts the shipped form's rendered
sentence is byte-identical to the one the settings screen prints.

One thing about the shipped copy is still a founder action: the `[Privacy Policy]` and `[Terms]`
links point at `/privacy-policy` and `/terms`. Both routes now resolve — but to honest
placeholders that say, in the first line a reader sees, that the operating company has to publish
its own before it uses this software with the public. That makes the links non-dead; it does not
make the policies real, and real destinations must still be wired before the campaign application
is submitted.

## STOP / opt-out handling

- Twilio's carrier-mandated keywords (STOP, STOPALL, UNSUBSCRIBE, CANCEL, END, QUIT) are handled
  **natively by Twilio** at the carrier/platform level for a Messaging Service — Twilio
  automatically suppresses future sends to a number that has replied STOP, independent of
  application code.
- The application must still: (a) reflect the opt-out status against the lead/conversation
  record so office/sales users see it in the UI (don't silently keep trying other channels as a
  workaround), (b) have a carrier-mandated auto-reply for HELP in place, and (c) never re-subscribe
  a number without fresh explicit consent (e.g. a new inbound message that isn't a START/UNSTOP
  keyword does not itself constitute re-consent).
- **Status of (b) as built:** there is **no HELP handling anywhere in `src/`** — the keyword list in
  `src/integrations/twilio.ts` covers STOP/STOPALL/UNSUBSCRIBE/CANCEL/END/QUIT only. HELP is
  answered by Twilio's own Advanced Opt-Out defaults on the Messaging Service, which satisfies the
  carrier requirement but means **the reply text is configured in the Twilio console, not in this
  repository**. Set it there during registration, and do not assume application code will do it.
- **Which sender the app uses — settled, with one operator action attached.** Twilio's native STOP
  suppression and the Advanced Opt-Out HELP reply are properties of the **Messaging Service**, so
  traffic that does not travel under one gets neither. This used to be split: `sendSms` posted
  `From: <company number>` and never `MessagingServiceSid`, so no lead or reply traffic went
  through the service at all; the signing verification code posted `MessagingServiceSid` and no
  `From`, so it arrived from whichever number the service picked rather than the contractor's. Two
  outbound paths, two different senders, and the argument above resting on the one the lead traffic
  did not use.

  Both now send **`From` _and_ `MessagingServiceSid`** through the single `sendSms` in
  `src/integrations/twilio.ts`. `From` keeps the per-company sender that inbound routing and STOP
  depend on (`src/jobs/sms.ts` finds the tenant by exact match on the reply's `To`);
  `MessagingServiceSid` puts the traffic under the service's opt-out configuration and under the
  registered campaign. `TWILIO_MESSAGING_SERVICE_SID` was already required for
  `hasIntegration("twilio")`, which gates every send, so no new environment variable is involved.

  **OPERATOR ACTION, and it is a real one:** Twilio only accepts a `From` that is a sender in that
  Messaging Service's **sender pool**. Every number assigned to a company — every value that can
  land in `company.twilio_number` — must be added to the pool of the service
  `TWILIO_MESSAGING_SERVICE_SID` points at, at the same time it is provisioned. A number that is
  not in the pool is refused by Twilio with a non-2xx, which surfaces as
  `message.status = "failed"` carrying the error text (and as `deliveryUnavailable` on a signing
  code) — loud rather than silent, but a company whose number was never pooled will simply not be
  able to text anyone.
- **Status of (a) as built, with one gap:** an inbound STOP from a number with **no customer row in
  that company** is recorded nowhere in the app (`src/jobs/sms.ts` returns `skipped-not-actionable`),
  and inbound routing fails closed when zero or more than one company claims the `To` number. The
  carrier suppression still applies in both cases; the in-app registry simply has nothing to attach
  the opt-out to.
- This becomes a concrete implementation task once the messaging module lands (see
  `src/db/schema/{customer,property,lead,messaging,company}.ts`, T015, and the Twilio webhook
  skeleton, T018) — this document is the compliance requirement it must satisfy, not the
  implementation itself.

## Sender-number conflicts (operator action after migration 0031)

`company.twilio_number` is the routing key for every inbound message, media URL and STOP —
migration `0031_company-twilio-number-unique.sql` makes it UNIQUE so two tenants can never claim
one number again. If the database already held such a conflict when that migration ran, the
migration **cleared the number from every claimant** and recorded one row per claim in
`contested_twilio_number_claim` (an operator-only table — `app_user` has no access). It awards
the number to nobody on purpose: nothing in the database proves ownership, and guessing wrong
points a tenant's STOP/consent traffic at someone else.

To resolve: for each row, confirm out-of-band which company actually owns the number, have that
company re-save it in **Settings > Messaging** (which now verifies the claim against the platform
Twilio account before persisting it), then set `resolved_at`/`resolution_note` on the row.
Unresolved rows mean tenants who currently receive no inbound SMS.

## Status tracker

| Item                                                                   | Status                   | Date | Notes                                                    |
| ---------------------------------------------------------------------- | ------------------------ | ---- | -------------------------------------------------------- |
| Legal business entity details finalized                                | PENDING — founder action | —    | Needed before brand registration can start               |
| Brand registration submitted                                           | PENDING — founder action | —    |                                                          |
| Brand registration approved                                            | PENDING — founder action | —    |                                                          |
| Campaign application submitted (Customer Care + Account Notifications) | PENDING — founder action | —    | Include sample messages + consent language from this doc |
| Campaign approved                                                      | PENDING — founder action | —    |                                                          |
| `TWILIO_MESSAGING_SERVICE_SID` linked to approved campaign             | PENDING — founder action | —    |                                                          |
| Every `company.twilio_number` added to that service's sender pool      | PENDING — operator action | —   | Both send paths post `From` + `MessagingServiceSid`; an unpooled number cannot send |
| Lead form consent copy matches campaign application                    | PENDING — founder action | —    | Re-verify whenever either changes                        |

Update this table as each step completes — this is the single source of truth for 10DLC
progress; do not track it anywhere else.
