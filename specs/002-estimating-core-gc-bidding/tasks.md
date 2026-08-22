# Tasks: Real Estimating Core, Commercial Bidding, and Public Bid Search

**Input**: Design documents from `/specs/002-estimating-core-gc-bidding/`
**Prerequisites**: plan.md, spec.md, research.md, data-model.md, contracts/api.md, contracts/events.md, quickstart.md

**Tests**: REQUIRED, not optional. The constitution mandates TDD on all money math, and this feature
rewrites the money model underneath live data. The closure invariant, the allocation invariant and
the regression snapshot are the gates that make the rebuild safe to attempt incrementally.

**Organization**: Grouped by user story (spec.md priorities) so each is an independently shippable
increment.

## Format: `[ID] [P?] [Story] Description`

- **[P]**: parallelizable (different files, no dependency on an incomplete task)
- **[Story]**: US1 (conditions reflect the job), US2 (a bid a GC will accept), US3 (finding work), US4 (staying eligible)

## Path Conventions

Single Next.js application, unchanged from feature 001: `src/db/schema/`, `src/modules/<domain>/`,
`src/jobs/`, `src/app/(office)/`, `src/lib/`. Pure computation modules carry no `server-only` import
so the eval harness can import them under `tsx`.

---

## Phase 1: Setup (Shared Infrastructure)

**Purpose**: Establish the seams the rebuild needs. No schema change, no behaviour change.

- [X] T001 Lift the half-up rounding primitive out of `src/modules/estimate/totals.ts` into a new `src/lib/money.ts`, re-exporting so existing callers are untouched
- [X] T002 [P] Unit tests for the money primitive in `src/lib/money.test.ts` covering half-up at .5 boundaries, negative values, and BigInt overflow beyond Number.MAX_SAFE_INTEGER
- [X] T003 Split `src/modules/pricebook/formula.ts` into parse-to-AST and evaluate, keeping the existing `evaluateFormula` signature intact as a wrapper
- [X] T004 Add `validateFormula` and `referencedVariables` to `src/modules/pricebook/formula.ts` so a formula can be checked without inventing a measurement
- [X] T005 Relabel the eval harness's deterministic mode as "coherence only, not accuracy" in `evals/runner.ts`, since golden expectations are formula-derived

**Checkpoint**: `pnpm test` fully green with **zero test-file edits**. This is the acceptance gate for Phase 1.

---

## Phase 2: Foundational (Blocking Prerequisites)

**Purpose**: The safety net and the shared cost columns every user story writes to.

**⚠️ CRITICAL**: No user story work until this phase completes.

- [X] T006 Write `src/modules/estimate/totals.regression.test.ts`: seed the demo tenant, snapshot every estimate total, assert byte-identical output. This runs after every subsequent task (SC-010, FR-038b)
- [X] T006a Write `src/modules/proposal/residential-regression.test.ts`: drive the shipped residential flow — proposal build, approve-and-send, share view, signature, deposit — and assert unchanged behaviour, so "residential is untouched" is a test rather than a claim (FR-029c)
- [X] T006b [P] Test that a document already sent to a customer or general contractor is unaffected by any migration (FR-038c), and that legacy lines whose cost cannot be attributed are marked unclassified rather than guessed (FR-038d)
- [X] T007 Migration `0037_pricebook-cost-components.sql`: five component columns on `price_book_item`, `crew` table with RLS, waste and effective-date columns, sum CHECK added NOT VALID then VALIDATE
- [X] T008 Backfill in `0037`: component populated from `kind`; `waste_applies` set true only where an existing assembly formula references `waste_bps` (data-driven, never name-matched)
- [X] T009 Migration `0038_estimate-line-components.sql`: component columns, `base_quantity`, `waste_bps`, `labor_hours`, `line_type`, `taxable`, `price_book_item_id` on `estimate_line`; `cost_breakdown` retained for now
- [X] T010 Backfill in `0038`: `base_quantity = quantity`, `waste_bps = 0`, component resolved via `source` where it names a catalog item; unresolvable lines land in `other`
- [X] T011 [P] Extend `src/db/schema/pricebook.ts` and `src/db/schema/estimate.ts` with the new columns and CHECK constraints
- [X] T012 [P] Add `crew` to `src/db/schema/pricebook.ts` following `tenantTable` conventions with every FK indexed
- [X] T013 Update `src/modules/estimate/totals.ts` to accept optional component and pricing-context inputs, keeping the existing signatures producing identical output
- [X] T014 Update `src/modules/import/index.ts` so `buildPriceBookPatch` sets the component matching `kind`, or the sum CHECK rejects the insert
- [X] T015 Declare every new table in `src/modules/export/index.ts` (the catalog-derived export completeness invariant fails the build otherwise)
- [X] T016 Property test in `src/modules/pricebook/index.test.ts`: components sum to `unit_cost_cents` for every seeded row

**Checkpoint**: regression snapshot green, `rls-coverage` and `index-coverage` green, totals unchanged.

---

## Phase 3: User Story 1 — The price reflects the conditions of the job (Priority: P1) 🎯 MVP

**Goal**: An estimator prices a steep, two-storey, two-layer roof and the number reflects it — with each condition's contribution visible and reconciling exactly.

**Independent test**: Price the same roof at 6/12 single-layer and at 10/12 two-storey two-layer; labor differs, the difference is attributable to named conditions, and the stated amounts sum to the difference.

### Tests for User Story 1

- [X] T017 [P] [US1] `src/modules/pricebook/formula.conditions.test.ts`: lazy `if`, comparisons, `min`/`floor`/`abs`, unary minus, `validateFormula`, `referencedVariables`, and `pitch_multiplier` against the four published values (4/12→1.054, 6/12→1.118, 8/12→1.202, 12/12→1.414)
- [X] T018 [P] [US1] `src/modules/pricebook/conditions.test.ts`: predicate evaluation, the human-readable reason string, and `missingVars` when a measurement field is absent
- [X] T019 [P] [US1] `src/modules/pricebook/labor.test.ts`: burdened crew math, and a case pinning the published 54.2 vs 156.5 labor-minutes-per-square spread reproducing a 2.89× labor cost ratio
- [X] T020 [US1] `src/modules/estimate/modifiers.test.ts`: **the closure invariant** — `final == base + Σ delta_cents` exactly, and `Σ line_delta_cents == (post − pre)` line component cost, over ≥1000 generated cases (SC-002)
- [X] T021 [P] [US1] Assert all 31 existing cases in `src/modules/pricebook/formula.test.ts` still pass **unmodified** — the backward-compatibility proof. (The count was written as 33 from an eyeball estimate; Group A measured it. Assert the real number, and never grow the file to match a number in prose)

### Implementation for User Story 1

- [X] T022 [US1] Extend the grammar in `src/modules/pricebook/formula.ts`: `min`, `floor`, `abs`, unary minus, comparison operators yielding 1/0, lazily-evaluated `if`/`and`/`or`/`not`
- [X] T023 [US1] Add measurement variables to `src/modules/pricebook/formula.ts`: `pitch_rise`, `pitch_multiplier`, `stories`, `layer_count`, `field_squares`, `steep_sqft`, `low_slope_sqft`, `decking_sqft`, `flashing_ft`, `step_flashing_ft`, `gutter_ft`, `downspout_ft`, `skylight_count`, `chimney_count`, `access_rating`
- [X] T024 [US1] Migration `0040_measurement-detail.sql`: new nullable measurement columns plus `measurement_facet`; backfill `pitch_rise` from `predominant_pitch` where it parses
- [X] T025 [P] [US1] Extend `src/db/schema/measurement.ts` and the domain module `src/modules/measurement/index.ts` with the new quantities
- [X] T026 [P] [US1] Extend the measurement entry UI in `src/app/(office)/properties/[id]/measurement/page.tsx` with the new fields, grouped so the form does not become a wall of inputs
- [X] T027 [US1] Migration `0041_assembly-structure.sql`: `position`, `optional`, `condition`, `waste_bps`, `line_type` on `assembly_item`; `assembly_variable` table; backfill `position` deterministically
- [X] T028 [US1] Implement assembly variables in `src/modules/pricebook/index.ts`, evaluated in order before item formulas
- [X] T029 [US1] **Fix the live pricing bug**: change the seeded Steep-Slope Labor Adder formula in `src/modules/pricebook/baseline.ts` from `squares` to a pitch-conditional expression; migrate only rows still holding the original formula on a baseline-labelled item, reporting any the contractor edited
- [X] T030 [US1] Create `src/modules/pricebook/conditions.ts`: the typed predicate evaluator returning `{matched, reason, missingVars}` — **pulled forward into Group C**, because T018 is its test and a committed-but-red test file would have left the gate red for every group downstream. Group D inherits it written, not to write
- [X] T031 [US1] Migration `0045_condition-modifiers.sql`: `condition_modifier` and `estimate_line_modifier` with RLS, indexes and CHECKs
- [X] T032 [P] [US1] Create `src/db/schema/conditions.ts` for both tables
- [X] T033 [US1] Create `src/modules/estimate/modifiers.ts`: the application engine — ordered by `(apply_order, code)`, multiplicative, per-step rounding against the running basis, writing a snapshot row per applied modifier
- [X] T034 [US1] Create `src/modules/pricebook/labor.ts`: `loaded_daily_cost` and the two derivation bases, pure and importable under `tsx`
- [X] T035 [US1] Add derived-labor fields and staleness detection to `src/modules/pricebook/index.ts`, with an explicit audited recompute action carrying a true pre-image (never implicit)
- [X] T036 [US1] Wire condition application into line pricing in `src/modules/estimate/index.ts` for `addLine`, `updateLine` and `insertAssembly`
- [X] T036a [US1] **Compute and persist `labor_hours` per line** (`quantity × crew_hours_per_unit`) in `src/modules/estimate/index.ts` — without this, per-labor-hour overhead has no basis and silently computes zero (FR-005, blocks FR-017)
- [X] T036b [P] [US1] Test in `src/modules/estimate/conditions.test.ts` that a line priced from a crew-based item carries non-zero `labor_hours`, and that a materials-only estimate carries zero — the boundary FR-017 has to survive
- [X] T037 [US1] **Clone `estimate_line_modifier` children in `newRevision`** in `src/modules/estimate/index.ts` — a revision that silently loses its multipliers is a wrong price
- [X] T038 [US1] Implement waste on the line in `src/modules/estimate/index.ts`: resolution order, `waste_applies` gate, and the manual-quantity rule that sets `base_quantity = quantity, waste_bps = 0`. **⚠ ARMED TRAP — read before you start.** `Architectural Shingles (bundle)` now carries `waste_applies = true` while its seeded formula *already* multiplies by `(1 + waste_bps/10000)`. The moment this task applies waste per `contracts/api.md` §1, waste applies **twice**: 66 bundles become 73 at 20 squares and 1000 bps — roughly 10% over on the largest material line on the estimate. **Strip the waste term out of the seeded formula as part of this task**, and add a test that a waste-taking item's quantity is inflated exactly once
- [X] T039 [US1] Extend the baseline seed in `src/modules/pricebook/baseline.ts` with a starter crew and the industry-standard condition bands (steep 7–9/12, 10–12/12, >12/12; two-storey height; tear-off by layer), all baseline-labelled
- [X] T040 [US1] Extend the FR-008 baseline blocker in `src/modules/estimate/dispositions.ts` with a `baseline_modifier` reason, cleared by the same factor-edit rule that clears a baseline price
- [X] T041 [P] [US1] Crews settings page at `src/app/(office)/settings/crews/page.tsx`
- [X] T042 [P] [US1] Conditions settings page at `src/app/(office)/settings/conditions/page.tsx`, including the predicate editor as a form rather than a text field. **Add `deleteConditionModifier` in the same commit** — `condition_modifier.deleted_at` currently has no writer, so four paths that read it are unreachable and untestable, including the FR-010 blocker's documented fallback to the line snapshot when the catalog row is gone (known-limitations 1.20)
- [ ] T042b [US1] **Let a condition be aimed at an ITEM, not just a `price_book_item.kind`** (known-limitations 1.22). `applies_to_kinds` is the wrong axis for "which work does this condition drive": the tear-off layer bands scoped to `labor` land on install labour and the steep adder, and miss `Tear-Off Disposal` entirely because that row is `kind = 'disposal'` — $880 of a $1,408 band on work the layer count does not drive, measured on the seed at 20 squares and two layers. Needs a join table (`condition_modifier` -> `price_book_item`) or an `applies_to_item_ids` column, the resolution rule beside `appliesToKind` in `src/modules/estimate/modifiers.ts`, and the editor surface on T042's page. **Turn `ARMV_2`/`ARMV_GT2` on in the same change** — they are seeded `active: false` solely because they cannot be aimed, so a real capability of this feature ships doing nothing until this lands
- [X] T042a [US1] **Tell an existing tenant the industry bands exist, and let them opt in.** Every company provisioned before this feature has zero `condition_modifier` rows and no crew, permanently: `applyBaselineCatalog` skips a company that already has a catalog, and no migration backfills — deliberately, because a change to a contractor's PRICING CONFIGURATION must be an explicit, audited human act and never a migration side effect, the same rule that makes `recomputeDerivedLabor` "never implicit" (research.md D2, FR-004; known-limitations 1.17). **Not Constitution VI**, which is a labelling obligation and is the very rule under which the seed already writes fifteen labelled baseline items into every new company — that was the second wrong reason offered for this right decision, and both are recorded in 1.17 so neither is offered again. The consequence is that the headline capability of feature 002 is invisible to every existing tenant unless someone goes looking. Needs an explicit "add the industry bands" action on T042's page (idempotent, audited, baseline-labelled) and something that surfaces the page to a company with none. **Note the FR-010 reasoning that was wrong**: the blocker keys off `estimate_line_modifier` rows on the LINE, so a backfill could never have blocked an in-flight proposal or bid — verified in the Group D review
- [X] T043 [US1] Rebuild the estimate line editor in `src/app/(office)/estimates/[id]/page.tsx`: component inputs, waste, and the line type selector
- [X] T043a [US1] **Render `LineMutationResult.unitCostChange`** in the estimate line editor. Group D measured the consequence of not doing so: a quantity edit from 20 to 21 moved the subtotal $1,650 → $2,194.50 where the quantity alone accounts for $1,732.50 — **$462, +26.7%, with nothing on screen saying the unit price moved underneath the estimator**. The domain now returns the movement specifically so this surface can show it; if it is not rendered, the surprise is back and the domain work was wasted
- [X] T043b [US1] Render `unitCostChange` on the **AI review screen** too (`src/app/(office)/estimates/[id]/review/`). Group D threads it through `editLine` as well as the builder path, and the review screen is the likeliest place in the product for a quantity to be nudged. **The value is currently returned by two paths and rendered by none** — if neither surface shows it, the $462 / +26.7% invisible movement is back and two rounds of domain work bought nothing
- [X] T044 [US1] Build the **"why is this number what it is" panel** in `src/app/(office)/estimates/[id]/page.tsx`: every applied condition with its name, reason and contribution, plus the unapplied ones with why they did not match (SC-003)
- [X] T045a1 [P] [US1] Lock or retry the position assignment in `addAssemblyItem` (`src/modules/pricebook/index.ts:413-418`) — it computes `max + 1` with no `FOR UPDATE`, so concurrent appends race. Migration 0044's unique index turns that from a silent collision into a loud constraint error, which is the right direction, but T045's editor makes a double-click reachable. Sibling writers in the same module already use `.for("update")`
- [X] T045 [US1] Extend the price book UI in `src/app/(office)/settings/price-book/page.tsx` with components, labor basis, crew selection, the staleness indicator, the per-item non-taxable flag (FR-022) and the waste-applies flag. **`updatePriceBookItem` currently re-splits components from `kind` on every reprice** — correct while nothing can author a split, but it will clobber a hand-entered one the moment this editor exists. Change it in the same commit as the editor, not after
- [X] T045a [US1] Migration `0048_estimate-line-enforce.sql`: **re-run the backfill first, then** add the `estimate_line` component sum CHECK (`NOT VALID` then `VALIDATE`) and make `base_quantity` NOT NULL. **Must land after T036/T036a/T038.** The backfill is not optional and the constraint alone provably fails: `VALIDATE` aborts with "violated by some row", naming nothing, on any database written to between 0038 and the migration that fixed the writers. Repeat 0039's four statements verbatim (`base_quantity = quantity` where NULL; resolve components via `source`, joined on `company_id`, comparing `id::text` and never casting the substring to uuid; residual to `other` with `cost_unclassified = true`; and the flag repair for zero-cost rows) — idempotent by construction, so on a healthy database they write nothing. **Correct the flag, not only the sums**: `cost_unclassified = false` is an assertion that the split was attributed, which per-labour-hour overhead reads, so a row carrying no split must not keep claiming one. This will be the THIRD hand-copy of the `pbi.company_id = line.company_id` tenant clause (0038, 0039, here); both earlier copies shipped with zero coverage until a reviewer deleted them and nothing went red, so **add a cross-tenant fixture for this copy too** — extend `src/db/migration-002-invariants.test.ts`'s existing pair rather than trusting the clause because the previous migration had it. Dropping it does not merely mis-classify: it writes another tenant's `price_book_item_id` into `estimate_line`, which RLS cannot retroactively undo
- [X] T046 [US1] Migration `0049_drop-dead-cost-breakdown.sql`: drop `estimate_line.cost_breakdown` after an assertion query proves it is entirely NULL. Its own migration — never a half of one authored in a later phase
- [X] T047 [P] [US1] Integration test in `src/modules/estimate/index.test.ts`: a 6/12 roof carries no steep-slope charge at all (not a line at quantity zero — the seeded adder carries `assembly_item.condition` since the Group D fix round); a 10/12 two-storey two-layer roof carries exactly `{HIGH_2STORY}` from the seed, plus the `Steep-Slope Labor Adder` LINE (SC-001). **The set was written as `{STEEP_GT, HIGH_2STORY, ARMV_2}` and is no longer producible**: `STEEP_GT` was removed from the seed because the adder line already charges for pitch and two mechanisms for one charge is the error (known-limitations 1.21), and `ARMV_2` ships `active: false` until a condition can be aimed at an item rather than a `kind` (1.22, T042b). Assert against a hand-built fixture if the three-band stack itself is what you want to pin — `src/modules/estimate/conditions.test.ts` already does exactly that
- [X] T048 [P] [US1] Test that approving an estimate then altering a condition's catalog definition leaves its totals unchanged (SC-009)
- [X] T049 [P] [US1] Test that a missing measurement field records why a condition could not be evaluated rather than silently omitting it
- [X] T050 [US1] Update `evals/golden/` cases with an `expected_conditions` block asserting the set of condition codes that must fire; leave cost bands empty and non-blocking until a domain expert supplies them

**Checkpoint**: US1 is independently shippable — a residential contractor benefits with none of US2–US4.

---

## Phase 4: User Story 2 — A bid a general contractor will accept (Priority: P1)

**Goal**: Produce a bid package a GC can level: base bid, priced alternates, unit prices, allowances, scope, addenda.

**Independent test**: Produce a complete bid package for a sample invitation containing all six elements.

### Tests for User Story 2

- [X] T051 [P] [US2] `src/modules/estimate/totals.overhead.test.ts`: per-labor-hour overhead, markup-vs-margin profit, and a property test over ≥1000 estimates asserting allocated line prices sum **exactly** to the subtotal (SC-004)
- [X] T052 [P] [US2] Test line-type totals treatment: a `unit_price` line changes no total; an `allowance` changes it by exactly its amount; an `alternate` is priced but out of the base
- [X] T053 [P] [US2] Test that `cost_plus` is refused while any line carries a non-zero markup, naming the offending lines (FR-021)
- [X] T054 [P] [US2] Test the submission guard: a package with an unacknowledged addendum cannot be submitted, and the refusal names it (SC-006)
- [X] T055 [P] [US2] Test role enforcement: an estimator can price and assemble but cannot submit, and the refusal names owner/office (SC-011)
- [X] T056 [P] [US2] Test that no bid package surface carries a share token, signature request or payment affordance (SC-012)

### Implementation for User Story 2

- [X] T057 [US2] Implement line types in `src/modules/estimate/index.ts` and their totals treatment in `src/modules/estimate/totals.ts`
- [X] T058 [US2] Migration `0050_estimate-overhead-profit.sql`: overhead, profit, contingency and tax-basis columns on `estimate` and `company`, all neutral-defaulted (FR-038b)
- [X] T059 [US2] Implement overhead, profit, contingency and tax basis in `src/modules/estimate/totals.ts` per the computation order in contracts/api.md
- [X] T060 [US2] Implement largest-remainder allocation in `src/modules/estimate/totals.ts` so allocated prices reconcile exactly
- [X] T061 [US2] Enforce the mode invariant in `src/modules/estimate/index.ts`: `cost_plus` requires every line markup at zero
- [X] T062 [US2] Migration `0051_bidding.sql`: `bid_package`, `scope_statement`, `bid_addendum`, `bid_delivery` with RLS and indexes
- [X] T063 [P] [US2] Create `src/db/schema/bidding.ts` for the four tables
- [X] T064 [US2] Create `src/modules/bidding/index.ts`: package lifecycle with guarded transitions and rowcount checks, following the discipline established in the proposal and payment modules
- [X] T065 [US2] Implement scope statements in `src/modules/bidding/index.ts` — inclusions, exclusions, clarifications, assumptions as ordered rows
- [X] T066 [US2] Implement addenda in `src/modules/bidding/index.ts`: unique number per package, `requires_reprice` when recorded after pricing, acknowledgment gating submission, and the post-submission case that records rather than invalidates (FR-028a)
- [X] T067 [US2] Implement the submit action in `src/modules/bidding/index.ts`: owner/office only, refusing on unacknowledged addenda, on an expired **designated-required** compliance document, and on any **baseline-labelled condition or price** on the attached estimate — a bid binds the sub once a GC relies on it, so it must not be the weaker gate (FR-010, FR-032a)
- [X] T067a [P] [US2] Test that a bid carrying a baseline-labelled condition is refused at submission, naming it (FR-010)
- [X] T067b [US2] Implement subcontract recording in `src/modules/bidding/index.ts`: value and execution date against an awarded package, recorded and never generated (FR-029b). **The "and the bid detail page" half of this task's original text was moved to T071, where the page is actually built** — it was checked off with the page unbuilt and the text unamended, so a reader of this list believed the surface existed (G1 review, L6)
- [X] T067c [US2] Enforce FR-021a in `src/modules/estimate/index.ts`: switching a company to estimate-level pricing is refused while estimates carry per-line markup, naming them; existing estimates keep the mode they were created under
- [X] T068 [US2] Add the `estimator` role to `src/db/schema/user.ts` and `src/lib/auth.ts`, asserting it does not widen what `sales` can see (FR-029h)
- [X] T069 [US2] Build the bid package document renderer in `src/modules/bidding/render.ts` per the ordered contract in contracts/api.md §3
- [ ] T069a [US2] **FR-028a's third clause has nowhere to land: a post-submission addendum can be recorded and acknowledged, and a revised bid cannot be submitted.** G1 review, M6, probe P5. The spec's words are "record it, mark the package as having a post-submission addendum, **and prompt the subcontractor to decide whether to submit a revised bid**"; the first two are built and the third has no mechanism to decide INTO — `submitBid` acts only from `priced`, `attachEstimate` refuses anything outside `bidding`/`priced`, nothing moves `submitted` back to `priced`, and `recordBidDelivery` only re-sends the document that already went (and now refuses a different one, L5). Meanwhile the readiness read the detail page calls still reports the late addendum as a blocker on a bid already in the GC's hands. Not invented in G1 deliberately, and this is the shape: a guarded, audited `reviseBid` that either SUPERSEDES the package (a new row carrying the old one's id — the residential `supersede` idiom) or returns it to `priced` with the previous submission preserved in its `bid_delivery` rows and its audit history. A late addendum is the NORMAL case, not an error, so this is the ordinary path and not an edge one. **The PROMPT half now exists** (group G2): the bid detail page raises an alert naming the late addenda and says plainly that a revised bid cannot be produced yet — what remains here is the mechanism to decide INTO
- [X] T070 [P] [US2] Bid packages list at `src/app/(office)/bids/page.tsx`
- [X] T071 [US2] Bid package detail at `src/app/(office)/bids/[id]/page.tsx`: estimate attachment, scope editor, addenda, delivery history, status
- [ ] T071a [P] [US2] **Scope statement reuse, as COPY rather than as sharing.** data-model.md said scope statements are "reused across packages" and the schema cannot express it — `scope_statement.bid_package_id` is `NOT NULL` with no library table, so a subcontractor's standard exclusions are retyped for every package (G1 review, M9; the document has been corrected). A shared row several packages point at is the wrong answer: FR-029 makes a submitted bid permanent, and editing one row would rewrite what every submitted bid holding it says was sent. So: a company-level template library plus a `copyScopeFrom(bidPackageId)` action that INSERTS copies. Whoever builds T071's scope editor needs this decided before they design it
- [X] T072 [P] [US2] Print-ready bid document view at `src/app/(office)/bids/[id]/print/page.tsx`
- [X] T073 [US2] Download delivery in `src/app/api/bids/[id]/document/route.ts`, recording a `bid_delivery` row. **The role gate is on the METHOD, not the function** (G1 review concern 3's ruling, implemented in the fix round): a `download` is available to the assembly roles — owner/office AND estimator — because FR-029d exists so the subcontractor can attach the package they built to their own reply or upload it to the GC's portal, the number is already in the GC's hands, and `document_hash` pins that it is the same document. An `email` stays owner/office, because `recipient` is free text and an email is a fresh disclosure of the company's pricing to a party the owner did not choose. `recordBidDelivery` also refuses a hash that differs from the submitted document, so this route must send the document it recorded
- [X] T074 [US2] Email delivery job `bid/package.deliver` in `src/jobs/bidding.ts`: three-phase split with the provider call outside the transaction, failure surfaced not swallowed. **Three things the shipped table does not solve, ruled on in the G1 review (concern 2) and recorded here so they are not rediscovered.** (1) **Idempotency**: append-only plus at-least-once webhook delivery means a replayed bounce writes a SECOND `failed` row and the history double-counts. There is no provider-message identifier on `bid_delivery` and therefore nothing to dedupe against — this job needs a nullable **`provider_ref`** column with a partial unique index on `(bid_package_id, provider_ref)`, an additive migration that must land WITH the job rather than after the first duplicated bounce. (2) "Latest attempt" is now deterministic (`sent_at desc, id desc`, G1 fix round L3) — do not re-order on `sent_at` alone. (3) A package can be `submitted` with no successful delivery ever (`submitBid` accepts `deliveryStatus: "failed"` and marks it submitted anyway, which is right — "submitted" records the commitment): FR-029e requires that failure to be SURFACED, and the only route back is `recordBidDelivery` with a new attempt, which now refuses a document that is not the one submitted
- [X] T075 [US2] Deadline sweep job `bid/package.deadline-passed` in `src/jobs/bidding.ts`, guarded, marking `missed` distinctly from `no_bid`. **A swept package has no way back, and general contractors extend bid dates.** Deferring the reopening out of G1 was right (FR-028 mandates the sweep and says nothing about a reopening; data-model.md is silent on `missed`), and the G1 review's concern-4 ruling says this task owes four things: (1) a guarded, audited **`reopenMissedBidPackage(session, { bidPackageId, dueAt, reason })`** — guarded on `status = 'missed'` in the UPDATE's own predicate, owner/office because it reverses an automatic decision about a commitment, audited with the true pre-image; (2) **`due_at` moves in the same UPDATE** — it is `NOT NULL`, so the new deadline is a required input rather than an afterthought, and what actually happened is that the GC named a new date; without it the next pass re-takes the package and the trail fills with missed/reopened churn; (3) **restore the status the package was swept FROM, not a fixed one** — the sweep already writes `previousValue: { status }` precisely so this is recoverable, and returning an `invited` package to `priced` would claim a pricing that never happened; (4) `due_at <= now` is now IN the sweep's own UPDATE predicate (G1 fix round, L1) rather than only in the query that found the row — a reopen genuinely races the sweep, so do not remove it
- [X] T076 [P] [US2] Register both jobs in `src/app/api/inngest/route.ts`
- [X] T077 [US2] Add the estimate-level pricing controls to `src/app/(office)/estimates/[id]/page.tsx`: mode, overhead method, profit method, contingency, tax basis
- [X] T078 [P] [US2] Integration test in `src/modules/bidding/index.test.ts` driving the full lifecycle: invited → bidding → priced → submitted → awarded, with an addendum arriving mid-flight

**Checkpoint**: a subcontractor can price a job and submit a bid a GC will accept.

---

## Phase 5: User Story 3 — Knowing what to bid on (Priority: P2)

**Goal**: Public opportunities matched to trade and geography, with a recorded bid/no-bid decision.

**Independent test**: With sources configured, roofing solicitations for the service area appear, each linking to its official source, and a decision can be recorded and reviewed.

### Tests for User Story 3

- [X] T079 [P] [US3] Test that a source absent from the registry is unreachable — there is no ad-hoc fetch path (FR-037)
- [X] T080 [P] [US3] Test that every presented opportunity carries a non-empty official source link (SC-007)
- [X] T081 [P] [US3] Test that an opportunity absent on a subsequent retrieval is marked withdrawn, not deleted, and its recorded decision survives (FR-036)
- [X] T082 [P] [US3] Test that one source failing does not blank the list, and the failure is reported per source

### Implementation for User Story 3

- [X] T083 [US3] Migration `0053_opportunity.sql`: `opportunity_source`, `opportunity`, `opportunity_decision` with RLS and indexes, plus company service-area and trade-classification columns, **plus `bid_package.opportunity_id` and its FK** — Group G1 deliberately left that column out because it points at a table that did not exist yet, and it belongs in the migration that creates `opportunity` rather than as a dangling reference (G1 concern 5) (FR-033d)
- [X] T084 [P] [US3] Create `src/db/schema/opportunity.ts`
- [X] T085 [US3] Create the adapter registry in `src/integrations/opportunity-sources/index.ts` — a source row in, normalised opportunities out, never a contractor's credentials
- [X] T086 [US3] Implement the federal adapter in `src/integrations/opportunity-sources/federal.ts`, preferring the published bulk extract over the per-request API, filtered to roofing trade classification
- [X] T087 [US3] Create `src/modules/opportunity/index.ts`: on-demand retrieval, upsert on `(source_key, external_id)`, withdrawal marking, `retrieved_at` recording — no external call inside a transaction
- [X] T088 [US3] Implement matching by trade classification and service area in `src/modules/opportunity/index.ts`
- [X] T089 [US3] Opportunities view at `src/app/(office)/opportunities/page.tsx`, showing `retrieved_at` prominently and claiming no alerting the product cannot deliver (FR-033b, FR-033c)
- [X] T089a [US3] Service-area and trade-classification settings in `src/app/(office)/settings/company/page.tsx`; an unconfigured company is told what to configure rather than shown an empty list (FR-033d)
- [X] T090 [US3] Implement bid/no-bid decisions in `src/modules/opportunity/index.ts`, where pursue creates a bid package carrying the source reference and due date

**Checkpoint**: a subcontractor can find public work and decide on it.

---

## Phase 6: User Story 4 — Staying eligible to bid (Priority: P3)

**Goal**: Compliance documents in one place with expiry warning before anything lapses.

**Independent test**: Store documents with expiry dates; warnings appear at the thresholds and an expired document is clearly distinguished.

### Tests for User Story 4

- [X] T091 [P] [US4] Test the 60/30/7-day thresholds and that a re-run does not re-notify for the same threshold
- [X] T092 [P] [US4] Test that assembling a bid package with an expired required document warns, naming it

### Implementation for User Story 4

- [X] T093 [US4] Migration `0056_compliance.sql`: `compliance_document` with RLS and indexes, plus the company setting designating which document kinds are required to submit a bid (FR-032a)
- [X] T094 [P] [US4] Create `src/db/schema/compliance.ts`, modelling the additional-insured endorsement as its own document kind
- [X] T095 [US4] Create `src/modules/compliance/index.ts`: storage with tenant-prefixed keys, supersede rather than overwrite, owner/office write and estimator read
- [X] T096 [US4] Expiry job `compliance/document.expiring` in `src/jobs/compliance.ts`, idempotent per document per threshold
- [X] T097 [P] [US4] Compliance settings page at `src/app/(office)/settings/compliance/page.tsx`, including which document kinds are designated required to submit a bid (FR-032a)
- [X] T098 [US4] Wire the expired-document warning into bid package assembly in `src/modules/bidding/index.ts`

**Checkpoint**: a subcontractor stays on bidder lists.

---

## Phase 7: Polish & Cross-Cutting Concerns

- [X] T099 Update the AI output schema in `src/modules/ai/prompts/estimate.ts`: `base_quantity`, `line_type`, `measurement_refs`, `exclusions`, `unknowns`, `modifier_codes_suggested`, `conditions_observed`
- [X] T100 **Remove catalog unit costs from the model's context** in `src/modules/ai/prompts/estimate.ts` — the one input that makes "never return a price" hard to hold
- [X] T101 Implement server-side modifier authority in `src/jobs/estimate-draft.ts`: independently evaluate every predicate, record rejected suggestions on the `ai_event`, apply matching conditions the model did not suggest
- [X] T102 Implement the measurement-suggestion path in `src/jobs/estimate-draft.ts`: a model-supplied measurement never triggers a condition, becomes a suggestion requiring confirmation, and holds affected lines at low confidence
- [X] T103 Run quantity caps and the formula clamp against `base_quantity` in `src/jobs/estimate-draft.ts`, so waste cannot eat the clamp headroom
- [X] T104 [P] Red-first test in `src/jobs/estimate-draft.test.ts`: a suggested code failing its predicate is recorded and not applied; a model-supplied `layer_count` never produces an applied modifier (SC-008)
- [X] T105 [P] Extend `src/modules/audit/wiring.test.ts` with every new audit action from contracts/events.md
- [X] T106 [P] Add the new tables to the export bundle test fixture in `src/modules/export/index.test.ts`, seeding every column so the assertion cannot pass vacuously
- [X] T107 [P] Accessibility pass on the new surfaces: the condition panel, bid document, opportunities list and compliance pages — WCAG AA in both modes, keyboard operable, 360px. **Two real defects, both invisible on the screen and both now guarded by a test rather than an eye.** (1) The contrast matrix was a hand-written list, so six of the eighteen text-on-wash pairings were measured and no control boundary was measured against a wash at all; derived as a cross product it found `--edge` at 2.81:1 on `--canary-wash` in dark — the border of every field and button inside a canary block — and the token was lifted to `#7c7568` (3.25:1 at its worst across all six sheets). 107 assertions, up from 68. (2) `src/app/_ui/a11y.test.ts` parses the JSX of every surface: `WhyPanel` opened at `h4` under an `h2`, and the four bid scope collections were `h3` beside their own siblings. Also: the skip link's `<main>` now carries `tabIndex={-1}` (known-limitations 9.3's remaining half), and every one of the 27 `Field` hints is now pointed at by its control's `aria-describedby` — nineteen were not
- [X] T108 Update `docs/manual/estimating.md` and add `docs/manual/bidding.md` describing conditions, line types and the bid package in contractor language. `estimating.md` gained the twenty-four-blank measurement form and "blank is not zero", a section on crews, conditions, waste and the five components, line types and what each does to the total, the cost-plus buildup and **why gross margin is not the profit rate** (T120), the conditions panel, the AI's two advisory channels, and a THIRD blocking condition on a proposal (a baseline condition band). `bidding.md` is new and covers the invitation, public opportunities, the compliance gate, scope, addenda, the document, submission, delivery and outcome. `docs/manual/README.md` is now eight chapters. **`copy.test.ts` was extended to read the manual**: every section of `docs/manual/**`, `README.md` and `docs/release-notes.md` that speaks about public opportunities is measured against the same six forbidden claims
- [X] T109 [P] Update `docs/architecture.md` with the pricing computation order and the condition snapshot model. New §5 references contracts/api.md §1 as normative rather than restating it, and explains the *why*: per-step rounding against the running basis is what makes the panel reconcile, the snapshot is what stops a retuned band moving quoted work, and materialised derived labour is what stops a wage edit repricing a drafted estimate. §4.2 was corrected (the model is no longer shown a cost; the two advisory channels), §6 gained the bid-package machine, §8 the three new jobs and their crons, and §12 is the outbound-retrieval choke point
- [X] T110 Update `docs/known-limitations.md`: legacy uncategorised lines (**1.37**, new), the on-demand retrieval trade-off (11.5, extended with the documentation copy guard), and constitution VI still deferred with its binding condition (1.12 — now saying explicitly that feature 002 did NOT close it, because a real cost model and an `awarded` bid look as though they might have). Also **1.38** (the manual described a safeguard the product had made stricter), 1.36 and 12.3 resolved, 9.3 resolved, and 9.12/9.13 recording what the two new markup guards cannot see
- [ ] T111 Consolidate `roundHalfUpDivNonNegative` in `src/modules/payment/deposit.ts` into `src/lib/money.ts` — plan.md calls money.ts "the single rounding primitive" and a second restatement of the same rule on the shipped deposit path is how the two drift. Behaviour-preserving for non-negative operands; prove it with a differential test over both implementations before deleting either
- [X] T112 [P] Decide whether `quantityToMilliBigInt` moves from `src/modules/estimate/totals.ts` into `src/lib/money.ts` — component pricing (T013) needs the same conversion, and restating it is the same mistake as T111 one layer down
- [X] T113 [P] Use `Object.hasOwn` for the function-arity lookup in `src/modules/pricebook/formula.ts` (~:138, :267) — `FUNCTION_ARITY[name]` currently reaches `Object.prototype`, so `toString(squares)` produces an error message containing native code. Pre-existing and byte-identical to the old implementation, but Group C is editing this file anyway
- [ ] T114 [P] Wire `validateFormula` into `addAssemblyItem` in `src/modules/pricebook/index.ts` — it currently writes `quantity_formula` to the database with no validation at all, and T004 built the validator precisely so it need not be evaluated against a fabricated measurement to be checked
- [ ] T116 [P] **`applyBaselineCatalog` never sets `waste_applies`** — migration 0037 backfilled it for existing companies, but the provisioning path was never updated, so every company created *after* 0037 gets `false` on the shingle whose formula references `waste_bps`. The migration fixed the data and left the door open behind it. Fix in `src/modules/pricebook/baseline.ts` and add a test that a freshly provisioned company has waste applying to exactly the items whose formulas use it. **Blocks T038** (waste on the line), which would otherwise inherit silently wrong seed data
- [ ] T117 [P] Make the missing-measurement refusal match `contracts/api.md` §2 — `insertAssembly` currently surfaces `No value supplied for identifier "pitch_rise"` where the contract specifies `missing_measurement:<var>`. Group A built `referencedVariables` (T004) precisely so a caller can name the missing variable before evaluating
- [ ] T115 [P] Replace the vacuous assertion at `src/lib/money.test.ts:117` — a `.not.toBe` on a fact about IEEE doubles cannot fail. Feature 001 shipped four such assertions; this one was caught by mutation testing before it could join them
- [ ] T118 **The CSV importer is the last writer with the shape T045 was told to fix** — `applyPriceBookImportRow` (`src/modules/import/index.ts`, ~:1181) re-derives all five cost components from `kind` on an update-in-place, so a routine supplier price-list re-import destroys a hand-authored split with nothing said. Group E's review ruled on this (§M1): not being able to compute the right split is a reason to **refuse the row**, not a licence to overwrite it, and `updatePriceBookItem` was given exactly that answer one function away in the same commit (`authored_split`). Red-first round of its own; recorded today in `docs/known-limitations.md` 5.x. Three parts, all one shape:
  1. **Refuse the update-in-place when the existing split is not just its `kind`** — reuse `splitIsJustTheKind(existing)` from `src/modules/pricebook/index.ts` and report the row through the channel that already exists, `applyPriceBookImportRow`'s per-row `{ok: false, reason}`, naming the item the way the duplicate-row skip already does. A skipped row naming the item beats silent destruction of a number a human entered.
  2. **Carry the `labor_cost_source` demotion when the labour component moves** — the importer overwrites `labor_cost_cents` and leaves `derived` in place, so the row goes on asserting its labour is the crew's number when it is the CSV's. Same keying as `updatePriceBookItem` (`existing.laborCostSource === "derived" && changes.laborCostCents !== undefined`), not "any component moved".
  3. **Leave `waste_applies` alone when the CSV carries no such column** — `parseBooleanCell(row.wasteApplies)` on an absent column yields `false` (~:1123, :1187), so an import silently clears a flag T045 just made authorable. Absent must mean "not stated", not "false".
  Test each part against a fixture whose split is genuinely authored, and prove each fails before the fix.

---

## Dependencies & Execution Order

### Phase Dependencies

- **Phase 1 (Setup)** → no dependencies. Must be green with zero test edits before Phase 2.
- **Phase 2 (Foundational)** → depends on Phase 1. **Blocks every user story.**
- **Phase 3 (US1)** → depends on Phase 2.
- **Phase 4 (US2)** → depends on US1 for line pricing; T057 (line types) is the specific hinge.
- **Phase 5 (US3)** → depends on Phase 2 only. Can run in parallel with US2 after T062.
- **Phase 6 (US4)** → depends on Phase 2 only. Fully independent; T098 is its only tie to US2.
- **Phase 7 (Polish)** → depends on US1 and US2.

### User Story Dependencies

- **US1** is independent and is the MVP.
- **US2** needs US1's line types and component pricing.
- **US3** and **US4** are independent of US1 and US2 except at their single wiring points (T090, T098).

### Within Each User Story

Tests → schema → migration → pure modules → domain modules → jobs → UI. The pure modules
(`formula.ts`, `conditions.ts`, `labor.ts`, `money.ts`) come first because everything else composes them.

### Parallel Opportunities

- T017, T018, T019, T021 — all four US1 test files, different files, no shared state
- T041, T042 — the two settings pages
- T051–T056 — all six US2 test files
- US3 and US4 can be built by a second track once Phase 2 lands

---

## Parallel Example: User Story 1

```bash
# The pure-module tests, written first and independently:
T017 formula.conditions.test.ts
T018 conditions.test.ts
T019 labor.test.ts
T021 formula.test.ts (unmodified — the compatibility proof)

# Then the schema work, in parallel:
T025 measurement schema + domain
T032 conditions schema
```

---

## Implementation Strategy

### MVP First (User Story 1 only)

Phases 1 → 2 → 3 delivers a working, honest cost model: conditions that condition, labor derived from
crews, waste where it belongs, and a panel that explains every number. **This alone fixes the live
pricing bug** (T029) and is shippable to a residential contractor with none of the commercial
features.

### Incremental Delivery

1. Phase 1+2 — the safety net. Nothing user-visible; totals provably unchanged.
2. Phase 3 (US1) — the pricing rebuild. Ship it.
3. Phase 4 (US2) — the commercial documents. Ship it.
4. Phases 5 and 6 (US3, US4) — in either order, or in parallel.
5. Phase 7 — AI contract, docs, accessibility.

### Never-Broken Rule

`totals.regression.test.ts` (T006) runs after every task. If the demo tenant's totals move without an
explicit, intended reason, stop and find out why before continuing. That test is the whole argument
for attempting this rebuild incrementally rather than as a rewrite.

---

## Notes

- Every new test must be proved to fail against the old code — revert, run, watch it go red, restore.
  Where a test pins negative space and cannot fail by construction, prove it by mutating the source.
  Feature 001 shipped four assertions that were incapable of failing; that is the standard now.
- Every migration is additive → backfill → enforce → remove, never add-and-drop in one file.
- **Migration numbers above are indicative, not binding.** The real number is assigned at authoring
  time, in journal order, from whatever the last applied migration is — Group B's `0039_estimate-line-cost-attribution`
  (the repair the review's F1 required) shifted every later number by one, and two tasks had already
  collided on `0043` before it did. Group C shifted them by THREE: `0042_steep-slope-conditional`
  gave T029's data fix its own file rather than burying the feature's highest-value statement inside
  `0041`'s DDL, and `0043_steep-slope-relabeled` is the review's correction to it — never an edit to
  an applied migration, and `0044_assembly-item-position-unique` is the review's structural guard
  for `assembly_item.position` — a UNIQUE index catches a writer that a test would have to be told
  about. Group D shifted them by TWO more: `0045_condition-modifiers` is T031's, and
  `0046_waste-out-of-the-formula` is T038's cleanup of the armed trap — the seeded shingle formula
  applied waste itself while the item was flagged to take it, so the line would have applied it
  twice. Group H spent ONE more: `0053_opportunity` is T083's, and
  `0054_opportunity-source-retrieval-state` records when each approved source was last read and what
  went wrong if it was not — FR-033b cannot be answered from `max(opportunity.retrieved_at)`, because
  a refresh that ran and matched nothing leaves no row to carry a timestamp and the surface would say
  "never retrieved" about a list it had just refreshed. Group H then spent ONE more on the way out:
  `0055_empty-array-checks` corrects four CHECK constraints that accepted the exact empty array they
  were written to refuse (`array_length(x, 1)` is NULL for `{}`, and a CHECK passes on NULL). So
  T093's compliance migration is `0056`, which is what group I shipped. Group I's fix round spent ONE
  more: `0057_compliance-chain-and-key` gives `superseded_by` the self-referencing foreign key
  data-model.md section 5 always said it had — without it a dangling pointer inserted cleanly and
  the row carrying it vanished from the gate, the sweep and the vault at once, which is a WRONGFUL
  refusal — and corrects two CHECKs that claimed more than they enforced (a storage-key prefix that
  accepted `../` traversal and an empty object name, and a `btrim` that strips spaces but not tabs).
  Check `src/db/migrations/meta/_journal.json`, never this list.
- No external HTTP inside a database transaction — the rule the 001 polish pass established, and the
  one T074 and T087 must respect.

- [ ] T119 **A company that changes its overhead or profit rate has no way to apply it to work in progress.** T067c snapshots the pricing mode and rates onto the estimate at creation, which is correct and is the whole point of FR-021a — a company setting must never retroactively reprice approved work. But the consequence, raised as Group F concern 5, is that there is no "re-apply the company pricing defaults to this estimate" action anywhere, and the first contractor to change a rate will want one. It must be **explicit and audited with a true pre-image**, exactly the shape `recomputeDerivedLabor` has for catalog labour and for the same reason: the alternative is a settings edit silently moving money on drafted estimates. Refuse it on an approved estimate, name the estimate and the fields that would move, and write one audit row carrying the before and after
- [ ] T120 **`marginBps` on a cost-plus estimate is GROSS margin and any surface that labels it must say so.** Group F concern 2: the figure is `(subtotal - direct cost) / subtotal` per contracts/api.md §1 step 22, so under `cost_plus` it carries the **overhead recovery as well as the profit** and is therefore larger than the profit rate the contractor configured. Two of Group F's own tests asserted the wrong thing before the arithmetic was derived properly, which is how easy the misreading is. T077 owns the pricing controls and must not print this beside a "profit" label; a contractor reading their overhead recovery as profit will underbid the next job. Same care for `lineCount`, which counts every non-rejected line rather than only the base-bid ones (concern 3)

- [ ] T121 **FOUNDER DECISION — an `estimator` cannot submit a bid but CAN approve and send a residential proposal, and both bind the company.** Group G1 concern 6, recorded rather than silently decided. FR-029g restricts exactly two things and is silent on proposals; proposal access is defined as estimate access, and the capability table gives an estimator every estimate, so the permission falls out of the existing model rather than from a choice anyone made. The asymmetry looks like a spec oversight: submitting a bid binds the sub the moment a GC relies on it, and a signed proposal **is a contract**, so the same reasoning that makes submission owner/office-only argues that sending for signature should be too. Against that: in a small shop an estimator who cannot send a proposal may not be able to do their job. This is a business rule, not a technical one — the founder decides. `sales` is unchanged either way, asserted from the code. Whichever way it goes, FR-029g should then say so explicitly. **The LEAD half of this concern is closed rather than pending:** the same T068 widening also gave an estimator `recordVerbalConsent` on every lead in the company — the TCPA attestation row, which the constitution's legal guardrails make a release blocker — and the G1 fix round split the predicate (`isLeadAccessible` for reads, `isLeadMutable` for writes). Only the residential PROPOSAL question is left for the founder
- [ ] T122 **`bid/package.due-soon` is in the events contract and owned by nobody.** `contracts/events.md` specifies a daily warning cron for approaching bid deadlines; G2 shipped `bid/package.deadline-passed` (T075) and registered it, but the due-soon warning has no tasks.md row anywhere — G2's concern 2. Either build it (same guarded shape as the sweep, warning at the compliance-vault cadence of 60/30/7-style thresholds scaled to bid timelines) or amend the contract row to say it is deferred and why. A contract that specifies a job nobody owns is the same defect as a docstring the code does not honour
- [ ] T123 **Close the submit-hash race window when `submitBid`'s signature next changes.** G2's concern 1: `submitBidAction` assembles and hashes the bid document OUTSIDE `submitBid`'s transaction, so a concurrent content change (another user acknowledging an addendum) between assembly and submission records the pre-change hash. The failure direction today is refusal-on-later-delivery, never silent substitution — safe, but the honest fix is assembling inside the transaction, which changes G1's shipped signature. Do it the next time that signature moves for any other reason, not as its own breaking change
- [ ] T124 **Capture the federal bulk extract once, by hand, and switch the source on in the same change.** Group H's concern 1 and the reviewer's ruling on it, now a launch gate (`docs/ops/launch-gates.md` 6.8) and `docs/known-limitations.md` 11.1. `federalOpportunityAdapter.defaultBaseUrl` was written from the extract's published description, not from a request, so its path, its keylessness and the spelling of every column in `COLUMNS` are unverified — and the product's answer is `endpointVerified: false`, which seeds every company's registry row switched off and says so on the page. Four artefacts close it, and none of them is a claim: **(1)** a human downloads the file from a browser and records the final URL after redirects, the status, the `Content-Length` and the `Content-Type` — the final URL matters on its own because the seam sets `redirect: "manual"` and refuses to follow a 3xx; **(2)** the header row of that download is checked in as a second fixture and `federal.test.ts` gains a case asserting every value in `COLUMNS` appears in it, which is the three lines that turn "documented default" into "verified endpoint"; **(3)** the measured `Content-Length` sets `MAX_EXTRACT_BYTES` with a stated multiple written beside the number, or the base URL moves to a daily/filtered extract if the archive is too large for a request-scoped read; **(4)** the recorded URL becomes `defaultBaseUrl` and `endpointVerified` becomes `true` **in the same commit**, so no window exists where an enabled source points at an address nobody fetched. Companies provisioned before that commit need the `opportunity_source.enabled` UPDATE run against them, because there is still no interface for it (11.2)
- [ ] T125 **Normalise the working tree's line endings, as one commit that touches one file.** Measured byte-level at `50ec400` and again in the group H fix round: **338 of 510 tracked files under `src/` hold CRLF on disk while their committed blobs are LF**, and `git status` prints nothing because git's stat cache has not re-hashed them. Cause: `core.autocrlf = true` in the SYSTEM gitconfig, `false` in `.git/config`, and no `.gitattributes`. The number is growing (303 at the group H build, 338 now), which is the argument for doing it now: every agent so far has had to normalise each file by hand before editing it, and one that forgets commits a whole-file diff. The recipe, in this order, on a clean tree: **(1)** add `.gitattributes` at the root — `* text=auto eol=lf`, plus `*.sql text eol=lf` explicitly, since `migrations-encoding.test.ts` already cares; **(2)** `git checkout-index -a -f`, which rewrites every tracked file FROM THE INDEX — the blobs are already LF and the index matches HEAD, so no content moves and only the bytes on disk stop lying; **(3)** verify: re-run the byte-level scan (338 → 0), confirm `git status --porcelain` shows nothing but the new `.gitattributes`, and run the full suite once so the commit carries evidence; **(4)** commit `.gitattributes` alone, never folded into feature work. **Do NOT run `git add --renormalize .`** — there is nothing to renormalise, the blobs are already correct, and that is the operation that would COMMIT the CRLF and turn a working-tree annoyance into a permanent one
- [ ] T126 **Give `opportunity_source` an interface, or accept that switching a source on and off is a database write.** `docs/known-limitations.md` 11.2. `enabled` and `base_url` are both honoured by the refresh and both shown on the opportunities page, and neither can be changed from the product — so a company cannot switch a failing source off, and T124's launch gate cannot reach companies provisioned before it without an operator running an UPDATE. Small surface: a row per approved source in Settings → Company with a switch and the recorded base URL, the origin lock already refusing anything off the adapter's own origin, with credentials and a query string refused by name

- [X] T127 **A read-only compliance vault outside `/settings`, for the role the assembly warning is written for.** **DONE (group K).** `/compliance` renders the same list `listComplianceDocuments` returns with every write control absent; the bid page now sends each role to the vault it may open — owner/office to the settings sheet they can act on, an estimator to the read-only one. `canFileComplianceDocuments` is exported from the compliance module so the page restates no role list and `src/lib/auth.roles.test.ts`'s register is unchanged. Its test walks the rendered markup for a form, a button, an input, a select or a textarea, because a write added later would not have to be called "File" to be a write. `sales` gets a 404. Deliberately not in the nav — reasoning at the page and in known-limitations 12.3
- [X] **T110a (added in group K, unnumbered in the plan): the README.** The founder's closing instruction named it and no task covered it. It was written entirely for feature 001 — it called the product "estimate-to-cash", grouped capabilities by that spec's four user stories, showed a module tree with no `bidding/`, `opportunity/` or `compliance/`, and never mentioned commercial bidding, public opportunities or the compliance vault at all. It now opens on two slices, carries feature 002's four user stories with their caveats beside them, has the real module tree and migration count, names the estimator role and the egress choke point among the key decisions, and lists the new structural guards. It also carried one stale number of its own: it claimed `contrast.test.ts` asserts 55 pairings, which had been 68 since the P-2 review and is 107 now
- [ ] T128 **Relate an additional-insured endorsement to the certificate or policy it endorses (FR-031).** `docs/known-limitations.md` 12.5. The requirement reads "record, **for an insurance certificate**, whether an additional-insured endorsement is attached, separately from the certificate itself", and the shipped model gives the endorsement its own kind, expiry and file — the right call, and the strongest reading of the research — but relates it to nothing except free text. So the gate can answer "is there an endorsement on file" and cannot answer "does this certificate carry one", which is the question a subcontract asks. A nullable `endorses_document_id` with a self-referencing FK (migration 0057 now has the pattern), refused across kinds, plus the field on whatever form T129 builds
- [ ] T129 **Put the correction path on the compliance sheet — `updateComplianceDocumentAction` is a server action nothing renders.** `docs/known-limitations.md` 12.7. The domain function is built, guarded (role, tenant prefix, superseded rows) and tested, including that a corrected expiry clears that document's notices; `settings/compliance/page.tsx` imports four actions and not that one. Until it exists, a mis-keyed expiry can only be fixed by removing the row — refused once it is in a chain (12.4) — or by filing a supersession, which records a renewal that never happened
- [ ] T130 **FOUNDER DECISION — should `other` be designatable as a blocking document kind?** `docs/known-limitations.md` 12.6. A company that ticks it gets "No other document is on file, and it is required to submit a bid", which names nothing to go and get. Either refuse `other` in `setBidRequiredDocumentKinds` and stop drawing its checkbox, or keep the capability (a GC prequal packet really does ask for things nobody enumerated) and let the refusal be weak. `compliance-kind.ts` used to claim the first was already true and now says what actually happens; whichever way this goes, that docstring and 12.6 move together
- [ ] T131 **No cron expression in this repository is asserted by any test.** Raised as informational by the Group I review, across `src/jobs/bidding.ts`, `compliance.ts`, `proposal-expiry.ts` and `rollup.ts`. Changing `"20 13 * * *"` to anything at all goes unnoticed, and the compliance sweep's hour is now load-bearing in a way it was not: `complianceDay` judges the day ten hours behind UTC, so a sweep moved before 10:00 UTC would ask about yesterday. One structural test over the registered functions, pinning each schedule and saying why the hour is what it is
- [ ] T132 **Drive the twenty-one audited actions `wiring.test.ts` does not, and stop the list being a concern.** The Group J review's ruling: this is not the AI group's debt to pay, but it is now a named, enumerable list and it should be a task. `src/modules/audit/wiring.test.ts`'s own docstring states the rule the whole file relies on — *"new money/legal mutations get driven here in the same PR that adds them"* — and its honest-limits paragraph says why a per-domain suite is not a substitute: the value of this file is the cross-cutting `previous_value`/actor discipline applied to the whole surface at once, and a domain suite asserting its own audit row is exactly the thing that was green while `estimate_line/created` recorded the wrong set of applied conditions. The reviewer derived the surface from the source — brace-matched `writeAudit` calls across `src/`, tests excluded — and diffed it against `EXPECTED_AUDIT_SURFACE`. Group J's report listed **eighteen** and was short by three: `app_user/clerk_identity_bound` (`src/lib/auth.ts`, the row written when a human is granted access to a tenant, and its own docstring calls it out as audited *"because it grants a human access to a tenant"*), `customer/imported` and `property/imported` (`src/modules/import/customers.ts`) — the last two sitting inside the import flow whose `import_batch/*` siblings the report DOES list, so the boundary it drew does not explain the omission. The full list: `assembly/created`, `assembly_item/created`, `assembly_variable/created`, `estimate/assembly_inserted`, `estimate/revision_created`, `estimate/ai_draft_failed`, `export_job/ready`, `export_job/failed`, `import_batch/failed`, `import_batch/apply_failed`, `measurement_report/quantities_updated{,_verification_cleared}`, `payment/amount_mismatch`, `payment/refund_unmatched`, `property_photo/created`, `company/pricing_mode_changed`, `company/stripe_connect_account_created`, `app_user/clerk_identity_bound`, `customer/imported`, `property/imported`. **Start with `app_user/clerk_identity_bound`** — it grants tenant access and belongs in a cross-cutting audit proof more than most rows here. Derive the subject list the way the reviewer did rather than pasting this one, so the next addition is caught by the derivation and not by somebody remembering
