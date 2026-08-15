import { sql } from "drizzle-orm";
import { check, index, text, uuid } from "drizzle-orm/pg-core";
import { lead } from "./lead";
import { tenantTable } from "./tenant";

/**
 * The thread shell for a lead's messages (data-model.md "conversation /
 * message"). One row groups every inbound/outbound message tied to a lead.
 */
export const conversation = tenantTable(
  "conversation",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    leadId: uuid("lead_id")
      .notNull()
      .references(() => lead.id),
  },
  (t) => [
    // Polish audit C6: btree indexes for the real query shapes + every FK
    // column (Postgres does not auto-index FK referencing columns) — see
    // src/db/index-coverage.test.ts for the catalog-derived invariant.
    index("conversation_company_id_idx").on(t.companyId),
    index("conversation_lead_id_idx").on(t.leadId),
  ],
);

/** `message.direction` — inbound (homeowner -> company) or outbound. */
export const MESSAGE_DIRECTIONS = ["in", "out"] as const;
export type MessageDirection = (typeof MESSAGE_DIRECTIONS)[number];

/**
 * `message.status` — delivery lifecycle. `queued`/`sent` are outbound-only;
 * `received` is inbound-only; `delivered`/`failed` come from provider
 * status callbacks.
 */
export const MESSAGE_STATUSES = ["queued", "sent", "delivered", "failed", "received"] as const;
export type MessageStatus = (typeof MESSAGE_STATUSES)[number];

/**
 * A single SMS message within a conversation. `channel` is `sms` only for
 * now (the only channel this slice sends/receives) — kept as a plain
 * column, not a hard CHECK, since it is a capability flag expected to grow
 * (email/voice channels later) rather than a closed state machine.
 *
 * Rules enforced elsewhere (src/modules/messaging, a later task): STOP/
 * opt-out sets `customer.sms_opt_out = true` and blocks further automated
 * sends; all automated messages use company templates.
 */
export const message = tenantTable(
  "message",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    conversationId: uuid("conversation_id")
      .notNull()
      .references(() => conversation.id),
    direction: text("direction", { enum: MESSAGE_DIRECTIONS }).notNull(),
    channel: text("channel").notNull().default("sms"),
    body: text("body"),
    mediaUrls: text("media_urls").array(),
    twilioSid: text("twilio_sid"),
    status: text("status", { enum: MESSAGE_STATUSES }).notNull().default("queued"),
    consentBasis: text("consent_basis"),
    /**
     * Twilio's `ErrorCode` from a `failed`/`undelivered` status callback
     * (T060, events.md failure contract: "message.status=failed ... the UI
     * always shows what is stuck and why"). Also used for a locally-refused
     * send (consent/quiet-hours/no-sender-configured) that never reaches
     * Twilio at all — see src/jobs/sms.ts's `sendOutboundMessageTx`. Null
     * for every non-failed message.
     */
    errorCode: text("error_code"),
    /**
     * Outbound-send purpose (code review fix round 1, IMPORTANT 3) —
     * `"ack"` | `"reply"` | null (inbound / not applicable). Deliberately a
     * plain nullable column, not a CHECK enum, same "capability flag, not a
     * closed state machine" reasoning `channel` already documents — new
     * kinds (e.g. a future automated nudge) shouldn't need a migration.
     * Lets `src/jobs/sms.ts`'s `queueOutboundMessageTx` find "is there
     * already an ack attempt for this conversation" across process
     * crashes/retries — the durable idempotency marker the Twilio-call
     * transaction split needs (see that module's docstring).
     */
    kind: text("kind"),
  },
  (t) => [
    // Polish audit C6: btree indexes for the real query shapes + every FK
    // column (Postgres does not auto-index FK referencing columns) — see
    // src/db/index-coverage.test.ts for the catalog-derived invariant.
    index("message_company_id_idx").on(t.companyId),
    index("message_conversation_created_idx").on(t.conversationId, t.createdAt),
    // Status callbacks resolve by twilio_sid (src/jobs/sms.ts) — a real
    // query shape, not an FK.
    index("message_twilio_sid_idx").on(t.twilioSid),
    check("message_direction_check", sql`${t.direction} in ('in', 'out')`),
    check(
      "message_status_check",
      sql`${t.status} in ('queued', 'sent', 'delivered', 'failed', 'received')`,
    ),
  ],
);
