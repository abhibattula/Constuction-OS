import { index, text, timestamp, uuid } from "drizzle-orm/pg-core";
import { tenantTable } from "./tenant";
import { appUser } from "./user";

/**
 * In-app notification inbox row (T024). One row per (user, event) —
 * written by `notify()` (src/modules/notifications/index.ts), which also
 * fans out a best-effort email via Resend when configured.
 *
 * `kind` is a free-text discriminator, deliberately NOT a CHECK enum —
 * same reasoning as `message.channel` (src/db/schema/messaging.ts):
 * notification-producing modules land across many later tasks (T056
 * signed/deposit-paid/payment-failed, T059 lead-created, ...) and a closed
 * set here would force a migration every time one of them adds a new kind.
 *
 * `read_at` is null while unread; set once the user opens/dismisses it.
 * `href` is an optional deep link into the office UI. Bell/inbox UI comes
 * later — this task only ships the write path + `GET /api/notifications`.
 */
export const notification = tenantTable(
  "notification",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    userId: uuid("user_id")
      .notNull()
      .references(() => appUser.id),
    kind: text("kind").notNull(),
    title: text("title").notNull(),
    body: text("body").notNull(),
    href: text("href"),
    readAt: timestamp("read_at", { withTimezone: true }),
  },
  (t) => [
    // Polish audit C6: btree indexes for the real query shapes + every FK
    // column (Postgres does not auto-index FK referencing columns) — see
    // src/db/index-coverage.test.ts for the catalog-derived invariant.
    index("notification_company_id_idx").on(t.companyId),
    index("notification_user_created_idx").on(t.userId, t.createdAt.desc()),
  ],
);
