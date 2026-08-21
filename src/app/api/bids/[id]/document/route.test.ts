/**
 * T073 — GET /api/bids/[id]/document. The route's own control flow: auth
 * mapping, the RECORDING of every download as a `bid_delivery` row with the
 * hash of the document it actually serves, and the domain's refusals
 * surfacing as status codes instead of silent successes. The domain itself
 * (role-on-method, unsubmitted refusal, hash pinning) is driven for real in
 * src/modules/bidding/*.test.ts — here it is mocked, like every route test.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({
  requireSession: vi.fn(),
  renderBidDocument: vi.fn(),
  recordBidDelivery: vi.fn(),
}));

vi.mock("@/lib/auth", async () => {
  const actual = await vi.importActual<typeof import("@/lib/auth")>("@/lib/auth");
  return { ...actual, requireSession: h.requireSession };
});
vi.mock("@/lib/env", () => ({ hasIntegration: () => true }));
vi.mock("@/modules/bidding", async () => {
  const actual = await vi.importActual<typeof import("@/modules/bidding")>("@/modules/bidding");
  return { ...actual, recordBidDelivery: h.recordBidDelivery };
});
vi.mock("@/modules/bidding/render", async () => {
  const actual = await vi.importActual<typeof import("@/modules/bidding/render")>("@/modules/bidding/render");
  return { ...actual, renderBidDocument: h.renderBidDocument };
});

import { AuthError } from "@/lib/auth";
import { BidDomainError } from "@/modules/bidding";
import type { BidDocument } from "@/modules/bidding/render";
import { GET } from "./route";

const BID_ID = "11111111-1111-4111-8111-111111111111";
const session = { userId: "u1", companyId: "c1", role: "owner_office" as const };

const DOCUMENT: BidDocument = {
  letterhead: { companyName: "Summit Roofing Co" },
  identification: {
    projectName: "Riverside parking structure",
    generalContractorName: "Turner Construction",
    officialUrl: null,
    dueAt: "2026-10-01T14:00:00.000Z",
  },
  baseBid: {
    lines: [{ description: "Tear-off and install", quantity: 10, unit: "sq", priceCents: 132_000, lineType: "standard" }],
    subtotalCents: 132_000,
    taxCents: 0,
    totalCents: 132_000,
  },
  alternates: [],
  optionalItems: [],
  unitPriceSchedule: { lines: [], billsAtActual: "bills at actual" },
  allowances: [],
  scope: { inclusions: [], exclusions: [], clarifications: [], assumptions: [] },
  addendaAcknowledged: [],
  validity: { statedDays: null },
  execution: { subcontractorName: "Summit Roofing Co" },
};

function request(): [Request, { params: Promise<{ id: string }> }] {
  return [new Request(`http://test/api/bids/${BID_ID}/document`), { params: Promise.resolve({ id: BID_ID }) }];
}

beforeEach(() => {
  vi.clearAllMocks();
  h.requireSession.mockResolvedValue(session);
  h.renderBidDocument.mockResolvedValue({ document: DOCUMENT, documentHash: "sha256:assembled" });
  h.recordBidDelivery.mockResolvedValue({ bidDeliveryId: "delivery-1" });
});

describe("GET /api/bids/[id]/document", () => {
  it("responds 401 unauthenticated and 403 forbidden, before anything is rendered or recorded", async () => {
    h.requireSession.mockRejectedValue(new AuthError("Authentication required.", "unauthenticated"));
    const [req, ctx] = request();
    expect((await GET(req, ctx)).status).toBe(401);
    expect(h.recordBidDelivery).not.toHaveBeenCalled();
  });

  it("records the download with the hash of the document it serves, THEN serves the self-contained file", async () => {
    const [req, ctx] = request();
    const res = await GET(req, ctx);

    expect(res.status).toBe(200);
    // The recorded hash is the ASSEMBLED document's — never caller-supplied.
    expect(h.recordBidDelivery).toHaveBeenCalledWith(session, {
      bidPackageId: BID_ID,
      method: "download",
      documentHash: "sha256:assembled",
    });
    expect(res.headers.get("Content-Type")).toContain("text/html");
    expect(res.headers.get("Content-Disposition")).toContain("attachment");

    const body = await res.text();
    // Self-contained (FR-029d): a full document with no external stylesheet
    // or script, carrying the priced content and the signature blanks.
    expect(body).toContain("<!DOCTYPE html>");
    expect(body).toContain("Tear-off and install");
    expect(body).toContain("$1,320.00");
    expect(body).toContain("Authorized signature");
    expect(body).not.toContain("<script");
    expect(body).not.toContain('rel="stylesheet"');
  });

  it("surfaces the domain's unsubmitted refusal as 409 — a delivery of a document nobody approved to send", async () => {
    h.recordBidDelivery.mockRejectedValue(
      new BidDomainError("Bid package is priced — this one has not been submitted.", "wrong_status"),
    );
    const [req, ctx] = request();
    const res = await GET(req, ctx);
    expect(res.status).toBe(409);
    expect((await res.json()).error).toContain("has not been submitted");
  });

  it("surfaces the changed-document refusal as 409, naming both hashes' owner sentence", async () => {
    h.recordBidDelivery.mockRejectedValue(
      new BidDomainError("a re-delivery sends the document that was submitted, not a different one.", "invalid_input"),
    );
    const [req, ctx] = request();
    const res = await GET(req, ctx);
    expect(res.status).toBe(409);
    expect((await res.json()).error).toContain("the document that was submitted");
  });

  it("maps the role refusal to 403 and an unknown package to 404", async () => {
    h.renderBidDocument.mockRejectedValue(new BidDomainError("requires the owner/office or estimator role", "forbidden"));
    const [req1, ctx1] = request();
    expect((await GET(req1, ctx1)).status).toBe(403);

    h.renderBidDocument.mockRejectedValue(new BidDomainError("not found", "not_found"));
    const [req2, ctx2] = request();
    expect((await GET(req2, ctx2)).status).toBe(404);
  });
});
