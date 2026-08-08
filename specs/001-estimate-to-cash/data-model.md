# Phase 1 Data Model: Estimate-to-Cash Sales Money Path

Conventions: every tenant table carries `company_id` (RLS-enforced), `id` (UUIDv7),
`created_at`, `updated_at`, soft-delete (`deleted_at`) where noted. Money is stored in integer
cents. All state machines are explicit columns with CHECK constraints. Audit-relevant tables
write to `audit_log` on mutation.

## Tenancy & people

### company
- `name`, `slug` (unique, for hosted form URL), `logo_url?`, `brand_color?`
- Settings: `deposit_type` (`flat|percent`), `deposit_value`, `tax_rate_bps`,
  `default_markup_bps`, `proposal_expiry_days` (default 30), `ack_message_template`,
  `financing_enabled` (bool), `terms_text` (contractor-supplied), `assignment_rule` (`round_robin|fixed`)
- Integration refs: `stripe_account_id?`, `twilio_number?`, `sign_verification_mode`
  (`stub|otp_sms|otp_email`) — **beta default `stub`; must be non-stub before public launch**

### user (via Clerk; local mirror)
- `clerk_id`, `email`, `name`, `role` (`owner_office|sales`), `phone?`
- Rule: `sales` sees assigned leads/estimates; `owner_office` sees all (FR-021; AI queries
  inherit the same filter)

## CRM spine

### customer  *(soft-delete)*
- `primary_name`, `secondary_name?`, `email?`, `phone?`, `billing_address?`, `notes?`,
  `sms_opt_out` (bool, default false), `sms_consent_basis?` (`web_form|verbal|none`)
- Uniqueness: none hard; `dedupe_fingerprint` (normalized phone/email) feeds merge suggestions
  (FR-017); merges are human-confirmed and logged

### property  *(permanent — never hard-deleted)*
- `customer_id` FK, `address_line1/2`, `city`, `state`, `zip`, `lat/lng?`,
  `geocode_status` (`ok|manual_pin|failed`), `roof_notes?`
- Accretes: measurement reports, estimates, proposals, (later) projects/warranties
- Rule: one customer ↔ many properties; estimates/proposals always bind to a property

### lead  *(soft-delete)*
- `customer_id` FK, `property_id` FK, `assigned_user_id?`, `source`
  (`manual|web_form|sms|referral|other`), `stage`, `value_estimate_cents?`, `lost_reason?`
- **Stage machine**: `new → contacted → inspection → estimating → proposal_sent →
  negotiation → won | lost` (auto-advances where the system knows: proposal send, signature,
  deposit → `won`; manual moves allowed forward/backward, all transitions audited)
- Rule: acknowledgment SMS sent on create (FR-003); `ack_sent_at` recorded; duplicate-suspect
  leads flagged via `dedupe_fingerprint`

### conversation / message
- `lead_id` FK; message: `direction` (`in|out`), `channel` (`sms`), `body`, `media_urls[]`,
  `twilio_sid?`, `status` (`queued|sent|delivered|failed|received`), `consent_basis`
- Rules: STOP/opt-out sets `customer.sms_opt_out = true` and blocks automated sends;
  all automated messages use company templates

## Measurement & pricing

### measurement_report
- `property_id` FK, `provenance` (`manual|photo_assisted|provider`), `provider_name?`,
  `provider_order_id?`, `status` (`draft|ordered|processing|complete|failed`),
  `report_document_url?`
- Quantities: `total_area_sqft`, `squares` (derived), `predominant_pitch`, `ridge_ft`,
  `hip_ft`, `valley_ft`, `eave_ft`, `rake_ft`, `penetrations_count?`, `waste_suggested_bps`,
  `facets?` (JSON)
- Rules: quantities editable with attribution (`entered_by`, `verified_by?`); provider ingestion
  never overwrites human-verified values silently; estimate lines reference quantities by key
  (FR-022 — no re-typing)

### price_book_item  *(soft-delete)*
- `kind` (`material|labor|equipment|disposal|other`), `name`, `unit`
  (`sq|sqft|lf|ea|hr|bundle|roll|...`), `unit_cost_cents`, `default_markup_bps?`, `sku?`,
  `origin` (`imported|manual|baseline`), `baseline_labeled` (bool — **true ⇒ UI must show
  "industry baseline" and require review before proposal**, FR-008)

### assembly / assembly_item
- Assembly: `name`, `job_type` (`replacement|repair`), `description?`
- Items: `price_book_item_id` FK, `quantity_formula` (expression over measurement keys, e.g.
  `squares * (1 + waste_bps/10000)`), `note?`
- Rule: formulas are the bridge from measurement → line quantities; evaluated server-side,
  deterministic, unit-tested

### import_batch
- `type` (`price_book|customers|history`), `file_url`, `status`
  (`uploaded|mapping|review|applied|failed`), `row_count`, `unmatched_count`, `mapping` (JSON)
- Rule: nothing applies without the human review step (US4-AS1)

## Estimate → proposal → contract → payment

### estimate  *(versioned within property via `revision`; soft-delete)*
- `property_id` FK, `lead_id` FK, `created_by` FK, `job_type` (`replacement|repair`),
  `measurement_report_id?` FK, `status` (`draft|review|approved`), `tax_rate_bps` (copied),
  `totals` (derived, never stored authoritative — computed from lines; cached columns marked)
- Rule: AI drafting only for `job_type=replacement` (Clarification); repairs start from
  assemblies/templates

### estimate_line
- `estimate_id` FK, `position`, `description`, `quantity` (numeric 12,3), `unit`,
  `unit_cost_cents`, `markup_bps`, `customer_price_cents` (derived), `cost_breakdown` (JSON:
  material/labor/sub/equipment/other)
- **Trust fields**: `confidence` (`high|medium|low|null` for manual), `source`
  (`measurement:<key>|price_book:<item_id>|assembly:<id>|baseline:<item_id>|ai_inference|manual`),
  `review_state` (`unreviewed|accepted|edited|rejected`), `ai_event_id?` FK
- Rules: a line with `source like 'baseline%'` or `review_state=unreviewed` (when AI-drafted)
  blocks proposal generation until reviewed (FR-008); every mutation updates `review_state`
  and the linked `ai_event.disposition`; totals recompute transactionally; concurrent edits:
  last-write-wins per line with `updated_by` attribution

### proposal  *(versioned: `version`, `superseded_by?`)*
- `estimate_id` FK, `lead_id` FK, `status`
  (`draft|sent|viewed|option_selected|signed|deposit_paid|expired|declined|superseded`),
  `share_token` (unguessable, unique), `expires_at`, `sent_at?`, `approved_by` FK
  (human sender — FR-016), `terms_snapshot`, `payment_schedule` (JSON)
- Rule: exactly one signable version per estimate at a time (edge case); homeowner events
  append to `proposal_event`

### proposal_option
- `proposal_id` FK, `tier` (`good|better|best`), `title`, `description`,
  `included_line_ids[]`, `upgrade_line_ids[]`, `total_price_cents`, `selected` (bool)

### proposal_event  *(append-only)*
- `proposal_id` FK, `type` (`sent|viewed|option_selected|question_asked|otp_requested|
  otp_verified|signed|payment_started|payment_succeeded|payment_failed|expired|declined`),
  `actor` (`homeowner|system|user:<id>`), `metadata` (JSON: IP, UA, option tier, failure code)
- Powers the contractor's real-time status (US2-AS4) and SC measurement

### contract / signature_record  *(immutable once signed)*
- Contract: `proposal_id` FK, `selected_option_tier`, `contract_price_cents`,
  `deposit_due_cents`, `document_url` (rendered, version-bound), `sign_provider_ref`
- Signature record: `signer_name`, `signer_contact`, `signed_at`,
  `verification_mode` (`stub|otp_sms|otp_email`) — **stub recorded per FR-013a**,
  `provider_audit_ref`, `document_hash`
- Rule: contract binds to the exact proposal version + option; post-signature edits require a
  new proposal version (never mutation)

### payment
- `contract_id` FK, `kind` (`deposit`), `method` (`card|ach`), `amount_cents`,
  `status` (`requires_payment|processing|succeeded|failed|refunded`), `stripe_payment_intent`,
  `receipt_url?`, `failure_code?`
- Rules: distinct visible states signed-unpaid vs payment-processing vs signed-paid (US2/edge
  case); ACH (`us_bank_account`) settles asynchronously over days — `processing` is a
  first-class visible state and a delayed ACH failure restores the retry path; failed payments
  keep a retry path (SC-008); direct charge on the company's Stripe account with
  `application_fee_amount` (0 during founding cohort)

## Intelligence & governance

### ai_event  *(append-only)*
- `kind` (`estimate_draft|line_suggest|message_draft|photo_classify|import_mapping`),
  `model`, `input_hash`, `input_refs` (JSON), `output` (JSON), `confidence_summary`,
  `sources` (JSON), `disposition` (`pending|accepted|edited|rejected`), `disposition_by?`,
  `latency_ms`, `token_usage`
- Powers: constitution II labeling, SC-002/SC-006 measurement, weekly disposition dashboard,
  future construction-memory training signal

### job_actuals  *(schema created now; populated when the Money slice lands)*
- `estimate_id` FK, `estimate_line_id?` FK, `actual_cost_cents`, `source` (`qbo|manual`),
  `period`
- Constitution VI: table exists from day one so the estimate→actual loop needs no migration

### audit_log  *(append-only — enforced at the database layer: no UPDATE/DELETE grants on the
table plus a guard trigger, not just application convention)*
- `entity_type`, `entity_id`, `action`, `actor_user_id?`, `previous_value` (JSON),
  `new_value` (JSON), `at`
- Mandatory for: estimates, estimate lines, proposals, contracts, signatures, payments,
  lead stage transitions, merges, exports (FR-020)

### export_job
- `requested_by` FK, `status` (`queued|building|ready|failed`), `bundle_url?`, `expires_at`
- Bundle: all company entities as CSV/JSON + media manifest (FR-018) — free, no gate

## Entity relationship overview

```
company ─┬─ user
         ├─ customer ── property ──┬─ measurement_report
         │                         ├─ estimate ── estimate_line ── ai_event
         │                         └─ (future: project, warranty)
         ├─ lead ──┬─ conversation ── message
         │         └─ proposal ──┬─ proposal_option
         │                       ├─ proposal_event
         │                       └─ contract ── signature_record
         │                                   └─ payment
         ├─ price_book_item ── assembly_item ── assembly
         ├─ import_batch / export_job
         └─ audit_log / job_actuals
```

## Validation rules pulled from requirements

- No proposal generation while any included line is `baseline`-sourced or AI-`unreviewed` (FR-008).
- No homeowner-facing send without a human `approved_by` (FR-016, SC-006).
- Measurement quantities → line quantities only via formula/reference, never re-typed (FR-022, SC-005).
- Acknowledgment SMS within 2 minutes of lead creation, 24/7, opt-out respected (FR-003, SC-004).
- Signature always records `verification_mode`; `stub` is barred once
  `company.sign_verification_mode` requires OTP and globally at public launch (FR-013a).
- Full structured export available on demand with no fee gate (FR-018).
