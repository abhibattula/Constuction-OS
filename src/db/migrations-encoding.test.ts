import { readdirSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

/**
 * A MIGRATION MUST BE STORABLE BY THE DATABASE `pnpm dev:db` CREATES, and
 * nothing else in this suite can tell you when it is not.
 *
 * Review H2. Migration 0048 shipped a `Σ` (U+03A3) inside a comment.
 * `.localdev/server.mjs` runs `initdb` with no encoding override, so on a
 * Windows machine whose locale is not UTF-8 it creates a **WIN1252** cluster —
 * `LC_CTYPE: English_India.1252` on the machine this was found on. Against
 * such a database `pnpm db:migrate` applied 0000-0047 cleanly and then died on
 * 0048's first statement:
 *
 *     PostgresError: character with byte sequence 0xce 0xa3 in encoding "UTF8"
 *     has no equivalent in encoding "WIN1252"   (SQLSTATE 22P05)
 *
 * naming no migration and no line. The enforce step never landed, so
 * `base_quantity` stayed nullable and the component-sum CHECK was absent on
 * every local dev database — precisely the guarantee T045a exists to give.
 *
 * Production and CI are UTF-8 and were unaffected, which is exactly why
 * nothing caught it: the pglite tests read each file as a JS string and never
 * negotiate an encoding at all, so a character no server could store round
 * trips through the whole suite. This file reads the BYTES instead.
 *
 * WHY THE RULE IS "ASCII, PLUS TWO NAMED CHARACTERS" RATHER THAN PURE ASCII.
 * Twenty-four applied migrations carry an em dash and two carry a section
 * sign. Both are ordinary prose punctuation, both sit in the same code point
 * of every Windows ANSI code page a developer is likely to have (0x97 and
 * 0xA7 in CP1252, CP1251, CP1250 alike), and neither has ever failed to
 * apply. Editing twenty-three files that HAVE been applied, to satisfy a lint
 * written afterwards, is the thing "never edit an applied migration" forbids —
 * 0048 was editable precisely because it could not have run anywhere. So the
 * two are grandfathered BY NAME and the allowlist is pinned, which is what
 * makes it a rule rather than a hole: a twenty-fifth character fails.
 */

const MIGRATIONS_DIR = fileURLToPath(new URL("./migrations", import.meta.url));

/**
 * The only non-ASCII characters permitted, and the reason each is here. Adding
 * to this map is a deliberate act with a real argument behind it, not a way to
 * make this file green.
 */
const GRANDFATHERED = new Map<number, string>([
  [0x2014, "EM DASH — CP1252/CP1250/CP1251 0x97, in 24 applied migrations"],
  [0x00a7, "SECTION SIGN § — CP1252/CP1250/CP1251 0xA7, in 2 applied migrations"],
]);

interface Offence {
  file: string;
  line: number;
  column: number;
  char: string;
  codePoint: string;
}

/** Every `.sql` file in the migrations directory, ENUMERATED FROM THE DIRECTORY so a new one cannot opt out by not being listed. */
function migrationFiles(): string[] {
  return readdirSync(MIGRATIONS_DIR)
    .filter((name) => name.endsWith(".sql"))
    .sort();
}

/**
 * Read the file as bytes and decode it ourselves, so what is inspected is what
 * `drizzle-kit` will hand the server rather than whatever a text editor shows.
 */
function offencesIn(file: string): Offence[] {
  const text = readFileSync(`${MIGRATIONS_DIR}/${file}`).toString("utf8");
  const offences: Offence[] = [];
  let line = 1;
  let column = 1;
  for (const char of text) {
    const codePoint = char.codePointAt(0)!;
    if (char === "\n") {
      line += 1;
      column = 1;
      continue;
    }
    if (codePoint > 0x7f && !GRANDFATHERED.has(codePoint)) {
      offences.push({
        file,
        line,
        column,
        char,
        codePoint: `U+${codePoint.toString(16).toUpperCase().padStart(4, "0")}`,
      });
    }
    column += 1;
  }
  return offences;
}

/** Every distinct non-ASCII code point the migrations directory actually contains. */
function nonAsciiCodePoints(): number[] {
  const found = new Set<number>();
  for (const file of migrationFiles()) {
    for (const char of readFileSync(`${MIGRATIONS_DIR}/${file}`).toString("utf8")) {
      const codePoint = char.codePointAt(0)!;
      if (codePoint > 0x7f) found.add(codePoint);
    }
  }
  return [...found].sort((a, b) => a - b);
}

describe("every migration is written in characters a WIN1252 cluster can store", () => {
  it("reads the migrations from the directory, not from a list, and finds all of them", () => {
    const files = migrationFiles();
    // A guard that silently inspects nothing is worse than no guard. The count
    // only has to be plausible, not exact — the point is that an empty or
    // mis-resolved directory fails here rather than passing everything below.
    expect(files.length).toBeGreaterThanOrEqual(40);
    for (const file of files) {
      // Both spellings are in the tree: drizzle's own generated names use
      // underscores (`0011_romantic_praxagora.sql`), hand-named ones hyphens.
      expect(file, `${file} is not a drizzle migration filename`).toMatch(/^\d{4}_[a-z0-9_-]+\.sql$/);
    }
  });

  it("carries no character outside ASCII but the two the applied files already hold", () => {
    const offences = migrationFiles().flatMap(offencesIn);

    // Named to the character, so the next person gets "0048 line 4 column 33,
    // U+03A3" instead of a 40-line SQL comment and SQLSTATE 22P05.
    expect(
      offences.map((o) => `${o.file}:${o.line}:${o.column} ${o.codePoint} ${JSON.stringify(o.char)}`),
      "these characters have no equivalent in WIN1252 — write them in ASCII (`sum of components`, not `Σ components`)",
    ).toEqual([]);
  });

  it("keeps the grandfathered set to exactly the two characters it names", () => {
    // Both halves matter. A THIRD code point appearing means a new migration
    // reached for punctuation the allowlist never argued for. A grandfathered
    // code point DISAPPEARING means the exemption has become dead weight and
    // the rule can simply become "ASCII" — which nobody would notice without
    // this line.
    expect(nonAsciiCodePoints()).toEqual([...GRANDFATHERED.keys()].sort((a, b) => a - b));
  });
});
