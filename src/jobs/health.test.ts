/**
 * Inngest wiring (T017): client + health function construct cleanly with
 * zero env vars, the health function is registered against the right
 * event, and every declared event name is unique. Full end-to-end delivery
 * (Inngest Dev Server -> this app -> back) is exercised manually via
 * `pnpm inngest:dev` + `pnpm dev`, per quickstart.md — that loop isn't
 * something a unit test can prove without a running dev server.
 */
import { describe, expect, it } from "vitest";
import { inngest } from "./client";
import { EVENTS, HEALTH_EVENTS, WEBHOOK_EVENTS } from "./events";
import { healthCheck } from "./health";

describe("inngest client", () => {
  it("constructs with the app id, zero env vars", () => {
    expect(inngest.id).toBe("construction-os");
  });
});

describe("healthCheck function", () => {
  it("is registered under the app/health.check event", () => {
    expect(healthCheck.opts.id).toBe("health-check");
    expect(healthCheck.opts.triggers).toEqual([{ event: HEALTH_EVENTS.check }]);
  });
});

describe("event name constants", () => {
  it("names the health-check event app/health.check", () => {
    expect(HEALTH_EVENTS.check).toBe("app/health.check");
  });

  it("names every webhook intake event", () => {
    expect(WEBHOOK_EVENTS).toEqual({
      stripeReceived: "webhook/stripe.received",
      twilioReceived: "webhook/twilio.received",
      signReceived: "webhook/sign.received",
    });
  });

  it("has no duplicate event name strings across the whole registry", () => {
    function collect(value: unknown, out: string[]): void {
      if (typeof value === "string") {
        out.push(value);
      } else if (value && typeof value === "object") {
        for (const v of Object.values(value)) collect(v, out);
      }
    }
    const names: string[] = [];
    collect(EVENTS, names);
    expect(names.length).toBeGreaterThan(0);
    expect(new Set(names).size).toBe(names.length);
  });

  it("follows the domain/event.name convention for every declared event", () => {
    function collect(value: unknown, out: string[]): void {
      if (typeof value === "string") {
        out.push(value);
      } else if (value && typeof value === "object") {
        for (const v of Object.values(value)) collect(v, out);
      }
    }
    const names: string[] = [];
    collect(EVENTS, names);
    for (const name of names) {
      expect(name).toMatch(/^[a-z]+\/[a-z]+(\.[a-z]+)?$/);
    }
  });
});
