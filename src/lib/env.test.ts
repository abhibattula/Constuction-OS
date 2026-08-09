import { describe, expect, it } from "vitest";
import { envSchema, hasIntegration, parseEnv } from "./env";

describe("envSchema", () => {
  it("parses an empty environment (app boots with zero secrets)", () => {
    const result = envSchema.safeParse({});
    expect(result.success).toBe(true);
  });

  it("leaves SIGN_VERIFICATION_MODE undefined when absent (polish audit C3: only an EXPLICIT value can opt a production deploy into stub-mode signatures — a default would defeat the fail-closed gate in src/modules/contract/otp.ts)", () => {
    const parsed = parseEnv({});
    expect(parsed.SIGN_VERIFICATION_MODE).toBeUndefined();
  });

  it("leaves all external-service variables optional/undefined when absent", () => {
    const parsed = parseEnv({});
    expect(parsed.DATABASE_URL).toBeUndefined();
    expect(parsed.CLERK_SECRET_KEY).toBeUndefined();
    expect(parsed.STRIPE_SECRET_KEY).toBeUndefined();
    expect(parsed.ANTHROPIC_API_KEY).toBeUndefined();
  });

  it("rejects an invalid SIGN_VERIFICATION_MODE value", () => {
    const result = envSchema.safeParse({ SIGN_VERIFICATION_MODE: "live-ish" });
    expect(result.success).toBe(false);
  });

  it("accepts the company-column vocabulary: stub / otp_sms / otp_email", () => {
    expect(parseEnv({ SIGN_VERIFICATION_MODE: "stub" }).SIGN_VERIFICATION_MODE).toBe("stub");
    expect(parseEnv({ SIGN_VERIFICATION_MODE: "otp_sms" }).SIGN_VERIFICATION_MODE).toBe("otp_sms");
    expect(parseEnv({ SIGN_VERIFICATION_MODE: "otp_email" }).SIGN_VERIFICATION_MODE).toBe("otp_email");
  });
});

describe("hasIntegration", () => {
  it("is false for every integration when no vars are present", () => {
    const empty = parseEnv({});
    expect(hasIntegration("database", empty)).toBe(false);
    expect(hasIntegration("clerk", empty)).toBe(false);
    expect(hasIntegration("stripe", empty)).toBe(false);
    expect(hasIntegration("stripeConnect", empty)).toBe(false);
    expect(hasIntegration("twilio", empty)).toBe(false);
    expect(hasIntegration("dropboxSign", empty)).toBe(false);
    expect(hasIntegration("anthropic", empty)).toBe(false);
    expect(hasIntegration("r2", empty)).toBe(false);
    expect(hasIntegration("googleMaps", empty)).toBe(false);
    expect(hasIntegration("resend", empty)).toBe(false);
    expect(hasIntegration("inngest", empty)).toBe(false);
    expect(hasIntegration("sentry", empty)).toBe(false);
    expect(hasIntegration("posthog", empty)).toBe(false);
  });

  it("is true for database once DATABASE_URL is present", () => {
    const withDb = parseEnv({ DATABASE_URL: "postgres://user:pass@host:5432/db" });
    expect(hasIntegration("database", withDb)).toBe(true);
  });

  it("is true for clerk only once both required keys are present", () => {
    const partial = parseEnv({ CLERK_PUBLISHABLE_KEY: "pk_test_x" });
    expect(hasIntegration("clerk", partial)).toBe(false);

    const complete = parseEnv({
      CLERK_PUBLISHABLE_KEY: "pk_test_x",
      CLERK_SECRET_KEY: "sk_test_x",
    });
    expect(hasIntegration("clerk", complete)).toBe(true);
  });

  it("is true for stripe once secret key and webhook secret are present", () => {
    const complete = parseEnv({
      STRIPE_SECRET_KEY: "sk_test_x",
      STRIPE_WEBHOOK_SECRET: "whsec_x",
    });
    expect(hasIntegration("stripe", complete)).toBe(true);
  });

  it("is true for anthropic once the API key is present", () => {
    const complete = parseEnv({ ANTHROPIC_API_KEY: "sk-ant-x" });
    expect(hasIntegration("anthropic", complete)).toBe(true);
  });

  it("is true for resend once RESEND_API_KEY is present", () => {
    const complete = parseEnv({ RESEND_API_KEY: "re_x" });
    expect(hasIntegration("resend", complete)).toBe(true);
  });

  it("is true for sentry once SENTRY_DSN is present", () => {
    const complete = parseEnv({ SENTRY_DSN: "https://key@o0.ingest.sentry.io/0" });
    expect(hasIntegration("sentry", complete)).toBe(true);
  });

  it("is true for posthog once POSTHOG_API_KEY is present, and POSTHOG_HOST defaults", () => {
    const complete = parseEnv({ POSTHOG_API_KEY: "phc_x" });
    expect(hasIntegration("posthog", complete)).toBe(true);
    expect(complete.POSTHOG_HOST).toBe("https://us.i.posthog.com");
  });

  it("defaults to checking the process-wide env singleton", () => {
    // The test process itself has no integration vars configured, so every
    // integration should read as absent via the default parameter.
    expect(hasIntegration("stripe")).toBe(false);
  });
});
