import { createHmac } from "node:crypto";
import { describe, expect, it } from "vitest";
import { verifySignSignature, verifyStripeSignature, verifyTwilioSignature } from "./webhook-verify";

describe("verifyStripeSignature", () => {
  const secret = "whsec_test_123";
  const rawBody = JSON.stringify({ id: "evt_1", type: "payment_intent.succeeded" });

  function sign(timestamp: number, body = rawBody, key = secret): string {
    return createHmac("sha256", key).update(`${timestamp}.${body}`).digest("hex");
  }

  it("accepts a validly computed signature within the tolerance window", () => {
    const now = 1_700_000_000_000;
    const timestamp = Math.floor(now / 1000);
    const header = `t=${timestamp},v1=${sign(timestamp)}`;
    expect(
      verifyStripeSignature({ rawBody, header, secret, now: () => now }),
    ).toBe(true);
  });

  it("accepts when any v1 signature matches (secret rotation)", () => {
    const now = 1_700_000_000_000;
    const timestamp = Math.floor(now / 1000);
    const header = `t=${timestamp},v1=deadbeef,v1=${sign(timestamp)}`;
    expect(verifyStripeSignature({ rawBody, header, secret, now: () => now })).toBe(true);
  });

  it("rejects a tampered body", () => {
    const now = 1_700_000_000_000;
    const timestamp = Math.floor(now / 1000);
    const header = `t=${timestamp},v1=${sign(timestamp)}`;
    expect(
      verifyStripeSignature({ rawBody: rawBody + "tampered", header, secret, now: () => now }),
    ).toBe(false);
  });

  it("rejects a signature computed with the wrong secret", () => {
    const now = 1_700_000_000_000;
    const timestamp = Math.floor(now / 1000);
    const header = `t=${timestamp},v1=${sign(timestamp, rawBody, "wrong_secret")}`;
    expect(verifyStripeSignature({ rawBody, header, secret, now: () => now })).toBe(false);
  });

  it("rejects a timestamp outside the tolerance window (replay protection)", () => {
    const now = 1_700_000_000_000;
    const staleTimestamp = Math.floor(now / 1000) - 1000; // 1000s old, default tolerance is 300s
    const header = `t=${staleTimestamp},v1=${sign(staleTimestamp)}`;
    expect(verifyStripeSignature({ rawBody, header, secret, now: () => now })).toBe(false);
  });

  it("rejects a missing header", () => {
    expect(verifyStripeSignature({ rawBody, header: null, secret })).toBe(false);
  });

  it("rejects a malformed header", () => {
    expect(verifyStripeSignature({ rawBody, header: "not-a-valid-header", secret })).toBe(false);
  });
});

describe("verifyTwilioSignature", () => {
  it("matches Twilio's own published worked example", () => {
    // https://www.twilio.com/docs/usage/security#validating-requests (the
    // long-standing canonical example every Twilio SDK's test suite uses).
    const url = "https://mycompany.com/myapp.php?foo=1&bar=2";
    const params = new URLSearchParams({
      CallSid: "CA1234567890ABCDE",
      Caller: "+14158675309",
      Digits: "1234",
      From: "+14158675309",
      To: "+18005551212",
    });
    const authToken = "12345";
    const expected = "RSOYDt4T1cUTdK1PDd93/VVr8B8=";

    expect(
      verifyTwilioSignature({ url, rawBody: params.toString(), signature: expected, authToken }),
    ).toBe(true);
  });

  it("accepts a self-computed signature and rejects a tampered one", () => {
    const url = "https://app.construction-os.test/api/webhooks/twilio";
    const authToken = "test-auth-token";
    const body = new URLSearchParams({
      MessageSid: "SM123",
      From: "+15551234567",
      To: "+15557654321",
      Body: "STOP",
    });
    const sortedData = [...body.entries()]
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .reduce((acc, [k, v]) => acc + k + v, url);
    const validSignature = createHmac("sha1", authToken).update(sortedData, "utf8").digest("base64");

    expect(
      verifyTwilioSignature({ url, rawBody: body.toString(), signature: validSignature, authToken }),
    ).toBe(true);

    expect(
      verifyTwilioSignature({
        url,
        rawBody: body.toString() + "&extra=1",
        signature: validSignature,
        authToken,
      }),
    ).toBe(false);
  });

  it("rejects a missing signature", () => {
    expect(
      verifyTwilioSignature({ url: "https://x.test", rawBody: "", signature: null, authToken: "t" }),
    ).toBe(false);
  });
});

describe("verifySignSignature", () => {
  // Dropbox Sign's real scheme (T085 — see the function's own docstring for
  // the scheme source): event_hash = HMAC-SHA256(api_key, event_time +
  // event_type), carried inside the payload — there is no signature header.
  // Full fixture-shaped contract coverage (signed/declined payloads, the
  // intake module's dedupe behavior) lives in src/integrations/
  // sign.contract.test.ts; this block is the narrow unit-level proof of the
  // verifier itself.
  const apiKey = "dropbox-sign-api-key";
  const eventTime = "1700000000";
  const eventType = "signature_request_signed";

  function sign(time = eventTime, type = eventType, key = apiKey): string {
    return createHmac("sha256", key).update(time + type, "utf8").digest("hex");
  }

  it("accepts a validly computed event_hash", () => {
    const eventHash = sign();
    expect(verifySignSignature({ eventHash, eventTime, eventType, apiKey })).toBe(true);
  });

  it("rejects a tampered event_time", () => {
    const eventHash = sign();
    expect(verifySignSignature({ eventHash, eventTime: "1700000001", eventType, apiKey })).toBe(false);
  });

  it("rejects a tampered event_type", () => {
    const eventHash = sign();
    expect(verifySignSignature({ eventHash, eventTime, eventType: "signature_request_declined", apiKey })).toBe(
      false,
    );
  });

  it("rejects the wrong api key", () => {
    const eventHash = sign(eventTime, eventType, "other-api-key");
    expect(verifySignSignature({ eventHash, eventTime, eventType, apiKey })).toBe(false);
  });

  it("rejects a missing event_hash/event_time/event_type", () => {
    expect(verifySignSignature({ eventHash: null, eventTime, eventType, apiKey })).toBe(false);
    expect(verifySignSignature({ eventHash: sign(), eventTime: null, eventType, apiKey })).toBe(false);
    expect(verifySignSignature({ eventHash: sign(), eventTime, eventType: null, apiKey })).toBe(false);
  });
});
