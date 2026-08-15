/**
 * Twilio REST wrapper unit tests (T060): configured-gate, request shape,
 * error surfacing, and the STOP-keyword matcher — all fetch-mocked, zero
 * env vars (mirrors src/integrations/stripe.test.ts's conventions).
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const { mockEnv, fetchMock } = vi.hoisted(() => ({
  mockEnv: { TWILIO_ACCOUNT_SID: undefined as string | undefined, TWILIO_AUTH_TOKEN: undefined as string | undefined, TWILIO_MESSAGING_SERVICE_SID: undefined as string | undefined },
  fetchMock: vi.fn(),
}));
vi.mock("@/lib/env", async () => {
  const actual = await vi.importActual<typeof import("@/lib/env")>("@/lib/env");
  return {
    ...actual,
    env: mockEnv,
    hasIntegration: (name: string, source = mockEnv) =>
      name === "twilio" ? Boolean(source.TWILIO_ACCOUNT_SID && source.TWILIO_AUTH_TOKEN && source.TWILIO_MESSAGING_SERVICE_SID) : actual.hasIntegration(name as never),
  };
});
vi.stubGlobal("fetch", fetchMock);

import { isStopKeyword, sendSms, TwilioUnavailableError } from "./twilio";

beforeEach(() => {
  vi.clearAllMocks();
  mockEnv.TWILIO_ACCOUNT_SID = undefined;
  mockEnv.TWILIO_AUTH_TOKEN = undefined;
  mockEnv.TWILIO_MESSAGING_SERVICE_SID = undefined;
});

describe("sendSms", () => {
  it("throws TwilioUnavailableError when unconfigured", async () => {
    await expect(sendSms({ to: "+15125551111", from: "+15125552222", body: "hi" })).rejects.toBeInstanceOf(TwilioUnavailableError);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("names every variable hasIntegration('twilio') requires — an operator debugging a silent no-send is not sent to the wrong two", async () => {
    // The message used to list only ACCOUNT_SID/AUTH_TOKEN, so a deploy that
    // had set both and forgotten MESSAGING_SERVICE_SID sent nothing and said
    // to go check the two variables that were already there.
    mockEnv.TWILIO_ACCOUNT_SID = "AC_test";
    mockEnv.TWILIO_AUTH_TOKEN = "auth_test";
    // MESSAGING_SERVICE_SID deliberately still unset — the real-world case.

    const error = await sendSms({ to: "+15125551111", from: "+15125552222", body: "hi" }).catch((e: unknown) => e);

    expect(error).toBeInstanceOf(TwilioUnavailableError);
    for (const variable of ["TWILIO_ACCOUNT_SID", "TWILIO_AUTH_TOKEN", "TWILIO_MESSAGING_SERVICE_SID"]) {
      expect((error as Error).message).toContain(variable);
    }
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("POSTs to the Messages endpoint with To/From/MessagingServiceSid/Body and Basic auth, returning sid/status", async () => {
    mockEnv.TWILIO_ACCOUNT_SID = "AC_test";
    mockEnv.TWILIO_AUTH_TOKEN = "auth_test";
    mockEnv.TWILIO_MESSAGING_SERVICE_SID = "MG_test";
    fetchMock.mockResolvedValue({ ok: true, json: async () => ({ sid: "SM123", status: "queued" }) });

    const result = await sendSms({ to: "+15125551111", from: "+15125552222", body: "Hi there" });

    expect(result).toEqual({ sid: "SM123", status: "queued" });
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe("https://api.twilio.com/2010-04-01/Accounts/AC_test/Messages.json");
    expect(init.method).toBe("POST");
    expect((init.headers as Record<string, string>).Authorization).toBe(`Basic ${Buffer.from("AC_test:auth_test").toString("base64")}`);
    const body = new URLSearchParams(init.body as string);
    expect(body.get("To")).toBe("+15125551111");
    expect(body.get("From")).toBe("+15125552222");
    expect(body.get("Body")).toBe("Hi there");
    // BOTH sender parameters. `From` keeps the per-company sender that
    // inbound routing and STOP depend on; `MessagingServiceSid` is what puts
    // this traffic under the Messaging Service whose Advanced Opt-Out config
    // answers STOP and HELP at the carrier level, and under the campaign it
    // is registered to. Lead traffic used to travel with neither the service
    // nor its opt-out handling, while the signing OTP used the service and no
    // `From` — two paths, two senders. See docs/ops/10dlc.md.
    expect(body.get("MessagingServiceSid")).toBe("MG_test");
  });

  it("includes MediaUrl params for MMS", async () => {
    mockEnv.TWILIO_ACCOUNT_SID = "AC_test";
    mockEnv.TWILIO_AUTH_TOKEN = "auth_test";
    mockEnv.TWILIO_MESSAGING_SERVICE_SID = "MG_test";
    fetchMock.mockResolvedValue({ ok: true, json: async () => ({ sid: "SM124", status: "queued" }) });

    await sendSms({ to: "+15125551111", from: "+15125552222", body: "photo", mediaUrls: ["https://example.com/a.jpg", "https://example.com/b.jpg"] });

    const [, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    const body = new URLSearchParams(init.body as string);
    expect(body.getAll("MediaUrl")).toEqual(["https://example.com/a.jpg", "https://example.com/b.jpg"]);
  });

  it("throws with Twilio's error message on a non-2xx response", async () => {
    mockEnv.TWILIO_ACCOUNT_SID = "AC_test";
    mockEnv.TWILIO_AUTH_TOKEN = "auth_test";
    mockEnv.TWILIO_MESSAGING_SERVICE_SID = "MG_test";
    fetchMock.mockResolvedValue({ ok: false, status: 400, json: async () => ({ message: "The 'To' number is not a valid phone number." }) });

    await expect(sendSms({ to: "bad", from: "+15125552222", body: "hi" })).rejects.toThrow(/not a valid phone number/);
  });
});

describe("isStopKeyword", () => {
  it("matches carrier-mandated keywords case-insensitively, trimmed", () => {
    expect(isStopKeyword("STOP")).toBe(true);
    expect(isStopKeyword("stop")).toBe(true);
    expect(isStopKeyword("  Stop  ")).toBe(true);
    expect(isStopKeyword("STOPALL")).toBe(true);
    expect(isStopKeyword("UNSUBSCRIBE")).toBe(true);
    expect(isStopKeyword("CANCEL")).toBe(true);
    expect(isStopKeyword("END")).toBe(true);
    expect(isStopKeyword("QUIT")).toBe(true);
  });

  it("does not match a message that merely contains the word, or an unrelated message", () => {
    expect(isStopKeyword("please STOP calling me at night")).toBe(false);
    expect(isStopKeyword("Yes, that works for me")).toBe(false);
    expect(isStopKeyword(null)).toBe(false);
    expect(isStopKeyword(undefined)).toBe(false);
    expect(isStopKeyword("")).toBe(false);
  });
});
