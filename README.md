# Construction OS

An operating system for US roofing contractors. This repository contains the first slice —
**estimate-to-cash**: a lead arrives, becomes a measured property, becomes an AI-drafted estimate
priced from the contractor's own price book, becomes a Good/Better/Best proposal, gets signed on
the homeowner's phone, and collects a deposit.

"Construction OS" is a working name. Naming is still open (`PRODUCT.md`).

This README has two halves. [**For the founder and stakeholders**](#for-the-founder-and-stakeholders)
explains what the product is and what actually ships today.
[**For developers**](#for-developers) is how to run it, how it is built, and how to test it.

---

## For the founder and stakeholders

### Who it serves

Owners and estimators at US roofing companies with 3–100 employees, plus their salespeople.
Homeowners are the second audience: they never get an account, they get a link on their phone.

The product's bet, stated plainly: contractors do not distrust AI estimating because it is
inaccurate — they distrust it because it will not show its work. So every AI-drafted line here
carries a confidence level, the source it was priced from, and a review state, and no number
reaches a homeowner until a human has pressed a button.

### What ships today

Grouped by the four user stories in `specs/001-estimate-to-cash/spec.md`. Read the caveats — they
are load-bearing.

**US1 — Address to send-ready proposal.**
Customers, properties (permanent records), and leads. Roof measurements recorded manually or with
photo assistance, both first-class. AI-drafted replacement estimates with per-line confidence,
source attribution (measurement report / price-book item / labeled industry baseline), and a
review surface where every line is accepted, edited, or rejected by a human. A complete manual
estimate builder that works with the AI switched off entirely. Good/Better/Best proposal
composition with company branding, terms, and a payment schedule.

*Not built:* ordering measurement reports from a provider (GAF QuickMeasure, Roofr). The adapter
interface, the report model, and the ingestion path exist; the ordering activation is blocked on a
partner agreement (`docs/ops/measurement-bd.md`, spec task T087). AI drafting covers full roof
replacements only — repairs are estimated with the manual builder and saved assemblies.

**US2 — Homeowner signs and pays from their phone.**
A tokenized share link with no login: view the proposal, compare tiers, select one, ask a
question, pass a one-time-code step, sign, and pay a deposit by card or bank transfer through
Stripe. Every homeowner action writes an event the contractor sees. Contracts become immutable at
signature; changes require a new proposal version.

*Not real yet:* the one-time-code step runs in stub mode and accepts the fixed code `0000` —
delivery of a real code is a public-launch gate, and every signature record stores which mode was
used. **What actually signs today is the native typed-name + ESIGN-consent capture, not Dropbox
Sign.** The embedded provider path is wired but unreachable: it needs `contract.document_url`, and
nothing renders a proposal to a PDF at a fetchable URL, so `startOrFinalizeSigning` falls back to
native every time — deliberately, rather than dead-ending the homeowner. Dropbox Sign would also
run with `test_mode` on during the beta, which means beta signatures would not be legally binding
either way. All of it is tracked in `docs/known-limitations.md` (2.2) and
`docs/ops/launch-gates.md`.

*Also not built:* nothing delivers the share link to the homeowner. `approveAndSend` notifies the
contractor; the contractor copies the link and sends it themselves.

**US3 — No lead waits.**
A hosted lead form per company, inbound-text intake, and manual entry. Leads with a textable
number and a recorded consent basis get an automatic acknowledgment text; every other lead is
flagged to a human for follow-up in the same window. Two-way SMS threaded onto the lead. STOP
handling, quiet hours for non-transactional messages, a pipeline board, and duplicate-merge
suggestions that only merge when a human confirms.

*Not real yet:* the A2P 10DLC campaign that lets those texts reach US consumers at volume is not
registered (`docs/ops/10dlc.md`). Until it is, carrier filtering applies.

**US4 — Bring your numbers with you.**
Price-book import from spreadsheets (CSV) with AI-suggested column mapping and a human review step
that nothing bypasses. A free, complete, structured export of everything a company has ever
entered — CSV and JSON per entity plus a media manifest, no fee, no support ticket.

*Known limits:* the export bundle is assembled in memory, so peak memory scales with tenant size.
The media manifest lists uploaded files but the bundle does not carry their bytes. Customer/history
import goes through the same mapping-and-review gate and is unit-tested, but **has no screen** —
`createImportBatch` is only ever called with `type: "price_book"`, so it can only be run for a
tenant by hand. See `docs/known-limitations.md`.

### What is deliberately not here

No self-serve signup and no in-product subscription billing — this slice is invite-only, and
companies are provisioned by the vendor. No field app (Phase 2). No scheduling, job costing,
production management, or accounting sync. No insurance-claim workflow. The platform never holds
money: deposits are direct charges on the contractor's own Stripe account.

### Honest status

The build is complete against the spec's four stories. It has never been run against a real
company, a real homeowner, or a real dollar. Before it is, read `docs/ops/launch-gates.md` and
`docs/known-limitations.md` — in that order.

### Where to read further

| You want | Read |
| --- | --- |
| How to use the product | `docs/manual/README.md` |
| How the system works | `docs/architecture.md` |
| What changed in this release | `docs/release-notes.md` |
| What is not built, honestly | `docs/known-limitations.md` |
| What must be true before launch | `docs/ops/launch-gates.md` |
| Setting up external services | `docs/ops/services.md` |
| Security checklist per release | `docs/ops/security-review.md` |
| Running incidents | `docs/ops/runbooks.md` |
| Requirements and success criteria | `specs/001-estimate-to-cash/spec.md` |
| Governing principles | `.specify/memory/constitution.md` |

---

## For developers

### The shape of it, in one paragraph

One Next.js 15 application is the entire deployable. It serves the contractor's office UI, the
homeowner's share link, the hosted lead form, and every API and webhook route. Domain logic lives
in `src/modules/*` as plain TypeScript so it can be unit-tested without a browser. Data lives in
one PostgreSQL database with row-level security on `company_id`, reached only through a sealed
`withCompany` wrapper that sets the tenant context on every transaction — importing the raw
database client is a lint error. Anything slow, retryable, or triggered by an external system runs
as an Inngest background job: AI drafting, SMS, webhook processing, export builds, expiry sweeps.
AI runs through a governance layer that writes an `ai_event` row before any output reaches the UI,
and the server — not the model — computes every price from the company's price book. Webhooks all
follow the same shape: verify the signature, persist the raw event, enqueue, return 200.

The full version of that paragraph, with the state machines and the reasoning, is
`docs/architecture.md`. The technology decisions with their alternatives are
`specs/001-estimate-to-cash/research.md` (D1–D14).

### Key decisions

| Decision | Choice | Why |
| --- | --- | --- |
| Application shape | Single Next.js monolith | One maintenance surface for a solo founder; no cross-service contracts |
| Database | PostgreSQL 16 (Neon) + Drizzle, RLS on `company_id` | Tenant isolation enforced in the database, not only in application code |
| Auth | Clerk with Organizations | Company = organization; roles `owner_office` and `sales` |
| Background jobs | Inngest | Step functions with retries and idempotency; no worker infrastructure |
| Payments | Stripe Connect **Standard**, direct charges + application fee | The platform never touches funds; the contractor owns the Stripe relationship |
| E-signature | Dropbox Sign embedded | Inherit ESIGN/UETA evidence packaging rather than build it |
| SMS | Twilio, one platform A2P 10DLC campaign, per-company sender numbers | Compliance is a release gate, not a feature |
| Measurement | Provider-agnostic adapter; manual and photo-assisted ship first | Provider API access is a business-development dependency |
| AI | Anthropic Claude behind an `ai_event` governance layer | Constitution II implemented as a data layer, not a policy document |
| Files | Cloudflare R2, private bucket, presigned reads | Zero egress cost; no public object is ever addressable |

### Prerequisites

- Node.js 22 or newer
- pnpm 10.33.0 (pinned in `packageManager`)
- A PostgreSQL 16 database — only for `pnpm dev`, `pnpm db:migrate`, and `pnpm db:seed`.
  The test suite does not need one (see below).

### Getting started

```sh
pnpm install
```

That is enough to run everything except the dev server. Now the interesting part:

```sh
pnpm typecheck   # tsc --noEmit
pnpm lint        # eslint
pnpm test        # vitest — the whole suite
pnpm build       # next build
pnpm evals       # golden estimate set, deterministic mode
```

**All five of those pass with no environment variables set at all.** No `.env.local`, no database,
no API keys, no network. This is deliberate and it is worth understanding before you change
anything:

- `src/lib/env.ts` validates environment variables with Zod but treats every external-service
  group as optional. `hasIntegration()` is the single source of truth for whether an integration
  is configured, and every integration feature-flags itself off when its variables are absent —
  Stripe, Twilio, Dropbox Sign, Anthropic, R2, Maps, Resend, Sentry, PostHog, Inngest cloud.
- Tests that need a real database get one: Vitest runs against
  [pglite](https://github.com/electric-sql/pglite), an actual PostgreSQL compiled to WebAssembly,
  in-process. Migrations and RLS policies run against it exactly as they would against Neon.
- The eval harness's default `deterministic` mode calls no model and needs no key.

The practical consequence: a fresh clone on a fresh machine is green in one command, CI needs no
secrets for its required checks, and any failure you see is a real failure.

To run the app itself you need a database:

```sh
cp .env.example .env.local          # then set DATABASE_URL
pnpm db:migrate                     # apply src/db/migrations/*.sql
pnpm db:seed                        # idempotent demo tenant — see below
pnpm dev                            # http://localhost:3000
```

In a second terminal, if you are working on background jobs:

```sh
pnpm inngest:dev                    # local Inngest dev server, no keys needed
```

`pnpm db:seed` creates one self-contained demo company: settings, an owner and a sales user, two
customers with a property each, two leads (one with an SMS thread), a ~15-item **labeled
industry-baseline** price book with a "Standard Asphalt Replacement" assembly wired to quantity
formulas, and one completed manual measurement report. It is idempotent on the company slug.

To create a real (empty) company the way the vendor does during the invite-only beta:

```sh
pnpm provision --name "Acme Roofing" --slug acme-roofing --owner-email owner@acme.com
```

Idempotent on slug. With `CLERK_SECRET_KEY` set it also creates the Clerk organization and sends
the owner an admin invitation; without it, provisioning is local-only and the Clerk link can be
re-run later.

Provisioning also applies the industry-baseline starter catalog and the "Standard Asphalt
Replacement" assembly (`src/modules/pricebook/baseline.ts` — the same definition
`pnpm db:seed` gives the demo tenant, so the two cannot drift). It is skipped when the company
already has a price book or an assembly, so a re-provision never duplicates it and never
interleaves baseline rows with a catalog the contractor has imported. Every row it writes is
`origin: "baseline"` + `baseline_labeled: true`: these are **industry baseline prices, not the
contractor's own**, and every estimate line priced from one blocks proposal generation until a
human replaces it (FR-008, constitution VI).

Note what provisioning still does **not** create: no users beyond the owner. And note the
remaining gap — `createAssembly` / `addAssemblyItem` have no caller in `src/app`, so assemblies
still cannot be **authored or edited** through the product; the starter assembly above is the
only one a company gets without a founder-run script.

Which environment variables exist, and which are needed together, is `.env.example`. What to
create at each provider is `docs/ops/services.md`.

### Project structure

```text
src/
├── app/
│   ├── (office)/          Authenticated contractor UI — briefing, leads, properties,
│   │                      estimates, proposals, settings
│   ├── share/[token]/     Homeowner proposal: view, select, sign, pay (no account)
│   ├── forms/[slug]/      Hosted public lead form, one per company
│   ├── api/               Webhooks (stripe, twilio, sign), share-link routes, export,
│   │                      uploads, notifications, the Inngest endpoint
│   └── _ui/               Shared primitives + the contrast test that guards the palette
├── modules/               Domain logic, plain TypeScript, unit-tested
│   ├── ai/                Prompts, drafting, the ai_event gateway, disposition rollup
│   ├── audit/             audit_log writer + the cross-cutting wiring proof
│   ├── contract/          Signing orchestration, OTP step, document-hash binding
│   ├── crm/               Leads, assignment, dedupe, opt-out
│   ├── estimate/          Lines, totals math, dispositions, draft staleness
│   ├── export/            Bundle builder + hand-rolled zip
│   ├── import/            CSV parse, mapping engine, price-book and customer appliers
│   ├── measurement/       Report model + photo-assisted entry
│   ├── payment/           Deposit math, Connect onboarding, PaymentIntents
│   ├── pricebook/         Items, assemblies, the deterministic formula evaluator
│   ├── proposal/          Options, versions, share tokens, render, send
│   └── webhooks/          Raw-event intake and idempotency
├── db/                    Drizzle schema, 37 SQL migrations, RLS, tenancy wrapper, seed
├── integrations/          stripe, twilio, sign, wisetack, maps, r2, webhook-verify,
│                          measurement-providers/
├── jobs/                  Inngest functions
└── lib/                   auth, env, observability, storage keys, JSON patch

e2e/                       Playwright: smoke, golden path, lead intake, export, payment retry
                           (+ playwright.config.ts — `pnpm test:e2e` points at it)
evals/                     Golden estimate set + runner
scripts/                   provision-company.ts
docs/                      Manual, architecture, ops runbooks, known limitations
specs/001-estimate-to-cash/  Spec, plan, research, data model, contracts, tasks
```

Note two differences from the layout in `specs/001-estimate-to-cash/plan.md`, which was written
before the build: there is no `src/modules/messaging/` (SMS lives in `src/jobs/sms.ts`,
`src/modules/crm/optout.ts`, and `src/db/schema/messaging.ts`) and no `src/modules/property/`
(property logic sits in `src/modules/measurement/` and the route handlers). The code is the truth.

### Tests and evals

```sh
pnpm test                 # Vitest, whole suite, no env vars, no network
pnpm test:watch
pnpm test:e2e             # Playwright — needs a built app and a database
pnpm evals                # deterministic golden-set scoring, no API key
tsx evals/runner.ts --mode=ai   # real model call; needs ANTHROPIC_API_KEY
```

What the suite is made of:

- **Money math is test-first.** Deposit and fee arithmetic, estimate totals, markup, tax, and
  waste all have failing-first unit tests, per the constitution.
- **Database tests use a real Postgres.** pglite runs in-process, migrations applied, so RLS
  policies, CHECK constraints, guard triggers, and the append-only audit enforcement are all
  exercised for real rather than mocked.
- **`src/modules/audit/wiring.test.ts`** asserts that every money, legal, and consent mutation
  writes an audit row with a previous value, and fails if a new mutation is added without one.
- **`src/app/_ui/contrast.test.ts`** parses the shipped `globals.css` and asserts 55 color
  pairings in both themes. Changing a hex is what turns it red.
- **`src/db/rls-coverage.test.ts`** and `index-coverage.test.ts` are invariants, not examples:
  every tenant table must carry an RLS policy, every foreign key must be index-covered.
- **Evals** score the estimating pipeline against `evals/golden/*.json`. The deterministic mode
  runs in CI on every push as an ordinary unit test. See `evals/README.md` — including the
  honest statement of what the golden set does and does not yet prove.

CI (`.github/workflows/ci.yml`) runs typecheck, lint, and the unit suite on every push with zero
secrets. Playwright, the AI-mode evals, and the Neon migration apply are each gated on a secret or
repo variable being present, and skip cleanly when it is not.

### Deployment shape

Vercel hosts the app. Neon hosts Postgres (main branch for production, ephemeral branches for CI).
Inngest cloud runs the jobs against `/api/inngest`. Cloudflare R2 holds photos, imports, logos,
rendered contracts, and export bundles — **the bucket is private and must stay private**; every
read is a server-side GET or a short-lived presigned URL. Sentry takes errors and traces, PostHog
takes product analytics and the three named success-criteria funnels. Target cost pre-revenue is
under $200/month.

Two Stripe webhook endpoints both point at `/api/webhooks/stripe`: a platform-account endpoint
signed with `STRIPE_WEBHOOK_SECRET`, and a **Connect** endpoint signed with
`STRIPE_CONNECT_WEBHOOK_SECRET`. The second is not optional — every deposit event on a
contractor's connected account arrives signed with the Connect secret. Details in
`docs/ops/services.md`.

### Before you change anything

- Do not import the raw database client. Use `withCompany`. The lint rule exists because one
  missed tenant filter is a cross-tenant data leak.
- Do not add a way for AI output to reach a homeowner without a human action.
- Do not price anything on the client or in a model response — the server prices from the price
  book.
- Do not add a public URL for an R2 object.
- Money and legal mutations write to `audit_log`. The wiring test will tell you if you forgot.
- The visual system has rules and they are in `DESIGN.md`. It is not decoration: pencil versus
  ink is how this product says "a machine drafted this" versus "a human signed off".
