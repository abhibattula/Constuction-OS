# Quickstart: Estimate-to-Cash Development Environment

## Prerequisites

- Node.js 22 LTS + pnpm 9
- A Neon Postgres project (or local Postgres 16 with the `pgvector` extension)
- Accounts/keys (sandbox/test mode everywhere): Clerk, Stripe (+ Stripe CLI), Twilio (test
  credentials until A2P campaign approves), Dropbox Sign (test mode), Anthropic API,
  Cloudflare R2, Inngest (dev server runs locally), Google Maps Geocoding

## Setup

```bash
pnpm install
cp .env.example .env.local     # fill the variables below
pnpm db:migrate                # drizzle migrations (includes RLS policies)
pnpm db:seed                   # baseline price book (labeled), demo company, sample roofs
```

`.env.local` variables (grouped): `DATABASE_URL`, `CLERK_*`, `STRIPE_SECRET_KEY` +
`STRIPE_WEBHOOK_SECRET` + `STRIPE_CONNECT_*`, `TWILIO_*`, `DROPBOX_SIGN_*`, `ANTHROPIC_API_KEY`,
`R2_*`, `GOOGLE_MAPS_KEY`, `INNGEST_*`, `SIGN_VERIFICATION_MODE=stub` (beta default; stub OTP
code is `0000` and is audit-flagged).

## Run

```bash
pnpm dev                       # Next.js app
pnpm inngest:dev               # local job runner (second terminal)
stripe listen --forward-to localhost:3000/api/webhooks/stripe   # third terminal
```

Golden path smoke (after seed): sign in → demo company → create lead (watch ack SMS log in
Inngest dev UI) → open property → enter manual measurement → "Draft estimate with AI" → review
lines (confidence chips; accept/edit) → build G/B/B proposal → approve & send → open the share
link in an incognito/mobile viewport → select option → OTP `0000` → sign (test mode) → pay with
Stripe test card `4242…` → watch lead auto-advance to Won.

## Tests & gates

```bash
pnpm test                      # Vitest unit (money math is TDD-first)
pnpm test:e2e                  # Playwright golden workflow (lead → paid deposit)
pnpm evals                     # AI golden estimate set — runs in CI on prompt/model changes
pnpm lint && pnpm typecheck
```

CI gates (all required): unit + e2e green, eval score not regressed, migrations apply cleanly
to a Neon branch, no `SIGN_VERIFICATION_MODE=stub` in production env config at public-launch
gate.

## Conventions

- Money in integer cents; totals computed from lines, never hand-set.
- Every AI call goes through `src/modules/ai` (writes `ai_event` first — no direct SDK calls
  from UI or other modules).
- Every tenant query runs inside the tenancy context helper (sets RLS `company_id`); no raw
  cross-tenant queries anywhere.
- Webhooks: verify → persist raw → enqueue → 200. Business logic lives in `src/jobs/*`.
- UI: shadcn/ui base; before shipping the first real screens, run the Impeccable world workshop
  (design doc §6) and re-skin tokens — do not invent an ad-hoc visual identity.
