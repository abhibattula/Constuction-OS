# Eval harness

Scores Construction OS's estimating pipeline against a golden set of
realistic single-family asphalt shingle replacement scenarios. Golden case
files live in `evals/golden/*.json`. The runner is `evals/runner.ts`.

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

### `ai` (reserved for T037)

```sh
tsx evals/runner.ts --mode=ai
# or
EVAL_MODE=ai tsx evals/runner.ts
```

Not implemented yet — prints `ai mode pending T037` and exits `0`
regardless of whether `ANTHROPIC_API_KEY` is configured. Once T037 lands
the AI-drafting pipeline, this mode will score the pipeline's actual
Claude-drafted lines against the same golden set (requiring
`ANTHROPIC_API_KEY`, skipped cleanly without it).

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
simple gable (20sq), hip roof (28sq), cut-up roof with valleys (24sq),
steep 10/12 pitch (40sq), low-slope section (18sq), high-waste cut-up roof
(26sq), small roof (12sq), large roof (45sq), penetrations-heavy roof
(22sq), and a tree-shaded roof measured manually (16sq, provider imagery
obstructed).

All 15 line items and formulas mirror the baseline price book + "Standard
Asphalt Replacement" assembly seeded by `src/db/seed.ts` (see that file for
the same 15-item catalog: shingles, ridge cap, underlayment, ice & water,
drip edge, starter, nails, pipe boot, ridge vent, tear-off/install/
steep-slope labor, disposal, permit, delivery).

Per constitution/tasks.md T079, the golden set grows toward 30–50 cases
during US1–US2 design-partner sessions (≥30 is a public-launch gate) —
these 10 are the initial, harness-proving set.
