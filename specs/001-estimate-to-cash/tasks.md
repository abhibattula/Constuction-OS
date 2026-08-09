# Tasks: Estimate-to-Cash Sales Money Path

**Input**: Design documents from `/specs/001-estimate-to-cash/`
**Prerequisites**: plan.md, spec.md, research.md, data-model.md, contracts/api.md, contracts/events.md, quickstart.md

**Tests**: Included selectively as mandated by the constitution (v1.0.0 Quality Standards):
TDD on all money math, Playwright e2e on the golden workflow, contract/integration tests on
integrations, AI golden-set evals in CI. No blanket per-endpoint test tasks.

**Organization**: Grouped by user story (spec.md priorities P1–P4) so each story is an
independently testable increment.

## Format: `[ID] [P?] [Story] Description`

- **[P]**: parallelizable (different files, no dependency on an incomplete task)
- **[Story]**: US1 (address→proposal), US2 (homeowner sign+pay), US3 (speed-to-lead), US4 (import/export)

---

## Phase 1: Setup (Shared Infrastructure)

**Purpose**: Project initialization, toolchain, CI, external accounts

- [X] T001 Scaffold Next.js 15 + TypeScript app with repo layout per plan.md (src/app, src/modules, src/db, src/integrations, src/jobs, src/lib, e2e/, evals/), pnpm workspace files
- [X] T002 [P] Configure ESLint + Prettier + strict tsconfig; `pnpm lint`/`pnpm typecheck` scripts
- [X] T003 [P] Vitest setup with first smoke test in vitest.config.ts, src/lib/env.test.ts
- [X] T004 [P] Playwright setup with baseline fixture in e2e/playwright.config.ts
- [X] T005 CI pipeline in .github/workflows/ci.yml: typecheck, lint, unit, e2e, evals, migrations-apply-on-Neon-branch
- [X] T006 [P] Zod-validated env module in src/lib/env.ts + .env.example (all variables from quickstart.md)
- [X] T007 [P] Sentry + PostHog wiring in src/lib/observability.ts (errors, traces) with named SC funnels: `sc001_address_to_proposal` (property created → proposal approved), `sc003_homeowner_completion` (share viewed → deposit succeeded), `sc008_payment_dead_end` (failed → no retry within 7d)
- [X] T008 Provision external services (test mode) and record setup in docs/ops/services.md: Neon, Vercel, R2, Inngest, Clerk, Stripe, Dropbox Sign, Twilio, Anthropic, Google Maps — no secrets committed (runbook written; account creation = founder action, tracked PENDING)
- [X] T009 Start Twilio A2P 10DLC brand + campaign registration (weeks-long external lead time); track status in docs/ops/10dlc.md (runbook + tracker written; registration = founder action, tracked PENDING)
- [X] T010 [P] shadcn/ui + Tailwind init with placeholder tokens in src/app/globals.css, components.json (visual world re-skins later — see T073)

---

## Phase 2: Foundational (Blocking Prerequisites)

**Purpose**: Tenancy, auth, data spine, jobs, governance layers every story depends on

**⚠️ CRITICAL**: No user story work until this phase completes

- [X] T011 Drizzle ORM + migration framework in drizzle.config.ts, src/db/index.ts (raw client sealed in src/db/client.ts — internal)
- [X] T012 Tenancy core: company table, RLS policy pattern, per-request tenancy context in src/db/tenancy.ts, with integration tests proving cross-tenant isolation in src/db/tenancy.test.ts
- [X] T013 Clerk auth: middleware, organization↔company mapping, user mirror table, role guards (owner_office|sales), assignment-scoped visibility filter (sales users query only their assigned leads/estimates — FR-021) with tests, plus founder-side company provisioning script (invite-only beta) in src/lib/auth.ts, src/db/schema/user.ts, scripts/provision-company.ts
- [X] T014 [P] audit_log table + write helper in src/db/schema/audit.ts, src/modules/audit/index.ts
- [X] T015 [P] Spine schema (models only): customer, property, lead, conversation, message, company settings columns in src/db/schema/{customer,property,lead,messaging,company}.ts
- [X] T016 [P] AI governance layer: ai_event + job_actuals tables, AI gateway (all Claude calls route through it, ai_event written first, and every pipeline executes under the invoking user's company RLS context and role scope — constitution II) in src/db/schema/ai.ts, src/modules/ai/{client.ts,events.ts}
- [X] T017 Inngest client + /api/inngest route + first function + local dev script in src/jobs/client.ts, src/app/api/inngest/route.ts
- [X] T018 [P] Webhook skeletons (verify signature → persist raw → enqueue → 200; enqueued_at marker, invalid-signature attempts never poison dedupe) in src/app/api/webhooks/{stripe,twilio,sign}/route.ts, src/db/schema/webhook-events.ts
- [X] T019 [P] R2 media: presigned upload route + integration in src/app/api/uploads/route.ts, src/integrations/r2.ts
- [X] T020 Office app shell: authed layout, nav, dashboard placeholder in src/app/(office)/layout.tsx
- [X] T021 [P] Share-link shell: public tokenized layout scaffold in src/app/share/[token]/layout.tsx (stub in this phase — share-token resolution completes with T040's proposal schema)
- [X] T022 [P] Seed script phase 1: demo company + settings fixtures in src/db/seed.ts (price-book and measurement fixture seeding is appended by T031/T028 when those schemas exist — do not seed them here)
- [X] T023 [P] Geocoding: Maps integration + async property geocode job in src/integrations/maps.ts, src/jobs/geocode.ts
- [X] T024 Notification primitive (in-app + email fallback) in src/modules/notifications/index.ts

**Checkpoint**: Foundation ready — user stories can begin

---

## Phase 3: User Story 1 - Address to send-ready proposal in minutes (Priority: P1) 🎯 MVP

**Goal**: Estimator enters an address, orders/enters a measurement, gets an AI-drafted
replacement estimate priced from the company price book with per-line confidence/source, reviews
with one-tap corrections, and composes a G/B/B proposal — zero re-keying.

**Independent Test**: With the seeded price book, go from a new address to a send-ready proposal
without any homeowner interaction; verify no manual transcription anywhere and AI-unreviewed or
baseline-priced lines block proposal generation.

### Tests for User Story 1 (constitution: TDD on money math; evals in CI)

- [X] T025 [P] [US1] Failing unit tests for estimate totals math (markup, tax, waste, derived customer price, cents-only) in src/modules/estimate/totals.test.ts
- [X] T026 [P] [US1] Failing unit tests for assembly quantity formulas over measurement keys in src/modules/pricebook/formula.test.ts
- [X] T027 [P] [US1] Eval harness + first 10 golden replacement cases (measurement + price book + expert estimate) in evals/runner.ts, evals/golden/

### Implementation for User Story 1

- [X] T028 [P] [US1] measurement_report schema + domain module (+ append measurement fixtures to seed script) in src/db/schema/measurement.ts, src/modules/measurement/index.ts, src/db/seed.ts
- [X] T029 [US1] MeasurementProvider adapter interface + manual adapter in src/integrations/measurement-providers/{types.ts,manual.ts}
- [X] T030 [US1] Manual + photo-assisted measurement entry UI (quantities editable with attribution; verified values never silently overwritten; photo-assisted entry is human-keyed from photos in this slice — any future AI extraction must route through the T016 AI gateway with confidence/source on every quantity) in src/app/(office)/properties/[id]/measurement/page.tsx
- [X] T031 [P] [US1] price_book_item + assembly + assembly_item schema and CRUD module (+ append labeled baseline price-book seeding to seed script) in src/db/schema/pricebook.ts, src/modules/pricebook/index.ts, src/db/seed.ts
- [X] T032 [US1] Price book UI with visible "industry baseline" labeling in src/app/(office)/settings/price-book/page.tsx
- [X] T033 [US1] Formula evaluator (deterministic, server-side; makes T026 pass) in src/modules/pricebook/formula.ts
- [X] T034 [P] [US1] estimate + estimate_line schema (trust fields: confidence, source, review_state, ai_event_id) in src/db/schema/estimate.ts
- [X] T035 [US1] Estimate totals engine (makes T025 pass; totals always derived from lines; transactional recompute proven intact under concurrent per-line writes, with test) in src/modules/estimate/totals.ts
- [X] T036 [US1] Manual estimate builder UI (lines CRUD, assembly insert, markup/tax/waste; complete without AI per FR-009; per-line last-write-wins with visible updated_by/updated_at attribution for concurrent editors) in src/app/(office)/estimates/[id]/page.tsx
- [X] T037 [US1] AI drafting pipeline (estimate/draft.requested): prompt-cached price book context, claude-opus-5 structured output, server-side pricing validation, ai_event write, lines land review_state=unreviewed, streaming — in src/jobs/estimate-draft.ts, src/modules/ai/prompts/estimate.ts
- [X] T038 [US1] Streaming review UI: confidence chips, source labels, accept/edit/reject per line in src/app/(office)/estimates/[id]/review/page.tsx
- [X] T039 [US1] Disposition engine: line dispositions update ai_event; baseline/unreviewed lines block proposal generation (FR-008) in src/modules/estimate/dispositions.ts
- [X] T040 [P] [US1] proposal + proposal_option schema (versions, share_token, terms snapshot) in src/db/schema/proposal.ts
- [X] T041 [US1] Proposal builder UI: G/B/B composition from lines + upgrades, payment schedule in src/app/(office)/proposals/[id]/page.tsx
- [X] T042 [US1] Proposal render + share-token issue + human approve/send gate (FR-016) in src/modules/proposal/{render.ts,send.ts}
- [X] T043 [US1] Eval gate wired into CI (pnpm evals; regression fails the build) and drafting scored against golden set
- [X] T088 [US1] Company settings surface: branding/logo, contractor-supplied terms_text (proposal send blocked while terms are empty or platform-default — UPL guardrail), deposit type/value, tax rate, share-link expiry, lead-assignment rules in src/app/(office)/settings/company/page.tsx
- [X] T091 [US1] Visibility-scope tests: sales user cannot query unassigned leads/estimates; AI gateway cannot return records outside the caller's scope in src/lib/auth.test.ts, src/modules/ai/scope.test.ts
- [ ] T087 [US1] BD-GATED (blocked on measurement-provider agreement; tracked in docs/ops/measurement-bd.md): provider ordering activation — order action + status UI, /api/webhooks/measurement/[provider] route, measurement/order.requested + report.completed job consumers honoring the never-overwrite-verified-values rule in src/integrations/measurement-providers/provider.ts, src/app/api/webhooks/measurement/[provider]/route.ts, src/jobs/measurement.ts

**Checkpoint**: US1 fully functional — the outreach demo exists (manual/photo measurement path; T087 activates provider ordering when the partnership lands)

---

## Phase 4: User Story 2 - Homeowner approves, signs, and pays from their phone (Priority: P2)

**Goal**: Share-link proposal page where the homeowner selects an option, passes the OTP step
(stub `0000` in beta, audit-flagged), signs via embedded e-sign, and pays the deposit; contractor
sees every event live.

**Independent Test**: Open any sent proposal's share link on a mobile viewport and complete
view → select → OTP → sign (test mode) → pay (test card); verify distinct signed-unpaid vs
signed-paid states and a working payment retry path.

### Tests for User Story 2 (constitution: golden-workflow e2e + TDD on payment math + integration contract tests)

- [X] T044 [P] [US2] Failing Playwright golden-path spec (lead → proposal → share-link → OTP 0000 → sign → deposit paid) in e2e/golden-path.spec.ts
- [X] T083 [P] [US2] Failing-first unit tests for deposit/fee money math (flat vs percent deposit, cents rounding, application_fee_amount) in src/modules/payment/deposit.test.ts — implementation lands in T051's module
- [X] T084 [P] [US2] Stripe contract tests: webhook event fixtures (payment_intent succeeded/failed incl. ACH delayed failure, charge.refunded) against sandbox in src/integrations/stripe.contract.test.ts
- [X] T085 [P] [US2] Dropbox Sign contract tests: callback signature verification + signed/declined fixtures in src/integrations/sign.contract.test.ts

### Implementation for User Story 2

- [X] T045 [P] [US2] proposal_event, contract, signature_record, payment schema in src/db/schema/{proposal-events,contract,payment}.ts
- [X] T046 [US2] Share proposal page (mobile-first; states active|expired|superseded|signed|paid; viewed events deduped) in src/app/share/[token]/page.tsx
- [X] T047 [US2] Option selection + homeowner question routes in src/app/api/share/[token]/{select-option,question}/route.ts
- [X] T048 [US2] OTP provision: request/verify routes, stub mode `0000`, short-lived signing grant, verification_mode audit-flagged (FR-013a) in src/modules/contract/otp.ts, src/app/api/share/[token]/otp/
- [X] T049 [US2] Dropbox Sign embedded signing + webhook finalize → immutable contract + signature_record bound to document version; stuck/failed finalization surfaces a visible state on the proposal with responsible-user notification (events.md failure contract) in src/integrations/sign.ts, src/app/api/share/[token]/sign/route.ts, src/jobs/signing.ts
- [X] T050 [US2] Stripe Connect Standard onboarding for companies in src/app/(office)/settings/payments/page.tsx, src/integrations/stripe.ts
- [X] T051 [US2] Deposit PaymentIntent — card + ACH (us_bank_account) — direct charge + application_fee, deposit amount computed by the T083-tested money-math module, payment UI in src/modules/payment/deposit.ts, src/app/api/share/[token]/pay/route.ts, src/app/share/[token]/pay/page.tsx
- [X] T052 [US2] Stripe webhook processing: payment states incl. ACH multi-day `processing` and delayed-failure that restores the retry path, receipts, retry preserved (SC-008); exhausted-retry failures render a visible state on the payment record (events.md failure contract) in src/jobs/payments.ts
- [X] T053 [US2] Contractor real-time status feed (proposal_event stream on lead/proposal pages) in src/app/(office)/proposals/[id]/activity.tsx
- [X] T054 [P] [US2] Wisetack financing section on share page (config-gated, referral-only, graceful absence) in src/integrations/wisetack.ts
- [X] T055 [US2] Version guard: supersede flow, exactly one signable version, post-signature edits require new version in src/modules/proposal/versions.ts
- [X] T056 [US2] Notifications on signed/deposit-paid/payment-failed to assigned user (uses T024) in src/jobs/notify-sales.ts
- [X] T090 [US2] Proposal expiry cron (proposal/expiring.soon daily) + expired-link "request a fresh link" flow notifying the contractor in src/jobs/proposal-expiry.ts, src/app/share/[token]/expired.tsx
- [X] T057 [US2] Golden-path e2e green (T044 passes) + payment-failure retry spec including an ACH delayed-failure case in e2e/payment-retry.spec.ts

**Checkpoint**: Money loop closed — lead to collected deposit works end-to-end

---

## Phase 5: User Story 3 - No lead waits (Priority: P3)

**Goal**: Hosted lead form + instant SMS acknowledgment + unified reply threads + pipeline board
with automatic stage advancement and human-confirmed dedupe.

**Independent Test**: Create leads via form, manual, and inbound text; verify sub-2-minute
acknowledgment for consented/textable leads and the manual-follow-up flag for the rest, thread
capture, pipeline placement, auto-advance on proposal/sign/pay events, and merge suggestions on
a deliberate duplicate.

### Implementation for User Story 3

- [X] T058 [P] [US3] Hosted lead form page + POST route (rate limit, honeypot, SMS consent capture) in src/app/forms/[companySlug]/page.tsx, src/app/api/forms/[companySlug]/leads/route.ts
- [X] T059 [US3] lead/created pipeline job: geocode, dedupe fingerprint, assignment rule, ack SMS within SLA, notify assignee in src/jobs/lead-created.ts
- [X] T060 [US3] Twilio integration: outbound sends with consent + quiet-hours check, inbound webhook → conversation threads, lead auto-creation from unknown-number inbound texts (source=sms), STOP → opt-out block, failed-delivery status visible in the thread (events.md failure contract) in src/integrations/twilio.ts, src/jobs/sms.ts
- [X] T061 [US3] Messaging settings UI: ack template, consent basis, sender number in src/app/(office)/settings/messaging/page.tsx
- [X] T062 [US3] Pipeline board UI with fixed stage machine + auto-advance wiring from proposal/contract/payment events, plus manual lead creation form (incl. staff-logged phone calls, verbal SMS-consent basis checkbox) in src/app/(office)/leads/page.tsx, src/app/(office)/leads/new/page.tsx
- [X] T063 [US3] Lead conversation UI (thread, send, media, per-message delivery status incl. failures) in src/app/(office)/leads/[id]/messages.tsx
- [X] T064 [P] [US3] Dedupe suggestion engine + human-confirmed merge flow (audited) in src/modules/crm/dedupe.ts, src/app/(office)/leads/[id]/merge.tsx
- [X] T065 [US3] SC-004 instrumentation: ack latency metric + PostHog funnel in src/modules/crm/metrics.ts
- [X] T086 [P] [US3] Twilio contract tests: inbound message, STOP keyword, delivery status callbacks against sandbox fixtures in src/integrations/twilio.contract.test.ts
- [X] T066 [US3] Lead-intake integration spec (form/manual/inbound-text channels → consent-scoped ack or manual-follow-up flag + placement + auto-advance) in e2e/lead-intake.spec.ts

**Checkpoint**: Speed-to-lead live; all three revenue stories independently working

---

## Phase 6: User Story 4 - Bring your numbers with you (Priority: P4)

**Goal**: Price book + customer/history import with human-reviewed mapping (AI-suggested), and
the free structured full-export guarantee.

**Independent Test**: Import a sample spreadsheet price book, generate an estimate using those
exact rates with citations, then run a full export and verify completeness.

### Implementation for User Story 4

- [ ] T067 [P] [US4] import_batch schema + parse/mapping engine in src/db/schema/import.ts, src/modules/import/index.ts
- [ ] T068 [US4] Price-book import UI: upload → claude-sonnet-5 mapping suggestions (as ai_event) → human review → apply; nothing applies unreviewed in src/app/(office)/settings/price-book/import/page.tsx
- [ ] T069 [P] [US4] Customer/history CSV import with the same review gate in src/modules/import/customers.ts
- [ ] T070 [US4] Source-citation test: estimates price only from imported items or labeled baseline; FR-008 blocks verified in src/modules/estimate/sourcing.test.ts
- [ ] T071 [P] [US4] export_job + bundle builder (CSV/JSON + media manifest, presigned, no fee gate) in src/modules/export/index.ts, src/app/api/export/route.ts
- [ ] T072 [US4] Import→export round-trip completeness spec in e2e/export.spec.ts

**Checkpoint**: Onboarding + data portability complete — migration offer is real

---

## Phase 7: Polish & Cross-Cutting Concerns

- [ ] T073 Run the Impeccable design process before first shipped screens (design doc §6): PRODUCT.md init → world workshop with mandatory concept-seed roll → founder picks world on decision page → direction contract placed in the true root layout src/app/layout.tsx (covers office, share, and forms surfaces)
- [ ] T074 [P] Apply chosen world across office shell + share-link + lead form; build the "estimate assembles itself" signature moment on review + share pages (60fps, reduced-motion respected); then run the Impeccable detector (detect.mjs) + finish review before the first design-partner-facing screens ship (constitution Development Workflow)
- [ ] T075 [P] Performance budget audit: p75 <100ms interactions, prefetch, skeleton discipline (>300ms only), virtualized tables — measured via PostHog + Lighthouse; fixes applied
- [ ] T076 [P] Accessibility pass: WCAG AA contrast, visible focus, reduced motion, 360px responsive across office + share surfaces
- [ ] T077 Security hardening review: rate limits on all public/tokenized routes, share-token entropy, RLS isolation checklist in docs/ops/security-review.md; then run /security-review on the branch
- [ ] T078 [P] Weekly ai/disposition.rollup job + per-company acceptance dashboard (SC-002 default-on evaluation) in src/jobs/rollup.ts, src/app/(office)/settings/ai/page.tsx
- [ ] T079 [P] Grow golden eval set during US1–US2 design-partner sessions toward 30–50 cases (≥30 is a public-launch gate; obtain explicit partner consent for eval use in the design-partner agreement — constitution VII) in evals/golden/
- [ ] T080 [P] Ops runbooks: webhook replay, 10DLC status, measurement-provider BD tracker (gates T087) in docs/ops/
- [ ] T081 Quickstart validation: fresh-clone walkthrough of quickstart.md; fix drift
- [ ] T089 Cross-cutting audit-trail wiring + test: every mutation of estimates, estimate lines, proposals, contracts, signatures, payments, lead stage transitions, merges, and exports writes an audit row with previous_value; DB-level append-only enforcement (no UPDATE/DELETE + guard trigger) in src/modules/audit/wiring.test.ts, src/db/migrations/ (implemented alongside US1–US2, verified here)
- [ ] T082 Public-launch gate checklist in docs/ops/launch-gates.md: real OTP delivery replaces stub (FR-013a), 10DLC approved, Stripe live mode, SC-002 ≥80% acceptance gate met, golden eval set ≥30 verified cases, audit-trail wiring verified (T089), export guarantee verified, Dropbox Sign test_mode flipped to false (hardcoded true during beta — non-binding signatures if forgotten)

---

## Dependencies & Execution Order

### Phase Dependencies

(Phases are numbered Phase 1–7; P1–P4 always refers to story *priority*, never phase order.)

- **Phase 1 Setup**: none. **Phase 2 Foundational**: after Setup — blocks all stories.
- **Phase 3 / US1**: after Foundational. T087 is additionally blocked on the external
  measurement-provider agreement (see docs/ops/measurement-bd.md) and may land any time after
  T029 without blocking the US1 checkpoint.
- **Phase 4 / US2**: after Foundational; consumes US1's proposal + share token (T040, T042) —
  for fully independent testing, seed a proposal fixture. T083 (deposit math tests) precedes
  T051.
- **Phase 5 / US3**: after Foundational; auto-advance wiring (T062) consumes US2 events but the
  story tests independently with manual stage moves.
- **Phase 6 / US4**: after Foundational; T070 consumes US1's estimate engine.
- **Phase 7 Polish**: T073/T074 (design world + detector/finish review) must run before the
  first design-partner-facing screens ship (ideally parallel with late US1); T089 audit wiring
  is implemented alongside US1–US2 and verified here; the rest after desired stories complete.

**New-task ID note**: T083–T091 were added during analysis remediation and are placed inside
their owning phases above; execution order follows phase position, not raw ID order.

### Within stories

Tests written first and failing (T025–T027, T044) → schema → domain modules → jobs → UI →
integration green. Commit after each task or logical group.

### Parallel opportunities

- Setup: T002, T003, T004, T006, T007, T010 together after T001.
- Foundational: T014, T015, T016, T018, T019, T021, T022, T023 together after T011–T013.
- US1: T025, T026, T027 together; then T028, T031, T034, T040 (schemas) together.
- US2: T044, T083, T084, T085, T045, T054 in parallel with early US2 tasks.
- A solo founder works sequentially by priority; the [P] markers mark safe interleave points
  when parallelizing with agents.

---

## Implementation Strategy

**MVP first**: Setup → Foundational → **US1 only** → stop and validate with wizard-of-Oz
design-partner sessions (the kill-test from the design doc). US1 alone is the outreach demo.

**Incremental delivery**: US2 closes the money loop (chargeable beta) → US3 makes it a daily
tool → US4 makes the migration offer real → Polish gates public launch. Each checkpoint ships
to design partners; charging starts once US2 lands.

---

## Summary

- **Total tasks**: 91 (T001–T091; T083–T091 added in analysis remediation, placed in-phase)
- **Per phase**: Setup 10 · Foundational 14 · US1 22 · US2 18 · US3 10 · US4 6 · Polish 11
- **Test/eval tasks**: 14 (T025–T027, T044, T057, T066, T070, T072, T083–T086, T089, T091) + eval CI gate (T043)
- **Format**: all tasks use `- [ ] Txxx [P?] [Story?] description + file path` ✅
