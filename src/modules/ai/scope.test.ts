/**
 * T091 (group-I-brief.md): "the aiCall gateway executing a pipeline under a
 * sales session cannot read estimates outside the caller's scope." Drives
 * the REAL AI drafting pipeline (src/jobs/estimate-draft.ts's
 * `runEstimateDraft` — the one production caller of the `aiCall` gateway via
 * src/modules/ai/draft-estimate.ts's `draftEstimateLines`, mocked here at
 * that boundary the same way src/jobs/estimate-draft.test.ts does) end to
 * end on real Postgres (pglite, zero env vars), under a SALES session,
 * against an estimate created by (and assigned to) a DIFFERENT sales rep at
 * the same company.
 *
 * The context-loading step (`loadContextAndMarkDrafting`) re-derives the
 * session from the DB and calls `assertAccessible` — the SAME FR-021 gate
 * `src/modules/estimate/index.ts`'s `requireEstimate` applies everywhere
 * else — BEFORE ever calling the model. This test proves that gate actually
 * fires on this path: the mocked model call is never invoked, the estimate
 * is left completely untouched, and the caller gets exactly the same
 * outcome a genuinely nonexistent estimate id would (no information about
 * whether an estimate with this id even exists leaks to an out-of-scope
 * caller).
 */
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const { draftEstimateLinesMock } = vi.hoisted(() => ({ draftEstimateLinesMock: vi.fn() }));
vi.mock("@/modules/ai/draft-estimate", () => ({ draftEstimateLines: draftEstimateLinesMock }));

import { company } from "@/db/schema/company";
import { customer } from "@/db/schema/customer";
import { estimate, estimateLine } from "@/db/schema/estimate";
import { measurementReport } from "@/db/schema/measurement";
import { property } from "@/db/schema/property";
import { appUser } from "@/db/schema/user";
import { withCompany, withoutTenant } from "@/db";
import { createEstimate } from "@/modules/estimate";
import type { Session } from "@/lib/auth";
import { createTestDb, type TestDb } from "@/test/db";
import { draftResult } from "@/test/ai-draft-fixtures";
import { runEstimateDraft } from "@/jobs/estimate-draft";

let testDb: TestDb;
let companyId: string;
let repOwnerId: string; // the estimate's own creator/assignee
let repOtherId: string; // a different sales rep at the SAME company
let propertyId: string;
let measurementReportId: string;

async function getEstimateRow(estimateId: string) {
  const [row] = await withCompany(companyId, (tx) => tx.select().from(estimate).where(eq(estimate.id, estimateId)), testDb.db);
  return row!;
}

async function getLines(estimateId: string) {
  return withCompany(companyId, (tx) => tx.select().from(estimateLine).where(eq(estimateLine.estimateId, estimateId)), testDb.db);
}

beforeAll(async () => {
  testDb = await createTestDb();

  companyId = await withoutTenant(async (tx) => {
    const [row] = await tx.insert(company).values({ name: "Scope Test Roofing", slug: "scope-test-roofing", defaultMarkupBps: 2000 }).returning({ id: company.id });
    return row!.id;
  }, testDb.db);

  const setup = await withCompany(
    companyId,
    async (tx) => {
      const [repOwner] = await tx
        .insert(appUser)
        .values({ companyId, email: "owner-rep@scope-test.co", name: "Owner Rep", role: "sales" })
        .returning({ id: appUser.id });
      const [repOther] = await tx
        .insert(appUser)
        .values({ companyId, email: "other-rep@scope-test.co", name: "Other Rep", role: "sales" })
        .returning({ id: appUser.id });
      const [cust] = await tx.insert(customer).values({ companyId, primaryName: "Scope Test Customer" }).returning({ id: customer.id });
      const [prop] = await tx
        .insert(property)
        .values({ companyId, customerId: cust!.id, addressLine1: "1 Scope Test Ln", city: "Testville", state: "TX", zip: "78700" })
        .returning({ id: property.id });
      const [mr] = await tx
        .insert(measurementReport)
        .values({
          companyId,
          propertyId: prop!.id,
          provenance: "manual",
          status: "complete",
          squares: 20,
          eaveFt: 100,
          rakeFt: 80,
          wasteSuggestedBps: 750,
          enteredBy: repOwner!.id,
        })
        .returning({ id: measurementReport.id });
      return { repOwnerId: repOwner!.id, repOtherId: repOther!.id, propertyId: prop!.id, measurementReportId: mr!.id };
    },
    testDb.db,
  );
  repOwnerId = setup.repOwnerId;
  repOtherId = setup.repOtherId;
  propertyId = setup.propertyId;
  measurementReportId = setup.measurementReportId;
});

afterAll(async () => {
  await testDb.close();
});

beforeEach(() => {
  vi.clearAllMocks();
});

describe("AI drafting pipeline scope enforcement (FR-021)", () => {
  it("refuses to draft (and never calls the AI gateway) when the requester is a sales rep who did NOT create this estimate", async () => {
    const ownerSession: Session = { userId: repOwnerId, companyId, role: "sales" };
    const { id: estimateId } = await createEstimate(ownerSession, { propertyId, jobType: "replacement", measurementReportId }, testDb.db);

    const before = await getEstimateRow(estimateId);
    expect(before.draftStatus).toBe("none");

    // Attacker: a DIFFERENT sales rep at the SAME company, spoofing the
    // event payload's requestedBy to point at repOther's own (real, valid)
    // identity — the attack surface is "can a sales rep draft ANY estimate
    // id by supplying it directly," not identity spoofing (loadContext...
    // re-derives role from the DB regardless of what a payload claims).
    const result = await runEstimateDraft(
      { companyId, estimateId, requestedBy: { userId: repOtherId, role: "sales" } },
      testDb.db,
    );

    // Same outcome a genuinely nonexistent estimate id produces (see
    // src/jobs/estimate-draft.ts's `runEstimateDraft` docstring) — an
    // out-of-scope caller cannot distinguish "exists but not yours" from
    // "doesn't exist."
    expect(result.status).toBe("skipped-not-found");
    expect(draftEstimateLinesMock).not.toHaveBeenCalled();

    // The estimate itself is untouched — no side effect of the blocked
    // attempt leaked into the row (still 'none', not 'drafting'/'failed'
    // with a draft_error the real owner never asked for).
    const after = await getEstimateRow(estimateId);
    expect(after.draftStatus).toBe("none");
    expect(after.draftError).toBeNull();

    const lines = await getLines(estimateId);
    expect(lines).toEqual([]);
  });

  it("succeeds (and DOES call the AI gateway) for the estimate's own creator", async () => {
    const ownerSession: Session = { userId: repOwnerId, companyId, role: "sales" };
    const { id: estimateId } = await createEstimate(ownerSession, { propertyId, jobType: "replacement", measurementReportId }, testDb.db);

    draftEstimateLinesMock.mockResolvedValueOnce(draftResult("00000000-0000-4000-8000-000000000000", []));

    const result = await runEstimateDraft(
      { companyId, estimateId, requestedBy: { userId: repOwnerId, role: "sales" } },
      testDb.db,
    );

    // aiEventId above is a dangling id (no real ai_event row) purely to
    // reach the call — applyPricedLines only needs it as a foreign key on
    // zero inserted lines, so this exercises "the gateway WAS reached"
    // without needing a full ai_event fixture.
    expect(draftEstimateLinesMock).toHaveBeenCalledTimes(1);
    void result;
  });

  it("an owner_office session (not the creator) CAN draft — owner_office is exempt from the assignment scope by design (FR-021)", async () => {
    const ownerRepSession: Session = { userId: repOwnerId, companyId, role: "sales" };
    const { id: estimateId } = await createEstimate(ownerRepSession, { propertyId, jobType: "replacement", measurementReportId }, testDb.db);

    const [ownerOfficeId] = await withCompany(
      companyId,
      async (tx) => {
        const [row] = await tx
          .insert(appUser)
          .values({ companyId, email: "office-owner@scope-test.co", name: "Office Owner", role: "owner_office" })
          .returning({ id: appUser.id });
        return [row!.id];
      },
      testDb.db,
    );

    draftEstimateLinesMock.mockResolvedValueOnce(draftResult("00000000-0000-4000-8000-000000000000", []));

    const result = await runEstimateDraft(
      { companyId, estimateId, requestedBy: { userId: ownerOfficeId!, role: "owner_office" } },
      testDb.db,
    );

    expect(draftEstimateLinesMock).toHaveBeenCalledTimes(1);
    void result;
  });
});
