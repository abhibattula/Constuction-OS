import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

/**
 * Polish audit C9 (item 4) and I16, made structural.
 *
 * Dark mode shipped active but unvalidated: `text-white` on the old accent
 * measured 3.68:1, error copy on the near-black ground measured 3.06:1, and
 * the single `--muted` token doing double duty as both surface fill and
 * control border gave every input a 1.10:1 boundary. Those were not defects of
 * the old palette in particular — they were defects of nobody checking, and a
 * re-skin can reintroduce them in one commit.
 *
 * So this test reads the SHIPPED tokens out of `globals.css` and measures
 * them. It fails if any pairing this product actually renders drops below its
 * WCAG floor in EITHER mode:
 *   - 4.5:1 for body text and for text on a filled control (SC 1.4.3)
 *   - 3:1  for control boundaries (SC 1.4.11)
 *
 * It parses the real stylesheet rather than a copy of the values, so changing
 * a hex in `globals.css` is what makes it go red.
 *
 * Review P-2 closed the one hole in that claim: the two copy bands were
 * measured against a hard-coded literal and against nothing else, so the suite
 * stayed 55/55 green while three shipped children rendered 1.25:1, 1.38:1 and
 * 2.04:1 on them in dark mode. The bands now measure real tokens, and two
 * further cases below assert the two invariants that make a single measurement
 * per band sufficient.
 */

const CSS_PATH = fileURLToPath(new URL("../globals.css", import.meta.url));
const css = readFileSync(CSS_PATH, "utf8");

/** Grab the balanced `{ … }` body that follows the first match of `opener`. */
function blockAfter(source: string, opener: RegExp, fromIndex = 0): string {
  const slice = source.slice(fromIndex);
  const match = opener.exec(slice);
  if (!match) throw new Error(`contrast test could not find ${opener} in globals.css`);
  const start = fromIndex + match.index + match[0].length;
  let depth = 1;
  for (let i = start; i < source.length; i += 1) {
    if (source[i] === "{") depth += 1;
    else if (source[i] === "}") {
      depth -= 1;
      if (depth === 0) return source.slice(start, i);
    }
  }
  throw new Error("contrast test hit an unbalanced block in globals.css");
}

function customProperties(block: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [, name, value] of block.matchAll(/--([a-z-]+):\s*(#[0-9a-fA-F]{3,8})\s*;/g)) {
    out[name] = value;
  }
  return out;
}

const lightBlock = blockAfter(css, /:root\s*\{/);
const darkMediaIndex = css.indexOf("@media (prefers-color-scheme: dark)");
const darkBlock = blockAfter(css, /:root:not\(\[data-theme="light"\]\)\s*\{/, darkMediaIndex);

const LIGHT = customProperties(lightBlock);
const DARK = { ...LIGHT, ...customProperties(darkBlock) };

function channel(value: number): number {
  const c = value / 255;
  return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
}

function luminance(hex: string): number {
  const raw = hex.replace("#", "");
  const full = raw.length === 3 ? raw.split("").map((c) => c + c).join("") : raw;
  const r = Number.parseInt(full.slice(0, 2), 16);
  const g = Number.parseInt(full.slice(2, 4), 16);
  const b = Number.parseInt(full.slice(4, 6), 16);
  return 0.2126 * channel(r) + 0.7152 * channel(g) + 0.0722 * channel(b);
}

function contrast(a: string, b: string): number {
  const la = luminance(a);
  const lb = luminance(b);
  const [hi, lo] = la > lb ? [la, lb] : [lb, la];
  return (hi + 0.05) / (lo + 0.05);
}

/**
 * The two copy bands are PAPER: `--canary` and `--pink` are byte-identical in
 * the light and dark blocks by design, because a canary sheet is canary under
 * a work light too. Everything printed on them therefore has to be pinned to
 * an ink that does not theme-swap either — `--band-ink` / `--band-stamp`.
 *
 * This used to be a hard-coded `"#23211C"` literal here and a `text-[#23211C]`
 * literal in the markup, which meant the suite measured a value that was not a
 * shipped token and measured NOTHING ELSE against those two bands. Three
 * children set their own colour through the theme-swapped tokens instead, and
 * the suite was 55/55 green while `--ink` on `--canary` rendered at 1.25:1 in
 * dark on the homeowner's deposit page (review P-1/P-2). Both are real tokens
 * now, and `bandPairings()` below measures every ink against both bands.
 */
const BAND_TEXTS = ["band-ink", "band-stamp"] as const;
const BANDS = ["canary", "pink"] as const;
/** The inks that theme-swap. None of them may ever be printed on a copy band; the `is unreadable on` cases below are what says so, in numbers. */
const SWAPPING_TEXTS = ["ink", "ink-soft", "pencil", "stamp-text"] as const;

interface Pairing {
  what: string;
  fg: string;
  bg: string;
  min: number;
}

/** Every foreground/background pairing this product actually renders. */
function pairings(tokens: Record<string, string>): Pairing[] {
  const t = (name: string): string => {
    const value = tokens[name];
    if (!value) throw new Error(`globals.css is missing the --${name} token`);
    return value;
  };

  const grounds = ["ground", "ground-raised", "ground-sunk"];
  const texts = ["ink", "ink-soft", "pencil", "stamp-text"];

  const list: Pairing[] = [];

  // Body text on every sheet the product prints on.
  for (const ground of grounds) {
    for (const text of texts) {
      list.push({ what: `${text} on ${ground}`, fg: t(text), bg: t(ground), min: 4.5 });
    }
  }

  // Text on the copy washes and the red-stamped block.
  list.push(
    { what: "ink on canary-wash", fg: t("ink"), bg: t("canary-wash"), min: 4.5 },
    { what: "ink-soft on canary-wash", fg: t("ink-soft"), bg: t("canary-wash"), min: 4.5 },
    { what: "ink on pink-wash", fg: t("ink"), bg: t("pink-wash"), min: 4.5 },
    { what: "ink-soft on pink-wash", fg: t("ink-soft"), bg: t("pink-wash"), min: 4.5 },
    { what: "ink on stamp-wash", fg: t("ink"), bg: t("stamp-wash"), min: 4.5 },
    { what: "stamp-text on stamp-wash", fg: t("stamp-text"), bg: t("stamp-wash"), min: 4.5 },
  );

  // Filled controls and label strips: the `--stamp-ink` token is exactly the
  // `--accent-foreground` C9 asked for — the primary CTA is never `text-white`
  // on an accent again.
  list.push(
    { what: "stamp-ink on stamp (primary action)", fg: t("stamp-ink"), bg: t("stamp"), min: 4.5 },
    { what: "ground on ink (inked label strip / active nav)", fg: t("ground"), bg: t("ink"), min: 4.5 },
  );

  // The copy bands. Every ink the bands are allowed to carry, on both papers:
  // the letterhead heading, the PAID stamp, the SIGNED/PROPOSAL stamp, the
  // "Payment schedule"/"Terms"/"Sign your proposal" strips, the office's pink
  // Activity strip and its cross-reference link, and every canary/pink Chip.
  for (const band of BANDS) {
    for (const text of BAND_TEXTS) {
      list.push({ what: `${text} on ${band} copy`, fg: t(text), bg: t(band), min: 4.5 });
    }
  }

  // Control boundaries — WCAG 2.2 SC 1.4.11 non-text contrast. This is the
  // token split I16 required: `--edge` draws control borders, `--rule` only
  // ever draws decorative dividers between rows.
  for (const ground of grounds) {
    list.push({ what: `edge boundary on ${ground}`, fg: t("edge"), bg: t(ground), min: 3 });
  }
  list.push(
    { what: "stamp button border on ground", fg: t("stamp"), bg: t("ground"), min: 3 },
    { what: "pencil dashed boundary on ground", fg: t("pencil"), bg: t("ground"), min: 3 },
  );

  return list;
}

describe("The Counter Ticket palette holds WCAG AA in both modes", () => {
  for (const [mode, tokens] of [
    ["light (ticket stock)", LIGHT],
    ["dark (the carbon sheet)", DARK],
  ] as const) {
    describe(mode, () => {
      for (const pairing of pairings(tokens)) {
        it(`${pairing.what} is at least ${pairing.min}:1`, () => {
          const ratio = contrast(pairing.fg, pairing.bg);
          expect(
            Number(ratio.toFixed(2)),
            `${pairing.what}: ${pairing.fg} on ${pairing.bg} measured ${ratio.toFixed(2)}:1`,
          ).toBeGreaterThanOrEqual(pairing.min);
        });
      }
    });
  }

  /**
   * The coverage hole that let P-1 ship (P-2). The band assertions above are
   * measured ONCE per mode against tokens that are supposed to be identical in
   * both — so they only cover dark mode as long as that stays true. This is
   * what makes it stay true: theme-swap a copy band or its ink and the
   * measurement above stops meaning what it says, so fail here first, by name.
   */
  it("the copy bands and their inks are paper — identical in both modes", () => {
    for (const name of [...BANDS, ...BAND_TEXTS]) {
      expect(DARK[name], `--${name} is overridden in the dark block; a copy band and its ink must not theme-swap`).toBe(
        LIGHT[name],
      );
    }
  });

  /**
   * The other half of the hole: nothing stopped a child on a band from setting
   * its own colour through a token that DOES theme-swap. Three did, and this is
   * the arithmetic that says why none may — every swapping ink is illegible on
   * both papers under the dark palette, by a wide margin. If a future palette
   * ever makes one of these legible, this goes red: measure it, add it to
   * `BAND_TEXTS`, and delete its line here.
   */
  for (const band of BANDS) {
    for (const text of SWAPPING_TEXTS) {
      it(`${text} is unreadable on ${band} in dark, so it is never printed on one`, () => {
        const ratio = contrast(DARK[text], DARK[band]);
        expect(
          Number(ratio.toFixed(2)),
          `${text} on ${band}: ${DARK[text]} on ${DARK[band]} measured ${ratio.toFixed(2)}:1 in dark — if this now clears 4.5:1 the band-ink rule can be relaxed for it`,
        ).toBeLessThan(4.5);
      });
    }
  }

  it("parses real values out of the shipped stylesheet, so a re-skin moves these numbers", () => {
    expect(Object.keys(LIGHT).length).toBeGreaterThan(10);
    // The dark block must genuinely override, not inherit — an empty dark
    // palette would otherwise pass every assertion above by accident.
    const overridden = Object.keys(DARK).filter((name) => DARK[name] !== LIGHT[name]);
    expect(overridden).toEqual(expect.arrayContaining(["ground", "ink", "pencil", "stamp", "stamp-ink"]));
  });
});
