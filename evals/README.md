# Eval harness

Scores Construction OS's estimating pipeline against a golden set of
realistic single-family asphalt shingle replacement scenarios. Golden case
files live in `evals/golden/*.json`. The runner is `evals/runner.ts`.

**Status (T043):** deterministic gate **ACTIVE in CI** — it runs on every
push/PR with zero setup, inside the always-on `checks` job (`pnpm test`,
which includes `evals/runner.test.ts`) AND again in the secret-gated `evals`
job's `pnpm evals` (see `.github/workflows/ci.yml`'s `eval-gate` comment). A
regression against the golden set fails the build either way. `ai` mode is
**manual, pending an `ANTHROPIC_API_KEY`** — the secret-gated CI job runs it
automatically once that secret is configured; until then, run it locally
with `tsx evals/runner.ts --mode=ai`.

## Modes

### `deterministic` (default — no API key, no database, no network)

For each golden case:

1. Evaluate every assembly item's `quantity_formula` against the case's
   `measurement` values, using the same deterministic formula evaluator the
   product uses (`src/modules/pricebook/formula.ts`).
2. Compare the resulting lines against `expected_estimate.lines`:
   - every expected line's `price_book_item_ref` must be present in the
     actual lines, with quantity within `tolerance.quantity_pct`;
   - no actual line may reference a `price_book_item_ref` the case didn't
     expect (no silent extras).

This mode proves the harness, the formula evaluator, and the golden set are
mutually coherent. It does not call an LLM and needs zero environment
variables, so it runs in CI on every push (the always-on `checks` job, via
`evals/runner.test.ts`) and in the secret-gated `evals` CI job (`pnpm
evals`).

Run it directly:

```sh
pnpm evals
# or
tsx evals/runner.ts
```

### `ai`

```sh
tsx evals/runner.ts --mode=ai
# or
EVAL_MODE=ai tsx evals/runner.ts
```

For each golden case: build a price book catalog + assemblies from the
case's own JSON (no database), call the real Claude model with the SAME
prompt the estimate-drafting pipeline builds
(`src/modules/ai/prompts/estimate.ts`), and score the proposed lines with
the exact same tolerance/match logic (`scoreActualLines`) the
deterministic mode uses. **Requires `ANTHROPIC_API_KEY`** — without it,
prints a message and exits `0` (CI-safe; the always-on `checks` job and a
plain `pnpm evals` never set `ANTHROPIC_API_KEY`, so this mode never runs
there today).

This mode deliberately does **not** call
`src/modules/ai/draft-estimate.ts`'s `draftEstimateLines` — the governed
path the real product pipeline (`src/jobs/estimate-draft.ts`) uses, which
goes through the `aiCall` gateway (`ai_event` write, etc.). That module is
`server-only`-gated, and the real `server-only` npm package throws
unconditionally when resolved outside Next's webpack "react-server"
condition — which plain `tsx` never sets. So this mode makes its own,
UNGOVERNED model call purely for offline model-quality measurement (no
`ai_event` row — there is no company/session for one to belong to); it is
not, and must never become, a path real product estimate data flows
through. It does reuse the real prompt-building logic
(`buildEstimateDraftPrompt`), which lives in a deliberately dependency-free
module for exactly this reason — see that file's docstring.

## Golden case shape

```jsonc
{
  "id": "simple-gable-20sq",
  "description": "...",
  "measurement": {
    /* every measurement_report quantity key, snake_case, data-model.md shape */
    "total_area_sqft": 2000,
    "squares": 20,
    "predominant_pitch": "6/12",
    "ridge_ft": 40,
    "hip_ft": 0,
    "valley_ft": 0,
    "eave_ft": 100,
    "rake_ft": 80,
    "penetrations_count": 2,
    "waste_suggested_bps": 750,
    "facets": null
  },
  "price_book": [
    { "id": "shingles", "name": "...", "kind": "material", "unit": "bundle", "unit_cost_cents": 3500, "default_markup_bps": 3500 }
    // ...
  ],
  "assemblies": [
    {
      "id": "standard-asphalt-replacement",
      "name": "Standard Asphalt Replacement",
      "job_type": "replacement",
      // Optional, human-readable only — not read by the scorer. Documents
      // why this case's item set differs from the 15-item baseline (see
      // "The 10 current cases" below).
      "composition_note": "standard 6/12 gable: no steep-slope adder",
      "items": [{ "price_book_item_id": "shingles", "quantity_formula": "ceil(squares * (1 + waste_bps/10000) * 3)" }]
    }
  ],
  "expected_estimate": {
    "lines": [{ "description": "...", "price_book_item_ref": "shingles", "quantity": 65, "unit": "bundle" }],
    "tolerance": { "quantity_pct": 5 }
  }
}
```

`price_book`/`assemblies` ids are case-local strings (not real database
UUIDs) — golden cases are self-contained JSON fixtures, decoupled from any
seeded database state, so the deterministic mode needs no DB connection.

## The 10 current cases

Vary roof complexity, pitch, waste factor, and measurement provenance:
simple gable (20sq), pyramid hip roof (28sq), cut-up roof with valleys
(24sq), steep 10/12 pitch (40sq), low-slope section (18sq), high-waste
cut-up roof at the steep threshold (26sq, 8/12), small roof (12sq), large
roof (45sq), penetrations-heavy roof (22sq), and a tree-shaded roof
measured manually (16sq, provider imagery obstructed).

Every case draws its line items from the same 15-item baseline catalog
`src/db/seed.ts` seeds (shingles, ridge cap, underlayment, ice & water,
drip edge, starter, nails, pipe boot, ridge vent, tear-off/install/
steep-slope labor, disposal, permit, delivery) — but **which** of those 15
items appear on a given case is pitch- and roof-shape-conditional, not a
single template stamped onto every roof:

- **Steep-slope labor adder**: included only when `predominant_pitch >=
  8/12` (cases 04 and 06). All 8/12-and-below cases omit it — an AI or
  manual estimate that bills a steep-slope adder on a 3/12 or 5/12 roof is
  wrong, and these goldens now say so.
- **Ridge vent**: omitted when `ridge_ft = 0` (case 02, a pyramid hip roof
  where all four planes meet at hips with no true ridge run — there is
  literally no ridge to vent along).
- **Standard synthetic underlayment**: omitted on the low-slope case
  (case 05, 3/12) in favor of full ice & water shield deck coverage — the
  real-world low-slope spec (below standard-slope minimums, manufacturers
  call for full ice & water coverage in place of standard underlayment, not
  both stacked together). That case's `ice_water` item uses a different
  `quantity_formula` (full-deck coverage rate) than every other case's
  `ice_water` item (eave/valley-only rate) — same price_book_item_ref,
  case-local formula, because on this roof it is doing underlayment's job.

This yields 4 distinct composition shapes across the 10 cases (15/15 items
for the two steep cases, 14 items for the six standard cases, 13/13 items
for the pyramid-hip and low-slope cases) instead of one 15-item template
repeated ten times.

## Curation status — read this before trusting the set

**Size: 10 cases. The public-launch gate is ≥30 verified cases.**

**Composition** (which line items a case expects) has been domain-reviewed
by hand against basic roofing practice — see the bullets above.

**Quantities are formula-derived.** They were generated by running the real
`evaluateFormula` / `buildFormulaValues` implementation against each case's
corrected assembly. They were not hand-transcribed and not independently
sourced from an expert estimate. For quantities, therefore, **this set
validates the implementation against itself.**

**And they are PRE-WASTE (T099).** The field is `base_quantity`, and the
renaming is deliberate: it used to be `quantity`, a post-waste figure, because
every case's own `quantity_formula` multiplied the waste factor in — the shape
the seeded catalog had before T038 and the shape the old drafting prompt asked
the model for. `contracts/api.md` §5 specifies a pre-waste `base_quantity`, and
implementing that contract against the old prompt applied waste twice: 73
bundles on a twenty-square roof where 66 is correct. The prompt, the output
schema and all ten cases moved together, and `scoreGoldenFormulasArePreWaste`
in the runner refuses a case whose formula applies waste itself, so one of them
cannot move back alone.

The consequence for a reader: **no quantity in this set is what a customer is
billed.** The waste factor is applied to the LINE at pricing time, which this
harness does not do. The runner prints that on every run.

What that means in practice:

- It **does** prove the harness, the formula evaluator, and the golden set
  are mutually coherent, and it catches the more egregious composition
  mistakes (a steep-slope adder on a low-slope roof, a ridge vent on a roof
  with no ridge).
- It does **not** prove the formulas or the pricing are correct against real
  expert judgment or real design-partner data.

Per `specs/001-estimate-to-cash/tasks.md` T079 and T082: full expert
re-curation against real design-partner estimates, growing the set toward
30–50 cases, is required before this golden set gates the AI-drafting
pipeline (`ai` mode) by default. **≥30 verified cases is an explicit
public-launch gate** — see `docs/ops/launch-gates.md` §3.1.

"Verified" means a case whose expected lines and quantities came from a real
estimate a real estimator approved, not from our own evaluator. A case
generated by the formula evaluator counts toward the file count and **not**
toward the 30.

## Adding a case from a real job

This is the founder's job and it takes about twenty minutes per roof. Do it
during design-partner sessions, while the job is fresh and the estimator is
in the room.

### Before you take anything

**Get explicit consent, in writing, in the design-partner agreement.**

A golden case built from a real job contains that contractor's roof
measurements and their line items — and, if you record costs, their pricing.
Constitution VII says contractor pipeline and pricing data is never sold or
disclosed. Using it to build a permanent test fixture in a repository is a
disclosure, and consent for it must be explicit rather than assumed from the
service relationship.

The agreement clause needs to cover: which data (measurements, line
composition, quantities), what it is used for (regression testing of the
estimating pipeline), how long it is retained (indefinitely — a golden case
is permanent), and that it is stored in the product's source repository.

Then, per case:

- Record the consenting partner in the case file's `description` field.
- **Do not commit the partner's real unit costs unless the clause explicitly
  covers pricing.** Composition and quantities are what the scorer reads;
  `unit_cost_cents` can be a plausible synthetic number without weakening
  the case at all. When in doubt, synthesize the costs.
- Never commit a real address, homeowner name, or job identifier. A case is
  a roof, not a customer.

### Writing the case

1. **Start from the measurement.** Copy the real report's quantities into a
   new `evals/golden/NN-short-slug.json` using the shape above — every key
   in snake_case, matching `measurement_report`. `squares`, pitch, and the
   edge lengths are what the formulas read.

2. **Copy the item set the estimator actually used.** Draw from the same
   15-item baseline catalog `src/db/seed.ts` seeds, so cases stay
   comparable. If the real estimate used an item the catalog has no analogue
   for, add it to the case's `price_book` array with a case-local id and say
   why in `composition_note`.

3. **Write `composition_note` whenever the item set differs from the
   standard 14.** It is human-readable only — the scorer never reads it —
   and it is the single most useful field in the file six months later.
   "Pyramid hip, no ridge run, so no ridge vent" is what stops someone
   deleting the case as broken.

4. **Take the expected quantities from the estimator's approved estimate,
   not from our evaluator.** This is the whole point. If you paste in what
   `evaluateFormula` produces, you have added a file and not a verified
   case.

5. **Set a tolerance you can defend.** `tolerance.quantity_pct: 5` is the
   house default. Widen it only with a note explaining what real-world
   variance justifies it.

6. **Run it and expect it to fail.**

   ```sh
   pnpm evals
   ```

   A new case from a real job failing on the first run is the normal and
   useful outcome — it means the case disagrees with our formulas, which is
   exactly the signal the set exists to produce.

7. **Adjudicate the disagreement with the estimator, not alone.** Either our
   formula is wrong (fix `src/modules/pricebook/formula.ts` or the seeded
   assembly and note it in the commit), or the case's assembly needs a
   case-local formula that reflects how this roof is genuinely different
   (case 05's full-deck ice-and-water rate is the worked example). **Never
   edit the expected quantity to match our output.** That converts a
   verified case into a formula-derived one and quietly undoes the gate.

8. **Commit one case per commit,** with the partner named in the message and
   the adjudication recorded.

### Keeping count

The 30-case gate counts verified cases, not files. Track them where you can
see both numbers:

```sh
ls evals/golden/*.json | wc -l          # total files
grep -l '"verified": true' evals/golden/*.json | wc -l   # once the field exists
```

There is no `verified` field in the schema today — every current case would
be `false`. Add it when the first genuinely verified case lands, so the
gate has something to count rather than something to remember.
