/**
 * T066 — addenda, on real Postgres (pglite, zero env vars).
 *
 * FR-025 (unique per package, acknowledgement gates submission), FR-026
 * (`requires_reprice` when it arrives after pricing) and FR-028a — the one
 * people get wrong: an addendum recorded AFTER submission RECORDS ITSELF and
 * does not invalidate the submission. A general contractor issuing a late
 * addendum is the normal case, not an error, and a product that voided the
 * bid every time one arrived would be unusable in the week bids are due.
 */
import { and, eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { auditLog } from "@/db/schema/audit";
import { bidAddendum, bidPackage } from "@/db/schema/bidding";
import { withCompany } from "@/db/tenancy";
import { createBiddingFixture, makeEstimate, type BiddingFixture } from "@/test/bidding-fixtures";
import {
  acknowledgeAddendum,
  attachEstimate,
  beginBidding,
  BidDomainError,
  createBidPackage,
  listAddenda,
  recordAddendum,
  submitBid,
} from "./index";
import type { ComplianceGate } from "./compliance";

let fx: BiddingFixture;
const cleanCompliance: ComplianceGate = async () => ({ available: true, expired: [], missing: [] });
const DUE_AT = new Date("2026-12-01T14:00:00.000Z");

async function refusal(fn: () => Promise<unknown>): Promise<BidDomainError> {
  try {
    await fn();
  } catch (error) {
    if (error instanceof BidDomainError) return error;
    throw error;
  }
  throw new Error("expected a BidDomainError and the call succeeded");
}

async function newPackage(projectName: string): Promise<string> {
  const { bidPackageId } = await createBidPackage(
    fx.owner,
    { generalContractorName: "Gilbane", projectName, dueAt: DUE_AT },
    fx.testDb.db,
  );
  return bidPackageId;
}

/** A package at `priced` with an approved estimate on it. */
async function pricedPackage(projectName: string): Promise<string> {
  const { estimateId } = await makeEstimate(fx, fx.ownerId, [{ quantity: 6 }]);
  const bidPackageId = await newPackage(projectName);
  await beginBidding(fx.owner, { bidPackageId }, fx.testDb.db);
  await attachEstimate(fx.owner, { bidPackageId, estimateId }, fx.testDb.db);
  return bidPackageId;
}

beforeAll(async () => {
  fx = await createBiddingFixture("bid-addenda");
});

afterAll(async () => {
  await fx.close();
});

describe("FR-025 — the number is unique per package", () => {
  it("refuses a second addendum with the same number, naming it", async () => {
    const bidPackageId = await newPackage("Duplicate number");
    await recordAddendum(fx.owner, { bidPackageId, number: "2", summary: "First" }, fx.testDb.db);

    const error = await refusal(() =>
      recordAddendum(fx.owner, { bidPackageId, number: "2", summary: "Second" }, fx.testDb.db),
    );
    expect(error.code).toBe("duplicate_addendum_number");
    expect(error.message).toContain("Addendum 2");
  });

  it("allows the same number on a DIFFERENT package, because addenda are numbered by the general contractor per project", async () => {
    const first = await newPackage("Project one");
    const second = await newPackage("Project two");
    await recordAddendum(fx.owner, { bidPackageId: first, number: "1", summary: "Theirs" }, fx.testDb.db);
    await recordAddendum(fx.owner, { bidPackageId: second, number: "1", summary: "Somebody else's" }, fx.testDb.db);

    expect(await listAddenda(fx.owner, first, fx.testDb.db)).toHaveLength(1);
    expect(await listAddenda(fx.owner, second, fx.testDb.db)).toHaveLength(1);
  });

  it("records the number the general contractor actually used, letters and all", async () => {
    const bidPackageId = await newPackage("Lettered addendum");
    await recordAddendum(fx.owner, { bidPackageId, number: "2A", summary: "Revised detail 4/A501" }, fx.testDb.db);
    const [row] = await listAddenda(fx.owner, bidPackageId, fx.testDb.db);
    expect(row!.number).toBe("2A");
  });

  it("refuses an addendum with no number and one with no summary", async () => {
    const bidPackageId = await newPackage("Blank addendum");
    await expect(
      recordAddendum(fx.owner, { bidPackageId, number: "  ", summary: "Something" }, fx.testDb.db),
    ).rejects.toThrow(/number/i);
    await expect(
      recordAddendum(fx.owner, { bidPackageId, number: "1", summary: "  " }, fx.testDb.db),
    ).rejects.toThrow(/summary/i);
  });
});

describe("FR-026 — requires_reprice depends on whether the estimate was already priced", () => {
  it("is false before an estimate is attached, and true once one is", async () => {
    const early = await newPackage("Addendum before pricing");
    const before = await recordAddendum(fx.owner, { bidPackageId: early, number: "1", summary: "Early" }, fx.testDb.db);
    expect(before.requiresReprice).toBe(false);

    const priced = await pricedPackage("Addendum after pricing");
    const after = await recordAddendum(fx.owner, { bidPackageId: priced, number: "1", summary: "Late" }, fx.testDb.db);
    expect(after.requiresReprice).toBe(true);

    // ...and the flag is on the row, not only in the return value.
    const [row] = await withCompany(
      fx.companyId,
      (tx) => tx.select().from(bidAddendum).where(eq(bidAddendum.id, after.addendumId)),
      fx.testDb.db,
    );
    expect(row!.requiresReprice).toBe(true);
  });

  /**
   * ...AND THE FLAG COMES DOWN WHEN THE RE-PRICING HAPPENS.
   *
   * `recordAddendum` was the only writer of `requires_reprice` anywhere in the
   * tree and nothing cleared it, so an estimator who did exactly the right
   * thing — took the addendum, re-priced, attached the new approved revision —
   * still had a package that said it needed re-pricing, on every screen T071
   * will render, for ever (G1 review, M1, probe P4). FR-026 asks for a flag;
   * a flag that cannot come down is a warning nobody reads.
   */
  it("is cleared when a NEW approved estimate is attached, and audited with the pre-image", async () => {
    const bidPackageId = await pricedPackage("Repriced after an addendum");
    const { addendumId } = await recordAddendum(
      fx.owner,
      { bidPackageId, number: "1", summary: "Insulation R-value raised" },
      fx.testDb.db,
    );

    const stillFlagged = await withCompany(
      fx.companyId,
      (tx) => tx.select().from(bidAddendum).where(eq(bidAddendum.id, addendumId)),
      fx.testDb.db,
    );
    expect(stillFlagged[0]!.requiresReprice).toBe(true);

    // A SECOND package, also flagged. Nothing about re-pricing this bid says
    // anything about that one, and a clear that forgot its package filter
    // would quietly answer for both.
    const neighbourId = await pricedPackage("A different package, also flagged");
    const neighbourAddendum = await recordAddendum(
      fx.owner,
      { bidPackageId: neighbourId, number: "1", summary: "Their addendum, not ours" },
      fx.testDb.db,
    );
    expect(neighbourAddendum.requiresReprice).toBe(true);

    // The estimator re-prices: a DIFFERENT approved estimate, attached to the
    // same package.
    const { estimateId: repriced } = await makeEstimate(fx, fx.ownerId, [{ quantity: 9 }]);
    await attachEstimate(fx.owner, { bidPackageId, estimateId: repriced }, fx.testDb.db);

    const [neighbourRow] = await withCompany(
      fx.companyId,
      (tx) => tx.select().from(bidAddendum).where(eq(bidAddendum.id, neighbourAddendum.addendumId)),
      fx.testDb.db,
    );
    expect(neighbourRow!.requiresReprice).toBe(true);

    const [cleared] = await withCompany(
      fx.companyId,
      (tx) => tx.select().from(bidAddendum).where(eq(bidAddendum.id, addendumId)),
      fx.testDb.db,
    );
    expect(cleared!.requiresReprice).toBe(false);

    // Constitution VII: who, what, when, previous value. The historical fact
    // this column used to carry for ever lives here now.
    const [audit] = await withCompany(
      fx.companyId,
      (tx) =>
        tx
          .select()
          .from(auditLog)
          .where(and(eq(auditLog.entityId, addendumId), eq(auditLog.action, "reprice_cleared"))),
      fx.testDb.db,
    );
    expect(audit!.entityType).toBe("bid_addendum");
    expect(audit!.previousValue).toMatchObject({ requiresReprice: true });
    expect(audit!.newValue).toMatchObject({ requiresReprice: false, number: "1", estimateId: repriced });

    // An addendum arriving AFTER the re-pricing is flagged again — the flag
    // tracks the live question, not a one-way latch.
    const next = await recordAddendum(fx.owner, { bidPackageId, number: "2", summary: "And again" }, fx.testDb.db);
    expect(next.requiresReprice).toBe(true);
  });

  it("clears nothing, and writes no audit row, when the attach is a no-op", async () => {
    const { estimateId } = await makeEstimate(fx, fx.ownerId, [{ quantity: 6 }]);
    const bidPackageId = await newPackage("Re-attaching the same estimate");
    await beginBidding(fx.owner, { bidPackageId }, fx.testDb.db);
    await attachEstimate(fx.owner, { bidPackageId, estimateId }, fx.testDb.db);
    const { addendumId } = await recordAddendum(
      fx.owner,
      { bidPackageId, number: "1", summary: "Arrived after pricing" },
      fx.testDb.db,
    );

    // The SAME estimate: `attachEstimate` returns early, so nothing about the
    // pricing changed and the flag must stay up (src/lib/patch.ts's rule, and
    // the reason it is not simply cleared on every call).
    await attachEstimate(fx.owner, { bidPackageId, estimateId }, fx.testDb.db);

    const [row] = await withCompany(
      fx.companyId,
      (tx) => tx.select().from(bidAddendum).where(eq(bidAddendum.id, addendumId)),
      fx.testDb.db,
    );
    expect(row!.requiresReprice).toBe(true);

    const cleared = await withCompany(
      fx.companyId,
      (tx) =>
        tx
          .select()
          .from(auditLog)
          .where(and(eq(auditLog.entityId, addendumId), eq(auditLog.action, "reprice_cleared"))),
      fx.testDb.db,
    );
    expect(cleared).toEqual([]);
  });
});

describe("FR-025 / SC-006 — acknowledgement", () => {
  it("stamps who acknowledged it and when", async () => {
    const bidPackageId = await newPackage("Acknowledge once");
    const { addendumId } = await recordAddendum(
      fx.owner,
      { bidPackageId, number: "1", summary: "Insulation revised" },
      fx.testDb.db,
    );

    await acknowledgeAddendum(fx.estimator, { addendumId }, fx.testDb.db);

    const [row] = await withCompany(
      fx.companyId,
      (tx) => tx.select().from(bidAddendum).where(eq(bidAddendum.id, addendumId)),
      fx.testDb.db,
    );
    expect(row!.acknowledgedBy).toBe(fx.estimatorId);
    expect(row!.acknowledgedAt).toBeInstanceOf(Date);
  });

  it("refuses a second acknowledgement rather than re-stamping it with a new person and a new time", async () => {
    const bidPackageId = await newPackage("Acknowledge twice");
    const { addendumId } = await recordAddendum(fx.owner, { bidPackageId, number: "1", summary: "X" }, fx.testDb.db);
    await acknowledgeAddendum(fx.estimator, { addendumId }, fx.testDb.db);

    const error = await refusal(() => acknowledgeAddendum(fx.owner, { addendumId }, fx.testDb.db));
    expect(error.code).toBe("already_acknowledged");
    expect(error.message).toContain("Addendum 1");

    // The record of who took responsibility for reading it is unchanged.
    const [row] = await withCompany(
      fx.companyId,
      (tx) => tx.select().from(bidAddendum).where(eq(bidAddendum.id, addendumId)),
      fx.testDb.db,
    );
    expect(row!.acknowledgedBy).toBe(fx.estimatorId);
  });
});

describe("FR-028a — an addendum after submission RECORDS, and does not invalidate", () => {
  it("leaves the submission standing, flags the late arrival, and marks the package as needing a reprice decision", async () => {
    const bidPackageId = await pricedPackage("Late addendum");
    await submitBid(fx.owner, { bidPackageId, method: "download", documentHash: "sha256:late" }, fx.testDb.db, {
      complianceGate: cleanCompliance,
      now: new Date("2026-11-28T16:00:00.000Z"),
    });

    const late = await recordAddendum(
      fx.owner,
      { bidPackageId, number: "4", summary: "Roof plan reissued after bids" },
      fx.testDb.db,
    );

    expect(late.recordedAfterSubmission).toBe(true);
    expect(late.requiresReprice).toBe(true);

    const [pkg] = await withCompany(
      fx.companyId,
      (tx) => tx.select().from(bidPackage).where(eq(bidPackage.id, bidPackageId)),
      fx.testDb.db,
    );
    // THE SUBMISSION STANDS. Status untouched, submitted_at untouched.
    expect(pkg!.status).toBe("submitted");
    expect(pkg!.submittedAt).toEqual(new Date("2026-11-28T16:00:00.000Z"));
  });

  it("does not set recorded_after_submission on an addendum that arrived before the bid went out", async () => {
    const bidPackageId = await pricedPackage("Timely addendum");
    const timely = await recordAddendum(fx.owner, { bidPackageId, number: "1", summary: "In time" }, fx.testDb.db);
    expect(timely.recordedAfterSubmission).toBe(false);
  });

  it("refuses an addendum against a declined invitation, where there is no bid for it to change", async () => {
    const bidPackageId = await newPackage("Declined, then an addendum");
    const { recordBidNoBid } = await import("./index");
    await recordBidNoBid(fx.owner, { bidPackageId, reason: "Wrong region" }, fx.testDb.db);

    const error = await refusal(() =>
      recordAddendum(fx.owner, { bidPackageId, number: "1", summary: "Too late to matter" }, fx.testDb.db),
    );
    expect(error.code).toBe("wrong_status");
  });
});

describe("the order addenda are acknowledged in on the bid document", () => {
  it("lists them oldest issue date first, then by when they arrived", async () => {
    const bidPackageId = await newPackage("Addendum ordering");
    await recordAddendum(
      fx.owner,
      { bidPackageId, number: "2", summary: "Second", issuedOn: "2026-11-20" },
      fx.testDb.db,
    );
    await recordAddendum(
      fx.owner,
      { bidPackageId, number: "1", summary: "First", issuedOn: "2026-11-10" },
      fx.testDb.db,
    );

    const rows = await listAddenda(fx.owner, bidPackageId, fx.testDb.db);
    expect(rows.map((row) => row.number)).toEqual(["1", "2"]);
  });
});
