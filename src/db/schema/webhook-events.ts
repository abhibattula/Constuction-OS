import { sql } from "drizzle-orm";
import { boolean, check, jsonb, pgTable, text, timestamp, uniqueIndex, uuid } from "drizzle-orm/pg-core";

/** Which provider a raw webhook payload came from. */
export const WEBHOOK_SOURCES = ["stripe", "twilio", "sign"] as const;
export type WebhookSource = (typeof WEBHOOK_SOURCES)[number];

/**
 * Raw inbound webhook intake (T018, contracts/api.md: "Webhook handlers:
 * verify signature -> persist raw event -> enqueue -> 200 fast. Replays
 * are no-ops"). Deliberately NOT a tenant table — there is no `company_id`
 * because there is no resolved tenant yet at the moment a webhook arrives
 * (Stripe/Twilio/Dropbox Sign identify an ACCOUNT or PHONE NUMBER in their
 * payload, not our `company.id`; mapping that to a company happens in the
 * downstream Inngest consumer, once the raw event is safely durable).
 *
 * LOCKDOWN: `app_user` gets NO grants on this table at all (see the
 * hand-written `REVOKE ALL` in migration 0007) — not even SELECT — so it
 * needs no RLS policy (there is nothing to filter for a role with zero
 * privileges to begin with). Route handlers therefore write through
 * `withoutTenant(...)` (src/db/tenancy.ts's sanctioned escape hatch),
 * exactly like the pre-tenant-context Clerk login mapping in
 * src/lib/auth.ts — this is system/ingest context, not a request acting on
 * behalf of a resolved tenant.
 *
 * Replay-safety: `(source, event_id)` is unique whenever `event_id` is
 * present (a provider's own event id) — a partial index, since not every
 * provider payload reliably carries one and a null shouldn't collide.
 * Invalid-signature attempts are ALWAYS persisted with `event_id = null`
 * (never the payload's extracted id) — see the route handlers — so a
 * misconfigured/rotated-secret window never poisons the dedupe slot a
 * later, correctly-signed retry of the same provider event needs.
 *
 * `enqueued_at` (nullable) is a distinct marker from "persisted": a row
 * can exist (this table's job) without ever having been handed to Inngest
 * (the route's next job, which can fail independently — network blip,
 * Inngest outage). `duplicate` alone is NOT "safe to skip" — only
 * `enqueued_at IS NOT NULL` is. See src/modules/webhooks/index.ts's
 * `alreadyEnqueued` and the route handlers' retry-until-enqueued logic.
 * `processed_at` is reserved for the downstream Inngest consumer to set
 * once it finishes handling the event — a later, separate lifecycle stage
 * this task does not populate.
 *
 * `verified_secret` (code review fix round 1, Finding 3): which of a
 * provider's MULTIPLE possible webhook secrets actually validated this
 * payload's signature — only meaningful for Stripe today, where the
 * platform account's own events (`STRIPE_WEBHOOK_SECRET`) and Connect
 * application events — direct-charge payment events + `account.updated`,
 * which land on a SEPARATE endpoint signed with
 * `STRIPE_CONNECT_WEBHOOK_SECRET` — are two genuinely different signing
 * secrets hitting the SAME `/api/webhooks/stripe` route (src/app/api/
 * webhooks/stripe/route.ts tries both). Null for Twilio/Dropbox Sign rows
 * (single-secret schemes) and for any row where signature verification
 * failed outright (`signature_valid = false`).
 */
export const WEBHOOK_VERIFIED_SECRETS = ["platform", "connect"] as const;
export type WebhookVerifiedSecret = (typeof WEBHOOK_VERIFIED_SECRETS)[number];

export const webhookEvent = pgTable(
  "webhook_events",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    source: text("source", { enum: WEBHOOK_SOURCES }).notNull(),
    eventId: text("event_id"),
    payload: jsonb("payload").notNull(),
    signatureValid: boolean("signature_valid").notNull(),
    verifiedSecret: text("verified_secret", { enum: WEBHOOK_VERIFIED_SECRETS }),
    enqueuedAt: timestamp("enqueued_at", { withTimezone: true }),
    processedAt: timestamp("processed_at", { withTimezone: true }),
    receivedAt: timestamp("received_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => [
    check("webhook_events_source_check", sql`${t.source} in ('stripe', 'twilio', 'sign')`),
    check("webhook_events_verified_secret_check", sql`${t.verifiedSecret} is null or ${t.verifiedSecret} in ('platform', 'connect')`),
    uniqueIndex("webhook_events_source_event_id_unique")
      .on(t.source, t.eventId)
      .where(sql`${t.eventId} is not null`),
  ],
);
