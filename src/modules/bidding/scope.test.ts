/**
 * T065 — scope statements as ORDERED ROWS, on real Postgres (pglite, zero env
 * vars).
 *
 * The scope statement is the half of a subcontractor's bid that is not a
 * number, and its ORDER is load-bearing: a general contractor levelling three
 * bids reads the exclusions in the order they are written, and a list that
 * reorders itself between page loads is a list nobody can level against. So
 * order is a unique index rather than a convention, and the reorder is
 * park-then-assign because a plain unique index leaves no other honest way to
 * swap two rows.
 */
import { and, eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { auditLog } from "@/db/schema/audit";
import { scopeStatement } from "@/db/schema/bidding";
import { withCompany } from "@/db/tenancy";
import { createBiddingFixture, makeEstimate, type BiddingFixture } from "@/test/bidding-fixtures";
import {
  addScopeStatement,
  attachEstimate,
  beginBidding,
  BidDomainError,
  createBidPackage,
  listScopeStatements,
  recordBidNoBid,
  removeScopeStatement,
  reorderScopeStatements,
  submitBid,
  updateScopeStatement,
} from "./index";
import type { ComplianceGate } from "./compliance";

let fx: BiddingFixture;
const cleanCompliance: ComplianceGate = async () => ({ available: true, expired: [], missing: [] });
const DUE_AT = new Date("2026-11-01T14:00:00.000Z");

async function refusal(fn: () => Promise<unknown>): Promise<BidDomainError> {
  try {
    await fn();
  } catch (error) {
    if (error instanceof BidDomainError) return error;
    throw error;
  }
  throw new Error("expected a BidDomainError and the call succeeded");
}

/** The whole error chain as one string — drizzle wraps the driver's constraint error in `cause`. */
async function caught(fn: () => Promise<unknown>): Promise<string> {
  try {
    await fn();
  } catch (error) {
    const parts: string[] = [];
    let current: unknown = error;
    while (current instanceof Error) {
      parts.push(current.message);
      current = current.cause;
    }
    return parts.join(" | ");
  }
  throw new Error("expected the database to refuse this write, and it did not");
}

async function newPackage(projectName: string): Promise<string> {
  const { bidPackageId } = await createBidPackage(
    fx.owner,
    { generalContractorName: "Clark", projectName, dueAt: DUE_AT },
    fx.testDb.db,
  );
  return bidPackageId;
}

beforeAll(async () => {
  fx = await createBiddingFixture("bid-scope");
});

afterAll(async () => {
  await fx.close();
});

describe("the four collections are independent, ordered rows", () => {
  it("numbers each kind from 1 in its own sequence", async () => {
    const bidPackageId = await newPackage("Four collections");
    await addScopeStatement(fx.owner, { bidPackageId, kind: "inclusion", body: "Tear-off of two layers" }, fx.testDb.db);
    await addScopeStatement(fx.owner, { bidPackageId, kind: "inclusion", body: "New 60-mil TPO" }, fx.testDb.db);
    await addScopeStatement(fx.owner, { bidPackageId, kind: "exclusion", body: "Structural deck repair" }, fx.testDb.db);
    await addScopeStatement(fx.owner, { bidPackageId, kind: "clarification", body: "Crane time by others" }, fx.testDb.db);
    await addScopeStatement(fx.owner, { bidPackageId, kind: "assumption", body: "Roof access from the west stair" }, fx.testDb.db);

    const scope = await listScopeStatements(fx.owner, bidPackageId, fx.testDb.db);
    expect(scope.inclusion.map((row) => [row.position, row.body])).toEqual([
      [1, "Tear-off of two layers"],
      [2, "New 60-mil TPO"],
    ]);
    expect(scope.exclusion.map((row) => row.position)).toEqual([1]);
    expect(scope.clarification.map((row) => row.position)).toEqual([1]);
    expect(scope.assumption.map((row) => row.position)).toEqual([1]);
  });

  it("returns the four collections in the order the bid document prints them (contracts/api.md section 3)", async () => {
    const bidPackageId = await newPackage("Document order");
    const scope = await listScopeStatements(fx.owner, bidPackageId, fx.testDb.db);
    // "scope statement (inclusions, exclusions, clarifications, assumptions)"
    // — the ordered bid-document contract is normative, and the renderer
    // (T069) iterates this object. Alphabetical order would print the
    // clarifications first.
    expect(Object.keys(scope)).toEqual(["inclusion", "exclusion", "clarification", "assumption"]);
  });

  it("trims and refuses an empty statement", async () => {
    const bidPackageId = await newPackage("Empty statement");
    await expect(
      addScopeStatement(fx.owner, { bidPackageId, kind: "exclusion", body: "   " }, fx.testDb.db),
    ).rejects.toThrow(/cannot be empty/);
  });
});

describe("the unique index catches a writer nobody told it about", () => {
  it("rejects a second row at the same (package, kind, position), inserted RAW past the module", async () => {
    const bidPackageId = await newPackage("Forgetful writer");
    await addScopeStatement(fx.owner, { bidPackageId, kind: "exclusion", body: "First" }, fx.testDb.db);

    // Exactly what a future "duplicate this package" action would do if it
    // copied rows without consulting the ones already there.
    expect(
      await caught(() =>
        withCompany(
          fx.companyId,
          (tx) =>
            tx.insert(scopeStatement).values({
              companyId: fx.companyId,
              bidPackageId,
              kind: "exclusion",
              position: 1,
              body: "Second, at the same position",
            }),
          fx.testDb.db,
        ),
      ),
    ).toMatch(/scope_statement_package_kind_position_unique/);
  });

  it("allows the same position under a DIFFERENT kind, so the index is scoped to the collection and not to the package", async () => {
    const bidPackageId = await newPackage("Per-kind positions");
    await addScopeStatement(fx.owner, { bidPackageId, kind: "exclusion", body: "Excluded" }, fx.testDb.db);
    await addScopeStatement(fx.owner, { bidPackageId, kind: "inclusion", body: "Included" }, fx.testDb.db);

    const scope = await listScopeStatements(fx.owner, bidPackageId, fx.testDb.db);
    expect(scope.exclusion[0]!.position).toBe(1);
    expect(scope.inclusion[0]!.position).toBe(1);
  });
});

describe("reordering parks before it assigns", () => {
  it("reverses a collection — which a straight renumber could not do under a plain unique index", async () => {
    const bidPackageId = await newPackage("Reverse the exclusions");
    const a = await addScopeStatement(fx.owner, { bidPackageId, kind: "exclusion", body: "A" }, fx.testDb.db);
    const b = await addScopeStatement(fx.owner, { bidPackageId, kind: "exclusion", body: "B" }, fx.testDb.db);
    const c = await addScopeStatement(fx.owner, { bidPackageId, kind: "exclusion", body: "C" }, fx.testDb.db);

    await reorderScopeStatements(
      fx.owner,
      { bidPackageId, kind: "exclusion", orderedIds: [c.scopeStatementId, b.scopeStatementId, a.scopeStatementId] },
      fx.testDb.db,
    );

    const scope = await listScopeStatements(fx.owner, bidPackageId, fx.testDb.db);
    expect(scope.exclusion.map((row) => row.body)).toEqual(["C", "B", "A"]);
    expect(scope.exclusion.map((row) => row.position)).toEqual([1, 2, 3]);
  });

  it("leaves no parked (negative) position behind when it finishes", async () => {
    const bidPackageId = await newPackage("No parked rows left");
    const a = await addScopeStatement(fx.owner, { bidPackageId, kind: "assumption", body: "A" }, fx.testDb.db);
    const b = await addScopeStatement(fx.owner, { bidPackageId, kind: "assumption", body: "B" }, fx.testDb.db);
    await reorderScopeStatements(
      fx.owner,
      { bidPackageId, kind: "assumption", orderedIds: [b.scopeStatementId, a.scopeStatementId] },
      fx.testDb.db,
    );

    const parked = await withCompany(
      fx.companyId,
      (tx) =>
        tx
          .select({ id: scopeStatement.id })
          .from(scopeStatement)
          .where(and(eq(scopeStatement.bidPackageId, bidPackageId), sql`${scopeStatement.position} < 1`)),
      fx.testDb.db,
    );
    expect(parked).toEqual([]);
  });

  it("refuses a partial order and names what is missing, rather than reordering the rows it was given", async () => {
    const bidPackageId = await newPackage("Partial reorder");
    const a = await addScopeStatement(fx.owner, { bidPackageId, kind: "inclusion", body: "A" }, fx.testDb.db);
    const b = await addScopeStatement(fx.owner, { bidPackageId, kind: "inclusion", body: "B" }, fx.testDb.db);

    const error = await refusal(() =>
      reorderScopeStatements(
        fx.owner,
        { bidPackageId, kind: "inclusion", orderedIds: [b.scopeStatementId] },
        fx.testDb.db,
      ),
    );
    expect(error.code).toBe("invalid_input");
    expect(error.message).toContain(a.scopeStatementId);

    // Nothing moved.
    const scope = await listScopeStatements(fx.owner, bidPackageId, fx.testDb.db);
    expect(scope.inclusion.map((row) => row.body)).toEqual(["A", "B"]);
  });

  it("refuses an order containing the same statement twice", async () => {
    const bidPackageId = await newPackage("Duplicated in the order");
    const a = await addScopeStatement(fx.owner, { bidPackageId, kind: "inclusion", body: "A" }, fx.testDb.db);
    await addScopeStatement(fx.owner, { bidPackageId, kind: "inclusion", body: "B" }, fx.testDb.db);

    const error = await refusal(() =>
      reorderScopeStatements(
        fx.owner,
        { bidPackageId, kind: "inclusion", orderedIds: [a.scopeStatementId, a.scopeStatementId] },
        fx.testDb.db,
      ),
    );
    expect(error.message).toContain("appears twice");
  });

  it("refuses an order carrying a statement from another collection", async () => {
    const bidPackageId = await newPackage("Cross-collection reorder");
    const inclusion = await addScopeStatement(fx.owner, { bidPackageId, kind: "inclusion", body: "A" }, fx.testDb.db);
    const exclusion = await addScopeStatement(fx.owner, { bidPackageId, kind: "exclusion", body: "X" }, fx.testDb.db);

    const error = await refusal(() =>
      reorderScopeStatements(
        fx.owner,
        { bidPackageId, kind: "inclusion", orderedIds: [inclusion.scopeStatementId, exclusion.scopeStatementId] },
        fx.testDb.db,
      ),
    );
    expect(error.message).toContain(exclusion.scopeStatementId);
    expect(error.message).toContain("not part of this collection");
  });
});

describe("editing and removing", () => {
  it("writes nothing when the text is unchanged, and writes when it is", async () => {
    const bidPackageId = await newPackage("Edit guard");
    const { scopeStatementId } = await addScopeStatement(
      fx.owner,
      { bidPackageId, kind: "clarification", body: "Crane time by others" },
      fx.testDb.db,
    );

    const actions = async () =>
      (
        await withCompany(
          fx.companyId,
          (tx) => tx.select({ action: auditLog.action }).from(auditLog).where(eq(auditLog.entityId, scopeStatementId)),
          fx.testDb.db,
        )
      ).map((row) => row.action);

    await updateScopeStatement(fx.owner, { scopeStatementId, body: "Crane time by others" }, fx.testDb.db);
    expect(await actions()).toEqual(["created"]);

    await updateScopeStatement(fx.owner, { scopeStatementId, body: "Crane time by the general contractor" }, fx.testDb.db);
    expect(await actions()).toEqual(["created", "updated"]);
  });

  it("removing leaves a gap in the numbering and the surviving order intact", async () => {
    const bidPackageId = await newPackage("Remove the middle");
    await addScopeStatement(fx.owner, { bidPackageId, kind: "exclusion", body: "A" }, fx.testDb.db);
    const middle = await addScopeStatement(fx.owner, { bidPackageId, kind: "exclusion", body: "B" }, fx.testDb.db);
    await addScopeStatement(fx.owner, { bidPackageId, kind: "exclusion", body: "C" }, fx.testDb.db);

    await removeScopeStatement(fx.owner, { scopeStatementId: middle.scopeStatementId }, fx.testDb.db);

    const scope = await listScopeStatements(fx.owner, bidPackageId, fx.testDb.db);
    // 1, 3 — a gap, deliberately. Order is the invariant; density never was.
    expect(scope.exclusion.map((row) => [row.position, row.body])).toEqual([
      [1, "A"],
      [3, "C"],
    ]);
  });

  it("appends past the gap rather than reusing the freed position", async () => {
    const bidPackageId = await newPackage("Append past a gap");
    await addScopeStatement(fx.owner, { bidPackageId, kind: "exclusion", body: "A" }, fx.testDb.db);
    const second = await addScopeStatement(fx.owner, { bidPackageId, kind: "exclusion", body: "B" }, fx.testDb.db);
    await removeScopeStatement(fx.owner, { scopeStatementId: second.scopeStatementId }, fx.testDb.db);
    const third = await addScopeStatement(fx.owner, { bidPackageId, kind: "exclusion", body: "C" }, fx.testDb.db);
    expect(third.position).toBe(2);
  });
});

describe("a submitted bid's scope is part of the permanent record", () => {
  it("refuses every scope edit once the bid has gone to the general contractor", async () => {
    const { estimateId } = await makeEstimate(fx, fx.ownerId, [{ quantity: 5 }]);
    const bidPackageId = await newPackage("Frozen scope");
    await beginBidding(fx.owner, { bidPackageId }, fx.testDb.db);
    await attachEstimate(fx.owner, { bidPackageId, estimateId }, fx.testDb.db);
    const { scopeStatementId } = await addScopeStatement(
      fx.owner,
      { bidPackageId, kind: "exclusion", body: "Deck repair excluded" },
      fx.testDb.db,
    );
    await submitBid(fx.owner, { bidPackageId, method: "download", documentHash: "sha256:scope" }, fx.testDb.db, {
      complianceGate: cleanCompliance,
    });

    for (const call of [
      () => addScopeStatement(fx.owner, { bidPackageId, kind: "exclusion", body: "Late addition" }, fx.testDb.db),
      () => updateScopeStatement(fx.owner, { scopeStatementId, body: "Quietly rewritten" }, fx.testDb.db),
      () => removeScopeStatement(fx.owner, { scopeStatementId }, fx.testDb.db),
      () => reorderScopeStatements(fx.owner, { bidPackageId, kind: "exclusion", orderedIds: [scopeStatementId] }, fx.testDb.db),
    ]) {
      const error = await refusal(call);
      expect(error.code).toBe("wrong_status");
      expect(error.message).toContain("permanent record");
    }

    const scope = await listScopeStatements(fx.owner, bidPackageId, fx.testDb.db);
    expect(scope.exclusion.map((row) => row.body)).toEqual(["Deck repair excluded"]);
  });

  /**
   * ...AND SO IS A DECLINED ONE'S, for a different reason. `assertScopeEditable`
   * refuses a `no_bid` package too — "there is no bid to write a scope
   * statement for" — and nothing held it to that: making a declined package's
   * scope editable again passed the review's whole subset (G1 review, L8,
   * mutation RG14).
   */
  it("refuses every scope edit on a package the company declined", async () => {
    const bidPackageId = await newPackage("Declined scope");
    const { scopeStatementId } = await addScopeStatement(
      fx.owner,
      { bidPackageId, kind: "clarification", body: "Written before we walked away" },
      fx.testDb.db,
    );
    await recordBidNoBid(fx.owner, { bidPackageId, reason: "Wrong market for us" }, fx.testDb.db);

    for (const call of [
      () => addScopeStatement(fx.owner, { bidPackageId, kind: "clarification", body: "After the decision" }, fx.testDb.db),
      () => updateScopeStatement(fx.owner, { scopeStatementId, body: "Rewritten after the decision" }, fx.testDb.db),
      () => removeScopeStatement(fx.owner, { scopeStatementId }, fx.testDb.db),
      () => reorderScopeStatements(fx.owner, { bidPackageId, kind: "clarification", orderedIds: [scopeStatementId] }, fx.testDb.db),
    ]) {
      const error = await refusal(call);
      expect(error.code).toBe("wrong_status");
      expect(error.message).toContain("declined");
    }

    const scope = await listScopeStatements(fx.owner, bidPackageId, fx.testDb.db);
    expect(scope.clarification.map((row) => row.body)).toEqual(["Written before we walked away"]);
  });
});
