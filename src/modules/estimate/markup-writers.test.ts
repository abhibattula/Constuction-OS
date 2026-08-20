/**
 * EVERY WRITER OF `estimate_line`, ENUMERATED FROM THE SOURCE — AND WHAT EACH
 * ONE DOES ABOUT `markup_bps` (FR-021, review M1).
 *
 * FR-021 is a two-mode invariant: a `cost_plus` estimate recovers its margin
 * at the estimate, so a line on one may not also carry a markup, or the same
 * margin is charged twice on a document a general contractor levels against
 * three other subs. `assertMarkupAllowed` enforces it on the two paths a
 * human types a number into — and `insertAssembly` and the AI draft job wrote
 * `price_book_item.default_markup_bps` straight onto the row with nobody
 * asked. The seed company's default is 3500 bps, so it was the ordinary path
 * rather than a corner: `addLine` refused a 35% markup and `insertAssembly`
 * wrote one, on the same estimate, in the same test.
 *
 * THE FIX WAS FOUR LINES; THIS FILE IS THE HALF THAT LASTS. A guard that
 * needs somebody to remember the list is a guard that decays, so this test
 * derives the list from the code: it greps every `.insert(estimateLine)` and
 * `.update(estimateLine)` in `src/` and fails when the set changes. A new
 * writer turns it red with the question it should be asked — what does this
 * path do about `markup_bps` on a cost-plus estimate? — instead of shipping
 * the fifth instance of the same defect.
 *
 * Updating the table below IS the intended fix when the answer is recorded.
 * Deleting the case is not.
 */
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const SRC = fileURLToPath(new URL("../../", import.meta.url));

/**
 * file -> how many `insert`/`update` statements against `estimate_line` it
 * holds, and what each does about `markup_bps`.
 */
const WRITERS: Record<string, { statements: number; markup: string }> = {
  "modules/estimate/index.ts": {
    statements: 5,
    markup:
      "addLine (assertMarkupAllowed), updateLineInTx (assertMarkupAllowed), insertAssembly (catalogMarkupFor), " +
      "newRevision (copies the source line's markup WITH the source estimate's pricing_mode), and the " +
      "review-state update, which does not touch the column",
  },
  "jobs/estimate-draft.ts": {
    statements: 2,
    markup: "applyPricedLines (catalogMarkupFor); the soft-reject update does not touch the column",
  },
  "modules/estimate/dispositions.ts": {
    statements: 1,
    markup: "review-state only — does not touch the column",
  },
  "db/seed.ts": {
    statements: 1,
    markup: "development seed data, written onto its own freshly created line_markup estimate",
  },
  "test/bidding-fixtures.ts": {
    statements: 1,
    markup:
      "group G1 test support, never reachable from the product. It writes raw rows on purpose so the " +
      "FR-008/FR-010 submission-gate fixtures are exactly what they say, and only ever onto an estimate " +
      "it just created at the `line_markup` default — so the two-mode invariant is not in question",
  },
};

/** Every `.ts`/`.tsx` under `src/`, excluding tests. */
function sourceFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) {
      out.push(...sourceFiles(full));
      continue;
    }
    if (!/\.tsx?$/.test(entry) || /\.test\.tsx?$/.test(entry)) continue;
    out.push(full);
  }
  return out;
}

describe("every writer of estimate_line is accounted for, and says what it does about markup_bps", () => {
  it("the source holds exactly the write statements this file records", () => {
    const found: Record<string, number> = {};
    for (const file of sourceFiles(SRC)) {
      const matches = readFileSync(file, "utf8").match(/\.(insert|update)\(estimateLine\)/g);
      if (!matches) continue;
      found[relative(SRC, file).replaceAll("\\", "/")] = matches.length;
    }

    expect(
      found,
      "a writer of `estimate_line` appeared or moved. FR-021 says a cost-plus estimate's lines carry no " +
        "markup — decide what this path does about `markup_bps` (refuse it like `addLine`, or write " +
        "`catalogMarkupFor(...)` like `insertAssembly`), then record it in WRITERS above.",
    ).toEqual(Object.fromEntries(Object.entries(WRITERS).map(([file, { statements }]) => [file, statements])));
  });

  it("the two catalog-sourced writers put their markup through the guard, in the source", () => {
    // Not a restatement of the case above: that one counts write STATEMENTS
    // and would stay green if `insertAssembly` went back to writing
    // `row.priced.defaultMarkupBps ?? 0` directly. `pricing-mode.test.ts` and
    // `estimate-draft.test.ts` drive both paths for real; this is the cheap
    // structural half, and it names the two sites so a third one that copies
    // the pattern is copying the right pattern.
    const guarded = (file: string): number =>
      (readFileSync(join(SRC, file), "utf8").match(/markupBps: catalogMarkupFor\(/g) ?? []).length;

    expect(guarded("modules/estimate/index.ts")).toBe(1);
    expect(guarded("jobs/estimate-draft.ts")).toBe(1);
  });
});
