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
 *      of the same rows in the same millisecond. Nothing sleeps, and the
 *      structural half asserts the gate's own module never constructs a
 *      `Date` at all — because a test that only checks the behaviour would
 *      still pass on the day somebody "simplified" the parameter away.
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
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { DatabaseTransaction } from "@/db";
import { bidDelivery, bidPackage } from "@/db/schema/bidding";
import { company } from "@/db/schema/company";
import { complianceDocument } from "@/db/schema/compliance";
import { withCompany } from "@/db/tenancy";
import { constructedTargets, parseSource, REPO_ROOT, syntaxErrorCount } from "@/test/source-census";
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
  return withCompany(fx.companyId, (tx) => complianceDocumentGate(tx, fx.companyId, kinds, asOf(day)), fx.testDb.db);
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

  it("reduces an instant to its UTC calendar day, whole", () => {
    expect(complianceDay(new Date("2026-10-15T00:00:00.000Z"))).toBe("2026-10-15");
    expect(complianceDay(new Date("2026-10-15T23:59:59.999Z"))).toBe("2026-10-15");
    expect(complianceDay(new Date("2026-01-02T12:00:00.000Z"))).toBe("2026-01-02");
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

    // ...and with ONLY a superseded document on file, the kind is missing
    // rather than satisfied by history.
    await withCompany(
      fx.companyId,
      (tx) => tx.delete(complianceDocument).where(eq(complianceDocument.id, replacement)),
      fx.testDb.db,
    );
    expect(await verdictAt("2026-09-01")).toEqual({
      available: true,
      expired: [],
      missing: ["insurance_certificate"],
    });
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
 * THE STRUCTURAL HALF: the gate's module never reads the clock.
 *
 * Every behavioural case above would still pass if `complianceDocumentGate`
 * ignored `asOf` and called `new Date()` on a machine whose today happened to
 * agree — and it would pass on every OTHER day too, because the test data
 * moves with the fixture. So the property is asserted where it lives: the
 * parser is asked what the file CONSTRUCTS, and the answer must not include
 * `Date`.
 */
describe("T093 — `asOf` is passed, never read from the clock", () => {
  it("constructs no Date anywhere in the compliance seam", () => {
    const parsed = parseSource(
      "src/modules/bidding/compliance.ts",
      readFileSync(`${REPO_ROOT}src/modules/bidding/compliance.ts`, "utf8"),
    );
    expect(syntaxErrorCount(parsed)).toBe(0);

    // Non-vacuity: the walk must see the module's real construction sites, so
    // a file that failed to parse (or a path that resolved to nothing) cannot
    // pass this by finding an empty list.
    const targets = constructedTargets(parsed);
    expect(
      targets,
      "the compliance gate constructed a Date — `asOf` must be the only instant it knows about, or expiry " +
        "is judged against a different moment from the one the submission is stamped with",
    ).not.toContain("Date");

    // ...and the detector fires on a file that DOES read the clock.
    const planted = parseSource(
      "src/modules/bidding/compliance.ts",
      "export const gate = async () => ({ at: new Date() });\n",
    );
    expect(constructedTargets(planted)).toContain("Date");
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
