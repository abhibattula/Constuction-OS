import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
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
 * THREE HOLES HAVE BEEN CLOSED HERE, each the same shape one level up, and the
 * third is why nothing below names a pairing any more:
 *
 *   P-2   The two copy bands were measured against a hard-coded literal and
 *         against nothing else, so the suite stayed 55/55 green while three
 *         shipped children rendered 1.25:1, 1.38:1 and 2.04:1 on them in dark.
 *   K     The WASHES were enumerated, so six of their twelve text pairings
 *         were measured and none of the nine boundary pairings was. Replacing
 *         the list with a cross product found `--edge` at 2.81:1 on
 *         `--canary-wash` in dark on its first run.
 *   K-fix That cross product crossed BOUNDARIES with SHEETS, and SHEETS was
 *         still a hand-written array with no copy band in it. So no boundary
 *         was ever measured on a band, and the product draws one there in
 *         eleven places: `--edge` at 2.62:1 on canary and 2.36:1 on pink in
 *         light, and `--ink` at 1.25:1 on canary in dark on the homeowner's
 *         signing panel. The GROUND dimension is derived now too — sheets from
 *         the token names in the stylesheet, papers and every mark drawn on
 *         one from the shipped markup.
 */

const CSS_PATH = fileURLToPath(new URL("../globals.css", import.meta.url));
const css = readFileSync(CSS_PATH, "utf8");
const APP_DIR = fileURLToPath(new URL("..", import.meta.url));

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

/**
 * The third shipped palette (review K, L3). `@media print` re-cuts eight
 * tokens, the bid document's only delivery path is that stylesheet, and until
 * now nothing in this file had ever looked at it — the same disease as the
 * unmeasured washes, one block further down. Everything it does not override
 * falls through to `:root`, so the light values are the base.
 */
const printMediaIndex = css.indexOf("@media print");
const printBlock = blockAfter(css, /:root[^{]*\{/, printMediaIndex);
const PRINT = { ...LIGHT, ...customProperties(printBlock) };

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

// ─── The markup, read as data ────────────────────────────────────────────────

/**
 * Every shipped surface under `src/app` — the same walk `a11y.test.ts` does,
 * and for the same reason: a rule about what the product draws has to read
 * what the product draws, or it is a rule about what somebody remembered.
 */
function shippedSurfaces(dir: string, out: string[] = []): string[] {
  for (const entry of readdirSync(dir)) {
    const path = join(dir, entry);
    if (statSync(path).isDirectory()) shippedSurfaces(path, out);
    else if (entry.endsWith(".tsx") && !entry.includes(".test.")) out.push(path);
  }
  return out;
}

const SURFACES = shippedSurfaces(APP_DIR);

/** A Tailwind utility names a token only if `globals.css` defines that token. */
function tokenAfter(prefix: string, utility: string): string | null {
  if (!utility.startsWith(prefix)) return null;
  const name = utility.slice(prefix.length);
  return LIGHT[name] ? name : null;
}

interface DrawnMark {
  /** The fill the mark is drawn against. */
  fill: string;
  /** The token the mark is drawn in. */
  mark: string;
  kind: "text" | "boundary";
  where: string;
}

/**
 * Every `bg-*` + `text-*` / `border-*` pair the shipped markup writes into one
 * class list. A class list that sets a fill and a mark together is the product
 * SAYING which ink goes on which paper, and that statement is what gets
 * measured — so there is no list of pairings, and no cross product wide enough
 * to assert combinations nobody draws.
 *
 * `.prettierrc` sets `singleQuote: false`, so a class list is always a
 * double-quoted string or a template literal, whose static chunks carry the
 * classes either way.
 */
function drawnMarks(): { marks: DrawnMark[]; fills: Map<string, Set<string>>; classLists: number } {
  const marks: DrawnMark[] = [];
  const fills = new Map<string, Set<string>>();
  let classLists = 0;
  for (const file of SURFACES) {
    const source = readFileSync(file, "utf8");
    const label = file.slice(APP_DIR.length).replace(/\\/g, "/");
    for (const [, quoted, templated] of source.matchAll(/"([^"\n]*)"|`([^`]*)`/g)) {
      const list = quoted ?? templated ?? "";
      const utilities = list.split(/\s+/);
      const inFill = utilities.map((u) => tokenAfter("bg-", u)).filter((t): t is string => t !== null);
      if (inFill.length === 0) continue;
      classLists += 1;
      for (const fill of inFill) {
        if (!fills.has(fill)) fills.set(fill, new Set());
        fills.get(fill)!.add(label);
        for (const utility of utilities) {
          const text = tokenAfter("text-", utility);
          if (text) marks.push({ fill, mark: text, kind: "text", where: label });
          const border = tokenAfter("border-", utility);
          if (border) marks.push({ fill, mark: border, kind: "boundary", where: label });
        }
      }
    }
  }
  return { marks, fills, classLists };
}

const { marks: DRAWN, fills: DRAWN_FILLS, classLists: CLASS_LISTS } = drawnMarks();

// ─── The derived dimensions ──────────────────────────────────────────────────

/**
 * SHEETS — every ground a block body, a page or a notice can take, derived
 * from the token NAMES in the shipped stylesheet: `--ground`, anything
 * `--ground-*`, and every `--*-wash`. This used to be a six-name array
 * described as "`BODY_TONE` read as data", which it was not: a whole new
 * `--ground-deep` wired through `Copy`, `HEAD_TONE` and `BODY_TONE` compiled
 * clean and was measured by nothing. The stylesheet decides now, so a sheet
 * exists in this matrix the moment it exists in the palette.
 */
const SHEETS = Object.keys(LIGHT)
  .filter((name) => name === "ground" || name.startsWith("ground-") || name.endsWith("-wash"))
  .sort();

/**
 * PAPERS — the fills the markup draws that are byte-identical in the light and
 * dark blocks. Canary and pink are PAPER: a canary sheet is canary under a
 * work light too, so they do not theme-swap, and anything drawn on one must be
 * pinned as well. This used to be a two-name array; it is the definition of
 * the thing now, read off the stylesheet, so a third pinned fill joins the
 * rule the day it is drawn rather than the day somebody remembers.
 */
const PAPERS = [...DRAWN_FILLS.keys()].filter((name) => LIGHT[name] === DARK[name]).sort();

/**
 * INVERTED — a fill that is neither sheet nor paper: a strip that turns the
 * palette over and prints its own ink on itself (`bg-ink text-ground`,
 * `bg-stamp text-stamp-ink`). Nothing is crossed with these, because a child
 * of one does not inherit the page's inks; what is measured is exactly the ink
 * and the boundary the same class list declares.
 */
const INVERTED = [...DRAWN_FILLS.keys()].filter((n) => !SHEETS.includes(n) && !PAPERS.includes(n)).sort();

/**
 * A fill with nothing drawn on it at all. `bg-rule` is the ruled-hairline
 * idiom — a `grid gap-px` whose one-pixel gutters show through as the printed
 * rule — not a surface. It is the one fill the matrix does not measure, and
 * the case below asserts the reason rather than granting the exemption: pad
 * that element or put a border on it and it is a ground, and this goes red.
 */
const HAIRLINE_FILLS = ["rule"] as const;

/** Every ink a child of a SHEET may set. An ink that re-resolves with the theme belongs on a sheet and never on paper. */
const TEXTS = ["ink", "ink-soft", "pencil", "stamp-text"] as const;

/**
 * Every token that draws a control's border: `--edge` for a field, a button or
 * a ticket, `--stamp` for the primary button and an invalid field, `--pencil`
 * for the dashed outline of a disabled control or an unfilled blank. `--rule`
 * is deliberately absent — it draws the hairline between two rows, which SC
 * 1.4.11 does not govern, and the whole point of the I16 token split was to
 * stop one token doing both jobs.
 */
const BOUNDARIES = ["edge", "stamp", "pencil"] as const;

/** The inks pinned for print on paper. */
const BAND_TEXTS = ["band-ink", "band-stamp"] as const;

/** The inks that theme-swap. None of them may ever be printed on paper; the `is unreadable on` cases below are what says so, in numbers. */
const SWAPPING_TEXTS = ["ink", "ink-soft", "pencil", "stamp-text"] as const;

const FLOOR = { text: 4.5, boundary: 3 } as const;

const MODES = [
  ["light (ticket stock)", LIGHT],
  ["dark (the carbon sheet)", DARK],
  ["print (the ticket on paper)", PRINT],
] as const;

describe("The Counter Ticket palette holds WCAG AA in both modes", () => {
  for (const [label, tokens] of MODES) {
    describe(label, () => {
      const assert = (what: string, fg: string, bg: string, min: number): void => {
        it(`${what} is at least ${min}:1`, () => {
          const a = tokens[fg];
          const b = tokens[bg];
          expect(a, `globals.css is missing the --${fg} token`).toBeDefined();
          expect(b, `globals.css is missing the --${bg} token`).toBeDefined();
          const ratio = contrast(a!, b!);
          expect(
            Number(ratio.toFixed(2)),
            `${what}: ${a} on ${b} measured ${ratio.toFixed(2)}:1`,
          ).toBeGreaterThanOrEqual(min);
        });
      };

      // Body copy on every sheet, and every control boundary on every sheet.
      // A child of a sheet inherits the page's inks and may set any of them,
      // so this one is genuinely a cross product: it measures what the system
      // CAN render, not what somebody wrote down.
      for (const sheet of SHEETS) {
        for (const text of TEXTS) assert(`${text} on ${sheet}`, text, sheet, FLOOR.text);
        for (const boundary of BOUNDARIES) {
          assert(`${boundary} boundary on ${sheet}`, boundary, sheet, FLOOR.boundary);
        }
      }

      // The copy bands. Every ink the bands are allowed to carry, on both
      // papers: the letterhead heading, the PAID stamp, the SIGNED/PROPOSAL
      // stamp, the "Payment schedule"/"Terms"/"Sign your proposal" strips, the
      // office's pink Activity strip and its cross-reference link, and every
      // canary/pink Chip.
      for (const paper of PAPERS) {
        for (const text of BAND_TEXTS) assert(`${text} on ${paper} copy`, text, paper, FLOOR.text);
      }

      // EVERY MARK THE MARKUP ACTUALLY DRAWS ON PAPER OR ON AN INVERTED STRIP.
      // Neither is a surface a child inherits an ink from, so there is nothing
      // to cross: the class list that sets the fill also names the mark, and
      // that statement is what gets measured. This is the case that measures
      // `--edge` on `--canary` — eleven sites, 2.62:1 in light before the
      // token was pinned — and it grows by itself when somebody draws
      // something new on a band.
      const declared = new Map<string, DrawnMark & { sites: Set<string> }>();
      for (const drawn of DRAWN) {
        if (!PAPERS.includes(drawn.fill) && !INVERTED.includes(drawn.fill)) continue;
        // A mark in its fill's own colour is not a boundary or an ink at all;
        // it is the fill, one pixel wider. `bg-stamp border-stamp` is the
        // stamped strip's own edge, and the boundary that matters there is the
        // one against the body below, measured as a sheet pairing.
        if (drawn.mark === drawn.fill) continue;
        const key = `${drawn.kind}|${drawn.mark}|${drawn.fill}`;
        if (!declared.has(key)) declared.set(key, { ...drawn, sites: new Set() });
        declared.get(key)!.sites.add(drawn.where);
      }
      for (const drawn of [...declared.values()].sort((a, b) => `${a.mark}${a.fill}`.localeCompare(`${b.mark}${b.fill}`))) {
        const verb = drawn.kind === "text" ? "printed on" : "boundary on";
        assert(
          `${drawn.mark} ${verb} ${drawn.fill}, drawn in ${drawn.sites.size} file(s)`,
          drawn.mark,
          drawn.fill,
          FLOOR[drawn.kind],
        );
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
  it("the copy bands and their inks are paper — identical in every mode", () => {
    for (const name of [...PAPERS, ...BAND_TEXTS]) {
      expect(DARK[name], `--${name} is overridden in the dark block; a copy band and its ink must not theme-swap`).toBe(
        LIGHT[name],
      );
      expect(PRINT[name], `--${name} is overridden in the print block; canary is canary on paper too`).toBe(
        LIGHT[name],
      );
    }
  });

  /**
   * THE RULE THE BANDS ALREADY HAD FOR INK, NOW STATED FOR EVERY MARK.
   *
   * Nothing stopped a child on a band from setting its own colour through a
   * token that DOES theme-swap. Three inks did, which is P-1; then a BORDER
   * did, and it stayed shipped for two more features because no boundary was
   * ever measured on a band. `--edge` was 2.62:1 on canary in light and 3.19:1
   * in dark — a relationship that moved while the paper under it did not — and
   * `--ink` was 1.25:1 on canary in dark on the homeowner's signing panel.
   *
   * So a mark drawn on paper must be pinned. Not "should be": this reads the
   * markup and names the file that broke it.
   */
  it("every mark the markup draws on paper is pinned, because the paper is not", () => {
    const offenders = DRAWN.filter(
      (drawn) =>
        PAPERS.includes(drawn.fill) &&
        drawn.mark !== drawn.fill &&
        (LIGHT[drawn.mark] !== DARK[drawn.mark] || LIGHT[drawn.mark] !== PRINT[drawn.mark]),
    ).map((drawn) => `${drawn.where}: ${drawn.kind} --${drawn.mark} on --${drawn.fill}`);
    expect(
      [...new Set(offenders)].sort(),
      "a token that re-resolves with the theme, printed on a band that does not, has no defined contrast at all",
    ).toEqual([]);
  });

  /**
   * The arithmetic that says WHY the rule above is a ban and not a preference:
   * every mark that theme-swaps is under its floor on at least one paper in at
   * least one mode, by a wide margin. If a future palette ever makes one of
   * these clear its floor in BOTH modes, this goes red — measure it, and let
   * it be drawn on a band.
   */
  for (const paper of ["canary", "pink"] as const) {
    for (const text of SWAPPING_TEXTS) {
      it(`${text} is unreadable on ${paper} in dark, so it is never printed on one`, () => {
        const ratio = contrast(DARK[text], DARK[paper]);
        expect(
          Number(ratio.toFixed(2)),
          `${text} on ${paper}: ${DARK[text]} on ${DARK[paper]} measured ${ratio.toFixed(2)}:1 in dark — if this now clears 4.5:1 the band-ink rule can be relaxed for it`,
        ).toBeLessThan(FLOOR.text);
      });
    }
    for (const boundary of BOUNDARIES) {
      if (LIGHT[boundary] === DARK[boundary]) continue; // pinned: it may be drawn on paper, and is measured above
      it(`the ${boundary} boundary cannot hold 3:1 on ${paper} in both modes, so it is never drawn on one`, () => {
        const worst = Math.min(contrast(LIGHT[boundary], LIGHT[paper]), contrast(DARK[boundary], DARK[paper]));
        expect(
          Number(worst.toFixed(2)),
          `--${boundary} on --${paper} measures ${worst.toFixed(2)}:1 at worst across the two modes — if it clears 3:1 in both, it may be drawn on a band`,
        ).toBeLessThan(FLOOR.boundary);
      });
    }
  }

  /**
   * THE CENSUS. A derived matrix is only as wide as its inputs, and nothing in
   * a green suite objects to an input getting narrower: emptying `BOUNDARIES`
   * deletes eighteen assertions per mode and every remaining case still
   * passes. Worse, a whole new FILL can be painted in the markup and measured
   * by nothing at all, which is exactly what happened to the copy bands.
   *
   * So every background the shipped markup paints must be one of the kinds
   * this file measures, and the walk that finds them must be finding them.
   */
  it("measures every background the shipped markup paints", () => {
    expect(SURFACES.length, "the surface walk found no .tsx files — the matrix is measuring nothing").toBeGreaterThan(
      60,
    );
    expect(CLASS_LISTS, "no class list with a fill token was found; the class-list reader is broken").toBeGreaterThan(
      60,
    );
    const unaccounted = [...DRAWN_FILLS.keys()].filter(
      (fill) =>
        !SHEETS.includes(fill) &&
        !PAPERS.includes(fill) &&
        !INVERTED.includes(fill) &&
        !(HAIRLINE_FILLS as readonly string[]).includes(fill),
    );
    expect(unaccounted, "a fill the product paints that this matrix measures nothing against").toEqual([]);
  });

  /**
   * The one fill that is not a ground, with its reason asserted rather than
   * assumed: `--rule` shows through the one-pixel gutters of a `grid gap-px`,
   * so nothing is printed on it. The day somebody pads that element or puts a
   * border on it, it is a ground and this says so.
   */
  for (const fill of HAIRLINE_FILLS) {
    it(`--${fill} is a hairline gutter, never a ground`, () => {
      const asGround = DRAWN.filter((drawn) => drawn.fill === fill).map(
        (drawn) => `${drawn.where}: ${drawn.kind} --${drawn.mark}`,
      );
      expect([...new Set(asGround)].sort(), `--${fill} is being used as a surface, not as a gutter`).toEqual([]);
      const gutters = SURFACES.flatMap((file) =>
        readFileSync(file, "utf8")
          .split(/\r?\n/)
          .filter((line) => line.includes(`bg-${fill}`))
          .map((line) => ({ file: file.slice(APP_DIR.length), line: line.trim() })),
      );
      expect(gutters.length, `nothing paints bg-${fill}; drop it from the hairline list`).toBeGreaterThan(0);
      for (const gutter of gutters) {
        expect(gutter.line, `${gutter.file} paints bg-${fill} without gap-px, so it is a surface`).toContain("gap-px");
      }
    });
  }

  /**
   * The sets the matrix is derived FROM are themselves checked. Three of them
   * are derived from the stylesheet and the markup now, so what this asserts
   * is that the derivation produced something: an empty SHEETS or an empty
   * PAPERS is a silently narrower matrix, which is the defect this whole file
   * exists to prevent, one level up.
   */
  it("is derived from non-empty sets of real tokens", () => {
    for (const [name, set] of [
      ["SHEETS", SHEETS],
      ["PAPERS", PAPERS],
      ["TEXTS", [...TEXTS]],
      ["BOUNDARIES", [...BOUNDARIES]],
      ["BAND_TEXTS", [...BAND_TEXTS]],
    ] as const) {
      expect(set.length, `${name} is empty, so its whole dimension of the matrix is unmeasured`).toBeGreaterThan(0);
      for (const token of set) {
        expect(LIGHT[token], `${name} names --${token}, which globals.css does not define`).toBeDefined();
      }
    }
    // Every wash in the stylesheet reached SHEETS, and both copy bands reached
    // PAPERS — the two facts the derivation exists for.
    expect(SHEETS).toEqual(expect.arrayContaining(Object.keys(LIGHT).filter((n) => n.endsWith("-wash"))));
    expect(PAPERS).toEqual(expect.arrayContaining(["canary", "pink"]));
  });

  it("parses real values out of the shipped stylesheet, so a re-skin moves these numbers", () => {
    expect(Object.keys(LIGHT).length).toBeGreaterThan(10);
    // The dark block must genuinely override, not inherit — an empty dark
    // palette would otherwise pass every assertion above by accident.
    const overridden = Object.keys(DARK).filter((name) => DARK[name] !== LIGHT[name]);
    expect(overridden).toEqual(expect.arrayContaining(["ground", "ink", "pencil", "stamp", "stamp-ink"]));
  });
});
