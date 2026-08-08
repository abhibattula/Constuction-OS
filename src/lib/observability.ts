// SERVER-ONLY MODULE: this file reads process.env (via src/lib/env.ts) and
// initializes server-side Sentry/PostHog clients. It must never be imported
// from a Client Component or any code shipped to the browser bundle.
// `server-only` enforces this at build time. (Under plain Vitest/Node, the
// `server-only` specifier is aliased to an empty stub — see
// vitest.config.ts and src/test/stubs/server-only.ts — so unit tests keep
// working.)
//
// Client-side product analytics (posthog-js page views / autocapture) is a
// separate concern for a future UI task (see T065 SC-004 instrumentation)
// and is out of scope here — this module only wires up server-side error
// capture and server-side event tracking.
import "server-only";

import * as Sentry from "@sentry/nextjs";
import { PostHog } from "posthog-node";
import { env, hasIntegration } from "./env";

let sentryInitialized = false;
let posthogClient: PostHog | null = null;

/**
 * Initialize observability providers (Sentry error/trace capture, PostHog
 * server-side event capture) if — and only if — their required env vars are
 * present. Safe to call multiple times and safe to call with zero env vars
 * configured: it simply no-ops for whichever provider isn't configured.
 */
export function initObservability(): void {
  if (hasIntegration("sentry") && !sentryInitialized) {
    Sentry.init({
      dsn: env.SENTRY_DSN,
      tracesSampleRate: 1.0,
    });
    sentryInitialized = true;
  }

  if (hasIntegration("posthog") && !posthogClient) {
    posthogClient = new PostHog(env.POSTHOG_API_KEY as string, {
      host: env.POSTHOG_HOST,
    });
  }
}

/**
 * Report an error to Sentry. No-ops (does not throw, does not queue, does
 * not buffer) when SENTRY_DSN is absent — callers can call this
 * unconditionally from anywhere in the server-side codebase.
 */
export function captureError(error: unknown, context?: Record<string, unknown>): void {
  if (!hasIntegration("sentry")) return;

  Sentry.captureException(error, context ? { extra: context } : undefined);
}

/**
 * Record a product-analytics event in PostHog. No-ops when POSTHOG_API_KEY
 * is absent. `distinctId` defaults to a generic system actor for
 * server-triggered events (webhooks, jobs) — pass the real user/company id
 * when tracking on behalf of an identifiable actor.
 */
export function track(event: string, props?: Record<string, unknown>, distinctId = "system"): void {
  if (!hasIntegration("posthog") || !posthogClient) return;

  posthogClient.capture({ distinctId, event, properties: props });
}

/**
 * Flush any buffered PostHog events. Call before process exit in
 * short-lived runtimes (serverless functions, CLI scripts, CI jobs) so
 * queued events aren't dropped. No-ops when PostHog isn't configured.
 */
export async function shutdownObservability(): Promise<void> {
  if (posthogClient) {
    await posthogClient.shutdown();
  }
}

/**
 * Named SC (success-criteria) funnels tracked in PostHog, per
 * specs/001-estimate-to-cash/tasks.md T007. Each funnel is a start event and
 * a finish event; funnel completion rate = finish / start over a cohort.
 */
export type FunnelName =
  "sc001_address_to_proposal" | "sc003_homeowner_completion" | "sc008_payment_dead_end";

export const FUNNEL_EVENTS: Record<FunnelName, { start: string; finish: string }> = {
  // SC-001: property created -> proposal approved
  sc001_address_to_proposal: {
    start: "sc001_property_created",
    finish: "sc001_proposal_approved",
  },
  // SC-003: homeowner share link viewed -> deposit payment succeeded
  sc003_homeowner_completion: {
    start: "sc003_share_viewed",
    finish: "sc003_deposit_succeeded",
  },
  // SC-008: payment failed -> no retry attempted within 7 days (a dead end
  // we want to *minimize*; "finish" here means the failure went unretried)
  sc008_payment_dead_end: {
    start: "sc008_payment_failed",
    finish: "sc008_payment_no_retry_7d",
  },
} as const;

/**
 * Track the start or finish leg of a named SC funnel. Thin convenience
 * wrapper over `track()` using the canonical event names in `FUNNEL_EVENTS`.
 */
export function trackFunnelEvent(
  funnel: FunnelName,
  step: "start" | "finish",
  props?: Record<string, unknown>,
  distinctId?: string,
): void {
  track(FUNNEL_EVENTS[funnel][step], props, distinctId);
}
