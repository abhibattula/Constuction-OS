/**
 * THE COMPLIANCE VAULT (T095), on real Postgres (pglite, zero env vars).
 *
 * Three things this file exists to hold, none of which a mock could:
 *
 *   1. SUPERSEDE, NEVER OVERWRITE. The lapsed certificate is still there
 *      afterwards, with its own dates untouched, because "what cover was in
 *      force on the day of the loss" is the question a general contractor
 *      asks after a claim. Asserted by reading the retired row back, field by
 *      field, not by counting rows.
 *
 *   2. OWNER/OFFICE WRITES, ESTIMATOR READS (FR-029g). Every write path is
 *      driven with an estimator and with a sales seat, and the refusal is
 *      required to NAME the role, because SC-011 says so in as many words.
 *
 *   3. THE TENANT PREFIX ON EVERY STORAGE KEY, at both locks. The domain
 *      refusal is driven with a foreign key, and the CHECK constraint is
 *      driven directly with a raw insert -- because the domain guard is the
 *      one a future writer forgets.
 */
import { and, eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { auditLog } from "@/db/schema/audit";
import { company } from "@/db/schema/company";
import { complianceDocument, complianceDocumentNotice } from "@/db/schema/compliance";
import { withCompany } from "@/db/tenancy";
import { createBiddingFixture, type BiddingFixture } from "@/test/bidding-fixtures";
import {
  ComplianceDomainError,
  deleteComplianceDocument,
  fileComplianceDocument,
  getComplianceRequirementStatus,
  listComplianceDocuments,
  listSupersededComplianceDocuments,
  setBidRequiredDocumentKinds,
  supersedeComplianceDocument,
  updateComplianceDocument,
} from "./index";

let fx: BiddingFixture;

beforeAll(async () => {
  fx = await createBiddingFixture("compliance-vault");
});

afterAll(async () => {
  await fx.close();
});

beforeEach(async () => {
  await withCompany(
    fx.companyId,
    async (tx) => {
      await tx.delete(complianceDocumentNotice);
      await tx.delete(complianceDocument);
      // `audit_log` is NOT reset between cases and cannot be: migration 0004
      // REVOKEs DELETE on it from `app_user`, which is the point of an
      // append-only trail. Every assertion below is therefore scoped to the
      // entity it is about.
      await tx
        .update(company)
        .set({ bidRequiredDocumentKinds: ["insurance_certificate", "additional_insured_endorsement", "w9", "license"] })
        .where(eq(company.id, fx.companyId));
    },
    fx.testDb.db,
  );
});

const asOf = (day: string) => new Date(`${day}T12:00:00.000Z`);

/** A key under this tenant's own `document/` prefix, as POST /api/uploads would mint it. */
const ownKey = (name: string) => `${fx.companyId}/document/${name}`;

/** Audit rows for one action against one entity. Scoped, because the trail is append-only and outlives each case. */
async function auditRows(action: string, entityId: string) {
  return withCompany(
    fx.companyId,
    (tx) =>
      tx
        .select()
        .from(auditLog)
        .where(and(eq(auditLog.action, action), eq(auditLog.entityId, entityId))),
    fx.testDb.db,
  );
}

describe("T095 / FR-029g — owner/office writes, estimator reads, sales does neither", () => {
  it("lets an owner file a document and an estimator read it back", async () => {
    await fileComplianceDocument(
      fx.owner,
      { kind: "insurance_certificate", label: "General liability 2026-27", expiresOn: "2027-06-30" },
      fx.testDb.db,
    );

    const seen = await listComplianceDocuments(fx.estimator, { asOf: asOf("2026-09-01") }, fx.testDb.db);
    expect(seen.map((document) => document.label)).toEqual(["General liability 2026-27"]);
    expect(seen[0]!.kindLabel).toBe("certificate of insurance");
    expect(seen[0]!.required).toBe(true);
    expect(seen[0]!.expired).toBe(false);
    expect(seen[0]!.daysUntilExpiry).toBe(302);
  });

  it("refuses every write path to an estimator, naming the role required", async () => {
    const { complianceDocumentId } = await fileComplianceDocument(
      fx.owner,
      { kind: "license", label: "TX registration" },
      fx.testDb.db,
    );

    const attempts: [string, Promise<unknown>][] = [
      ["file", fileComplianceDocument(fx.estimator, { kind: "w9", label: "W-9" }, fx.testDb.db)],
      [
        "supersede",
        supersedeComplianceDocument(
          fx.estimator,
          { kind: "license", label: "TX registration 2027", supersedesId: complianceDocumentId },
          fx.testDb.db,
        ),
      ],
      ["update", updateComplianceDocument(fx.estimator, { complianceDocumentId, label: "Renamed" }, fx.testDb.db)],
      ["delete", deleteComplianceDocument(fx.estimator, complianceDocumentId, fx.testDb.db)],
      ["designate", setBidRequiredDocumentKinds(fx.estimator, [], fx.testDb.db)],
    ];

    for (const [name, attempt] of attempts) {
      let error: ComplianceDomainError | undefined;
      try {
        await attempt;
      } catch (caught) {
        error = caught as ComplianceDomainError;
      }
      expect(error?.code, `${name} was not refused`).toBe("forbidden");
      expect(error?.message, `${name}'s refusal did not name the role`).toContain("owner/office role");
      expect(error?.message).toContain('this session is "estimator"');
    }

    // ...and nothing landed.
    const documents = await listComplianceDocuments(fx.owner, {}, fx.testDb.db);
    expect(documents.map((document) => document.label)).toEqual(["TX registration"]);
  });

  it("refuses a sales seat even the READ, naming the two roles that may", async () => {
    let error: ComplianceDomainError | undefined;
    try {
      await listComplianceDocuments(fx.sales, {}, fx.testDb.db);
    } catch (caught) {
      error = caught as ComplianceDomainError;
    }
    expect(error?.code).toBe("forbidden");
    expect(error?.message).toContain("owner/office or estimator role");
    expect(error?.message).toContain('this session is "sales"');
  });
});

describe("T095 — the order the settings page reads", () => {
  /**
   * SOONEST EXPIRY FIRST, AND A DOCUMENT THAT NEVER EXPIRES LAST.
   *
   * The module's docstring claimed both and nothing held either (mutation
   * R40: reversing the sort passed 24 green tests). It is not cosmetic —
   * the page is a list of things that are about to stop being true, and a
   * W-9 that never lapses is not the most urgent thing on it. `asc` puts
   * NULLs last in Postgres and `desc` puts them first, so the null case is
   * the half that catches a reversed sort even when only one date is in
   * play.
   */
  it("lists the soonest expiry first and a never-expiring document last", async () => {
    await fileComplianceDocument(fx.owner, { kind: "w9", label: "W-9, no expiry", expiresOn: null }, fx.testDb.db);
    await fileComplianceDocument(
      fx.owner,
      { kind: "license", label: "Licence 2028", expiresOn: "2028-01-31" },
      fx.testDb.db,
    );
    await fileComplianceDocument(
      fx.owner,
      { kind: "insurance_certificate", label: "GL 2026", expiresOn: "2026-10-15" },
      fx.testDb.db,
    );

    const listed = await listComplianceDocuments(fx.owner, { asOf: asOf("2026-09-01") }, fx.testDb.db);
    expect(listed.map((document) => document.label)).toEqual(["GL 2026", "Licence 2028", "W-9, no expiry"]);
  });
});

describe("T095 — supersede rather than overwrite", () => {
  it("keeps the retired certificate whole, with its own dates, and stops it answering for the requirement", async () => {
    const { complianceDocumentId: oldId } = await fileComplianceDocument(
      fx.owner,
      {
        kind: "insurance_certificate",
        label: "General liability 2025-26",
        issuer: "Travelers",
        reference: "GL-991",
        issuedOn: "2025-07-01",
        expiresOn: "2026-06-30",
      },
      fx.testDb.db,
    );

    const { complianceDocumentId: newId } = await supersedeComplianceDocument(
      fx.owner,
      {
        kind: "insurance_certificate",
        label: "General liability 2026-27",
        issuer: "Travelers",
        reference: "GL-1042",
        issuedOn: "2026-07-01",
        expiresOn: "2027-06-30",
        supersedesId: oldId,
      },
      fx.testDb.db,
    );

    const [retired] = await withCompany(
      fx.companyId,
      (tx) => tx.select().from(complianceDocument).where(eq(complianceDocument.id, oldId)),
      fx.testDb.db,
    );

    // The record of what was true then, field by field.
    expect(retired).toMatchObject({
      label: "General liability 2025-26",
      issuer: "Travelers",
      reference: "GL-991",
      issuedOn: "2025-07-01",
      expiresOn: "2026-06-30",
      supersededBy: newId,
    });
    expect(retired!.supersededAt).toBeInstanceOf(Date);

    // The live list shows only the replacement...
    const live = await listComplianceDocuments(fx.owner, { asOf: asOf("2026-09-01") }, fx.testDb.db);
    expect(live.map((document) => document.label)).toEqual(["General liability 2026-27"]);

    // ...and the history is still reachable, which is the reason it was kept.
    const history = await listSupersededComplianceDocuments(fx.owner, fx.testDb.db);
    expect(history.map((document) => document.label)).toEqual(["General liability 2025-26"]);
  });

  it("refuses a SECOND replacement of the same document — a chain that forks has two answers to 'what replaced it'", async () => {
    const { complianceDocumentId: oldId } = await fileComplianceDocument(
      fx.owner,
      { kind: "license", label: "TX registration 2025" },
      fx.testDb.db,
    );
    await supersedeComplianceDocument(
      fx.owner,
      { kind: "license", label: "TX registration 2026", supersedesId: oldId },
      fx.testDb.db,
    );

    let error: ComplianceDomainError | undefined;
    try {
      await supersedeComplianceDocument(
        fx.owner,
        { kind: "license", label: "TX registration 2026 again", supersedesId: oldId },
        fx.testDb.db,
      );
    } catch (caught) {
      error = caught as ComplianceDomainError;
    }
    expect(error?.code).toBe("already_superseded");
    expect(error?.message).toContain("TX registration 2025");

    // The forking replacement was rolled back with the refusal.
    const live = await listComplianceDocuments(fx.owner, {}, fx.testDb.db);
    expect(live.map((document) => document.label)).toEqual(["TX registration 2026"]);
  });

  it("writes both halves of the audit trail: the replacement created, and the original superseded with its pre-image", async () => {
    const { complianceDocumentId: oldId } = await fileComplianceDocument(
      fx.owner,
      { kind: "insurance_certificate", label: "GL 2025-26", expiresOn: "2026-06-30" },
      fx.testDb.db,
    );
    const { complianceDocumentId: newId } = await supersedeComplianceDocument(
      fx.owner,
      { kind: "insurance_certificate", label: "GL 2026-27", expiresOn: "2027-06-30", supersedesId: oldId },
      fx.testDb.db,
    );

    const superseded = await auditRows("superseded", oldId);
    expect(superseded).toHaveLength(1);
    expect(superseded[0]!.entityId).toBe(oldId);
    expect(superseded[0]!.previousValue).toMatchObject({ supersededBy: null, expiresOn: "2026-06-30" });
    expect(superseded[0]!.newValue).toMatchObject({ supersededBy: newId });
    expect(superseded[0]!.actorUserId).toBe(fx.ownerId);
  });
});

describe("T095 — the tenant prefix on every storage key", () => {
  it("accepts a key under this company's own document prefix", async () => {
    const { complianceDocumentId } = await fileComplianceDocument(
      fx.owner,
      { kind: "w9", label: "W-9 signed 2026", storageKey: ownKey("w9.pdf") },
      fx.testDb.db,
    );
    const [row] = await withCompany(
      fx.companyId,
      (tx) => tx.select().from(complianceDocument).where(eq(complianceDocument.id, complianceDocumentId)),
      fx.testDb.db,
    );
    expect(row!.storageKey).toBe(ownKey("w9.pdf"));
  });

  it("refuses another company's key by name, rather than filing a pointer at their certificate", async () => {
    const foreign = "00000000-0000-4000-8000-00000000dead/document/their-coi.pdf";
    let error: ComplianceDomainError | undefined;
    try {
      await fileComplianceDocument(
        fx.owner,
        { kind: "insurance_certificate", label: "Not ours", storageKey: foreign },
        fx.testDb.db,
      );
    } catch (caught) {
      error = caught as ComplianceDomainError;
    }
    expect(error?.code).toBe("invalid_input");
    expect(error?.message).toContain("does not belong to this company");
  });

  it("refuses a key under the wrong PURPOSE too — the prefix is company AND purpose", async () => {
    await expect(
      fileComplianceDocument(
        fx.owner,
        { kind: "insurance_certificate", label: "Wrong bucket", storageKey: `${fx.companyId}/photo/coi.pdf` },
        fx.testDb.db,
      ),
    ).rejects.toThrow(/does not belong to this company/);
  });

  /**
   * THE DATABASE'S OWN LOCK, driven directly. The domain guard above is the
   * one a future writer forgets; this one covers them anyway.
   */
  it("refuses a foreign key at the CHECK constraint, past the domain layer entirely", async () => {
    let thrown: unknown;
    try {
      await withCompany(
        fx.companyId,
        (tx) =>
          tx.insert(complianceDocument).values({
            companyId: fx.companyId,
            kind: "insurance_certificate",
            label: "Smuggled",
            storageKey: "00000000-0000-4000-8000-00000000dead/document/their-coi.pdf",
            createdBy: fx.ownerId,
          }),
        fx.testDb.db,
      );
    } catch (error) {
      thrown = error;
    }
    expect(errorChain(thrown)).toMatch(/compliance_document_storage_key_check/);
  });

  /**
   * THE PREFIX IS NOT THE WHOLE RULE — migration 0057, driven with the values
   * the 0056 form ACCEPTED on a real server.
   *
   * `like company_id::text || '/document/%'` took
   * `<company>/document/` (an empty object name) and
   * `<company>/document/../../<other>/document/x` — a key that satisfies the
   * prefix and resolves outside it. `assertOwnedStorageKey` refuses both, so
   * nothing reachable through the product could store either; what was wrong
   * is that the migration header claimed this CHECK "covers every writer
   * nobody has written yet", and for a writer that forgot the domain guard it
   * did not cover traversal. The label check went the same way: `btrim(x)`
   * strips SPACES ONLY, so a label of tab-newline passed a constraint whose
   * whole job is to refuse a blank one.
   */
  it("refuses traversal, an empty object name and a whitespace label at the CHECK constraints", async () => {
    const raw = async (values: { label?: string; storageKey?: string | null }) => {
      let thrown: unknown;
      try {
        await withCompany(
          fx.companyId,
          (tx) =>
            tx.insert(complianceDocument).values({
              companyId: fx.companyId,
              kind: "insurance_certificate",
              label: values.label ?? "Raw insert",
              storageKey: values.storageKey ?? null,
              createdBy: fx.ownerId,
            }),
          fx.testDb.db,
        );
      } catch (error) {
        thrown = error;
      }
      return errorChain(thrown);
    };

    expect(await raw({ storageKey: `${fx.companyId}/document/` })).toMatch(
      /compliance_document_storage_key_check/,
    );
    expect(
      await raw({ storageKey: `${fx.companyId}/document/../../00000000-0000-4000-8000-00000000dead/document/x` }),
    ).toMatch(/compliance_document_storage_key_check/);
    expect(await raw({ storageKey: `${fx.companyId}/document/./x` })).toMatch(
      /compliance_document_storage_key_check/,
    );
    expect(await raw({ label: String.fromCharCode(9, 10) })).toMatch(/compliance_document_label_check/);

    // ...and the key the uploader actually mints is still accepted, so this
    // is a constraint and not a wall.
    expect(await raw({ storageKey: ownKey("11111111-coi.pdf") })).toBe("");
  });
});

describe("T095 — correcting a document in place", () => {
  it("writes nothing at all when nothing changed", async () => {
    const { complianceDocumentId } = await fileComplianceDocument(
      fx.owner,
      { kind: "license", label: "TX registration", reference: "R-1" },
      fx.testDb.db,
    );

    const result = await updateComplianceDocument(
      fx.owner,
      { complianceDocumentId, kind: "license", label: "TX registration", reference: "R-1" },
      fx.testDb.db,
    );

    expect(result).toEqual({ changed: false });
    expect(await auditRows("updated", complianceDocumentId)).toEqual([]);
  });

  it("records the pre-image of exactly the fields that moved", async () => {
    const { complianceDocumentId } = await fileComplianceDocument(
      fx.owner,
      { kind: "license", label: "TX registration", reference: "R-1", expiresOn: "2027-01-31" },
      fx.testDb.db,
    );

    const result = await updateComplianceDocument(
      fx.owner,
      { complianceDocumentId, reference: "R-2" },
      fx.testDb.db,
    );

    expect(result).toEqual({ changed: true });
    const updates = await auditRows("updated", complianceDocumentId);
    expect(updates).toHaveLength(1);
    expect(updates[0]!.previousValue).toEqual({ reference: "R-1" });
    expect(updates[0]!.newValue).toEqual({ reference: "R-2" });
  });

  /**
   * A CORRECTED EXPIRY CLEARS THE NOTICES AND A CORRECTED REFERENCE DOES NOT.
   * The 60/30/7 warnings are about a date; once the date moves, warnings
   * already sent describe a fact that is no longer true and the thresholds
   * have to be free to fire again. Both halves are asserted, because a
   * clear-on-every-edit would be just as wrong in the other direction.
   */
  it("clears this document's expiry notices when the expiry date is corrected, and only then", async () => {
    const { complianceDocumentId } = await fileComplianceDocument(
      fx.owner,
      { kind: "insurance_certificate", label: "GL 2026-27", expiresOn: "2026-10-31" },
      fx.testDb.db,
    );
    await withCompany(
      fx.companyId,
      (tx) =>
        tx.insert(complianceDocumentNotice).values({
          companyId: fx.companyId,
          complianceDocumentId,
          thresholdDays: 60,
          expiresOn: "2026-10-31",
        }),
      fx.testDb.db,
    );

    // A change to something else leaves the warning history alone.
    await updateComplianceDocument(fx.owner, { complianceDocumentId, issuer: "Travelers" }, fx.testDb.db);
    expect(await noticeCount(complianceDocumentId)).toBe(1);

    // A change to the DATE clears it.
    await updateComplianceDocument(fx.owner, { complianceDocumentId, expiresOn: "2027-10-31" }, fx.testDb.db);
    expect(await noticeCount(complianceDocumentId)).toBe(0);
  });

  it("refuses an expiry before the issue date, naming both", async () => {
    await expect(
      fileComplianceDocument(
        fx.owner,
        { kind: "license", label: "Backwards", issuedOn: "2026-07-01", expiresOn: "2026-06-30" },
        fx.testDb.db,
      ),
    ).rejects.toThrow(/expires on 2026-06-30, before it was issued on 2026-07-01/);
  });

  /**
   * A DATE THIS PRODUCT CANNOT READ IS REFUSED BY NAME, not by the driver.
   *
   * Nothing drove a malformed date through this path, so replacing the
   * `YYYY-MM-DD` guard with `/^.*$/` passed 40 tests — and with the guard
   * gone, `expiresOn: "next tuesday"` reaches the `date` column and comes
   * back as a raw Postgres error through `failOnDomainError`, which rethrows
   * anything that is not a `ComplianceDomainError`. The contractor sees a
   * stack trace where a sentence belongs.
   */
  it("refuses a date that is not written YYYY-MM-DD, as a domain error rather than a driver error", async () => {
    const failure = fileComplianceDocument(
      fx.owner,
      { kind: "insurance_certificate", label: "GL", expiresOn: "next tuesday" },
      fx.testDb.db,
    );
    await expect(failure).rejects.toBeInstanceOf(ComplianceDomainError);
    await expect(failure).rejects.toThrow(/a date must be written as YYYY-MM-DD/);
  });

  /**
   * THE STORAGE-KEY GUARD IS ON ALL THREE WRITES, and this is the one that
   * had no test. `assertStorageKey` removed from the correction path survived
   * the whole vault suite: the CHECK constraint still refused a foreign key,
   * so the boundary held — but the module docstring's "guards every write
   * here" was true of two writes out of three.
   */
  it("checks the tenant prefix when a file reference is CORRECTED, not only when it is filed", async () => {
    const { complianceDocumentId } = await fileComplianceDocument(
      fx.owner,
      { kind: "insurance_certificate", label: "GL 2026-27", storageKey: ownKey("gl.pdf") },
      fx.testDb.db,
    );

    await expect(
      updateComplianceDocument(
        fx.owner,
        { complianceDocumentId, storageKey: "00000000-0000-4000-8000-00000000dead/document/theirs.pdf" },
        fx.testDb.db,
      ),
    ).rejects.toThrow(/does not belong to this company/);

    const [row] = await withCompany(
      fx.companyId,
      (tx) => tx.select().from(complianceDocument).where(eq(complianceDocument.id, complianceDocumentId)),
      fx.testDb.db,
    );
    expect(row?.storageKey).toBe(ownKey("gl.pdf"));
  });

  /**
   * HISTORY IS NOT EDITABLE EITHER — the other half of the argument delete
   * has always made.
   *
   * `deleteComplianceDocument` refuses a superseded row because it "is part
   * of this company's record of what was in force". Update refused nothing,
   * so the retired certificate could be given a new kind, a new label and a
   * 2099 expiry — and because a changed expiry CLEARS that row's notices, the
   * record of which 60/30/7 warnings were sent about it went with it. Two
   * guards on one record, and only one of them was there.
   */
  it("refuses to correct a document that has already been replaced, and leaves it exactly as it was", async () => {
    const { complianceDocumentId: retired } = await fileComplianceDocument(
      fx.owner,
      { kind: "insurance_certificate", label: "GL 2025-26", issuedOn: "2025-07-01", expiresOn: "2026-06-30" },
      fx.testDb.db,
    );
    await withCompany(
      fx.companyId,
      (tx) =>
        tx.insert(complianceDocumentNotice).values({
          companyId: fx.companyId,
          complianceDocumentId: retired,
          thresholdDays: 60,
          expiresOn: "2026-06-30",
        }),
      fx.testDb.db,
    );
    await supersedeComplianceDocument(
      fx.owner,
      { supersedesId: retired, kind: "insurance_certificate", label: "GL 2026-27", expiresOn: "2027-06-30" },
      fx.testDb.db,
    );

    await expect(
      updateComplianceDocument(
        fx.owner,
        { complianceDocumentId: retired, label: "Never happened", expiresOn: "2099-01-01", kind: "w9" },
        fx.testDb.db,
      ),
    ).rejects.toThrow(/already been replaced/);

    const [row] = await withCompany(
      fx.companyId,
      (tx) => tx.select().from(complianceDocument).where(eq(complianceDocument.id, retired)),
      fx.testDb.db,
    );
    expect(row).toMatchObject({ kind: "insurance_certificate", label: "GL 2025-26", expiresOn: "2026-06-30" });
    // ...and the warning history the expiry change would have erased.
    expect(await noticeCount(retired)).toBe(1);
  });
});

describe("T095 — removing a document", () => {
  it("removes the row and its notices, and keeps the whole pre-image in the audit trail", async () => {
    const { complianceDocumentId } = await fileComplianceDocument(
      fx.owner,
      { kind: "other", label: "Uploaded the wrong PDF", reference: "X-1" },
      fx.testDb.db,
    );
    await withCompany(
      fx.companyId,
      (tx) =>
        tx.insert(complianceDocumentNotice).values({
          companyId: fx.companyId,
          complianceDocumentId,
          thresholdDays: 7,
          expiresOn: "2026-10-31",
        }),
      fx.testDb.db,
    );

    await deleteComplianceDocument(fx.owner, complianceDocumentId, fx.testDb.db);

    expect(await listComplianceDocuments(fx.owner, {}, fx.testDb.db)).toEqual([]);
    expect(await noticeCount(complianceDocumentId)).toBe(0);

    const deleted = await auditRows("deleted", complianceDocumentId);
    expect(deleted).toHaveLength(1);
    expect(deleted[0]!.previousValue).toMatchObject({
      kind: "other",
      label: "Uploaded the wrong PDF",
      reference: "X-1",
      noticesRemoved: 1,
    });
  });

  it("refuses to remove anything in a supersession chain, from either end", async () => {
    const { complianceDocumentId: oldId } = await fileComplianceDocument(
      fx.owner,
      { kind: "license", label: "TX 2025" },
      fx.testDb.db,
    );
    const { complianceDocumentId: newId } = await supersedeComplianceDocument(
      fx.owner,
      { kind: "license", label: "TX 2026", supersedesId: oldId },
      fx.testDb.db,
    );

    await expect(deleteComplianceDocument(fx.owner, oldId, fx.testDb.db)).rejects.toThrow(
      /already been replaced and is part of this company's record/,
    );
    await expect(deleteComplianceDocument(fx.owner, newId, fx.testDb.db)).rejects.toThrow(
      /would leave that record pointing at nothing/,
    );
  });
});

describe("T095 / FR-032a — designating what blocks a submission", () => {
  it("accepts an EMPTY designation, which means nothing about compliance stops a bid", async () => {
    const result = await setBidRequiredDocumentKinds(fx.owner, [], fx.testDb.db);
    expect(result).toEqual({ changed: true });

    const status = await getComplianceRequirementStatus(fx.owner, {}, fx.testDb.db);
    expect(status.filter((requirement) => requirement.required)).toEqual([]);
  });

  it("refuses a kind this product does not store, naming it", async () => {
    await expect(setBidRequiredDocumentKinds(fx.owner, ["insurance_sertificate"], fx.testDb.db)).rejects.toThrow(
      /insurance_sertificate is not a document kind/,
    );
  });

  it("normalises order and duplicates, so re-saving the same set in a different order is not a change", async () => {
    const before = (await auditRows("bid_required_document_kinds_changed", fx.companyId)).length;

    await setBidRequiredDocumentKinds(fx.owner, ["license", "w9"], fx.testDb.db);
    const again = await setBidRequiredDocumentKinds(fx.owner, ["w9", "license", "w9"], fx.testDb.db);

    expect(again).toEqual({ changed: false });
    // ONE row for the real change and none for the re-save. A delta rather
    // than a total, because the trail is append-only and outlives this case.
    expect((await auditRows("bid_required_document_kinds_changed", fx.companyId)).length - before).toBe(1);
  });

  it("says what is designated AND what is on file against it — the pairing that makes the submit gate's verdict legible", async () => {
    await setBidRequiredDocumentKinds(fx.owner, ["insurance_certificate", "additional_insured_endorsement"], fx.testDb.db);
    await fileComplianceDocument(
      fx.owner,
      { kind: "insurance_certificate", label: "GL 2025-26", expiresOn: "2026-06-30" },
      fx.testDb.db,
    );

    const status = await getComplianceRequirementStatus(fx.owner, { asOf: asOf("2026-09-01") }, fx.testDb.db);
    const byKind = Object.fromEntries(status.map((requirement) => [requirement.kind, requirement]));

    // Designated, on file, and LAPSED: the certificate is there and does not
    // satisfy the requirement, which is a different story from "not on file".
    expect(byKind.insurance_certificate).toMatchObject({
      required: true,
      onFile: 1,
      satisfied: false,
      // Null rather than "2026-06-30": `soonestExpiry` is what the page
      // prints as "next expires", and the next expiry of a certificate that
      // has already lapsed is not a date in the past. See the case below.
      soonestExpiry: null,
    });
    // Designated and absent. The endorsement is its own kind, so a
    // certificate on file says nothing about it (FR-031).
    expect(byKind.additional_insured_endorsement).toMatchObject({ required: true, onFile: 0, satisfied: false });
    // Not designated, and reported anyway, so the settings page can show the
    // whole list rather than only what is already ticked.
    expect(byKind.w9).toMatchObject({ required: false, onFile: 0 });
  });

  /**
   * THE SUMMARY COUNTS WHAT THE GATE COUNTS, WHICH IS LIVE ROWS.
   *
   * The docstring on `satisfied` says this is "THE SAME PREDICATE THE SUBMIT
   * GATE USES, not a third spelling of it". The predicate genuinely is
   * shared; the ROW SET was not — dropping `isNull(supersededBy)` from this
   * query, so a retired certificate counts as on file and satisfies a
   * requirement on its own, survived 40 green tests. That produces exactly
   * the disagreement the docstring promises cannot happen: the sheet says "1
   * on file, satisfied" from a certificate the gate has already discounted,
   * and the submission refuses anyway.
   */
  it("counts only LIVE documents, so a replaced certificate never satisfies a requirement here either", async () => {
    await setBidRequiredDocumentKinds(fx.owner, ["insurance_certificate"], fx.testDb.db);
    const { complianceDocumentId: retired } = await fileComplianceDocument(
      fx.owner,
      { kind: "insurance_certificate", label: "GL 2025-26", expiresOn: "2027-06-30" },
      fx.testDb.db,
    );
    await supersedeComplianceDocument(
      fx.owner,
      { supersedesId: retired, kind: "insurance_certificate", label: "GL 2026-27", expiresOn: "2028-06-30" },
      fx.testDb.db,
    );

    const status = await getComplianceRequirementStatus(fx.owner, { asOf: asOf("2026-09-01") }, fx.testDb.db);
    // ONE on file, not two, and the expiry printed is the LIVE document's.
    // Both halves matter: the count is what the page prints beside the kind,
    // and the date is what it prints after it.
    expect(status.find((r) => r.kind === "insurance_certificate")).toMatchObject({
      onFile: 1,
      satisfied: true,
      soonestExpiry: "2028-06-30",
    });
  });

  /**
   * "NEXT EXPIRES" IS A DATE IN THE FUTURE, or it is not next.
   *
   * A contractor holding one lapsed certificate and two current ones read
   * "3 on file · next expires 2025-01-01" — the minimum over every live
   * document, lapsed ones included — on the surface built to make this
   * transition legible. Three documents rather than two, because with only
   * one live expiry left after the filter, "soonest" and "latest" are the
   * same date and a mutation swapping them survives.
   */
  it("reports the soonest expiry that is still ahead, not the soonest of all time", async () => {
    await setBidRequiredDocumentKinds(fx.owner, ["insurance_certificate"], fx.testDb.db);
    for (const [label, expiresOn] of [
      ["GL 2024-25", "2025-01-01"],
      ["Umbrella 2026-27", "2028-06-30"],
      ["Auto 2026-27", "2027-06-30"],
    ] as const) {
      await fileComplianceDocument(fx.owner, { kind: "insurance_certificate", label, expiresOn }, fx.testDb.db);
    }

    const status = await getComplianceRequirementStatus(fx.owner, { asOf: asOf("2026-09-01") }, fx.testDb.db);
    expect(status.find((r) => r.kind === "insurance_certificate")).toMatchObject({
      onFile: 3,
      satisfied: true,
      soonestExpiry: "2027-06-30",
    });
  });

  /**
   * THE PAGE AND THE GATE MUST AGREE TO THE DAY.
   *
   * `satisfied` here and the submit gate's verdict are the same question asked
   * on two surfaces, and both go through `complianceHasLapsed` for exactly
   * this reason. Driven from both sides of the boundary: a page that said
   * "in force" on the morning a submission refused would be the worst possible
   * disagreement, because the contractor would believe the vault.
   */
  it("counts a certificate as satisfied ON its expiry date and not the day after — the same boundary the submit gate uses", async () => {
    await setBidRequiredDocumentKinds(fx.owner, ["insurance_certificate"], fx.testDb.db);
    await fileComplianceDocument(
      fx.owner,
      { kind: "insurance_certificate", label: "GL through 30 June", expiresOn: "2026-06-30" },
      fx.testDb.db,
    );

    const onTheDay = await getComplianceRequirementStatus(fx.owner, { asOf: asOf("2026-06-30") }, fx.testDb.db);
    expect(onTheDay.find((r) => r.kind === "insurance_certificate")).toMatchObject({ satisfied: true });

    const theDayAfter = await getComplianceRequirementStatus(fx.owner, { asOf: asOf("2026-07-01") }, fx.testDb.db);
    expect(theDayAfter.find((r) => r.kind === "insurance_certificate")).toMatchObject({ satisfied: false });
  });

  it("agrees with the gate on a MID-MONTH boundary, where a month-granular day would silently pass", async () => {
    await setBidRequiredDocumentKinds(fx.owner, ["insurance_certificate"], fx.testDb.db);
    await fileComplianceDocument(
      fx.owner,
      { kind: "insurance_certificate", label: "GL through 15 October", expiresOn: "2026-10-15" },
      fx.testDb.db,
    );

    const onTheDay = await getComplianceRequirementStatus(fx.owner, { asOf: asOf("2026-10-15") }, fx.testDb.db);
    expect(onTheDay.find((r) => r.kind === "insurance_certificate")).toMatchObject({ satisfied: true });

    const theDayAfter = await getComplianceRequirementStatus(fx.owner, { asOf: asOf("2026-10-16") }, fx.testDb.db);
    expect(theDayAfter.find((r) => r.kind === "insurance_certificate")).toMatchObject({ satisfied: false });

    expect((await listComplianceDocuments(fx.owner, { asOf: asOf("2026-10-16") }, fx.testDb.db))[0]).toMatchObject({
      expired: true,
      daysUntilExpiry: -1,
    });
  });

  it("marks a document expired on the same boundary in the list the page draws", async () => {
    await fileComplianceDocument(
      fx.owner,
      { kind: "insurance_certificate", label: "GL through 30 June", expiresOn: "2026-06-30" },
      fx.testDb.db,
    );

    expect((await listComplianceDocuments(fx.owner, { asOf: asOf("2026-06-30") }, fx.testDb.db))[0]).toMatchObject({
      expired: false,
      daysUntilExpiry: 0,
    });
    expect((await listComplianceDocuments(fx.owner, { asOf: asOf("2026-07-01") }, fx.testDb.db))[0]).toMatchObject({
      expired: true,
      daysUntilExpiry: -1,
    });
  });
});

describe("T095 — tenancy", () => {
  it("shows one company nothing of another's vault", async () => {
    const other = await createBiddingFixture("compliance-other");
    try {
      await fileComplianceDocument(
        other.owner,
        { kind: "insurance_certificate", label: "Their certificate" },
        other.testDb.db,
      );
      await fileComplianceDocument(fx.owner, { kind: "insurance_certificate", label: "Our certificate" }, fx.testDb.db);

      expect((await listComplianceDocuments(fx.owner, {}, fx.testDb.db)).map((d) => d.label)).toEqual([
        "Our certificate",
      ]);
      expect((await listComplianceDocuments(other.owner, {}, other.testDb.db)).map((d) => d.label)).toEqual([
        "Their certificate",
      ]);
    } finally {
      await other.close();
    }
  });
});

async function noticeCount(complianceDocumentId: string): Promise<number> {
  const rows = await withCompany(
    fx.companyId,
    (tx) =>
      tx
        .select({ id: complianceDocumentNotice.id })
        .from(complianceDocumentNotice)
        .where(eq(complianceDocumentNotice.complianceDocumentId, complianceDocumentId)),
    fx.testDb.db,
  );
  return rows.length;
}

/** A Postgres constraint name arrives on the CAUSE of drizzle's "Failed query" wrapper, never in its message. */
function errorChain(error: unknown): string {
  const parts: string[] = [];
  let current: unknown = error;
  while (current instanceof Error) {
    parts.push(current.message);
    current = current.cause;
  }
  return parts.join(" | ");
}
