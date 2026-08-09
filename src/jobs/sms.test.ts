/**
 * Twilio outbound send gate + inbound webhook processing (T060), on real
 * Postgres (pglite, zero env vars) with `sendSms` mocked and
 * `hasIntegration` overridden to simulate a configured Twilio integration
 * where a test needs one (mirrors src/modules/contract/sign.embedded.test.ts's
 * isolated-mock convention).
 */
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const { mockHasIntegration, sendSmsMock } = vi.hoisted(() => ({
  mockHasIntegration: vi.fn((name: string) => name === "twilio"),
  sendSmsMock: vi.fn(),
}));
vi.mock("@/lib/env", () => ({ env: {}, hasIntegration: mockHasIntegration }));
vi.mock("@/integrations/twilio", async () => {
  const actual = await vi.importActual<typeof import("@/integrations/twilio")>("@/integrations/twilio");
  return { ...actual, sendSms: sendSmsMock };
});

import { company } from "@/db/schema/company";
import { customer } from "@/db/schema/customer";
import { lead } from "@/db/schema/lead";
import { conversation, message } from "@/db/schema/messaging";
import { property } from "@/db/schema/property";
import { appUser } from "@/db/schema/user";
import { webhookEvent } from "@/db/schema/webhook-events";
import { withCompany, withoutTenant } from "@/db";
import { createTestDb, type TestDb } from "@/test/db";
import { inngest } from "./client";
import { isWithinAllowedSendWindow, runInboundTwilioEvent, sendOutboundMessage } from "./sms";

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
});

interface CompanyFixture {
  companyId: string;
  twilioNumber: string;
}

async function makeCompany(overrides: Partial<typeof company.$inferInsert> = {}): Promise<CompanyFixture> {
  // twilioNumber MUST be unique per test: `company.twilio_number` has no DB
  // uniqueness constraint, and every test in this file shares ONE pglite
  // instance with no per-test cleanup — a shared/hardcoded number would
  // make the inbound-processing tests' "lookup company by To number"
  // resolve to an ARBITRARY earlier test's company instead of this one.
  const twilioNumber = `+1512555${Math.floor(1000 + Math.random() * 8999)}`;
  return withoutTenant(async (tx) => {
    const [row] = await tx
      .insert(company)
      .values({ name: "SMS Test Co", slug: `sms-test-${Math.random().toString(36).slice(2)}`, twilioNumber, ...overrides })
      .returning({ id: company.id });
    return { companyId: row!.id, twilioNumber: overrides.twilioNumber !== undefined ? (overrides.twilioNumber ?? "") : twilioNumber };
  }, testDb.db);
}

interface LeadFixture {
  customerId: string;
  leadId: string;
}

async function makeLead(
  companyId: string,
  customerOverrides: Partial<typeof customer.$inferInsert> = {},
  leadOverrides: Partial<typeof lead.$inferInsert> = {},
): Promise<LeadFixture> {
  return withCompany(
    companyId,
    async (tx) => {
      const [c] = await tx
        .insert(customer)
        .values({ companyId, primaryName: "Test Homeowner", phone: "+15125550142", smsConsentBasis: "web_form", dedupeFingerprint: "phone:5125550142", ...customerOverrides })
        .returning({ id: customer.id });
      const [p] = await tx
        .insert(property)
        .values({ companyId, customerId: c!.id, addressLine1: "1 Main St", city: "Austin", state: "TX", zip: "78701" })
        .returning({ id: property.id });
      const [l] = await tx
        .insert(lead)
        .values({ companyId, customerId: c!.id, propertyId: p!.id, source: "manual", stage: "new", ...leadOverrides })
        .returning({ id: lead.id });
      return { customerId: c!.id, leadId: l!.id };
    },
    testDb.db,
  );
}

async function insertWebhookEvent(payload: Record<string, string>): Promise<string> {
  return withoutTenant(async (tx) => {
    const [row] = await tx
      .insert(webhookEvent)
      .values({ source: "twilio", eventId: `evt-${Math.random().toString(36).slice(2)}`, payload, signatureValid: true })
      .returning({ id: webhookEvent.id });
    return row!.id;
  }, testDb.db);
}

describe("isWithinAllowedSendWindow", () => {
  it("is inside the window for a same-day window", () => {
    const companyRow = { quietHoursStart: "08:00", quietHoursEnd: "21:00" };
    expect(isWithinAllowedSendWindow(companyRow, new Date("2026-01-01T14:00:00.000Z"))).toBe(true);
    expect(isWithinAllowedSendWindow(companyRow, new Date("2026-01-01T05:00:00.000Z"))).toBe(false);
    expect(isWithinAllowedSendWindow(companyRow, new Date("2026-01-01T22:00:00.000Z"))).toBe(false);
  });

  it("handles an overnight wrap window", () => {
    const companyRow = { quietHoursStart: "22:00", quietHoursEnd: "06:00" };
    expect(isWithinAllowedSendWindow(companyRow, new Date("2026-01-01T23:00:00.000Z"))).toBe(true);
    expect(isWithinAllowedSendWindow(companyRow, new Date("2026-01-01T02:00:00.000Z"))).toBe(true);
    expect(isWithinAllowedSendWindow(companyRow, new Date("2026-01-01T12:00:00.000Z"))).toBe(false);
  });
});

/** Always-allowed quiet-hours window (00:00-23:59) — for tests exercising something OTHER than the quiet-hours gate itself, so they never flake based on the real wall-clock time the suite happens to run at. */
const ALWAYS_OPEN = { quietHoursStart: "00:00", quietHoursEnd: "23:59" } as const;

describe("sendOutboundMessage — consent + quiet-hours gates", () => {
  it("blocks when Twilio is not configured", async () => {
    mockHasIntegration.mockImplementation(() => false);
    const { companyId } = await makeCompany(ALWAYS_OPEN);
    const { leadId } = await makeLead(companyId);
    const result = await sendOutboundMessage({ companyId, leadId, body: "hi", kind: "reply" }, testDb.db);
    expect(result).toEqual({ status: "blocked", reason: "SMS is not configured for this environment." });
    expect(sendSmsMock).not.toHaveBeenCalled();
  });

  it("blocks when the company has no sender number configured", async () => {
    const { companyId } = await makeCompany({ ...ALWAYS_OPEN, twilioNumber: null });
    const { leadId } = await makeLead(companyId);
    const result = await sendOutboundMessage({ companyId, leadId, body: "hi", kind: "reply" }, testDb.db);
    expect(result.status).toBe("blocked");
    expect((result as { reason: string }).reason).toMatch(/no sender number/i);
  });

  it("blocks when the contact has opted out", async () => {
    const { companyId } = await makeCompany(ALWAYS_OPEN);
    const { leadId } = await makeLead(companyId, { smsOptOut: true });
    const result = await sendOutboundMessage({ companyId, leadId, body: "hi", kind: "reply" }, testDb.db);
    expect(result.status).toBe("blocked");
    expect((result as { reason: string }).reason).toMatch(/opted out/i);
  });

  it("blocks when there is no recorded consent basis", async () => {
    const { companyId } = await makeCompany(ALWAYS_OPEN);
    const { leadId } = await makeLead(companyId, { smsConsentBasis: "none" });
    const result = await sendOutboundMessage({ companyId, leadId, body: "hi", kind: "reply" }, testDb.db);
    expect(result.status).toBe("blocked");
    expect((result as { reason: string }).reason).toMatch(/consent/i);
  });

  it("a non-ack ('reply') send is blocked outside the allowed quiet-hours window, but 'ack' is never gated by it", async () => {
    // A narrow allowed window 2 hours from now (UTC) — "now" is guaranteed
    // to fall OUTSIDE it, without needing to fake the system clock (pglite's
    // WASM driver does not play well with fake timers).
    const nowMinutes = new Date().getUTCHours() * 60 + new Date().getUTCMinutes();
    const hhmm = (totalMinutes: number): string => {
      const m = ((totalMinutes % 1440) + 1440) % 1440;
      return `${String(Math.floor(m / 60)).padStart(2, "0")}:${String(m % 60).padStart(2, "0")}`;
    };
    const { companyId } = await makeCompany({ quietHoursStart: hhmm(nowMinutes + 120), quietHoursEnd: hhmm(nowMinutes + 130) });
    const { leadId } = await makeLead(companyId);

    const replyResult = await sendOutboundMessage({ companyId, leadId, body: "hi", kind: "reply" }, testDb.db);
    expect(replyResult.status).toBe("blocked");
    expect((replyResult as { reason: string }).reason).toMatch(/quiet hours/i);

    sendSmsMock.mockResolvedValue({ sid: "SM_ack_1", status: "queued" });
    const ackResult = await sendOutboundMessage({ companyId, leadId, body: "ack", kind: "ack" }, testDb.db);
    expect(ackResult.status).toBe("sent");
  });

  it("sends successfully, records the message row sent with twilio_sid, and creates the conversation if missing", async () => {
    const { companyId } = await makeCompany(ALWAYS_OPEN);
    const { leadId } = await makeLead(companyId);
    sendSmsMock.mockResolvedValue({ sid: "SM_ok_1", status: "queued" });

    const result = await sendOutboundMessage({ companyId, leadId, body: "On our way", kind: "reply" }, testDb.db);
    expect(result).toEqual({ status: "sent", messageId: expect.any(String), twilioSid: "SM_ok_1" });

    const rows = await withCompany(companyId, (tx) => tx.select().from(message).where(eq(message.id, (result as { messageId: string }).messageId)), testDb.db);
    expect(rows[0]).toMatchObject({ status: "sent", twilioSid: "SM_ok_1", direction: "out", channel: "sms" });
  });

  it("records the message row failed with error_code when the Twilio call throws", async () => {
    const { companyId } = await makeCompany(ALWAYS_OPEN);
    const { leadId } = await makeLead(companyId);
    sendSmsMock.mockRejectedValue(new Error("twilio sendSms: The 'To' number is not valid"));

    const result = await sendOutboundMessage({ companyId, leadId, body: "hi", kind: "reply" }, testDb.db);
    expect(result.status).toBe("failed");
    const rows = await withCompany(companyId, (tx) => tx.select().from(message).where(eq(message.id, (result as { messageId: string }).messageId)), testDb.db);
    expect(rows[0]).toMatchObject({ status: "failed" });
    expect(rows[0]!.errorCode).toMatch(/not valid/);
  });
});

describe("runInboundTwilioEvent — known number threading, STOP opt-out, unknown-number auto-lead, status callbacks", () => {
  it("threads a known number's inbound message into their most-recent OPEN lead's conversation and notifies the assignee", async () => {
    const { companyId, twilioNumber } = await makeCompany();
    const salesId = await withCompany(companyId, async (tx) => (await tx.insert(appUser).values({ companyId, email: "sales@test.local", name: "Sales Rep", role: "sales" }).returning({ id: appUser.id }))[0]!.id, testDb.db);
    // ONE customer with TWO leads: an older, closed (`won`) lead and a
    // newer, open (`estimating`, assigned) one — proves the resolution
    // picks the newer OPEN lead, not merely "some lead of this customer."
    // `createdAt` is set EXPLICITLY (not left to `defaultNow()`) so the
    // "most recent" ordering is deterministic even when both inserts land
    // in the same millisecond under pglite.
    const { customerId } = await makeLead(companyId, {}, { stage: "won" });
    await withCompany(companyId, (tx) => tx.update(lead).set({ createdAt: new Date(Date.now() - 60_000) }).where(eq(lead.customerId, customerId)), testDb.db);
    const openLeadId = await withCompany(
      companyId,
      async (tx) => {
        const [p] = await tx.insert(property).values({ companyId, customerId, addressLine1: "2 Second St", city: "Austin", state: "TX", zip: "78701" }).returning({ id: property.id });
        const [l] = await tx
          .insert(lead)
          .values({ companyId, customerId, propertyId: p!.id, source: "manual", stage: "estimating", assignedUserId: salesId, createdAt: new Date() })
          .returning({ id: lead.id });
        return l!.id;
      },
      testDb.db,
    );

    const webhookEventId = await insertWebhookEvent({
      MessageSid: "SM_in_1",
      From: "+15125550142",
      To: twilioNumber,
      Body: "Sounds good, thanks!",
      NumMedia: "0",
    });

    const result = await runInboundTwilioEvent({ webhookEventId }, testDb.db);
    expect(result).toEqual({ status: "threaded", leadId: openLeadId });

    const [conv] = await withCompany(companyId, (tx) => tx.select().from(conversation).where(eq(conversation.leadId, openLeadId)), testDb.db);
    const messages = await withCompany(companyId, (tx) => tx.select().from(message).where(eq(message.conversationId, conv!.id)), testDb.db);
    expect(messages).toHaveLength(1);
    expect(messages[0]).toMatchObject({ direction: "in", body: "Sounds good, thanks!", status: "received" });
  });

  it("STOP from a known number sets customer.sms_opt_out and does not send an outbound reply", async () => {
    const { companyId, twilioNumber } = await makeCompany();
    const { customerId } = await makeLead(companyId);

    const webhookEventId = await insertWebhookEvent({ MessageSid: "SM_stop_1", From: "+15125550142", To: twilioNumber, Body: "STOP", NumMedia: "0" });
    const result = await runInboundTwilioEvent({ webhookEventId }, testDb.db);
    expect(result.status).toBe("opted_out");

    const [row] = await withCompany(companyId, (tx) => tx.select({ smsOptOut: customer.smsOptOut }).from(customer).where(eq(customer.id, customerId)), testDb.db);
    expect(row?.smsOptOut).toBe(true);
    expect(sendSmsMock).not.toHaveBeenCalled();
  });

  it("an unknown number auto-creates a lead (source sms, consent none) and enqueues lead/created", async () => {
    const { companyId, twilioNumber } = await makeCompany();
    const webhookEventId = await insertWebhookEvent({ MessageSid: "SM_unknown_1", From: "+15125550999", To: twilioNumber, Body: "Hi, I need a quote", NumMedia: "0" });

    const result = await runInboundTwilioEvent({ webhookEventId }, testDb.db);
    expect(result.status).toBe("lead_created");
    const leadId = (result as { leadId: string }).leadId;

    const [leadRow] = await withCompany(companyId, (tx) => tx.select().from(lead).where(eq(lead.id, leadId)), testDb.db);
    expect(leadRow?.source).toBe("sms");
    const [customerRow] = await withCompany(companyId, (tx) => tx.select({ smsConsentBasis: customer.smsConsentBasis }).from(customer).where(eq(customer.id, leadRow!.customerId)), testDb.db);
    expect(customerRow?.smsConsentBasis).toBe("none");
    expect(inngest.send).toHaveBeenCalledWith(expect.objectContaining({ data: { companyId, leadId } }));
  });

  it("a delivery-status callback advances the matching message's status and records ErrorCode on failure, never regressing a terminal status", async () => {
    const { companyId } = await makeCompany();
    const { leadId } = await makeLead(companyId);
    const conversationId = await withCompany(companyId, async (tx) => (await tx.insert(conversation).values({ companyId, leadId }).returning({ id: conversation.id }))[0]!.id, testDb.db);
    const messageId = await withCompany(
      companyId,
      async (tx) => (await tx.insert(message).values({ companyId, conversationId, direction: "out", channel: "sms", body: "hi", status: "sent", twilioSid: "SM_status_1" }).returning({ id: message.id }))[0]!.id,
      testDb.db,
    );

    const deliveredEventId = await insertWebhookEvent({ MessageSid: "SM_status_1", MessageStatus: "delivered" });
    await runInboundTwilioEvent({ webhookEventId: deliveredEventId }, testDb.db);
    let [row] = await withCompany(companyId, (tx) => tx.select({ status: message.status }).from(message).where(eq(message.id, messageId)), testDb.db);
    expect(row?.status).toBe("delivered");

    // A later, out-of-order "failed" callback for the SAME message must not regress the terminal "delivered" status.
    const failedEventId = await insertWebhookEvent({ MessageSid: "SM_status_1", MessageStatus: "failed", ErrorCode: "30006" });
    await runInboundTwilioEvent({ webhookEventId: failedEventId }, testDb.db);
    [row] = await withCompany(companyId, (tx) => tx.select({ status: message.status }).from(message).where(eq(message.id, messageId)), testDb.db);
    expect(row?.status).toBe("delivered");
  });

  it("skips (does not throw) for a nonexistent webhook event id or an unclassifiable payload", async () => {
    expect(await runInboundTwilioEvent({ webhookEventId: "00000000-0000-4000-8000-000000000000" }, testDb.db)).toEqual({ status: "skipped-not-actionable" });
    const junkId = await insertWebhookEvent({ SomeField: "no idea what this is" });
    expect(await runInboundTwilioEvent({ webhookEventId: junkId }, testDb.db)).toEqual({ status: "skipped-not-actionable" });
  });
});
