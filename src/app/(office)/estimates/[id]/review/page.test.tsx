import type { ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { EstimateWithLines, EstimateLineWithAmounts } from "@/modules/estimate";

/**
 * T043b — THE AI REVIEW SCREEN, RENDERED (review H3).
 *
 * This is the screen where a quantity is likeliest to be nudged: "Change it"
 * re-prices the line from the price book, so an edit that only meant to move a
 * quantity can pick up a catalog price that changed since the draft landed.
 * `editLine` threads the movement through for exactly this reason and
 * `actions.redirect.test.ts` proves it reaches the query string — and then
 * nothing at all proved this page did anything with it. Pointing
 * `parseMovedCents(costMovedFrom)` at `undefined`, or deleting the
 * `<CostMovedNotice>` block, left the whole gate green.
 */

const h = vi.hoisted(() => ({
  requireSession: vi.fn(),
  getWithLines: vi.fn(),
  withCompany: vi.fn(),
  notFound: vi.fn(() => {
    throw new Error("notFound()");
  }),
}));

vi.mock("next/navigation", () => ({ notFound: h.notFound }));
vi.mock("next/link", () => ({
  default: ({ href, children }: { href: string; children: ReactNode }) => <a href={String(href)}>{children}</a>,
}));
vi.mock("@/db", () => ({ withCompany: h.withCompany }));
vi.mock("@/lib/auth", () => ({
  AuthError: class AuthError extends Error {},
  requireSession: h.requireSession,
}));
vi.mock("@/lib/env", () => ({ hasIntegration: () => true }));
vi.mock("@/integrations/r2", () => ({ presignMediaUrl: async () => null }));
vi.mock("@/modules/estimate", () => ({ getWithLines: h.getWithLines }));
vi.mock("@/modules/measurement", () => ({ getMeasurementReport: async () => null }));
vi.mock("@/modules/measurement/photos", () => ({ listPropertyPhotos: async () => [] }));
vi.mock("./actions", () => ({
  acceptAllHighConfidenceAction: async () => {},
  acceptLineAction: async () => {},
  editLineAction: async () => {},
  rejectLineAction: async () => {},
}));
// A client component that polls; it has nothing to do with the notice and it
// never mounts on a `ready` draft anyway.
vi.mock("./draft-status-poller", () => ({ DraftStatusPoller: () => null }));

const { default: EstimateReviewPage } = await import("./page");

function visibleText(html: string): string {
  return html
    .replace(/<[^>]*>/g, " ")
    .replace(/&#x27;|&apos;|&#39;/g, "'")
    .replace(/&amp;/g, "&")
    .replace(/\s+/g, " ")
    .trim();
}

const LINE: EstimateLineWithAmounts = {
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
  confidence: "high",
  source: "price_book:item-1",
  reviewState: "unreviewed",
  // No linked AI event, so the page's rationale lookup returns early rather
  // than issuing a query — the notice is what is under test here.
  aiEventId: null,
  updatedBy: "user-1",
  costCents: 180_000,
  customerPriceCents: 180_000,
  // Equal to `customerPriceCents` under `line_markup` -- see
  // `EstimateLineWithAmounts`. The two only differ under `cost_plus`.
  allocatedPriceCents: 180_000,
};

const WITH_LINES: EstimateWithLines = {
  estimate: {
    id: "estimate-1",
    companyId: "company-1",
    createdAt: new Date("2026-08-01T00:00:00Z"),
    updatedAt: new Date("2026-08-01T00:00:00Z"),
    propertyId: "property-1",
    leadId: null,
    createdBy: "user-1",
    jobType: "replacement",
    measurementReportId: null,
    revision: 1,
    status: "draft",
    taxRateBps: 0,
    draftStatus: "ready",
    draftError: null,
    // Migration 0050's neutral pricing row, spelled out because the fixture
    // is a whole `estimate` row: `line_markup` + no overhead + no
    // contingency + no profit is what every existing estimate carries, and
    // it prices exactly as it did before feature 002 (FR-038b).
    pricingMode: "line_markup",
    overheadMethod: "none",
    overheadRateCentsPerHour: 0,
    overheadBps: 0,
    profitMethod: "markup",
    profitBps: 0,
    contingencyBps: 0,
    taxBasis: "full_subtotal",
    deletedAt: null,
  },
  lines: [LINE],
  totals: {
    subtotalCents: 180_000,
    taxBaseCents: 180_000,
    taxCents: 0,
    totalCents: 180_000,
    totalCostCents: 180_000,
    totalLaborCostCents: 180_000,
    totalLaborHours: 0,
    grossProfitCents: 0,
    marginBps: 0,
    // Zero under `line_markup`, always: the margin lives on the lines and
    // contracts/api.md §1 step 18 says the estimate-level three are 0 there.
    contingencyCents: 0,
    overheadCents: 0,
    burdenedCostCents: 180_000,
    profitCents: 0,
    alternateTotalCents: 0,
    optionalTotalCents: 0,
    unitPriceTotalCents: 0,
    linePriceCents: [180_000],
    lineCount: 1,
  },
};

beforeEach(() => {
  vi.clearAllMocks();
  h.requireSession.mockResolvedValue({ userId: "user-1", companyId: "company-1", role: "owner_office" });
  h.getWithLines.mockResolvedValue(WITH_LINES);
});

async function render(searchParams: Record<string, string> = {}): Promise<string> {
  const element = await EstimateReviewPage({
    params: Promise.resolve({ id: "estimate-1" }),
    searchParams: Promise.resolve(searchParams),
  });
  return renderToStaticMarkup(element);
}

describe("the AI draft review screen, rendered", () => {
  it("prints the moved-cost notice when `editLine` carried the two figures across the redirect", async () => {
    const text = visibleText(await render({ costMovedLineId: "line-1", costMovedFrom: "8000", costMovedTo: "9000" }));

    expect(text).toContain("The catalog price moved under this line");
    expect(text).toContain("Install Labor");
    expect(text).toContain("$80.00");
    expect(text).toContain("$90.00");
    expect(text).toContain("up $10.00");
  });

  it("prints no such notice on an ordinary visit", async () => {
    const text = visibleText(await render());

    // The screen still renders — this is the absence of the notice, not the
    // absence of the page.
    expect(text).toContain("AI draft review");
    expect(text).not.toContain("The catalog price moved under this line");
  });

  it("prints no such notice for a figure that is not whole non-negative cents", async () => {
    for (const [from, to] of [
      ["oops", "9000"],
      ["8000", "-1"],
      ["8000", "90.5"],
      [" ", "9000"],
    ]) {
      const text = visibleText(await render({ costMovedLineId: "line-1", costMovedFrom: from, costMovedTo: to }));
      expect(text, `?costMovedFrom=${from}&costMovedTo=${to} must not print a notice`).not.toContain(
        "The catalog price moved under this line",
      );
    }
  });

  /**
   * H1 — WHICH OF THE TWO PRICES THIS SCREEN PRINTS.
   *
   * Under `cost_plus` a line's own `customerPriceCents` is BARE COST: every
   * line's markup is zero and the margin is recovered at the estimate,
   * reaching the line only as its share of the allocated subtotal
   * (contracts/api.md §1 step 18). Both fields are on the row and either one
   * renders green, so nothing here could tell them apart until this case.
   */
  it("prints each line's ALLOCATED price, not its bare cost, on a cost-plus estimate", async () => {
    h.getWithLines.mockResolvedValue(COST_PLUS);

    const text = visibleText(await render());

    // The fixture, checked against itself first: the printed column adds up
    // to the subtotal, which is the whole claim (SC-004).
    expect(COST_PLUS.lines.reduce((sum, line) => sum + line.allocatedPriceCents, 0)).toBe(COST_PLUS.totals.subtotalCents);
    expect(text).toContain("$1,320.00");
    expect(text).toContain("$660.00");
    // ...and never the bare-cost figures, which is what it used to print.
    expect(text).not.toContain("$1,000.00");
    expect(text).not.toContain("$500.00");
  });

  it("prints the allocated price in the printing block too, where the values land while a draft runs", async () => {
    // The SECOND of this page's two price readers (`printedRows`), which
    // renders only while a draft is in flight — the same swap, on the same
    // screen, in a block the case above cannot reach.
    h.getWithLines.mockResolvedValue({
      ...COST_PLUS,
      estimate: { ...COST_PLUS.estimate, draftStatus: "drafting" },
    });

    const text = visibleText(await render());

    expect(text).toContain("$1,320.00");
    expect(text).toContain("$660.00");
    expect(text).not.toContain("$1,000.00");
    expect(text).not.toContain("$500.00");
  });

  /**
   * L-5 — WHAT A STRUCK LINE PRINTS IN THE PRICE COLUMN.
   *
   * `getWithLines` excludes a rejected line from the allocation, so its
   * `allocatedPriceCents` is 0 and this column printed "$0.00". That is the
   * right arithmetic and the wrong sentence: in a Price column, on a row that
   * offers "Put back" beside it, $0.00 reads as a line worth nothing rather
   * than a line that is not in this bid. It prints a dash instead — the idiom
   * the confidence cell on the same row already uses for "no figure here" —
   * and the reason is in the accessible name rather than in a legend.
   */
  it("prints a dash, not $0.00, for a struck line", async () => {
    h.getWithLines.mockResolvedValue({
      ...WITH_LINES,
      lines: [
        LINE,
        {
          ...LINE,
          id: "line-struck",
          position: 2,
          description: "Struck line",
          reviewState: "rejected" as const,
          confidence: "high" as const,
          allocatedPriceCents: 0,
        },
      ],
    });

    const html = await render();
    const struckRow = html.split("<tr").find((row) => row.includes("Struck line"))!;

    expect(struckRow).toContain("Put back");
    expect(struckRow).not.toContain("$0.00");
    expect(struckRow).toContain("—");
    expect(visibleText(html)).toContain("struck — not in this estimate's total");
    // The live line beside it still prints its price, so this is the struck
    // row's treatment and not the column going blank.
    expect(visibleText(html)).toContain("$1,800.00");
  });
});

/**
 * A cost-plus estimate, hand-derived (contracts/api.md §1 steps 12-18):
 *
 *   12 direct      100 000 + 50 000                = 150 000
 *   14 contingency 0 bps                           =       0
 *   15 overhead    percent_of_cost 1000 bps of 150 000
 *                                                  =  15 000
 *   16 burdened    150 000 + 0 + 15 000            = 165 000
 *   17 profit      markup 2000 bps of 165 000      =  33 000
 *      subtotal    165 000 + 33 000                = 198 000
 *   18 allocation  198 000 x 100 000/150 000       = 132 000
 *                  198 000 x  50 000/150 000       =  66 000
 *   22 gross       198 000 - 150 000               =  48 000
 *      margin_bps  round(48 000 x 10000/198 000)   =    2424
 *
 * Each line's own `customerPriceCents` is its cost — a cost-plus line carries
 * no markup — so the two fields differ by $3,200.00 across two lines.
 */
const COST_PLUS: EstimateWithLines = {
  estimate: {
    ...WITH_LINES.estimate,
    pricingMode: "cost_plus",
    overheadMethod: "percent_of_cost",
    overheadBps: 1000,
    profitMethod: "markup",
    profitBps: 2000,
  },
  lines: [
    { ...LINE, id: "line-1", description: "Tear-off", quantity: 10, unitCostCents: 10_000, materialCostCents: 0, laborCostCents: 10_000, costCents: 100_000, customerPriceCents: 100_000, allocatedPriceCents: 132_000 },
    { ...LINE, id: "line-2", position: 2, description: "Ridge cap", quantity: 5, unitCostCents: 10_000, materialCostCents: 10_000, laborCostCents: 0, costCents: 50_000, customerPriceCents: 50_000, allocatedPriceCents: 66_000 },
  ],
  totals: {
    ...WITH_LINES.totals,
    subtotalCents: 198_000,
    taxBaseCents: 198_000,
    taxCents: 0,
    totalCents: 198_000,
    totalCostCents: 150_000,
    totalLaborCostCents: 100_000,
    grossProfitCents: 48_000,
    marginBps: 2424,
    overheadCents: 15_000,
    burdenedCostCents: 165_000,
    profitCents: 33_000,
    linePriceCents: [132_000, 66_000],
    lineCount: 2,
  },
};

/**
 * T107 / known-limitations 1.36 — THE SERVER'S VERDICT, ON A SCREEN.
 *
 * `ai_event.suggestion_review` has been written on every draft since T101/T102
 * and read by nothing, so the governance was complete and invisible: when the
 * model claims to have observed a measurement the report does not record, the
 * server refuses to price from it AND holds every line whose conditions turn
 * on that field at low confidence — and an estimator saw a line marked low,
 * with a rationale that reads perfectly well, and no way at all to learn why.
 *
 * Deleting the whole block, or passing `null` for the review, left the entire
 * gate green before this. Each case below names one of the four things the
 * column records, because each is a different sentence a contractor needs.
 */
describe("what the AI suggested, and what the server did", () => {
  const DRAFTED_LINE: EstimateLineWithAmounts = { ...LINE, aiEventId: "event-1", confidence: "low" as const };

  function withReview(review: unknown, overrides: Partial<EstimateWithLines["estimate"]> = {}): void {
    h.getWithLines.mockResolvedValue({
      ...WITH_LINES,
      estimate: { ...WITH_LINES.estimate, ...overrides },
      lines: [DRAFTED_LINE],
    });
    // One mocked `withCompany` serves both reads on this page. The rationale
    // lookup finds no parsable `output` here and returns an empty map, which
    // is what isolates these cases to the block under test.
    h.withCompany.mockResolvedValue([
      { id: "event-1", output: null, createdAt: new Date("2026-08-02T00:00:00Z"), suggestionReview: review },
    ]);
  }

  const EMPTY_REVIEW = {
    modifierCodes: { suggested: [], accepted: [], rejected: [], appliedUnsuggested: [] },
    measurementSuggestions: [],
  };

  it("says why a line is held when the model observed a measurement nobody has confirmed", async () => {
    withReview(
      {
        ...EMPTY_REVIEW,
        measurementSuggestions: [
          { field: "layer_count", value: 2, status: "awaiting_confirmation", heldLineCount: 3, recordedValue: null },
        ],
      },
      { measurementReportId: "report-1" },
    );

    const html = await render();
    const text = visibleText(html);

    expect(text).toContain("What the AI suggested, and what the server did");
    expect(text).toContain("layer count");
    expect(text).toContain("3 lines held");
    expect(text).toContain("Nothing was priced from this.");
    expect(text).toContain("held at low confidence because a site condition could not be checked without it");
    // The confirmation has a front door, and it is the measurement report —
    // where saving clears the verification, which is the whole point.
    expect(html).toContain('href="/properties/property-1/measurement"');
    expect(text).toContain("verification, so somebody has to verify it again");
  });

  it("does not offer the confirmation route for a field the report already records", async () => {
    withReview(
      {
        ...EMPTY_REVIEW,
        measurementSuggestions: [
          { field: "squares", value: 41, status: "already_recorded", heldLineCount: 0, recordedValue: 41 },
        ],
      },
      { measurementReportId: "report-1" },
    );

    const html = await render();
    const text = visibleText(html);

    expect(text).toContain("Already measured");
    expect(text).toContain("The price came off your number, not the model's.");
    // Offering a choice between the number a human entered and the number the
    // model guessed is how a verified measurement gets quietly replaced.
    expect(html).not.toContain('href="/properties/property-1/measurement"');
  });

  /**
   * REVIEW J, THE §5 RULING — "the AI agrees with you" and "the AI thinks your
   * report is wrong" were the same word, and the second is the most useful
   * thing this channel can say. Still no swap offered: the disagreement is
   * SAID, and the number a human entered is still the one that priced the job.
   */
  it("says so when the model's observation CONTRADICTS the report, rather than flattening it into agreement", async () => {
    withReview(
      {
        ...EMPTY_REVIEW,
        measurementSuggestions: [
          { field: "layer_count", value: 3, status: "already_recorded", heldLineCount: 0, recordedValue: 1 },
        ],
      },
      { measurementReportId: "report-1" },
    );

    const html = await render();
    const text = visibleText(html);

    expect(text).toContain("Disagrees with your report");
    expect(text).toContain("Your report records 1 and the model says it saw 3");
    expect(text).toContain("The price came off YOUR number");
    // And still no one-click swap.
    expect(html).not.toContain('href="/properties/property-1/measurement"');
  });

  it("prints the server's own reason for a condition it refused to apply", async () => {
    withReview({
      ...EMPTY_REVIEW,
      modifierCodes: {
        suggested: ["STEEP_GT"],
        accepted: [],
        rejected: [{ code: "STEEP_GT", reason: "this report records a pitch rise of 4, and the band starts at 8" }],
        appliedUnsuggested: [],
      },
    });

    const text = visibleText(await render());

    expect(text).toContain("Site conditions the model named");
    expect(text).toContain("STEEP_GT");
    expect(text).toContain("Not applied");
    expect(text).toContain("this report records a pitch rise of 4, and the band starts at 8");
  });

  it("says which bands the measurement earned that the model never mentioned", async () => {
    withReview({
      ...EMPTY_REVIEW,
      modifierCodes: { suggested: [], accepted: [], rejected: [], appliedUnsuggested: ["HIGH_2STORY"] },
    });

    const text = visibleText(await render());

    expect(text).toContain("Applied without the model asking");
    expect(text).toContain("HIGH_2STORY");
    expect(text).toContain("Every condition is decided against the report");
  });

  /**
   * A RE-DRAFT'S VERDICT SUPERSEDES THE ONE BEFORE IT, exactly as its lines do.
   *
   * Lines a human already inked keep the `ai_event_id` of the draft that
   * produced them, so an estimate that has been drafted twice carries two
   * events on screen at once. Reading the wrong one prints a verdict about a
   * roof nobody is looking at any more — and with one event in the fixture,
   * every case above passes whichever one is picked.
   */
  it("reads the newest run's verdict when an estimate has been drafted twice", async () => {
    h.getWithLines.mockResolvedValue({ ...WITH_LINES, lines: [DRAFTED_LINE, { ...DRAFTED_LINE, id: "line-2", aiEventId: "event-0" }] });
    h.withCompany.mockResolvedValue([
      {
        id: "event-0",
        output: null,
        createdAt: new Date("2026-08-01T00:00:00Z"),
        suggestionReview: {
          ...EMPTY_REVIEW,
          modifierCodes: { suggested: [], accepted: [], rejected: [], appliedUnsuggested: ["STALE_BAND"] },
        },
      },
      {
        id: "event-1",
        output: null,
        createdAt: new Date("2026-08-02T00:00:00Z"),
        suggestionReview: {
          ...EMPTY_REVIEW,
          modifierCodes: { suggested: [], accepted: [], rejected: [], appliedUnsuggested: ["CURRENT_BAND"] },
        },
      },
    ]);

    const text = visibleText(await render());

    expect(text).toContain("CURRENT_BAND");
    expect(text).not.toContain("STALE_BAND");
  });

  /**
   * REVIEW J MEDIUM 1 - the lines the server REFUSED to write.
   *
   * FR-042 wants every rejected AI suggestion recorded with its reason, and a
   * line the server would not write is the plainest one there is. It reached
   * `logger.info` and nothing else, so the model proposed ten lines, nine
   * landed, and a contractor asking "why is there no decking line" had no
   * answer at all.
   */
  it("names the lines the server refused to write, and why", async () => {
    withReview({
      ...EMPTY_REVIEW,
      droppedLines: [
        { priceBookItemId: "item-9", reason: "line_type_not_ai_assignable" },
        { priceBookItemId: "item-404", reason: "unknown_item" },
      ],
    });

    const text = visibleText(await render());

    expect(text).toContain("Lines the server would not write");
    expect(text).toContain("item-9");
    expect(text).toContain("allowance, an alternate or an optional");
    expect(text).toContain("item-404");
    expect(text).toContain("not in your catalog");
  });

  it("says how many lines were forced down for a runaway quantity", async () => {
    withReview({ ...EMPTY_REVIEW, clampedLineCount: 2 });

    const text = visibleText(await render());

    expect(text).toContain("Lines the server would not write");
    expect(text).toContain("2 lines are marked low confidence");
    expect(text).toContain("more than ten times");
  });

  it("says a measurement value it could not read was still recorded", async () => {
    withReview({
      ...EMPTY_REVIEW,
      measurementSuggestions: [{ field: "layer_count", value: null, status: "unreadable_value", heldLineCount: 0 }],
    });

    const text = visibleText(await render());

    expect(text).toContain("layer count");
    expect(text).toContain("Unreadable");
    expect(text).toContain("could not be read");
  });

  it("draws nothing at all when the draft suggested and observed nothing", async () => {
    withReview(EMPTY_REVIEW);

    const text = visibleText(await render());

    expect(text).not.toContain("What the AI suggested, and what the server did");
  });

  /**
   * A `jsonb` column comes back as `unknown`, and a row written by an older
   * shape must make this block say LESS rather than say something wrong.
   */
  it("draws nothing when the stored verdict does not parse", async () => {
    withReview({ modifierCodes: "not an object" });

    const text = visibleText(await render());

    expect(text).not.toContain("What the AI suggested, and what the server did");
  });
});

/**
 * REVIEW J HIGH 2 — THE MODEL'S ACCOUNT OF ITSELF, AND WHAT HAPPENS WHEN THE
 * RECORD IT IS STORED IN PREDATES THE READER.
 *
 * `loadRationaleByLineId` re-parses `ai_event.output` on every render of this
 * screen. It used to do that with `estimateDraftOutputSchema` — the WRITE-side
 * contract — and `continue` past a failure. T099 renamed the model's `quantity`
 * field to `base_quantity`, so on the day that deployed, every AI draft made
 * before it lost its per-line rationale here: no log line, nothing on the page,
 * and a line that looked exactly like one the model had no reason for.
 * Constitution II makes the rationale the thing an estimator reviews the line
 * AGAINST, so losing it silently is not cosmetic.
 *
 * Two cases, because there are two failure modes and they are different facts:
 * a blob in the OLD shape must still yield its rationale, and a blob this
 * screen genuinely cannot read must SAY so.
 */
describe("the rationale on a stored draft, including one written by an older shape", () => {
  const DRAFTED_LINE: EstimateLineWithAmounts = { ...LINE, aiEventId: "event-1" };

  function withOutput(output: unknown): void {
    h.getWithLines.mockResolvedValue({ ...WITH_LINES, lines: [DRAFTED_LINE] });
    h.withCompany.mockResolvedValue([
      { id: "event-1", output, createdAt: new Date("2026-08-02T00:00:00Z"), suggestionReview: null },
    ]);
  }

  it("still shows the rationale from a blob written before the base_quantity rename", async () => {
    // Exactly what a pre-T099 draft stored: `quantity`, and no `base_quantity`,
    // `quantity_basis`, `line_type` or `measurement_refs` at all.
    withOutput({
      lines: [
        {
          price_book_item_id: "item-1",
          quantity: 63,
          rationale: "20 squares x 3 bundles/sq + waste",
          confidence: "high",
        },
      ],
    });

    const text = visibleText(await render());

    expect(text).toContain("20 squares x 3 bundles/sq + waste");
    expect(text).not.toContain("recorded in an older format");
  });

  it("shows the rationale from a blob in the current shape", async () => {
    withOutput({
      lines: [
        {
          price_book_item_id: "item-1",
          base_quantity: 60,
          quantity_basis: "assembly_formula",
          line_type: "standard",
          measurement_refs: ["squares"],
          rationale: "20 squares x 3 bundles/sq, pre-waste",
          confidence: "high",
        },
      ],
      modifier_codes_suggested: [],
      conditions_observed: {},
      scope_notes: [],
      exclusions: [],
      unknowns: [],
    });

    const text = visibleText(await render());

    expect(text).toContain("20 squares x 3 bundles/sq, pre-waste");
  });

  /**
   * DEGRADES VISIBLY, which is the half that was missing. An unreadable record
   * and a model that said nothing are different facts, and before this they
   * rendered identically — as nothing at all.
   */
  it("says so, on the line, when the stored record cannot be read at all", async () => {
    withOutput({ lines: "not an array" });

    const text = visibleText(await render());

    expect(text).toContain("recorded in an older format");
    expect(text).toContain("cannot be shown");
  });

  it("says nothing extra on a line that never came from an AI draft", async () => {
    // `aiEventId: null` — the ordinary manual line. The absence of a rationale
    // here is not a failure and must not be dressed up as one.
    h.getWithLines.mockResolvedValue(WITH_LINES);
    h.withCompany.mockResolvedValue([]);

    const text = visibleText(await render());

    expect(text).not.toContain("recorded in an older format");
    expect(text).not.toContain("Why?");
  });
});
