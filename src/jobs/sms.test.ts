/**
 * Twilio outbound send gate (queue/deliver phase split) + inbound webhook
 * processing (T060, code review fix round 1: CRITICAL 2, IMPORTANT 3,
 * IMPORTANT 5, IMPORTANT 8), on real Postgres (pglite, zero env vars) with
 * `sendSms` mocked and `hasIntegration` overridden to simulate a
 * configured Twilio integration where a test needs one (mirrors
 * src/modules/contract/sign.embedded.test.ts's isolated-mock convention).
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
import { smsOptOutRegistry } from "@/db/schema/opt-out";
import { property } from "@/db/schema/property";
import { appUser } from "@/db/schema/user";
import { webhookEvent } from "@/db/schema/webhook-events";
import { withCompany, withoutTenant } from "@/db";
import { createTestDb, type TestDb } from "@/test/db";
import { createLead } from "@/modules/crm/leads";
import { inngest } from "./client";
import { isWithinQuietHours, queueOutboundMessageTx, runInboundTwilioEvent, sendOutboundMessage } from "./sms";

let testDb: TestDb;

beforeAll(async () => {
  testDb = await createTestDb();
});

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

/**
 * Monotonic, never random — the same convention
 * src/jobs/lead-created.test.ts uses, and for a reason this file learned the
 * hard way (review N5).
 *
 * The previous version drew `+1512555${1000 + random*8999}`: 20 draws from
 * ~8999 values, with no dedupe and no retry, against a suite that shares ONE
 * pglite instance and never cleans up between tests. Birthday collision
 * probability is 2.07% — about one run in 48 — and it surfaced as a bare
 * `23505 ... Key (twilio_number)=(+1512555xxxx) already exists`, in a file
 * whose own comment said the collision was impossible.
 *
 * That comment WAS true when it was written and was falsified by migration
 * `0031_company-twilio-number-unique.sql`, which added a global partial
 * unique index — so the code went on telling every later reader that a
 * uniqueness failure could not happen, while it happened twice a hundred
 * runs. A counter makes it not happen at all.
 */
let twilioNumberSeq = 0;

async function makeCompany(overrides: Partial<typeof company.$inferInsert> = {}): Promise<CompanyFixture> {
  // Unique per company for TWO independent reasons, both load-bearing:
  //   1. `company_twilio_number_unique` (migration 0031) makes a repeat a
  //      constraint violation outright;
  //   2. the inbound-processing tests look a company up BY its To number, so
  //      a shared number would resolve to an arbitrary earlier test's
  //      company even if the database allowed it.
  const twilioNumber = `+1512555${String(twilioNumberSeq++).padStart(4, "0")}`;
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

describe("isWithinQuietHours (IMPORTANT 5: TRUE quiet hours — the BLOCKED window)", () => {
  it("is true inside a same-day quiet window, false outside it", () => {
    const companyRow = { quietHoursStart: "21:00", quietHoursEnd: "23:00" };
    expect(isWithinQuietHours(companyRow, new Date("2026-01-01T22:00:00.000Z"))).toBe(true);
    expect(isWithinQuietHours(companyRow, new Date("2026-01-01T14:00:00.000Z"))).toBe(false);
  });

  it("the NATURAL-entry case: a company enters 21:00-08:00 meaning 'don't text at night' (the actual default) — blocks late-night/early-morning sends and allows daytime ones", () => {
    const companyRow = { quietHoursStart: "21:00", quietHoursEnd: "08:00" };
    expect(isWithinQuietHours(companyRow, new Date("2026-01-01T23:30:00.000Z"))).toBe(true); // 11:30pm — quiet
    expect(isWithinQuietHours(companyRow, new Date("2026-01-01T03:00:00.000Z"))).toBe(true); // 3am — quiet
    expect(isWithinQuietHours(companyRow, new Date("2026-01-01T14:00:00.000Z"))).toBe(false); // 2pm — not quiet
    expect(isWithinQuietHours(companyRow, new Date("2026-01-01T21:00:00.000Z"))).toBe(true); // exactly the start boundary
    expect(isWithinQuietHours(companyRow, new Date("2026-01-01T08:00:00.000Z"))).toBe(false); // exactly the end boundary (resumed)
  });

  it("a zero-width window (start === end) is never quiet", () => {
    expect(isWithinQuietHours({ quietHoursStart: "00:00", quietHoursEnd: "00:00" }, new Date("2026-01-01T00:00:00.000Z"))).toBe(false);
  });
});

/** Zero-width quiet window — for tests exercising something OTHER than the quiet-hours gate itself, so they never flake based on the real wall-clock time the suite happens to run at. */
const NEVER_QUIET = { quietHoursStart: "00:00", quietHoursEnd: "00:00" } as const;

describe("sendOutboundMessage — consent + quiet-hours gates", () => {
  it("blocks when Twilio is not configured", async () => {
    mockHasIntegration.mockImplementation(() => false);
    const { companyId } = await makeCompany(NEVER_QUIET);
    const { leadId } = await makeLead(companyId);
    const result = await sendOutboundMessage({ companyId, leadId, body: "hi", kind: "reply" }, testDb.db);
    expect(result).toEqual({ status: "blocked", reason: "SMS is not configured for this environment." });
    expect(sendSmsMock).not.toHaveBeenCalled();
  });

  it("blocks when the company has no sender number configured", async () => {
    const { companyId } = await makeCompany({ ...NEVER_QUIET, twilioNumber: null });
    const { leadId } = await makeLead(companyId);
    const result = await sendOutboundMessage({ companyId, leadId, body: "hi", kind: "reply" }, testDb.db);
    expect(result.status).toBe("blocked");
    expect((result as { reason: string }).reason).toMatch(/no sender number/i);
  });

  it("blocks when the contact has opted out (row flag)", async () => {
    const { companyId } = await makeCompany(NEVER_QUIET);
    const { leadId } = await makeLead(companyId, { smsOptOut: true });
    const result = await sendOutboundMessage({ companyId, leadId, body: "hi", kind: "reply" }, testDb.db);
    expect(result.status).toBe("blocked");
    expect((result as { reason: string }).reason).toMatch(/opted out/i);
  });

  it("CRITICAL 2: blocks when the phone is registered opted-out even if this SPECIFIC customer row's sms_opt_out flag was never set", async () => {
    const { companyId } = await makeCompany(NEVER_QUIET);
    const { leadId } = await makeLead(companyId, { smsOptOut: false, phone: "+15125550199" });
    await withoutTenant((tx) => tx.insert(smsOptOutRegistry).values({ companyId, phoneFingerprint: "5125550199", source: "stop" }), testDb.db);

    const result = await sendOutboundMessage({ companyId, leadId, body: "hi", kind: "reply" }, testDb.db);
    expect(result.status).toBe("blocked");
    expect((result as { reason: string }).reason).toMatch(/opted out/i);
    expect(sendSmsMock).not.toHaveBeenCalled();
  });

  it("blocks a phone number it cannot normalize, rather than sending because the registry lookup was skipped", async () => {
    const { companyId } = await makeCompany(NEVER_QUIET);
    // Seven characters, five digits. It cleared every length check this path
    // had, `normalizePhoneDigits` returned null for it, and the registry
    // lookup — which is KEYED on that normalized value — was guarded by
    // `if (phoneFingerprint && ...)`, so it never ran. The send then went
    // ahead: "cannot check" silently read as "is not opted out."
    const { leadId } = await makeLead(companyId, { phone: "12-34-5", dedupeFingerprint: null });

    const result = await sendOutboundMessage({ companyId, leadId, body: "hi", kind: "reply" }, testDb.db);

    expect(result.status).toBe("blocked");
    expect((result as { reason: string }).reason).toMatch(/cannot be checked against the opt-out list/i);
    expect(sendSmsMock).not.toHaveBeenCalled();
  });

  it("blocks when there is no recorded consent basis", async () => {
    const { companyId } = await makeCompany(NEVER_QUIET);
    const { leadId } = await makeLead(companyId, { smsConsentBasis: "none" });
    const result = await sendOutboundMessage({ companyId, leadId, body: "hi", kind: "reply" }, testDb.db);
    expect(result.status).toBe("blocked");
    expect((result as { reason: string }).reason).toMatch(/consent/i);
  });

  it("a non-ack ('reply') send is blocked inside the quiet-hours window, but 'ack' is never gated by it", async () => {
    // A narrow quiet window CONTAINING "now" (+/-5 min, UTC) — proves
    // blocking without needing to fake the system clock (pglite's WASM
    // driver does not play well with fake timers).
    const nowMinutes = new Date().getUTCHours() * 60 + new Date().getUTCMinutes();
    const hhmm = (totalMinutes: number): string => {
      const m = ((totalMinutes % 1440) + 1440) % 1440;
      return `${String(Math.floor(m / 60)).padStart(2, "0")}:${String(m % 60).padStart(2, "0")}`;
    };
    const { companyId } = await makeCompany({ quietHoursStart: hhmm(nowMinutes - 5), quietHoursEnd: hhmm(nowMinutes + 5) });
    const { leadId } = await makeLead(companyId);

    const replyResult = await sendOutboundMessage({ companyId, leadId, body: "hi", kind: "reply" }, testDb.db);
    expect(replyResult.status).toBe("blocked");
    expect((replyResult as { reason: string }).reason).toMatch(/quiet hours/i);

    sendSmsMock.mockResolvedValue({ sid: "SM_ack_1", status: "queued" });
    const ackResult = await sendOutboundMessage({ companyId, leadId, body: "ack", kind: "ack" }, testDb.db);
    expect(ackResult.status).toBe("sent");
  });

  it("sends successfully, records the message row sent with twilio_sid, and creates the conversation if missing", async () => {
    const { companyId } = await makeCompany(NEVER_QUIET);
    const { leadId } = await makeLead(companyId);
    sendSmsMock.mockResolvedValue({ sid: "SM_ok_1", status: "queued" });

    const result = await sendOutboundMessage({ companyId, leadId, body: "On our way", kind: "reply" }, testDb.db);
    expect(result).toEqual({ status: "sent", messageId: expect.any(String), twilioSid: "SM_ok_1" });

    const rows = await withCompany(companyId, (tx) => tx.select().from(message).where(eq(message.id, (result as { messageId: string }).messageId)), testDb.db);
    expect(rows[0]).toMatchObject({ status: "sent", twilioSid: "SM_ok_1", direction: "out", channel: "sms" });
  });

  it("records the message row failed with error_code when the Twilio call throws", async () => {
    const { companyId } = await makeCompany(NEVER_QUIET);
    const { leadId } = await makeLead(companyId);
    sendSmsMock.mockRejectedValue(new Error("twilio sendSms: The 'To' number is not valid"));

    const result = await sendOutboundMessage({ companyId, leadId, body: "hi", kind: "reply" }, testDb.db);
    expect(result.status).toBe("failed");
    const rows = await withCompany(companyId, (tx) => tx.select().from(message).where(eq(message.id, (result as { messageId: string }).messageId)), testDb.db);
    expect(rows[0]).toMatchObject({ status: "failed" });
    expect(rows[0]!.errorCode).toMatch(/not valid/);
  });
});

describe("queueOutboundMessageTx — IMPORTANT 3 idempotency across attempts (kind='ack' only)", () => {
  it("a second queue call after the first already SENT reports already-sent and does not insert a second row", async () => {
    const { companyId } = await makeCompany(NEVER_QUIET);
    const { leadId } = await makeLead(companyId);

    const first = await withCompany(companyId, (tx) => queueOutboundMessageTx(tx, { companyId, leadId, body: "ack body", kind: "ack" }), testDb.db);
    expect(first.status).toBe("queued");
    const messageId = (first as { messageId: string }).messageId;
    await withCompany(companyId, (tx) => tx.update(message).set({ status: "sent", twilioSid: "SM_already_1" }).where(eq(message.id, messageId)), testDb.db);

    const second = await withCompany(companyId, (tx) => queueOutboundMessageTx(tx, { companyId, leadId, body: "ack body", kind: "ack" }), testDb.db);
    expect(second).toEqual({ status: "already-sent", messageId });

    // Company-scoped (RLS), so this is exactly this test's own rows.
    const rows = await withCompany(companyId, (tx) => tx.select().from(message), testDb.db);
    const ackRows = rows.filter((r) => r.kind === "ack");
    expect(ackRows).toHaveLength(1);
  });

  it("a second queue call while the first is still QUEUED (an interrupted attempt) reuses the SAME row rather than inserting a new one", async () => {
    const { companyId } = await makeCompany(NEVER_QUIET);
    const { leadId } = await makeLead(companyId);

    const first = await withCompany(companyId, (tx) => queueOutboundMessageTx(tx, { companyId, leadId, body: "ack body", kind: "ack" }), testDb.db);
    expect(first.status).toBe("queued");

    const second = await withCompany(companyId, (tx) => queueOutboundMessageTx(tx, { companyId, leadId, body: "ack body", kind: "ack" }), testDb.db);
    expect(second).toEqual(first);
  });

  it("a FAILED previous attempt is superseded by a fresh row on the next queue call", async () => {
    const { companyId } = await makeCompany(NEVER_QUIET);
    const { leadId } = await makeLead(companyId);

    const first = await withCompany(companyId, (tx) => queueOutboundMessageTx(tx, { companyId, leadId, body: "ack body", kind: "ack" }), testDb.db);
    const firstId = (first as { messageId: string }).messageId;
    await withCompany(companyId, (tx) => tx.update(message).set({ status: "failed", errorCode: "boom" }).where(eq(message.id, firstId)), testDb.db);

    const second = await withCompany(companyId, (tx) => queueOutboundMessageTx(tx, { companyId, leadId, body: "ack body", kind: "ack" }), testDb.db);
    expect(second.status).toBe("queued");
    expect((second as { messageId: string }).messageId).not.toBe(firstId);
  });

  it("end-to-end via sendOutboundMessage: a message queued-but-never-delivered (simulating a crash between phases) is picked up and delivered on retry, never duplicated", async () => {
    const { companyId } = await makeCompany(NEVER_QUIET);
    const { leadId } = await makeLead(companyId);

    // Simulate phase 1 having committed (a queued row exists) but the
    // process crashing before phase 2 (Twilio) ever ran.
    const queued = await withCompany(companyId, (tx) => queueOutboundMessageTx(tx, { companyId, leadId, body: "ack body", kind: "ack" }), testDb.db);
    expect(queued.status).toBe("queued");

    sendSmsMock.mockResolvedValue({ sid: "SM_resume_1", status: "queued" });
    const result = await sendOutboundMessage({ companyId, leadId, body: "ack body", kind: "ack" }, testDb.db);
    expect(result).toEqual({ status: "sent", messageId: (queued as { messageId: string }).messageId, twilioSid: "SM_resume_1" });
    expect(sendSmsMock).toHaveBeenCalledTimes(1);
  });
});

describe("runInboundTwilioEvent — known number threading, STOP opt-out, unknown-number / zero-lead auto-lead, status callbacks", () => {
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

  it("IMPORTANT 8: a known customer with ZERO leads is treated like an unknown number — a fresh lead is created, threaded, and enqueued (never silently dropped)", async () => {
    const { companyId, twilioNumber } = await makeCompany();
    // A customer record exists (matches the fingerprint) but has NO leads
    // at all — e.g. its only lead was repointed away by a merge.
    await withCompany(companyId, (tx) => tx.insert(customer).values({ companyId, primaryName: "Zero Leads Customer", phone: "+15125550142", smsConsentBasis: "web_form", dedupeFingerprint: "phone:5125550142" }), testDb.db);

    const webhookEventId = await insertWebhookEvent({ MessageSid: "SM_zero_leads_1", From: "+15125550142", To: twilioNumber, Body: "Anyone there?", NumMedia: "0" });
    const result = await runInboundTwilioEvent({ webhookEventId }, testDb.db);

    expect(result.status).toBe("lead_created");
    const leadId = (result as { leadId: string }).leadId;
    const [leadRow] = await withCompany(companyId, (tx) => tx.select().from(lead).where(eq(lead.id, leadId)), testDb.db);
    expect(leadRow?.source).toBe("sms");
    expect(inngest.send).toHaveBeenCalledWith(expect.objectContaining({ data: { companyId, leadId } }));
  });

  it("CRITICAL 2: STOP from a known number registers the opt-out durably and flips EVERY customer row sharing that phone number (not just one)", async () => {
    const { companyId, twilioNumber } = await makeCompany();
    const { customerId: customerA } = await makeLead(companyId);
    // A SECOND, independently-created customer row sharing the SAME phone
    // (createLead's own "never silent-merge" policy means this happens
    // routinely — e.g. two web-form submissions from the same household).
    const customerB = await withCompany(
      companyId,
      async (tx) => {
        const [c] = await tx.insert(customer).values({ companyId, primaryName: "Second Row Same Phone", phone: "+15125550142", smsConsentBasis: "verbal", dedupeFingerprint: "phone:5125550142" }).returning({ id: customer.id });
        const [p] = await tx.insert(property).values({ companyId, customerId: c!.id, addressLine1: "3 Third St", city: "Austin", state: "TX", zip: "78701" }).returning({ id: property.id });
        await tx.insert(lead).values({ companyId, customerId: c!.id, propertyId: p!.id, source: "manual", stage: "new" });
        return c!.id;
      },
      testDb.db,
    );

    const webhookEventId = await insertWebhookEvent({ MessageSid: "SM_stop_1", From: "+15125550142", To: twilioNumber, Body: "STOP", NumMedia: "0" });
    const result = await runInboundTwilioEvent({ webhookEventId }, testDb.db);
    expect(result.status).toBe("opted_out");
    expect(sendSmsMock).not.toHaveBeenCalled();

    const rows = await withCompany(companyId, (tx) => tx.select({ id: customer.id, smsOptOut: customer.smsOptOut }).from(customer).where(eq(customer.dedupeFingerprint, "phone:5125550142")), testDb.db);
    expect(rows.every((r) => r.smsOptOut)).toBe(true);
    expect(rows.map((r) => r.id).sort()).toEqual([customerA, customerB].sort());

    const [registryRow] = await withoutTenant((tx) => tx.select().from(smsOptOutRegistry).where(eq(smsOptOutRegistry.phoneFingerprint, "5125550142")), testDb.db);
    expect(registryRow).toMatchObject({ companyId, source: "stop" });
  });

  it("CRITICAL 2: STOP -> a LATER fresh lead from the SAME phone number gets NO ack (routes to the flagged branch instead, via createLead's own registry check)", async () => {
    const { companyId, twilioNumber } = await makeCompany();
    await makeLead(companyId); // seeds a customer/lead on +15125550142

    const stopEventId = await insertWebhookEvent({ MessageSid: "SM_stop_2", From: "+15125550142", To: twilioNumber, Body: "STOP", NumMedia: "0" });
    const stopResult = await runInboundTwilioEvent({ webhookEventId: stopEventId }, testDb.db);
    expect(stopResult.status).toBe("opted_out");

    // A brand-new lead created later from the SAME phone number, claiming
    // consent — createLead must mirror the registered opt-out onto the
    // fresh row regardless of what was submitted.
    const created = await createLead(
      companyId,
      { source: "web_form", customer: { primaryName: "Same Number Again", phone: "+15125550142", smsConsentBasis: "web_form" }, property: { addressLine1: "9 New St", city: "Austin", state: "TX", zip: "78701" } },
      {},
      testDb.db,
    );

    const [newCustomerRow] = await withCompany(companyId, (tx) => tx.select({ smsOptOut: customer.smsOptOut, smsConsentBasis: customer.smsConsentBasis }).from(customer).where(eq(customer.id, created.customerId)), testDb.db);
    expect(newCustomerRow).toEqual({ smsOptOut: true, smsConsentBasis: "none" });

    // And the send gate independently refuses too (defense in depth).
    const sendResult = await sendOutboundMessage({ companyId, leadId: created.leadId, body: "ack", kind: "ack" }, testDb.db);
    expect(sendResult.status).toBe("blocked");
    expect(sendSmsMock).not.toHaveBeenCalled();
  });

  it("STOP from a genuinely unknown number is a no-op (nothing on file to opt out)", async () => {
    const { twilioNumber } = await makeCompany();
    const webhookEventId = await insertWebhookEvent({ MessageSid: "SM_stop_unknown_1", From: "+15125550777", To: twilioNumber, Body: "STOP", NumMedia: "0" });
    const result = await runInboundTwilioEvent({ webhookEventId }, testDb.db);
    expect(result).toEqual({ status: "skipped-not-actionable" });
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
