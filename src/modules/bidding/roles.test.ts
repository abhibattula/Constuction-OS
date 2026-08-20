/**
 * T055 / SC-011 — "An estimator can price a bid end to end but cannot submit
 * it or alter a compliance document, and every refusal names the role
 * required — verified across all three roles."
 *
 * All three roles are driven against the same package, on real Postgres
 * (pglite, zero env vars). The point is not that an estimator is refused
 * somewhere; it is the SHAPE of what they can and cannot do, which is only
 * visible if both halves are asserted.
 */
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { bidPackage } from "@/db/schema/bidding";
import { estimateLine } from "@/db/schema/estimate";
import { withCompany } from "@/db/tenancy";
import { addLine } from "@/modules/estimate";
import { createBiddingFixture, makeEstimate, type BiddingFixture } from "@/test/bidding-fixtures";
import {
  acknowledgeAddendum,
  addScopeStatement,
  attachEstimate,
  beginBidding,
  BidDomainError,
  createBidPackage,
  recordAddendum,
  recordBidDelivery,
  recordOutcome,
  recordSubcontract,
  submitBid,
} from "./index";
import type { ComplianceGate } from "./compliance";

let fx: BiddingFixture;
const cleanCompliance: ComplianceGate = async () => ({ available: true, expired: [], missing: [] });
const DUE_AT = new Date("2026-09-15T14:00:00.000Z");

/** Run `fn` and return the BidDomainError it must throw. Anything else fails loudly rather than passing quietly. */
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
  fx = await createBiddingFixture("bid-roles");
});

afterAll(async () => {
  await fx.close();
});

describe("an estimator can price and assemble", () => {
  it("prices an estimate somebody ELSE created — the whole reason the role sees the company's work", async () => {
    // Created by the owner. An assignment-scoped role could not open this at
    // all, which is the distinction data-model.md draws between a tick and
    // "assigned only".
    const { estimateId } = await makeEstimate(fx, fx.ownerId, [{ quantity: 4 }], "draft");

    const added = await addLine(
      fx.estimator,
      {
        estimateId,
        line: { description: "Ice and water shield", quantity: 6, unit: "sq", unitCostCents: 4_200, source: "manual" },
      },
      fx.testDb.db,
    );

    const lines = await withCompany(
      fx.companyId,
      (tx) => tx.select({ id: estimateLine.id }).from(estimateLine).where(eq(estimateLine.id, added.lineId)),
      fx.testDb.db,
    );
    expect(lines).toHaveLength(1);
  });

  it("assembles the whole package: creates it, begins bidding, attaches the estimate, writes scope, records and acknowledges an addendum", async () => {
    const { estimateId } = await makeEstimate(fx, fx.ownerId, [{ quantity: 8 }]);

    const { bidPackageId } = await createBidPackage(
      fx.estimator,
      { generalContractorName: "Skanska", projectName: "Estimator assembles", dueAt: DUE_AT },
      fx.testDb.db,
    );
    await beginBidding(fx.estimator, { bidPackageId }, fx.testDb.db);
    await attachEstimate(fx.estimator, { bidPackageId, estimateId }, fx.testDb.db);
    await addScopeStatement(
      fx.estimator,
      { bidPackageId, kind: "exclusion", body: "Roof deck replacement is excluded." },
      fx.testDb.db,
    );
    const { addendumId } = await recordAddendum(
      fx.estimator,
      { bidPackageId, number: "1", summary: "Insulation R-value raised" },
      fx.testDb.db,
    );
    await acknowledgeAddendum(fx.estimator, { addendumId }, fx.testDb.db);

    const [pkg] = await withCompany(
      fx.companyId,
      (tx) => tx.select().from(bidPackage).where(eq(bidPackage.id, bidPackageId)),
      fx.testDb.db,
    );
    expect(pkg!.status).toBe("priced");
    expect(pkg!.createdBy).toBe(fx.estimatorId);
  });
});

describe("an estimator cannot submit, and the refusal names owner/office", () => {
  it("refuses submitBid by role BEFORE it evaluates anything else about the package", async () => {
    const { estimateId } = await makeEstimate(fx, fx.ownerId, [{ quantity: 8 }]);
    const { bidPackageId } = await createBidPackage(
      fx.estimator,
      { generalContractorName: "Skanska", projectName: "Estimator cannot submit", dueAt: DUE_AT },
      fx.testDb.db,
    );
    await beginBidding(fx.estimator, { bidPackageId }, fx.testDb.db);
    await attachEstimate(fx.estimator, { bidPackageId, estimateId }, fx.testDb.db);

    const error = await refusal(() =>
      submitBid(
        fx.estimator,
        { bidPackageId, method: "download", documentHash: "sha256:x" },
        fx.testDb.db,
        { complianceGate: cleanCompliance },
      ),
    );

    expect(error.code).toBe("forbidden");
    expect(error.message).toContain("owner/office");
    expect(error.message).toContain("estimator");
    // NOT a "not_ready": the role decides first, so an estimator who may not
    // submit is never handed the company's compliance state as a consolation.
    expect(error.blockers).toBeUndefined();

    // The same package, submitted by the owner, goes through — so the refusal
    // above is about the ROLE and not about the package.
    const result = await submitBid(
      fx.owner,
      { bidPackageId, method: "download", documentHash: "sha256:owner" },
      fx.testDb.db,
      { complianceGate: cleanCompliance },
    );
    expect(result.bidDeliveryId).toBeTruthy();

    // And the three owner-only actions downstream of a submission refuse an
    // estimator by the same rule.
    for (const call of [
      () => recordOutcome(fx.estimator, { bidPackageId, outcome: "lost" }, fx.testDb.db),
      () => recordBidDelivery(fx.estimator, { bidPackageId, method: "download", documentHash: "sha256:y" }, fx.testDb.db),
      () => recordSubcontract(fx.estimator, { bidPackageId, valueCents: 1, executedOn: "2026-09-20" }, fx.testDb.db),
    ]) {
      const denied = await refusal(call);
      expect(denied.code).toBe("forbidden");
      expect(denied.message).toContain("owner/office");
    }
  });
});

describe("sales is on neither side of a bid package", () => {
  it("cannot create, assemble or submit one, and every refusal names the roles that can", async () => {
    const { estimateId } = await makeEstimate(fx, fx.ownerId, [{ quantity: 8 }]);
    const { bidPackageId } = await createBidPackage(
      fx.owner,
      { generalContractorName: "Skanska", projectName: "Sales is refused", dueAt: DUE_AT },
      fx.testDb.db,
    );
    await beginBidding(fx.owner, { bidPackageId }, fx.testDb.db);
    await attachEstimate(fx.owner, { bidPackageId, estimateId }, fx.testDb.db);

    const create = await refusal(() =>
      createBidPackage(fx.sales, { generalContractorName: "X", projectName: "Y", dueAt: DUE_AT }, fx.testDb.db),
    );
    expect(create.code).toBe("forbidden");
    expect(create.message).toContain("owner/office or estimator");
    expect(create.message).toContain('"sales"');

    const scope = await refusal(() =>
      addScopeStatement(fx.sales, { bidPackageId, kind: "inclusion", body: "Anything" }, fx.testDb.db),
    );
    expect(scope.message).toContain("owner/office or estimator");

    const addendum = await refusal(() =>
      recordAddendum(fx.sales, { bidPackageId, number: "9", summary: "Anything" }, fx.testDb.db),
    );
    expect(addendum.message).toContain("owner/office or estimator");

    const submit = await refusal(() =>
      submitBid(fx.sales, { bidPackageId, method: "download", documentHash: "sha256:z" }, fx.testDb.db, {
        complianceGate: cleanCompliance,
      }),
    );
    expect(submit.code).toBe("forbidden");
    expect(submit.message).toContain("owner/office");
  });
});
