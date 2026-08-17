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

const { updateLineMock, editLineMock } = vi.hoisted(() => ({
  updateLineMock: vi.fn(),
  editLineMock: vi.fn(),
}));

vi.mock("@/modules/estimate", async () => {
  const actual = await vi.importActual<typeof import("@/modules/estimate")>("@/modules/estimate");
  return { ...actual, updateLine: updateLineMock };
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

import { updateLineAction } from "./actions";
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
