import { check, index, jsonb, text, timestamp, uuid } from "drizzle-orm/pg-core";
import { sql } from "drizzle-orm";
import { tenantTable } from "./tenant";
import { appUser } from "./user";

/**
 * Immutable audit trail (constitution VII: "All money/legal records carry
 * an immutable audit trail (who, what, when, previous value)"). A tenant
 * table like everything else (`tenantTable(...)` gives it `company_id` +
 * RLS), but with a stronger guarantee layered on top: append-only,
 * enforced at the DATABASE layer, not just by application discipline.
 *
 * `at` is the audited-action timestamp (distinct in intent from the
 * tenant-standard `created_at`, though both land at insert time — `at` is
 * the field data-model.md names explicitly and the one product surfaces
 * should read).
 *
 * Enforcement (see migration `0004_audit-log-append-only.sql`, hand-written
 * immediately after the generated `CREATE TABLE`):
 *   1. `REVOKE UPDATE, DELETE ON audit_log FROM app_user` — the privilege
 *      layer. `app_user` would otherwise get UPDATE/DELETE automatically
 *      via migration 0002's `ALTER DEFAULT PRIVILEGES`; this row-level
 *      security policy alone (`FOR ALL`, inherited from `tenantTable`)
 *      does NOT block UPDATE/DELETE, since RLS only filters which rows a
 *      permitted command can touch — the GRANT is what removes the
 *      permission itself.
 *   2. A `BEFORE UPDATE OR DELETE` trigger that unconditionally raises —
 *      defense in depth if the GRANT is ever restored (e.g. a future
 *      migration's blanket `ALTER DEFAULT PRIVILEGES` change), and it also
 *      catches the table owner / superuser, who bypass RLS and could hold
 *      privileges the REVOKE doesn't touch.
 *
 * Writes go through `writeAudit(tx, {...})` in
 * src/modules/audit/index.ts, called inside the same transaction as the
 * mutation being audited.
 */
export const auditLog = tenantTable(
  "audit_log",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    entityType: text("entity_type").notNull(),
    entityId: uuid("entity_id").notNull(),
    action: text("action").notNull(),
    actorUserId: uuid("actor_user_id").references(() => appUser.id),
    /**
     * Who acted, in `proposal_event.actor`'s own vocabulary
     * (`homeowner|system|user:<id>`) — polish audit M8: `actor_user_id`
     * alone cannot express a HOMEOWNER actor, so contract signed/declined
     * and payment rows landed as null, indistinguishable from cron/webhook
     * work, on exactly the records where "who" matters most (constitution
     * VII). Populated by `writeAudit` on every new row (defaults to
     * `user:<actorUserId>` / `system`); nullable only because pre-M8 rows
     * cannot be backfilled — audit_log is append-only at the DB layer, so
     * UPDATEs are structurally impossible (see migration 0004).
     */
    actor: text("actor"),
    previousValue: jsonb("previous_value"),
    newValue: jsonb("new_value"),
    at: timestamp("at", { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => [
    check("audit_log_actor_check", sql`${t.actor} is null or ${t.actor} ~ '^(homeowner|system|user:.+)$'`),
    // Polish audit C6: btree indexes for the real query shapes + every FK
    // column (Postgres does not auto-index FK referencing columns) — see
    // src/db/index-coverage.test.ts for the catalog-derived invariant.
    // The highest-volume table in the system: serves the entity timeline
    // reads AND the audit-count-based rate limiters (public lead form).
    index("audit_log_company_entity_action_at_idx").on(t.companyId, t.entityType, t.action, t.at.desc()),
    index("audit_log_entity_id_idx").on(t.entityId),
    index("audit_log_actor_user_id_idx").on(t.actorUserId),
  ],
);
