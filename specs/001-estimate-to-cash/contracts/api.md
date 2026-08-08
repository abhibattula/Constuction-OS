# API & External Surface Contracts

The app is a single Next.js deployable. Authenticated office UI uses server actions (typed,
internal — not enumerated here). This contract covers every surface exposed to the outside
world: public pages, tokenized homeowner routes, and webhooks. All webhook handlers are
idempotent (event-id dedupe) and enqueue processing — no business logic in the request cycle.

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
Proposal page. States: active | expired | superseded | signed | paid (each renders its own
view; expired offers "request a fresh link" which notifies the contractor).
Every render logs `proposal_event: viewed` (deduped per session).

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
- Requires valid signing grant. Creates the embedded signing session with the e-sign provider
  for the exact contract document version; returns the embed URL.
- `signature_record.verification_mode` = the grant's mode (`stub` flagged).

### `POST /api/share/{shareToken}/pay`
- Requires signed contract. Creates a PaymentIntent (direct charge on the company's Stripe
  account, `application_fee_amount` per config) for `deposit_due_cents`; returns client secret.
- Payment failure leaves the retry path live (`payment_failed` event, page state preserved).

## Webhooks (inbound)

| Route | Source | Handled events | Effect |
|---|---|---|---|
| `POST /api/webhooks/stripe` | Stripe (signature-verified) | `payment_intent.succeeded`, `payment_intent.payment_failed`, `charge.refunded`, `account.updated` | payment state machine; lead auto-advance to `won`; receipt delivery |
| `POST /api/webhooks/twilio` | Twilio (signature-verified) | inbound SMS, status callbacks | thread message into conversation; delivery status; STOP → opt-out |
| `POST /api/webhooks/sign` | Dropbox Sign | `signature_request_signed`, `declined` | finalize contract + signature_record; trigger deposit step |
| `POST /api/webhooks/measurement/{provider}` | Measurement provider adapter | order status, report complete | ingest quantities + PDF into `measurement_report` (never silently overwriting human-verified values). **BD-gated**: route ships with provider-ordering activation (tasks T087), not in the initial manual/photo path |
| `POST /api/inngest` | Inngest | job delivery | background job execution endpoint |

## Authenticated API routes (non-action cases)

- `POST /api/export` — enqueues `export_job` (POST because it mutates state; idempotency key
  prevents double-enqueue), returns job id; `GET /api/export/{id}` → status + presigned bundle
  URL when ready. Owner role only. No fee gate (FR-018).
- `POST /api/uploads` — presigned R2 upload grants (photos, import files, logos); validates
  content-type/size; returns storage key.

## Contract invariants

- Share tokens are single-proposal, unguessable (≥128-bit), expiring; possession grants view
  only — signing additionally requires the OTP-step grant (stub or real).
- No public/tokenized route ever returns another tenant's data; all queries run under the
  proposal's company RLS context.
- All mutating share-link routes are rate-limited and log `proposal_event` rows.
- Webhook handlers: verify signature → persist raw event → enqueue → 200 fast. Replays are
  no-ops (idempotency keys).
