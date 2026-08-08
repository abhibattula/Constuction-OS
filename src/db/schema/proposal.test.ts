/**
 * proposal/proposal_option/proposal_event schema (T040), on real Postgres
 * (pglite, zero env vars): RLS + tenant isolation on all three tables, and —
 * the property specific to `proposal_event` (data-model.md: "append-only")
 * — DB-level append-only enforcement mirroring audit_log's (migration
 * 0015_proposal-event-append-only.sql). The trigger only fires per AFFECTED
 * row, so the append-only tests below insert one real `proposal_event` row
 * first (a matched-zero-rows UPDATE/DELETE would "succeed" trivially
 * without ever proving the trigger fires at all).
 */
import { eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { company } from "./company";
import { customer } from "./customer";
import { estimate } from "./estimate";
import { proposal, proposalEvent } from "./proposal";
import { property } from "./property";
import { appUser } from "./user";
import { withCompany, withoutTenant } from "../tenancy";
import { createTestDb, type TestDb } from "@/test/db";

function errorChain(error: unknown): string {
  const parts: string[] = [];
  let current: unknown = error;
  while (current instanceof Error) {
    parts.push(current.message);
    current = current.cause;
  }
  return parts.join(" | ");
}

let testDb: TestDb;
let companyId: string;
let proposalEventId: string;

beforeAll(async () => {
  testDb = await createTestDb();

  companyId = await withoutTenant(async (tx) => {
    const [row] = await tx.insert(company).values({ name: "Hotel Roofing", slug: "hotel-roofing" }).returning({ id: company.id });
    return row!.id;
  }, testDb.db);

  proposalEventId = await withCompany(
    companyId,
    async (tx) => {
      const [owner] = await tx.insert(appUser).values({ companyId, email: "owner@hotel-roofing.test", name: "Owner", role: "owner_office" }).returning({ id: appUser.id });
      const [cust] = await tx.insert(customer).values({ companyId, primaryName: "Hotel Roofing Customer" }).returning({ id: customer.id });
      const [prop] = await tx.insert(property).values({ companyId, customerId: cust!.id, addressLine1: "1 Hotel Ln", city: "Testville", state: "TX", zip: "78700" }).returning({ id: property.id });
      const [est] = await tx
        .insert(estimate)
        .values({ companyId, propertyId: prop!.id, createdBy: owner!.id, jobType: "replacement", revision: 1, status: "draft", taxRateBps: 0 })
        .returning({ id: estimate.id });
      const [prop2] = await tx
        .insert(proposal)
        .values({ companyId, estimateId: est!.id, version: 1, status: "draft", shareToken: "hotel-roofing-test-token", termsSnapshot: "t", paymentSchedule: [] })
        .returning({ id: proposal.id });
      const [event] = await tx
        .insert(proposalEvent)
        .values({ companyId, proposalId: prop2!.id, type: "sent", actor: "system" })
        .returning({ id: proposalEvent.id });
      return event!.id;
    },
    testDb.db,
  );
}, 60_000);

afterAll(async () => {
  await testDb.close();
});

describe("proposal / proposal_option / proposal_event schema", () => {
  it("enables RLS and carries the standard tenant-isolation policy on all three tables", async () => {
    for (const [table, policy] of [
      ["proposal", "proposal_tenant_isolation"],
      ["proposal_option", "proposal_option_tenant_isolation"],
      ["proposal_event", "proposal_event_tenant_isolation"],
    ] as const) {
      const rls = await testDb.db.execute(sql`select relrowsecurity from pg_class where relname = ${table}`);
      expect(rls.rows, `${table} RLS`).toEqual([{ relrowsecurity: true }]);
      const policies = await testDb.db.execute(sql`select polname from pg_policy where polname = ${policy}`);
      expect(policies.rows, `${table} policy`).toEqual([{ polname: policy }]);
    }
  });
});

describe("proposal_event append-only enforcement", () => {
  it("rejects UPDATE and DELETE as the app_user role (GRANT-layer)", async () => {
    let updateErr: unknown;
    let deleteErr: unknown;
    try {
      await withCompany(companyId, (tx) => tx.update(proposalEvent).set({ type: "viewed" }).where(eq(proposalEvent.id, proposalEventId)), testDb.db);
    } catch (error) {
      updateErr = error;
    }
    try {
      await withCompany(companyId, (tx) => tx.delete(proposalEvent).where(eq(proposalEvent.id, proposalEventId)), testDb.db);
    } catch (error) {
      deleteErr = error;
    }
    expect(errorChain(updateErr)).toMatch(/permission denied/i);
    expect(errorChain(deleteErr)).toMatch(/permission denied/i);
  });

  it("rejects UPDATE and DELETE even as the privileged connection role (trigger-layer)", async () => {
    let updateErr: unknown;
    try {
      await withoutTenant((tx) => tx.update(proposalEvent).set({ type: "viewed" }).where(eq(proposalEvent.id, proposalEventId)), testDb.db);
    } catch (error) {
      updateErr = error;
    }
    expect(errorChain(updateErr)).toMatch(/append-only/i);

    // DELETE tried separately (not in the same test as UPDATE): had UPDATE
    // above actually succeeded, this row would silently no longer exist to
    // prove DELETE against — asserting UPDATE failed first, then reusing
    // the SAME still-intact row for DELETE, is what makes both assertions
    // meaningful rather than order-dependent luck.
    let deleteErr: unknown;
    try {
      await withoutTenant((tx) => tx.delete(proposalEvent).where(eq(proposalEvent.id, proposalEventId)), testDb.db);
    } catch (error) {
      deleteErr = error;
    }
    expect(errorChain(deleteErr)).toMatch(/append-only/i);

    const [stillThere] = await withCompany(companyId, (tx) => tx.select({ type: proposalEvent.type }).from(proposalEvent).where(eq(proposalEvent.id, proposalEventId)), testDb.db);
    expect(stillThere).toMatchObject({ type: "sent" }); // unchanged — neither UPDATE nor DELETE took effect
  });
});
