// SERVER-ONLY MODULE: writes to webhook_events via the privileged
// `withoutTenant` escape hatch (see src/db/schema/webhook-events.ts for
// why this table is not tenant-scoped). Under plain Vitest/Node the
// `server-only` specifier is aliased to an empty stub — see
// vitest.config.ts.
import "server-only";

import { and, eq, sql } from "drizzle-orm";
import type { Database } from "@/db";
import { withoutTenant } from "@/db";
import { webhookEvent, type WebhookSource } from "@/db/schema/webhook-events";

export interface IngestWebhookEventParams {
  source: WebhookSource;
  /** The provider's own event id, when the payload carries one — enables replay-safe dedupe. */
  eventId: string | null;
  payload: unknown;
  signatureValid: boolean;
}

export interface IngestWebhookEventResult {
  id: string;
  /** True when this (source, eventId) pair was already persisted — the caller must not re-enqueue. */
  duplicate: boolean;
}

/**
 * Persist a raw webhook payload (contracts/api.md: "verify signature ->
 * persist raw event -> enqueue -> 200 fast. Replays are no-ops"). Uses
 * `ON CONFLICT ... DO NOTHING` against the partial unique index on
 * `(source, event_id) WHERE event_id IS NOT NULL` — a payload with no
 * extractable event id is never deduped (each is inserted as its own row).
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
      })
      .onConflictDoNothing({
        target: [webhookEvent.source, webhookEvent.eventId],
        where: sql`${webhookEvent.eventId} is not null`,
      })
      .returning({ id: webhookEvent.id });

    if (inserted[0]) {
      return { id: inserted[0].id, duplicate: false };
    }

    // Conflict: a row for this (source, eventId) already exists. Fetch its
    // id so the caller has something to log/return, without re-enqueuing.
    const [existing] = await tx
      .select({ id: webhookEvent.id })
      .from(webhookEvent)
      .where(and(eq(webhookEvent.source, params.source), eq(webhookEvent.eventId, params.eventId!)));
    return { id: existing!.id, duplicate: true };
  }, db);
}
