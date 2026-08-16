# Quickstart: Estimate-to-Cash Development Environment

Validated against the code on 2026-08-10 (T081). Where this file and the code disagree, the code
is the truth — fix this file.

## Prerequisites

- Node.js 22 LTS + pnpm 10 (the repo pins `pnpm@10.33.0` via `packageManager`)
- **That is all.** A database and every API key are optional — see below.

Optional, only if you want to run the app against real data:

- A Postgres 16 database (Neon, or local). `pgvector` is **not** used by anything in this build;
  it appears in the plan as future RAG scope only. **No Postgres and no Docker on your machine?**
  See "Running the app with no Postgres installed" below — it takes about a minute and gives you a
  real Postgres, not a substitute.
- Test/sandbox accounts for any integration you want to exercise. The canonical variable list is
  `.env.example`; what to create at each provider is `docs/ops/services.md`. Every integration
  feature-flags itself off when its variables are absent (`src/lib/env.ts`, `hasIntegration()`).

## Setup

```bash
pnpm install
```

Everything below runs green with **no environment variables, no database, and no network**:

```bash
pnpm typecheck
pnpm lint
pnpm test        # real Postgres in-process via pglite (see "Tests and gates" for the count)
pnpm build
pnpm evals       # deterministic golden-set scoring, no API key
```

This zero-environment posture is deliberate and load-bearing: CI's required checks run with no
secrets, a fresh fork is green in one command, and any failure you see is a real failure.

### Running the app against a database

```bash
cp .env.example .env.local      # PowerShell: Copy-Item .env.example .env.local
                                # then set DATABASE_URL
pnpm db:migrate                 # applies src/db/migrations/*.sql, including RLS policies
pnpm db:seed                    # demo tenant — prints the company UUID you need next
pnpm dev                        # http://localhost:3000
```

`pnpm db:migrate` exits 1 when `DATABASE_URL` is unset. `pnpm db:seed` prints
`db:seed: created demo company "demo-roofing" (<uuid>)` on a first run and
`… already exists (<uuid>) — skipping` afterwards; with `DATABASE_URL` unset it prints
`db:seed: DATABASE_URL is not set — nothing to seed.` and exits 0.

The seed is idempotent on the slug `demo-roofing` ("Demo Roofing Co.") and creates: company +
settings, an owner (`owner@demo.local`) and a sales user (`sales@demo.local`), two customers each
with a property, two leads (one with a short SMS conversation), a ~15-item **labeled
industry-baseline** price book with a formula-bearing "Standard Asphalt Replacement" assembly, one
`complete`/`manual` measurement report, an approved estimate with priced lines, and a draft
proposal with a "Good" option.

### Signing in with no Clerk keys — the default local mode

With Clerk unconfigured, `getSession()` falls back to a synthetic dev session built from three
variables. Set them in `.env.local`:

| Variable | Required | Notes |
| --- | --- | --- |
| `DEV_COMPANY_ID` | yes | The company UUID printed by `pnpm db:seed`. Must be a valid UUID — anything else throws at env parse and the app will not boot |
| `DEV_USER_EMAIL` | yes | **With a database configured, it must match an `app_user` row in `DEV_COMPANY_ID`** (case-insensitively) — `pnpm db:seed` creates `owner@demo.local` and `sales@demo.local`. No match means no session, and the terminal says so. With NO database, any address works: the id is derived deterministically as `sha256("construction-os-dev-user:" + email)` formatted as a UUID |
| `DEV_USER_ROLE` | no | `owner_office` (default) or `sales`. `/settings/*` requires `owner_office`; `sales` exercises the assignment-scoped views |

Both required variables must be present or the session is `null` and every office route redirects
to `/sign-in`. `getDevSession()` returns `null` unconditionally when `NODE_ENV === "production"` —
a production deploy missing Clerk keys hands out nothing.

Once Clerk keys are configured, the `DEV_*` variables are ignored entirely.

### Creating a real (non-demo) company

Invite-only beta: the vendor provisions companies.

```bash
pnpm provision --name "Acme Roofing" --slug acme-roofing --owner-email owner@acme.com
```

Idempotent on slug. With `CLERK_SECRET_KEY` set it also creates the Clerk organization and sends
the owner an admin invitation.

### Two variables worth understanding before you set them

**`SIGN_VERIFICATION_MODE`** — `stub | otp_sms | otp_email`. It has **no default**, deliberately:
a defaulted value is indistinguishable from an operator's decision, and this gate exists to force
one. The per-company mode lives on `company.sign_verification_mode` (which *does* default to
`stub`). The env var has two jobs:

1. **Production opt-in.** `requestOtp` / `verifyOtp` throw in production for a company still on
   `stub` **unless** `SIGN_VERIFICATION_MODE=stub` is set explicitly.
2. **Provisioning default.** `pnpm provision` seeds a new company's mode from it.

The old `"live"` value no longer exists and now throws at env parse.

In stub mode the OTP is always `0000`, nothing is sent, and `otp_requested` / `otp_verified`
events record `verificationMode: "stub"` in the audit trail.

**`APP_SECRET`** — the HMAC key for the short-lived post-OTP signing grant cookie. Absent in dev, a
public dev-only constant committed to this repository is used. Absent in **production**,
`signingSecret()` throws rather than sign a grant with a public key.

### Background jobs and webhooks

```bash
pnpm inngest:dev    # local Inngest dev server, no keys needed
                    # point it at http://localhost:3000/api/inngest
```

The endpoint currently serves 12 functions: health check, geocode, estimate draft, signing
finalize, payments webhook, proposal expiring-soon, proposal expiry sweep, lead created, SMS
inbound, import mapping, export build, AI disposition rollup.

```bash
stripe listen --forward-to localhost:3000/api/webhooks/stripe
```

The Stripe route does **dual-secret verification**: platform events verify against
`STRIPE_WEBHOOK_SECRET`, and every event the app actually processes (direct-charge
`payment_intent.*`, `charge.refunded`, `account.updated`) is a **Connect** event signed with
`STRIPE_CONNECT_WEBHOOK_SECRET`. The route 503s only when neither is set. The Stripe CLI's own
forwarded secret covers either scheme locally. The other two webhook targets are
`/api/webhooks/twilio` and `/api/webhooks/sign`.

## Golden path smoke test

### With no keys configured (the default)

Set `DEV_COMPANY_ID` and `DEV_USER_EMAIL`, then open `/`. There is no login screen and no company
picker in this mode — the session is pinned to `DEV_COMPANY_ID`.

**Today** (`/`) → **Leads** → **New lead** → open the lead. With Twilio unconfigured the
acknowledgment falls to the flagged-for-manual-follow-up branch (with an email acknowledgment where
an address exists), not an SMS — that branch is the spec's requirement, not a degraded mode.

Open the property → **Manage measurements** → under **New measurement** leave **Entry mode** on
**Manual**, enter quantities → **Save measurement** → **Mark as verified**. Back on the property,
under **Start an estimate** pick a **Job type**, choose the report under **Link measurement
(optional)**, and press **Start estimate**. Link it now — there is no path to attach a measurement
to an estimate afterwards.

On the estimate, add lines with **Write a line** or **Insert an assembly**. The AI block ("Draft
this estimate with AI" / button **Draft with AI**) renders whenever the estimate is a
**replacement**, has a measurement linked, is not approved, and has no draft already in flight
(`canRequestAiDraft`, `src/app/(office)/estimates/[id]/page.tsx`). It does **not** check for a key
or for any company setting — with no `ANTHROPIC_API_KEY` the button is still there, and pressing it
queues a draft that fails on the review screen with "AI is not configured — build this estimate
manually." and a **Build manually** link. That is the honest-degradation path, not a bug.

**Submit for review** → **Approve** → **Create proposal** (this seeds a starter **Good** option
from every line; add Better and Best in the builder) → **Approve & Send** → **Confirm & send**.

Copy the share link, open it in an incognito or mobile viewport: **Select this option** → **Sign
this proposal** → verification code `0000` → **Verify** → type the signer's name, tick the ESIGN
consent box, **Sign**. With Dropbox Sign unconfigured this uses the native typed-name capture, not
the embedded provider flow.

**Pay deposit** renders the honest "payments not configured — pay the contractor directly" state.
Money is never simulated.

### With Stripe configured

Same path, but the deposit is a real test-mode charge (card `4242 4242 4242 4242`). A processed
`payment_intent.succeeded` webhook advances the lead to **Won** automatically.

**Configuring Dropbox Sign changes nothing about the signing path today.** `embeddedPathAvailable`
requires `hasIntegration("dropboxSign")` **and** `contract.document_url`, and nothing in this
codebase renders a proposal to a fetchable document — `src/modules/proposal/render.ts` produces
live HTML only. So `startOrFinalizeSigning` falls back to the native typed-name capture on every
deploy, configured or not. That gate is deliberate (a half-wired embedded request would dead-end
the homeowner); it is `docs/known-limitations.md` 2.2.

## Tests and gates

```bash
pnpm test          # Vitest, zero env vars. Money math is TDD-first. Includes the
                   # deterministic eval gate (evals/runner.test.ts) and the
                   # pglite-backed database tests.
pnpm test:e2e      # Playwright — see the gating below
pnpm evals         # deterministic mode by default: no API key, no database, no network
pnpm lint && pnpm typecheck
```

**The count.** Last measured **2026-08-14: 97 files / 1133 tests, all passing**, at the default
worker count. No fixed number is quoted in the command block above, on purpose — an earlier
revision of this file asserted "95 files / 1105 tests" that had never been run, and a count
nobody re-measures rots into a claim about evidence that does not exist. Re-derive it rather than
trust a number in prose; `pnpm test` prints it on the last two lines.

**If the run is flaky, it is the machine, not the code.** Every database test boots its own
pglite instance in its worker, and a cold worker transforms the module graph on first dynamic
import. `vitest.config.ts` therefore sets `testTimeout: 20s` and `hookTimeout: 120s` — the 5s/10s
defaults produced false failures on a loaded 8 GB box, including on a three-line assertion whose
only cost was the `await import()` in front of it. If you still see failures, they will surface
as `Test timed out` / `Hook timed out` / `[vitest-pool]: Timeout starting forks runner` rather
than as assertion failures; confirm by running the named file alone before believing a
regression, and add `--maxWorkers=4` if memory is the constraint. A trailing `Timeout terminating
forks worker` after a green summary is teardown noise, not a failure — check the exit code.

**Evals.** `pnpm evals` runs `deterministic` mode, which evaluates each golden case's
`quantity_formula` through the real `src/modules/pricebook/formula.ts` and scores against the
case's expected lines. There are **10** golden cases today; **≥30 verified cases is a
public-launch gate** (T079/T082) and the set is not yet expert-curated — read `evals/README.md`
before trusting it to gate anything. AI mode is opt-in:
`tsx evals/runner.ts --mode=ai` or `EVAL_MODE=ai`, and without `ANTHROPIC_API_KEY` it prints a
message and exits 0.

**Playwright.** Out of the box only `e2e/smoke.spec.ts` runs. `golden-path.spec.ts`,
`lead-intake.spec.ts`, and `payment-retry.spec.ts` skip unless `E2E_DATABASE_URL` is set **and**
`E2E_ENABLED === "true"`; `export.spec.ts` additionally needs R2 credentials (`E2E_R2_*` or
`R2_*`); `payment-retry.spec.ts` additionally needs `STRIPE_SECRET_KEY` and
`STRIPE_CONNECT_TEST_ACCOUNT_ID`. The golden-path spec starts from seeded fixtures and runs
lead → proposal → share link → OTP `0000` → **native** sign → pay-unavailable. **None of these
specs has ever been executed green** — they are structurally verified only.

### CI

`.github/workflows/ci.yml`:

- **`checks` — always on, no secrets, required.** Install, typecheck, lint, `pnpm test`. The
  deterministic eval gate rides inside it, so an eval regression fails the build on every push.
- **`e2e` — skipped** unless the repo variable `E2E_ENABLED` is `"true"`. Not a required gate today.
- **`evals` — skipped** unless `secrets.ANTHROPIC_API_KEY` is set. Runs the same `pnpm evals`
  command, which exercises the real model call once a key exists.
- **`migrations` — skipped** unless `NEON_API_KEY` and `DATABASE_URL` are both set. Creates an
  ephemeral Neon branch, applies migrations, deletes the branch.

The public-launch gate is **not** in this file. It is `docs/ops/launch-gates.md` (T082).

## Conventions

- Money in integer cents; totals computed from lines, never hand-set.
- Every AI call goes through `src/modules/ai` — the `aiCall` gateway writes an `ai_event` row
  before any output reaches the UI. No direct SDK calls from the UI or from other modules. One
  sanctioned exception: `evals/runner.ts`'s `ai` mode makes a deliberately **ungoverned** offline
  model call for model-quality measurement. It reuses `buildEstimateDraftPrompt` but never
  `draftEstimateLines`, involves no tenant data, and nothing in `src/` imports `evals/`.
- Every tenant query runs inside `withCompany` (`src/db/tenancy.ts`), which sets the RLS
  `company_id` and `SET LOCAL ROLE app_user` per transaction. Importing the raw client is a lint
  error. The sanctioned `withoutTenant` escape hatch covers pre-tenant contexts (Clerk login,
  company-slug lookup), the session-less share surface, the non-tenant `webhook_events` table,
  cross-tenant background jobs, and the standalone CLIs (`migrate.ts`, `seed.ts`,
  `provision-company.ts`) which run as the connection's own role.
- Webhooks: verify signature → persist raw → enqueue → 200. Business logic lives in `src/jobs/*`.
- UI: the design system is `DESIGN.md` ("The Counter Ticket"). Use its tokens and utility classes
  (`t-display`, `t-data`, `t-btn`, `t-btn-stamp`, `ticket-head`, `pencil-mark`, `ruled-blank`, the
  `--rule-pitch` density variable). Do not introduce an ad-hoc visual identity. Note that
  shadcn/ui is **not** actually used — there is no `src/components/ui` directory and none of its
  dependencies are installed; the root `components.json` is vestigial.

## Running the app with no Postgres installed

Verified on Windows with neither Postgres nor Docker present. `embedded-postgres` downloads the
official PostgreSQL binaries and runs them as an ordinary child process, so this is real Postgres
— connection pooling, RLS roles and concurrent queries all behave as they will in production.

It lives in `.localdev/`, which is gitignored in full: the binaries, the cluster data, and its own
`node_modules`. Deleting that directory loses your local data and nothing else — `pnpm db:migrate
&& pnpm db:seed` rebuilds it. It is deliberately NOT a dependency of this repo; it is a
machine-local convenience, and CI never needs it.

**One-time setup** (a fresh clone will not have `.localdev/` — that is the point):

```bash
mkdir .localdev && cd .localdev && npm init -y && npm i embedded-postgres && cd ..
```

Then create `.localdev/server.mjs`:

```js
import EmbeddedPostgres from "embedded-postgres";
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const databaseDir = join(dirname(fileURLToPath(import.meta.url)), "pgdata");
const pg = new EmbeddedPostgres({
  databaseDir, user: "postgres", password: "postgres", port: 55432, persistent: true,
});
if (!existsSync(databaseDir)) await pg.initialise();
await pg.start();

// migration 0002 grants to `app_user`, so the role must exist before db:migrate
const client = pg.getPgClient();
await client.connect();
await client.query(`DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'app_user')
  THEN CREATE ROLE app_user LOGIN PASSWORD 'app_user'; END IF;
END $$;`);
await client.end();

console.log("postgres ready on 127.0.0.1:55432");
process.on("SIGINT", async () => { await pg.stop(); process.exit(0); });
setInterval(() => {}, 1 << 30);
```

**Every day after that — two terminals:**

```bash
pnpm dev:db         # terminal 1: leave it running
pnpm dev:turbo      # terminal 2: http://localhost:3000
```

First run only, once the database is up:

```bash
pnpm db:migrate     # applies every migration
pnpm db:seed        # prints the demo company's UUID
```

and put this in `.env.local` (gitignored), with the `DEV_*` variables from "Signing in with no
Clerk keys" above:

```bash
DATABASE_URL=postgres://postgres:postgres@127.0.0.1:55432/postgres
```

All office routes, the hosted lead form at `/forms/demo-roofing`, and the share surfaces render.

**What does not work without more setup**, and it is not a bug: sending anything (no Twilio,
Stripe or Resend keys), AI drafting (no `ANTHROPIC_API_KEY` — the manual "Draft with AI" action
reports the integration is off), and geocoding (no Maps key). Every one of these feature-flags
itself off rather than failing; see `hasIntegration()` in `src/lib/env.ts`.

**Why `dev:turbo`, and why a page can feel stuck.** `next dev` compiles each route the first time
you open it, and this module graph is large (Sentry pulls in OpenTelemetry). Measured on this
repo: `/leads` took 9.8s cold and 0.18s warm under webpack, ~1.9s cold under Turbopack. A
production build serves the same route in **15ms**, because nothing compiles on demand. Each
detail page (`/estimates/[id]`, `/proposals/[id]`) compiles separately on its first open, which is
why clicking into a record is the slowest moment. Open a page twice before believing it is broken.

`pnpm start` (production) will NOT let you browse the office app: `getDevSession` returns null when
`NODE_ENV=production`, by design, so a production deploy missing Clerk keys cannot hand a visitor
an owner session. Production mode is for measuring, not for clicking around.

**Do not use pglite for this.** It is the right tool for the test suite, which runs it in-process,
but it serves one connection at a time — the app's pool gets `ECONNRESET` on everything except the
dashboard, which survives only because it was deliberately reduced to a single transaction.

**If a page dies with "Jest worker encountered N child process exceptions"**, that is Next's render
worker being killed, not your code. Two causes: something stopped the dev server mid-request, or
the machine ran out of memory (the dev server alone holds ~2 GB). Check free memory before
debugging the page.

## Known local-environment traps

- **`/customers` is in the office navigation and the route does not exist** — it 404s.
- **`pnpm provision` seeds the industry-baseline catalog + the "Standard Asphalt Replacement"
  assembly** from `src/modules/pricebook/baseline.ts` — the same definition `pnpm db:seed` gives
  the demo tenant. It is skipped when the company already has a price book or an assembly. Every
  row is `origin: "baseline"` + `baseline_labeled: true`, so a line priced from one still blocks
  proposal generation until a human replaces the number (FR-008). What provisioning still does not
  give you is any way to **author** an assembly: `createAssembly` / `addAssemblyItem` have no
  caller in `src/app`, and the price book page renders formulas read-only.
- Copying `.env.example` gives you an uncommented `SIGN_VERIFICATION_MODE=stub`. Harmless in
  development; understand what it means before carrying it to production (see above).
