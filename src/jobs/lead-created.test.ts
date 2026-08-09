/**
 * `lead/created` pipeline job (T059), on real Postgres (pglite, zero env
 * vars), with `sendSms`/`sendEmail`/`track` mocked and `hasIntegration`
 * overridden to simulate a configured Twilio integration where a test
 * needs one (mirrors src/jobs/sms.test.ts's isolated-mock convention).
 * Proves FR-003's CLARIFIED ack branch (SMS-if-consented, else flag +
 * email-ack + notify, always within one idempotent pass), dedupe
 * flagging, and assignment (round_robin + fixed).
 */
import { and, eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const { mockHasIntegration, sendSmsMock, sendEmailMock, trackMock, fetchMock } = vi.hoisted(() => ({
  mockHasIntegration: vi.fn((name: string) => name === "twilio"),
  sendSmsMock: vi.fn(),
  sendEmailMock: vi.fn(),
  trackMock: vi.fn(),
  fetchMock: vi.fn(),
}));
vi.mock("@/lib/env", () => ({ env: {}, hasIntegration: mockHasIntegration }));
vi.mock("@/integrations/twilio", async () => {
  const actual = await vi.importActual<typeof import("@/integrations/twilio")>("@/integrations/twilio");
  return { ...actual, sendSms: sendSmsMock };
});
vi.mock("@/lib/observability", async () => {
  const actual = await vi.importActual<typeof import("@/lib/observability")>("@/lib/observability");
  return { ...actual, track: trackMock, captureError: vi.fn() };
});
vi.mock("@/modules/notifications", async () => {
  const actual = await vi.importActual<typeof import("@/modules/notifications")>("@/modules/notifications");
  return { ...actual, sendEmail: sendEmailMock };
});
// `notify()`'s own internal Resend fallback (modules/notifications/index.ts's
// `sendNotificationEmail`) calls `sendEmail` via a same-file LOCAL binding,
// not a re-import — `vi.mock` above intercepts EXTERNAL imports of
// `sendEmail` (this file's own `sendCustomerAckEmail` path) but NOT that
// internal call. Stub global fetch too so notify()'s path (exercised
// whenever a test enables "resend") never makes a real network call —
// same convention modules/notifications/index.test.ts uses for its own
// coverage of that exact function.
vi.stubGlobal("fetch", fetchMock);

import { company } from "@/db/schema/company";
import { customer } from "@/db/schema/customer";
import { lead } from "@/db/schema/lead";
import { notification } from "@/db/schema/notification";
import { property } from "@/db/schema/property";
import { appUser } from "@/db/schema/user";
import { withCompany, withoutTenant } from "@/db";
import { createTestDb, type TestDb } from "@/test/db";
import { inngest } from "./client";
import { runLeadCreated } from "./lead-created";

let testDb: TestDb;

beforeAll(async () => {
  testDb = await createTestDb();
}, 60_000);

afterAll(async () => {
  await testDb.close();
});

beforeEach(() => {
  vi.clearAllMocks();
  mockHasIntegration.mockImplementation((name: string) => name === "twilio");
  vi.spyOn(inngest, "send").mockResolvedValue({ ids: [] });
  fetchMock.mockResolvedValue({ ok: true, json: async () => ({}) });
});

let twilioNumberSeq = 0;

async function makeCompany(overrides: Partial<typeof company.$inferInsert> = {}): Promise<string> {
  return withoutTenant(async (tx) => {
    const [row] = await tx
      .insert(company)
      .values({ name: "Lead Created Test Co", slug: `lead-created-test-${Math.random().toString(36).slice(2)}`, // Unique per company — company_twilio_number_unique (polish audit C1)
        // makes a shared sender number a constraint violation.
        twilioNumber: `+1512555${String(twilioNumberSeq++).padStart(4, "0")}`, ...overrides })
      .returning({ id: company.id });
    return row!.id;
  }, testDb.db);
}

async function makeSalesUser(companyId: string, email = `sales-${Math.random().toString(36).slice(2)}@test.local`): Promise<string> {
  return withCompany(companyId, async (tx) => (await tx.insert(appUser).values({ companyId, email, name: "Sales Rep", role: "sales" }).returning({ id: appUser.id }))[0]!.id, testDb.db);
}

interface LeadFixture {
  leadId: string;
  customerId: string;
  propertyId: string;
}

async function makeLead(
  companyId: string,
  customerOverrides: Partial<typeof customer.$inferInsert> = {},
  leadOverrides: Partial<typeof lead.$inferInsert> = {},
): Promise<LeadFixture> {
  return withCompany(
    companyId,
    async (tx) => {
      const [c] = await tx.insert(customer).values({ companyId, primaryName: "Test Homeowner", ...customerOverrides }).returning({ id: customer.id });
      const [p] = await tx
        .insert(property)
        .values({ companyId, customerId: c!.id, addressLine1: "1 Main St", city: "Austin", state: "TX", zip: "78701", geocodeStatus: "ok" })
        .returning({ id: property.id });
      const [l] = await tx.insert(lead).values({ companyId, customerId: c!.id, propertyId: p!.id, source: "manual", stage: "new", ...leadOverrides }).returning({ id: lead.id });
      return { leadId: l!.id, customerId: c!.id, propertyId: p!.id };
    },
    testDb.db,
  );
}

describe("runLeadCreated — ack branch (FR-003, CLARIFIED)", () => {
  it("sends an SMS ack and records ack_sent_at + sc004_ack_sent when textable + consented", async () => {
    const companyId = await makeCompany();
    const fixture = await makeLead(companyId, { phone: "+15125550142", smsConsentBasis: "web_form", smsOptOut: false });
    sendSmsMock.mockResolvedValue({ sid: "SM_ack_1", status: "queued" });

    const result = await runLeadCreated({ companyId, leadId: fixture.leadId }, testDb.db);
    expect(result).toEqual({ status: "ok", ackBranch: "sms" });

    const [row] = await withCompany(companyId, (tx) => tx.select({ ackSentAt: lead.ackSentAt, needsFirstTouchAt: lead.needsFirstTouchAt }).from(lead).where(eq(lead.id, fixture.leadId)), testDb.db);
    expect(row?.ackSentAt).not.toBeNull();
    expect(row?.needsFirstTouchAt).toBeNull();
    expect(trackMock).toHaveBeenCalledWith("sc004_ack_sent", expect.objectContaining({ leadId: fixture.leadId }), companyId);
  });

  it("flags for manual follow-up + sends a customer email ack when there is no textable/consented number, and notifies the assignee", async () => {
    const companyId = await makeCompany();
    const salesId = await makeSalesUser(companyId);
    mockHasIntegration.mockImplementation((name: string) => name === "twilio" || name === "resend");
    const fixture = await makeLead(companyId, { phone: null, email: "homeowner@test.local", smsConsentBasis: "none" }, { assignedUserId: salesId });

    const result = await runLeadCreated({ companyId, leadId: fixture.leadId }, testDb.db);
    expect(result).toEqual({ status: "ok", ackBranch: "flagged" });
    expect(sendSmsMock).not.toHaveBeenCalled();

    const [row] = await withCompany(companyId, (tx) => tx.select({ ackSentAt: lead.ackSentAt, needsFirstTouchAt: lead.needsFirstTouchAt }).from(lead).where(eq(lead.id, fixture.leadId)), testDb.db);
    expect(row?.ackSentAt).toBeNull();
    expect(row?.needsFirstTouchAt).not.toBeNull();

    expect(sendEmailMock).toHaveBeenCalledWith(expect.objectContaining({ to: "homeowner@test.local" }));
    expect(trackMock).toHaveBeenCalledWith("sc004_flagged_manual", expect.objectContaining({ leadId: fixture.leadId }), companyId);

    const notifications = await withCompany(companyId, (tx) => tx.select().from(notification).where(and(eq(notification.userId, salesId), eq(notification.kind, "lead_needs_first_touch"))), testDb.db);
    expect(notifications).toHaveLength(1);
  });

  it("falls through to the flagged branch when the SMS send itself fails (never leaves a lead with neither signal)", async () => {
    const companyId = await makeCompany();
    const fixture = await makeLead(companyId, { phone: "+15125550142", smsConsentBasis: "web_form" });
    sendSmsMock.mockRejectedValue(new Error("twilio down"));

    const result = await runLeadCreated({ companyId, leadId: fixture.leadId }, testDb.db);
    expect(result).toEqual({ status: "ok", ackBranch: "flagged" });

    const [row] = await withCompany(companyId, (tx) => tx.select({ ackSentAt: lead.ackSentAt, needsFirstTouchAt: lead.needsFirstTouchAt }).from(lead).where(eq(lead.id, fixture.leadId)), testDb.db);
    expect(row?.ackSentAt).toBeNull();
    expect(row?.needsFirstTouchAt).not.toBeNull();
  });

  it("is idempotent: a second run does not re-send/re-flag", async () => {
    const companyId = await makeCompany();
    const fixture = await makeLead(companyId, { phone: "+15125550142", smsConsentBasis: "web_form" });
    sendSmsMock.mockResolvedValue({ sid: "SM_idempotent_1", status: "queued" });

    await runLeadCreated({ companyId, leadId: fixture.leadId }, testDb.db);
    const second = await runLeadCreated({ companyId, leadId: fixture.leadId }, testDb.db);

    expect(second).toEqual({ status: "ok", ackBranch: "already-done" });
    expect(sendSmsMock).toHaveBeenCalledTimes(1);
  });
});

describe("runLeadCreated — dedupe flag", () => {
  it("flags dedupe_suspected when another customer shares the same fingerprint", async () => {
    const companyId = await makeCompany();
    await makeLead(companyId, { phone: "+15125550142", dedupeFingerprint: "phone:5125550142" });
    const second = await makeLead(companyId, { phone: "+15125550142", dedupeFingerprint: "phone:5125550142" });

    await runLeadCreated({ companyId, leadId: second.leadId }, testDb.db);

    const [row] = await withCompany(companyId, (tx) => tx.select({ dedupeSuspected: lead.dedupeSuspected }).from(lead).where(eq(lead.id, second.leadId)), testDb.db);
    expect(row?.dedupeSuspected).toBe(true);
  });
});

describe("runLeadCreated — assignment", () => {
  it("round_robin cycles through active sales users and persists the rotation cursor", async () => {
    const companyId = await makeCompany({ assignmentRule: "round_robin" });
    const salesA = await makeSalesUser(companyId, "a@test.local");
    const salesB = await makeSalesUser(companyId, "b@test.local");

    const lead1 = await makeLead(companyId);
    await runLeadCreated({ companyId, leadId: lead1.leadId }, testDb.db);
    const [row1] = await withCompany(companyId, (tx) => tx.select({ assignedUserId: lead.assignedUserId }).from(lead).where(eq(lead.id, lead1.leadId)), testDb.db);

    const lead2 = await makeLead(companyId);
    await runLeadCreated({ companyId, leadId: lead2.leadId }, testDb.db);
    const [row2] = await withCompany(companyId, (tx) => tx.select({ assignedUserId: lead.assignedUserId }).from(lead).where(eq(lead.id, lead2.leadId)), testDb.db);

    expect([row1?.assignedUserId, row2?.assignedUserId].sort()).toEqual([salesA, salesB].sort());
    expect(row1?.assignedUserId).not.toBe(row2?.assignedUserId);
  });

  it("IMPORTANT 4: two leads created CONCURRENTLY still round-robin to DIFFERENT reps (SELECT ... FOR UPDATE serializes the cursor read-modify-write)", async () => {
    const companyId = await makeCompany({ assignmentRule: "round_robin" });
    const salesA = await makeSalesUser(companyId, "concurrent-a@test.local");
    const salesB = await makeSalesUser(companyId, "concurrent-b@test.local");

    const lead1 = await makeLead(companyId);
    const lead2 = await makeLead(companyId);

    // Genuinely concurrent: both `runLeadCreated` calls are in flight at
    // once (each its own `withCompany` transaction) — without the row
    // lock in src/modules/crm/assignment.ts's `assignLead`, both could read
    // the SAME stale rotation cursor and land on the SAME rep.
    await Promise.all([runLeadCreated({ companyId, leadId: lead1.leadId }, testDb.db), runLeadCreated({ companyId, leadId: lead2.leadId }, testDb.db)]);

    const [row1] = await withCompany(companyId, (tx) => tx.select({ assignedUserId: lead.assignedUserId }).from(lead).where(eq(lead.id, lead1.leadId)), testDb.db);
    const [row2] = await withCompany(companyId, (tx) => tx.select({ assignedUserId: lead.assignedUserId }).from(lead).where(eq(lead.id, lead2.leadId)), testDb.db);

    expect([row1?.assignedUserId, row2?.assignedUserId].sort()).toEqual([salesA, salesB].sort());
    expect(row1?.assignedUserId).not.toBe(row2?.assignedUserId);
  });

  it("'fixed' always assigns the configured default assignee", async () => {
    const salesUserCompanyId = await makeCompany();
    const defaultAssignee = await makeSalesUser(salesUserCompanyId);
    await withoutTenant((tx) => tx.update(company).set({ assignmentRule: "fixed", defaultAssigneeUserId: defaultAssignee }).where(eq(company.id, salesUserCompanyId)), testDb.db);

    const fixture = await makeLead(salesUserCompanyId);
    await runLeadCreated({ companyId: salesUserCompanyId, leadId: fixture.leadId }, testDb.db);

    const [row] = await withCompany(salesUserCompanyId, (tx) => tx.select({ assignedUserId: lead.assignedUserId }).from(lead).where(eq(lead.id, fixture.leadId)), testDb.db);
    expect(row?.assignedUserId).toBe(defaultAssignee);
  });

  it("leaves the lead unassigned when no assignment rule is configured", async () => {
    const companyId = await makeCompany();
    const fixture = await makeLead(companyId);
    await runLeadCreated({ companyId, leadId: fixture.leadId }, testDb.db);
    const [row] = await withCompany(companyId, (tx) => tx.select({ assignedUserId: lead.assignedUserId }).from(lead).where(eq(lead.id, fixture.leadId)), testDb.db);
    expect(row?.assignedUserId).toBeNull();
  });
});

describe("runLeadCreated — geocode enqueue + not-found", () => {
  it("enqueues property/geocode.requested only when the property has not yet been geocoded", async () => {
    const companyId = await makeCompany();
    const fixture = await withCompany(
      companyId,
      async (tx) => {
        const [c] = await tx.insert(customer).values({ companyId, primaryName: "Ungeocoded" }).returning({ id: customer.id });
        const [p] = await tx.insert(property).values({ companyId, customerId: c!.id, addressLine1: "9 New St", city: "Austin", state: "TX", zip: "78701" }).returning({ id: property.id });
        const [l] = await tx.insert(lead).values({ companyId, customerId: c!.id, propertyId: p!.id, source: "manual", stage: "new" }).returning({ id: lead.id });
        return { leadId: l!.id, propertyId: p!.id };
      },
      testDb.db,
    );

    await runLeadCreated({ companyId, leadId: fixture.leadId }, testDb.db);
    expect(inngest.send).toHaveBeenCalledWith(expect.objectContaining({ name: "property/geocode.requested", data: { companyId, propertyId: fixture.propertyId } }));
  });

  it("skips geocode enqueue when the property already has a geocode_status", async () => {
    const companyId = await makeCompany();
    const fixture = await makeLead(companyId); // geocodeStatus: "ok" by default in this file's makeLead
    await runLeadCreated({ companyId, leadId: fixture.leadId }, testDb.db);
    expect(inngest.send).not.toHaveBeenCalledWith(expect.objectContaining({ name: "property/geocode.requested" }));
  });

  it("returns skipped-not-found for a nonexistent lead", async () => {
    const companyId = await makeCompany();
    const result = await runLeadCreated({ companyId, leadId: "00000000-0000-4000-8000-000000000000" }, testDb.db);
    expect(result).toEqual({ status: "skipped-not-found" });
  });
});
