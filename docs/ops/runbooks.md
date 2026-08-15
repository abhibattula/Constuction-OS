# Operations runbooks

What to do when something breaks. Written for the founder operating this alone.

Companion documents: `docs/ops/services.md` (what to create at each provider),
`docs/ops/10dlc.md` (SMS compliance + contested sender numbers),
`docs/ops/measurement-bd.md` (the measurement partnership),
`docs/ops/security-review.md` (the per-release checklist),
`docs/ops/launch-gates.md` (what must be true before real customers).

---

## 1. Where things surface

| Symptom | Look here |
| --- | --- |
| An exception anywhere in the app | Sentry (`SENTRY_DSN`). `captureError()` in `src/lib/observability.ts` is the only reporting path; it no-ops when the DSN is unset |
| A background job failed or is retrying | The Inngest dashboard, Functions → the function → Runs |
| A webhook was rejected | HTTP 400/502 in the provider's own dashboard, plus a `webhook_events` row with `signature_valid = false` |
| A text message failed | `message.status = 'failed'` on the lead's conversation, and the Twilio console's Messaging logs |
| A payment failed | `payment.status = 'failed'` with `payment.failure_code`; the contractor sees the retry path on the proposal |
| A measurement or import job failed | `measurement_report.status = 'failed'` / `import_batch.status = 'failed'` — both visible in the UI |
| Funnel or conversion questions | PostHog, funnels `sc001_address_to_proposal`, `sc003_homeowner_completion`, `sc008_payment_dead_end` |

The design rule behind that table: **a step that exhausts its retries writes a visible failure
state on the record that owns it and notifies the responsible user.** If you find a failure that is
only in Sentry and nowhere in the product, that is a bug, not an operations problem.

---

## 2. Webhook intake — how it actually works

Every webhook route does the same four things, in this order:

1. Verify the provider's signature.
2. Persist the raw payload to `webhook_events` (durable, before any processing).
3. `inngest.send()` the transport event — `webhook/stripe.received`,
   `webhook/twilio.received`, or `webhook/sign.received` — carrying `{ webhookEventId }`.
4. Set `webhook_events.enqueued_at`, then return 200.

Facts that matter when you are debugging at 11pm:

- **Persisted is not enqueued.** A row can exist with `enqueued_at IS NULL` because step 3 failed
  (network blip, Inngest outage). The route returns 502 in that case so the provider retries, and
  the retry re-attempts the enqueue rather than seeing a duplicate and skipping.
- **Invalid-signature attempts are stored with `event_id = NULL`.** Deliberately: a rotated or
  misconfigured secret must not consume the dedupe slot a later, correctly signed retry needs.
- **`webhook_events` is immutable.** Migration 0034/0036 install a trigger that raises on DELETE
  and on any UPDATE other than `enqueued_at` and `processed_at`, and `processed_at` is write-once.
  You cannot "fix" a row. Do not try.
- **`processed_at` is reserved and nothing writes it yet.** Do not treat `processed_at IS NULL` as
  evidence of a stuck event today. When a consumer starts setting it, revise this line.
- Stripe verifies against **two** secrets on the same route. Which one validated is recorded in
  `webhook_events.verified_secret` (`platform` or `connect`). Every real deposit event is
  `connect`.

### 2.1 Replaying a webhook

The important subtlety: **resending the event from the provider's dashboard usually will not
re-drive it.** The route dedupes on `(source, event_id)`, sees `enqueued_at` is already set,
and returns 200 without enqueuing anything. That is correct behavior and it is also why provider
resend is the wrong tool here.

To actually re-drive a stored event, re-send the Inngest event yourself:

1. Find the row.

   ```sql
   select id, source, event_id, verified_secret, received_at, enqueued_at
   from webhook_events
   where source = 'stripe' and event_id = 'evt_...';
   ```

2. In the Inngest dashboard, send a new event with the matching name and the row's `id`:

   ```json
   { "name": "webhook/stripe.received", "data": { "webhookEventId": "<the uuid from step 1>" } }
   ```

   Names are `webhook/stripe.received`, `webhook/twilio.received`, `webhook/sign.received`
   (`src/jobs/events.ts`).

3. Watch the run in Inngest. The consumers are written to be idempotent — re-processing a payment
   event that already succeeded must not double-apply. If you find one that does, that is a defect
   and it goes above this runbook.

Provider resend **is** the right tool when the event never reached us at all — no `webhook_events`
row exists. Stripe: Developers → Webhooks → the endpoint → the event → Resend. Twilio: no resend;
use the Messaging debugger and, if needed, re-create the effect by hand. Dropbox Sign: the API app's
callback log.

### 2.2 Stuck events — find them

Persisted but never enqueued (step 3 failed and the provider gave up retrying):

```sql
select id, source, event_id, received_at
from webhook_events
where signature_valid = true
  and enqueued_at is null
  and received_at < now() - interval '15 minutes'
order by received_at;
```

Every row this returns needs the manual Inngest send from §2.1.

A spike of rejected signatures — almost always a secret that is wrong, missing, or rotated:

```sql
select source, count(*), max(received_at)
from webhook_events
where signature_valid = false
  and received_at > now() - interval '1 hour'
group by source;
```

If `source = 'stripe'` dominates, check `STRIPE_CONNECT_WEBHOOK_SECRET` first. It is the secret
that carries every real payment event and the one most often forgotten, because the platform
endpoint alone looks like it is working.

### 2.3 Failed background jobs

Inngest retries with exponential backoff. In the dashboard: Functions → the function → Runs →
filter Failed. Open the run to see which step failed and its error.

To re-drive: send the same event again with the same payload. Every consumer is written to be
idempotent on its own domain key, so a duplicate is a no-op rather than a double-charge. Never
"fix" a stuck money record by editing the database directly — the append-only guards will block
some of it and the audit trail will be wrong for the rest.

If Inngest itself is down: webhook routes return 502 and providers retry, so nothing is lost as
long as the outage is shorter than the provider's retry window (Stripe retries for up to 3 days).
After recovery, run the §2.2 query and re-drive whatever is left.

---

## 3. Payments

### Setup recap

Two Stripe webhook endpoints, both pointing at `/api/webhooks/stripe`:

| Endpoint | Stripe "Listen to" setting | Secret | Carries |
| --- | --- | --- | --- |
| Platform | Your account | `STRIPE_WEBHOOK_SECRET` | Platform-scoped events |
| **Connect** | **Connected accounts** | **`STRIPE_CONNECT_WEBHOOK_SECRET`** | `payment_intent.succeeded`, `payment_intent.processing`, `payment_intent.payment_failed`, `charge.refunded`, `account.updated` |

The Connect endpoint is not optional. Deposits are **direct charges on the contractor's connected
account**, so their events are Connect application events. With only the platform secret
configured, every payment event fails verification and the app silently never learns a deposit
succeeded. Full setup detail is in `docs/ops/services.md`.

Locally, `stripe listen --forward-to localhost:3000/api/webhooks/stripe` covers both — the CLI's
forwarded secret validates either scheme.

### A deposit says "processing" and will not move

Expected for bank transfers (ACH). `us_bank_account` payments settle over days, and `processing`
is a first-class visible state, distinct from paid, precisely so nobody mistakes it for a closed
sale. It can also fail *after* appearing to succeed; the delayed-failure path restores the retry
link. Card payments never sit in `processing` for long — if one does, look for a missing Connect
webhook (§2.2).

### A contractor cannot connect their Stripe account

Check `company.stripe_account_id` and the `account.updated` events. Stripe Connect **Standard**
means the contractor owns their own Stripe account, their own refunds, and their own disputes.
Refunds are issued from *their* Stripe dashboard, not from this product — there is no refund UI
here, and that is deliberate.

---

## 4. SMS

Delivery failures show as `message.status = 'failed'` on the lead. Common causes, in order of
frequency:

1. **The A2P 10DLC campaign is not approved.** Carriers filter unregistered traffic. See
   `docs/ops/10dlc.md` — this is the single most likely cause during beta.
2. **The recipient replied STOP.** Twilio suppresses at the carrier level and
   `customer.sms_opt_out` is set. This is permanent until the customer gives fresh consent. Do not
   work around it on another channel.
3. **No consent basis recorded.** Automated sends are blocked at enqueue *and* again at send.

### Contested sender numbers

`company.twilio_number` is the routing key for every inbound message and every STOP. Migration
0031 made it UNIQUE. If two tenants had claimed the same number when that migration ran, it
cleared the number from **all** of them and wrote one row per claim into
`contested_twilio_number_claim`.

```sql
select * from contested_twilio_number_claim where resolved_at is null;
```

Every unresolved row is a tenant currently receiving no inbound SMS. Resolve each one by
confirming ownership out of band, having the real owner re-save the number in **Settings →
Messaging** (which verifies the claim against the platform Twilio account before persisting), then
setting `resolved_at` and `resolution_note`. The migration deliberately awards the number to
nobody: nothing in the database proves ownership, and guessing wrong points a tenant's STOP and
consent traffic at a stranger. Full context in `docs/ops/10dlc.md`.

---

## 5. Migrations

Apply with `pnpm db:migrate` (runs `src/db/migrate.ts` against `DATABASE_URL`). CI applies
migrations to an ephemeral Neon branch when `NEON_API_KEY` and `DATABASE_URL` are configured.

### Hazard 1 — migration 0032 blocks writes

`0032_performance-indexes.sql` creates **67 indexes without `CONCURRENTLY`**. Each takes a SHARE
lock that blocks writes to its table while the index builds. The migration says so in its own
header comment, and `src/db/index-coverage.test.ts` fails if that header ever stops matching the
statements below it — the header used to say 68, and three documents inherited the wrong figure.

- On an empty or small database this is seconds and harmless.
- On a database with real tenant data, **schedule a maintenance window.** There is no online
  alternative once the migration is written this way; the safe move is to run it before the
  database has meaningful volume.
- **Do not copy this pattern.** Post-launch index additions on hot tables must be hand-written
  `CREATE INDEX CONCURRENTLY` migrations run outside a transaction.

### Hazard 2 — migration 0031 was edited after it had already been authored

`0031_company-twilio-number-unique.sql` was revised in place after an earlier version existed. The
migration runner records applied migrations by name, so **any environment that ran the earlier
version will never re-run the corrected one.** Such an environment will:

- lack the `contested_twilio_number_claim` table entirely, and
- have had its sender-number conflict resolved by the *first* policy, which kept the "earliest
  claimant" by `company.updated_at` — a tie-break that hands the number to whichever party edited
  their settings least recently, which in the attack this fix exists for is the attacker.

**What to do on any environment that may have run the earlier 0031:**

```sql
-- 1. Does the table exist at all?
select to_regclass('contested_twilio_number_claim');

-- 2. If it does not, this environment ran the old version.
--    Find every number now claimed, and review by hand.
select id, name, twilio_number from company where twilio_number is not null order by twilio_number;
```

Confirm out of band that each company genuinely owns the number recorded against it, clear any you
cannot confirm, and have the real owner re-save it in Settings → Messaging. Then create the
`contested_twilio_number_claim` table by hand from the migration file so future conflicts are
recorded.

At the time of writing, no environment has ever run either version — there is no deployed
database. If that is still true when you read this, the correct action is simply to never create
one from a stale checkout.

---

## 6. Backup and restore

Neon provides point-in-time restore on its own retention window; check the retention setting on
the project before you rely on it, because the default on lower plans is short.

Standing rules:

- **Take a manual snapshot (a Neon branch) immediately before any migration that touches data.**
  0031 rewrote rows; a future one will too.
- Restore is a Neon branch operation, then repoint `DATABASE_URL`. Do not restore individual
  tables into a live database — the append-only guards on `audit_log`, `ai_event`,
  `proposal_event`, `job_actuals`, `ai_acceptance_rollup`, and `webhook_events` will reject the
  writes, and a partial restore of a money path is worse than an outage.
- **R2 is not backed up by Neon.** Photos, imports, logos, rendered contracts, and export bundles
  live in R2 and have their own lifecycle. Enable R2 object versioning before real customer
  documents land there.
- **The database is the only record of a signature. There is no second copy.** The Dropbox Sign
  path is wired but unreachable: `embeddedPathAvailable` (`src/modules/contract/sign.ts:299-300`)
  requires `contract.document_url`, and nothing in the application ever writes that column — the
  only writers in the repo are tests. Every signature taken so far went down the native
  typed-name + ESIGN path, and Dropbox Sign has never held a document. Do not tell a contractor
  they have a provider's tamper-evident trail; see `docs/known-limitations.md` 2.2.
  What the database does hold, and what a restore must therefore preserve intact, is: the
  `signature_record` row (signer name, the contact channel used, signed-at, verification mode, and
  a sha256 `document_hash` of the exact assembled document), the `contract` row it hangs off —
  immutable once that signature record exists, by trigger — and the append-only `proposal_event`
  and `audit_log` trails around them. Losing any of that loses the signature evidence outright,
  which makes this restore path more critical than a normal one, not less.

### Verifying a restore

Do not declare a restore successful without these three checks:

1. `pnpm db:migrate` reports nothing to apply.
2. `select count(*) from audit_log;` is non-zero and its newest `at` is near the restore point.
3. Request an export for one company from **Settings → Export** and confirm the bundle downloads
   and contains that company's entities. The export path exercises tenancy, R2 presigning, and the
   job pipeline in one action, which makes it the cheapest end-to-end smoke test in the product.

---

## 7. Incident triage order

1. **Is money affected?** Signed contracts, payments, refunds. Everything else waits.
2. **Is a homeowner blocked?** A share link that will not sign or pay costs the contractor a job.
3. **Is a contractor blocked?** Cannot draft, cannot send.
4. **Is it silent?** A failure with no visible state anywhere in the product is the most dangerous
   class of bug in this system and outranks a loud failure of equal size.

Before closing any incident that touched a money or legal record, check that `audit_log` reflects
what actually happened. If the trail is wrong, the incident is not over.
