# Security review checklist

Spec task **T077**, documentation half. The code half shipped in the Polish backend pass; this is
the standing checklist to re-run **before every release**, and in full before the first real
customer.

Everything below was read out of the code on this branch. When the code and this document
disagree, the code is the truth and this document is the bug — fix it here and note the date.

How to use it: work top to bottom, run the stated verification, and record pass/fail. A checklist
you skim is not a checklist.

---

## 1. Tenant isolation (RLS)

The rule: **tenant isolation is enforced by the database, not by application code.** Grants are
not the mechanism; row-level security is.

| # | Check | How to verify |
| --- | --- | --- |
| 1.1 | Every tenant table has RLS enabled and a `*_tenant_isolation` policy | `pnpm test` — `src/db/rls-coverage.test.ts` is an invariant test that fails if any tenant table is missing one |
| 1.2 | Every tenant table is declared through `tenantTable()` in `src/db/schema/tenant.ts` | Grep for `pgTable(` in `src/db/schema/` — the only legitimate raw uses are the non-tenant tables in 1.5 |
| 1.3 | The policy predicate is unchanged | `tenantIsolationExpr` in `src/db/schema/tenant.ts`: `company_id = nullif(current_setting('app.company_id', true), '')::uuid`. The `nullif(..., '')` is load-bearing — after `SET LOCAL` reverts, the GUC reads back as an empty string, not NULL |
| 1.4 | `withCompany` still validates the company id and sets the role | `src/db/tenancy.ts` — UUID regex check, then `set_config('app.company_id', $1, true)` with the id as a **bound parameter**, then `set local role app_user`. The `SET LOCAL ROLE` is required because a table owner bypasses non-forced RLS |
| 1.5 | The two non-tenant tables are still fully locked out of `app_user` | `webhook_events` (`REVOKE ALL`, migration 0008) and `contested_twilio_number_claim` (`REVOKE ALL`, migration 0031). Neither needs a policy because `app_user` has zero privileges on them |
| 1.6 | The raw database client is still lint-blocked | `pnpm lint`. `eslint.config.mjs` restricts imports of `**/db/client` with the message "the raw DB client bypasses tenant scoping (RLS)". The only exempt directory is `src/db/**` |
| 1.7 | `src/db/index.ts` still exports only `withCompany`, `withoutTenant`, and types | Read it. No raw handle may be re-exported |
| 1.8 | Every `withoutTenant` call site is still in a sanctioned category | `grep -rn "withoutTenant" src --include=*.ts \| grep -v test` and compare to §1.9 |
| 1.9 | Sales-role scoping still works | `src/lib/auth.test.ts` and `src/modules/ai/scope.test.ts`. `scopedToAssignments` returns no filter for `owner_office`, ORs `assigned_user_id` with `created_by` for `sales`, and **throws** if the table has neither column rather than silently returning everything |

### Sanctioned `withoutTenant` categories

`withoutTenant` is the one privileged path through the public database API and is deliberately
greppable. These are the only legitimate reasons for it:

1. **Pre-tenant context** — Clerk organization → company mapping at login (`src/lib/auth.ts`),
   company-slug lookup on the public lead form.
2. **Capability surfaces with no session** — the share link and its actions (`share.ts`,
   `share-actions.ts`, `otp.ts`, `sign.ts`, `pay.ts`, `connect.ts`).
3. **Non-tenant tables** — `webhook_events`.
4. **Cross-tenant system jobs** — `src/jobs/payments.ts`, `signing.ts`, `sms.ts`,
   `proposal-expiry.ts`, `src/modules/ai/rollup.ts`.
5. **Out-of-app scripts** — `src/db/migrate.ts`, `src/db/seed.ts`, `scripts/provision-company.ts`,
   which build their own connection and run as the connection's own role.

**The rule that makes category 2 safe:** resolve by capability, then re-scope every downstream read
and write by the **resolved row's own `company_id`** — never by anything the caller supplied. If a
new share-surface function takes a `companyId` argument from the request, that is a finding.

---

## 2. Rate limits actually in force

There is no rate-limiting library and no middleware. Every limit is a database count, implemented
inline in the domain module that owns the action. The rationale (stated in
`src/modules/proposal/share-actions.ts`) is that an in-memory counter is wrong the moment the app
runs on more than one serverless instance.

**Verify each row against the code before signing off. Do not trust this table on its age alone.**

| Route | Limit | Window | Keyed on | Implemented in |
| --- | --- | --- | --- | --- |
| `POST /api/forms/[companySlug]/leads` | 5 per IP **and** 5 per contact fingerprint | 1 h rolling | company × IP, company × fingerprint | `src/modules/crm/leads.ts` |
| `POST /api/share/[token]/otp/request` | 10 (OTP counter only) | 1 h rolling | proposal | `src/modules/contract/otp.ts` |
| `POST /api/share/[token]/otp/verify` | 10 (OTP counter only) | 1 h rolling | proposal | `src/modules/contract/otp.ts` |
| `POST /api/share/[token]/sign` | 20 (shared) | 1 h | proposal | `src/modules/contract/sign.ts` |
| `POST /api/share/[token]/pay` | 20 (shared) | 1 h | proposal | `src/modules/payment/pay.ts` |
| `POST /api/share/[token]/select-option` | 20 (shared) | 1 h | proposal | `src/modules/proposal/share-actions.ts` |
| `POST /api/share/[token]/question` | 20 (shared) | 1 h | proposal | `src/modules/proposal/share-actions.ts` |
| `POST /api/share/[token]/request-refresh` | 20 (shared) | 1 h | proposal | `src/modules/proposal/share-actions.ts` |
| `POST /api/export` | 1 concurrent (DB-enforced) + 5 per day (best effort) | 24 h | company | `src/modules/export/index.ts` |

Mechanics worth knowing:

- The **shared share-surface limiter** counts this proposal's own mutating `proposal_event` rows
  in the trailing hour: `option_selected`, `question_asked`, `refresh_requested`, `otp_requested`,
  `otp_verified`, `signed`, `declined`, `sign_failed`, `payment_started`. `viewed` is deliberately
  **not** counted, so page views do not consume a homeowner's budget.
- **The two OTP routes do not call the shared limiter.** `src/modules/contract/otp.ts` defines and
  uses its own `assertNotRateLimited` — 10/hour over `otp_requested`/`otp_verified` only, message
  "Too many verification attempts on this link — try again later." The shared 20/hour limiter is
  never invoked on `/otp/request` or `/otp/verify`. The relationship is one-directional: the events
  those routes write *do* count towards the shared budget that `/sign`, `/pay`, `/select-option`,
  `/question` and `/request-refresh` read, so heavy OTP use can exhaust the shared allowance for
  the other five routes — but the OTP routes themselves are capped at 10, not at 10-and-20.
- The **lead-form limiter** counts `audit_log` rows (`entity_type='lead'`, `action='created'`)
  matched on `new_value->>'clientIp'` and, independently, `new_value->>'dedupeFingerprint'`. IP is
  derived anti-spoof: `x-vercel-forwarded-for`, else the **last** `x-forwarded-for` hop, else
  `x-real-ip`, else `"unknown"`.
- The **export concurrency rule** is a real database partial unique index on `(company_id) WHERE
  status IN ('queued','building')`. The 5-per-day rule is a racy COUNT and says so in its own
  comment.

### Routes with NO rate limit — accept these knowingly

Each of these is a deliberate current state, not an oversight that has been missed. Re-confirm at
each release that the exposure is still acceptable.

| Route | Exposure |
| --- | --- |
| `GET /share/[token]` | Unauthenticated, and it **writes** (a `viewed` event, a `sent → viewed` status update, an audit row). Deduped per UTC day, so repeats are cheap, but each request still assembles the full document and mints an R2 presign |
| `GET /share/[token]/pay` | Unauthenticated page render |
| `GET /forms/[companySlug]` | Unauthenticated; does a company lookup and an R2 presign per render |
| `POST /api/uploads` | Authenticated but unlimited — a signed-in user can mint unlimited 15-minute presigned PUT grants. Each grant is size-capped in its signature; the number of grants is not |
| `GET /api/notifications`, `GET /api/export/[id]` | Authenticated, unlimited |
| `POST /api/webhooks/{stripe,twilio,sign}` | Signature-gated but unlimited. Invalid-signature attempts are always persisted with `event_id = NULL` and therefore **never deduped** — an unsigned flood is an unbounded INSERT path |
| `POST /api/inngest` | Signing-key gated, unlimited |
| Share-token guessing | Unmetered. The limiter keys on a *resolved* proposal id, so attempts against non-existent tokens are never counted. The only defense is 256 bits of entropy |

---

## 3. Share tokens

| Property | Value | Where |
| --- | --- | --- |
| Entropy | **32 bytes / 256 bits**, `randomBytes(32)` | `src/modules/proposal/index.ts` |
| Encoding | base64url, 43 characters, unpadded | same |
| At rest | **Stored raw**, unique column, direct equality lookup. Not hashed, not HMAC'd | `src/db/schema/proposal.ts`, migration 0014 |
| Lifetime | Set once at send: `now + company.proposal_expiry_days`, default **30 days** | `src/modules/proposal/send.ts` |
| Enforcement | At resolve time in `resolveShareToken`, plus a daily background sweep flipping live rows past `expires_at` to `expired` | `src/modules/proposal/share.ts`, `src/jobs/proposal-expiry.ts` |
| Rotation / revoke | **None.** There is no revoke path. A new version means a new proposal row with a new token; the old token resolves `superseded` | — |

Two behaviors to check deliberately:

- **`signed` and `deposit_paid` are checked before expiry**, so a signed contract's link keeps
  rendering forever. That is intentional (a homeowner must be able to re-open what they signed) and
  it means those tokens are unbounded-lifetime bearer credentials.
- **A `draft` proposal's token resolves `not_found`.** The token exists on the row before it is
  ever sent, but it is not a live capability until a human approves and sends.

Checks:

- [ ] Token generation is still `randomBytes(32).toString("base64url")` — including in `src/db/seed.ts`.
- [ ] No log line, analytics event, or error context contains a share token.
- [ ] `company.proposal_expiry_days` is set to something defensible for each live company.
- [ ] The expiry sweep job is running (Inngest dashboard, `proposal/expiring.soon` and the sweep).

---

## 4. One-time codes and the signing grant

| Property | Value |
| --- | --- |
| Code | 6 digits, `randomInt(0, 1_000_000)` (CSPRNG) |
| At rest | **`hmac-sha256-v1:<HMAC(APP_SECRET, code)>`** (fixed in `2f9a7c3` — it was an unsalted SHA-256). The plaintext is never stored, and the digest is worthless without `APP_SECRET`, which never lives in the database. The scheme prefix keeps a pre-fix bare-hex row identifiable rather than merely non-matching |
| TTL | 10 minutes (`OTP_CHALLENGE_TTL_MINUTES`) |
| Attempts | 5, then `attempts_exceeded` (HTTP 429) and a new code must be requested |
| Lockout | No timed lockout. The 10/hour per-proposal limiter is the cap |
| Comparison | Constant-time (`timingSafeEqual` on the hex digests) |
| Delivery | Best-effort, never throws; SMS via Twilio (5 s timeout) or email via Resend, outside any open transaction |

**The `0000` stub and its production guard.** In `stub` mode `verifyOtp` accepts exactly `"0000"`.
`assertStubModePermitted()` is called in **both** `requestOtp` and `verifyOtp` and throws when
`NODE_ENV === "production"` and `SIGN_VERIFICATION_MODE !== "stub"`.

Read that condition carefully, because the failure mode is not obvious:

- `SIGN_VERIFICATION_MODE` has **no Zod default**, so "unset" is distinguishable from an explicit
  operator decision. Unset + production = stub refused. Good.
- But `company.sign_verification_mode` **defaults to `'stub'` for every new company**. Production
  safety therefore rests entirely on `NODE_ENV=production` actually being set in the deployed
  environment. If it is not, every company silently accepts `0000`.

- [ ] Confirm `NODE_ENV=production` in the production environment. This is the whole guard.
- [ ] Confirm `SIGN_VERIFICATION_MODE` is **not** set to `stub` in production.
- [ ] Confirm every live company's `sign_verification_mode` is not `stub` before real signatures.

**The signing grant** is an HMAC capability cookie, `<proposalId>.<mode>.<exp>.<hmac>`, TTL
**15 minutes**, `httpOnly`, `secure` in production, `sameSite: "lax"`, signed with `APP_SECRET`.

`APP_SECRET` has a dev fallback constant that is committed to this repository and therefore public.
`signingSecret()` **throws** in production when `APP_SECRET` is unset, rather than returning null —
deliberately, so a misconfigured deploy reads as an urgent error and not as "OTP verification seems
flaky".

- [ ] `APP_SECRET` is set to a real random value in production.

---

## 5. Object storage (R2)

**The bucket is private by design and must stay private.** It holds every tenant's photos,
imports, logos, signed contracts, and export bundles behind nothing but a `companyId/` key prefix,
and R2's public-access setting is per **bucket**, not per prefix. A public bucket turns any known
key into an anonymous cross-tenant read.

There is deliberately **no `R2_PUBLIC_URL` variable**. Its absence is the control.

| # | Check | How |
| --- | --- | --- |
| 5.1 | `R2_PUBLIC_URL` still does not exist in code | `grep -rn "R2_PUBLIC_URL" src` returns only the two warning comments in `src/lib/env.ts` and `src/integrations/r2.ts` |
| 5.2 | The bucket has no public access and no public custom domain | Cloudflare dashboard |
| 5.3 | Keys are still `${companyId}/${purpose}/${uuid}-${sanitizedFilename}` and built in one place | `src/app/api/uploads/route.ts`. The only other server-minted key is `${companyId}/export/${exportJobId}.zip` |
| 5.4 | Both prefix guards are intact | `assertOwnedStorageKey()` in `src/lib/storage-keys.ts` (segment count, `segments[0] === companyId`, purpose allowlist, no `..`/`.`) **and** `assertKeyWithinTenantPrefix()` in `src/integrations/r2.ts` applied to `getObjectText`, `uploadObject`, `presignDownload` |
| 5.5 | Presign TTLs unchanged | PUT **15 min**; render-time media GET **15 min**; export bundle GET **7 days** |
| 5.6 | The presigned PUT still signs `content-type` **and** `content-length` | `signableHeaders` in `src/integrations/r2.ts`. Without this the route's allowlist is advisory only |
| 5.7 | `presignMediaUrl` still refuses absolute URLs | It returns `null` for anything matching `^https?://`, so a legacy stored URL can never be passed through to an `<img src>` |
| 5.8 | The export media manifest still publishes hashes, not keys | `src/modules/export/index.ts` — `mediaRef` is a truncated SHA-256 of the storage key |

Upload limits: 7 allowed content types; 25 MB global cap; per-purpose caps of photo/document 25 MB,
import 10 MB, logo 2 MB.

**Known residual, accept knowingly:** `export_job.bundle_url` stores the presigned GET URL in the
database and renders it as a plain link on the export settings page. It is tenant-scoped by RLS and
expires in 7 days, but it is a live bearer credential at rest in a column. If that becomes
unacceptable, mint the presign at request time instead of storing it.

---

## 6. Sender-number verification

A company may only send from a number the platform Twilio account actually owns. Three independent
layers, all in `src/app/(office)/settings/messaging/actions.ts` and `src/modules/company/index.ts`:

1. **Shape** — E.164 (`/^\+[1-9]\d{1,14}$/`), checked in the action **and** re-checked in the
   domain schema so no other caller can bypass it.
2. **Ownership** — `listIncomingPhoneNumbers()` pages the platform Twilio account and the number
   must be in the result. This **fails closed**: if Twilio REST credentials are absent, or the call
   throws, the number is refused, not saved. The gate uses `hasTwilioRestCredentials()` (SID +
   auth token) rather than the broader `hasIntegration("twilio")`, because the broader check left a
   window where verification was silently skipped.
3. **Uniqueness** — the partial unique index `company_twilio_number_unique`, with the 23505
   violation mapped to a clean "already in use by another company" message.

**Runtime also fails closed on ambiguity.** Inbound routing (`src/jobs/sms.ts`) does not trust the
index alone: if more than one company matches the destination number, it logs loudly and **refuses
to route** rather than guessing. Guessing would point a tenant's STOP and consent traffic — a TCPA
surface — at the wrong company.

- [ ] `select * from contested_twilio_number_claim where resolved_at is null;` returns zero rows.
      Any row is a tenant currently receiving no inbound SMS. See `docs/ops/runbooks.md` §4.

---

## 7. Webhook verification

All three routes follow: verify signature → persist raw → enqueue → 200. All comparisons are
constant-time. All three **fail closed** when their secret is unset (HTTP 503) — there is no
"skip verification when unconfigured" path anywhere.

| Source | Secret | Scheme | Replay protection |
| --- | --- | --- | --- |
| Stripe | `STRIPE_WEBHOOK_SECRET` (platform) **and** `STRIPE_CONNECT_WEBHOOK_SECRET` (Connect) — both tried, whichever validates is recorded on the row | HMAC-SHA256 over `timestamp.rawBody`; any matching `v1` accepted (rotation) | **300-second tolerance window** + `(source, event_id)` dedupe |
| Twilio | `TWILIO_AUTH_TOKEN` | HMAC-SHA1 over URL + sorted params | Dedupe only — Twilio's scheme has no timestamp. The key is composed **per event**, `<sid>:<status>` lowercased (`src/app/api/webhooks/twilio/event-id.ts`), because Twilio ships no event id of its own and every status callback about one message repeats the same sid. A sid with no status keeps the bare sid; no sid at all stays `null` and is never deduped |
| Dropbox Sign | `DROPBOX_SIGN_API_KEY` — the API key **is** the HMAC key; there is no separate webhook secret | HMAC-SHA256 over `event_time + event_type`, proof inline in `event_hash` | Dedupe on `${eventHash}:${signatureRequestId}`, never on `event_hash` alone (it is deterministic at second granularity) |

Checks:

- [ ] Both Stripe endpoints are configured and both secrets are set. Every real deposit event is
      Connect-signed; platform-only configuration means the app silently never learns a deposit
      succeeded.
- [ ] The raw request body is still used for Stripe verification (`await request.text()`), never a
      re-serialized copy.
- [ ] Invalid-signature rows are still persisted with `eventId: null` — a rotated-secret window must
      not poison the dedupe slot a correctly-signed retry needs.
- [ ] `markWebhookEventEnqueued` is still called **only after** `inngest.send` resolves, and enqueue
      failure still returns 502 so the provider retries.
- [ ] Dropbox Sign finalization still re-fetches state from the API rather than trusting
      `is_complete` / `is_declined` in the payload. A valid signature proves the body is authentic,
      not that the state is current.
- [ ] Behind a proxy, confirm `request.url` matches what Twilio signed (host and protocol). A proxy
      rewrite breaks Twilio verification.

---

## 8. Authentication and roles

Two independent layers protect office routes: Clerk middleware (`src/middleware.ts`) and a
`requireSession()` guard in `src/app/(office)/layout.tsx`. API routes additionally call
`requireSession()` / `requireRole()` themselves.

Public routes are exactly: `/`, `/sign-in(.*)`, `/share(.*)`, `/api/share(.*)`, `/forms(.*)`,
`/api/forms(.*)`, `/api/webhooks(.*)`, `/api/inngest(.*)`.

- [ ] `PUBLIC_ROUTES` has not grown. Adding a path here removes authentication from it.
- [ ] `/forms(.*)` and `/api/forms(.*)` are both still listed separately — listing only the first
      previously 404'd every anonymous form POST on Clerk-configured deploys.

**The dev session bypass.** With Clerk unconfigured, `getDevSession()` returns a session built from
`DEV_COMPANY_ID` and `DEV_USER_EMAIL` (role from `DEV_USER_ROLE`, defaulting to `owner_office`).
It returns `null` unconditionally when `NODE_ENV === "production"`, so a production deploy that is
missing Clerk keys but carrying those variables hands every anonymous visitor **nothing** rather
than an owner session.

- [ ] `DEV_COMPANY_ID`, `DEV_USER_EMAIL`, and `DEV_USER_ROLE` are absent from the production
      environment anyway. Belt and braces.
- [ ] `requireRole` is still an exact match, not a hierarchy. `owner_office` is not "sales plus" —
      each role is checked literally.

---

## 9. Input validation and boundary hygiene

- [ ] Every API route still validates its body with Zod before doing work, and every server action
      parses its `FormData` through Zod.
- [ ] `GET /api/export/[id]` still returns **404** (not 400) for a malformed id, so the id shape is
      not an oracle.
- [ ] The lead form honeypot still returns `201 {ok:true}` with nothing created — never a 422 that
      teaches a bot which field to leave blank.
- [ ] An unknown company slug still returns a generic 404 indistinguishable from any other.
- [ ] An unknown or expired share token still leaks no ids, no company identifiers, and no hint of
      which tenant it almost matched.

---

## 10. Audit trail and immutability

- [ ] `pnpm test` — `src/modules/audit/wiring.test.ts` passes. It asserts that every money, legal,
      and consent mutation writes an audit row with a previous value, and it fails when a new
      mutation is added without one.
- [ ] The database-level append-only guards are present. `audit_log` (0004), `proposal_event`
      (0015), contract immutability after signature (0018), signature-record insert lock (0019),
      `ai_event` no-delete and `job_actuals` append-only and `webhook_events` immutability (0034),
      `ai_acceptance_rollup` append-only and the `processed_at` write-once refinement (0036).
- [ ] No new code path deletes from any of those tables. The triggers will raise, but a raise in
      production is an incident, not a design.

---

## 11. Data handling

- [ ] No PII in error reports. `captureError(error, context)` forwards `context` to Sentry's
      `extra`; today the contexts carry only `stage`, `companyId`, `leadId`, `propertyId`,
      `notificationId`, `webhookEventId`, `source`, and `matchCount`. Adding a phone number, email,
      address, message body, or OTP code to a context is a finding.
- [ ] Sentry `tracesSampleRate` is `1.0` (100%). Confirm that is still what you want at real
      volume, both for cost and for what ends up in trace payloads.
- [ ] The contractor's pipeline and pricing data has not been shared with any supplier, carrier, or
      manufacturer. This is a constitutional guarantee (VII), not a preference.
- [ ] The export path works. Request one from **Settings → Export** and open the bundle.

---

## 12. Standing gaps — re-confirm each release

These are known, accepted, and unfixed. Confirm each is still acceptable rather than rediscovering
it during an incident. All of them also appear in `docs/known-limitations.md`.

1. No rate limit on the unauthenticated `GET /share/[token]` (which writes), `GET /forms/[slug]`,
   or the three webhook routes.
2. Invalid-signature webhook rows are never deduped — an unsigned flood is an unbounded INSERT path.
3. No rate limit on authenticated `POST /api/uploads`; unlimited presigned PUT grants.
4. Share-token guessing is unmetered; 256 bits of entropy is the only defense.
5. Share tokens are stored raw, never rotated, and have no revoke path. Signed and paid proposals'
   tokens never expire.
6. `export_job.bundle_url` persists a 7-day presigned URL at rest.
7. `company.sign_verification_mode` defaults to `stub`; production safety depends on `NODE_ENV`.
8. ~~OTP codes are hashed with unsalted SHA-256 over a 6-digit space.~~ **Closed in `2f9a7c3`**:
   the digest is now keyed with `APP_SECRET`, so a `code_hash` read out of a backup, a support
   query or a read replica cannot be enumerated offline. The 10-minute TTL, 5-attempt cap and
   per-proposal rate limit still stand behind it. What remains is operational, not code:
   `APP_SECRET` must be set in production, or the keyed hash throws (deliberately, loudly).
9. No Content-Security-Policy, HSTS, `X-Frame-Options`, or `Referrer-Policy` headers.
   `next.config.ts` has no `headers()` block.
10. There is no explicit CSRF token or Origin check. The app relies on Next.js server-action origin
    validation and JSON-body POSTs. The one cookie-bearing capability, the signing grant, is
    `sameSite: "lax"` and `httpOnly`, which is adequate for the POST endpoint it guards.

---

## 13. Run the automated half

```sh
pnpm typecheck && pnpm lint && pnpm test && pnpm build && pnpm evals
```

Then run `/security-review` against the branch diff, which is the second half of T077.

Record the date, the commit, and any finding below.

| Date | Commit | Reviewer | Findings |
| --- | --- | --- | --- |
| — | — | — | Not yet run against a deployed environment |
