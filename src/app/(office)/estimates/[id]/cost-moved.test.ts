/**
 * T043a / T043b — THE SEAM BETWEEN A MOVEMENT THE DOMAIN COMPUTED AND A
 * SENTENCE ON A SCREEN.
 *
 * `LineMutationResult.unitCostChange` exists for one reason: a quantity edit
 * re-reads the catalog, so it can pick up a price that moved underneath the
 * estimator. Group D measured that at $462.00 and +26.7% on a single line,
 * arriving on an act the estimator understood as "change a quantity". Two
 * rounds of domain work were spent making the movement available — and it was
 * returned by two paths and rendered by none.
 *
 * A server action ends in `redirect(...)`, which discards a return value, so
 * the movement travels in the query string. That crossing is where it gets
 * dropped: `editLine` computed it and threw it away until review R-2 caught
 * it. These cases pin both directions of the crossing.
 */
import { describe, expect, it } from "vitest";
import { costMovedSearch, parseMovedCents } from "./cost-moved-notice";

describe("carrying a unit-cost movement to the screen (T043a, T043b)", () => {
  it("emits nothing at all when nothing moved", () => {
    // The ordinary case, and it must stay clean: a plain redirect, no query
    // string, no notice on the next render.
    expect(costMovedSearch("line-1", undefined)).toBe("");
  });

  it("round-trips the exact cents both ways", () => {
    // Group D's own figures: a $75.00 line whose catalog row moved to $95.00.
    const search = costMovedSearch("line-1", { fromCents: 7500, toCents: 9500 });
    const params = new URLSearchParams(search);

    expect(params.get("costMovedLineId")).toBe("line-1");
    expect(parseMovedCents(params.get("costMovedFrom") ?? undefined)).toBe(7500);
    expect(parseMovedCents(params.get("costMovedTo") ?? undefined)).toBe(9500);
  });

  it("carries a movement DOWNWARD too, and a movement to zero", () => {
    // A discount is as much of a surprise as a rise, and a catalog row that
    // dropped to nothing is the shape a `0` guard would silently swallow.
    const down = new URLSearchParams(costMovedSearch("l", { fromCents: 9500, toCents: 7500 }));
    expect(parseMovedCents(down.get("costMovedTo") ?? undefined)).toBe(7500);

    const toZero = new URLSearchParams(costMovedSearch("l", { fromCents: 9500, toCents: 0 }));
    expect(parseMovedCents(toZero.get("costMovedTo") ?? undefined)).toBe(0);
  });

  it("escapes a line id that would otherwise break the query string", () => {
    const search = costMovedSearch("a&b=c d", { fromCents: 1, toCents: 2 });
    expect(new URLSearchParams(search).get("costMovedLineId")).toBe("a&b=c d");
    expect(parseMovedCents(new URLSearchParams(search).get("costMovedFrom") ?? undefined)).toBe(1);
  });

  it("refuses anything that is not a whole number of non-negative cents", () => {
    // A query string is user input. Without this, `?costMovedFrom=oops` prints
    // "$NaN" on an estimate, and a hand-edited URL puts arbitrary figures
    // beside a real line's name.
    expect(parseMovedCents(undefined)).toBeNull();
    expect(parseMovedCents("")).toBeNull();
    expect(parseMovedCents("oops")).toBeNull();
    expect(parseMovedCents("12.5")).toBeNull();
    expect(parseMovedCents("-100")).toBeNull();
    expect(parseMovedCents("Infinity")).toBeNull();
    expect(parseMovedCents("0")).toBe(0);
    expect(parseMovedCents("123456789")).toBe(123_456_789);
  });
});
