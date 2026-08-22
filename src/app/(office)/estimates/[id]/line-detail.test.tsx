import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import type { EstimateLineWithAmounts } from "@/modules/estimate";
import type { ConditionContribution, LineConditionExplanation } from "@/modules/estimate/explain";
import { CostMovedNotice } from "./cost-moved-notice";
import { LineDetail } from "./line-detail";

/**
 * T044 / T043 — THE RENDERING HALF, which had no test at all (review H3).
 *
 * Two rounds of domain work exist so that a contractor can be SHOWN why a
 * number is what it is, and the showing was the one part nothing pinned.
 * `explain.ts` was mutated in every direction and held; `parseMovedCents` was
 * driven with rubbish in both directions. But deleting `<WhyPanel>` outright,
 * or passing `explanation={undefined}` from the page so every line reads "No
 * pricing record for this line", survived `tsc`, `eslint` and all 1662 tests —
 * because no test file imported this module at all.
 *
 * So this renders the SHIPPED components, through `renderToStaticMarkup`, the
 * way `sign-panel.test.tsx` and `lead-form-client.test.tsx` already do. What
 * it asserts is the three statements the panel is allowed to make about a
 * line's money — one row per applied condition carrying the cents it added,
 * "no site condition applied" only when none did, and "no pricing record"
 * only when there is genuinely nothing to explain — because each of those
 * sentences is a claim a homeowner may end up arguing with.
 */

// The drawer's Save is a `"use server"` action whose import graph reaches the
// job queue and the Anthropic client. The form's WIRING is pinned by
// `actions.redirect.test.ts`; what is being rendered here is the panel.
vi.mock("./actions", () => ({ updateLineDetailAction: async () => {} }));

/** Strip tags and decode the entities React emits, the same way the two existing render tests do. */
function visibleText(html: string): string {
  return html
    .replace(/<[^>]*>/g, " ")
    .replace(/&#x27;|&apos;|&#39;/g, "'")
    .replace(/&amp;/g, "&")
    .replace(/&quot;/g, '"')
    .replace(/&#x2F;/g, "/")
    .replace(/&ldquo;|&rdquo;|“|”/g, '"')
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * A 20-square labour line at $90.00 a square — the same fixture shape
 * `explain.test.ts` reasons about, so the figures below are checkable on
 * paper: $80.00 a square from the price book, one +12.5% height band,
 * 20 x 9000 = $1,800.00 on the line against 20 x 8000 = $1,600.00 before it.
 */
function line(overrides: Partial<EstimateLineWithAmounts> = {}): EstimateLineWithAmounts {
  return {
    id: "line-1",
    companyId: "company-1",
    createdAt: new Date("2026-08-01T00:00:00Z"),
    updatedAt: new Date("2026-08-01T00:00:00Z"),
    estimateId: "estimate-1",
    position: 1,
    description: "Install Labor",
    quantity: 20,
    unit: "sq",
    unitCostCents: 9000,
    markupBps: 0,
    materialCostCents: 0,
    laborCostCents: 9000,
    equipmentCostCents: 0,
    subCostCents: 0,
    otherCostCents: 0,
    costUnclassified: false,
    baseQuantity: 20,
    wasteBps: 0,
    laborHours: 0,
    lineType: "standard",
    taxable: true,
    priceBookItemId: "item-1",
    confidence: null,
    source: "price_book:item-1",
    reviewState: "accepted",
    aiEventId: null,
    updatedBy: "user-1",
    costCents: 180_000,
    customerPriceCents: 180_000,
    // Equal to `customerPriceCents` under `line_markup` -- see
    // `EstimateLineWithAmounts`. The two only differ under `cost_plus`.
    allocatedPriceCents: 180_000,
    ...overrides,
  };
}

function contribution(overrides: Partial<ConditionContribution> = {}): ConditionContribution {
  return {
    code: "HIGH_2STORY",
    name: "Two storeys or more",
    reason: "the number of stories is 2, which is at least 2",
    target: "labor",
    factorBps: 1250,
    applyOrder: 20,
    basisCents: 8000,
    deltaCents: 1000,
    lineDeltaCents: 20_000,
    source: "auto",
    baselineLabeled: false,
    ...overrides,
  };
}

function explanation(overrides: Partial<LineConditionExplanation> = {}): LineConditionExplanation {
  return {
    estimateLineId: "line-1",
    adjustedLineCostCents: 180_000,
    baseLineCostCents: 160_000,
    applied: [contribution()],
    unapplied: [],
    costUnclassified: false,
    ...overrides,
  };
}

function renderDetail(props: Partial<Parameters<typeof LineDetail>[0]> = {}): string {
  return renderToStaticMarkup(
    <LineDetail line={line()} explanation={explanation()} estimateId="estimate-1" isLocked={true} {...props} />,
  );
}

describe("the why-this-number panel, as it is actually drawn", () => {
  it("prints one row per applied condition, with the cents it added", () => {
    const html = renderDetail({
      explanation: explanation({
        adjustedLineCostCents: 191_000,
        baseLineCostCents: 160_000,
        applied: [
          contribution({ code: "STEEP_GT", name: "Steep slope", applyOrder: 10, lineDeltaCents: 20_000 }),
          contribution({ code: "ARMV_2", name: "Tear-off, two layers", applyOrder: 30, lineDeltaCents: 11_000 }),
        ],
      }),
    });
    const text = visibleText(html);

    // The names, the codes, and the pricing-time reason beside each.
    expect(text).toContain("Steep slope");
    expect(text).toContain("STEEP_GT");
    expect(text).toContain("Tear-off, two layers");
    expect(text).toContain("ARMV_2");
    expect(text).toContain("the number of stories is 2");
    // The money each one moved, signed, from `lineDeltaCents` — the column the
    // reconciliation is stated over. $200.00 and $110.00, not the per-unit
    // deltas and not a percentage.
    expect(text).toContain("+$200.00");
    expect(text).toContain("+$110.00");
    // And the two totals it reconciles between.
    expect(text).toContain("$1,600.00");
    expect(text).toContain("$1,910.00");
    expect(text).toMatch(/Those 2 conditions added/);
    // Never the sentence that belongs to a line nothing reached.
    expect(text).not.toContain("No site condition applied");
  });

  it("says a condition's factor is ours when it is, beside the money it moved", () => {
    // FR-010 blocks a proposal on exactly this flag, so the word has to be on
    // screen next to the figure rather than only in the readiness gate.
    const html = renderDetail({
      explanation: explanation({ applied: [contribution({ baselineLabeled: true })] }),
    });
    expect(visibleText(html)).toContain("Industry baseline");

    const own = renderDetail({ explanation: explanation({ applied: [contribution({ baselineLabeled: false })] }) });
    expect(visibleText(own)).not.toContain("Industry baseline");
  });

  it("says no condition applied ONLY when none did", () => {
    const text = visibleText(
      renderDetail({
        explanation: explanation({ applied: [], adjustedLineCostCents: 160_000, baseLineCostCents: 160_000 }),
      }),
    );

    expect(text).toContain("No site condition applied to this line. Its cost is the price book's, unadjusted.");
    expect(text).not.toContain("+$200.00");
  });

  it("tells an unattributed line why nothing could reach it, rather than that nothing did", () => {
    // Two different facts, and the difference is actionable: a split makes the
    // conditions start applying, and "no condition applied" would send the
    // estimator looking at their bands instead.
    const text = visibleText(
      renderDetail({
        line: line({ costUnclassified: true, materialCostCents: 0, laborCostCents: 0, otherCostCents: 9000 }),
        explanation: explanation({
          applied: [],
          costUnclassified: true,
          adjustedLineCostCents: 180_000,
          baseLineCostCents: 180_000,
        }),
      }),
    );

    expect(text).toContain("nobody has said what part of it is labor");
    expect(text).not.toContain("No site condition applied to this line");
  });

  it("draws could-not-be-checked apart from did-not-apply (SC-003, T049)", () => {
    const text = visibleText(
      renderDetail({
        explanation: explanation({
          unapplied: [
            { code: "STEEP_GT", name: "Steep slope", reason: "the pitch rise is 6, which is under 10", about: "roof" as const, missingVars: [] },
            { code: "ACCESS", name: "Restricted access", reason: "this report records no access rating", about: "roof" as const, missingVars: ["access"] },
          ],
        }),
      }),
    );

    expect(text).toContain("Did not apply — the pitch rise is 6, which is under 10.");
    expect(text).toContain("Could not be checked — this report records no access rating.");
    expect(text).toContain("Not measured");
  });

  it("says there is no pricing record only when there is genuinely no explanation", () => {
    // The shape the page produces if it ever stops handing the drawer its
    // explanation: every line on the estimate reads this, and the panel
    // disappears entirely.
    const text = visibleText(renderDetail({ explanation: undefined }));

    expect(text).toContain("No pricing record for this line.");
    expect(text).not.toContain("Why this number");

    expect(visibleText(renderDetail())).not.toContain("No pricing record for this line.");
  });

  it("labels the summary figure, so a line cost and a condition delta cannot be read for each other", () => {
    // Review L2. One column printed $1,650.00 on some rows and +$200.00 on
    // others, told apart only by a leading `+` — the one place in a panel
    // whose claim is that its figures are unambiguous where a reader could be
    // out by an order of magnitude.
    const moved = visibleText(renderDetail());
    expect(moved).toMatch(/\$1,800\.00/);
    expect(moved).toMatch(/conditions \+\$200\.00|\+\$200\.00 from conditions/i);

    const unmoved = visibleText(
      renderDetail({
        explanation: explanation({ applied: [], adjustedLineCostCents: 160_000, baseLineCostCents: 160_000 }),
      }),
    );
    expect(unmoved).toContain("$1,600.00");
    expect(unmoved).not.toContain("+$");
  });

  it("draws the editable form only while the estimate is open", () => {
    expect(visibleText(renderDetail({ isLocked: false }))).toContain("Save line detail");
    expect(visibleText(renderDetail({ isLocked: true }))).not.toContain("Save line detail");
  });

  /**
   * THE PANEL'S PLACE IN THE OUTLINE (group K's heading sweep; Group E's
   * review left this one open by name).
   *
   * It is drawn inside `TicketFrame title="Why these numbers"`, whose label
   * strip is an `<h2>`, so opening at `<h4>` skipped a level and claimed a
   * parent section nobody had drawn. The `<summary>` above carries the line's
   * description, but a disclosure control is not a heading and a screen
   * reader's heading list never saw it. `t-label` is the same class at either
   * level, so nothing about this is visible on the screen — which is exactly
   * why it needs a test rather than an eye. `src/app/_ui/a11y.test.ts` catches
   * the same defect statically; this catches it in the rendered markup.
   */
  it("opens at h3 under the frame's h2, and steps to h4 for the conditions that did not apply", () => {
    const html = renderDetail({
      explanation: explanation({
        unapplied: [{ code: "STEEP_GT", name: "Steep slope", reason: "this report records no pitch rise", about: "roof" as const, missingVars: ["pitch_rise"] }],
      }),
    });

    expect(html).toContain("<h3");
    expect(html).toContain("Why this number");
    expect(html).toContain("<h4");
    expect(html).toContain("Not applied, as things stand today");
    expect(html).not.toContain("<h5");
    // And nothing above h3: a component cannot be the page's own heading.
    expect(html).not.toContain("<h1");
    expect(html).not.toContain("<h2");
  });
});

describe("the notice that says the catalog price moved", () => {
  it("names the line and both figures, and which way it went", () => {
    const up = visibleText(renderToStaticMarkup(<CostMovedNotice description="Install Labor" fromCents={8000} toCents={9000} />));
    expect(up).toContain("Install Labor");
    expect(up).toContain("$80.00");
    expect(up).toContain("$90.00");
    expect(up).toContain("up $10.00");

    const down = visibleText(renderToStaticMarkup(<CostMovedNotice description="Ridge cap" fromCents={9000} toCents={8000} />));
    expect(down).toContain("down $10.00");
  });

  it("falls back to naming the line generically when the row is gone", () => {
    const text = visibleText(renderToStaticMarkup(<CostMovedNotice description={null} fromCents={8000} toCents={9000} />));
    expect(text).toContain("This line was priced at");
  });
});
