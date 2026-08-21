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
import { bidDelivery, bidPackage } from "@/db/schema/bidding";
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
  getBidPackageDetail,
  getBidSubmissionReadiness,
  listAddenda,
  listBidPackages,
  listScopeStatements,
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

    // And the owner-only actions downstream of a submission refuse an
    // estimator by the same rule — including an EMAILED re-delivery, which is
    // a fresh disclosure of the company's pricing to a recipient the owner did
    // not choose.
    for (const call of [
      () => recordOutcome(fx.estimator, { bidPackageId, outcome: "lost" }, fx.testDb.db),
      () =>
        recordBidDelivery(
          fx.estimator,
          { bidPackageId, method: "email", recipient: "someone@example.com", documentHash: "sha256:owner" },
          fx.testDb.db,
        ),
      () => recordSubcontract(fx.estimator, { bidPackageId, valueCents: 1, executedOn: "2026-09-20" }, fx.testDb.db),
    ]) {
      const denied = await refusal(call);
      expect(denied.code).toBe("forbidden");
      expect(denied.message).toContain("owner/office");
    }
  });

  /**
   * ...BUT A DOWNLOAD IS THEIR OWN DOCUMENT (G1 review, concern 3's ruling).
   * FR-029d exists so the subcontractor can attach the package to their own
   * reply or upload it to the GC's portal; the number is already in the GC's
   * hands, and `document_hash` pins that it is the same document. Refusing the
   * estimator the document they assembled is refusing them their job with no
   * offsetting risk — which is why the gate is on the METHOD and not on the
   * function.
   */
  it("re-downloads the bid it assembled, and the row records who took it", async () => {
    const { estimateId } = await makeEstimate(fx, fx.ownerId, [{ quantity: 8 }]);
    const { bidPackageId } = await createBidPackage(
      fx.estimator,
      { generalContractorName: "Skanska", projectName: "Estimator re-downloads", dueAt: DUE_AT },
      fx.testDb.db,
    );
    await beginBidding(fx.estimator, { bidPackageId }, fx.testDb.db);
    await attachEstimate(fx.estimator, { bidPackageId, estimateId }, fx.testDb.db);
    await submitBid(fx.owner, { bidPackageId, method: "download", documentHash: "sha256:assembled" }, fx.testDb.db, {
      complianceGate: cleanCompliance,
    });

    const { bidDeliveryId } = await recordBidDelivery(
      fx.estimator,
      { bidPackageId, method: "download", documentHash: "sha256:assembled" },
      fx.testDb.db,
    );

    const [row] = await withCompany(
      fx.companyId,
      (tx) => tx.select().from(bidDelivery).where(eq(bidDelivery.id, bidDeliveryId)),
      fx.testDb.db,
    );
    expect(row!.sentBy).toBe(fx.estimatorId);
    expect(row!.method).toBe("download");
    expect(row!.documentHash).toBe("sha256:assembled");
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

    // Not even the download an estimator may take: `sales` is on neither side
    // of a bid package, and the widened method gate did not widen to them.
    const download = await refusal(() =>
      recordBidDelivery(fx.sales, { bidPackageId, method: "download", documentHash: "sha256:z" }, fx.testDb.db),
    );
    expect(download.code).toBe("forbidden");
    expect(download.message).toContain("owner/office or estimator");
  });

  /**
   * "NEITHER SIDE" INCLUDES READING, and the case above drove four MUTATIONS
   * and no read. Widening every read surface to `sales` — a company's whole
   * commercial pricing, which data-model.md section 8 marks with a cross —
   * passed the review's entire subset (G1 review, L8, mutation RG18).
   *
   * A bid package is not a homeowner deal a rep is assigned to. It is what the
   * company is charging a general contractor, and `sales` is the one role in
   * this product whose visibility is scoped rather than company-wide.
   */
  it("cannot READ one either: not the detail, the list, the scope, the addenda or the readiness gate", async () => {
    const { estimateId } = await makeEstimate(fx, fx.ownerId, [{ quantity: 8 }]);
    const { bidPackageId } = await createBidPackage(
      fx.owner,
      { generalContractorName: "Skanska", projectName: "Sales cannot read", dueAt: DUE_AT },
      fx.testDb.db,
    );
    await beginBidding(fx.owner, { bidPackageId }, fx.testDb.db);
    await attachEstimate(fx.owner, { bidPackageId, estimateId }, fx.testDb.db);
    await addScopeStatement(fx.owner, { bidPackageId, kind: "inclusion", body: "Ours to read" }, fx.testDb.db);
    await recordAddendum(fx.owner, { bidPackageId, number: "5", summary: "Something changed" }, fx.testDb.db);

    for (const [surface, call] of [
      ["getBidPackageDetail", () => getBidPackageDetail(fx.sales, bidPackageId, fx.testDb.db)],
      ["listBidPackages", () => listBidPackages(fx.sales, fx.testDb.db)],
      ["listScopeStatements", () => listScopeStatements(fx.sales, bidPackageId, fx.testDb.db)],
      ["listAddenda", () => listAddenda(fx.sales, bidPackageId, fx.testDb.db)],
      [
        "getBidSubmissionReadiness",
        () => getBidSubmissionReadiness(fx.sales, bidPackageId, { complianceGate: cleanCompliance }, fx.testDb.db),
      ],
    ] as const) {
      const denied = await refusal(call);
      expect(denied.code, surface).toBe("forbidden");
      expect(denied.message, surface).toContain("owner/office or estimator");
    }

    // The estimator, whose job this is, reads all of it — so the refusals
    // above are about `sales` and not about the package being unreachable.
    const detail = await getBidPackageDetail(fx.estimator, bidPackageId, fx.testDb.db);
    expect(detail.package.id).toBe(bidPackageId);
    expect(detail.scope.inclusion).toHaveLength(1);
    expect(detail.addenda).toHaveLength(1);
  });
});
