# Implementation Plan: Estimate-to-Cash Sales Money Path

**Branch**: `001-estimate-to-cash` | **Date**: 2026-08-08 | **Spec**: [spec.md](spec.md)
**Input**: Feature specification from `/specs/001-estimate-to-cash/spec.md`

**Note**: Filled by `/speckit-plan`. Product/architecture authority: `docs/superpowers/specs/2026-08-08-construction-os-design.md`; market evidence: `docs/research/2026-08-08-market-research.md`; governance: `.specify/memory/constitution.md` v1.0.0.

## Summary

Build the roofing sales money path end-to-end in one multi-tenant web application: lead intake
(manual + hosted form) with instant SMS acknowledgment → customer/property records → roof
measurement (manual/photo-assisted first-class; provider ordering behind an adapter) → AI-drafted
full-replacement estimate priced from the company price book with per-line confidence, source,
and disposition tracking → Good/Better/Best proposal → homeowner share-link (view → select →
OTP-stub sign → deposit) → contractor real-time status. Invite-only beta; billing off-product.

Technical approach: a single Next.js monolith (office UI + homeowner share-link + API/webhooks)
on Postgres with company-scoped RLS, background jobs on a managed queue, AI on the Claude API
behind an `ai_event` governance layer, and all commodity capabilities embedded (Stripe Connect,
Twilio, Dropbox Sign, Wisetack) per constitution Principle V.

## Technical Context

**Language/Version**: TypeScript 5.x on Node.js 22 LTS
**Primary Dependencies**: Next.js 15 (App Router, single app serving office UI, share-link, API
routes), Drizzle ORM, Inngest (background jobs/steps), Clerk (auth + organizations), Anthropic
SDK (`claude-sonnet-5` for extraction, message drafting, classification, and import mapping;
`claude-opus-5` for estimate-drafting reasoning), Stripe Connect (Standard accounts, direct charges + application fee), Twilio
(A2P 10DLC SMS), Dropbox Sign embedded signing, Google Maps Geocoding, shadcn/ui + Tailwind
(component base — visual world decided by the Impeccable workshop at UI start)
**Storage**: PostgreSQL 16 (Neon) with `company_id` row-level security on every tenant table;
pgvector (same DB) for search/RAG; Cloudflare R2 for photos/documents/report PDFs
**Testing**: Vitest (unit — all money math TDD per constitution), Playwright (e2e golden
workflow: lead → paid deposit), contract tests against Stripe/Twilio/Sign sandboxes, AI eval
harness (golden replacement-estimate set, 30–50 roofs) wired into CI
**Target Platform**: Web (Vercel); office UI desktop-first responsive, share-link mobile-first;
field PWA is the next slice
**Project Type**: Multi-tenant SaaS web application (single deployable)
**Performance Goals**: p75 interaction < 100 ms (optimistic UI); route transitions prefetched;
AI output always streams; skeletons only past 300 ms; 60 fps transform/opacity animation only
**Constraints**: Solo-maintainable (minimal service surface; one app, one DB, managed queue);
no money custody (processor-held funds only); AI never load-bearing (manual paths complete);
integrations queued/retried/idempotent with visible sync status; signing includes OTP step in
stub mode (`0000`) flagged in audit trail until real delivery ships (pre-public-launch gate);
infra < $200/mo pre-revenue
**Scale/Scope**: Beta: 10–20 companies, ~5–50 users each, low-thousands of leads; schema and RLS
designed for ~1k companies without rework; ~25 office screens + 5 share-link screens

## Constitution Check

*GATE: evaluated pre-Phase 0 and re-evaluated post-Phase 1.*

| # | Principle | Status | Evidence in this plan |
|---|---|---|---|
| I | One Connected Data Model | PASS | Single Postgres schema; spine Company→Customer→Property→Lead→Estimate→Proposal→Contract→Payment; measurement quantities flow to estimate lines by reference (FR-022); dedupe-merge with human confirm (FR-017) |
| II | AI Drafts, Humans Approve | PASS | `ai_event` table with confidence/sources/disposition; send actions gated on human approval (FR-016); manual estimate builder is complete without AI (FR-009); AI scope limited to replacement drafting (Clarification 2026-08-08) |
| III | Money Path Ships First | PASS | This slice IS the money path; no out-of-path modules included (no portal beyond share-link, no scheduling, no billing module — invite-only clarification) |
| IV | Field-First Simplicity | PASS (N/A-lean) | No field surface in this slice; share-link is mobile-first with single primary action; field PWA arrives Slice 2 |
| V | Embed Commodities, Build Differentiators | PASS | Stripe Connect, Twilio, Dropbox Sign, Wisetack embedded; measurement via provider-agnostic adapter — manual/photo paths ship first, provider ordering activates on partnership (BD-gated, task T087); build effort on AI estimating + price-book calibration + disposition loop |
| VI | Construction Memory From Day One | PASS | `ai_event` dispositions logged from first estimate; `job_actuals` table created in schema now (populated when Money slice lands); estimate lines store source attribution enabling later calibration |
| VII | Data Portability & Contractor Trust | PASS | Structured full export (FR-018) in slice scope; RLS tenant isolation; audit trail on estimates/proposals/contracts/signatures/payments (FR-020) |
| — | Quality & Performance Standards | PASS | Perf budget in Technical Context; AI default-on gated at ≥80% line acceptance (SC-002); TDD on money math incl. deposit/fee math; integration contract tests (Stripe/Sign/Twilio); Playwright golden workflow; queued/idempotent integrations |
| — | Legal Guardrails | PASS | No claim features in slice; SMS via registered A2P 10DLC with consent + opt-out; no recording features; contractor-supplied contract templates; processor-held funds; OTP stub mode recorded in signature audit trail (FR-013a) |

**Pre-Phase 0 verdict: PASS — no violations; Complexity Tracking empty.**
**Post-Phase 1 re-check (after data-model + contracts): PASS — design artifacts introduce no new
projects/services; single app + single DB + managed queue holds.**

## Project Structure

### Documentation (this feature)

```text
specs/001-estimate-to-cash/
├── plan.md              # This file
├── research.md          # Phase 0: technology decisions + rationale
├── data-model.md        # Phase 1: entities, relationships, states, RLS
├── quickstart.md        # Phase 1: dev environment + first run
├── contracts/
│   ├── api.md           # Public/share-link/API surface + webhooks
│   └── events.md        # Background job (queue) event contracts
├── checklists/
│   └── requirements.md  # Spec quality checklist (complete)
└── tasks.md             # Phase 2 (/speckit-tasks — not created here)
```

### Source Code (repository root)

```text
src/
├── app/                       # Next.js App Router
│   ├── (office)/              # Authenticated contractor UI: dashboard, leads, customers,
│   │                          #   properties, estimates, proposals, settings
│   ├── share/[token]/         # Homeowner share-link: proposal view/select/sign/pay
│   ├── forms/[companySlug]/   # Hosted public lead-capture form
│   └── api/                   # Route handlers: webhooks (stripe|twilio|sign|measurement),
│                              #   inngest endpoint, export, uploads
├── modules/                   # Domain logic (pure TS, unit-tested)
│   ├── crm/                   # leads, pipeline, assignment, dedupe
│   ├── property/              # properties, geocoding
│   ├── measurement/           # report model + provider adapter interface (manual|photo|api)
│   ├── pricebook/             # items, assemblies, baseline labeling, quantity formulas
│   ├── estimate/              # lines, totals math, markup/tax/waste, dispositions
│   ├── proposal/              # options, versions, share tokens, homeowner events
│   ├── contract/              # signing orchestration, OTP step (stub mode), audit binding
│   ├── payment/               # deposit/fee money math, intents, states, receipts
│   ├── messaging/             # SMS threads, templates, speed-to-lead, consent/opt-out
│   ├── ai/                    # prompts, drafting pipelines, ai_event layer
│   ├── import/                # import batches, mapping engine (price book, customers)
│   ├── export/                # structured full-company export
│   ├── audit/                 # audit_log write helper + wiring assertions
│   └── notifications/         # in-app + email fallback primitive
├── db/                        # Drizzle schema, RLS policies, migrations, seed (baseline book)
├── integrations/              # stripe.ts, twilio.ts, sign.ts, wisetack.ts, maps.ts,
│                              #   measurement-providers/
├── jobs/                      # Inngest functions (ai drafting, sms, webhook processing)
└── lib/                       # auth helpers, tenancy context, ui primitives

e2e/                           # Playwright: golden workflow + share-link mobile
evals/                         # Golden estimate set + eval runner (CI-gated)
```

**Structure Decision**: One Next.js application (no separate backend) — office UI, homeowner
share-link, hosted lead form, and all API/webhook surface live in a single deployable with
domain logic isolated in `src/modules/*` for unit testing. This is the smallest maintenance
surface for a solo founder (constitution V + design doc §2) while keeping module boundaries
clean enough to extract later if scale demands.

## Complexity Tracking

> Recorded at the end of implementation, not at planning time. The table was written "No
> constitution violations — table intentionally empty" and stayed that way while the build
> shipped a commodity capability in-house. Principle V requires the justification to be written
> **here**, so it is written here.

| Violation | Why Needed | Simpler Alternative Rejected Because |
|-----------|------------|-------------------------------------|
| **Principle V — e-signature built in-house.** Principle V names e-signature as an integration (Dropbox Sign), "never in-house builds". The Dropbox Sign embedded flow exists in the code (`src/integrations/sign.ts`, the embedded branch in `src/modules/contract/sign.ts`) but is **unreachable**: it requires `contract.document_url`, and that column has no non-test writer anywhere in the repository (known-limitations 2.2). So the only e-signature path that actually signs anything is the in-house one — typed name + ESIGN consent, `sha256` of the exact document, an append-only `signature_record`, and a database immutability trigger (`sign.ts:279-377`). | The money path is lead → estimate → proposal → **e-sign** → deposit (principle III). Without a working signature step the slice has no money path at all, and the branch could not ship. Reaching Dropbox Sign needs a PDF renderer, an R2 document upload, and a webhook consumer for the provider's callbacks — a slice of its own. The in-house path is also the only thing that prevents a homeowner dead-ending when Dropbox Sign is unconfigured or down, which is the same reason it stays even after the provider path is wired: a fallback that does not dead-end a homeowner mid-contract. | **Not building it and shipping without signing** was rejected: it deletes the money path. **Blocking the slice on the Dropbox Sign document pipeline** was rejected: it moves the whole branch behind a PDF/upload/webhook slice that has no other consumer yet. **Using the provider as the only path** was rejected because it makes an outage at a third party a legal dead end mid-signature, and because it would have shipped a path nothing in this repository has ever exercised against a real account. What is NOT justified here is having built it silently — the governance failure was the empty table, not the code. The build is now on the record as a deliberate commodity build, and it is reviewable as one: launch gate 0.2 is the decision point for whether Dropbox Sign becomes the real path or the in-house one is formally adopted. |
