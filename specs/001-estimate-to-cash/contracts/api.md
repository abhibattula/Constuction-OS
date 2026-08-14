# API & External Surface Contracts

The app is a single Next.js deployable. Authenticated office UI uses server actions (typed,
internal — not enumerated here). This contract covers every surface exposed to the outside
world: public pages, tokenized homeowner routes, and webhooks. All webhook handlers are
idempotent (event-id dedupe) and enqueue processing — no business logic in the request cycle.

Read the dedupe claim carefully: it is `(source, event_id)` with `ON CONFLICT DO NOTHING`, and
it is only as correct as the id each route extracts. Stripe's `event.id` is per-event, so it is
right there. Twilio's is `MessageSid`, which is per-MESSAGE, so a second callback about the same
message is discarded as a replay even when it carries genuinely new information — see the Twilio
row below and `docs/known-limitations.md` 4.11.

## Public: hosted lead form

### `GET /forms/{companySlug}`
Hosted lead-capture page (company-branded). Renders nothing tenant-sensitive beyond name/logo.

### `POST /api/forms/{companySlug}/leads`
- Body: `{ name, phone, email?, address: {line1, line2?, city, state, zip}, jobType?, notes?, smsConsent: boolean, honeypot? }`
- Behavior: rate-limited per IP; validates address (geocode job async); creates/merges
  customer+property (dedupe suggestion, not silent merge), creates lead (`source=web_form`),
  triggers `lead/created` event (ack SMS only if `smsConsent`).
- Response: `201 { ok: true }` (no tenant data leaked); `422` field errors; `429` rate limit.

## Homeowner share-link (tokenized, no account)

### `GET /share/{shareToken}`
Proposal page. States: active | expired | superseded | signed | paid | declined | not_found
(each renders its own view; expired offers "request a fresh link", which notifies the
contractor — see `POST /api/share/{shareToken}/request-refresh` below).
An **active** render logs `proposal_event: viewed`, deduped **per UTC calendar day per
token** (`(proposal_id, type='viewed', created_at >= UTC midnight)`, an existence-check-then-
insert inside the render transaction — not per session; no session exists on this surface).
The other states render without logging a view. When that insert actually happens it also
advances `proposal.status` `sent → viewed` in the same transaction (guarded `WHERE status =
'sent'`, so it can never regress a later status).

### `GET /share/{shareToken}/pay`
Deposit page for a signed proposal. Same token, same tenant scoping; hosts the
`POST /api/share/{shareToken}/pay` client secret exchange below.

### `POST /api/share/{shareToken}/select-option`
- Body: `{ tier: "good" | "better" | "best" }` → records `option_selected`, updates totals shown.

### `POST /api/share/{shareToken}/question`
- Body: `{ message }` → threads into the lead conversation; notifies assigned user.

### `POST /api/share/{shareToken}/otp/request`
- Behavior: in `stub` mode returns `{ mode: "stub" }` without sending; in real modes sends the
  code via SMS/email on file. Always logs `otp_requested`.

### `POST /api/share/{shareToken}/otp/verify`
- Body: `{ code }` — stub mode accepts exactly `"0000"`. On success issues a short-lived
  signing grant (cookie-scoped), logs `otp_verified` with the mode.

### `POST /api/share/{shareToken}/sign`
- Requires a valid signing grant (and `option_selected` state). Creates the `contract` row on
  the first call.
- Then **branches**, and the branch actually taken today is the native one:
  - **Native (the live path).** A first call with no body returns
    `{ok: true, provider: "native", contractId, awaitingCapture: true}` — render the typed-name
    + ESIGN-consent capture step. A second call with `{signerName, consent}` finalizes
    synchronously through the same provider-agnostic finalize function the webhook path uses.
    Missing consent is a `400`.
  - **Embedded (Dropbox Sign).** Requires `hasIntegration("dropboxSign")` **and**
    `contract.document_url`. Nothing in this codebase renders a proposal to a PDF or a public
    URL, so `document_url` is never populated and this branch is **unreachable today**. See
    `docs/known-limitations.md` 2.2 and `docs/ops/launch-gates.md` 0.2.
- `signature_record.verification_mode` = the grant's mode (`stub` flagged).

### `POST /api/share/{shareToken}/pay`
- Requires signed contract. Creates a PaymentIntent (direct charge on the company's Stripe
  account, `application_fee_amount` per config) for `deposit_due_cents`; returns client secret.
- Payment failure leaves the retry path live (`payment_failed` event, page state preserved).

### `POST /api/share/{shareToken}/request-refresh`
- The "request a fresh link" affordance an expired page offers. Notifies the assigned user;
  refuses (`409`) when the proposal cannot be superseded (e.g. already signed or paid).
- Response: `200 { ok: true, proposalId }`.

## Webhooks (inbound)

| Route | Source | Handled events | Effect |
|---|---|---|---|
| `POST /api/webhooks/stripe` | Stripe (signature-verified) | `payment_intent.succeeded`, `payment_intent.processing`, `payment_intent.payment_failed`, `charge.refunded`, `account.updated` | payment state machine; lead auto-advance to `won`; stores the Stripe-hosted `receipt_url` on the `payment` row (nothing is emailed or texted — there is no receipt delivery) |
| `POST /api/webhooks/twilio` | Twilio (signature-verified) | inbound SMS, status callbacks | thread message into conversation; STOP → opt-out. **Delivery status is broken in practice**: the dedupe key is `MessageSid`, so only the FIRST callback per message is ever enqueued and an outbound message can never advance to `delivered` or `failed`. `docs/known-limitations.md` 4.11 |
| `POST /api/webhooks/sign` | Dropbox Sign (HMAC over `event_time + event_type`, **not** a signature header) | `signature_request_signed`, `signature_request_declined` | finalize `contract` + `signature_record`; flip `proposal.status → signed`; notify sales; auto-advance the lead to `negotiation`. It does **not** trigger a deposit step — the homeowner navigates to `/share/{token}/pay` themselves |
| `POST /api/webhooks/measurement/{provider}` | Measurement provider adapter | order status, report complete | ingest quantities + PDF into `measurement_report` (never silently overwriting human-verified values). **NOT BUILT** — no route exists under `src/app/api/webhooks/` today; BD-gated on a provider agreement and ships with provider-ordering activation (T087), not in the initial manual/photo path. See `docs/ops/measurement-bd.md` |
| `POST /api/inngest` | Inngest | job delivery | background job execution endpoint |

## Authenticated API routes (non-action cases)

- `POST /api/export` — enqueues `export_job` (POST because it mutates state). Takes **no body
  and no headers**, so there is no client-supplied idempotency key: double-enqueue is prevented
  by a per-company rate limit (1 concurrent export + 5/day) that answers a repeat click with
  `429`. Response: `202 { exportJobId }`. `GET /api/export/{id}` → status + presigned bundle
  URL when ready. Owner role only. No fee gate (FR-018).
- `POST /api/uploads` — presigned R2 upload grants (photos, import files, logos). Body carries
  a `purpose` (`photo | import | logo | document`) with per-purpose size caps; content-type and
  size are **signed into** the presigned PUT, not merely validated. Response:
  `200 { uploadUrl, storageKey }`. Any authenticated role, not owner-only.
- `GET /api/notifications` — the latest 20 in-app notifications for the current session's user.
  Any authenticated role. Response: `200 { notifications }`.

## Contract invariants

- Share tokens are single-proposal and unguessable (256-bit: 32 crypto-random bytes, base64url —
  the floor is ≥128-bit). Possession grants view only — signing additionally requires the
  OTP-step grant (stub or real).
- Tokens expire **except** on a `signed` or `deposit_paid` proposal: those two states resolve
  ahead of the expiry check on purpose, so a signed or paid link keeps rendering its own state
  forever rather than degrading to "expired". `expires_at` is never cleared on signing.
- No public/tokenized route ever returns another tenant's data; all queries run under the
  proposal's company RLS context.
- All mutating share-link routes are rate-limited. Most also log a `proposal_event` row; the
  exceptions are the FIRST `POST /sign` call (which writes the `contract` row and an
  `audit_log` row, then returns `awaitingCapture`) and a FAILED `POST /otp/verify` (which
  commits only the attempts increment).
- Webhook handlers: verify signature → persist raw event → enqueue → 200 fast. Replays are
  no-ops (idempotency keys).
