/**
 * T071/T073/T074 — the bid actions' own wiring, driven with the domain and
 * the job queue mocked. Three properties live HERE and nowhere else:
 *
 *   1. the hash handed to `submitBid` / `recordBidDelivery` is the hash of
 *      the document the action itself assembled — never a form field;
 *   2. the email job is enqueued exactly when the method is email, with the
 *      delivery row the domain returned;
 *   3. a domain refusal (the compliance refusal included) reaches the page
 *      as a `?error=` redirect carrying the domain's own sentence.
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
  requireSession: vi.fn(async () => ({ userId: "u1", companyId: "c1", role: "owner_office" })),
}));

const h = vi.hoisted(() => ({
  submitBid: vi.fn(),
  recordBidDelivery: vi.fn(),
  listScopeStatements: vi.fn(),
  reorderScopeStatements: vi.fn(),
  renderBidDocument: vi.fn(),
  enqueueBidPackageDeliver: vi.fn(),
}));

vi.mock("@/modules/bidding", async () => {
  const actual = await vi.importActual<typeof import("@/modules/bidding")>("@/modules/bidding");
  return {
    ...actual,
    submitBid: h.submitBid,
    recordBidDelivery: h.recordBidDelivery,
    listScopeStatements: h.listScopeStatements,
    reorderScopeStatements: h.reorderScopeStatements,
  };
});
vi.mock("@/modules/bidding/render", async () => {
  const actual = await vi.importActual<typeof import("@/modules/bidding/render")>("@/modules/bidding/render");
  return { ...actual, renderBidDocument: h.renderBidDocument };
});
vi.mock("@/jobs/bidding", () => ({ enqueueBidPackageDeliver: h.enqueueBidPackageDeliver }));

import { BidDomainError } from "@/modules/bidding";
import { moveScopeStatementAction, resendBidEmailAction, submitBidAction } from "./actions";

const BID_ID = "11111111-1111-4111-8111-111111111111";

function form(entries: Record<string, string>): FormData {
  const data = new FormData();
  data.set("bidPackageId", BID_ID);
  for (const [key, value] of Object.entries(entries)) data.set(key, value);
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
  h.renderBidDocument.mockResolvedValue({ document: { letterhead: {} }, documentHash: "sha256:assembled" });
  h.submitBid.mockResolvedValue({ submittedAt: new Date(), bidDeliveryId: "delivery-1" });
  h.recordBidDelivery.mockResolvedValue({ bidDeliveryId: "delivery-2" });
});

describe("submitBidAction", () => {
  it("submits with the hash of the document it assembled, and enqueues the email job with the delivery the domain returned", async () => {
    const url = await redirectedTo(() =>
      submitBidAction(form({ method: "email", recipient: "bids@turner.example" })),
    );

    expect(h.submitBid).toHaveBeenCalledWith(expect.objectContaining({ role: "owner_office" }), {
      bidPackageId: BID_ID,
      method: "email",
      recipient: "bids@turner.example",
      documentHash: "sha256:assembled",
    });
    expect(h.enqueueBidPackageDeliver).toHaveBeenCalledWith({
      companyId: "c1",
      bidPackageId: BID_ID,
      bidDeliveryId: "delivery-1",
    });
    expect(url).toBe(`/bids/${BID_ID}`);
  });

  it("enqueues nothing for a download — the person already has the document", async () => {
    await redirectedTo(() => submitBidAction(form({ method: "download" })));

    expect(h.submitBid).toHaveBeenCalled();
    expect(h.enqueueBidPackageDeliver).not.toHaveBeenCalled();
  });

  it("carries the domain's refusal — the compliance refusal included — to the page verbatim, and enqueues nothing", async () => {
    h.submitBid.mockRejectedValue(
      new BidDomainError(
        "Bid package cannot be submitted:\n  - there is no compliance document record to check them against.",
        "not_ready",
      ),
    );

    const url = await redirectedTo(() => submitBidAction(form({ method: "download" })));

    expect(url).toContain(`/bids/${BID_ID}?error=`);
    expect(decodeURIComponent(url)).toContain("no compliance document record");
    expect(h.enqueueBidPackageDeliver).not.toHaveBeenCalled();
  });
});

describe("resendBidEmailAction", () => {
  it("records the re-send with the assembled hash and enqueues the job on the NEW delivery row", async () => {
    await redirectedTo(() => resendBidEmailAction(form({ recipient: "second@gc.example" })));

    expect(h.recordBidDelivery).toHaveBeenCalledWith(expect.objectContaining({ role: "owner_office" }), {
      bidPackageId: BID_ID,
      method: "email",
      recipient: "second@gc.example",
      documentHash: "sha256:assembled",
    });
    expect(h.enqueueBidPackageDeliver).toHaveBeenCalledWith({
      companyId: "c1",
      bidPackageId: BID_ID,
      bidDeliveryId: "delivery-2",
    });
  });
});

describe("moveScopeStatementAction", () => {
  it("hands the domain the WHOLE permutation with the two neighbours swapped", async () => {
    h.listScopeStatements.mockResolvedValue({
      inclusion: [],
      exclusion: [{ id: "a" }, { id: "b" }, { id: "c" }],
      clarification: [],
      assumption: [],
    });

    await redirectedTo(() =>
      moveScopeStatementAction(form({ kind: "exclusion", scopeStatementId: "b", direction: "down" })),
    );

    expect(h.reorderScopeStatements).toHaveBeenCalledWith(expect.anything(), {
      bidPackageId: BID_ID,
      kind: "exclusion",
      orderedIds: ["a", "c", "b"],
    });
  });

  it("does nothing at the edge — the first statement cannot move up", async () => {
    h.listScopeStatements.mockResolvedValue({
      inclusion: [],
      exclusion: [{ id: "a" }, { id: "b" }],
      clarification: [],
      assumption: [],
    });

    await redirectedTo(() =>
      moveScopeStatementAction(form({ kind: "exclusion", scopeStatementId: "a", direction: "up" })),
    );

    expect(h.reorderScopeStatements).not.toHaveBeenCalled();
  });
});
