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
  const secret = "dropbox-sign-webhook-secret";
  const rawBody = JSON.stringify({ event: { event_type: "signature_request_signed" } });

  it("accepts a validly computed HMAC-SHA256 hex signature", () => {
    const signature = createHmac("sha256", secret).update(rawBody, "utf8").digest("hex");
    expect(verifySignSignature({ rawBody, signature, secret })).toBe(true);
  });

  it("rejects a tampered body", () => {
    const signature = createHmac("sha256", secret).update(rawBody, "utf8").digest("hex");
    expect(verifySignSignature({ rawBody: rawBody + "x", signature, secret })).toBe(false);
  });

  it("rejects the wrong secret", () => {
    const signature = createHmac("sha256", "other-secret").update(rawBody, "utf8").digest("hex");
    expect(verifySignSignature({ rawBody, signature, secret })).toBe(false);
  });

  it("rejects a missing signature", () => {
    expect(verifySignSignature({ rawBody, signature: null, secret })).toBe(false);
  });
});
