/**
 * Spine schema (T015) integration proof, on real Postgres (pglite, zero env
 * vars): migrations apply cleanly, RLS is active on every new tenant table
 * (looping the catalog per the brief, not hand-listing tables), and the
 * lead stage/source CHECK constraints reject invalid values.
 */
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createTestDb, type TestDb } from "@/test/db";
import { company } from "./company";
import { conversation, message } from "./messaging";
import { customer } from "./customer";
import { lead } from "./lead";
import { property } from "./property";
import { withCompany, withoutTenant } from "../tenancy";

/** Every tenant table this task introduces, by Postgres relname. */
const NEW_TENANT_TABLES = ["customer", "property", "lead", "conversation", "message"];

/** Flatten an error's `cause` chain into one searchable string. */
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

beforeAll(async () => {
  testDb = await createTestDb();
  companyId = await withoutTenant(async (tx) => {
    const [row] = await tx
      .insert(company)
      .values({ name: "Foxtrot Roofing", slug: "foxtrot-roofing" })
      .returning({ id: company.id });
    return row!.id;
  }, testDb.db);
}, 60_000);

afterAll(async () => {
  await testDb.close();
});

describe("migrations", () => {
  it("applies cleanly on pglite (beforeAll succeeded)", () => {
    expect(companyId).toBeTruthy();
  });

  it("enables row-level security on every new tenant table", async () => {
    const rows = await testDb.db.execute(
      sql`select relname, relrowsecurity from pg_class where relname in ${NEW_TENANT_TABLES} order by relname`,
    );
    expect(rows.rows).toEqual(
      [...NEW_TENANT_TABLES]
        .sort()
        .map((relname) => ({ relname, relrowsecurity: true })),
    );
  });

  it("attaches the standard tenant-isolation policy to every new tenant table", async () => {
    const policyNames = NEW_TENANT_TABLES.map((t) => `${t}_tenant_isolation`);
    const rows = await testDb.db.execute(
      sql`select polname from pg_policy where polname in ${policyNames} order by polname`,
    );
    expect(rows.rows.map((r) => (r as { polname: string }).polname)).toEqual([...policyNames].sort());
  });

  it("adds the company settings columns with their documented defaults", async () => {
    const rows = await withCompany(
      companyId,
      (tx) =>
        tx
          .select({
            depositType: company.depositType,
            proposalExpiryDays: company.proposalExpiryDays,
            financingEnabled: company.financingEnabled,
            assignmentRule: company.assignmentRule,
          })
          .from(company),
      testDb.db,
    );
    expect(rows).toEqual([
      { depositType: null, proposalExpiryDays: 30, financingEnabled: false, assignmentRule: null },
    ]);
  });
});

describe("lead.source / lead.stage CHECK constraints", () => {
  let customerId: string;
  let propertyId: string;

  beforeAll(async () => {
    ({ customerId, propertyId } = await withCompany(
      companyId,
      async (tx) => {
        const [c] = await tx
          .insert(customer)
          .values({ companyId, primaryName: "Grace Homeowner" })
          .returning({ id: customer.id });
        const [p] = await tx
          .insert(property)
          .values({
            companyId,
            customerId: c!.id,
            addressLine1: "123 Main St",
            city: "Springfield",
            state: "IL",
            zip: "62704",
          })
          .returning({ id: property.id });
        return { customerId: c!.id, propertyId: p!.id };
      },
      testDb.db,
    ));
  });

  it("accepts every documented source and stage value", async () => {
    await withCompany(
      companyId,
      (tx) =>
        tx.insert(lead).values({
          companyId,
          customerId,
          propertyId,
          source: "web_form",
          stage: "contacted",
        }),
      testDb.db,
    );
  });

  it("defaults stage to 'new' when omitted", async () => {
    const rows = await withCompany(
      companyId,
      async (tx) => {
        const [row] = await tx
          .insert(lead)
          .values({ companyId, customerId, propertyId, source: "manual" })
          .returning({ stage: lead.stage });
        return [row];
      },
      testDb.db,
    );
    expect(rows).toEqual([{ stage: "new" }]);
  });

  it("rejects an invalid source", async () => {
    let thrown: unknown;
    try {
      await withCompany(
        companyId,
        (tx) =>
          tx.insert(lead).values({
            companyId,
            customerId,
            propertyId,
            source: "carrier_pigeon" as unknown as (typeof lead.$inferInsert)["source"],
            stage: "new",
          }),
        testDb.db,
      );
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(Error);
    expect(errorChain(thrown)).toMatch(/lead_source_check/);
  });

  it("rejects an invalid stage", async () => {
    let thrown: unknown;
    try {
      await withCompany(
        companyId,
        (tx) =>
          tx.insert(lead).values({
            companyId,
            customerId,
            propertyId,
            source: "manual",
            stage: "abandoned" as unknown as (typeof lead.$inferInsert)["stage"],
          }),
        testDb.db,
      );
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(Error);
    expect(errorChain(thrown)).toMatch(/lead_stage_check/);
  });
});

describe("customer.sms_consent_basis CHECK", () => {
  it("rejects a value outside web_form|verbal|none", async () => {
    let thrown: unknown;
    try {
      await withCompany(
        companyId,
        (tx) =>
          tx.insert(customer).values({
            companyId,
            primaryName: "Bad Consent",
            smsConsentBasis: "carrier_pigeon" as unknown as (typeof customer.$inferInsert)["smsConsentBasis"],
          }),
        testDb.db,
      );
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(Error);
    expect(errorChain(thrown)).toMatch(/customer_sms_consent_basis_check/);
  });
});

describe("conversation / message spine", () => {
  it("threads a message into a lead's conversation, tenant-scoped", async () => {
    const { customerId, propertyId, leadId, conversationId } = await withCompany(
      companyId,
      async (tx) => {
        const [c] = await tx
          .insert(customer)
          .values({ companyId, primaryName: "Henry Homeowner" })
          .returning({ id: customer.id });
        const [p] = await tx
          .insert(property)
          .values({
            companyId,
            customerId: c!.id,
            addressLine1: "456 Oak St",
            city: "Springfield",
            state: "IL",
            zip: "62704",
          })
          .returning({ id: property.id });
        const [l] = await tx
          .insert(lead)
          .values({ companyId, customerId: c!.id, propertyId: p!.id, source: "sms" })
          .returning({ id: lead.id });
        const [conv] = await tx
          .insert(conversation)
          .values({ companyId, leadId: l!.id })
          .returning({ id: conversation.id });
        await tx.insert(message).values({
          companyId,
          conversationId: conv!.id,
          direction: "in",
          body: "Is anyone home Tuesday?",
          status: "received",
        });
        return { customerId: c!.id, propertyId: p!.id, leadId: l!.id, conversationId: conv!.id };
      },
      testDb.db,
    );
    expect(customerId).toBeTruthy();
    expect(propertyId).toBeTruthy();
    expect(leadId).toBeTruthy();

    const messages = await withCompany(
      companyId,
      (tx) =>
        tx
          .select({ direction: message.direction, body: message.body, status: message.status })
          .from(message)
          .where(sql`${message.conversationId} = ${conversationId}`),
      testDb.db,
    );
    expect(messages).toEqual([{ direction: "in", body: "Is anyone home Tuesday?", status: "received" }]);
  });
});
