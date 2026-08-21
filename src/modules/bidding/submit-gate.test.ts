/**
 * THE SUBMISSION GATE (T054, T067, T067a), on real Postgres (pglite, zero env
 * vars).
 *
 * A bid binds the subcontractor the moment a general contractor relies on it,
 * so FR-010 says in as many words that the bid path "MUST NOT be the weaker
 * gate" than the proposal path. This file is where that is a test rather than
 * a sentence: it drives an estimate that `getProposalReadiness` refuses and
 * requires `submitBid` to refuse it too, for the same lines, and then adds
 * the two grounds the bid path has of its own — an unacknowledged addendum
 * (SC-006) and a designated-required compliance document.
 */
import { readdirSync, readFileSync, statSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { bidDelivery, bidPackage } from "@/db/schema/bidding";
import { estimate } from "@/db/schema/estimate";
import { withCompany } from "@/db/tenancy";
import { getProposalReadiness } from "@/modules/estimate/dispositions";
import {
  attachBaselineCondition,
  createBiddingFixture,
  makeEstimate,
  unlabelConditionBand,
  type BiddingFixture,
} from "@/test/bidding-fixtures";
import {
  acknowledgeAddendum,
  attachEstimate,
  beginBidding,
  BidDomainError,
  createBidPackage,
  getBidSubmissionReadiness,
  recordAddendum,
  submitBid,
} from "./index";
import type { ComplianceGate } from "./compliance";

let fx: BiddingFixture;

/** A company whose designated-required documents are all present and in force — group I's gate, standing in. */
const cleanCompliance: ComplianceGate = async () => ({ available: true, expired: [], missing: [] });

const expiredInsurance: ComplianceGate = async () => ({
  available: true,
  expired: [
    { kind: "insurance_certificate", label: "certificate of insurance", expiresOn: "2026-03-01" },
  ],
  missing: [],
});

const missingLicence: ComplianceGate = async () => ({
  available: true,
  expired: [],
  missing: ["license"],
});

const DUE_AT = new Date("2026-09-01T14:00:00.000Z");

/** A package sitting at `priced` with the given estimate on it — the only status `submitBid` acts from. */
async function pricedPackage(estimateId: string, projectName: string): Promise<string> {
  const { bidPackageId } = await createBidPackage(
    fx.owner,
    { generalContractorName: "Kiewit", projectName, dueAt: DUE_AT },
    fx.testDb.db,
  );
  await beginBidding(fx.owner, { bidPackageId }, fx.testDb.db);
  await attachEstimate(fx.owner, { bidPackageId, estimateId }, fx.testDb.db);
  return bidPackageId;
}

async function submitFails(bidPackageId: string, gate: ComplianceGate = cleanCompliance): Promise<BidDomainError> {
  try {
    await submitBid(
      fx.owner,
      { bidPackageId, method: "download", documentHash: "sha256:abc" },
      fx.testDb.db,
      { complianceGate: gate },
    );
  } catch (error) {
    if (error instanceof BidDomainError) return error;
    throw error;
  }
  throw new Error(`submitBid was expected to refuse bid package ${bidPackageId} and did not.`);
}

beforeAll(async () => {
  fx = await createBiddingFixture("submit-gate");
});

afterAll(async () => {
  await fx.close();
});

describe("T054 / SC-006 — an unacknowledged addendum blocks submission, and the refusal names it", () => {
  it("refuses, naming the addendum by the number the general contractor put on it", async () => {
    const { estimateId } = await makeEstimate(fx, fx.ownerId, [{ quantity: 12 }]);
    const bidPackageId = await pricedPackage(estimateId, "Addendum blocks");
    await recordAddendum(
      fx.owner,
      { bidPackageId, number: "3", summary: "Parapet detail revised" },
      fx.testDb.db,
    );

    const error = await submitFails(bidPackageId);

    expect(error.code).toBe("not_ready");
    expect(error.blockers?.map((b) => b.reason)).toEqual(["unacknowledged_addendum"]);
    // NAMES IT. "Addendum 3", not "an addendum" and not a 403.
    expect(error.message).toContain("Addendum 3");
    expect(error.message).toContain("Parapet detail revised");

    // ...and the package did not move.
    const rows = await withCompany(
      fx.companyId,
      (tx) => tx.select({ status: bidPackage.status }).from(bidPackage).where(eq(bidPackage.id, bidPackageId)),
      fx.testDb.db,
    );
    expect(rows[0]!.status).toBe("priced");
  });

  it("names EVERY unacknowledged addendum, not the first one it found", async () => {
    const { estimateId } = await makeEstimate(fx, fx.ownerId, [{ quantity: 12 }]);
    const bidPackageId = await pricedPackage(estimateId, "Two addenda");
    await recordAddendum(fx.owner, { bidPackageId, number: "1", summary: "Deck spec" }, fx.testDb.db);
    await recordAddendum(fx.owner, { bidPackageId, number: "2A", summary: "Flashing detail" }, fx.testDb.db);

    const error = await submitFails(bidPackageId);

    expect(error.blockers?.map((b) => b.subject)).toEqual(["1", "2A"]);
    expect(error.message).toContain("Addendum 1");
    expect(error.message).toContain("Addendum 2A");
  });

  it("submits once every addendum is acknowledged — so the refusal above is about the acknowledgement and nothing else", async () => {
    const { estimateId } = await makeEstimate(fx, fx.ownerId, [{ quantity: 12 }]);
    const bidPackageId = await pricedPackage(estimateId, "Acknowledged then submitted");
    const { addendumId } = await recordAddendum(
      fx.owner,
      { bidPackageId, number: "1", summary: "Deck spec" },
      fx.testDb.db,
    );

    await expect(submitFails(bidPackageId)).resolves.toBeInstanceOf(BidDomainError);
    await acknowledgeAddendum(fx.owner, { addendumId }, fx.testDb.db);

    const result = await submitBid(
      fx.owner,
      { bidPackageId, method: "download", documentHash: "sha256:acknowledged" },
      fx.testDb.db,
      { complianceGate: cleanCompliance },
    );
    expect(result.bidDeliveryId).toBeTruthy();
  });
});

describe("T067a / FR-010 — a baseline-labelled condition or price is refused at submission, naming the line", () => {
  it("refuses a bid whose line carries an industry-baseline CONDITION band, naming that line", async () => {
    const { estimateId, lineIds } = await makeEstimate(fx, fx.ownerId, [{ quantity: 12 }]);
    const { conditionModifierId } = await attachBaselineCondition(fx, lineIds[0]!);
    const bidPackageId = await pricedPackage(estimateId, "Baseline condition");

    const error = await submitFails(bidPackageId);

    expect(error.code).toBe("not_ready");
    expect(error.blockers).toEqual([
      expect.objectContaining({ reason: "baseline_modifier", subject: lineIds[0]! }),
    ]);
    expect(error.message).toContain(lineIds[0]!);
    expect(error.message).toContain("condition band");

    // THE OTHER HALF, and the half that makes this test capable of failing on
    // the LABEL rather than on "a condition exists": a contractor who types
    // their own factor clears the flag, and the identical package submits.
    await unlabelConditionBand(fx, conditionModifierId);
    const result = await submitBid(
      fx.owner,
      { bidPackageId, method: "download", documentHash: "sha256:own-factor" },
      fx.testDb.db,
      { complianceGate: cleanCompliance },
    );
    expect(result.bidDeliveryId).toBeTruthy();
  });

  it("refuses a bid whose line is still priced from a baseline catalog row", async () => {
    const { estimateId, lineIds } = await makeEstimate(fx, fx.ownerId, [
      { quantity: 12, source: "baseline:00000000-0000-4000-8000-000000000001" },
    ]);
    const bidPackageId = await pricedPackage(estimateId, "Baseline price");

    const error = await submitFails(bidPackageId);

    expect(error.blockers).toEqual([expect.objectContaining({ reason: "baseline", subject: lineIds[0]! })]);
    expect(error.message).toContain("industry-baseline catalog data");
  });

  it("is not the weaker gate: every line the PROPOSAL path blocks is blocked here too", async () => {
    // One estimate carrying all three of the proposal gate's reasons at once.
    const { estimateId, lineIds } = await makeEstimate(fx, fx.ownerId, [
      { quantity: 3, source: "baseline:00000000-0000-4000-8000-000000000002" },
      { quantity: 4, reviewState: "unreviewed" },
      { quantity: 5 },
    ]);
    await attachBaselineCondition(fx, lineIds[2]!, "STEEP_GT_PARITY");
    const bidPackageId = await pricedPackage(estimateId, "Gate parity");

    // The expectation is the PROPOSAL path's own answer, read from the
    // shipped residential gate rather than restated here.
    const proposalReadiness = await getProposalReadiness(fx.owner, estimateId, fx.testDb.db);
    expect(proposalReadiness.ready).toBe(false);

    const bidReadiness = await getBidSubmissionReadiness(
      fx.owner,
      bidPackageId,
      { complianceGate: cleanCompliance },
      fx.testDb.db,
    );

    const proposalPairs = proposalReadiness.blockers.map((b) => `${b.reason}:${b.lineId}`).sort();
    const bidPairs = bidReadiness.blockers.map((b) => `${b.reason}:${b.subject}`).sort();
    expect(proposalPairs.length).toBeGreaterThan(0);
    // SUPERSET, not equality: the bid gate is allowed to refuse for reasons
    // the proposal gate has never heard of, and forbidden to miss one of its.
    for (const pair of proposalPairs) {
      expect(bidPairs, `the bid gate missed a blocker the proposal gate raised: ${pair}`).toContain(pair);
    }
  });
});

describe("T067 / FR-032a — designated-required compliance documents", () => {
  it("REFUSES on the shipped default, because there is no document store to check against yet", async () => {
    const { estimateId } = await makeEstimate(fx, fx.ownerId, [{ quantity: 12 }]);
    const bidPackageId = await pricedPackage(estimateId, "No compliance store");

    // No `complianceGate` supplied: exactly what src/app calls today.
    let error: BidDomainError | undefined;
    try {
      await submitBid(fx.owner, { bidPackageId, method: "download", documentHash: "sha256:x" }, fx.testDb.db);
    } catch (caught) {
      error = caught as BidDomainError;
    }

    expect(error?.code).toBe("not_ready");
    expect(error?.blockers?.map((b) => b.reason)).toEqual(["compliance_unverifiable"]);
    expect(error?.message).toContain("certificate of insurance");
    expect(error?.message).toContain("additional-insured endorsement");
    expect(error?.message).toContain("contractor licence");
    expect(error?.message).toContain("no compliance document record");
  });

  /**
   * THE SEAM IS A PUBLIC PARAMETER, AND THE ONE THING THAT MUST NOT HAPPEN TO
   * IT IS THIS.
   *
   * `SubmitBidOptions.complianceGate` exists so group I can pass a real reader
   * over `compliance_document` (tasks.md T093). Until then the shipped default
   * refuses — deliberately — so the submit button refuses on every company,
   * and the fastest way to "fix" that while waiting is one line in an action:
   *
   *   submitBid(session, params, undefined, {
   *     complianceGate: async () => ({ available: true, expired: [], missing: [] }),
   *   });
   *
   * Nothing in the repository would have gone red, and six test files already
   * declare exactly that constant ready to be copied (G1 review, M8). The
   * refusal is safe by default; it is not safe against a hurry.
   *
   * So the seam is watched, the same way the guarded write is: the parameter
   * may be named in this module and in tests, and nowhere else in `src/`,
   * until group I passes a real reader through it. THIS TEST DELETES ITSELF
   * that day — the diff that adds the real gate is the diff that changes the
   * expectation below, in front of a reviewer, which is the whole point.
   */
  it("no non-test caller anywhere in src/ passes a compliance gate — the seam cannot be made permissive by accident", () => {
    const SRC = fileURLToPath(new URL("../../", import.meta.url));
    const walk = (dir: string, acc: string[] = []): string[] => {
      for (const entry of readdirSync(dir)) {
        const full = `${dir}/${entry}`;
        if (statSync(full).isDirectory()) {
          walk(full, acc);
          continue;
        }
        if (!/\.tsx?$/.test(entry) || /\.test\.tsx?$/.test(entry)) continue;
        acc.push(full);
      }
      return acc;
    };

    const mentions: Record<string, number> = {};
    for (const file of walk(SRC)) {
      const matches = readFileSync(file, "utf8").match(/complianceGate/g);
      if (!matches) continue;
      mentions[file.slice(SRC.length).replaceAll("\\", "/").replace(/^\/+/, "")] = matches.length;
    }

    expect(
      mentions,
      "somebody outside the bidding module is passing a `complianceGate`. Until migration 0053 ships " +
        "`compliance_document`, the only gate that exists is a stub, and injecting a permissive one writes " +
        "a `submitted` row asserting a check nobody performed — a subcontractor whose certificate lapsed in " +
        "March would be told the product had verified it.",
    ).toEqual({ "modules/bidding/index.ts": 6 });
  });

  it("refuses an expired designated-required document, naming the document and the date it expired", async () => {
    const { estimateId } = await makeEstimate(fx, fx.ownerId, [{ quantity: 12 }]);
    const bidPackageId = await pricedPackage(estimateId, "Expired COI");

    const error = await submitFails(bidPackageId, expiredInsurance);

    expect(error.blockers).toEqual([
      expect.objectContaining({ reason: "compliance_expired", subject: "insurance_certificate" }),
    ]);
    expect(error.message).toContain("certificate of insurance");
    expect(error.message).toContain("2026-03-01");
  });

  it("refuses a designated-required document that is not on file at all", async () => {
    const { estimateId } = await makeEstimate(fx, fx.ownerId, [{ quantity: 12 }]);
    const bidPackageId = await pricedPackage(estimateId, "Missing licence");

    const error = await submitFails(bidPackageId, missingLicence);

    expect(error.blockers).toEqual([
      expect.objectContaining({ reason: "compliance_missing", subject: "license" }),
    ]);
    expect(error.message).toContain("No contractor licence is on file");
  });
});

describe("T067 — the refusal names everything at once, and a clean package goes through", () => {
  it("collects every reason rather than stopping at the first", async () => {
    const { estimateId, lineIds } = await makeEstimate(fx, fx.ownerId, [
      { quantity: 6, source: "baseline:00000000-0000-4000-8000-000000000003" },
    ]);
    const bidPackageId = await pricedPackage(estimateId, "Everything wrong");
    await recordAddendum(fx.owner, { bidPackageId, number: "7", summary: "Revised roof plan" }, fx.testDb.db);

    const error = await submitFails(bidPackageId, expiredInsurance);

    expect(error.blockers?.map((b) => b.reason).sort()).toEqual([
      "baseline",
      "compliance_expired",
      "unacknowledged_addendum",
    ]);
    expect(error.message).toContain(lineIds[0]!);
    expect(error.message).toContain("Addendum 7");
    expect(error.message).toContain("certificate of insurance");
  });

  it("submits a clean package: status, who submitted it, when, and one bid_delivery row carrying the document hash", async () => {
    const { estimateId } = await makeEstimate(fx, fx.ownerId, [{ quantity: 20, unitCostCents: 25_000 }]);
    const bidPackageId = await pricedPackage(estimateId, "Clean submission");
    const now = new Date("2026-08-31T18:30:00.000Z");

    const result = await submitBid(
      fx.owner,
      { bidPackageId, method: "email", recipient: "estimating@kiewit.example", documentHash: "sha256:clean" },
      fx.testDb.db,
      { complianceGate: cleanCompliance, now },
    );

    expect(result.submittedAt).toEqual(now);

    const [pkg] = await withCompany(
      fx.companyId,
      (tx) => tx.select().from(bidPackage).where(eq(bidPackage.id, bidPackageId)),
      fx.testDb.db,
    );
    expect(pkg!.status).toBe("submitted");
    expect(pkg!.submittedBy).toBe(fx.ownerId);
    expect(pkg!.submittedAt).toEqual(now);

    const deliveries = await withCompany(
      fx.companyId,
      (tx) => tx.select().from(bidDelivery).where(eq(bidDelivery.bidPackageId, bidPackageId)),
      fx.testDb.db,
    );
    expect(deliveries).toHaveLength(1);
    expect(deliveries[0]!.method).toBe("email");
    expect(deliveries[0]!.recipient).toBe("estimating@kiewit.example");
    expect(deliveries[0]!.documentHash).toBe("sha256:clean");
    expect(deliveries[0]!.deliveryStatus).toBe("sent");
  });

  it("refuses a replayed submission, names when the first one happened, and writes no second delivery", async () => {
    const { estimateId } = await makeEstimate(fx, fx.ownerId, [{ quantity: 20 }]);
    const bidPackageId = await pricedPackage(estimateId, "Double click");
    const first = new Date("2026-08-30T09:00:00.000Z");
    await submitBid(
      fx.owner,
      { bidPackageId, method: "download", documentHash: "sha256:first" },
      fx.testDb.db,
      { complianceGate: cleanCompliance, now: first },
    );

    const error = await submitFails(bidPackageId);
    expect(error.code).toBe("wrong_status");
    expect(error.message).toContain(first.toISOString());

    const deliveries = await withCompany(
      fx.companyId,
      (tx) => tx.select().from(bidDelivery).where(eq(bidDelivery.bidPackageId, bidPackageId)),
      fx.testDb.db,
    );
    expect(deliveries).toHaveLength(1);
  });

  it("refuses a package with no estimate attached at all", async () => {
    const { bidPackageId } = await createBidPackage(
      fx.owner,
      { generalContractorName: "Turner", projectName: "Nothing priced", dueAt: DUE_AT },
      fx.testDb.db,
    );
    await beginBidding(fx.owner, { bidPackageId }, fx.testDb.db);

    const error = await submitFails(bidPackageId);
    // `priced` is the only status submitBid acts from, so an unpriced package
    // is refused on the status before the blocker sweep ever runs.
    expect(error.code).toBe("wrong_status");
    expect(error.message).toContain("bidding");

    // ...and the readiness read, which the detail page calls on any status,
    // says the same thing in the vocabulary the page renders.
    const readiness = await getBidSubmissionReadiness(
      fx.owner,
      bidPackageId,
      { complianceGate: cleanCompliance },
      fx.testDb.db,
    );
    expect(readiness.blockers.map((b) => b.reason)).toEqual(["no_estimate"]);
  });

  it("refuses when the attached estimate is no longer approved", async () => {
    const { estimateId } = await makeEstimate(fx, fx.ownerId, [{ quantity: 9 }]);
    const bidPackageId = await pricedPackage(estimateId, "Estimate reopened");
    // A revision reopened underneath the package: a raw write, so this is the
    // state itself and not a second call to the code under test.
    await withCompany(
      fx.companyId,
      (tx) => tx.update(estimate).set({ status: "draft" }).where(eq(estimate.id, estimateId)),
      fx.testDb.db,
    );

    const error = await submitFails(bidPackageId);
    expect(error.blockers?.map((b) => b.reason)).toEqual(["estimate_not_approved"]);
  });
});
