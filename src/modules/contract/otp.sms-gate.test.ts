/**
 * The signing OTP text: which sender it goes out under, and the one consent
 * check it is not exempt from.
 *
 * Two defects, both found by the documentation truth audit, both live on the
 * legally binding signing path:
 *
 *   1. `sendOtpSms` consulted NOTHING before sending — not the opt-out
 *      registry, not `customer.sms_opt_out`, not consent basis, not quiet
 *      hours. Consent basis and quiet hours are defensible exemptions for a
 *      one-time code the homeowner asked for by pressing "Sign this
 *      proposal". A STOP is not: carriers require it to be honoured for the
 *      sending number regardless of message class.
 *   2. The two outbound SMS paths used DIFFERENT senders. `sendSms` posted
 *      `From: <company number>` and no `MessagingServiceSid`; this one posted
 *      `MessagingServiceSid` and no `From`. So lead traffic did not travel
 *      under the Messaging Service whose Advanced Opt-Out configuration
 *      docs/ops/10dlc.md's whole STOP/HELP argument rests on, and a
 *      homeowner's verification code arrived from a number that was not their
 *      contractor's.
 *
 * `@/lib/env` is mocked so Twilio reads as configured (the rest of the OTP
 * suite runs zero-env, where every send is a no-op) and `fetch` is stubbed, so
 * these assert what does and does not reach the wire. Same construction
 * otp.stub-guard.test.ts uses, on the same real pglite Postgres.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const { mockEnv, fetchMock } = vi.hoisted(() => ({
  mockEnv: {
    APP_SECRET: "otp-sms-gate-test-secret" as string | undefined,
    NODE_ENV: "test" as string | undefined,
    SIGN_VERIFICATION_MODE: undefined as string | undefined,
    TWILIO_ACCOUNT_SID: "AC_otp_gate" as string | undefined,
    TWILIO_AUTH_TOKEN: "auth_otp_gate" as string | undefined,
    TWILIO_MESSAGING_SERVICE_SID: "MG_otp_gate" as string | undefined,
    RESEND_API_KEY: undefined as string | undefined,
  },
  fetchMock: vi.fn(),
}));

vi.mock("@/lib/env", () => ({
  env: mockEnv,
  hasIntegration: (name: string) =>
    name === "twilio"
      ? Boolean(mockEnv.TWILIO_ACCOUNT_SID && mockEnv.TWILIO_AUTH_TOKEN && mockEnv.TWILIO_MESSAGING_SERVICE_SID)
      : false,
}));
vi.stubGlobal("fetch", fetchMock);

import { eq } from "drizzle-orm";
import { company } from "@/db/schema/company";
import { customer } from "@/db/schema/customer";
import { estimate } from "@/db/schema/estimate";
import { otpChallenge } from "@/db/schema/otp";
import { property } from "@/db/schema/property";
import { proposal, proposalEvent } from "@/db/schema/proposal";
import { appUser } from "@/db/schema/user";
import { withCompany, withoutTenant } from "@/db/tenancy";
import { recordPhoneOptOut } from "@/modules/crm/optout";
import { createTestDb, type TestDb } from "@/test/db";
import { requestOtp } from "./otp";

let testDb: TestDb;
let seq = 0;

interface Fixture {
  companyId: string;
  proposalId: string;
  shareToken: string;
}

/** An `otp_sms` company with an option-selected proposal, its customer carrying `phone`. */
async function makeFixture(phone: string | null, senderNumber: string | null = "+1512555010" + (seq % 10)): Promise<Fixture> {
  const n = seq++;
  const companyId = await withoutTenant(async (tx) => {
    const [row] = await tx
      .insert(company)
      .values({
        name: `Otp Gate Co ${n}`,
        slug: `otp-gate-co-${n}`,
        signVerificationMode: "otp_sms",
        twilioNumber: senderNumber,
      })
      .returning({ id: company.id });
    return row!.id;
  }, testDb.db);

  const { proposalId, shareToken } = await withCompany(
    companyId,
    async (tx) => {
      const [owner] = await tx
        .insert(appUser)
        .values({ companyId, email: `owner${n}@otp-gate.test`, name: "Owner", role: "owner_office" })
        .returning({ id: appUser.id });
      const [cust] = await tx
        .insert(customer)
        .values({ companyId, primaryName: "Homer Owner", phone })
        .returning({ id: customer.id });
      const [prop] = await tx
        .insert(property)
        .values({ companyId, customerId: cust!.id, addressLine1: "1 Gate Ln", city: "Testville", state: "TX", zip: "78700" })
        .returning({ id: property.id });
      const [est] = await tx
        .insert(estimate)
        .values({ companyId, propertyId: prop!.id, createdBy: owner!.id, jobType: "replacement", revision: 1, status: "approved", taxRateBps: 0 })
        .returning({ id: estimate.id });
      const token = `otp-gate-token-${n}-${Math.random().toString(36).slice(2)}`;
      const [prop2] = await tx
        .insert(proposal)
        .values({
          companyId,
          estimateId: est!.id,
          version: 1,
          status: "option_selected",
          shareToken: token,
          termsSnapshot: "Terms.",
          paymentSchedule: [],
        })
        .returning({ id: proposal.id });
      return { proposalId: prop2!.id, shareToken: token };
    },
    testDb.db,
  );

  return { companyId, proposalId, shareToken };
}

async function requestedEventMetadata(fixture: Fixture): Promise<unknown[]> {
  const rows = await withoutTenant(
    (tx) =>
      tx
        .select({ type: proposalEvent.type, metadata: proposalEvent.metadata })
        .from(proposalEvent)
        .where(eq(proposalEvent.proposalId, fixture.proposalId)),
    testDb.db,
  );
  return rows.filter((r) => r.type === "otp_requested").map((r) => r.metadata);
}

async function challengeCount(fixture: Fixture): Promise<number> {
  const rows = await withoutTenant(
    (tx) => tx.select({ id: otpChallenge.id }).from(otpChallenge).where(eq(otpChallenge.proposalId, fixture.proposalId)),
    testDb.db,
  );
  return rows.length;
}

beforeAll(async () => {
  testDb = await createTestDb();
}, 60_000);

afterAll(async () => {
  await testDb.close();
});

beforeEach(() => {
  vi.clearAllMocks();
  fetchMock.mockResolvedValue({ ok: true, json: async () => ({ sid: "SM_otp_gate", status: "queued" }) });
});

describe("the signing OTP text — sender", () => {
  it("sends with the company's own number AND the messaging service, like every other outbound path", async () => {
    const fixture = await makeFixture("+15125550100", "+15125559001");

    const result = await requestOtp(fixture.shareToken, testDb.db);

    expect(result).toEqual({ mode: "otp_sms", deliveryUnavailable: false });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    const body = new URLSearchParams(init.body as string);
    expect(body.get("To")).toBe("+15125550100");
    // Was absent entirely: the code used to arrive from whichever number the
    // Messaging Service picked, not the contractor's.
    expect(body.get("From")).toBe("+15125559001");
    // Was the ONLY sender parameter here, and absent from the lead path.
    expect(body.get("MessagingServiceSid")).toBe("MG_otp_gate");
    expect(body.get("Body")).toMatch(/verification code is \d{6}/);
  });

  it("declines to send at all when the company has no sender number of its own", async () => {
    const fixture = await makeFixture("+15125550100", null);

    const result = await requestOtp(fixture.shareToken, testDb.db);

    expect(result).toEqual({ mode: "otp_sms", deliveryUnavailable: true });
    expect(fetchMock).not.toHaveBeenCalled();
    // The challenge still exists, so a code read out by the contractor works.
    expect(await challengeCount(fixture)).toBe(1);
  });
});

describe("the signing OTP text — STOP", () => {
  it("never texts a number that replied STOP, and records that it was the reason", async () => {
    const fixture = await makeFixture("+15125550100", "+15125559002");
    await withCompany(fixture.companyId, (tx) => recordPhoneOptOut(tx, fixture.companyId, "5125550100", "stop"), testDb.db);

    const result = await requestOtp(fixture.shareToken, testDb.db);

    expect(fetchMock).not.toHaveBeenCalled();
    expect(result).toEqual({ mode: "otp_sms", deliveryUnavailable: true });
    expect(await requestedEventMetadata(fixture)).toEqual([
      { mode: "otp_sms", delivered: false, suppressed: "opt_out" },
    ]);
  });

  it("still mints the challenge, so a suppressed homeowner can still be given a code and sign", async () => {
    const fixture = await makeFixture("+15125550100", "+15125559003");
    await withCompany(fixture.companyId, (tx) => recordPhoneOptOut(tx, fixture.companyId, "5125550100", "stop"), testDb.db);

    await requestOtp(fixture.shareToken, testDb.db);

    expect(await challengeCount(fixture)).toBe(1);
  });

  it("refuses a number it cannot normalize, because it cannot check one against the registry", async () => {
    // Passes the schema's `min(7)` CHARACTER check and normalizes to null —
    // the exact shape that used to walk straight past every registry gate.
    const fixture = await makeFixture("12-34-5", "+15125559004");

    const result = await requestOtp(fixture.shareToken, testDb.db);

    expect(fetchMock).not.toHaveBeenCalled();
    expect(result).toEqual({ mode: "otp_sms", deliveryUnavailable: true });
    expect(await requestedEventMetadata(fixture)).toEqual([
      { mode: "otp_sms", delivered: false, suppressed: "unverifiable_number" },
    ]);
  });

  it("sends normally for a number that never opted out", async () => {
    const fixture = await makeFixture("+15125550111", "+15125559005");
    // A DIFFERENT number's opt-out must not suppress this one.
    await withCompany(fixture.companyId, (tx) => recordPhoneOptOut(tx, fixture.companyId, "5125550999", "stop"), testDb.db);

    const result = await requestOtp(fixture.shareToken, testDb.db);

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(result).toEqual({ mode: "otp_sms", deliveryUnavailable: false });
    expect(await requestedEventMetadata(fixture)).toEqual([{ mode: "otp_sms", delivered: true }]);
  });

  it("scopes the registry check to the company — another tenant's STOP is not this tenant's", async () => {
    const other = await makeFixture("+15125550100", "+15125559006");
    const fixture = await makeFixture("+15125550100", "+15125559007");
    await withCompany(other.companyId, (tx) => recordPhoneOptOut(tx, other.companyId, "5125550100", "stop"), testDb.db);

    const result = await requestOtp(fixture.shareToken, testDb.db);

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(result).toEqual({ mode: "otp_sms", deliveryUnavailable: false });
  });
});
