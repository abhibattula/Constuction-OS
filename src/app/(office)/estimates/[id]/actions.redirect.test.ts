/**
 * T043a / T043b — DOES THE SURFACE ACTUALLY SEND THE MOVEMENT?
 *
 * `costMovedSearch` is pure and tested on its own, and that is not enough. The
 * defect this group exists to prevent is not a malformed query string: it is a
 * caller that computes the movement and then quietly drops it on the way to
 * the screen. That is precisely what `editLine` did — the domain returned
 * `unitCostChange`, the action discarded it, and nothing went red until review
 * R-2 read the code.
 *
 * So both actions are driven here for real, with the domain call and Next's
 * `redirect` mocked, and the assertion is on the URL the estimator's browser
 * is actually sent to. Reverting either action to a plain `redirect(path(...))`
 * turns these red.
 *
 * `redirect` is modelled the way Next implements it — a throw, so control
 * never returns to the action — which is also what makes the "no movement"
 * case meaningful: the redirect still happens, to a URL with no parameters.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

class RedirectSignal extends Error {
  constructor(readonly url: string) {
    super(`redirect: ${url}`);
  }
}

vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));
vi.mock("next/navigation", () => ({
  redirect: (url: string) => {
    throw new RedirectSignal(url);
  },
}));
vi.mock("@/lib/auth", () => ({
  AuthError: class AuthError extends Error {},
  requireSession: vi.fn(async () => ({ userId: "u", companyId: "c", role: "owner_office" })),
  requireRole: vi.fn(async () => ({ userId: "u", companyId: "c", role: "owner_office" })),
}));

const { updateLineMock, editLineMock, setPricingModeMock, setEstimatePricingMock } = vi.hoisted(() => ({
  updateLineMock: vi.fn(),
  editLineMock: vi.fn(),
  setPricingModeMock: vi.fn(),
  setEstimatePricingMock: vi.fn(),
}));

vi.mock("@/modules/estimate", async () => {
  const actual = await vi.importActual<typeof import("@/modules/estimate")>("@/modules/estimate");
  return {
    ...actual,
    updateLine: updateLineMock,
    setPricingMode: setPricingModeMock,
    setEstimatePricing: setEstimatePricingMock,
  };
});
vi.mock("@/modules/estimate/dispositions", () => ({
  acceptAllHighConfidence: vi.fn(),
  acceptLine: vi.fn(),
  editLine: editLineMock,
  rejectLine: vi.fn(),
}));
// The builder's actions file imports the AI-draft job, which reaches the
// Inngest client; nothing here drives it.
vi.mock("@/jobs/estimate-draft", () => ({ requestAndEnqueueEstimateDraft: vi.fn() }));

import { EstimateDomainError } from "@/modules/estimate";
import { setEstimatePricingAction, setPricingModeAction, updateLineAction } from "./actions";
import { editLineAction } from "./review/actions";

const ESTIMATE_ID = "11111111-1111-4111-8111-111111111111";
const LINE_ID = "22222222-2222-4222-8222-222222222222";

/** The builder row's Save posts all five blanks on every submit. */
function builderForm(): FormData {
  const form = new FormData();
  form.set("estimateId", ESTIMATE_ID);
  form.set("estimateLineId", LINE_ID);
  form.set("description", "Install Labor");
  form.set("quantity", "21");
  form.set("unit", "sq");
  form.set("unitCostDollars", "75.00");
  form.set("markupPercent", "20");
  return form;
}

/** The review screen's "Change it" posts a quantity and a cost. */
function reviewForm(): FormData {
  const form = new FormData();
  form.set("estimateId", ESTIMATE_ID);
  form.set("estimateLineId", LINE_ID);
  form.set("quantity", "21");
  form.set("unitCostDollars", "75.00");
  return form;
}

async function redirectedTo(run: () => Promise<void>): Promise<string> {
  try {
    await run();
  } catch (error) {
    if (error instanceof RedirectSignal) return error.url;
    throw error;
  }
  throw new Error("the action returned without redirecting");
}

beforeEach(() => {
  vi.clearAllMocks();
});

describe("the builder's line Save (T043a)", () => {
  it("carries a unit-cost movement into the URL it redirects to", async () => {
    updateLineMock.mockResolvedValue({
      totals: {},
      // Group D's own measured figures: $75.00 a unit, catalog now $95.00.
      unitCostChange: { fromCents: 7500, toCents: 9500 },
    });

    const url = await redirectedTo(() => updateLineAction(builderForm()));

    expect(url.startsWith(`/estimates/${ESTIMATE_ID}?`)).toBe(true);
    const params = new URLSearchParams(url.slice(url.indexOf("?")));
    expect(params.get("costMovedLineId")).toBe(LINE_ID);
    expect(params.get("costMovedFrom")).toBe("7500");
    expect(params.get("costMovedTo")).toBe("9500");
  });

  it("redirects clean when nothing moved", async () => {
    updateLineMock.mockResolvedValue({ totals: {} });

    const url = await redirectedTo(() => updateLineAction(builderForm()));

    expect(url).toBe(`/estimates/${ESTIMATE_ID}`);
  });
});

/**
 * T077 — the pricing controls' own wiring. The domain is mocked; what lives
 * HERE is that the form's percent-and-dollar blanks reach the domain as
 * basis points and cents (a form that posted 10 and stored 10 bps would be
 * a hundredfold pricing error the page would render green), and that a
 * domain refusal reaches the page as the `?error=` redirect, verbatim.
 */
describe("the pricing controls (T077)", () => {
  it("switches the mode through the domain and redirects clean", async () => {
    setPricingModeMock.mockResolvedValue({ changed: true, totals: {} });

    const data = new FormData();
    data.set("estimateId", ESTIMATE_ID);
    data.set("pricingMode", "cost_plus");
    const url = await redirectedTo(() => setPricingModeAction(data));

    expect(setPricingModeMock).toHaveBeenCalledWith(expect.anything(), {
      estimateId: ESTIMATE_ID,
      pricingMode: "cost_plus",
    });
    expect(url).toBe(`/estimates/${ESTIMATE_ID}`);
  });

  it("carries the markup-conflict refusal to the page verbatim — the lines it names included", async () => {
    setPricingModeMock.mockRejectedValue(
      new EstimateDomainError(
        'Estimate cannot use cost-plus pricing while 2 line(s) carry a markup: line 1 "Tear-off" (20.00%).',
        "markup_conflict",
      ),
    );

    const data = new FormData();
    data.set("estimateId", ESTIMATE_ID);
    data.set("pricingMode", "cost_plus");
    const url = await redirectedTo(() => setPricingModeAction(data));

    expect(decodeURIComponent(url)).toContain('line 1 "Tear-off" (20.00%)');
  });

  it("turns percents into BASIS POINTS and dollars into CENTS before the domain sees them", async () => {
    setEstimatePricingMock.mockResolvedValue({ changed: true, totals: {} });

    const data = new FormData();
    data.set("estimateId", ESTIMATE_ID);
    data.set("overheadMethod", "per_labor_hour");
    data.set("overheadPercent", "10");
    data.set("overheadRatePerHourDollars", "95.50");
    data.set("profitMethod", "margin");
    data.set("profitPercent", "15.5");
    data.set("contingencyPercent", "5");
    data.set("taxBasis", "material_only");
    const url = await redirectedTo(() => setEstimatePricingAction(data));

    expect(setEstimatePricingMock).toHaveBeenCalledWith(expect.anything(), {
      estimateId: ESTIMATE_ID,
      patch: {
        overheadMethod: "per_labor_hour",
        overheadBps: 1000,
        overheadRateCentsPerHour: 9550,
        profitMethod: "margin",
        profitBps: 1550,
        contingencyBps: 500,
        taxBasis: "material_only",
      },
    });
    expect(url).toBe(`/estimates/${ESTIMATE_ID}`);
  });

  it("carries the domain's margin-bound refusal back to the page", async () => {
    setEstimatePricingMock.mockRejectedValue(
      new EstimateDomainError("A profit MARGIN of 100.00% has no price", "invalid_components"),
    );

    const data = new FormData();
    data.set("estimateId", ESTIMATE_ID);
    data.set("overheadMethod", "none");
    data.set("overheadPercent", "0");
    data.set("overheadRatePerHourDollars", "0");
    data.set("profitMethod", "margin");
    data.set("profitPercent", "100");
    data.set("contingencyPercent", "0");
    data.set("taxBasis", "full_subtotal");
    const url = await redirectedTo(() => setEstimatePricingAction(data));

    expect(decodeURIComponent(url)).toContain("has no price");
  });
});

describe("the AI review screen's Change it (T043b)", () => {
  it("carries a unit-cost movement into the URL it redirects to", async () => {
    // The likeliest place in the product for a quantity to get nudged, which
    // is why `editLine` threads the movement through at all.
    editLineMock.mockResolvedValue({ totals: {}, unitCostChange: { fromCents: 7500, toCents: 9500 } });

    const url = await redirectedTo(() => editLineAction(reviewForm()));

    expect(url.startsWith(`/estimates/${ESTIMATE_ID}/review?`)).toBe(true);
    const params = new URLSearchParams(url.slice(url.indexOf("?")));
    expect(params.get("costMovedLineId")).toBe(LINE_ID);
    expect(params.get("costMovedFrom")).toBe("7500");
    expect(params.get("costMovedTo")).toBe("9500");
  });

  it("redirects clean when nothing moved", async () => {
    editLineMock.mockResolvedValue({ totals: {} });

    const url = await redirectedTo(() => editLineAction(reviewForm()));

    expect(url).toBe(`/estimates/${ESTIMATE_ID}/review`);
  });
});
