/**
 * THE REAL COMPLIANCE GATE (T093/T095/T098), on real Postgres (pglite, zero
 * env vars).
 *
 * Group G1 shipped the seam and a default that refused because there was no
 * store. Migration 0056 is the store, and this file is where "the submit
 * button now gives a real answer" is a test rather than a claim. Three
 * properties it exists to hold:
 *
 *   1. `asOf` IS PASSED, NEVER READ FROM THE CLOCK. Every case below places a
 *      certificate a day either side of a boundary and gets both answers out
 *      of the same rows in the same millisecond. Nothing sleeps — and two
 *      cases place it in 2019 and two in 2099, far from the wall clock in
 *      BOTH directions, because a fixture that straddles today gets the right
 *      answer from a gate that reads the clock as easily as from one that
 *      does not. The structural half then asserts the same property where a
 *      behavioural test cannot: the seam module never constructs a `Date`
 *      from nothing, and the three functions that carry `asOf` to it read the
 *      clock only to default a parameter nobody passed.
 *
 *   2. AN UNREADABLE STORE REFUSES. It does not report a clean bill of
 *      health, and it does not report one by accident either: the tri-state's
 *      `available: false` arm is driven with a transaction whose `select`
 *      throws.
 *
 *   3. ASSEMBLY WARNS, SUBMISSION REFUSES, on the same fact. Both halves are
 *      asserted against ONE lapsed certificate, in one case, so the asymmetry
 *      cannot rot by one side being changed without the other.
 */
import { readFileSync } from "node:fs";
import { eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { DatabaseTransaction } from "@/db";
import { bidDelivery, bidPackage } from "@/db/schema/bidding";
import { company } from "@/db/schema/company";
import { complianceDocument } from "@/db/schema/compliance";
import { withCompany, withoutTenant } from "@/db/tenancy";
import {
  constructedTargets,
  constructionSites,
  parseSource,
  REPO_ROOT,
  syntaxErrorCount,
} from "@/test/source-census";
import { createBiddingFixture, makeEstimate, type BiddingFixture } from "@/test/bidding-fixtures";
import {
  attachEstimate,
  beginBidding,
  BidDomainError,
  createBidPackage,
  getBidPackageDetail,
  getBidSubmissionReadiness,
  submitBid,
} from "./index";
import {
  COMPLIANCE_DAY_OFFSET_HOURS,
  complianceDay,
  complianceDocumentGate,
  requiredDocumentKindsFor,
  type ComplianceGate,
} from "./compliance";

let fx: BiddingFixture;

beforeAll(async () => {
  fx = await createBiddingFixture("compliance-gate");
});

afterAll(async () => {
  await fx.close();
});

beforeEach(async () => {
  await withCompany(
    fx.companyId,
    async (tx) => {
      await tx.delete(complianceDocument);
      await tx
        .update(company)
        .set({ bidRequiredDocumentKinds: ["insurance_certificate"] })
        .where(eq(company.id, fx.companyId));
    },
    fx.testDb.db,
  );
});

const asOf = (day: string) => new Date(`${day}T12:00:00.000Z`);

async function fileDocument(values: {
  kind?: "insurance_certificate" | "additional_insured_endorsement" | "w9" | "license";
  label?: string;
  expiresOn?: string | null;
  supersededBy?: string;
}): Promise<string> {
  return withCompany(
    fx.companyId,
    async (tx) => {
      const [row] = await tx
        .insert(complianceDocument)
        .values({
          companyId: fx.companyId,
          kind: values.kind ?? "insurance_certificate",
          label: values.label ?? "General liability 2026-27",
          expiresOn: values.expiresOn === undefined ? "2026-10-31" : values.expiresOn,
          createdBy: fx.ownerId,
          supersededBy: values.supersededBy ?? null,
          supersededAt: values.supersededBy ? new Date("2026-08-01T00:00:00.000Z") : null,
        })
        .returning({ id: complianceDocument.id });
      return row!.id;
    },
    fx.testDb.db,
  );
}

/** Run the gate the way `submitBid` runs it: inside a tenant transaction, against the designated kinds. */
async function verdictAt(day: string, kinds: readonly string[] = ["insurance_certificate"]) {
  return verdictAtInstant(asOf(day), kinds);
}

/** The same, at an exact instant rather than at noon — for the hours around the day boundary. */
async function verdictAtInstant(instant: Date, kinds: readonly string[] = ["insurance_certificate"]) {
  return withCompany(fx.companyId, (tx) => complianceDocumentGate(tx, fx.companyId, kinds, instant), fx.testDb.db);
}

describe("T093 — the reader over compliance_document", () => {
  it("is satisfied by a certificate in force, and reports it expired the day after it lapses — same rows, two instants, no sleeping", async () => {
    await fileDocument({ expiresOn: "2026-10-31" });

    // In force the day before, IN FORCE ON the expiry date itself...
    expect(await verdictAt("2026-10-30")).toEqual({ available: true, expired: [], missing: [] });
    expect(await verdictAt("2026-10-31")).toEqual({ available: true, expired: [], missing: [] });

    // ...and lapsed the morning after. A certificate reading "valid through
    // 31 October" covers the 31st, and a sub refused on the 31st would be
    // refused with cover in hand.
    expect(await verdictAt("2026-11-01")).toEqual({
      available: true,
      expired: [
        {
          kind: "insurance_certificate",
          label: "certificate of insurance",
          documentLabel: "General liability 2026-27",
          expiresOn: "2026-10-31",
        },
      ],
      missing: [],
    });
  });

  /**
   * THE BOUNDARY, INSIDE A MONTH.
   *
   * Every date fixture in the first draft of this file straddled a month end
   * (31 October / 1 November), and a mutation that truncated `complianceDay`
   * to `YYYY-MM` passed all of them: "2026-10-31" < "2026-10" is false and
   * "2026-10-31" < "2026-11" is true, so a month-granular day compares
   * CORRECTLY across a month end and wrongly everywhere else. Thirty-seven
   * green tests, one silently month-granular gate.
   *
   * So the rule is driven where it can actually break, and `complianceDay` is
   * asserted directly rather than only through its consequences.
   */
  it("judges a mid-month expiry to the DAY, not to the month", async () => {
    await fileDocument({ expiresOn: "2026-10-15" });

    expect(await verdictAt("2026-10-14")).toEqual({ available: true, expired: [], missing: [] });
    expect(await verdictAt("2026-10-15")).toEqual({ available: true, expired: [], missing: [] });

    const lapsed = await verdictAt("2026-10-16");
    expect(lapsed.expired).toEqual([expect.objectContaining({ expiresOn: "2026-10-15" })]);
  });

  /**
   * THE DAY THIS PRODUCT MEANS BY "TODAY", and the boundary it turns on.
   *
   * Not the UTC day. FR-032 asks for the company's timezone, there is no
   * such column, and judging in plain UTC put the whole error on the
   * contractor's side of the line: a Denver subcontractor pressing Submit at
   * 18:10 on the day their certificate expires is at 00:10 UTC the next day
   * and was refused with cover in hand. `complianceDay` runs ten hours
   * behind UTC — Hawaii, the last US zone to roll over — so the day turns at
   * 10:00 UTC and no US company is ever refused early. The whole argument is
   * on COMPLIANCE_DAY_OFFSET_HOURS.
   */
  it("reduces an instant to the calendar day it still is in the last US timezone", () => {
    expect(COMPLIANCE_DAY_OFFSET_HOURS).toBe(10);

    // One millisecond either side of the boundary, both ways.
    expect(complianceDay(new Date("2026-10-15T09:59:59.999Z"))).toBe("2026-10-14");
    expect(complianceDay(new Date("2026-10-15T10:00:00.000Z"))).toBe("2026-10-15");
    expect(complianceDay(new Date("2026-10-16T09:59:59.999Z"))).toBe("2026-10-15");

    // The case the offset exists for, in the hours it exists for: 18:10 in
    // Denver on the 15th.
    expect(complianceDay(new Date("2026-10-16T00:10:00.000Z"))).toBe("2026-10-15");

    // ...and nothing moves in the middle of the working day.
    expect(complianceDay(new Date("2026-01-02T12:00:00.000Z"))).toBe("2026-01-02");
  });

  it("holds a certificate in force through the evening it expires in Denver, and lapses it the next morning", async () => {
    await fileDocument({ expiresOn: "2026-10-15" });

    // 18:10 Denver on the expiry date — the submission this gate used to
    // refuse with the certificate in the contractor's hand.
    expect(await verdictAtInstant(new Date("2026-10-16T00:10:00.000Z"))).toEqual({
      available: true,
      expired: [],
      missing: [],
    });

    // ...and the morning after, once the last US timezone has rolled over.
    const lapsed = await verdictAtInstant(new Date("2026-10-16T10:00:00.000Z"));
    expect(lapsed.expired).toEqual([expect.objectContaining({ expiresOn: "2026-10-15" })]);
  });

  it("reports a designated kind with nothing on file as MISSING, not as expired — they are different refusals", async () => {
    expect(await verdictAt("2026-09-01")).toEqual({
      available: true,
      expired: [],
      missing: ["insurance_certificate"],
    });
  });

  it("treats a null expiry as in force forever — a W-9 does not lapse", async () => {
    await fileDocument({ kind: "w9", label: "W-9 signed 2024", expiresOn: null });
    expect(await verdictAt("2099-01-01", ["w9"])).toEqual({ available: true, expired: [], missing: [] });
  });

  it("is satisfied by ANY live certificate: a contractor holds general liability, auto and umbrella at once", async () => {
    await fileDocument({ label: "Auto liability 2025-26", expiresOn: "2026-08-31" });
    await fileDocument({ label: "General liability 2026-27", expiresOn: "2027-06-30" });

    expect(await verdictAt("2026-09-01")).toEqual({ available: true, expired: [], missing: [] });
  });

  it("when every certificate has lapsed, names the one that lapsed LAST — the most recent cover, and the date a GC will ask about", async () => {
    await fileDocument({ label: "General liability 2024-25", expiresOn: "2025-06-30" });
    await fileDocument({ label: "General liability 2025-26", expiresOn: "2026-06-30" });

    const verdict = await verdictAt("2026-09-01");
    expect(verdict.expired).toEqual([
      expect.objectContaining({ documentLabel: "General liability 2025-26", expiresOn: "2026-06-30" }),
    ]);
  });

  /**
   * SUPERSESSION IS THE POINT OF THE TABLE, so it is driven from both sides.
   * A retired certificate must not answer for the current one (or a company
   * would submit on cover they replaced), and it must not be MISTAKEN for the
   * current one either — the replacement is what answers.
   */
  it("ignores a superseded document, in both directions", async () => {
    const replacement = await fileDocument({ label: "General liability 2026-27", expiresOn: "2027-06-30" });
    await fileDocument({ label: "General liability 2025-26", expiresOn: "2026-06-30", supersededBy: replacement });

    // The live replacement satisfies it...
    expect(await verdictAt("2026-09-01")).toEqual({ available: true, expired: [], missing: [] });

    // ...and with ONLY superseded documents of the kind on file, the kind is
    // MISSING rather than satisfied by history. Built as a real chain — the
    // certificate replaced by a certificate replaced by an endorsement,
    // which supersession permits deliberately — because since migration 0057
    // the only way for a company to hold no live certificate is for the
    // chain to end somewhere else.
    const endorsement = await fileDocument({
      kind: "additional_insured_endorsement",
      label: "CG 20 10",
      expiresOn: "2027-06-30",
    });
    await withCompany(
      fx.companyId,
      (tx) =>
        tx
          .update(complianceDocument)
          .set({ supersededBy: endorsement, supersededAt: new Date("2026-08-02T00:00:00.000Z") })
          .where(eq(complianceDocument.id, replacement)),
      fx.testDb.db,
    );
    expect(await verdictAt("2026-09-01")).toEqual({
      available: true,
      expired: [],
      missing: ["insurance_certificate"],
    });
  });

  /**
   * THE CHAIN CANNOT POINT AT NOTHING — migration 0057's foreign key, driven.
   *
   * 0056 shipped `superseded_by` as a bare uuid: data-model.md section 5
   * calls it a nullable self reference and there was no FK behind it, so a
   * dangling pointer inserted cleanly and the row carrying it then vanished
   * from the gate, the sweep and the vault at once (all three read
   * `superseded_by is null`). The failure that produces is a WRONGFUL
   * REFUSAL — a designated kind reported missing because its only live
   * document was retired in favour of a document that does not exist.
   */
  it("refuses a supersession pointing at a document that does not exist, and refuses to delete one that is pointed at", async () => {
    const replacement = await fileDocument({ label: "General liability 2026-27", expiresOn: "2027-06-30" });
    await fileDocument({ label: "General liability 2025-26", expiresOn: "2026-06-30", supersededBy: replacement });

    // A pointer at a row that was never filed.
    await expect(
      fileDocument({
        label: "General liability 2024-25",
        expiresOn: "2025-06-30",
        supersededBy: "11111111-1111-1111-1111-111111111111",
      }),
    ).rejects.toThrow();

    // ...and removing the replacement out from under the row that points at
    // it, which is the same state arrived at from the other side.
    await expect(
      withCompany(
        fx.companyId,
        (tx) => tx.delete(complianceDocument).where(eq(complianceDocument.id, replacement)),
        fx.testDb.db,
      ),
    ).rejects.toThrow();

    // The vault is unchanged by either attempt: the live replacement still
    // answers, so nothing is refused that should not be.
    expect(await verdictAt("2026-09-01")).toEqual({ available: true, expired: [], missing: [] });
  });

  it("keeps the endorsement separate from the certificate — a COI on file does not satisfy the endorsement requirement (FR-031)", async () => {
    await fileDocument({ kind: "insurance_certificate", label: "General liability 2026-27", expiresOn: "2027-06-30" });

    const verdict = await verdictAt("2026-09-01", ["insurance_certificate", "additional_insured_endorsement"]);

    expect(verdict.expired).toEqual([]);
    expect(verdict.missing).toEqual(["additional_insured_endorsement"]);
  });

  it("consults nothing at all when no kind is designated — FR-032a's 'only designated kinds block a submission'", async () => {
    expect(await verdictAt("2026-09-01", [])).toEqual({ available: true, expired: [], missing: [] });
  });
});

describe("T093 — a store that cannot be read never degrades to 'everything is fine'", () => {
  const brokenTx = {
    select: () => {
      throw new Error('relation "compliance_document" does not exist');
    },
  } as unknown as DatabaseTransaction;

  it("reports available: false rather than an empty clean verdict", async () => {
    const verdict = await complianceDocumentGate(
      brokenTx,
      fx.companyId,
      ["insurance_certificate"],
      asOf("2026-09-01"),
    );
    expect(verdict).toEqual({ available: false, expired: [], missing: [] });
  });

  it("refuses the submission, and writes nothing", async () => {
    const { estimateId } = await makeEstimate(fx, fx.ownerId, [{ quantity: 9 }]);
    const bidPackageId = await pricedPackage(estimateId, "Unreadable vault");

    const throwing: ComplianceGate = async () => {
      throw new Error("the compliance store is unreachable");
    };

    await expect(
      submitBid(fx.owner, { bidPackageId, method: "download", documentHash: "sha256:x" }, fx.testDb.db, {
        complianceGate: throwing,
      }),
    ).rejects.toThrow();

    const [pkg] = await withCompany(
      fx.companyId,
      (tx) => tx.select().from(bidPackage).where(eq(bidPackage.id, bidPackageId)),
      fx.testDb.db,
    );
    expect(pkg?.status).toBe("priced");
    expect(pkg?.submittedAt).toBeNull();
    const deliveries = await withCompany(
      fx.companyId,
      (tx) => tx.select().from(bidDelivery).where(eq(bidDelivery.bidPackageId, bidPackageId)),
      fx.testDb.db,
    );
    expect(deliveries).toEqual([]);
  });

  /**
   * THE DESIGNATION IS PART OF THE CHECK, and it is read outside the gate.
   *
   * `complianceDocumentGate` turns its own unreadable store into
   * `available: false`, so a broken `compliance_document` refuses by name.
   * `company.bid_required_document_kinds` is read BEFORE it, and used not to
   * be inside anything — so an unreadable designation left `submitBid`
   * throwing a raw Postgres error with no `blockers` at all, and the
   * estimator got a driver message where the assembly surface, which wraps
   * the identical call, names it. The direction was always safe; what was
   * missing is the half of the brief that says "naming what it could not
   * verify".
   */
  it("refuses BY NAME when the DESIGNATION cannot be read either, not with a raw driver error", async () => {
    const { estimateId } = await makeEstimate(fx, fx.ownerId, [{ quantity: 9 }]);
    const bidPackageId = await pricedPackage(estimateId, "Unreadable designation");

    let error: BidDomainError | undefined;
    await withoutTenant(
      (tx) => tx.execute(sql`alter table company rename column bid_required_document_kinds to brdk_hidden`),
      fx.testDb.db,
    );
    try {
      await submitBid(fx.owner, { bidPackageId, method: "download", documentHash: "sha256:x" }, fx.testDb.db, {
        now: asOf("2026-09-01"),
      });
    } catch (caught) {
      error = caught as BidDomainError;
    } finally {
      await withoutTenant(
        (tx) => tx.execute(sql`alter table company rename column brdk_hidden to bid_required_document_kinds`),
        fx.testDb.db,
      );
    }

    expect(error).toBeInstanceOf(BidDomainError);
    expect(error?.code).toBe("not_ready");
    expect(error?.blockers?.map((blocker) => blocker.reason)).toEqual(["compliance_unverifiable"]);
    expect(error?.message).toContain("could not be read");

    // ...and nothing was written, which is the half that was already right.
    const [pkg] = await withCompany(
      fx.companyId,
      (tx) => tx.select().from(bidPackage).where(eq(bidPackage.id, bidPackageId)),
      fx.testDb.db,
    );
    expect(pkg?.status).toBe("priced");
    const deliveries = await withCompany(
      fx.companyId,
      (tx) => tx.select().from(bidDelivery).where(eq(bidDelivery.bidPackageId, bidPackageId)),
      fx.testDb.db,
    );
    expect(deliveries).toEqual([]);
  });

  it("refuses by name when the gate reports the store unreadable, rather than with a raw driver error", async () => {
    const { estimateId } = await makeEstimate(fx, fx.ownerId, [{ quantity: 9 }]);
    const bidPackageId = await pricedPackage(estimateId, "Unverifiable vault");

    const unreadable: ComplianceGate = async () => ({ available: false, expired: [], missing: [] });

    let error: BidDomainError | undefined;
    try {
      await submitBid(fx.owner, { bidPackageId, method: "download", documentHash: "sha256:x" }, fx.testDb.db, {
        complianceGate: unreadable,
      });
    } catch (caught) {
      error = caught as BidDomainError;
    }
    expect(error?.blockers?.map((blocker) => blocker.reason)).toEqual(["compliance_unverifiable"]);
    expect(error?.message).toContain("could not be read");
  });
});

describe("T093 / FR-032a — the designation comes from the company column", () => {
  it("reads what the company designated, not a code default", async () => {
    await withCompany(
      fx.companyId,
      (tx) =>
        tx
          .update(company)
          .set({ bidRequiredDocumentKinds: ["license", "bonding_capacity"] })
          .where(eq(company.id, fx.companyId)),
      fx.testDb.db,
    );

    const kinds = await withCompany(
      fx.companyId,
      (tx) => requiredDocumentKindsFor(tx, fx.companyId),
      fx.testDb.db,
    );
    expect(kinds).toEqual(["license", "bonding_capacity"]);
  });

  it("a company that designated NOTHING submits freely, with an empty vault — deliberate, and not a hole to be tightened", async () => {
    await withCompany(
      fx.companyId,
      (tx) => tx.update(company).set({ bidRequiredDocumentKinds: [] }).where(eq(company.id, fx.companyId)),
      fx.testDb.db,
    );

    const { estimateId } = await makeEstimate(fx, fx.ownerId, [{ quantity: 9 }]);
    const bidPackageId = await pricedPackage(estimateId, "Designates nothing");

    const readiness = await getBidSubmissionReadiness(fx.owner, bidPackageId, {}, fx.testDb.db);
    expect(readiness).toEqual({ ready: true, blockers: [] });

    const result = await submitBid(
      fx.owner,
      { bidPackageId, method: "download", documentHash: "sha256:clean" },
      fx.testDb.db,
    );
    expect(result.bidDeliveryId).toBeTruthy();
  });

  /**
   * A COMPANY ROW THAT CANNOT BE READ FALLS BACK TO THE DEFAULT, NOT TO THE
   * EMPTY SET.
   *
   * The empty set is the tempting fallback and it is the wrong direction: it
   * would let an unreadable settings row wave a submission through. Driven by
   * asking for a company id RLS will not show this transaction, which is the
   * shape of every "the row is not there" failure.
   */
  it("falls back to FR-032a's default when the company row cannot be read, so the submission still refuses", async () => {
    const invisible = "00000000-0000-4000-8000-0000000000ff";
    const kinds = await withCompany(fx.companyId, (tx) => requiredDocumentKindsFor(tx, invisible), fx.testDb.db);
    expect(kinds).toEqual([
      "insurance_certificate",
      "additional_insured_endorsement",
      "w9",
      "license",
    ]);
  });

  it("a company whose designated kinds are all on file and in force submits — the gate is not simply a refusal machine", async () => {
    await fileDocument({ expiresOn: "2027-06-30" });

    const { estimateId } = await makeEstimate(fx, fx.ownerId, [{ quantity: 9 }]);
    const bidPackageId = await pricedPackage(estimateId, "Everything in force");

    const result = await submitBid(
      fx.owner,
      { bidPackageId, method: "download", documentHash: "sha256:ok" },
      fx.testDb.db,
      { now: asOf("2026-09-01") },
    );
    expect(result.submittedAt).toEqual(asOf("2026-09-01"));
  });
});

describe("T092 / T098 / FR-032 — assembly WARNS, submission REFUSES, on the same lapsed certificate", () => {
  it("warns on assembly, naming the document and the date it lapsed", async () => {
    await fileDocument({ label: "General liability 2025-26", expiresOn: "2026-06-30" });
    const { estimateId } = await makeEstimate(fx, fx.ownerId, [{ quantity: 9 }]);
    const bidPackageId = await pricedPackage(estimateId, "Lapsed COI");

    const detail = await getBidPackageDetail(fx.owner, bidPackageId, fx.testDb.db, { asOf: asOf("2026-09-01") });

    expect(detail.complianceWarnings).toEqual([
      expect.objectContaining({ reason: "compliance_expired", subject: "insurance_certificate" }),
    ]);
    expect(detail.complianceWarnings[0]!.detail).toContain("certificate of insurance");
    expect(detail.complianceWarnings[0]!.detail).toContain("General liability 2025-26");
    expect(detail.complianceWarnings[0]!.detail).toContain("2026-06-30");

    // ...and the package is still readable. A warning does not blank the page
    // the estimator is trying to finish.
    expect(detail.package.id).toBe(bidPackageId);
    expect(detail.package.status).toBe("priced");
  });

  it("REFUSES the submission on the same certificate — the asymmetry, both halves in one case", async () => {
    await fileDocument({ label: "General liability 2025-26", expiresOn: "2026-06-30" });
    const { estimateId } = await makeEstimate(fx, fx.ownerId, [{ quantity: 9 }]);
    const bidPackageId = await pricedPackage(estimateId, "Lapsed COI refuses");

    const detail = await getBidPackageDetail(fx.owner, bidPackageId, fx.testDb.db, { asOf: asOf("2026-09-01") });
    expect(detail.complianceWarnings).toHaveLength(1);

    let error: BidDomainError | undefined;
    try {
      await submitBid(fx.owner, { bidPackageId, method: "download", documentHash: "sha256:x" }, fx.testDb.db, {
        now: asOf("2026-09-01"),
      });
    } catch (caught) {
      error = caught as BidDomainError;
    }
    expect(error?.code).toBe("not_ready");
    expect(error?.blockers?.map((blocker) => blocker.reason)).toEqual(["compliance_expired"]);
    expect(error?.message).toContain("General liability 2025-26");
  });

  it("warns an ESTIMATOR too — the role that assembles the package is the role that needs the week's notice", async () => {
    await fileDocument({ label: "General liability 2025-26", expiresOn: "2026-06-30" });
    const { estimateId } = await makeEstimate(fx, fx.ownerId, [{ quantity: 9 }]);
    const bidPackageId = await pricedPackage(estimateId, "Estimator warned");

    const detail = await getBidPackageDetail(fx.estimator, bidPackageId, fx.testDb.db, { asOf: asOf("2026-09-01") });
    expect(detail.complianceWarnings.map((warning) => warning.reason)).toEqual(["compliance_expired"]);
  });

  it("says nothing at all when every designated document is in force — a warning nobody needs is a warning people learn to skip", async () => {
    await fileDocument({ expiresOn: "2027-06-30" });
    const { estimateId } = await makeEstimate(fx, fx.ownerId, [{ quantity: 9 }]);
    const bidPackageId = await pricedPackage(estimateId, "All current");

    const detail = await getBidPackageDetail(fx.owner, bidPackageId, fx.testDb.db, { asOf: asOf("2026-09-01") });
    expect(detail.complianceWarnings).toEqual([]);
  });

  it("does NOT refuse assembly when the vault cannot be read — it warns and the page still renders", async () => {
    const { estimateId } = await makeEstimate(fx, fx.ownerId, [{ quantity: 9 }]);
    const bidPackageId = await pricedPackage(estimateId, "Vault down");

    const throwing: ComplianceGate = async () => {
      throw new Error("the compliance store is unreachable");
    };

    const detail = await getBidPackageDetail(fx.owner, bidPackageId, fx.testDb.db, {
      complianceGate: throwing,
      asOf: asOf("2026-09-01"),
    });

    expect(detail.package.id).toBe(bidPackageId);
    expect(detail.complianceWarnings.map((warning) => warning.reason)).toEqual(["compliance_unverifiable"]);
  });
});

/**
 * THE INSTANT IS THE CALLER'S, AND THE WALL CLOCK IS NOT AN INPUT.
 *
 * Every fixture above this line is placed RELATIVE TO TODAY: the lapsed
 * cases use a date already past, the in-force cases a date still future.
 * That is a suite a gate reading `new Date()` passes, because the two
 * instants agree — and it is exactly how three mutations on the plumbing
 * between `submitBid` and this gate survived a green run, `asOf: now` ->
 * `asOf: new Date()` among them. It is R08's shape one layer up: a fixture
 * set that happens to compare correctly.
 *
 * So the four cases below put the certificate WHERE THE CLOCK CANNOT REACH,
 * in both directions — cover that lapsed years before this code was written,
 * and cover that does not lapse until 2099. Their verdicts are OPPOSITE, so
 * no single wrong reading of the clock satisfies both: a gate that silently
 * reads it says "expired" where the answer is "in force" and "in force"
 * where the answer is "expired", and says both on any day anyone runs this.
 */
describe("T093 — the verdict follows `asOf`, not the machine's clock", () => {
  it("SUBMITS on a certificate that lapsed in 2019, because the submission is dated inside its cover", async () => {
    await fileDocument({ label: "General liability 2018-19", expiresOn: "2019-06-30" });
    const { estimateId } = await makeEstimate(fx, fx.ownerId, [{ quantity: 9 }]);
    const bidPackageId = await pricedPackage(estimateId, "Dated inside 2019 cover");

    const stampedAt = asOf("2019-03-01");
    const result = await submitBid(
      fx.owner,
      { bidPackageId, method: "download", documentHash: "sha256:2019" },
      fx.testDb.db,
      { now: stampedAt },
    );

    // The verdict AND the record, from one instant: the submission is stamped
    // with the moment expiry was judged against, which is the half of
    // `SubmitBidOptions.now`'s docstring nothing used to hold.
    expect(result.submittedAt).toEqual(stampedAt);
    const [pkg] = await withCompany(
      fx.companyId,
      (tx) => tx.select().from(bidPackage).where(eq(bidPackage.id, bidPackageId)),
      fx.testDb.db,
    );
    expect(pkg?.status).toBe("submitted");
    expect(pkg?.submittedAt).toEqual(stampedAt);
  });

  it("REFUSES on a certificate that is in force today, because the submission is dated 2100", async () => {
    await fileDocument({ label: "General liability 2098-99", expiresOn: "2099-06-30" });
    const { estimateId } = await makeEstimate(fx, fx.ownerId, [{ quantity: 9 }]);
    const bidPackageId = await pricedPackage(estimateId, "Dated after 2099 cover");

    let error: BidDomainError | undefined;
    try {
      await submitBid(fx.owner, { bidPackageId, method: "download", documentHash: "sha256:2100" }, fx.testDb.db, {
        now: asOf("2100-03-01"),
      });
    } catch (caught) {
      error = caught as BidDomainError;
    }
    expect(error?.code).toBe("not_ready");
    expect(error?.blockers?.map((blocker) => blocker.reason)).toEqual(["compliance_expired"]);
    expect(error?.message).toContain("2099-06-30");

    const [pkg] = await withCompany(
      fx.companyId,
      (tx) => tx.select().from(bidPackage).where(eq(bidPackage.id, bidPackageId)),
      fx.testDb.db,
    );
    expect(pkg?.status).toBe("priced");
  });

  it("warns on assembly by the instant it is given — silent inside 2019 cover, loud the day after it lapsed", async () => {
    await fileDocument({ label: "General liability 2018-19", expiresOn: "2019-06-30" });
    const { estimateId } = await makeEstimate(fx, fx.ownerId, [{ quantity: 9 }]);
    const bidPackageId = await pricedPackage(estimateId, "Assembly inside 2019 cover");

    const inside = await getBidPackageDetail(fx.owner, bidPackageId, fx.testDb.db, { asOf: asOf("2019-03-01") });
    expect(inside.complianceWarnings).toEqual([]);

    const after = await getBidPackageDetail(fx.owner, bidPackageId, fx.testDb.db, { asOf: asOf("2019-07-02") });
    expect(after.complianceWarnings.map((warning) => warning.reason)).toEqual(["compliance_expired"]);
    expect(after.complianceWarnings[0]!.detail).toContain("2019-06-30");
  });

  it("...and the same, a century the other way: silent inside 2099 cover, loud in 2100", async () => {
    await fileDocument({ label: "General liability 2098-99", expiresOn: "2099-06-30" });
    const { estimateId } = await makeEstimate(fx, fx.ownerId, [{ quantity: 9 }]);
    const bidPackageId = await pricedPackage(estimateId, "Assembly inside 2099 cover");

    const inside = await getBidPackageDetail(fx.owner, bidPackageId, fx.testDb.db, { asOf: asOf("2099-01-01") });
    expect(inside.complianceWarnings).toEqual([]);

    const after = await getBidPackageDetail(fx.owner, bidPackageId, fx.testDb.db, { asOf: asOf("2100-01-01") });
    expect(after.complianceWarnings.map((warning) => warning.reason)).toEqual(["compliance_expired"]);
  });
});

/**
 * THE STRUCTURAL HALF: nothing on this path reads the clock behind the
 * caller's back.
 *
 * The behavioural cases above are what make the property load-bearing; this
 * is what makes a REGRESSION in it legible, because a behavioural test alone
 * would still pass on the day somebody removed the parameter and the fixture
 * moved with it.
 *
 * TWO FILES, TWO DIFFERENT QUESTIONS, AND THE SECOND IS THE ONE THAT WAS
 * MISSING. `compliance.ts` may not read the clock AT ALL, so the question
 * there is whether it constructs a `Date` from nothing. `index.ts`
 * legitimately reads the clock nine times — every `options.now ?? new Date()`
 * default in the module — so the same question there would be useless, and
 * the narrower one is asked instead: INSIDE the three functions that carry
 * `asOf` from `submitBid` to the gate, the only permitted clock read is the
 * one that defaults an absent parameter. That is what `constructionSites`
 * exists for, and it is what kills `asOf: now` -> `asOf: new Date()`.
 *
 * WHAT THIS STILL CANNOT SEE, said plainly rather than left to be found: it
 * looks for `new` expressions, so a clock read written as
 * `asOf.setTime(Date.now())` is invisible to it. The behavioural cases above
 * catch that one — which is the division of labour, not an accident.
 */
describe("T093 — `asOf` is passed, never read from the clock", () => {
  it("constructs no Date from nothing anywhere in the compliance seam", () => {
    const parsed = parseSource(
      "src/modules/bidding/compliance.ts",
      readFileSync(`${REPO_ROOT}src/modules/bidding/compliance.ts`, "utf8"),
    );
    expect(syntaxErrorCount(parsed)).toBe(0);

    // Non-vacuity: the walk must see the module's real construction sites, so
    // a file that failed to parse (or a path that resolved to nothing) cannot
    // pass this by finding an empty list.
    const clockReads = constructionSites(parsed).filter(
      (site) => site.target === "Date" && site.argumentCount === 0,
    );
    expect(
      clockReads,
      "the compliance gate read the clock — `asOf` must be the only instant it knows about, or expiry " +
        "is judged against a different moment from the one the submission is stamped with",
    ).toEqual([]);

    // `new Date(ms)` is arithmetic on an instant the caller supplied and is
    // not a clock read; the file does that twice, deliberately
    // (`complianceDay` and `addComplianceDays`), so the count is PINNED
    // rather than left at "none" — a third one is a decision somebody should
    // have to write down here.
    expect(constructedTargets(parsed).filter((target) => target === "Date")).toHaveLength(2);

    // ...and the detector fires on a file that DOES read the clock.
    const planted = parseSource(
      "src/modules/bidding/compliance.ts",
      "export const gate = async () => ({ at: new Date() });\n",
    );
    expect(constructionSites(planted).map((site) => site.target)).toContain("Date");
  });

  it("reads the clock in the submission path ONLY to default a parameter nobody passed", () => {
    const label = "src/modules/bidding/index.ts";
    const parsed = parseSource(label, readFileSync(`${REPO_ROOT}${label}`, "utf8"));
    expect(syntaxErrorCount(parsed)).toBe(0);

    // The three places `asOf` travels through between the Submit button and
    // `complianceDocumentGate`. Each is asserted PRESENT first: a function
    // that constructs nothing has no sites at all, so a rename would
    // otherwise leave this passing on an empty list.
    const carriers = ["submitBid", "getBidSubmissionReadinessInTx", "getBidAssemblyComplianceWarningsInTx"];
    const sites = constructionSites(parsed).filter((site) => site.target === "Date");
    for (const carrier of carriers) {
      expect(
        sites.filter((site) => site.enclosingFunction === carrier),
        `${carrier} constructs no Date at all — it has been renamed or removed, and this guard was watching a name that no longer exists`,
      ).toHaveLength(1);
    }

    // The property: every clock read inside them defaults an absent option.
    // A `new Date()` written anywhere else in these three — passed as `asOf`,
    // assigned over the parameter, handed to the gate — has no `??` above it
    // and lands here.
    const unaccounted = sites.filter(
      (site) =>
        carriers.includes(site.enclosingFunction ?? "") &&
        !(site.defaultFor === "options.now" || site.defaultFor === "options.asOf"),
    );
    expect(
      unaccounted,
      "a compliance carrier read the clock somewhere other than its own `options.X ?? new Date()` default — " +
        "the instant the submission is stamped with and the instant expiry is judged against have come apart",
    ).toEqual([]);

    // ...and the detector fires on the mutation it was written for: the
    // readiness sweep handed a fresh clock read instead of the caller's
    // instant, inside the function whose parameter it ignores.
    const planted = parseSource(
      label,
      "export async function submitBid(o: { now?: Date }) {\n" +
        "  const now = o.now ?? new Date();\n" +
        "  return readiness({ asOf: new Date() }) && now;\n" +
        "}\n",
    );
    expect(
      constructionSites(planted).filter(
        (site) => site.target === "Date" && site.enclosingFunction === "submitBid" && site.defaultFor === null,
      ),
    ).toHaveLength(1);
  });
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
