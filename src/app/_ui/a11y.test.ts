import ts from "typescript";
import { describe, expect, it } from "vitest";
import { isVitestFile, walkRepository, type ParsedSource } from "@/test/source-census";

/**
 * T107 — THE TWO MARKUP RULES THAT ARE CHEAP TO BREAK AND INVISIBLE ONCE BROKEN.
 *
 * `contrast.test.ts` measures colour and nothing measures structure, so both
 * of the accessibility defects this group inherited were structural and both
 * had shipped green: a panel that opened at `<h4>` under an `<h2>`, and a
 * field hint that was a paragraph beside a control rather than the control's
 * description. Neither is visible on the screen. Both are the whole experience
 * of the page for somebody navigating it by heading or hearing it read out.
 *
 * So they are asked of the source, by the compiler, the way every other guard
 * in this repository asks its question — `src/test/source-census.ts` parses,
 * this file walks the JSX.
 *
 * WHAT THIS PROVES, AND WHAT IT DOES NOT. It is a PER-FILE rule. It cannot see
 * that `<WhyPanel>` is rendered inside a `<TicketFrame>` two files away, and
 * nothing here would notice a component opening at `<h3>` that happens to be
 * dropped inside another `<h3>`. What it does catch is the shape both real
 * defects took: a file whose own headings skip a level, and a file that opens
 * deeper than any block in this system can nest. A rendered-outline check
 * needs the pages executed against a database, which is the screenshot pass
 * `docs/known-limitations.md` 9.1 still owes; this is the part that can be
 * done from the tree, and it goes red on the pre-fix code.
 */

/**
 * What each JSX element contributes to the heading outline.
 *
 * The primitives are here because they are how this product draws a heading —
 * `TicketBlock`/`TicketFrame` render their `title` into an `<h2>` or, with
 * `headingLevel={3}`, an `<h3>`; `Masthead` is the page's one `<h1>`; `Tape`
 * and `MeasurementPlate` open at `<h2>`. A rule that read only literal `<hN>`
 * tags would be blind to almost every heading in the app.
 *
 * `Notice`'s `heading` prop is deliberately absent: it renders a `<p>`, not a
 * heading, and that is correct — a notice is an aside, not a section.
 */
function headingLevelOf(tagName: string, attributes: ts.JsxAttributes): number | null {
  const literal = /^h([1-6])$/.exec(tagName);
  if (literal) return Number(literal[1]);

  if (tagName === "Masthead") return 1;
  if (tagName === "Tape" || tagName === "MeasurementPlate") return 2;
  if (tagName === "TicketBlock" || tagName === "TicketFrame") {
    if (!attributeNamed(attributes, "title")) return null;
    const declared = attributeNamed(attributes, "headingLevel");
    if (!declared) return 2;
    const initializer = declared.initializer;
    if (initializer && ts.isJsxExpression(initializer) && initializer.expression && ts.isNumericLiteral(initializer.expression)) {
      return Number(initializer.expression.text);
    }
    // A computed heading level is not decidable here; treat it as both, which
    // is the safe direction — it can only widen the run, never narrow it.
    return null;
  }
  return null;
}

function attributeNamed(attributes: ts.JsxAttributes, name: string): ts.JsxAttribute | null {
  for (const property of attributes.properties) {
    if (ts.isJsxAttribute(property) && property.name.getText() === name) return property;
  }
  return null;
}

interface Element {
  readonly tag: string;
  readonly attributes: ts.JsxAttributes;
  readonly line: number;
}

function elementsIn(parsed: ParsedSource): Element[] {
  const found: Element[] = [];
  const visit = (node: ts.Node): void => {
    if (ts.isJsxOpeningElement(node) || ts.isJsxSelfClosingElement(node)) {
      found.push({
        tag: node.tagName.getText(),
        attributes: node.attributes,
        line: parsed.file.getLineAndCharacterOfPosition(node.getStart()).line + 1,
      });
    }
    ts.forEachChild(node, visit);
  };
  visit(parsed.file);
  return found;
}

/** Every shipped `.tsx` under `src/app` — the markup this product renders, tests excluded. */
const SURFACES = walkRepository().filter(
  (parsed) => parsed.label.startsWith("src/app/") && parsed.label.endsWith(".tsx") && !isVitestFile(parsed.label),
);

describe("every rendered surface", () => {
  it("is a real walk, not an empty one", () => {
    // The floor exists because both rules below pass vacuously over zero
    // files, which is how a walk that silently stops matching becomes a green
    // suite proving nothing.
    expect(SURFACES.length).toBeGreaterThanOrEqual(40);
    expect(SURFACES.map((parsed) => parsed.label)).toEqual(
      expect.arrayContaining([
        "src/app/_ui/ticket.tsx",
        "src/app/(office)/bids/[id]/page.tsx",
        "src/app/(office)/estimates/[id]/line-detail.tsx",
        "src/app/(office)/opportunities/page.tsx",
        "src/app/(office)/settings/compliance/page.tsx",
      ]),
    );
  });

  /**
   * A file's own headings must form an unbroken run, and must not open deeper
   * than `<h3>`.
   *
   * The second half is the one that catches a component: nothing in this
   * system nests a block inside a block inside a block, so the deepest level a
   * component can legitimately assume above it is the `<h2>` of the ticket
   * block it is drawn in — which makes `<h3>` its floor. `WhyPanel` opened at
   * `<h4>` and read, in a heading list, as a subsection of a section nobody
   * had drawn.
   */
  for (const parsed of SURFACES) {
    const levels = [
      ...new Set(
        elementsIn(parsed)
          .map((element) => headingLevelOf(element.tag, element.attributes))
          .filter((level): level is number => level !== null),
      ),
    ].sort((a, b) => a - b);
    if (levels.length === 0) continue;

    it(`${parsed.label} steps through its heading levels without skipping one`, () => {
      const contiguous = Array.from({ length: levels[levels.length - 1] - levels[0] + 1 }, (_, i) => levels[0] + i);
      expect(levels, `${parsed.label} emits h${levels.join(", h")} — a heading list would show a gap`).toEqual(
        contiguous,
      );
      expect(
        levels[0],
        `${parsed.label} opens at h${levels[0]}; a component is drawn inside a block whose label strip is an h2, so h3 is the deepest any file may start at`,
      ).toBeLessThanOrEqual(3);
    });
  }
});

/**
 * A `<Field>`'s hint is rendered OUTSIDE the `<label>` on purpose — text
 * inside a wrapping label becomes part of the control's accessible name, which
 * is how a helpful hint turns into an unreadable one. The cost of that
 * decision is that the hint is then associated with nothing at all unless
 * somebody points the control at it, and the primitive has carried a `hintId`
 * for exactly that since feature 001.
 *
 * Nineteen of the twenty-seven hints in this app did not use it: a screen
 * reader read "Bids due, edit text" and never "the date AND time — commercial
 * bids are due at 2pm". So the association is now a rule rather than a habit.
 * Every hint is a condition worth hearing; if one ever is not, the answer is
 * to delete it, not to leave it unattached.
 */
describe("every Field hint", () => {
  const hinted = SURFACES.flatMap((parsed) =>
    elementsIn(parsed)
      .filter((element) => element.tag === "Field" && attributeNamed(element.attributes, "hint") !== null)
      .map((element) => ({ parsed, element })),
  );

  it("is a real walk, not an empty one", () => {
    expect(hinted.length).toBeGreaterThanOrEqual(20);
  });

  for (const { parsed, element } of hinted) {
    it(`is described to the control it constrains — ${parsed.label}:${element.line}`, () => {
      const hintId = attributeNamed(element.attributes, "hintId");
      expect(
        hintId,
        `${parsed.label}:${element.line} renders a Field hint with no hintId, so nothing can point at it`,
      ).not.toBeNull();

      // The id expression as WRITTEN — a literal, or the template the row's
      // own key builds. Comparing source text is enough and is exact: both
      // sides come out of the same parse, so a typo on either is a mismatch.
      const written = hintId?.initializer?.getText() ?? "";
      const inner = written.startsWith("{") ? written.slice(1, -1) : written;
      const described = elementsIn(parsed)
        .map((candidate) => attributeNamed(candidate.attributes, "aria-describedby")?.initializer?.getText() ?? "")
        .filter((text) => text.length > 0);
      expect(
        described.some((text) => text.includes(inner)),
        `${parsed.label}:${element.line} declares hintId ${written} and no control in the file has aria-describedby pointing at it`,
      ).toBe(true);
    });
  }
});
