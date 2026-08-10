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

/** The fixed carbon ink printed on canary and pink bands — those two copies keep their paper color in both modes, so the text on them is a literal, not a token. */
const BAND_INK = "#23211C";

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
    { what: "band ink on canary copy", fg: BAND_INK, bg: t("canary"), min: 4.5 },
    { what: "band ink on pink copy", fg: BAND_INK, bg: t("pink"), min: 4.5 },
  );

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

  it("parses real values out of the shipped stylesheet, so a re-skin moves these numbers", () => {
    expect(Object.keys(LIGHT).length).toBeGreaterThan(10);
    // The dark block must genuinely override, not inherit — an empty dark
    // palette would otherwise pass every assertion above by accident.
    const overridden = Object.keys(DARK).filter((name) => DARK[name] !== LIGHT[name]);
    expect(overridden).toEqual(expect.arrayContaining(["ground", "ink", "pencil", "stamp", "stamp-ink"]));
  });
});
