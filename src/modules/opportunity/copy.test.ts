/**
 * FR-038 / FR-033c — THE COPY CONTRACT, as a test over the shipped surfaces.
 *
 * "System MUST describe the origin of opportunities accurately in the
 * interface, and MUST NOT imply coverage of private bid networks that are not
 * ingested." And, because retrieval is on demand: "System MUST NOT claim to
 * alert a contractor to new opportunities or approaching deadlines on
 * opportunities they have not accepted."
 *
 * WHY THIS IS A TEST AND NOT A STYLE GUIDE. The FTC's $7.2M order against
 * HomeAdvisor rested on claims that leads matched providers' services and
 * geography. A coverage or matching claim on this surface is measured against
 * that order, and the person who writes it will be writing a sentence, in a
 * hurry, on a page nobody re-reads. So the sentences are inspected: every
 * string literal on the opportunity surface is read out of the source and run
 * past a list of claims this product cannot honour.
 *
 * THE SUBJECTS ARE DERIVED, not listed. Files come from walking the tree for
 * anything on the opportunity surface, so a page or a component added
 * tomorrow is inspected tomorrow. And each detector is run against a planted
 * sentence, so a green here means the detectors still fire rather than that a
 * regex quietly stopped matching.
 */
import { readdirSync, readFileSync, statSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const SRC = fileURLToPath(new URL("../../", import.meta.url));

function sourceFiles(dir: string, acc: string[] = []): string[] {
  for (const entry of readdirSync(dir)) {
    const full = `${dir}${entry}`;
    if (statSync(full).isDirectory()) {
      sourceFiles(`${full}/`, acc);
      continue;
    }
    if (!/\.tsx?$/.test(entry) || /\.test\.tsx?$/.test(entry)) continue;
    acc.push(full);
  }
  return acc;
}

/** Everything a contractor could read about opportunities: the module, the adapters, and the pages. */
function surfaceFiles(): { label: string; source: string }[] {
  return sourceFiles(SRC)
    .filter((full) => {
      const rel = full.slice(SRC.length).replaceAll("\\", "/");
      return (
        rel.startsWith("modules/opportunity/") ||
        rel.startsWith("integrations/opportunity-sources/") ||
        rel.includes("/opportunities/")
      );
    })
    .map((full) => ({ label: full.slice(SRC.length).replaceAll("\\", "/"), source: readFileSync(full, "utf8") }))
    .sort((a, b) => a.label.localeCompare(b.label));
}

/**
 * The user-visible strings: double-quoted string literals and JSX text.
 *
 * Deliberately NOT the whole file. Half of these files are docstrings whose
 * job is to explain what the product does NOT do — "no crawler, no headless
 * browser", "private bid networks are not ingested" — and a detector that
 * fired on the argument for a rule would be a detector somebody deletes. What
 * FR-038 constrains is what a contractor READS.
 */
function visibleStrings(source: string): string[] {
  const strings: string[] = [];
  // Strip block comments and line comments first: the reasoning lives there.
  const code = source.replace(/\/\*[\s\S]*?\*\//g, " ").replace(/^[ \t]*\/\/.*$/gm, " ");
  for (const match of code.matchAll(/"((?:[^"\\\n]|\\.)*)"/g)) strings.push(match[1]!);
  for (const match of code.matchAll(/'((?:[^'\\\n]|\\.)*)'/g)) strings.push(match[1]!);
  // JSX text between tags, which is where most of a page's prose lives.
  for (const match of code.matchAll(/>([^<>{}]{4,})</g)) strings.push(match[1]!);
  return strings.map((value) => value.replace(/\s+/g, " ").trim()).filter((value) => value.length > 0);
}

/**
 * Claims this product cannot honour. Each is a sentence somebody would write
 * in good faith, and each is measured against the HomeAdvisor order.
 */
const FORBIDDEN_CLAIMS: { claim: string; pattern: RegExp }[] = [
  {
    // A named network in prose a contractor reads. The prohibition is on
    // implying we cover them; the docstrings that explain why we do NOT are
    // stripped out above, which is the only reason this can be a bare name.
    claim: "coverage of private bid networks",
    pattern: /\b(buildingconnected|planhub|constructconnect|isqft|smartbidnet|bidclerk|dodge data)\b/i,
  },
  {
    claim: "a completeness claim (every / all / nationwide coverage)",
    pattern: /\b(every|all)\s+(bid|solicitation|opportunit|project|invitation)|\bnationwide coverage\b|\bcomplete coverage\b|\bfull coverage\b/i,
  },
  {
    claim: "alerting the product cannot deliver (FR-033c)",
    pattern: /\b(we'?ll |we will |get )?(alert|notify|notification|remind)\w*\s+(you|the contractor)|\bnever miss\b|\breal[- ]time\b|\bas soon as (it|they|one)\b|\bautomatically (checks|refreshes|updates|watches)\b/i,
  },
  {
    claim: "background retrieval, which does not exist",
    pattern: /\b(runs|checks|refreshes|updates|syncs)\s+(in the background|hourly|daily|every)\b|\bkept up to date automatically\b/i,
  },
  {
    claim: "acting on a contractor's account with a third party",
    pattern: /\b(sign|log)s? ?in (to|on) (your|their) (account|behalf)|\byour (credentials|login|password)\b/i,
  },
];

describe("the copy contract holds on every opportunity surface", () => {
  it("walks ALL THREE roots of the surface, not just the one with the most prose in it", () => {
    const files = surfaceFiles();
    const labels = files.map((f) => f.label);
    expect(files.length).toBeGreaterThanOrEqual(4);

    // One named file from each root. Asserting only the page passed with the
    // module root dropped from the filter entirely (mutation H48 survived
    // until this line existed): two of the three sources of copy would have
    // gone uninspected while every case below stayed green, which is the
    // "derived from a walk" claim quietly becoming false.
    expect(labels).toContain("app/(office)/opportunities/page.tsx");
    expect(labels).toContain("modules/opportunity/index.ts");
    expect(labels).toContain("integrations/opportunity-sources/federal.ts");
    for (const root of ["app/(office)/opportunities/", "modules/opportunity/", "integrations/opportunity-sources/"]) {
      expect(labels.filter((label) => label.startsWith(root)).length, root).toBeGreaterThan(0);
    }

    // And the strings can actually be read out of the one with the prose on it.
    const page = files.find((f) => f.label === "app/(office)/opportunities/page.tsx")!;
    expect(visibleStrings(page.source).length).toBeGreaterThan(20);
  });

  it("makes no claim this product cannot honour", () => {
    const offences: string[] = [];
    for (const { label, source } of surfaceFiles()) {
      for (const value of visibleStrings(source)) {
        for (const { claim, pattern } of FORBIDDEN_CLAIMS) {
          if (pattern.test(value)) offences.push(`${label}: ${claim} -> ${JSON.stringify(value)}`);
        }
      }
    }
    expect(
      offences,
      "FR-038 / FR-033c: opportunity copy says 'public bid opportunities' and names the source, claims no coverage " +
        "of private bid networks, and promises no alerting the product cannot deliver. The FTC's HomeAdvisor order " +
        "is the template any matching or coverage claim gets measured against.",
    ).toEqual([]);
  });

  it("SAYS what it is: public bid opportunities, with the source named and the origin stated (FR-038)", () => {
    const page = surfaceFiles().find((f) => f.label === "app/(office)/opportunities/page.tsx")!.source;
    // The positive half. A page that made no claim at all would pass the
    // detector above and still fail FR-038's first sentence.
    expect(page).toContain("Public bid opportunities");
    expect(page).toContain("published by public agencies");
    expect(page).toContain("Private bid networks are not included");
    expect(page).toContain("Where these come from");
    // The access basis is PRINTED, not merely stored.
    expect(page).toContain("accessBasis");
  });

  it("says outright that nothing refreshes in the background (FR-033c)", () => {
    const page = surfaceFiles().find((f) => f.label === "app/(office)/opportunities/page.tsx")!.source;
    expect(page).toContain("Nothing refreshes this in the background");
    expect(page).toContain("read only when you press Refresh");
  });

  it("the detectors FIRE on planted sentences, so a green above is not a regex that stopped matching", () => {
    const planted: [string, string][] = [
      ["coverage of private bid networks", "Including opportunities from BuildingConnected and PlanHub."],
      ["a completeness claim (every / all / nationwide coverage)", "See every bid opportunity in your area."],
      ["alerting the product cannot deliver (FR-033c)", "We will notify you the moment a match is posted."],
      ["alerting the product cannot deliver (FR-033c)", "Never miss a deadline again."],
      ["background retrieval, which does not exist", "This list refreshes in the background every hour."],
      ["acting on a contractor's account with a third party", "We sign in to your account on your behalf."],
    ];
    for (const [claim, sentence] of planted) {
      const fired = FORBIDDEN_CLAIMS.filter(({ pattern }) => pattern.test(sentence)).map((entry) => entry.claim);
      expect(fired, `nothing fired on ${JSON.stringify(sentence)}`).toContain(claim);
    }
  });

  it("does NOT fire on the sentences the surfaces legitimately need to say", () => {
    // A detector that cries wolf gets deleted. These are the real strings on
    // the shipped page, and every one of them must pass.
    const legitimate = [
      "Public bid opportunities",
      "Solicitations published by public agencies, read from their own official sources when you ask for them.",
      "Private bid networks are not included.",
      "Nothing refreshes this in the background",
      "This list is read only when you press Refresh, so it is as current as the time above and no more.",
      "Only official public sources are read, and only the ones listed above.",
      "this product never signs in to any service on your behalf",
      "No public solicitations currently match your trade classification and service area.",
      "Nothing here watches for new solicitations or warns you about a deadline.",
    ];
    for (const sentence of legitimate) {
      const fired = FORBIDDEN_CLAIMS.filter(({ pattern }) => pattern.test(sentence)).map((entry) => entry.claim);
      expect(fired, `a detector fired on legitimate copy: ${JSON.stringify(sentence)}`).toEqual([]);
    }
  });
});
