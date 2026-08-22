# Construction OS — Architecture

For the next engineer on this codebase. It explains how the system is put together, which
invariants are load-bearing, and where they are enforced. It does not restate the schema or the
external contracts — those live in
[`specs/001-estimate-to-cash/data-model.md`](../specs/001-estimate-to-cash/data-model.md),
[`contracts/api.md`](../specs/001-estimate-to-cash/contracts/api.md), and
[`contracts/events.md`](../specs/001-estimate-to-cash/contracts/events.md). The governing
principles are in [`.specify/memory/constitution.md`](../.specify/memory/constitution.md); the
built visual vocabulary is in [`DESIGN.md`](../DESIGN.md) and [`PRODUCT.md`](../PRODUCT.md).

When this document and the code disagree, the code is right — and the document is a bug.

---

## 1. Shape of the system

One deployable: a Next.js 15 App Router application (React 19, TypeScript, Tailwind v4) talking
to one Postgres database through Drizzle. Background work runs as Inngest functions served from
a route inside the same app. There is no separate API service, no worker image, no second
runtime.

| Concern | Choice | Where |
|---|---|---|
| App | Next.js App Router, server components + server actions | `src/app` |
| Domain logic | Plain async modules, no framework types | `src/modules/*` |
| Data access | Drizzle + `postgres-js`, sealed behind two wrappers | `src/db` |
| Background jobs | Inngest, all functions served from one route | `src/jobs`, `src/app/api/inngest/route.ts` |
| Auth | Clerk (orgs → companies), with a dev/no-keys fallback | `src/lib/auth.ts`, `src/middleware.ts` |
| External services | Thin adapters, each independently feature-flagged | `src/integrations/*` |
| Object storage | Cloudflare R2 (S3 API), **private bucket** | `src/integrations/r2.ts` |
| Tests | Vitest + pglite (real Postgres in-process), Playwright e2e | `src/**/*.test.ts`, `e2e/` |

Repo layout worth knowing:

```
src/app/(office)          authenticated office UI (route group)
src/app/share/[token]     homeowner surface — no session, token is the capability
src/app/forms/[slug]      hosted public lead form
src/app/api/...           route handlers: webhooks, share actions, uploads, export, inngest
src/modules/<domain>      domain logic: estimate, proposal, contract, payment, crm, ai, ...
src/jobs                  Inngest functions + their directly-testable cores
src/db/schema             Drizzle tables; tenant tables go through tenantTable()
src/db/migrations         SQL migrations, several hand-written (triggers/REVOKEs)
src/integrations          Stripe, Twilio, Dropbox Sign, R2, Maps, Wisetack, webhook verify
src/lib                   env, auth, observability, storage-key guard, patch helper
evals                     AI golden set + scoring harness
```

### The zero-environment-variable rule

The app builds, boots, and runs its full unit suite with **no secrets set at all**. This is not
an accident of configuration; it is enforced by design and it shapes several modules:

- Every external-service variable in [`src/lib/env.ts`](../src/lib/env.ts) is `optional()`.
  `hasIntegration(name)` reports whether a group is fully present, and call sites gate on it.
- `getDb()` constructs the Postgres client lazily and throws if `DATABASE_URL` is absent, so
  importing the DB module costs nothing in a keyless environment.
- `src/middleware.ts` and `src/lib/auth.ts` import `@clerk/nextjs` **lazily**, only when Clerk
  keys are present. With no keys, middleware is a pass-through and `getSession()` returns a
  synthetic session built from `DEV_COMPANY_ID`/`DEV_USER_EMAIL` — never in production
  (`getDevSession` returns `null` outright when `NODE_ENV === "production"`).
- `aiCall` throws `AiUnavailableError` rather than half-working when `ANTHROPIC_API_KEY` is
  absent; every AI flow has a manual path behind it.

Consequence for CI: the `checks` job (typecheck, lint, `pnpm test`) must stay green on a fork
with zero secrets. Anything that needs a secret belongs in one of the gated jobs.

---

## 2. Request and data flow

```mermaid
flowchart TD
  A[Request] --> B{src/middleware.ts}
  B -->|Clerk keys absent| C[pass through]
  B -->|public route| C
  B -->|otherwise| D[auth.protect]
  C --> E{surface}
  D --> E
  E -->|office page / server action| F["requireSession() / requireRole()"]
  E -->|/share/token, /forms/slug| G[token or slug resolves the row]
  E -->|/api/webhooks/*| H[verify signature]
  F --> I[domain module in src/modules]
  G --> I
  H --> J[persist raw event, then enqueue]
  I --> K["withCompany(companyId, tx => ...)"]
  J --> L[Inngest -> src/jobs]
  L --> I
  K --> M[(Postgres, RLS as app_user)]
```

Three entry surfaces, three different authorities:

1. **Office UI** (`src/app/(office)`) — Clerk session, or the dev session in keyless mode.
   Pages are server components; mutations are server actions in the sibling `actions.ts`.
   Every action re-resolves the session server-side; nothing trusts a client-supplied
   `companyId`.
2. **Homeowner share surface** (`/share/[token]`, `/api/share/[token]/*`) — no session exists.
   The 32-byte share token *is* the capability. `resolveShareTokenRow` looks the token up
   through `withoutTenant` (globally unique column), and every downstream read is then scoped by
   **that row's own `company_id`** — never by anything the caller supplied.
3. **Webhooks and the hosted lead form** — authenticated by provider signature or by nothing at
   all (the form), with rate limits and validation doing the work.

`PUBLIC_ROUTES` in `src/middleware.ts` pins the split, and `src/middleware.test.ts` pins it
against Clerk's own matcher. Note the deliberate separateness of `/forms(.*)` and
`/api/forms(.*)`: they are unrelated prefixes to the matcher, and listing only the first once
made every anonymous form POST 404 in a Clerk-configured deploy. Do not collapse them.

Layering rule the codebase holds to: **route handlers and server actions enqueue Inngest events;
domain modules do not.** `requestAiDraft` flips `draft_status` to `queued` and returns; the
caller sends `estimate/draft.requested`. This keeps `src/modules` free of any dependency on
`src/jobs` except where a job core is itself the domain (e.g. `src/jobs/sms.ts`'s outbound
helpers, which are the single sanctioned send path).

---

## 3. Tenancy

Tenant isolation is a database property, not an application convention.

### The pattern

Tenant tables are declared with `tenantTable(...)`
([`src/db/schema/tenant.ts`](../src/db/schema/tenant.ts)), which adds `company_id`,
`created_at`, `updated_at`, enables RLS, and attaches a `<table>_tenant_isolation` policy
`FOR ALL` `TO app_user`:

```sql
USING      (company_id = nullif(current_setting('app.company_id', true), '')::uuid)
WITH CHECK (company_id = nullif(current_setting('app.company_id', true), '')::uuid)
```

With no tenant context set, `current_setting` yields `NULL` (or `''` after a transaction-local
setting reverts, hence the `nullif`), and `company_id = NULL` is never true — the policy fails
closed to zero rows rather than erroring.

`src/db/rls-coverage.test.ts` is the guardrail: it queries the Postgres catalog on the migrated
schema and asserts that **every** table carrying a `company_id` column has RLS enabled and a
tenant-isolation policy. Adding a tenant table by hand, without `tenantTable`, fails that test.

### The sealed API

The public database module is [`src/db/index.ts`](../src/db/index.ts) and it exports exactly two
functions:

- **`withCompany(companyId, fn, db?)`** — opens a transaction, runs
  `set_config('app.company_id', $1, true)` with the id as a **bound parameter**, then
  `SET LOCAL ROLE app_user`, then calls `fn(tx)`. Both settings revert at transaction end. The
  UUID is validated before anything else. This is the path for all tenant data.
- **`withoutTenant(fn, db?)`** — the single privileged escape hatch, deliberately greppable
  (`grep -rn "withoutTenant" src/`). Sanctioned uses: login-time Clerk-org → company mapping
  (no tenant context exists yet), cross-tenant system sweeps, the `webhook_events` table (not
  tenant-scoped), and the share surface's token lookup.

The `SET LOCAL ROLE app_user` is the part people skip and regret. Postgres table owners bypass
non-forced RLS, so a connection made as the owner would see every tenant's rows. Dropping to
`app_user` (created `NOLOGIN NOBYPASSRLS` in migration `0000`, owns nothing) makes the policies
bite regardless of which role the connection was made as. It also means the app's own
`DATABASE_URL` may safely be a lesser, non-owner role.

### Why the raw client is lint-blocked

[`src/db/client.ts`](../src/db/client.ts) holds `getDb()`, whose handle executes as the
connection's own role. One bare query on it is a cross-tenant leak whenever that role owns the
tables. So it is module-internal, and `eslint.config.mjs` adds a `no-restricted-imports` rule
banning `**/db/client` and `@/db/client` everywhere except `src/db/**`:

```
"INTERNAL: the raw DB client bypasses tenant scoping (RLS).
 Use withCompany/withoutTenant from @/db instead."
```

A forgotten wrapper is therefore a lint failure at authoring time, not a silent leak in
production. `src/db/tenancy.test.ts` additionally pins the public surface so `@/db` can never
grow a raw-handle export. The two out-of-app scripts (`src/db/migrate.ts`,
`scripts/provision-company.ts`) build their own single-connection clients on purpose and may be
pointed at a separate privileged `DATABASE_URL`.

### Visibility inside a tenant

RLS scopes by company only. Ownership scoping (FR-021 — `owner_office` sees everything, `sales`
sees only what they created or are assigned) is a separate layer:

- `scopedToAssignments(session, table)` in `src/lib/auth.ts` returns a where-clause fragment for
  list queries, and **throws** for a `sales` session against a table with neither
  `assigned_user_id` nor `created_by` rather than returning an unscoped filter.
- Per-id lookups route through a `require*` helper (`requireEstimate`,
  `requireProposalWithEstimate`) that applies `isAccessible` and reports a foreign id as
  `not_found` — deliberately indistinguishable from a nonexistent id, so the API never confirms
  another rep's records exist.

---

## 4. The AI governance layer

Constitution II ("AI drafts, humans approve") is implemented as a data layer, not a policy
document. Three mechanisms carry it.

### 4.1 `ai_event` is written before the model call

[`src/modules/ai/client.ts`](../src/modules/ai/client.ts)'s `aiCall` is the only sanctioned path
to the Anthropic API. Its order of operations is load-bearing:

1. Require a real `Session` (`userId`, `companyId`, `role`). An AI call with no accountable
   actor is refused before anything else is checked — this is also how AI inherits the same role
   permissions the UI enforces.
2. Require `ANTHROPIC_API_KEY`; otherwise throw `AiUnavailableError`. **No `ai_event` row is
   written for this case** — an unconfigured integration is not a governed attempt.
3. `createPendingAiEvent(...)` inserts the row with `disposition: "pending"`, carrying `model`,
   `input_hash` (SHA-256 of the JSON input), and `input_refs`, under
   `withCompany(session.companyId, ...)`.
4. Call the model.
5. Parse the response as JSON and validate it against the caller's Zod schema. Output the caller
   cannot trust is never returned.
6. `completeAiEvent(...)` fills in output, latency, and token usage.

Any failure after step 3 propagates, and the row simply stays `pending` — a visible "this
attempt died" signal rather than silence. Callers are expected to catch and fall back to the
manual path.

`ai_event.kind` declares five kinds; today only `estimate_draft`
(`src/modules/ai/draft-estimate.ts`) and `import_mapping` (`src/modules/import/index.ts`)
actually produce events — `line_suggest`, `message_draft`, and `photo_classify` are declared in
the schema but no pipeline writes them yet.

### 4.2 Pricing authority is server-side, always

`draftEstimateLines` returns the model's proposed `price_book_item_id`, a **pre-waste**
`base_quantity`, a `line_type` from three of the six, `rationale`, and `confidence`. It has no
pricing logic to get wrong, and since T100 **the catalog it is shown carries no cost at all** —
`buildEstimateDraftPrompt` projects every row onto `{id, name, kind, unit}` rather than serialising
what it was handed, because a model that has been shown the numbers can echo one back and the
resulting line would look exactly like a line the server priced. Every price is looked up and
computed in [`src/jobs/estimate-draft.ts`](../src/jobs/estimate-draft.ts) from the company's own
price book, inside `withCompany`. That job also:

- drops lines referencing unknown or soft-deleted price book items (`unknown_item`);
- forces confidence down when a quantity exceeds `QUANTITY_CLAMP_MULTIPLE` (10×) of the matching
  assembly formula's value — run against `base_quantity`, so a waste factor cannot eat the clamp's
  headroom;
- drops any line above `ABSOLUTE_QUANTITY_CAP` (1000) outright — the formula clamp only fires
  when a matching formula exists, so this is the backstop for items with none;
- refuses the three human-only line types at the writer, dropping the line rather than repricing an
  allowance as ordinary work;
- resolves waste itself and applies it to the model's pre-waste figure. A stored assembly formula
  that already multiplies waste in is **withheld from the prompt**, with a note in its place saying
  why, because asking for a pre-waste number while showing a formula that includes waste is the same
  instruction twice;
- writes every surviving line as `review_state: "unreviewed"`, linked to the run's
  `ai_event_id`. It never locks the estimate and never advances a status.

**The two advisory channels, and why neither is obeyed.** The model may also return
`modifier_codes_suggested` and `conditions_observed`. The server evaluates every condition predicate
independently against the company's own measurement report — applying ones the model never named and
refusing ones it did — and records both directions on `ai_event.suggestion_review`
(`src/modules/ai/suggestion-review.ts`, migration 0058): accepted, rejected with the server's own
reason, and `appliedUnsuggested`.

A **model-observed measurement never reaches a predicate**, and the guarantee is structural rather
than careful: the observed value is not in the measurement object the server builds, so
`buildFormulaValues` never sees it and no predicate can read it. It becomes a *suggestion*, and
every line whose conditions could not be evaluated for want of that exact field is held at `low`
confidence so the bulk-accept cannot admit it. The only route from suggestion to price runs through
a human editing the measurement report, which clears that report's verification and audits the
change — surfaced on the review screen as **What the AI suggested, and what the server did**. A
value the report already records is marked `already_recorded` and does nothing, because offering an
estimator a choice between the number they entered and the number the model guessed is how a
verified measurement gets quietly replaced.

### 4.3 Dispositions

Every human action on an AI-drafted line writes **both** `estimate_line.review_state` and the
linked `ai_event.disposition`, in **one** transaction
([`src/modules/estimate/dispositions.ts`](../src/modules/estimate/dispositions.ts)) — never two
top-level transactions, so a crash cannot leave them observably divergent.

Granularity note that matters when reading the data: one `ai_event` row is written per **draft
run**, covering every line it proposed, and `disposition` is a single column on that shared row
(last-write-wins across the run's lines). The authoritative per-line record is always
`estimate_line.review_state`.

Two subtleties enforced in `updateLineInTx`:

- A field save on an AI-drafted line with no explicit review state forces `edited` — including
  on an already-`accepted` line. SC-002 measures whether drafted lines survive review
  *unedited*; a rewritten line did not, no matter when the rewrite happened.
- A change is only a change when the value genuinely differs (`isChanged` in `src/lib/patch.ts`,
  which compares `jsonb` structurally and keeps `undefined` distinct from `null`). The builder
  posts all inputs on every Save; without this, pressing Save on twenty untouched lines drove a
  100% acceptance rate to 0%.

Where these are driven from in the UI, with the labels as they currently read: the estimate page
has **"Draft with AI"** (`src/app/(office)/estimates/[id]/page.tsx:201`) and per-line **"Strike"**
(`:543`); the review surface at `/estimates/[id]/review` has **"Ink it"** — which becomes
**"Put back"** on an already-rejected line — (`src/app/(office)/estimates/[id]/review/page.tsx:450`)
and **"Strike"** (`:459`). The settings surface is `/settings/ai`, reached from the **"Settings"**
tab, which is rendered only for `owner_office` (`src/app/(office)/layout.tsx:61`). Read labels out
of the components before quoting them anywhere else; they moved into the product's voice recently.

Rejection is **soft** for AI-drafted lines: `deleteLine` sets `review_state = 'rejected'` under
a guarded UPDATE rather than deleting the row, because a hard delete removed the line from the
SC-002 denominator entirely. Manual (non-AI) lines are still hard-deleted.

### 4.4 How the SC-002 gate is computed

[`src/modules/ai/rollup.ts`](../src/modules/ai/rollup.ts). A weekly Inngest cron
(`ai/disposition.rollup`, `0 6 * * 1`) sweeps companies via `withoutTenant`, then computes and
persists each company's rollup inside its own `withCompany` context. A failing company is
captured and skipped, never allowed to sink the sweep.

Each rollup aggregates a trailing 90-day window (`ROLLUP_WINDOW_DAYS`) over `ai_event` kinds
`estimate_draft` and `line_suggest`, at two granularities:

- **Line-level** (the SC-002 number): `estimate_line` rows whose `ai_event_id` is in the window,
  counted by `review_state`.
  `acceptanceRate = acceptedLines / (accepted + edited + rejected)` — unreviewed lines are never
  in the denominator; `null` until something has been dispositioned.
- **Event-level**: dispositions, median latency, token spend — the model-ops view.

The gate itself (`isGateMet`) requires all three:

```
metrics !== null
metrics.dispositionedLines >= AI_ACCEPTANCE_MIN_DISPOSITIONED_LINES   // 20
metrics.acceptanceRate     >= AI_ACCEPTANCE_GATE                      // 0.8
```

The 20-line floor exists because SC-002 is a population claim: without it a single accepted line
reported a rate of 1.0 and cleared 80%.

`setAiDraftingDefaultOn` enforces the gate **in the domain layer**, not just in the settings UI:
`owner_office` only, refuses to enable when the gate is unmet (with a message naming which of
the three conditions failed), always allows disabling, and writes an audit row carrying the
pre-image plus the gate evidence (`rollupId`, `acceptanceRate`, `periodEnd`) it was granted on.
The settings page (`/settings/ai`) renders the same verdict and disables the checkbox, but that
is presentation — the server refuses either way. `ai_acceptance_rollup` is append-only at the
database layer (migration `0036`), so the gate's own evidence cannot be edited.

Known limit, recorded in the module: a line **hard**-deleted from the builder no longer appears
in the line-level counts. That is why AI-drafted lines are soft-rejected.

---

## 5. The cost model: what a price is made of

Feature 001 priced a line as `quantity × unit_cost × (1 + markup)`. Feature 002 replaced that
because it cannot express how the work is actually priced: a steep, two-storey, two-layer roof
costs more **labour** and not one cent more shingle, and a single opaque `unit_cost` has nowhere to
put that fact.

### 5.1 The computation order is normative and lives in one place

**[`specs/002-estimating-core-gc-bidding/contracts/api.md` §1](../specs/002-estimating-core-gc-bidding/contracts/api.md)
is the contract, and it is not restated here.** Any implementation that runs those twenty-two steps
in a different order produces different money, so a second copy of them in this document would be a
second answer the day one of them changed. Read it there; what follows is why it has the shape it
has.

`src/modules/estimate/line-pricing.ts` runs steps 1–11 (per line) and
`src/modules/estimate/totals.ts` runs steps 12–22 (per estimate).

### 5.2 Why each modifier is rounded against the running basis

Step 6 is the load-bearing one. Each active condition takes as its basis **the component as the
previous condition left it**, computes `round_half_up(basis × factor_bps / 10000)`, adds that delta
to the running component, and **writes the delta it actually applied** into
`estimate_line_modifier`.

Rounding once at the end over a combined factor would be defensible arithmetic and would break the
product. The estimate detail panel prints one row per applied condition with the cents it added, and
its whole claim is that those rows sum to the movement in the line's cost. If the deltas are
re-derived for display rather than recorded at pricing time, the printed rows and the printed total
disagree by a cent or two on ordinary numbers — and a panel whose figures do not add up to the
number beside them is not an explanation, it is an argument with a customer that nobody can win.

So the invariant is structural: `Σ line_delta_cents == (post − pre) component cost`, held by
construction because the stored deltas *are* the movement. `modifiers.test.ts` asserts it as a
property over generated cases, and `totals.overhead.test.ts` does the same for step 18's
largest-remainder allocation (`Σ allocated_price == subtotal`, exactly, over ≥1000 generated
estimates).

The ordering that makes it deterministic is `(apply_order, code)` — a total order, so two conditions
with the same `apply_order` still stack in one defined sequence rather than in whatever order the
query returned.

### 5.3 The condition snapshot: what an estimate remembers

`condition_modifier` is a **catalog** row: live, editable, retirable. `estimate_line_modifier` is a
**snapshot** row: the code, the name, the factor, the target, the reason the predicate matched *this
roof*, and the cents it moved, written at the moment the line was priced.

The snapshot exists because the catalog changes and priced work must not.

- Retire a band and estimates already priced keep their copy of the factor and the sentence. The
  conditions page says so in the confirmation: *"Estimates already priced keep their own copy of the
  factor and the reason, so nothing you have quoted moves."*
- Re-tune a percentage and nothing you have quoted moves either. Re-pricing is a separate,
  deliberate act.
- The reason string is the one the evaluator wrote **at pricing time**, about the measurement as it
  then stood — not re-derived on render, which would answer a different question.

The **un**applied list on the panel is the opposite case and is deliberately live: it is evaluated
against the price book and the measurement as they stand *now*, because "what would apply today" is
what an estimator wants when a charge is missing. The two are drawn differently for that reason.

A third state matters as much as the two obvious ones. `ConditionEvaluation.missingVars` is
non-empty exactly when a predicate's verdict was **unknown** — the measurement has no value for the
field it reads — so the panel can distinguish *did not apply* from *could not be checked*. A charge
that is absent looks identical either way on a total, and they are completely different things to
tell an estimator. A malformed stored predicate does **not** drop the item: it is included and
reported in `conditionWarnings`, because removing money from an estimate on the strength of bad JSON
is the worse failure.

### 5.4 Why derived labour is materialised, and never recomputed implicitly

An item whose labour comes from a crew stores the **computed cents** on the item
(`labor_cost_cents`, with `labor_cost_source: "derived"` and `labor_cost_recomputed_at`), not a
reference resolved at pricing time.

A live join would be simpler and it would mean that raising a crew's wage silently repriced every
drafted estimate in the company — including ones sitting in a review queue and ones a salesperson
has already read out at a kitchen table. So the wage rise makes derived items **stale**
(`listStaleDerivedLaborItems` compares `labor_cost_recomputed_at` against the crew's `updated_at`),
the price book and the crews page say how many, and `recomputeDerivedLabor` — owner-only, audited,
one pre-image per item — is what moves the cents. FR-004 and research.md D2 both say "never
implicit"; this is the mechanism that makes it true rather than intended.

The same reasoning runs through the pricing settings: `setPricingMode` refuses `cost_plus` while any
line carries a non-zero markup and refuses the way back while estimate-level overhead, contingency
or profit is set, **naming the offending lines** rather than silently zeroing them.

### 5.5 Line types decide what is in the base bid

`estimate_line.line_type` has six values and `totals.ts` keys off a `Record` over the enum, so a
seventh will not compile until somebody decides what it does to the money. `standard` and
`allowance` are in the base bid; `note` carries no money at all; `alternate`, `optional` and
`unit_price` are each priced as **their own small bid** — the same steps 12–18 over their own lines,
so an alternate carries its own share of overhead and profit and a sub does not bid an add at cost.
Tax is charged on the base lines only.

That ruling is contracts/api.md §1's "out-of-base groups" paragraph, and it is normative there
rather than a reading taken here.

## 6. The money path and its state machines

`lead → estimate → proposal → contract → payment`. Statuses as the schema defines them:

| Entity | Statuses |
|---|---|
| `estimate.status` | `draft → review → approved` (review is optional; approve accepts either) |
| `estimate.draft_status` | `none → queued → drafting → ready \| failed` (AI pipeline lifecycle) |
| `estimate_line.review_state` | `unreviewed`, `accepted`, `edited`, `rejected` |
| `proposal.status` | `draft → sent → viewed → option_selected → signed → deposit_paid`, plus `expired`, `declined`, `superseded` |
| `payment.status` | `requires_payment → processing → succeeded \| failed → refunded` |
| `lead.stage` | `new, contacted, inspection, estimating, proposal_sent, negotiation, won, lost` |
| `estimate.pricing_mode` | `line_markup \| cost_plus` (not a lifecycle; a mode, guarded in both directions) |
| `estimate_line.line_type` | `standard, allowance, unit_price, alternate, optional, note` |
| `bid_package.status` | `invited → bidding → priced → submitted → awarded \| lost \| no_decision`, plus `no_bid` from any pre-submission state and `missed` when the deadline passes |

The bidding machine is the money path's sibling and obeys the same discipline as §6.1: every
transition is a status-predicated UPDATE with a rowcount check, through one helper
(`transitionBidPackageInTx`), so a replayed transition is refused naming what already happened and
when. Two of its edges are worth knowing:

- **`missed` is not `no_bid`.** One is a deadline the company let go by, the other is a decision it
  made, and the hourly sweep touches only the three pre-submission statuses. `reopenMissedBidPackage`
  restores the status the sweep *recorded as its pre-image* rather than guessing, because returning
  an `invited` package to `priced` would claim a pricing that never happened.
- **Attaching the approved estimate is what makes a package `priced`.** There is no separate "mark
  priced" step because there is no moment between the two that means anything.

### 6.1 The guarded-UPDATE-plus-rowcount discipline

**Every** status transition in the money path is written as a status-predicated UPDATE whose
affected-row count is the arbiter:

```ts
const updated = await tx
  .update(proposal)
  .set({ approvedBy: session.userId, sentAt: now, status: "sent", expiresAt })
  .where(and(eq(proposal.id, proposalId), eq(proposal.status, "draft")))
  .returning({ id: proposal.id });
if (updated.length === 0) { /* re-read, throw a precise domain error */ }
```

Check-then-act was **systematically removed** because it is broken under READ COMMITTED, which
is Postgres's default and this app's isolation level. A plain `SELECT status` followed by a
blind `UPDATE` lets a concurrent transaction commit in the gap. The concrete failures this
discipline closes, all of them real:

- `submitForReview` could knock an already-**approved** estimate back to `review`, re-opening
  line editing and writing a false `previousValue` into the audit row.
- `approveAndSend` could send the same proposal twice from a double-click or a second tab.
- A `createProposal` race could produce two live proposals for one estimate.
- Two concurrent `/pay` calls could each drive a separate confirmable PaymentIntent — a double
  deposit charge.

Three cooperating layers make transitions safe:

1. **Row locks.** Mutations take `FOR UPDATE` on the parent aggregate via
   `requireEstimate(..., { forUpdate: true })`. Line writers touch `estimate_line`, a
   *different* table, so without the estimate row lock nothing serialises them against a
   concurrent `approve` and the approved-lock invariant is breakable.
2. **Guarded UPDATE + rowcount**, as above — the belt-and-suspenders arbiter that does not
   depend on the lock being remembered.
3. **Partial unique indexes** for "at most one live X" invariants, enforced by Postgres no
   matter the interleaving: `proposal_estimate_id_live_unique`,
   `payment_contract_id_live_unique`, `export_job_*_live_unique`. Losers of the race surface as
   SQLSTATE `23505`; the code detects them narrowly (constraint-name match when the driver
   exposes one, SQLSTATE otherwise) and retries **once** rather than mishandling an unrelated
   unique violation.

### 6.2 Estimate → proposal

`createProposal` (`src/modules/proposal/index.ts`) requires the estimate to be `approved`, and
runs the FR-008 readiness check **inside the same transaction** as the supersede + insert it
guards (`getProposalReadinessInTx`), so it is not a TOCTOU pre-check. Two independent blockers:

- any line still `review_state = 'unreviewed'`;
- any line whose underlying price book item is `baseline_labeled` — resolved through all three
  source prefixes (`baseline:<id>` unconditionally, `price_book:<id>` if the item is flagged,
  `assembly:<id>` if **any** item in the assembly is flagged). The assembly case is a deliberate
  over-approximation: the schema has no line-level item reference for that source form, and for
  a safety gate over-blocking is the correct failure direction.

What clears `baseline_labeled` is a human supplying their own price: `updatePriceBookItem`
retires it when `unit_cost_cents` or `default_markup_bps` genuinely changes (`@/lib/patch`'s
`isChanged`, so a no-op Save clears nothing), and the CSV importer's update-in-place path
retires it on a matched row. A name or SKU edit does not — the flag is a claim about the price,
not the label on it. `origin` is never rewritten: it records how the row entered the catalog and
nothing reads it for this gate. Neither query filters `deleted_at`, deliberately —
`estimate_line` snapshots its cost from the catalog row, so soft-deleting the row leaves the
baseline *number* on the line, and filtering would make **Delete item** a one-click bypass.

`terms_snapshot` is copied from the company at creation and re-checked at send. A proposal
without contract terms cannot exist, and cannot be sent — the UPL guardrail's real enforcement
point.

### 6.3 The human send gate

`approveAndSend` in [`src/modules/proposal/send.ts`](../src/modules/proposal/send.ts) is the
**only** code path in the product that sets `proposal.approved_by`, `sent_at`, or
`status = 'sent'`. No job, no webhook, no default does it. The office UI's control is
**"Approve & Send"** (`src/app/(office)/proposals/[id]/page.tsx:406`) behind an explicit
confirm step. In one transaction it writes the status transition, `expires_at` (now +
`company.proposal_expiry_days`, default 30), a `proposal_event('sent')`, an audit row, the lead
auto-advance, the funnel event, and a notification.

### 6.4 Share → signature → contract

The homeowner surface resolves the token to exactly one row (`resolveShareTokenRow`) and returns
a discriminated state — `active | signed | paid | expired | superseded | declined | not_found` —
so each terminal shape renders its own copy without leaking which tenant a near-miss token
belonged to. A `draft` proposal resolves `not_found`: the token exists in the row but is not a
live capability until a human sends it.

Rendering the active page logs a `viewed` `proposal_event`, deduped per UTC calendar day, and —
on the first such insert — advances `sent → viewed` under a guarded `WHERE status = 'sent'`, so
it can never regress a later status. The dedupe is an in-transaction existence check, not a
unique constraint, and that is a documented trade-off: a `viewed` event is analytics, not a
money invariant.

Signing:

- OTP (`src/modules/contract/otp.ts`) issues a **signing grant**: an HMAC-SHA256 over
  `proposalId.mode.exp`, keyed by `APP_SECRET`, delivered as the `cos_signing_grant` cookie with
  a 15-minute TTL (`SIGNING_GRANT_TTL_SECONDS`). With no `APP_SECRET` set, it falls back to a
  fixed constant that **ships in this repo's source** — fine for local dev (where OTP is stub
  mode `0000` anyway), catastrophic in production, and therefore a launch gate.
- `finalizeSignature` (`src/modules/contract/sign.ts`) is the single provider-agnostic finalize
  step — the only place `signature_record` is ever inserted or `proposal.status` moves to
  `signed`/`declined`. Both the native fallback and the Dropbox Sign webhook consumer
  (`src/jobs/signing.ts`) call it. It reads `verification_mode` and `document_hash` from the
  contract row's own `pending_*` columns, never from a webhook body: a Dropbox Sign callback
  authenticates time and type, never state.

### 6.5 Payments

Direct charges on the contractor's connected Stripe account, optionally carrying an
`application_fee_amount`. The platform never holds funds. `company.application_fee_bps` defaults
to **0** (founding cohort) and `createDepositPaymentIntent` omits the field entirely rather than
sending a zero, so today's requests carry no platform fee at all — the manual's "we take nothing
out of a deposit" claim is literally true of the request body, not just of policy.

`createOrResumeDepositIntent` ([`src/modules/payment/pay.ts`](../src/modules/payment/pay.ts)) is
split into **three phases** so a Stripe HTTP round trip never happens inside an open Postgres
transaction — the pay panel auto-POSTs on every mount, and a handful of homeowners hitting a
slow Stripe was enough to exhaust the connection pool:

1. **Phase 1 (transaction)** — resolve the token, validate state, rate-limit, and reserve the
   `payment` row (insert, or reuse a live row that has no intent yet). The partial unique index
   arbitrates concurrent inserts.
2. **Phase 2 (no transaction)** — the Stripe calls, carrying the deterministic idempotency key
   `dep_${contractId}_${paymentId}`. Scoping the key to the payment row rather than the contract
   alone is deliberate: Stripe honours idempotency keys for 24 hours, so a contract-only key
   would return the *same* intent on a same-day retry after a terminal failure and break
   SC-008's "a retry creates a new intent". A concurrent caller holding the same key in flight
   gets HTTP 409 `idempotency_key_in_use`, which is mapped to a retryable
   `PayDomainError("concurrent_attempt")`, never a 500.
3. **Phase 3 (transaction)** — attach the intent under
   `WHERE payment.id = ? AND stripe_payment_intent IS NULL`. That rowcount decides which racer
   writes the `payment_started` event and the audit row; a racer finding the *same* intent
   already attached skips logging, a racer finding a *different* one is refused.

A previous **failed** attempt's PaymentIntent is cancelled (best effort) before a genuinely new
one is created — a failed intent stays confirmable at Stripe otherwise, so a stale browser tab
could confirm it after a fresh retry succeeded.

Terminal transitions are applied by [`src/jobs/payments.ts`](../src/jobs/payments.ts) from the
verified webhook, each re-reading current status inside its own `withCompany` transaction and
guarding the UPDATE, e.g. `notInArray(payment.status, ["succeeded", "refunded"])` — replays and
out-of-order deliveries are no-ops. Success also advances `proposal` `signed → deposit_paid`
(guarded), moves the lead to `won` (pre-image read `FOR UPDATE` first — `RETURNING` yields the
*new* values, which once made that audit condition permanently false), writes the
`proposal_event`, notifies sales, and fires the funnel event.

`derivePaymentMethod` reads `payment_method_types` off the event payload to distinguish card
from ACH. It is a display/audit field, not money-authoritative; the `status` transition is. ACH
sits in `processing` for days by design, which is why `processing` is a first-class status
rather than a transient.

When Inngest exhausts its retries (`retries: 4`), `onFailure` calls
`markPaymentProcessingStuck`, which writes a human-readable `payment.failure_code`, an audit row
with the pre-image, a `payment_failed` proposal event, and a notification — the events.md
contract that no money step may fail silently. It resolves only PaymentIntent-shaped events;
`charge.refunded` (a charge id) and `account.updated` (no payment row) are left to retries and
Sentry.

---

## 7. Webhook intake

One pattern for all three providers (`stripe`, `twilio`, `sign`):

**verify → persist → enqueue → mark.**

```
POST /api/webhooks/<source>
  1. verify signature (src/integrations/webhook-verify.ts)
     invalid -> persist with signatureValid: false and eventId: null, return 400
  2. ingestWebhookEvent({ source, eventId, payload, signatureValid, verifiedSecret })
     INSERT ... ON CONFLICT (source, event_id) WHERE event_id IS NOT NULL DO NOTHING
  3. if (!alreadyEnqueued) inngest.send({ name: "webhook/<source>.received", data: { webhookEventId } })
  4. markWebhookEventEnqueued(id)   // only after send() resolves
  5. 200
```

The guarantees this buys:

- **Dedupe** is a partial unique index on `(source, event_id)` where `event_id IS NOT NULL`. A
  payload with no extractable id is never deduped and gets its own row.
- **`alreadyEnqueued` is true only when a prior call actually completed `inngest.send`.** A row
  that exists but was never enqueued (a prior attempt crashed between persist and send) returns
  `false`, so the provider's retry re-attempts the enqueue instead of hitting a false
  "duplicate, skip it". `enqueued_at` stays a truthful signal because it is only ever written
  after `send()` resolves — never optimistically, never in a `.catch()`.
- **Enqueue failure returns non-2xx** (502) so the provider retries.
- **Invalid-signature attempts pass `eventId: null` on purpose.** Recording the payload's
  extracted id would poison the dedupe slot that a later, correctly-signed retry of the same
  event needs during a secret rotation.

Stripe's route verifies against **two** secrets, trying `STRIPE_WEBHOOK_SECRET` (platform) then
`STRIPE_CONNECT_WEBHOOK_SECRET` (Connect), recording which one validated in
`webhook_events.verified_secret`. Every direct-charge PaymentIntent event and every
`account.updated` is signed with the **Connect** secret because a direct charge lives on the
connected account. Verifying only the platform secret means every production payment event 400s
and the app silently never learns a deposit succeeded. The route 503s only when *neither* secret
is configured.

Consumers trust the persisted payload differently by provider, and the difference is
deliberate: a Stripe Event is a signed point-in-time snapshot, so `src/jobs/payments.ts` reads
`data.object` directly (the one exception being the receipt URL, which needs a follow-up
`retrieveCharge`). Dropbox Sign's callback is a hash-only "go check" notification, so
`src/jobs/signing.ts` re-fetches state rather than trusting the body.

The measurement-provider webhook (`POST /api/webhooks/measurement/{provider}`) described in
`contracts/api.md` is **not built** — provider ordering is BD-gated (T087), and the only
registered adapter today is the manual/photo-assisted one with `capabilities.ordering: false`.

---

## 8. Background jobs

All Inngest functions are registered in one place,
[`src/app/api/inngest/route.ts`](../src/app/api/inngest/route.ts): `healthCheck`,
`geocodeProperty`, `estimateDraft`, `signingFinalize`, `paymentsWebhook`,
`proposalExpiringSoon`, `proposalExpirySweep`, `leadCreated`, `smsInboundReceived`,
`importMapping`, `exportBuild`, `aiDispositionRollup`, `bidPackageDeliver`,
`bidPackageDeadlinePassed`, `complianceDocumentExpiring`. Event names live in
[`src/jobs/events.ts`](../src/jobs/events.ts) (`domain/event.name`), which is the single source
of truth for names only.

Conventions worth keeping:

- **Every job has a directly-testable core** — a plain async function (`runPaymentsWebhook`,
  `runEstimateDraft`, `runSigningFinalize`, `runLeadCreated`, `runExportBuild`, …) with no
  Inngest `step` dependency, plus a thin `inngest.createFunction` wrapper. Unit tests drive the
  core against pglite with integrations mocked.
- **Crons**: `proposal-expiring-soon` at `0 13 * * *`, `proposal-expiry-sweep` at `10 13 * * *`
  (offset ten minutes so the two sweeps never contend for the same rows),
  `compliance-document-expiring` at `20 13 * * *` (another twenty minutes behind, and late enough in the
  UTC day that a contractor in the Americas gets the message on the morning it is about),
  `ai-disposition-rollup` at `0 6 * * 1`, and `bid-package-deadline-passed` **hourly** — a
  commercial bid is due at 2pm and a daily sweep would call it missed a day late.
- **A bid email is three-phase around the provider call, like every other outbound.** The attempt
  row a person wrote is durable first; the document is re-assembled and its hash re-checked against
  the attempt before anything is sent, so a package that changed since submission refuses rather than
  quietly mailing a different document; the outcome is appended as a **new** row, never an edit. The
  honest window is stated in the job itself: a crash between the provider call and the recording
  re-sends on retry and the GC gets two copies, each recorded truthfully — the reverse trade would
  let a recorded success stand over an email that never left.
- **Never call an external API inside an open transaction.** The pattern is: commit the
  intention, call out, record the outcome in a fresh transaction. `src/jobs/sms.ts` splits
  `queueOutboundMessageTx` (commits a `queued` row, no Twilio call) from `deliverQueuedMessage`
  (calls Twilio outside any transaction, records the outcome). If the Twilio call happened
  inside a transaction that later rolled back, a retry would see no trace and send a second,
  real, billable message.

  Every provider call in the tree now obeys it, and the two that did not are worth naming
  because they show what the rule is actually for. `src/jobs/payments.ts` fetched a **receipt
  link** from Stripe (10 s client timeout) inside the open tenant transaction that records a
  deposit succeeded — a Stripe incident would have had every `payment_intent.succeeded`
  delivery, plus Inngest's retries of the same events, hold a pooled connection for ten seconds
  each. The deposit still recorded; the app stopped answering for everyone else. `src/jobs/
  geocode.ts` held one across a 5 s Google Maps call. Both are now three-phase, and both splits
  are pinned structurally: their tests probe `current_user` / `app.company_id` from inside the
  integration mock, which report `app_user` + the tenant id if a `withCompany` transaction is
  still open around the call and `postgres` + `""` if it is not. Copy that probe for the next
  one. Note the second obligation the split creates — a real window opens between reading and
  writing, so phase 3 needs a **guarded** UPDATE (geocode's is `geocode_status IS DISTINCT FROM
  'manual_pin'`, so a pin dropped mid-call is not clobbered).

### Idempotency keys on the money path

| Path | Key / marker | Kind |
|---|---|---|
| Deposit PaymentIntent | `dep_${contractId}_${paymentId}` | Stripe `Idempotency-Key`, deterministic per attempt |
| Webhook intake | `(source, event_id)` partial unique index | Database |
| Payment transitions | guarded UPDATE + rowcount on current status | Database |
| Outbound ack SMS | `message.kind = "ack"` row; the flag branch guards on `needs_first_touch_at IS NULL AND ack_sent_at IS NULL` | Durable row marker |
| Export request | `export_job_company_id_live_unique` + "1 concurrent, 5/day" (no client key — `POST /api/export` has no body to key one off) | Database |
| Live proposal / live payment | `proposal_estimate_id_live_unique`, `payment_contract_id_live_unique` | Database |

The pattern to copy for anything new on the money path: the key must be **deterministic across
retries but distinct across genuine attempts**. That is exactly the reasoning behind scoping the
Stripe key to `paymentId` instead of `contractId`.

---

## 9. Audit and append-only guarantees

`writeAudit(tx, {...})` ([`src/modules/audit/index.ts`](../src/modules/audit/index.ts)) takes an
**already-open transaction** on purpose: the audit row and the mutation it documents commit or
roll back together. Fields: `company_id`, `entity_type`, `entity_id`, `action`, `actor_user_id`,
`actor` (`"homeowner" | "system" | "user:<id>"`), `previous_value`, `new_value`.

`previous_value` is the pre-image **as read inside the same transaction**, under the same row
lock as the write where one is taken. That is the guarantee: the recorded "before" is the state
the write actually raced against, not a stale read from earlier in the request. Two places had
to be fixed to make that true and are worth knowing as cautionary tales:

- `RETURNING` yields the row's **new** values, so a pre-image cannot be captured from the UPDATE
  that changes it (the lead `→ won` audit was permanently unreachable because of this).
- `setDraftStatus` in the AI job takes `FOR UPDATE` before reading the pre-image, for freshness.

### What is append-only, and how it is enforced

Enforcement is always **two independent layers**, because either alone has a blind spot:
a `REVOKE` reclaims the blanket `ALTER DEFAULT PRIVILEGES` grant migration `0002` hands
`app_user`, but table owners and superusers are immune to grants on objects they own; a trigger
catches them, and also survives a future migration that accidentally re-grants. Note that RLS
does **not** help here at all: an RLS policy filters which *rows* a permitted command may touch,
not which *commands* are permitted.

| Table | Rule | Migration |
|---|---|---|
| `audit_log` | append-only (no UPDATE, no DELETE) | `0004` |
| `proposal_event` | append-only | `0015` |
| `signature_record` | append-only, unconditionally | `0018` |
| `contract` | DELETE never; UPDATE allowed **until** a `signature_record` exists for it, then refused | `0018` |
| `webhook_events` | DELETE never; UPDATE only to `enqueued_at` and `processed_at`, with `processed_at` write-once | `0034`, `0036` |
| `ai_event` | DELETE never; UPDATE permitted (the pending → complete → disposition flow needs it) | `0034` |
| `job_actuals` | append-only (locked down while it still has zero writers) | `0034` |
| `ai_acceptance_rollup` | append-only — the SC-002 gate's own evidence | `0036` |

The `webhook_events` guard compares `to_jsonb(OLD) - 'enqueued_at' - 'processed_at'` against the
same for `NEW`, so **future columns are protected automatically** rather than silently exempted.
Copy that shape for any new "immutable except for bookkeeping columns" table.

Migration `0019` closes a READ COMMITTED race in `0018`: the contract-immutability trigger's
`EXISTS (SELECT 1 FROM signature_record ...)` cannot see a concurrent, still-open signing
INSERT, and the FK's automatic `FOR KEY SHARE` lock does not conflict with the
`FOR NO KEY UPDATE` an ordinary contract UPDATE takes. So `0019` adds a `BEFORE INSERT` trigger
on `signature_record` that takes `SELECT ... FOR UPDATE` on the parent contract row, making the
two mutually exclusive in either interleaving. **Lock-ordering contract for future work:** any
path that inserts a `signature_record` gets that lock automatically; what callers must still get
right is inserting the signature and any accompanying contract UPDATE in the *same* transaction,
in the *same* order everywhere, so this can never deadlock against a transaction taking the two
locks in the opposite order.

---

## 10. Storage: the R2 bucket is private by design

**Do not regress this.** There is deliberately no `R2_PUBLIC_URL` anywhere in the codebase, and
the bucket must never be made public.

One shared bucket holds every tenant's objects — property photos, import CSVs, company logos,
signed contract documents, export bundles — with the key prefix `companyId/purpose/uuid-name` as
the **only** isolation. Storage keys are **not secrets**: they appear in `audit_log` rows and in
the export bundle's media manifest. R2's public-access setting is per *bucket*, so any public URL
base would turn every known key into an anonymous cross-tenant read.

Therefore:

- **Every read path is either a server-side SDK GET or a short-lived presigned GET minted at
  render time.** `presignMediaUrl(companyId, key)` is what page components call for `<img>` tags
  — including the sessionless public surfaces (share page, hosted lead form), which are
  server-rendered and know the owning company from the row they already resolved.
  `MEDIA_URL_TTL_SECONDS` is 15 minutes. It returns `null` (render no image) for an empty key,
  unconfigured R2, a legacy absolute URL from the removed public-URL era, or a presign failure —
  a public page never crashes on storage.
- **Export bundle downloads** use `presignDownload`, default 7-day expiry — long enough that an
  owner need not grab it the same day, short enough that a leaked link is not a permanent
  credential.
- **Uploads** are presigned PUTs (`presignUpload`, 15-minute expiry) so no bytes pass through
  this app's server. Both `Content-Type` **and** `Content-Length` are forced into
  `signableHeaders`. Setting them on the command alone does **not** sign them — the presigner
  emitted `X-Amz-SignedHeaders=content-length;host`, leaving Content-Type unconstrained and the
  route's allowlist purely advisory. `src/integrations/r2.signed-headers.test.ts` asserts on the
  emitted `X-Amz-SignedHeaders` for exactly this reason.

The tenant prefix is asserted at **two** edges, deliberately redundant:

- **Domain layer** — `assertOwnedStorageKey(companyId, key, allowedPurposes?)` in
  [`src/lib/storage-keys.ts`](../src/lib/storage-keys.ts), called before persisting any
  client-supplied key. It validates `companyId/purpose/rest`, checks the purpose against the
  allowed set (`photo`, `import`, `logo`, `document`, `export`), requires a non-empty remainder,
  and rejects `.`/`..` segments so traversal cannot smuggle past a prefix check. Pure module —
  no env, no DB.
- **Storage edge** — `assertKeyWithinTenantPrefix(companyId, key)` inside
  [`src/integrations/r2.ts`](../src/integrations/r2.ts), applied on every `getObjectText`,
  `uploadObject`, and `presignDownload`. This one is prefix-only (the edge does not know which
  purpose the caller expected), and it exists so that a future call site which forgets the
  domain-layer check still cannot dereference another tenant's objects.

Key minting happens in exactly one place: `POST /api/uploads`
([`src/app/api/uploads/route.ts`](../src/app/api/uploads/route.ts)), which requires a session,
allowlists content types, enforces per-purpose size caps (25 MB photos/documents, 10 MB imports,
2 MB logos), sanitizes the filename, and returns `{ uploadUrl, storageKey }`.

---

## 11. The public and tokenized surface

Everything reachable without an office session, and what protects it:

| Route | Protection |
|---|---|
| `GET /forms/{companySlug}`, `POST /api/forms/{companySlug}/leads` | honeypot + validation; 5 submissions per hour per IP **and** per contact (`FORM_RATE_LIMIT_MAX_PER_HOUR`, `src/modules/crm/leads.ts:219`) |
| `GET /share/{token}` and all `POST /api/share/{token}/*` | 32 bytes of `randomBytes` base64url (`generateShareToken`), globally unique; 20 actions per hour per proposal (`RATE_LIMIT_MAX_PER_HOUR`, `src/modules/proposal/share-actions.ts:71`), counted over `proposal_event` rows |
| `POST /api/share/{token}/otp/request` and `/verify` | additionally 10 per hour per proposal (`OTP_RATE_LIMIT_MAX_PER_HOUR`, `src/modules/contract/otp.ts:98`); challenge TTL 10 minutes, 5 attempts (`src/db/schema/otp.ts:18-19`) |
| `POST /api/share/{token}/sign` | requires a valid, unexpired HMAC signing grant cookie |
| `POST /api/webhooks/*` | provider signature verification; unsigned payloads persisted and 400'd |
| `POST /api/inngest` | Inngest's own signing key |

Rate limiting is implemented by counting rows in an append-only table within a time window — no
external store, no in-memory counter that a redeploy resets. The share-surface limiter counts
`proposal_event` rows, which is why the idempotent *resume* branch of `/pay` deliberately still
writes a `payment_started` event flagged `resumed: true`: without it, the auto-POSTing pay panel
was effectively unlimited.

Share link expiry is `company.proposal_expiry_days` (default 30) set at send time; the daily
sweep expires them and an expired page offers a "request a fresh link" action that notifies the
contractor.

---

## 12. Outbound retrieval: one seam, one registry

Everything else in this document is about what may come *in*. Public bid opportunities are the one
feature that asks this product to go *out* to a third party on a schedule the contractor sets, and
it is built so that an unapproved destination is unreachable rather than merely disallowed.

Four things carry it, and each one is checked by a test rather than by review:

1. **The registry is code.** `src/integrations/opportunity-sources/index.ts` holds a frozen list of
   adapters. A `source_key` with no adapter is unreachable whatever a database row says, and the
   refusal says so: *"A source absent from the approved list is unreachable (FR-037); adding one is
   a code change, not a database row."* There is no lookup by URL and no generic HTTP adapter.
2. **The row is per company, and its `enabled` flag belongs to the company.** `name` and
   `access_basis` are re-synced from the code registry on every refresh, because a stale legal
   statement beside a live feed is worse than churn; `enabled` and `base_url` are never touched
   after the row exists. A new row is seeded `enabled: adapter.endpointVerified` — which is `false`
   for the one shipped source, so it arrives switched off and the page says why.
3. **The choke point returns a branded type.** `assertEgressPermitted` checks the exact string about
   to be requested against the origins of every approved adapter, and returns
   `PermittedRequest = URL & { [checkedAtTheChokePoint]: true }` — a `unique symbol` nothing else
   can mint. The one function in this product that names `fetch` for an opportunity accepts nothing
   else, so **skipping the check does not typecheck**. Origin comparison is exact equality, never
   `includes`, because `sam.gov.evil.example.com` contains `sam.gov`.
4. **Redirects are not followed**, the read is streamed with a byte ceiling and a 30-second abort,
   and userinfo or a query string in a base URL is refused by name — `new URL(x).origin` discards
   both, so checking the origin alone would wave a credential through.

No adapter is ever handed a `Session`, a company secret or anything but four public fields, and the
key set is pinned by a test. The census that says all of this is true of the tree — and the several
things it cannot see — is `docs/known-limitations.md` §13, which is a disclosure rather than a
summary.

**And there is a copy contract on top of it**, because the legal risk here is a claim rather than a
request: `src/modules/opportunity/copy.test.ts` reads the user-visible strings of every surface that
talks about the domain — and, since group K, the contractor-facing documentation — and fails on six
families of claim this product cannot honour. Its own blind spot is named in the file and in
limitation 13.3: the vocabulary decides whether a surface is inspected at all, so a card headed
"Live boards" instead of "Bid boards" is never opened.

---

## 13. Testing strategy

```
pnpm typecheck     tsc --noEmit
pnpm lint          eslint .    (includes the raw-DB-client import ban)
pnpm test          vitest run  — no env vars required
pnpm evals         tsx evals/runner.ts
pnpm test:e2e      playwright, environment-gated
```

No file/test count is quoted here on purpose. `vitest run` prints both on its last two lines, and
a number nobody re-measures rots into a claim about evidence that does not exist — this file
carried "95 test files" long after that stopped being true. `specs/001-estimate-to-cash/
quickstart.md` §11 carries the last measured figure with the date it was measured, which is the
only form of that claim worth keeping.

### pglite as real Postgres, in-process

[`src/test/db.ts`](../src/test/db.ts) boots an `@electric-sql/pglite` instance — actual Postgres
compiled to WASM, not a mock — and applies **the same migration folder production uses**. That
includes creating the `app_user` role and every RLS policy and trigger, so tests exercise the
real isolation mechanism rather than a simulation of it. Domain functions all accept an optional
`db?: Database` last parameter for exactly this purpose.

pglite connects as the `postgres` superuser (the table owner, like the Neon owner in the default
production topology), so bare queries on `db` bypass RLS — precisely as documented — and RLS
applies inside `withCompany`, which drops to `app_user`. Tests that need to set up cross-tenant
fixtures use `withoutTenant`; tests that assert isolation use `withCompany`.

pglite's limit: it is a single, non-concurrent connection, so genuine concurrency races cannot be
reproduced there. Where that matters (migration `0019`'s lock ordering), the tests prove what is
provable — the trigger exists, the insert still succeeds, the post-signature UPDATE is still
refused — and the concurrency reasoning is documented in the migration itself. Verifying it
against real concurrent connections is integration-environment scope.

`server-only` is aliased to an empty stub in `vitest.config.ts`, so server-only modules can
import it for real and still be unit-tested. This does **not** apply to standalone `tsx` scripts
(`evals/runner.ts`, `src/db/seed.ts`, `src/db/migrate.ts`), where the real package throws
unconditionally — which is why those files must never import anything that transitively pulls in
`src/db/client.ts`, `src/db/tenancy.ts`, `src/lib/env.ts`, or the AI gateway.

### Evals as a CI gate

[`evals/`](../evals) scores a golden set of measurement + price book + assembly scenarios. Two
modes:

- **`deterministic`** (default) — builds line quantities from each case's assemblies through
  `evaluateFormula` and scores them against `expected_estimate.lines`. Needs no key, no
  database, no env var. It runs **twice**: as `pnpm evals`, and inside `pnpm test` via
  `evals/runner.test.ts` (which `vitest.config.ts` explicitly includes). That second path is
  what makes the eval gate active on every push without a secret — a golden-set regression fails
  the always-on `checks` job like any other test.
- **`ai`** — calls the real model with the same prompt builder the product uses
  (`src/modules/ai/prompts/estimate.ts`, a pure module) and scores with the same
  `scoreActualLines`. Requires `ANTHROPIC_API_KEY`; without one it prints a message and exits 0.

The `ai` mode deliberately does **not** go through `draftEstimateLines`/`aiCall`: that path is
`server-only`-gated and would throw under plain `tsx`, and there is no company or session for an
`ai_event` to belong to. It is therefore an **ungoverned** model call for offline quality
measurement only, and must never become a path real estimate data flows through.

The public-launch floor for the golden set (≥30 verified roofs, grown from design-partner data
with explicit consent) and the SC-002 ≥80% acceptance gate are constitutional; see
[`evals/README.md`](../evals/README.md) and `docs/ops/launch-gates.md`.

### Environment-gated e2e

Playwright specs (`e2e/`) gate themselves on `E2E_ENABLED=true` and `E2E_DATABASE_URL`, and the
CI job runs only when the repo variable `E2E_ENABLED` is `"true"`. The `E2E_*` prefixes are
deliberate: running e2e must never accidentally point at whatever `DATABASE_URL` happens to be
in the shell. `e2e/playwright.config.ts` maps them onto the spawned Next process and passes
`DEV_COMPANY_ID`/`DEV_USER_EMAIL` so the dev-session path authenticates office requests as the
seeded demo company's owner. A fully-configured environment exercises the real paid-deposit
flow; the DB-only baseline exercises the honest "payments unavailable" path instead.

### CI jobs

| Job | Gate |
|---|---|
| `checks` (install, typecheck, lint, unit tests) | always; must pass with **zero** secrets |
| `e2e` | repo variable `E2E_ENABLED == 'true'` |
| `evals` (AI mode) | `secrets.ANTHROPIC_API_KEY` present |
| `migrations` (ephemeral Neon branch) | `NEON_API_KEY` **and** `DATABASE_URL` present |

---

## 14. Things that are not built, and operational hazards

Stated here so nobody infers capability from the surrounding structure.

- **Measurement provider ordering is not enabled.** The provider seam
  (`src/integrations/measurement-providers/types.ts`) declares optional `order`/`status`/`ingest`
  members, but the only registered adapter is `manual`, with `capabilities.ordering: false`, and
  the provider webhook route does not exist. This is BD-gated (T087); see
  `docs/ops/measurement-bd.md`.
- **Photo-assisted measurement is human-keyed**, not AI extraction. The manual adapter serves
  both modes; only `provenance` differs. Any future extraction from photos must route through
  the AI gateway with confidence and source per quantity.
- **The one approved opportunity source ships disabled.** `federalOpportunityAdapter.endpointVerified`
  is `false`, so `syncApprovedSourcesInTx` seeds every company's registry row switched off and the
  page says why. `opportunity_source.enabled` and `base_url` have no interface at all, so turning a
  source on is a database `UPDATE` until T126 ships (`docs/known-limitations.md` 11.1–11.2).
- **Nothing retrieves opportunities in the background, by decision.** `contracts/events.md` D13 says
  there is deliberately no job: `refreshOpportunities` runs inside the request that serves the view.
  The consequence — the product cannot tell a contractor about a new match or an approaching
  response date — is FR-033c, and the copy contract turns it into a prohibition on claiming
  otherwise rather than leaving it as an omission.
- **Assemblies still cannot be authored through the product.** `createAssembly` / `addAssemblyItem`
  have no caller in `src/app`. Crews and condition modifiers *can* be authored, which is the
  difference to keep straight when somebody asks what is configurable.
- **A submitted bid cannot be revised.** `submitBid` acts only from `priced` and nothing moves a
  package back, so FR-028a's third clause — prompt the sub to decide whether to submit a revised
  bid — has no mechanism to decide into. The page says so in its own words rather than offering a
  button that pretends.
- **There is no `/customers` route and no nav entry pointing at one.** The office nav linked to
  `/customers` with no route module behind it, so the tab 404'd on every office screen; the entry
  was removed in `542ac23` rather than the surface built. `NAV_ITEMS`
  (`src/app/(office)/layout.tsx`) now lists only shipped routes. Building the surface is not a
  routing task: no task in this slice creates one, and `customer` carries neither
  `assigned_user_id` nor `created_by`, so a list needs an FR-021 visibility rule decided in the
  domain layer first. Customers are reached through Leads and Properties.
- **`job_actuals` has no readers or writers yet.** It is schema-only, locked append-only in
  advance (migration `0034`); the first legitimate update flow will need a deliberate follow-up
  migration relaxing it. Note the tension with Constitution VI ("every completed job MUST write
  actuals") — the table exists so the obligation is not forgotten, not because it is met.
- **Assemblies cannot be authored through the product**, only seeded.
  `createAssembly`/`addAssemblyItem` have **no caller in `src/app` at all**; the price book
  page renders formulas read-only. A company's assemblies are therefore exactly what
  provisioning gave it, until a founder runs a script.
  What provisioning gives it is `src/modules/pricebook/baseline.ts` — one shared definition of
  the labeled industry-baseline catalog (15 items, every one `origin: "baseline"` +
  `baseline_labeled: true`) plus the "Standard Asphalt Replacement" assembly, applied by BOTH
  `src/db/seed.ts` (demo tenant) and `scripts/provision-company.ts` (every real company), so
  the two can never drift. Before that shared module existed the catalog lived only in the demo
  seed, which meant no real tenant could ever hold an assembly formula — and since
  `estimate-draft.ts` caps confidence at `medium` whenever no formula exists to check a
  quantity against, no AI line for any paying customer could ever be `high` and
  `dispositions.ts`'s bulk "accept all high-confidence" path was permanently unreachable.
  The confidence cap itself is correct and unchanged; seeding formulas is what lets it engage.
  Note the separation this preserves: a formula is a QUANTITY relationship, not a price, so
  unlocking the confidence check does not unlock sending — every baseline-priced line still
  blocks proposal generation with `reason: "baseline"` until a human replaces the number
  (`src/modules/pricebook/baseline.test.ts` pins both halves).
- **The customer/history import has domain support and a job branch but no route.**
  `createImportBatch` is only ever called with `type: "price_book"`
  (`src/app/(office)/settings/price-book/import/actions.ts`), so `applyCustomerImportBatch` is
  reachable only from tests or a hand-run script.
- **Quiet hours are interpreted against UTC**, not a per-company timezone — there is no timezone
  column in this slice (`src/jobs/sms.ts`, `src/db/schema/company.ts`).
- **OTP defaults to stub mode** (`company.sign_verification_mode = "stub"`, code `0000`). In
  production, stub-mode OTP is refused unless `SIGN_VERIFICATION_MODE` is *explicitly* set to
  `"stub"` — there is deliberately no Zod default, because a defaulted value is
  indistinguishable from an operator's decision and this gate exists to force one.
- **`APP_SECRET` has a dev fallback constant that is public in this repo's source.** Anyone who
  read `src/modules/contract/otp.ts` could forge a signing grant without passing OTP. Set a real
  random value before any public deploy.
- **Migration `0032` builds 67 indexes without `CONCURRENTLY`** — each takes a SHARE lock that
  blocks writes to its table for the build. Acceptable as a one-time pre-launch migration on
  small tables; do **not** inherit the pattern for post-launch index additions on hot tables.
- **Migration `0031` was edited in place after it had already been authored.** Any environment
  that ran the earlier version will not re-run it, will lack the `contested_twilio_number_claim`
  table, and needs its sender-number dedupe outcome reviewed by hand. See `docs/ops/runbooks.md`.

The full founder-facing list is [`docs/known-limitations.md`](known-limitations.md); the
release checklist is `docs/ops/launch-gates.md`; the standing security checklist is
`docs/ops/security-review.md`.

---

## 15. Rules to keep

If you change one thing in this codebase, keep these true.

1. Tenant data is reached only through `withCompany`. New privileged work goes through
   `withoutTenant` so `grep -rn "withoutTenant" src/` stays a complete audit.
2. New tenant tables are declared with `tenantTable(...)`. The RLS coverage test is the check.
3. No AI output reaches the product without an `ai_event` row written **before** the model call.
   AI never prices, never measures, never sends.
4. Every money-path status transition is a guarded UPDATE whose rowcount is the arbiter. Never
   `SELECT` then blindly `UPDATE`.
5. Never call an external API inside an open database transaction.
6. Idempotency keys are deterministic across retries and distinct across genuine attempts.
7. Audit rows are written in the same transaction as the mutation, with a pre-image read under
   the same lock.
8. The R2 bucket stays private. Every read is a short-lived presign; the tenant prefix is
   asserted at both the domain layer and the storage edge.
9. The app boots and the unit suite passes with zero environment variables.
10. The pricing computation order is
    [`specs/002-estimating-core-gc-bidding/contracts/api.md` §1](../specs/002-estimating-core-gc-bidding/contracts/api.md),
    it is normative, and a different order is different money. Change the contract first.
11. A condition's contribution is **recorded as it is applied**, never re-derived for display. The
    panel's figures reconcile to the cent because the stored deltas are the movement.
12. Derived labour is materialised and moves only by an explicit, audited action. A wage edit must
    never reprice a drafted estimate.
13. The model is never shown a cost, and a model-observed measurement never reaches a predicate. It
    is a suggestion a human confirms through the measurement report.
14. Outbound retrieval goes through the one seam and the approved registry. The choke point's
    branded return type is what makes skipping it a compile error; keep it that way.
