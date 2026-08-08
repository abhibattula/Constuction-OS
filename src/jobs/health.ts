import { inngest } from "./client";
import { HEALTH_EVENTS } from "./events";

/**
 * Proves the Inngest wiring end to end (T017): client -> serve route ->
 * Inngest (cloud or the local dev server) -> function execution -> back to
 * this app. No domain meaning — send `{ name: "app/health.check" }` from
 * the Inngest dashboard/dev UI or `inngest.send(...)` and expect
 * `{ ok: true }` plus a log line.
 */
export const healthCheck = inngest.createFunction(
  { id: "health-check", triggers: [{ event: HEALTH_EVENTS.check }] },
  async ({ event, logger }) => {
    logger.info("health check received", { data: event.data ?? null });
    return { ok: true };
  },
);
