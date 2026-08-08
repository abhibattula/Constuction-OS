import { beforeEach, describe, expect, it, vi } from "vitest";

// Hoisted mock state/spies — `vi.mock` factories below are hoisted above
// imports by Vitest, so anything they close over must come from `vi.hoisted`.
// `mockEnv`/`mockHasIntegration` are stable references reused across every
// dynamic re-import of "./observability" in this file (see `freshModule()`
// below), which is what lets tests toggle "keys present" vs "keys absent"
// between cases just by mutating `mockEnv`.
const {
  sentryInit,
  sentryCaptureException,
  postHogConstructor,
  postHogCapture,
  postHogShutdown,
  mockEnv,
  mockHasIntegration,
} = vi.hoisted(() => {
  const env = {
    SENTRY_DSN: undefined as string | undefined,
    POSTHOG_API_KEY: undefined as string | undefined,
    POSTHOG_HOST: "https://us.i.posthog.com",
  };
  const hasIntegration = vi.fn((name: string) => {
    if (name === "sentry") return Boolean(env.SENTRY_DSN);
    if (name === "posthog") return Boolean(env.POSTHOG_API_KEY);
    return false;
  });
  return {
    sentryInit: vi.fn(),
    sentryCaptureException: vi.fn(),
    postHogConstructor: vi.fn(),
    postHogCapture: vi.fn(),
    postHogShutdown: vi.fn().mockResolvedValue(undefined),
    mockEnv: env,
    mockHasIntegration: hasIntegration,
  };
});

// Real Sentry.init()/PostHog client construction would start background
// timers and (for Sentry) touch global state — mock both SDKs entirely so
// tests exercise only observability.ts's own init/no-op logic.
vi.mock("@sentry/nextjs", () => ({
  init: sentryInit,
  captureException: sentryCaptureException,
}));

vi.mock("posthog-node", () => ({
  PostHog: vi.fn().mockImplementation(function (this: unknown, apiKey: string, options: unknown) {
    postHogConstructor(apiKey, options);
    return { capture: postHogCapture, shutdown: postHogShutdown };
  }),
}));

// Replace src/lib/env.ts with a minimal mock so tests can flip
// SENTRY_DSN/POSTHOG_API_KEY on and off without touching real process.env.
vi.mock("./env", () => ({
  env: mockEnv,
  hasIntegration: mockHasIntegration,
}));

/**
 * observability.ts keeps module-level init state (`sentryInitialized`,
 * `posthogClient`). Reset the module registry and re-import fresh for every
 * test so each test starts from a clean, uninitialized module — this is
 * what lets "ensureInit idempotence" (multiple calls within one test) and
 * "lazy init with no explicit initObservability() call" both be tested
 * deterministically, independent of test execution order.
 */
async function freshModule() {
  vi.resetModules();
  return import("./observability");
}

beforeEach(() => {
  vi.clearAllMocks();
  mockEnv.SENTRY_DSN = undefined;
  mockEnv.POSTHOG_API_KEY = undefined;
  mockEnv.POSTHOG_HOST = "https://us.i.posthog.com";
});

describe("observability no-op mode (zero env vars)", () => {
  it("initObservability does not throw and initializes neither client", async () => {
    const { initObservability } = await freshModule();

    expect(() => initObservability()).not.toThrow();
    expect(sentryInit).not.toHaveBeenCalled();
    expect(postHogConstructor).not.toHaveBeenCalled();
  });

  it("captureError does not throw and does not call Sentry", async () => {
    const { captureError } = await freshModule();

    expect(() => captureError(new Error("boom"))).not.toThrow();
    expect(() => captureError(new Error("boom"), { orderId: "abc123" })).not.toThrow();
    expect(sentryCaptureException).not.toHaveBeenCalled();
  });

  it("track does not throw and does not call PostHog", async () => {
    const { track } = await freshModule();

    expect(() => track("sc001_property_created")).not.toThrow();
    expect(() => track("sc001_property_created", { leadId: "lead_1" })).not.toThrow();
    expect(postHogCapture).not.toHaveBeenCalled();
  });

  it("trackFunnelEvent does not throw for any named funnel/step", async () => {
    const { trackFunnelEvent } = await freshModule();

    expect(() => trackFunnelEvent("sc001_address_to_proposal", "start")).not.toThrow();
    expect(() => trackFunnelEvent("sc003_homeowner_completion", "finish")).not.toThrow();
    expect(() => trackFunnelEvent("sc008_payment_dead_end", "start")).not.toThrow();
  });

  it("shutdownObservability resolves without throwing", async () => {
    const { shutdownObservability } = await freshModule();

    await expect(shutdownObservability()).resolves.toBeUndefined();
    expect(postHogShutdown).not.toHaveBeenCalled();
  });
});

describe("lazy init when keys are present (mocked env)", () => {
  it("track() initializes PostHog itself and captures the event, with no explicit initObservability() call", async () => {
    mockEnv.POSTHOG_API_KEY = "phc_test_123";
    const { track } = await freshModule();

    track("sc001_property_created", { leadId: "lead_1" });

    expect(postHogConstructor).toHaveBeenCalledTimes(1);
    expect(postHogConstructor).toHaveBeenCalledWith("phc_test_123", {
      host: "https://us.i.posthog.com",
    });
    expect(postHogCapture).toHaveBeenCalledTimes(1);
    expect(postHogCapture).toHaveBeenCalledWith({
      distinctId: "system",
      event: "sc001_property_created",
      properties: { leadId: "lead_1" },
    });
  });

  it("captureError() initializes Sentry itself and reports the error, with no explicit initObservability() call", async () => {
    mockEnv.SENTRY_DSN = "https://key@o0.ingest.sentry.io/1";
    const { captureError } = await freshModule();

    const error = new Error("boom");
    captureError(error, { orderId: "abc123" });

    expect(sentryInit).toHaveBeenCalledTimes(1);
    expect(sentryInit).toHaveBeenCalledWith({
      dsn: "https://key@o0.ingest.sentry.io/1",
      tracesSampleRate: 1.0,
    });
    expect(sentryCaptureException).toHaveBeenCalledTimes(1);
    expect(sentryCaptureException).toHaveBeenCalledWith(error, { extra: { orderId: "abc123" } });
  });

  it("initializes each provider at most once across many calls (ensureInit idempotence)", async () => {
    mockEnv.SENTRY_DSN = "https://key@o0.ingest.sentry.io/1";
    mockEnv.POSTHOG_API_KEY = "phc_test_123";
    const { initObservability, captureError, track } = await freshModule();

    initObservability();
    initObservability();
    captureError(new Error("first"));
    track("sc001_property_created");
    track("sc001_proposal_approved");
    captureError(new Error("second"));

    expect(sentryInit).toHaveBeenCalledTimes(1);
    expect(postHogConstructor).toHaveBeenCalledTimes(1);
    // ...but every call still goes through to the (already-initialized) client.
    expect(sentryCaptureException).toHaveBeenCalledTimes(2);
    expect(postHogCapture).toHaveBeenCalledTimes(2);
  });

  it("shutdownObservability flushes an initialized PostHog client", async () => {
    mockEnv.POSTHOG_API_KEY = "phc_test_123";
    const { track, shutdownObservability } = await freshModule();

    track("sc001_property_created");
    await shutdownObservability();

    expect(postHogShutdown).toHaveBeenCalledTimes(1);
  });
});

describe("FUNNEL_EVENTS", () => {
  it("defines start/finish event names for sc001_address_to_proposal", async () => {
    const { FUNNEL_EVENTS } = await freshModule();

    expect(FUNNEL_EVENTS.sc001_address_to_proposal).toEqual({
      start: "sc001_property_created",
      finish: "sc001_proposal_approved",
    });
  });

  it("defines start/finish event names for sc003_homeowner_completion", async () => {
    const { FUNNEL_EVENTS } = await freshModule();

    expect(FUNNEL_EVENTS.sc003_homeowner_completion).toEqual({
      start: "sc003_share_viewed",
      finish: "sc003_deposit_succeeded",
    });
  });

  it("defines start/finish event names for sc008_payment_dead_end", async () => {
    const { FUNNEL_EVENTS } = await freshModule();

    expect(FUNNEL_EVENTS.sc008_payment_dead_end).toEqual({
      start: "sc008_payment_failed",
      finish: "sc008_payment_no_retry_7d",
    });
  });

  it("gives every funnel a unique start event name and a unique finish event name", async () => {
    const { FUNNEL_EVENTS } = await freshModule();

    const starts = Object.values(FUNNEL_EVENTS).map((f) => f.start);
    const finishes = Object.values(FUNNEL_EVENTS).map((f) => f.finish);
    expect(new Set(starts).size).toBe(starts.length);
    expect(new Set(finishes).size).toBe(finishes.length);
  });
});
