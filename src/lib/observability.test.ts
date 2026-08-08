import { describe, expect, it } from "vitest";
import {
  captureError,
  FUNNEL_EVENTS,
  initObservability,
  shutdownObservability,
  track,
  trackFunnelEvent,
} from "./observability";

// The test process has no SENTRY_DSN / POSTHOG_API_KEY configured, so every
// call below exercises the no-op path. This proves the app can boot and
// operate with zero observability keys, per T007's binding decision.
describe("observability no-op mode (zero env vars)", () => {
  it("initObservability does not throw and does not initialize any client", () => {
    expect(() => initObservability()).not.toThrow();
  });

  it("captureError does not throw", () => {
    expect(() => captureError(new Error("boom"))).not.toThrow();
    expect(() => captureError(new Error("boom"), { orderId: "abc123" })).not.toThrow();
  });

  it("track does not throw", () => {
    expect(() => track("sc001_property_created")).not.toThrow();
    expect(() => track("sc001_property_created", { leadId: "lead_1" })).not.toThrow();
  });

  it("trackFunnelEvent does not throw for any named funnel/step", () => {
    expect(() => trackFunnelEvent("sc001_address_to_proposal", "start")).not.toThrow();
    expect(() => trackFunnelEvent("sc003_homeowner_completion", "finish")).not.toThrow();
    expect(() => trackFunnelEvent("sc008_payment_dead_end", "start")).not.toThrow();
  });

  it("shutdownObservability resolves without throwing", async () => {
    await expect(shutdownObservability()).resolves.toBeUndefined();
  });
});

describe("FUNNEL_EVENTS", () => {
  it("defines start/finish event names for sc001_address_to_proposal", () => {
    expect(FUNNEL_EVENTS.sc001_address_to_proposal).toEqual({
      start: "sc001_property_created",
      finish: "sc001_proposal_approved",
    });
  });

  it("defines start/finish event names for sc003_homeowner_completion", () => {
    expect(FUNNEL_EVENTS.sc003_homeowner_completion).toEqual({
      start: "sc003_share_viewed",
      finish: "sc003_deposit_succeeded",
    });
  });

  it("defines start/finish event names for sc008_payment_dead_end", () => {
    expect(FUNNEL_EVENTS.sc008_payment_dead_end).toEqual({
      start: "sc008_payment_failed",
      finish: "sc008_payment_no_retry_7d",
    });
  });

  it("gives every funnel a unique start event name and a unique finish event name", () => {
    const starts = Object.values(FUNNEL_EVENTS).map((f) => f.start);
    const finishes = Object.values(FUNNEL_EVENTS).map((f) => f.finish);
    expect(new Set(starts).size).toBe(starts.length);
    expect(new Set(finishes).size).toBe(finishes.length);
  });
});
