/**
 * T078 — the full commercial lifecycle, end to end on real pglite:
 * invited -> bidding -> priced -> submitted -> awarded, with an addendum
 * arriving MID-FLIGHT (after pricing, before submission) and a second one
 * arriving after submission — because a GC issuing addenda is the normal
 * case, and the lifecycle has to absorb both without a person unsticking it.
 */
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { bidAddendum, bidDelivery, bidPackage } from "@/db/schema/bidding";
import { withCompany } from "@/db/tenancy";
import { createBiddingFixture, makeEstimate, type BiddingFixture } from "@/test/bidding-fixtures";
import {
  acknowledgeAddendum,
  attachEstimate,
  beginBidding,
  BidDomainError,
  createBidPackage,
  recordAddendum,
  recordOutcome,
  recordSubcontract,
  submitBid,
  type ComplianceGate,
} from "./index";
import { renderBidDocument } from "./render";

let fx: BiddingFixture;
const cleanCompliance: ComplianceGate = async () => ({ available: true, expired: [], missing: [] });

async function refusal(fn: () => Promise<unknown>): Promise<BidDomainError> {
  try {
    await fn();
  } catch (error) {
    if (error instanceof BidDomainError) return error;
    throw error;
  }
  throw new Error("expected a BidDomainError and the call succeeded");
}

beforeAll(async () => {
  fx = await createBiddingFixture("bid-e2e");
});

afterAll(async () => {
  await fx.close();
});

describe("invited -> bidding -> priced -> submitted -> awarded, with an addendum mid-flight", () => {
  it("drives the whole lifecycle through the domain, refusing at exactly the moments it should", async () => {
    // --- invited ---------------------------------------------------------
    const { bidPackageId } = await createBidPackage(
      fx.owner,
      {
        generalContractorName: "Skanska",
        projectName: "Riverside parking structure",
        dueAt: new Date("2026-11-01T14:00:00.000Z"),
      },
      fx.testDb.db,
    );
    const statusOf = async () => {
      const [row] = await withCompany(
        fx.companyId,
        (tx) => tx.select().from(bidPackage).where(eq(bidPackage.id, bidPackageId)),
        fx.testDb.db,
      );
      return row!;
    };
    expect((await statusOf()).status).toBe("invited");

    // --- bidding ---------------------------------------------------------
    await beginBidding(fx.estimator, { bidPackageId }, fx.testDb.db);
    expect((await statusOf()).status).toBe("bidding");

    // --- priced ----------------------------------------------------------
    const { estimateId } = await makeEstimate(fx, fx.ownerId, [{ quantity: 10 }, { quantity: 4 }]);
    await attachEstimate(fx.estimator, { bidPackageId, estimateId }, fx.testDb.db);
    expect((await statusOf()).status).toBe("priced");

    // --- the addendum arrives MID-FLIGHT: after pricing, before submission -
    const midFlight = await recordAddendum(
      fx.estimator,
      { bidPackageId, number: "2A", summary: "Deck detail revised at grid line 4" },
      fx.testDb.db,
    );
    // Recorded after the estimate was priced, so somebody has to decide
    // whether the number still holds (FR-026)...
    expect(midFlight.requiresReprice).toBe(true);
    expect(midFlight.recordedAfterSubmission).toBe(false);

    // ...and until it is acknowledged, submission is refused NAMING IT
    // (FR-025, SC-006).
    const { documentHash: prematureHash } = await renderBidDocument(fx.owner, bidPackageId, fx.testDb.db);
    const unacknowledged = await refusal(() =>
      submitBid(
        fx.owner,
        { bidPackageId, method: "download", documentHash: prematureHash },
        fx.testDb.db,
        { complianceGate: cleanCompliance },
      ),
    );
    expect(unacknowledged.code).toBe("not_ready");
    expect(unacknowledged.message).toContain("Addendum 2A");

    // --- the re-price: a new approved revision is attached ---------------
    const { estimateId: repricedId } = await makeEstimate(fx, fx.ownerId, [{ quantity: 12 }, { quantity: 4 }]);
    await attachEstimate(fx.estimator, { bidPackageId, estimateId: repricedId }, fx.testDb.db);
    const [addendumAfterReprice] = await withCompany(
      fx.companyId,
      (tx) => tx.select().from(bidAddendum).where(eq(bidAddendum.id, midFlight.addendumId)),
      fx.testDb.db,
    );
    // Attaching the new estimate IS the re-pricing, and FR-026's flag came
    // down with it.
    expect(addendumAfterReprice!.requiresReprice).toBe(false);

    await acknowledgeAddendum(fx.estimator, { addendumId: midFlight.addendumId }, fx.testDb.db);

    // --- submitted -------------------------------------------------------
    const { document, documentHash } = await renderBidDocument(fx.owner, bidPackageId, fx.testDb.db);
    // The document the GC gets acknowledges the addendum by the number the
    // GC put on it.
    expect(document.addendaAcknowledged.map((a) => a.number)).toEqual(["2A"]);

    const submitted = await submitBid(
      fx.owner,
      { bidPackageId, method: "email", recipient: "bids@skanska.example", documentHash },
      fx.testDb.db,
      { complianceGate: cleanCompliance, now: new Date("2026-10-20T15:00:00.000Z") },
    );
    const afterSubmit = await statusOf();
    expect(afterSubmit.status).toBe("submitted");
    expect(afterSubmit.submittedBy).toBe(fx.ownerId);
    const [delivery] = await withCompany(
      fx.companyId,
      (tx) => tx.select().from(bidDelivery).where(eq(bidDelivery.id, submitted.bidDeliveryId)),
      fx.testDb.db,
    );
    expect(delivery!.documentHash).toBe(documentHash);
    expect(delivery!.recipient).toBe("bids@skanska.example");

    // --- a LATE addendum does not invalidate the submission (FR-028a) ----
    const late = await recordAddendum(
      fx.owner,
      { bidPackageId, number: "3", summary: "Issued after bids were opened" },
      fx.testDb.db,
    );
    expect(late.recordedAfterSubmission).toBe(true);
    expect((await statusOf()).status).toBe("submitted");

    // --- awarded, with the subcontract transcribed off the GC's document -
    await recordOutcome(
      fx.owner,
      {
        bidPackageId,
        outcome: "awarded",
        subcontractValueCents: 48_500_000,
        subcontractExecutedOn: "2026-11-20",
      },
      fx.testDb.db,
    );
    const awarded = await statusOf();
    expect(awarded.status).toBe("awarded");
    expect(awarded.outcome).toBe("awarded");
    expect(awarded.subcontractValueCents).toBe(48_500_000);
    expect(awarded.subcontractExecutedOn).toBe("2026-11-20");

    // The executed subcontract can be corrected later — same validator, same
    // audited path.
    await recordSubcontract(
      fx.owner,
      { bidPackageId, valueCents: 48_750_000, executedOn: "2026-11-21" },
      fx.testDb.db,
    );
    const corrected = await statusOf();
    expect(corrected.subcontractValueCents).toBe(48_750_000);
    expect(corrected.subcontractExecutedOn).toBe("2026-11-21");
  });
});
