/**
 * The guarded-update predicate (@/lib/patch). Both of its failure modes are
 * expensive, which is why it is pinned this closely:
 *
 *   - a spurious "changed" demotes an AI line's `review_state` from
 *     `accepted` to `edited` and moves the SC-002 acceptance metric;
 *   - a spurious "unchanged" silently drops a real edit AND its audit row.
 *
 * The `0 -> null` / `1 -> true` / `"" -> 0` cases below are review N9: the
 * predicate used to fire its numeric branch when EITHER side was a number
 * and coerce the other with `Number()`, so those genuine `jsonb` edits read
 * as no-ops. They are dropped-edit cases, not cosmetics.
 */
import { describe, expect, it } from "vitest";
import { isChanged } from "./patch";

describe("isChanged: an absent key is never a change", () => {
  it("returns false for `undefined` regardless of what is on the row", () => {
    expect(isChanged("Ridge cap", undefined)).toBe(false);
    expect(isChanged(null, undefined)).toBe(false);
    expect(isChanged(0, undefined)).toBe(false);
    expect(isChanged({ materialCents: 500 }, undefined)).toBe(false);
  });

  it("keeps `null` (set this column to NULL) distinct from `undefined` (key absent)", () => {
    expect(isChanged("high", null)).toBe(true);
    expect(isChanged(null, null)).toBe(false);
    // An existing NULL replaced by any value is a change.
    expect(isChanged(null, "high")).toBe(true);
    expect(isChanged(null, 0)).toBe(true);
    expect(isChanged(null, false)).toBe(true);
    expect(isChanged(null, "")).toBe(true);
  });
});

describe("isChanged: primitives compare strictly", () => {
  it("reports identical primitives as unchanged", () => {
    expect(isChanged("Ridge cap", "Ridge cap")).toBe(false);
    expect(isChanged(3000, 3000)).toBe(false);
    expect(isChanged(0, 0)).toBe(false);
    expect(isChanged(false, false)).toBe(false);
    expect(isChanged("", "")).toBe(false);
    expect(isChanged(12.5, 12.5)).toBe(false);
  });

  it("reports a differing primitive as changed", () => {
    expect(isChanged("Ridge cap", "Ridge vent")).toBe(true);
    expect(isChanged(12.5, 12.75)).toBe(true);
    expect(isChanged(false, true)).toBe(true);
    expect(isChanged("", "x")).toBe(true);
  });

  it("never treats `null`, `false`, `\"\"` and `0` as interchangeable", () => {
    // Review N9. Each of these was a DROPPED EDIT under the old `Number()`
    // coercion: the patched value never reached the column and no audit row
    // was written.
    expect(isChanged(0, null)).toBe(true);
    expect(isChanged(0, false)).toBe(true);
    expect(isChanged(1, true)).toBe(true);
    expect(isChanged(0, "0")).toBe(true);
    expect(isChanged("", 0)).toBe(true);
    expect(isChanged(false, 0)).toBe(true);
    expect(isChanged("1", 1)).toBe(true);
    expect(isChanged(true, 1)).toBe(true);
  });
});

describe("isChanged: numbers compare numerically only when BOTH sides are numbers", () => {
  it("compares two numbers by value", () => {
    expect(isChanged(1000, 1000)).toBe(false);
    expect(isChanged(1000, 1200)).toBe(true);
    // -0 and 0 are the same number; NaN is never equal to anything, itself
    // included, so it always reads as a change rather than as a silent
    // no-op that would swallow the write.
    expect(isChanged(0, -0)).toBe(false);
    expect(isChanged(Number.NaN, Number.NaN)).toBe(true);
  });

  it("does not coerce a non-number counterpart onto a number (review N9)", () => {
    // `Number([])`, `Number([7])`, `Number(false)` and `Number("")` are all
    // finite, so the old either-side guard read every one of these as
    // unchanged.
    expect(isChanged([], 0)).toBe(true);
    expect(isChanged(0, [])).toBe(true);
    expect(isChanged([7], 7)).toBe(true);
    expect(isChanged(7, [7])).toBe(true);
    expect(isChanged({}, 0)).toBe(true);
  });
});

describe("isChanged: jsonb compares structurally", () => {
  it("ignores key ORDER and object identity", () => {
    expect(isChanged({ materialCents: 500, laborCents: 250 }, { laborCents: 250, materialCents: 500 })).toBe(false);
    expect(isChanged({ a: { b: [1, 2] } }, { a: { b: [1, 2] } })).toBe(false);
    expect(isChanged([1, 2, 3], [1, 2, 3])).toBe(false);
    expect(isChanged({}, {})).toBe(false);
  });

  it("treats a differing value, value TYPE, key set or array order as a change", () => {
    expect(isChanged({ c: 1 }, { c: "1" })).toBe(true); // same JSON text, different type
    expect(isChanged({ c: 1 }, { c: 2 })).toBe(true);
    expect(isChanged({ c: 1 }, { c: 1, d: 2 })).toBe(true);
    expect(isChanged({ c: 1, d: 2 }, { c: 1 })).toBe(true);
    expect(isChanged({ c: 1 }, { d: 1 })).toBe(true);
    expect(isChanged([1, 2], [2, 1])).toBe(true);
    expect(isChanged([1, 2], [1, 2, 3])).toBe(true);
    expect(isChanged({ a: { b: 1 } }, { a: { b: 2 } })).toBe(true);
    // An object and an array are never structurally equal, even when the
    // array is empty and the object has no keys.
    expect(isChanged({}, [])).toBe(true);
    expect(isChanged([], {})).toBe(true);
    // `typeof null === "object"` — the object branch must not treat a
    // cleared jsonb column as "equal to whatever was there".
    expect(isChanged({ c: 1 }, null)).toBe(true);
  });
});

describe("isChanged: narrows the patched value for the caller", () => {
  it("lets `changes.x = patch.x` type-check past `undefined`", () => {
    const existing: { name: string } = { name: "Old" };
    const patch: { name?: string } = { name: "New" };
    const changes: { name?: string } = {};
    if (isChanged(existing.name, patch.name)) {
      // Compiles only because the predicate narrows `string | undefined`.
      const narrowed: string = patch.name;
      changes.name = narrowed;
    }
    expect(changes).toEqual({ name: "New" });
  });
});
