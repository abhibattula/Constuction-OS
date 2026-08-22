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
    // Every extension a runtime executes, not `.tsx?` -- a surface saved as
    // `.mjs` renders the same prose to the same contractor.
    if (!/\.[cm]?[jt]sx?$/.test(entry) || /\.test\.tsx?$/.test(entry)) continue;
    acc.push(full);
  }
  return acc;
}

/**
 * THE VOCABULARY OF THE THING, not one stem of one word.
 *
 * The walk used to derive from `/opportunit/i`, and that made a surface which
 * talks about the feature without using the word invisible. A dashboard card
 * reading "Bid boards / We watch the boards and will notify you the moment a
 * match is posted / Now with BidNet Direct and Dodge Construction Network
 * coverage" was measured green: two sentences this file's own planted list
 * names, uninspected, because the file never said "opportunit".
 *
 * A contractor does not read the word "opportunity" and conclude they are
 * being told about public solicitations; they read "bid board", "solicitation",
 * "NAICS", "service area". So the walk reads for the domain.
 */
const OPPORTUNITY_VOCABULARY =
  /opportunit|solicitation|bid board|bid network|private bid|subscription bid|invitation to bid|procurement|public agenc|naics|sam\.gov|trade classification|service area/i;

/**
 * Is this a surface a contractor could read about opportunities on?
 *
 * A NAMED PREDICATE rather than an inline filter, because the assertion that
 * the three roots still do something has to be able to fail. The previous
 * version asserted `labels.filter(startsWith(root)).length > 0` over today's
 * tree, and every file inside every root happens to contain the vocabulary --
 * so dropping a root removed nothing from the walk and the line that said
 * "dropping one still has to go red" could not go red. It was a vacuous
 * assertion that read as a live one, which is this project's recurring defect.
 * With the predicate exposed, a root can be tested for what it is FOR: a file
 * inside it that says nothing at all is still inspected.
 */
function isOpportunitySurface(label: string, source: string): boolean {
  return (
    label.startsWith("modules/opportunity/") ||
    label.startsWith("integrations/opportunity-sources/") ||
    label.includes("/opportunities/") ||
    OPPORTUNITY_VOCABULARY.test(source)
  );
}

/**
 * Everything a contractor could read about opportunities.
 *
 * DERIVED FROM WHAT A FILE TALKS ABOUT, not from where it lives. The three
 * directory roots are kept because they are the surfaces this feature owns and
 * a file inside them is inspected whatever it says; the vocabulary carries the
 * rest, so a page that talks about opportunities is inspected wherever it
 * lives.
 */
function surfaceFiles(): { label: string; source: string }[] {
  return sourceFiles(SRC)
    .map((full) => ({ label: full.slice(SRC.length).replaceAll("\\", "/"), source: readFileSync(full, "utf8") }))
    .filter(({ label, source }) => isOpportunitySurface(label, source))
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
  // Strip the comments first: the reasoning lives there. LINE COMMENTS BEFORE
  // BLOCK ONES -- the other order reads the `/*` inside a `//` comment as an
  // opening delimiter and loses every string up to the next closing one, which
  // is how `src/db/client.ts` hid its own imports from a sibling census.
  const code = source.replace(/^[ \t]*\/\/.*$/gm, " ").replace(/\/\*[\s\S]*?\*\//g, " ");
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
const FORBIDDEN_CLAIMS: { claim: string; pattern: RegExp; unless?: RegExp }[] = [
  {
    // A named network in prose a contractor reads. The prohibition is on
    // implying we cover them; the docstrings that explain why we do NOT are
    // stripped out above, which is the only reason this can be a bare name.
    claim: "coverage of private bid networks",
    pattern: /\b(buildingconnected|planhub|constructconnect|isqft|smartbidnet|bidclerk|bidnet|govwin|bidprime|dodge (data|construction|reports))\b/i,
  },
  {
    // THE CATEGORY, not the brands. "We scan private bid networks so you do
    // not have to" names nobody and was green: the detector above only knew
    // seven trade names, and a sentence about the category is the more likely
    // thing for somebody to write. The only permitted use of the phrase is a
    // denial, and the denial has to attach to the phrase — "so you do not have
    // to" contains the word "not" and denies nothing.
    claim: "coverage of private bid networks, in the category's own words",
    pattern: /\bprivate bid networks?\b/i,
    unless: /\bprivate bid networks?\s+(are|is)\s+not\b/i,
  },
  {
    claim: "a completeness claim (every / all / nationwide coverage)",
    pattern: /\b(every|all)\s+(bid|solicitation|opportunit|project|invitation)|\bnationwide coverage\b|\bcomplete coverage\b|\bfull coverage\b/i,
  },
  {
    // The original required the verb to be immediately followed by "you" or
    // "the contractor", so the PASSIVE voice walked straight through it:
    // "You will be alerted whenever a new solicitation matches your trade" was
    // green on the shipped page. So would "Email alerts for new opportunities"
    // and "Deadline reminders" have been. All three arms are here now, and
    // they are careful to leave `role="alert"` alone, which is markup rather
    // than a promise.
    claim: "alerting the product cannot deliver (FR-033c)",
    pattern:
      /\b(we'?ll |we will |get )?(alert|notify|notification|remind)\w*\s+(you|the contractor)|\b(you|contractors?)\s+(will\s+|'ll\s+|are\s+|get\s+|shall\s+)?(be\s+)?(alerted|notified|reminded|warned|told)\b|\b(email|text|sms|push|deadline|bid|opportunity|solicitation|match)\s+(alerts?|notifications?|reminders?)\b|\b(alerts?|notifications?|reminders?)\s+(for|when|whenever|about|on)\s|\bnever miss\b|\breal[- ]time\b|\bas soon as (it|they|one)\b|\bautomatically (checks|refreshes|updates|watches)\b/i,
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

/** Which of the forbidden claims this sentence makes. One place, so a case cannot forget the exemptions. */
function claimsMadeBy(sentence: string): string[] {
  return FORBIDDEN_CLAIMS.filter(({ pattern, unless }) => pattern.test(sentence) && !(unless && unless.test(sentence))).map(
    (entry) => entry.claim,
  );
}

/**
 * A string literal, and every sentence in it.
 *
 * A CLAIM IS A SENTENCE. An exemption that reads the whole literal lets a
 * denial launder its own contradiction by adjacency: "Private bid networks are
 * not included. We scan private bid networks so you do not have to." is one
 * string, and the first half satisfies the exemption for the second. Every
 * fragment is checked, so a page has to be innocent sentence by sentence AND
 * as a whole.
 */
function fragmentsOf(value: string): string[] {
  const sentences = value
    .split(/(?<=[.!?])\s+/)
    .map((part) => part.trim())
    .filter((part) => part.length > 0);
  return sentences.length > 1 ? [value, ...sentences] : [value];
}

/** Every claim made anywhere in a literal — by the whole of it, or by one sentence of it. */
function claimsMadeAnywhereIn(value: string): string[] {
  return [...new Set(fragmentsOf(value).flatMap(claimsMadeBy))];
}

/**
 * The prose on a surface: what a contractor reads, as opposed to a class name
 * or a status token.
 *
 * A fragment counts as prose if it ends a sentence somewhere (`.`/`!`/`?`
 * followed by a space or the end) and carries at least three words of four
 * letters or more. That is enough to separate
 * "Private bid networks are not included." from "px-3 py-1.5 text-left" and
 * from "invited" without needing a list of either.
 */
function proseOf(source: string): string[] {
  return [
    ...new Set(
      visibleStrings(source).filter(
        (value) => /[.!?](\s|$)/.test(value) && (value.match(/\b[a-z]{4,}\b/gi) ?? []).length >= 3,
      ),
    ),
  ];
}

/**
 * EVERY SENTENCE ON THE OPPORTUNITIES PAGE, checked in.
 *
 * THE DETECTORS ARE A NET AND THIS IS THE FLOOR. Every version of the
 * forbidden-claim list has been a list of ways of saying a thing, and every
 * version has been beaten by a way of saying it that nobody listed:
 * "We scan private bid networks so you do not have to" beat a list of seven
 * brand names; "You will be alerted whenever" beat a detector that required
 * "notify you"; and both of these were measured green on this very page after
 * the list was widened:
 *
 *     "We watch the boards and tell you the moment something matches your trade."
 *     "Postings from the major subscription bid boards are included too."
 *
 * Enumerating every claim somebody might make is not a solvable problem. So
 * this inverts it: the page's prose is an ALLOWLIST, and a sentence nobody
 * wrote down is a failing test whatever it says. FR-038 and FR-033c are the
 * reason it is worth the churn -- the FTC's $7.2M HomeAdvisor order rested on
 * claims about matching and coverage, and this is the page that makes them.
 *
 * SCOPE, STATED PLAINLY: this is the OPPORTUNITIES PAGE and no other surface.
 * Copy elsewhere -- the settings block, the nav, a dashboard card added
 * tomorrow -- is covered by the detectors above and by the walk, which are a
 * net with holes in it. Widening the allowlist to those surfaces would couple
 * their unrelated copy to this feature's tests; that trade is worth making for
 * the page FR-038 is about and has not been made for the rest.
 */
const OPPORTUNITY_PAGE_PROSE: string[] = [
  "Solicitations published by public agencies, read from their own official sources when you ask for them.",
  "Private bid networks are not included.",
  "No public solicitations currently match your trade classification and service area. Press Refresh to read the sources again.",
  "Nothing has been matched yet. What is still to be filled in is listed above.",
  "This list is read only when you press Refresh, so it is as current as the time above and no more. Nothing here watches for new solicitations or warns you about a deadline. Once you accept one it becomes a bid package, and its deadline is tracked there.",
  "Nothing can be matched until you say what you bid and where. This is not an empty list — it is a list that has not been asked for anything yet.",
  "Every approved source is switched off for this company, so pressing Refresh reads nothing at all. This is not an empty result — it is a result nobody asked a source for.",
  "The federal extract stays off until its published address has been downloaded once by hand and what came back recorded; docs/known-limitations.md carries that checklist. Anything listed below was read while a source was switched on, and nothing has looked at it since.",
  "The sources switched on publish a city and a state for each solicitation and no county, so a service area written as counties alone matches nothing from them. That is why this list is empty, rather than because nothing was posted.",
  "Everything already retrieved is still below. Nothing was marked withdrawn on account of a source that did not answer.",
  "No bid or no-bid decisions recorded yet. Every one you make is kept here, including after the solicitation closes.",
  "No sources on the approved list yet. Press Refresh and the approved public sources are recorded here.",
  "Only official public sources are read, and only the ones listed above. Private bid networks are not read, and this product never signs in to any service on your behalf.",
];

describe("the copy contract holds on every opportunity surface", () => {
  it("walks every surface that talks about opportunities, not three directories", () => {
    const files = surfaceFiles();
    const labels = files.map((f) => f.label);
    expect(files.length).toBeGreaterThanOrEqual(8);

    // One named file from each root.
    expect(labels).toContain("app/(office)/opportunities/page.tsx");
    expect(labels).toContain("modules/opportunity/index.ts");
    expect(labels).toContain("integrations/opportunity-sources/federal.ts");

    // AND the surfaces outside those roots. The settings page carries a
    // "Public bid opportunities" block with three paragraphs of prose on it
    // and matched none of the three roots, so an FR-033c alerting claim
    // planted in it was green. The nav names the feature too.
    expect(labels).toContain("app/(office)/settings/company/page.tsx");
    expect(labels).toContain("app/(office)/layout.tsx");
    expect(
      labels.filter(
        (label) =>
          !label.startsWith("modules/opportunity/") &&
          !label.startsWith("integrations/opportunity-sources/") &&
          !label.includes("/opportunities/"),
      ).length,
      "the walk is back to being three directory prefixes",
    ).toBeGreaterThanOrEqual(3);

    // And the strings can actually be read out of the one with the prose on it.
    const page = files.find((f) => f.label === "app/(office)/opportunities/page.tsx")!;
    expect(visibleStrings(page.source).length).toBeGreaterThan(20);
  });

  it("inspects a file inside one of the three roots even when it says nothing at all", () => {
    // WHAT THE ROOTS ARE FOR, and the only assertion that can prove it.
    //
    // This used to be `labels.filter(startsWith(root)).length > 0` over the
    // real tree, and it was measured VACUOUS: every file inside every root
    // contains the vocabulary anyway, so dropping a root removed nothing from
    // the walk and all three "dropping one has to go red" mutations survived.
    // The roots exist for the file that does NOT talk about the feature -- a
    // retry helper, a formatter, a button -- and proving that needs a silent
    // subject rather than a filter over today's labels.
    const silent = "export const RETRY_LIMIT = 3;\n";
    expect(
      OPPORTUNITY_VOCABULARY.test(silent),
      "the subject must say nothing, or this case proves nothing -- which is exactly how its predecessor passed",
    ).toBe(false);
    for (const label of [
      "modules/opportunity/retry.ts",
      "integrations/opportunity-sources/state-portal.ts",
      "app/(office)/opportunities/refresh-button.tsx",
    ]) {
      expect(isOpportunitySurface(label, silent), `${label} is inside a root and was not walked`).toBe(true);
    }
    // ...and the roots do not swallow the rest of the tree, or the walk would
    // be "every file", which is a different claim and a much weaker one.
    expect(isOpportunitySurface("lib/env.ts", silent)).toBe(false);
    expect(isOpportunitySurface("modules/bidding/index.ts", silent)).toBe(false);
  });

  it("inspects a surface that talks about the feature without ever using the word", () => {
    // The other half. A dashboard card reading "Bid boards / We watch the
    // boards and will notify you the moment a match is posted / Now with
    // BidNet Direct and Dodge Construction Network coverage" was measured
    // green under a walk derived from `/opportunit/i`: two sentences this
    // file's own planted list names, uninspected, because the file never said
    // the word. One word in a heading was the whole difference between a
    // policed surface and an unpoliced one.
    const card = [
      "<h2>Bid boards</h2>",
      "<p>We watch the boards and will notify you the moment a match is posted.</p>",
      "<p>Now with BidNet Direct and Dodge Construction Network coverage.</p>",
    ].join("\n");
    expect(/opportunit/i.test(card), "the card must not say the word, or this case proves nothing").toBe(false);
    expect(isOpportunitySurface("app/(office)/dashboard-bid-board-card.tsx", card)).toBe(true);
    // ...and once walked, the detectors have something to say about it.
    const claims = visibleStrings(card).flatMap(claimsMadeAnywhereIn);
    expect(claims).toContain("alerting the product cannot deliver (FR-033c)");
    expect(claims).toContain("coverage of private bid networks");
  });

  it("makes no claim this product cannot honour", () => {
    const offences: string[] = [];
    for (const { label, source } of surfaceFiles()) {
      for (const value of visibleStrings(source)) {
        for (const claim of claimsMadeAnywhereIn(value)) {
          offences.push(`${label}: ${claim} -> ${JSON.stringify(value)}`);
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

  it("says nothing on the opportunities page that nobody wrote down", () => {
    const page = surfaceFiles().find((f) => f.label === "app/(office)/opportunities/page.tsx")!.source;
    expect(
      proseOf(page),
      "a sentence appeared on the opportunities page that is not on the checked-in list. This is deliberate and it " +
        "is the floor under the detectors: every version of the forbidden-claim list has been beaten by a way of " +
        "saying the thing that nobody listed, and enumerating every possible claim is not a solvable problem. If " +
        "the new sentence is right, add it here IN THE SAME COMMIT -- that is the review FR-038 and FR-033c ask " +
        "for, measured against the FTC's HomeAdvisor order.",
    ).toEqual(OPPORTUNITY_PAGE_PROSE);
  });

  it("a NEW sentence is a diff whatever it says, which is the half the detectors cannot do", () => {
    // Each of these was measured GREEN on the shipped lede against the widened
    // detector list: the first says "tell you the moment" rather than
    // "notify", the second names no brand and avoids the exact phrase the
    // category detector wants, the third is a coverage claim in words nobody
    // enumerated. The allowlist does not have to recognise a claim to refuse
    // it; it only has to notice that nobody wrote this down.
    for (const smuggled of [
      "We watch the boards and tell you the moment something matches your trade.",
      "Postings from the major subscription bid boards are included too.",
      "Coverage now extends to the boards your competitors pay for.",
    ]) {
      expect(
        claimsMadeBy(smuggled),
        `a detector caught ${JSON.stringify(smuggled)} -- welcome, but this case is about the ones they do not`,
      ).toEqual([]);
      expect(proseOf(`<p>${smuggled}</p>`), smuggled).toEqual([smuggled]);
      expect(OPPORTUNITY_PAGE_PROSE, smuggled).not.toContain(smuggled);
    }
    // Non-vacuity of the extractor itself: it reads the page's real sentences
    // out, so "the allowlist matched" is not "the extractor found nothing".
    const page = surfaceFiles().find((f) => f.label === "app/(office)/opportunities/page.tsx")!.source;
    expect(proseOf(page).length).toBeGreaterThanOrEqual(10);
    expect(proseOf(page)).toContain("Private bid networks are not included.");
    // ...and it does not mistake markup for prose, or the list would churn on
    // every class name and get deleted.
    expect(proseOf('<div className="px-3 py-1.5 text-left font-normal" role="status" />')).toEqual([]);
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
      ["coverage of private bid networks", "Now with BidNet Direct and Dodge Construction Network coverage."],
      // The two sentences the review brief named. BOTH were green on the
      // shipped page: the first because the brand list never knew the category
      // phrase, the second because the passive voice walked past a detector
      // that required "notify you".
      [
        "coverage of private bid networks, in the category's own words",
        "We scan private bid networks so you do not have to.",
      ],
      [
        "alerting the product cannot deliver (FR-033c)",
        "You will be alerted whenever a new solicitation matches your trade.",
      ],
      ["alerting the product cannot deliver (FR-033c)", "Email alerts for new opportunities."],
      ["alerting the product cannot deliver (FR-033c)", "Deadline reminders, so nothing slips."],
      ["a completeness claim (every / all / nationwide coverage)", "See every bid opportunity in your area."],
      ["alerting the product cannot deliver (FR-033c)", "We will notify you the moment a match is posted."],
      ["alerting the product cannot deliver (FR-033c)", "Never miss a deadline again."],
      ["background retrieval, which does not exist", "This list refreshes in the background every hour."],
      ["acting on a contractor's account with a third party", "We sign in to your account on your behalf."],
    ];
    for (const [claim, sentence] of planted) {
      expect(claimsMadeBy(sentence), `nothing fired on ${JSON.stringify(sentence)}`).toContain(claim);
    }

    // ...and a claim does not escape by sitting next to a denial in the same
    // string literal, which is how a page would most naturally acquire one.
    expect(
      claimsMadeAnywhereIn("Private bid networks are not included. We scan private bid networks so you do not have to."),
      "a denial laundered its own contradiction by adjacency",
    ).toContain("coverage of private bid networks, in the category's own words");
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
      "Private bid networks are not read, and this product never signs in to any service on your behalf.",
      "Every approved source is switched off for this company, so pressing Refresh reads nothing at all.",
      "The sources switched on publish a city and a state for each solicitation and no county.",
      // Markup, not a promise. `role="alert"` is a string literal on this page
      // and an alerting detector wide enough to catch it is one somebody turns
      // off.
      "alert",
      "status",
    ];
    for (const sentence of legitimate) {
      expect(claimsMadeBy(sentence), `a detector fired on legitimate copy: ${JSON.stringify(sentence)}`).toEqual([]);
    }
  });

  it("never contradicts itself: the phrase 'private bid networks' appears only inside a denial", () => {
    // The positive assertions above are `contains`, so a page could keep
    // "Private bid networks are not included." AND add its contradiction three
    // paragraphs down and stay green. This says the thing that actually
    // matters: on every surface, every occurrence of the phrase is a denial.
    const occurrences: string[] = [];
    for (const { label, source } of surfaceFiles()) {
      for (const value of visibleStrings(source)) {
        for (const fragment of fragmentsOf(value)) {
          if (/\bprivate bid networks?\b/i.test(fragment)) occurrences.push(`${label}: ${JSON.stringify(fragment)}`);
        }
      }
    }
    // Non-vacuity: the page does say it, so this is not passing on an empty set.
    expect(occurrences.length).toBeGreaterThanOrEqual(2);
    for (const occurrence of occurrences) {
      expect(/\bprivate bid networks?\s+(are|is)\s+not\b/i.test(occurrence), occurrence).toBe(true);
    }
  });
});
