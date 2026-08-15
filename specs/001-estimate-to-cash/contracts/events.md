# Background Job / Event Contracts (Inngest)

Naming: `domain/event.name`. All payloads carry `companyId` (tenancy context) and are
idempotent on `eventId`. Steps use Inngest retries with exponential backoff; user-visible
records expose sync status — never silent failure on money data (constitution).

| Event | Producer | Consumer steps | Notes |
|---|---|---|---|
| `lead/created` | lead creation (form, manual, sms) | 1) geocode property 2) dedupe fingerprint + suggestion 3) assignment rule 4) if consent + textable number: ack SMS within 2-min SLA; else: email ack when address on file + flag assignee for immediate manual follow-up (same SLA clock) 5) notify assigned user | Both branches measured for SC-004 |
| `sms/inbound.received` | Twilio webhook | thread message; STOP handling; notify assignee | |
| `sms/outbound.requested` | messaging module | send via Twilio; write status; retry on transient failure | consent checked at enqueue AND send |
| `measurement/order.requested` | estimator UI | provider adapter order; poll/receive callback; ingest report | manual/photo provenance skips this path |
| `measurement/report.completed` | provider webhook / manual finalize | normalize quantities; attach PDF; notify estimator | never overwrite human-verified values |
| `estimate/draft.requested` | estimator UI (replacement jobs only) | 1) load measurement + price book + assemblies (prompt-cached) 2) `claude-opus-5` drafting with structured output 3) validate/price lines server-side 4) write `ai_event` + lines (`review_state=unreviewed`) 5) stream to review UI | AI failure → estimator lands in manual builder with template pre-fill (FR-009) |
| `estimate/line.disposed` | review UI | update `ai_event.disposition`; recompute totals | feeds SC-002 gate + weekly dashboard |
| `proposal/sent` | human approve action (FR-016) | render document; create share token; deliver (SMS/email link); log event | |
| `proposal/expiring.soon` | cron (daily) | notify assigned user; optional homeowner nudge (consent-gated) | |
| `contract/signed` | sign webhook | immutable contract + signature_record; trigger deposit request; notify | `verification_mode` recorded |
| `payment/succeeded` | Stripe webhook | payment state; receipt; lead → `won`; notify | |
| `payment/failed` | Stripe webhook | preserve retry path; notify contractor (distinct signed-unpaid state) | SC-008 |
| `import/batch.uploaded` | import UI | parse; propose mapping (`claude-sonnet-5`, as `ai_event`); await human review; apply | nothing applies without review |
| `export/requested` | export API | build bundle (CSV/JSON + media manifest); presign; notify | no fee gate |
| `ai/disposition.rollup` | cron (weekly) | acceptance-rate metrics per company; SC-002 default-on evaluation | constitution AI error-rate metric |

## Failure-mode contracts

- Any step exhausting retries writes a user-visible failure state on the owning record
  (`measurement_report.status=failed`, `message.status=failed`, `payment.failure_code`, …) and
  notifies the responsible user — the UI always shows what is stuck and why.
- AI steps are never load-bearing: every AI consumer has a manual continuation path.
- Webhook raw payloads are persisted before processing; reprocessing is safe (idempotent).
