// SERVER-ONLY MODULE: writes to webhook_events via the privileged
// `withoutTenant` escape hatch (see src/db/schema/webhook-events.ts for
// why this table is not tenant-scoped). Under plain Vitest/Node the
// `server-only` specifier is aliased to an empty stub — see
// vitest.config.ts.
import "server-only";

import { and, eq, isNotNull, sql } from "drizzle-orm";
import type { Database } from "@/db";
import { withoutTenant } from "@/db";
import { webhookEvent, type WebhookSource, type WebhookVerifiedSecret } from "@/db/schema/webhook-events";

export interface IngestWebhookEventParams {
  source: WebhookSource;
  /**
   * The provider's own event id, when the payload carries one — enables
   * replay-safe dedupe. Callers MUST pass `null` for invalid-signature
   * attempts (never the payload's extracted id) — otherwise a
   * misconfigured/rotated-secret window would poison the dedupe slot a
   * later, correctly-signed retry of the same event needs.
   */
  eventId: string | null;
  payload: unknown;
  signatureValid: boolean;
  /** Which of a provider's multiple possible webhook secrets validated this signature (code review fix round 1, Finding 3) — see src/db/schema/webhook-events.ts's `verified_secret` docstring. Omit/`null` when not applicable (every non-Stripe source, and any `signatureValid: false` row). */
  verifiedSecret?: WebhookVerifiedSecret | null;
}

export interface IngestWebhookEventResult {
  id: string;
  /**
   * True only when this (source, eventId) row was ALREADY successfully
   * handed to Inngest (`enqueued_at` set) on a previous call — the ONLY
   * condition under which the caller must skip enqueueing. A fresh insert
   * is always `false`; a duplicate row that exists but was never
   * successfully enqueued (a prior attempt persisted the event, then
   * crashed/failed before or during `inngest.send`) is ALSO `false`, so
   * the provider's retry re-attempts the enqueue instead of silently
   * dropping it. See src/db/schema/webhook-events.ts's doc comment.
   */
  alreadyEnqueued: boolean;
}

/**
 * Persist a raw webhook payload (contracts/api.md: "verify signature ->
 * persist raw event -> enqueue -> 200 fast. Replays are no-ops"). Uses
 * `ON CONFLICT ... DO NOTHING` against the partial unique index on
 * `(source, event_id) WHERE event_id IS NOT NULL` — a payload with no
 * extractable event id (including every invalid-signature attempt, which
 * callers must pass as `eventId: null`) is never deduped, each inserted as
 * its own row.
 */
export async function ingestWebhookEvent(
  params: IngestWebhookEventParams,
  /** Injectable for tests (pglite); defaults to the app database. */
  db?: Database,
): Promise<IngestWebhookEventResult> {
  return withoutTenant(async (tx) => {
    const inserted = await tx
      .insert(webhookEvent)
      .values({
        source: params.source,
        eventId: params.eventId,
        payload: params.payload,
        signatureValid: params.signatureValid,
        verifiedSecret: params.verifiedSecret ?? null,
      })
      .onConflictDoNothing({
        target: [webhookEvent.source, webhookEvent.eventId],
        where: sql`${webhookEvent.eventId} is not null`,
      })
      .returning({ id: webhookEvent.id });

    if (inserted[0]) {
      return { id: inserted[0].id, alreadyEnqueued: false };
    }

    // Conflict: a row for this (source, eventId) already exists. Its
    // `enqueued_at` decides whether THIS call still needs to enqueue.
    const [existing] = await tx
      .select({ id: webhookEvent.id, enqueuedAt: webhookEvent.enqueuedAt })
      .from(webhookEvent)
      .where(and(eq(webhookEvent.source, params.source), eq(webhookEvent.eventId, params.eventId!)));
    return { id: existing!.id, alreadyEnqueued: existing!.enqueuedAt !== null };
  }, db);
}

/**
 * Mark a webhook_events row as successfully handed to Inngest. Call this
 * ONLY after `inngest.send(...)` resolves — never before, and never on a
 * `.catch()` path — so `enqueued_at IS NULL` stays an accurate "still
 * needs enqueueing" signal for the next retry.
 */
export async function markWebhookEventEnqueued(id: string, db?: Database): Promise<void> {
  await withoutTenant(
    (tx) => tx.update(webhookEvent).set({ enqueuedAt: new Date() }).where(eq(webhookEvent.id, id)),
    db,
  );
}

/** True if `id` has already been marked enqueued — test/diagnostic helper. */
export async function isWebhookEventEnqueued(id: string, db?: Database): Promise<boolean> {
  const [row] = await withoutTenant(
    (tx) =>
      tx
        .select({ id: webhookEvent.id })
        .from(webhookEvent)
        .where(and(eq(webhookEvent.id, id), isNotNull(webhookEvent.enqueuedAt))),
    db,
  );
  return Boolean(row);
}
