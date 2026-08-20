/**
 * THE "CREATE PROPOSAL" BUTTON, DRIVEN.
 *
 * Group F's C1 argument names four places that together make "a line included
 * in a tier and charged at zero" unreachable, and the fourth is this action:
 * the starter option it seeds must contain base-bid lines and nothing else,
 * so the button cannot hand `createProposal` an option the domain refuses.
 *
 * Nothing tested it. `createProposalFromEstimateAction` had no test at all —
 * its only appearance anywhere was `estimates/[id]/page.test.tsx`, which
 * mocks it out — and deleting `&& eligibleForProposalOption(line.lineType)`
 * survived eight files and eighty tests (re-review mutation X3). What the
 * mutant costs is not money but the flow: a residential estimator with one
 * alternate on the estimate presses the button and lands back on the estimate
 * carrying `Line 2 "..." is an alternate ...` where a working proposal should
 * be, with nothing to do about it from that screen.
 *
 * `eligibleForProposalOption` is the REAL one — mocking it would test the
 * mock. Only `createProposal` is replaced, so the assertion can be on the
 * option the button actually composes.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { EstimateLineType } from "@/db/schema/estimate";
import type { getWithLines as GetWithLines } from "@/modules/estimate";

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
}));

const { getWithLinesMock, createProposalMock } = vi.hoisted(() => ({
  getWithLinesMock: vi.fn(),
  createProposalMock: vi.fn(),
}));

vi.mock("@/modules/estimate", async () => {
  const actual = await vi.importActual<typeof import("@/modules/estimate")>("@/modules/estimate");
  return { ...actual, getWithLines: getWithLinesMock };
});
vi.mock("@/modules/proposal", async () => {
  const actual = await vi.importActual<typeof import("@/modules/proposal")>("@/modules/proposal");
  return { ...actual, createProposal: createProposalMock };
});

import { ProposalDomainError } from "@/modules/proposal";
import { createProposalFromEstimateAction } from "./actions";

const ESTIMATE_ID = "11111111-1111-4111-8111-111111111111";

interface LineStub {
  id: string;
  lineType: EstimateLineType;
  reviewState?: "unreviewed" | "accepted" | "edited" | "rejected";
}

/** Only the three fields the action reads; the rest of `EstimateLineWithAmounts` is irrelevant to seeding. */
function withLines(lines: LineStub[]): void {
  getWithLinesMock.mockResolvedValue({
    estimate: { id: ESTIMATE_ID },
    lines: lines.map((line, index) => ({
      id: line.id,
      position: index + 1,
      description: `Line ${index + 1}`,
      lineType: line.lineType,
      reviewState: line.reviewState ?? "accepted",
    })),
    totals: {},
  } as unknown as Awaited<ReturnType<typeof GetWithLines>>);
}

function form(): FormData {
  const data = new FormData();
  data.set("estimateId", ESTIMATE_ID);
  return data;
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
  createProposalMock.mockResolvedValue({ id: "proposal-1", shareToken: "token-1" });
});

describe("createProposalFromEstimateAction", () => {
  it("seeds the starter tier from base-bid lines only, and leaves the rest on the estimate", async () => {
    withLines([
      { id: "line-standard", lineType: "standard" },
      { id: "line-alternate", lineType: "alternate" },
      { id: "line-optional", lineType: "optional" },
      { id: "line-unit-price", lineType: "unit_price" },
      { id: "line-note", lineType: "note" },
      { id: "line-allowance", lineType: "allowance" },
      { id: "line-rejected", lineType: "standard", reviewState: "rejected" },
    ]);

    const url = await redirectedTo(() => createProposalFromEstimateAction(form()));

    expect(createProposalMock).toHaveBeenCalledTimes(1);
    const params = createProposalMock.mock.calls[0]![2];
    // `standard` and `allowance` are the base bid. The other four are on the
    // bid form, and a tier holding one is refused by name.
    expect(params.options).toEqual([
      { tier: "good", title: "Good", includedLineIds: ["line-standard", "line-allowance"], upgradeLineIds: [] },
    ]);
    expect(url).toBe("/proposals/proposal-1");
  });

  it("says what to do rather than raising a domain refusal when nothing but out-of-base lines is on the estimate", async () => {
    withLines([
      { id: "line-alternate", lineType: "alternate" },
      { id: "line-note", lineType: "note" },
    ]);

    const url = await redirectedTo(() => createProposalFromEstimateAction(form()));

    expect(createProposalMock).not.toHaveBeenCalled();
    expect(url.startsWith(`/estimates/${ESTIMATE_ID}?error=`)).toBe(true);
    expect(decodeURIComponent(url)).toContain("Add at least one standard or allowance line");
  });

  it("carries a domain refusal back to the estimate as a message", async () => {
    withLines([{ id: "line-standard", lineType: "standard" }]);
    createProposalMock.mockRejectedValue(
      new ProposalDomainError("This company has not configured its contract terms yet", "terms_not_configured"),
    );

    const url = await redirectedTo(() => createProposalFromEstimateAction(form()));

    expect(decodeURIComponent(url)).toContain("has not configured its contract terms");
  });
});
