# Public-launch gates

Spec task **T082**. This is the checklist that stands between this codebase and a real contractor
with real money. It merges everything the build recorded: the spec's own gate list, every
carry-forward from the build ledger, and every launch-blocking item from
`docs/known-limitations.md`.

**Owner for every row is the founder** unless stated otherwise. An agent cannot create a
third-party account, sign a contract, or decide a legal question.

Nothing in this repository has ever run against a live account, a real homeowner, or a real
dollar. Every row below starts unchecked for that reason.

## How to read a row

- **Gate** — what must be true.
- **Why** — what breaks if it is not. Written so the cost is visible, not implied.
- **Verify** — the specific action that proves it. "Looks fine" is not a verification.

---

## Tier 0 — Legal and financial validity

If any of these is wrong, the product produces documents and charges that do not hold up.

### 0.1 Dropbox Sign `test_mode` flipped to `false`

**Why.** It is hardcoded `true` in the embedded-signing request. The spec's own task text says it:
"non-binding signatures if forgotten". Every signature captured while it is `true` is legally
worthless, and nobody finds out until a contract is disputed.

**Verify.** Change the flag, sign a test proposal, and confirm in the Dropbox Sign dashboard that
the request is **not** marked as a test. Then confirm the returned audit trail is a real one.

- [ ] Done — date, commit:

### 0.2 The embedded signing path is actually reachable

**Why.** Today it is not, and this was re-verified against the code rather than carried forward on
trust. `embeddedPathAvailable` (`src/modules/contract/sign.ts:299`) requires
`hasIntegration("dropboxSign")` **and** `contract.document_url`; every write to `document_url`
anywhere in the repository is in a test file, because **nothing renders a proposal to a PDF or a
public URL** — no render-to-R2 pipeline exists. What signs today is the native typed-name +
ESIGN-consent fallback, for every signature. A contractor told they get Dropbox Sign's
tamper-evident trail is not getting it.

**Verify.** Either build the render pipeline and prove an embedded signature end to end, or state
plainly to every design partner that signing is a native capture. Do not leave this ambiguous.
Confirm the current state at any time with:

```sh
grep -rn "documentUrl" src --include=*.ts | grep -v "\.test\.ts"
```

Every remaining hit should be a reader (`sign.ts`, `export/index.ts`) or the schema — never a
write. If a writer appears, this gate has moved and the row must be re-assessed. If the pipeline
is built, close `docs/known-limitations.md` 2.6 first: a repeat embedded-sign call dead-ends the
homeowner because `signatureId` is not persisted, and the ledger's stated trigger for that fix is
"before the PDF pipeline lands".

**Governance.** The in-house signature path is now recorded as a deliberate commodity build in
`specs/001-estimate-to-cash/plan.md`'s Complexity Tracking, as principle V requires — until the
final review that table read "No constitution violations — table intentionally empty", so the
product's actual signature mechanism had never been reviewed as the commodity build it is. This
gate is where that decision gets closed one way or the other.

- [ ] Decided and, if built, verified — date:

### 0.3 Real one-time-code delivery replaces the `0000` stub (FR-013a)

**Why.** In stub mode any holder of the link can sign. Signatures carry link-possession-level
evidence only. The delivery code (`otp_sms`, `otp_email`) is fully built — 6 digits, CSPRNG,
hashed at rest, 10-minute TTL, 5-attempt cap, constant-time comparison. This is a configuration
and verification gate, not a build gate.

**Verify.**

- [ ] Every live company's `company.sign_verification_mode` is `otp_sms` or `otp_email`, not `stub`
- [ ] The chosen channel is actually configured for each — an `otp_sms` company with no Twilio, or
      an `otp_email` company with no verified Resend domain, **fails closed and dead-ends signing**
      with no explanation. Nothing checks this today
- [ ] `NODE_ENV=production` is set in the production environment. This is the entire production
      guard on the stub: `assertStubModePermitted()` throws only when `NODE_ENV === "production"`
- [ ] `SIGN_VERIFICATION_MODE` is **not** set to `stub` in production
- [ ] A real code arrives on a real phone and a real inbox, and the signature record shows the
      correct `verification_mode`

### 0.4 `APP_SECRET` set to a real random value

**Why.** Absent, the signing-grant HMAC falls back to a constant that is **committed to this
repository and therefore public**. `signingSecret()` throws in production rather than use it — but
if that guard were ever weakened, anyone reading the source could forge a signing grant and bypass
OTP entirely.

**Verify.** Set it, deploy, and confirm a signing grant issues and verifies. Then confirm that
unsetting it in a staging deploy produces the loud error, not silent failure.

- [ ] Done — date:

### 0.5 Contractor license number on customer-facing contracts

**Why.** **License display on contracts is legally required in several US states.** The `company`
schema has no license column. A marked placeholder was correctly rejected as worse than omission
on a live legal document.

**Verify.** Get a legal answer for the states the beta cohort operates in. If required: migration,
settings field, and letterhead placement.

- [ ] Legal check done — date, outcome:
- [ ] Built if required — date:

### 0.6 Privacy policy and terms links point somewhere real

**Why.** The hosted lead form's SMS-consent copy links to `/privacy-policy` and `/terms`. Both
routes now resolve, but to pages whose entire content is a statement that the operating company
must replace them — the link is no longer dead, and that is all that changed. Carriers require a
privacy-policy link as part of the 10DLC campaign application, and the consent language must match
what was submitted. **This gate stays open until real policies are published at those two
addresses.**

**Verify.** Real URLs, live pages, and the same copy in the Twilio campaign application.

- [ ] Done — URLs:

### 0.7 Placeholder identities removed from the legal path

**Why.** `Unknown signer` and `unknown@example.com` can reach a signature record. A legal record
carrying a placeholder identity is not a legal record.

**Verify.** Trace every path that writes `signature_record.signer_name` / `signer_contact` and
confirm none can produce a placeholder. Add a constraint if one is missing.

- [ ] Done — date:

---

## Tier 1 — Money

### 1.1 Stripe live mode

**Why.** Test-mode keys take no money.

**Verify.** Live keys in the production environment only. Preview and staging stay on test keys.

- [ ] Done — date:

### 1.2 **Both** Stripe webhook endpoints registered, with both secrets configured

**Why.** This is the one most likely to be missed and the most expensive when it is. Deposits are
**direct charges on the contractor's connected account**, so every event the app processes —
`payment_intent.succeeded`, `payment_intent.processing`, `payment_intent.payment_failed`,
`charge.refunded`, `account.updated` — is a **Connect application event** signed with
`STRIPE_CONNECT_WEBHOOK_SECRET`. Configure only the platform endpoint and **the app silently never
learns a deposit succeeded.** The platform endpoint will look like it is working.

**Verify.**

- [ ] Platform endpoint ("Your account") → `/api/webhooks/stripe`, secret in `STRIPE_WEBHOOK_SECRET`
- [ ] **Connect endpoint ("Connected accounts")** → the same route, secret in
      `STRIPE_CONNECT_WEBHOOK_SECRET`
- [ ] Take a live-mode deposit and confirm the `webhook_events` row shows
      `verified_secret = 'connect'` and the payment reaches `succeeded`

### 1.3 `derivePaymentMethod` verified against a live Stripe sandbox

**Why.** It reads the event's own `payment_method_types`, which reflects what was **configured** at
PaymentIntent creation (both card and ACH), not what the homeowner actually used. It therefore
**systematically mislabels** card versus bank transfer. `method` is a display and audit field —
`status`, the money-critical field, is never affected — but the contractor's record of how they
were paid can be wrong.

**Verify.** Pay one deposit by card and one by ACH in a live sandbox. Confirm `payment.method`
matches reality for both. Fix the derivation if it does not.

- [ ] Card verified — date:
- [ ] ACH verified — date:

### 1.4 The stuck-payment path is proven

**Why.** `markPaymentProcessingStuck` and the exhausted-retry failure path are untested, and the
Inngest payload shape is unverified. The constitution names silent failure on money data a release
blocker, and this is precisely the code that prevents it.

**Verify.** Force an exhausted retry in a staging environment and confirm the record shows a
visible failure state and the responsible user is notified.

- [ ] Done — date:

### 1.5 The succeeded handler cross-checks the amount

**Why.** The handler ignores the event's `amount`. Nothing verifies that the amount charged is the
amount owed.

**Verify.** Add the check, or record an explicit decision not to and why.

- [ ] Done or decided — date:

### 1.6 Deposit and application-fee configuration is bounded

**Why.** Deposit percentage and fee bps are uncapped at the configuration layer. Founder-configured
during the invite-only beta, so the exposure is low — but it must not survive into self-serve.

- [ ] Capped, or explicitly deferred with self-serve as the trigger

---

## Tier 2 — Messaging compliance

### 2.1 A2P 10DLC brand and campaign approved

**Why.** Unregistered A2P traffic is filtered or blocked by carriers. Speed-to-lead — the entirety
of user story 3 — does not work. Non-compliant messaging is a constitution-level release gate.
Lead time is **2–6 weeks**; nothing about this can be compressed at the end.

**Verify.** The tracker in `docs/ops/10dlc.md` is the single source of truth. Every row must read
approved:

- [ ] Legal business entity details finalized
- [ ] Brand registration submitted and approved
- [ ] Campaign application submitted (Customer Care + Account Notifications) and approved
- [ ] `TWILIO_MESSAGING_SERVICE_SID` linked to the approved campaign
- [ ] Lead-form consent copy matches the campaign application exactly

### 2.2 Twilio webhook verification works behind the real proxy

**Why.** `verifyTwilioSignature` signs `request.url`. Behind a proxy that rewrites host or protocol,
the reconstructed URL will not match what Twilio signed, and **valid webhooks false-reject**. That
means inbound texts and STOP replies silently stop arriving. On a TCPA surface.

**Verify.** Send a real inbound text to the production number and confirm it threads onto the lead.
Send STOP and confirm the opt-out applies. If it fails, configure a canonical URL.

- [ ] Inbound verified — date:
- [ ] STOP verified — date:

### 2.3 Quiet hours use a real timezone

**Why.** Quiet hours are interpreted in **UTC**. There is no `company.timezone` column. For a
US company that is 5–8 hours wrong, which means non-transactional messages can send in the middle
of the night. Acknowledgment texts are transactional and correctly exempt.

**Verify.** Add a timezone column and interpret the window in company-local time, or disable
non-transactional automated sending until it exists.

- [ ] Fixed or disabled — date:

### 2.4 No unresolved contested sender numbers

**Why.** Every unresolved row is a tenant that receives no inbound SMS at all — including STOP —
and there is **no in-app signal telling them so**.

**Verify.**

```sql
select * from contested_twilio_number_claim where resolved_at is null;
```

- [ ] Returns zero rows
- [ ] The resolution procedure includes **notifying** the affected company, not waiting for them to
      notice. See `docs/ops/runbooks.md` §4

### 2.5 Outbound SMS delivery status actually updates

**The defect this row was opened for is fixed** (`cb9c6f9`, `docs/known-limitations.md` 4.11).
`/api/webhooks/twilio` deduped on `MessageSid`, which identifies the **message**, not the event, so
`ingestWebhookEvent`'s `ON CONFLICT (source, event_id) DO NOTHING` discarded every callback after
the first as a replay and a text that Twilio failed to deliver showed as `sent` forever. The id is
now composed per event in `src/app/api/webhooks/twilio/event-id.ts` — `<sid>:<status>`, lowercased
— so `handleStatusCallback` runs on every transition. Replay protection is unchanged.

**The row stays open because the code being right is not the same as the wire being right.** No
Twilio callback has ever reached this app from a real account; the lifecycle is proven only against
a test that drives the real key through the real ingest into the real job.

**Verify.** Send a real outbound message to a real handset and confirm the `message` row reaches
`delivered`. Then send to a known-bad number and confirm it reaches `failed` with an `error_code`.
If either sticks at the first status, check the composed id on the `webhook_events` rows before
looking anywhere else.

- [ ] `delivered` observed on a real send — date:
- [ ] `failed` + `error_code` observed on a bad number — date:

### 2.6 A real, verified sending domain for email

**Why.** The `from` address is a hardcoded placeholder in two places. Unverified-domain mail bounces
or lands in spam — and `otp_email` mode cannot deliver a real one-time code from it.

- [ ] Domain verified in Resend, `from` promoted to an env var — date:

---

## Tier 3 — AI governance

### 3.1 Golden eval set at ≥30 expert-verified cases

**Why.** There are **10** cases today. Composition has been domain-reviewed by hand; expected
*quantities* are formula-derived — generated by running the real evaluator — which means for
quantities the set validates the implementation against itself. It proves harness/formula/golden
coherence. It does not prove the numbers are right.

**Verify.** Grow to ≥30 cases from real design-partner jobs, with quantities from the partner's own
approved estimate, not from our evaluator. Process is in `evals/README.md`.

- [ ] ≥30 cases — count, date:
- [ ] Quantities expert-sourced, not formula-derived, on at least 30 — date:

### 3.2 Explicit partner consent for eval use

**Why.** Constitution VII: contractor pipeline and pricing data is never disclosed. A golden case
built from a real job contains a real roof and a real price book.

**Verify.** The design-partner agreement carries an explicit eval-use clause, and each contributed
case names the consenting partner.

- [ ] Clause in the agreement — date:
- [ ] Every case's provenance recorded — date:

### 3.3 SC-002 ≥80% acceptance gate met before AI drafting defaults on

**Why.** The gate is fully implemented and enforced server-side: owner-only, minimum sample of 20
dispositioned lines, ≥80% acceptance over the trailing 90 days, audited with gate evidence, and the
rollup table is append-only. The number is only trustworthy because two proven Critical defects in
its measurement were fixed — a rejection path that bypassed it, and an accepted-then-rewritten line
that stayed counted as accepted.

**Verify.** Per company, in **Settings → AI drafting**: the masthead reads **Gate met**, and the
"AI drafting default-on" checkbox is unlocked.

- [ ] Gate met per company — list:

### 3.4 The default-on flag is actually read by something

**Why.** `company.ai_drafting_default_on` is written by that gated toggle and read only by its own
dashboard. **No drafting flow consults it.** If default-on drafting ships without wiring the
reader, the SC-002 gate governs nothing at all.

**Verify.** When default-on drafting is built, grep for the flag and confirm the drafting entry
point reads it. Until then, do not describe the gate as controlling behavior.

- [ ] Wired, or not yet applicable — date:

### 3.5 Prompt-injection hardening for catalog text

**Why.** Price-book item names and notes are interpolated into the model prompt without delimiter
hardening. Low exposure while the founder controls every price book; not low once contractors
import their own at scale.

- [ ] Hardened, or deferred with self-serve as the trigger

### 3.6 Constitution VI — `job_actuals` has never been written

**Why.** Constitution VI is not a nicety, it is a principle: *"Every completed job MUST write
actuals (`job_actuals`) alongside its original estimate lines, and every AI disposition
(accepted / edited / rejected) MUST be logged. This learning loop is the product's moat: it is
never optional telemetry, and no feature may bypass it."* The disposition half is fully built.
The actuals half **has zero non-test writers** — the only inserts in the repository are in
`src/db/schema/ai.test.ts`. The table is created, indexed, RLS-scoped and locked append-only
(migration `0034`), and it is empty everywhere.

This is a slice boundary, not a bug: this slice's money path ends at the deposit, so no job can
complete. It is recorded here anyway because a principle nothing implements is exactly the kind
of thing that gets quietly re-classified as "shipped" once the table exists. **Calibrated AI
estimating is sold on a loop that is currently open at one end.**

**What must exist before the principle is satisfied.** All four, not a subset:

- [ ] A job-completion event — something in the product that marks a job done and is the moment
      actuals are owed. Nothing in this slice has one.
- [ ] A writer that inserts `job_actuals` rows keyed to the ORIGINAL `estimate_id` /
      `estimate_line_id`, with `source` `qbo` or `manual`. Per-line, not per-job totals — the
      moat is line-level estimate-versus-actual, and the schema is already shaped for it.
- [ ] A deliberate follow-up migration if any correction flow is needed: `0034` revokes UPDATE
      and DELETE and installs an append-only trigger, so a mistyped actual cannot be edited
      today. Decide append-a-correction versus relax-the-lock **before** the first row lands.
- [ ] A reader that closes the loop — the estimate-versus-actual comparison that feeds
      calibration. A write path with no reader satisfies the letter and not the point.
- [ ] An export folder for `job_actuals`, in the SAME change that gives it a writer, or
      constitution VII's portability guarantee silently narrows. This is now enforced rather
      than remembered: `job_actuals` sits in `EXPORT_DELIBERATELY_OMITTED`
      (`src/modules/export/index.ts`) purely because it is empty for every tenant, and
      `src/modules/export/coverage.test.ts` goes red the moment the exemption is removed
      without a folder replacing it.

- [ ] Not yet applicable (no job-completion flow in this slice) — re-checked on the slice that
      closes a job. Date re-checked:

### 3.7 Constitution IV — `.t-tap` is 44px and the field slice needs 48px

**The ruling, so it is not re-litigated.** Constitution IV requires "minimum 48px touch targets",
and the subject of that sentence is **field surfaces** — the same sentence also requires gloves,
sunlight legibility, camera and voice as primary inputs, English/Spanish, and a visible
offline/sync indicator. That is one scoped requirement list, not five free-standing rules. This
slice ships **no field surface** (the field PWA is Phase 2, and Spanish and offline status arrive
with it), so principle IV does not govern the surfaces here, and 44px — WCAG 2.5.5 Level AAA and
Apple's HIG — is the correct standard for a homeowner's phone and the office UI. `.t-tap` is
`2.75rem` deliberately, and the reasoning is recorded at the class itself
(`src/app/globals.css`) and in `DESIGN.md`, which is where someone would otherwise inherit it by
reflex.

**What is NOT settled**, and is the reason this row exists: `.t-tap` is the design system's tap
token, so the field slice inherits 44px unless someone acts. That is exactly where the
constitution does apply, and 4px now is cheaper than a re-litigation later.

- [ ] The field slice raises `.t-tap` to `3rem` for field surfaces, or adds a `.t-tap-field`
      sibling at `3rem` and uses it on every field control. Date:
- [ ] The rest of principle IV re-checked for that slice at the same time: ≤3 taps to any capture
      action, camera/voice primary, English/Spanish selectable, visible offline/sync status. All
      four are absent today and correctly so — there is no field surface — and all four become
      binding the moment one exists.

---

## Tier 4 — Data and the export guarantee

### 4.1 The export guarantee verified end to end

**Why.** It is a contractual promise and an anti-lock-in differentiator. The round trip is proven
in-process, but the end-to-end spec **has never run** — it needs R2 credentials.

**Verify.** Request an export from **Settings → Export** on a real company, download the bundle,
open it, and confirm it contains that company's customers, properties, leads, estimates,
proposals, contracts, payments, and the media manifest.

- [ ] Done — date:
- [ ] Confirm `property_photo` metadata is present, or record that it is manifest-only

### 4.2 Export memory is acceptable for the largest live tenant

**Why.** Peak memory still scales with tenant size: the per-entity JSON and CSV strings, the
accumulated zip entries, and the final concatenation are all O(dataset). True chunk-scaled memory
needs a streaming zip writer plus R2 multipart upload — a deliberate deferral. The export
guarantee matters most to exactly the large tenants this could fail for.

**Verify.** Run an export against the largest tenant and watch memory. Record the row count it
succeeded at.

- [ ] Measured — largest tenant, row count, peak memory:

### 4.3 R2 bucket is private and stays private

**Why.** It holds every tenant's photos, imports, logos, signed contracts, and export bundles
behind nothing but a `companyId/` key prefix. R2's public-access setting is per **bucket**, not per
prefix. A public bucket turns any known key into an anonymous cross-tenant read.

**Verify.**

- [ ] No public access and no public custom domain on the bucket
- [ ] `grep -rn "R2_PUBLIC_URL" src` returns only the two warning comments
- [ ] Object versioning enabled before real customer documents land

### 4.4 Legacy logo rows re-uploaded

**Why.** Rows holding a full public URL from the removed `R2_PUBLIC_URL` era render no logo, because
presigning refuses absolute URLs. Expected to affect nothing real — **but it must not be
discovered after the first real customer onboards.**

- [ ] Checked and cleared — date:

### 4.5 A property address can be corrected

**Why.** It cannot be today. There is **no `updateProperty` function anywhere in
`src/modules`** — confirm with `grep -rn "updateProperty" src` — and no UI exposes one. The only
writes to `property` after creation are the geocode job's status/lat/lng and a customer re-point
on merge. A sales rep who types `123 Oakk St` on a manual lead can never fix it, and an
SMS-origin lead is created with a deliberate placeholder (`Address unknown — captured from
inbound text`, `Unknown`/`XX`/`00000`) that is equally permanent. The workaround is a second
property, which splits the accreted history constitution I says properties are for; a lead
recorded against the wrong property is also a geocode that can never succeed.

This was recorded as an inbound-SMS problem (`docs/known-limitations.md` 4.6). It is universal,
and it was never carried into this checklist despite being marked launch-blocking.

**Verify.** Build an edit path — a domain function with an audit row carrying the pre-image, like
every other correction in the product — and prove a typed address can be corrected on a manual
lead and on an SMS-origin lead, with the geocode re-running after the change.

- [ ] Built — date:
- [ ] Or: accepted for the beta cohort in writing, with the founder correcting addresses directly
      in the database on request — date, and who was told:

---

## Tier 5 — Security

Run the full checklist in `docs/ops/security-review.md` before launch, then before every release.
These are the launch-specific rows.

- [ ] **5.1** Content-Security-Policy, HSTS, `X-Frame-Options`, and `Referrer-Policy` configured.
      `next.config.ts` has no `headers()` block today. This is a page that renders a homeowner's
      contract and takes a card number.
- [ ] **5.2** Sentry `tracesSampleRate` reduced from the hardcoded `1.0`, with an env override.
- [ ] **5.3** `DEV_COMPANY_ID`, `DEV_USER_EMAIL`, `DEV_USER_ROLE` absent from production. The
      production guard already returns `null` regardless; this is belt and braces.
- [ ] **5.4** Rate limits reviewed against real traffic — specifically the unauthenticated
      `GET /share/[token]`, which writes, and `POST /api/uploads`, which is unlimited.
- [ ] **5.5** A share-token revoke path exists, or the absence is an accepted, recorded risk.
      Tokens are stored raw, never rotate, and signed/paid links never expire.
- [x] **5.6** OTP hashing upgraded from unsalted SHA-256 to `HMAC(APP_SECRET, code)`. **Done in
      `2f9a7c3`** — `code_hash` is now `hmac-sha256-v1:<HMAC(...)>`, keyed with the same
      `signingSecret()` the signing grant uses, so a production deploy with no `APP_SECRET`
      throws loudly on every OTP request and verify instead of silently hashing under the public
      dev constant. Left here, checked, rather than deleted: `APP_SECRET` must actually be set in
      production, and that is still a founder action on `docs/ops/services.md`.
- [ ] **5.7** `/security-review` run against the branch (the second half of T077).

---

## Tier 6 — Operations

### 6.1 Every external service provisioned

Nothing is provisioned. Work through `docs/ops/services.md`; each row is founder action.

- [ ] Neon · [ ] Vercel · [ ] Cloudflare R2 · [ ] Inngest · [ ] Clerk · [ ] Stripe (+ Connect)
- [ ] Dropbox Sign · [ ] Twilio · [ ] Anthropic · [ ] Google Maps · [ ] Resend · [ ] Sentry
- [ ] PostHog · [ ] Wisetack (optional — the financing section simply never renders without it)

### 6.2 An invited owner can log in (`app_user.clerk_id` gets populated)

**Resolved in code** (`docs/known-limitations.md` 7.2). Provisioning still writes `clerk_id =
null`, but `getSession()` no longer dead-ends there: on the first authenticated request whose
`clerk_id` lookup misses, `bindClerkIdentity` (`src/lib/auth.ts`) binds the identity to its
pre-provisioned seat. A webhook was **deliberately not** built — a dropped or late delivery fails
in exactly the shape of the original bug (a locked-out customer with no in-product retry), while
binding on the request that needs it retries on every subsequent request and adds no new public
route, secret or signature-verification path. Four guards make it safe to grant a human access to
a tenant: the tenant comes from Clerk's active org (membership Clerk enforces), only a
Clerk-**verified** email selects the seat, the write is a guarded `UPDATE … WHERE clerk_id IS
NULL` with a rowcount check, and it writes an `app_user/clerk_identity_bound` audit row.
`src/lib/auth.bind.test.ts` pins all of it against real Postgres, including that a second identity
holding the same verified address cannot take the seat over.

**Still a launch gate**, because none of it has run against a real Clerk account (`8.6`):

- [ ] Live login smoke test passed — invite → accept → session resolves → the office UI loads with
      the right company and role — date:
- [ ] Confirmed the `app_user/clerk_identity_bound` audit row was written for that login — date:
- [ ] A user who is a member of **two** Clerk organizations is either not created, or the
      `app_user.clerk_id` global unique index is revisited. Today the second bind fails closed
      (Sentry event, no session) rather than granting the wrong tenant.

### 6.3 Migration hazards handled

- [ ] **0032 — 67 indexes without `CONCURRENTLY`**. Each takes a SHARE lock that blocks writes to
      its table. Run it before the database has meaningful data, or schedule a maintenance window.
      Never inherit the pattern for post-launch index additions.
- [ ] **0031 — edited in place after authoring.** Any environment that ran the earlier version will
      not re-run the corrected one: it lacks `contested_twilio_number_claim`, and its sender-number
      dedupe used the old policy, whose `updated_at` tie-break **hands a contested number to the
      attacker** in exactly the case it existed for. Confirm `select to_regclass(
      'contested_twilio_number_claim')` is non-null on every environment; if it is null, review
      every `company.twilio_number` by hand. Procedure in `docs/ops/runbooks.md` §5.
- [ ] A database snapshot is taken before any data-touching migration.

### 6.4 Backups and restore proven

- [ ] Neon point-in-time-restore retention checked and adequate (the default on lower plans is
      short)
- [ ] A restore has actually been performed and verified once, using the three checks in
      `docs/ops/runbooks.md` §6
- [ ] R2 object versioning enabled

### 6.5 Observability usable in an incident

- [ ] Sentry build-time integration wired — source maps, `withSentryConfig`, tunnel route, edge and
      middleware coverage. None of it exists today, so production stack traces will be minified.
- [ ] PostHog funnels built: `sc001_address_to_proposal`, `sc003_homeowner_completion`,
      `sc008_payment_dead_end`
- [ ] `posthog-js` wired for client-side events, or its absence accepted

### 6.6 Navigation does not 404

**Resolved for the case that opened this row** (`542ac23`, `docs/known-limitations.md` 7.13).
`/customers` was in the office nav with no route module, so a dead link sat on every office screen.
It was removed rather than built — nothing in this slice creates a customers surface, and `customer`
has neither `assigned_user_id` nor `created_by`, so a list needs an FR-021 visibility rule decided
in the domain layer first. `NAV_ITEMS` is now Today, Leads, Properties, Estimates and Proposals,
plus owner-only Settings; every one is a shipped route.

- [ ] Re-confirmed at launch that every entry in `NAV_ITEMS` (`src/app/(office)/layout.tsx`)
      resolves to a route module. This list renders on every screen, so one bad entry is a defect
      on all of them.

### 6.7 Every onboarded company replaces its baseline prices

**Why.** `pnpm provision` now seeds the industry-baseline catalog and the "Standard Asphalt
Replacement" assembly, so a new company can draft an estimate on day one. Those numbers are
**not the contractor's costs**, and constitution VI forbids presenting them as if they were.
The product enforces the label three ways — `baseline_labeled: true` on the row, an "Industry
baseline" chip in Settings → Price book, and an FR-008 block that refuses to generate a proposal
from a baseline-priced line regardless of review state. That means a company that never replaces
them cannot send anything: the gate is a hard stop, not a nudge. Confirm it lands as onboarding,
not as a support ticket on the first proposal.

**The procedure this row assumes now works** (`5c77901` / `2dc19a8`, `docs/known-limitations.md`
7.17 and 5.7). It did not before: nothing in the product could clear `baseline_labeled`, so a
contractor told to "put your own numbers in" did exactly that and still could not send. Editing a
seeded row's **unit cost or markup** in Settings → Price book now retires the label, the tag and
the FR-008 block together, and so does a CSV import that matches the same name and unit with
update-in-place selected. Two things deliberately do **not** clear it, and onboarding has to say
both out loud:

- **A name or SKU edit alone.** Renaming a row, or filling in the part number you order it by, does
  not make the cost under it yours. Type a real cost.
- **Delete item.** An estimate line keeps the price it was built with, so deleting the catalog row
  leaves the industry-baseline *number* on the line — it still blocks, correctly. A line already
  drafted from a seeded row is cleared by repricing that row, or by striking the line and adding
  the work back against your own item.

- [x] Fix decided and shipped — `updatePriceBookItem` clears `baseline_labeled` on a genuine
      reprice; `origin` is left as `baseline` (provenance, not a claim about whose number it is).
      No "these are my numbers now" button was added: typing your own cost IS that action.
- [ ] Onboarding walks each company through Settings → Price book and their own numbers, and says
      the two exceptions above rather than letting a contractor discover them at **Create proposal**
- [ ] Assemblies: the founder confirms "Standard Asphalt Replacement" matches how this
      contractor actually works, or authors a replacement by script. There is no in-product
      assembly editor (`docs/known-limitations.md` 7.15).

### 6.8 The federal opportunity extract has actually been downloaded once

**Why.** `federalOpportunityAdapter.defaultBaseUrl` is
`https://sam.gov/api/prod/opps/v3/opportunities/archive/ContractOpportunitiesFullCSV.csv`, and it
was written from the extract's **published description**, not from a request — the build
environment has no network. Its path, its availability without a key, and the exact spelling of
every column name in `COLUMNS` (`Department/Ind.Agency`, `ResponseDeadLine`, `PopState`, `Active`,
`Type`, `Link`) are all unverified, and the name says FULL archive while
`refreshOpportunities` runs inside the user's request by design (contracts/events.md D13: there is
no job).

The product's answer today is to seed the source **switched off**:
`OpportunitySourceAdapter.endpointVerified` is `false`, `syncApprovedSourcesInTx` copies it into
`opportunity_source.enabled`, and the opportunities page says in as many words that no source is
switched on and why. So the feature is inert rather than experimental, and the first contractor to
press Refresh is not the experiment. The read is also bounded rather than uncapped — streamed,
refused past 64 MB by name, on a 30-second `AbortSignal` — so a wrong guess is a sentence on a page
instead of a dead worker.

**This row closes when all four artefacts exist, in one change.** A claim is not one of them.

- [ ] A human downloads the extract once, from a browser, and records **the final URL after
      redirects**, the HTTP status, the `Content-Length` and the `Content-Type`. The final URL
      matters on its own: the seam sets `redirect: "manual"` and refuses to follow a 3xx, because
      the approved list names a host a person approved and a host named by a response is not one.
- [ ] The **header row** of that download is checked in as a second fixture beside
      `src/integrations/opportunity-sources/fixtures/federal-bulk-extract.csv`, and
      `federal.test.ts` gains a case asserting every value in `COLUMNS` appears in it. That is the
      three lines that turn "documented default" into "verified endpoint".
- [ ] The measured `Content-Length` sets `MAX_EXTRACT_BYTES`
      (`src/integrations/opportunity-sources/index.ts`) with a stated multiple, written beside the
      number. If the archive turns out to be far larger than a request can carry, the right answer
      is a daily or filtered extract as `defaultBaseUrl`, not a bigger ceiling.
- [ ] The recorded URL becomes `defaultBaseUrl`, `endpointVerified` becomes `true`, and the source
      is therefore seeded enabled — **in the same change**, so no window exists where an enabled
      source points at an address nobody fetched.

**And one thing this row does not cover.** `opportunity_source.enabled` and `base_url` have no
interface (`docs/known-limitations.md` 11.2): they can only be changed by a database write. Until a
source-management surface exists, flipping `endpointVerified` is what switches the feature on for
**new** companies, and companies provisioned before it need the `UPDATE` run against them.

---

## Tier 7 — Evidence

The rows that determine how much everything above is worth.

### 7.1 A sweep for assertions that cannot fail

**Why.** Two vacuous assertions were caught during the build — a payment race test asserting on
calls nobody counted, and an export fixture seeding none of the three columns it checked. The
ledger's own words: **"A green suite is evidence only where the test can fail."** Any claim resting
on such an assertion is unverified, and we do not currently know how many there are.

- [ ] Sweep done — date, findings:

### 7.2 The Playwright suites run green at least once

**Why.** Every end-to-end spec is environment-gated and **has never executed**: golden path, lead
intake, export, payment retry. Those four journeys are the product.

- [ ] `golden-path.spec.ts` green — date:
- [ ] `lead-intake.spec.ts` green — date:
- [ ] `export.spec.ts` green — date:
- [ ] `payment-retry.spec.ts` green — date:
- [ ] `E2E_ENABLED` set to `true` in CI so they stay green

### 7.3 Audit-trail wiring verified in a real environment (T089)

**Why.** The cross-cutting drive covers all 58 `(entity_type, action)` pairs and inverts the
pre-image requirement into a rule, and it caught a real bug (deposit → won was never audited). Its
honest limit: **a brand-new mutation path nobody adds to the drive is invisible.**

- [ ] `pnpm test` green including `src/modules/audit/wiring.test.ts`
- [ ] Spot-checked against a real environment: sign a contract, take a deposit, move a lead stage,
      and confirm each wrote an audit row with a previous value and the right actor

### 7.4 The performance budget actually measured

**Why.** p75 interaction under 100 ms is stated as a commitment, not an aspiration. The fixes
landed; the **measurement never ran**.

- [ ] p75 measured via PostHog against a real build — result:
- [ ] Lighthouse run on the office and share surfaces — result:

### 7.5 The interface seen running

**Why.** The visual world's screenshots came from a render harness that was never committed and has
since been deleted, in an environment with no database. Primitives, tokens, type, and CSS were
genuinely verified; page-level composition was a faithful mirror, not the executed page. There was
also **no comp round and no approval point** — the written first-viewport descriptions were the
comp.

- [ ] A real screenshot pass against a seeded database — date:
- [ ] The founder has approved the actual rendered product, not a description

### 7.6 Accessibility verified

- [ ] `aria-current` on navigation; the skip link moves focus in Safari
- [ ] The "Needs first touch" escalation flag is not hover-only — it is the FR-003 mechanism and
      today it is discoverable only with a mouse
- [ ] Merge buttons are individually labeled. They are identical today, on an irreversible action
- [ ] Copy-link success and failure are announced

---

## Tier 8 — Triage the rest

- [ ] **8.1** Every item in `docs/known-limitations.md` has been read and triaged. Each one is
      either fixed, or a conscious accepted risk with a named trigger for revisiting it.
- [ ] **8.2** Every item in that document marked "Blocks launch: **Yes**" appears somewhere above.
      If one does not, this checklist is incomplete — add it.
- [ ] **8.3** Design partners have been told, in writing, what is not built. Specifically: no
      measurement-provider ordering, no PDF export, no repair-job AI drafting, no field app, no
      scheduling or accounting sync, and refunds are issued from their own Stripe dashboard.

---

## Sign-off

Public launch requires every Tier 0, 1, and 2 row complete, and an explicit written decision on
every remaining unchecked row. "We'll get to it" is not a decision.

| Tier | Complete | Date | Notes |
| --- | --- | --- | --- |
| 0 — Legal and financial validity | ☐ | | |
| 1 — Money | ☐ | | |
| 2 — Messaging compliance | ☐ | | |
| 3 — AI governance | ☐ | | |
| 4 — Data and export | ☐ | | |
| 5 — Security | ☐ | | |
| 6 — Operations | ☐ | | |
| 7 — Evidence | ☐ | | |
| 8 — Triage | ☐ | | |

Launch approved by: ______________________ Date: __________
