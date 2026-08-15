# Phase 0 Research: Estimate-to-Cash Sales Money Path

All Technical Context unknowns resolved. Market-level evidence lives in
`docs/research/2026-08-08-market-research.md` (10-agent research, Aug 2026); this file records
the implementation-level decisions for this slice.

## D1. Application shape — single Next.js monolith

- **Decision**: One Next.js 15 (App Router) app serving office UI, homeowner share-link, hosted
  lead form, and all API/webhook routes; domain logic in `src/modules/*`.
- **Rationale**: Solo maintenance surface (constitution V); no cross-service contracts to keep;
  Vercel deploy simplicity; share-link and office UI share the data layer and design tokens.
- **Alternatives considered**: Separate API service (premature — nothing else consumes it);
  tRPC monorepo packages (adds plumbing without a second consumer); Remix/SvelteKit (team
  familiarity and ecosystem breadth favor Next.js).

## D2. Database & tenancy — Postgres 16 (Neon) + Drizzle + RLS

- **Decision**: Neon Postgres; Drizzle ORM (SQL-first migrations); `company_id` on every tenant
  table with row-level security enforced via a per-request tenancy context; pgvector in-database.
- **Rationale**: RLS gives defense-in-depth for multi-tenancy (constitution VII); Drizzle's
  SQL-first model keeps RLS policies and migrations explicit; Neon branching gives cheap
  preview/test databases; one database keeps vector search and OLTP together at this scale.
- **Alternatives considered**: Prisma (heavier runtime, RLS friction); Supabase (bundles auth/storage
  we're sourcing elsewhere; RLS ergonomics good but platform lock spreads wider); app-layer-only
  tenancy (single bug = cross-tenant leak; rejected).

## D3. Auth & organizations — Clerk

- **Decision**: Clerk with Organizations (company = org; roles Owner/Office, Sales mapped to org
  roles); invite-only company creation by the founder.
- **Rationale**: Fastest correct multi-tenant auth for a solo founder (org invitations, session
  management, middleware); free tier covers the beta cohort comfortably.
- **Alternatives considered**: Better Auth (strong 2025-era OSS choice, no vendor cost — the
  designated fallback if Clerk pricing bites at scale); Auth.js v5 (org/role modeling is DIY);
  building auth (violates constitution V).

## D4. Background jobs — Inngest

- **Decision**: Inngest for all async work: AI drafting pipeline, SMS send/receive processing,
  webhook handling (Stripe/Twilio/Sign), measurement-report ingestion, export generation.
- **Rationale**: Step functions with retries/idempotency out of the box (constitution: queued,
  retried, idempotent, visible status); local dev server; serverless-friendly (no worker infra);
  free tier sufficient for beta.
- **Alternatives considered**: BullMQ + Redis (requires an always-on worker + Redis to operate);
  Trigger.dev (comparable; Inngest chosen for step-function ergonomics and event-first model);
  Vercel cron/queues (insufficient control over retries/fan-out).

## D5. Payments — Stripe Connect, Standard accounts, direct charges

- **Decision**: Contractors onboard as Stripe Connect **Standard** accounts; homeowner deposits
  are **direct charges** on the contractor's account with a platform `application_fee` (the
  take-rate lever, can be 0 during founding cohort); card + ACH (`us_bank_account`) payment
  methods; webhooks drive payment state.
- **Rationale**: Platform never holds funds (constitution legal guardrail — no money
  transmission); contractor owns its Stripe relationship, refunds, and disputes (right posture
  for an invite-only beta); application fee cleanly implements the fintech model later.
- **Alternatives considered**: Connect Express/Custom with destination charges (platform enters
  the funds flow + support burden — later, if the take-rate model demands it); non-Stripe
  processors (no reason at this stage).

## D6. SMS — Twilio with A2P 10DLC registered during Slice 0

- **Decision**: Twilio Programmable Messaging; register the platform's A2P 10DLC brand +
  campaign at project start (weeks-long lead time); one platform campaign for the beta with
  per-company sender numbers; consent capture on the lead form, STOP/opt-out handled natively;
  all message threads stored per-lead.
- **Rationale**: Speed-to-lead (FR-003) and homeowner reply threads (US3) both ride on SMS;
  compliance is a constitution-level release gate.
- **Alternatives considered**: Telnyx (viable, marginal savings not worth new surface); email-only
  acknowledgment (misses the documented speed-to-lead behavior — homeowners answer texts).

## D7. E-signature — Dropbox Sign embedded + our OTP provision

- **Decision**: Dropbox Sign embedded signing for the legal signature layer (ESIGN/UETA
  consent, disclosures, tamper-evident audit trail, document-version binding); our own
  identity-confirmation step wraps it per FR-013a: OTP flow scaffolded now, running in stub mode
  (`0000`, audit-flagged) during beta; real delivery via the existing Twilio/email rails before
  public launch.
- **Rationale**: Inherit signature case-law and evidence packaging instead of building it
  (constitution V); embedded flow keeps the homeowner on our share-link page; the OTP provision
  satisfies the clarified requirement without blocking beta.
- **Alternatives considered**: Documenso self-hosted (attractive OSS, but we'd own evidentiary
  quality alone — revisit when volume justifies); DocuSign (cost/complexity); fully native
  signing (rejected: legal surface for a solo founder).

## D8. Roof measurement — adapter interface; manual/photo first, provider via BD

- **Decision**: `MeasurementProvider` adapter interface with three implementations in order:
  (1) manual entry, (2) photo-assisted guided entry — both shipping in this slice as first-class
  (FR-005) — and (3) provider ordering (GAF QuickMeasure and/or Roofr reports) landed behind the
  same interface as soon as partner/API agreements conclude; provider reports ingest into the
  same `measurement_report` model with provenance.
- **Rationale**: Provider API access is a business-development dependency with unpredictable
  timing (partner programs, not self-serve — per market research); the spec already mandates the
  manual path never blocks on providers. The adapter keeps the estimate pipeline
  provider-agnostic and the "no re-keying" guarantee (FR-022) intact regardless of source.
- **Alternatives considered**: Building CV measurement (explicitly out — patents, accuracy bar,
  design doc §"do not compete on"); EagleView direct (highest per-report cost; add as a second
  adapter if partners demand it); blocking the slice on a signed provider deal (rejected).

## D9. Consumer financing — Wisetack referral embed

- **Decision**: Wisetack prequalification link/widget embedded in the proposal page when the
  company enables it; referral posture only (no lending, no brokering); graceful absence when
  not enabled or not approved.
- **Rationale**: Proven embed pattern in this exact market (JobNimbus/Roofr/Leap); measurably
  lifts close rates; zero cash-flow coupling (FR-015).
- **Alternatives considered**: GreenSky (bigger tickets — second lender in a Phase 2 waterfall);
  skipping financing (leaves documented close-rate value on the table for near-zero effort).

## D10. AI layer — Claude API with a governance data layer

- **Decision**: Anthropic SDK; `claude-sonnet-5` for high-volume work (photo classification,
  message drafting, import mapping suggestions), `claude-opus-5` for estimate drafting
  reasoning; structured JSON outputs validated at the boundary; prompt caching over the
  company's price book + assemblies context; every generation written to `ai_event`
  (model, inputs hash, output, confidence, sources, disposition) before it reaches the UI;
  estimate drafting runs as an Inngest pipeline streaming lines to the review surface.
- **Rationale**: Constitution II is implemented as a data layer, not a policy; per-line
  source/confidence is the product's trust architecture; caching keeps per-estimate cost low.
- **Alternatives considered**: Single-model-for-everything (Opus-only too costly for volume
  paths; Sonnet-only risks the estimate-quality gate); fine-tuning (nothing to tune on yet —
  the golden set and dispositions come first).

## D11. AI quality gate — golden eval set in CI

- **Decision**: `evals/` holds 30–50 verified full-replacement roof cases (measurement + price
  book + expert-approved estimate); a Vitest-based runner scores AI drafts on line-level
  precision/recall and price deviation; runs on every prompt/model change in CI; the >80%
  unedited-line-acceptance gate (SC-002) is additionally measured from live `ai_event`
  dispositions before default-enabling AI drafting per company.
- **Rationale**: Constitution quality standard; converts the design-phase kill-test into a
  permanent regression harness.
- **Alternatives considered**: promptfoo/braintrust (fine tools; a thin Vitest runner keeps the
  toolchain single and the golden set is bespoke anyway).

## D12. Files & media — Cloudflare R2

- **Decision**: R2 with presigned uploads for photos, report PDFs, proposal renders, exports;
  image resizing at the edge.
- **Rationale**: S3-compatible, zero egress fees (proposal pages are media-heavy), cheap at
  beta scale.
- **Alternatives considered**: S3 (egress cost), Vercel Blob (pricing at media volume), UploadThing
  (another vendor layer over the same primitive).

## D13. Hosting & operations — Vercel + Neon + Sentry + PostHog

- **Decision**: Vercel (app + edge), Neon (DB), Inngest cloud (jobs), Sentry (errors + tracing),
  PostHog (product analytics incl. funnel SC measurement). Target < $200/mo pre-revenue.
- **Rationale**: Zero-ops for a solo founder; preview deployments per PR pair with Neon branches
  for review environments.
- **Alternatives considered**: Single VPS (cheaper, but ops time is the scarcest resource);
  AWS-native (overhead unjustified at this scale).

## D14. UI foundation — shadcn/ui + Tailwind now; visual world via Impeccable at UI start

- **Decision**: Build screens on shadcn/ui + Tailwind tokens from day one; before the first real
  office/share-link screens ship, run the Impeccable process from the design doc §6
  (init → world workshop with mandatory concept-seed roll → founder picks the world → direction
  contract → DESIGN.md at finish); tokens then re-skin the component base.
- **Rationale**: Unblocks build velocity without pre-empting the committed design process; the
  share-link (Persuade surface) carries the signature "estimate assembles itself" moment.
- **Alternatives considered**: Designing the world first (blocks all build weeks on a decision
  the workshop makes better later); raw Radix (slower for identical outcome).

## Resolved-unknowns summary

| Unknown | Resolution |
|---|---|
| App shape / project count | Single Next.js monolith (D1) |
| DB/ORM/tenancy | Neon + Drizzle + RLS (D2) |
| Auth/orgs | Clerk (D3) |
| Jobs | Inngest (D4) |
| Payments legal posture | Connect Standard, direct charges + app fee (D5) |
| SMS compliance path | Twilio A2P 10DLC registered in Slice 0 (D6) |
| Signing + OTP stub | Dropbox Sign embedded + audit-flagged `0000` stub (D7) |
| Measurement provider risk | Adapter interface; manual/photo ship first (D8) |
| Financing | Wisetack referral embed (D9) |
| AI models/governance | Sonnet 5 volume + Opus 5 estimates + `ai_event` layer (D10) |
| AI quality gate | Golden eval set in CI + live disposition gate (D11) |
| Media storage | R2 (D12) |
| Hosting/observability | Vercel + Neon + Sentry + PostHog (D13) |
| UI foundation vs design process | shadcn base now, Impeccable world before first shipped screens (D14) |
