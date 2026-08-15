// SERVER-ONLY MODULE: calls src/lib/observability.ts, which reads
// POSTHOG_API_KEY (a secret). Under plain Vitest/Node the `server-only`
// specifier is aliased to an empty stub — see vitest.config.ts.
import "server-only";

import { track } from "@/lib/observability";

/**
 * SC-004 instrumentation (T065): "100% of new leads with a textable number
 * and recorded SMS consent receive an acknowledgment text within 2
 * minutes" — but per FR-003's clarification, EVERY new lead gets a
 * same-SLA response one way or the other (SMS ack or a manual-follow-up
 * flag), so both branches are measured here, not just the SMS one.
 * src/jobs/lead-created.ts calls `recordAckSent`/`recordFlaggedManual` once
 * per lead, from whichever branch its ack-decision actually took.
 *
 * Deliberately plain `track()` calls (not `trackFunnelEvent`'s start/finish
 * pair, src/lib/observability.ts) — each event here is a SINGLE completion
 * record per lead carrying its own `latencyMs`, not a start/finish funnel;
 * the SLA-compliance rate (% under 2 minutes) is a PostHog-side aggregation
 * over `latencyMs`, not something computed in this app.
 */

/** Pure — trivially unit-testable without any observability plumbing. */
export function computeAckLatencyMs(createdAt: Date, completedAt: Date): number {
  return completedAt.getTime() - createdAt.getTime();
}

export interface RecordAckMetricParams {
  companyId: string;
  leadId: string;
  createdAt: Date;
  /** Defaults to now — injectable for deterministic tests. */
  completedAt?: Date;
}

/** SMS ack branch completed (FR-003's textable-number + consent path). */
export function recordAckSent(params: RecordAckMetricParams): void {
  const completedAt = params.completedAt ?? new Date();
  const latencyMs = computeAckLatencyMs(params.createdAt, completedAt);
  track("sc004_ack_sent", { leadId: params.leadId, latencyMs }, params.companyId);
}

/** Manual-follow-up flag branch completed (no textable number / no recorded consent). */
export function recordFlaggedManual(params: RecordAckMetricParams): void {
  const completedAt = params.completedAt ?? new Date();
  const latencyMs = computeAckLatencyMs(params.createdAt, completedAt);
  track("sc004_flagged_manual", { leadId: params.leadId, latencyMs }, params.companyId);
}
