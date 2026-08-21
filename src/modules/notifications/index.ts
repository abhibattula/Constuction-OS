// SERVER-ONLY MODULE: writes to the database and reads RESEND_API_KEY (a
// secret) via src/lib/env.ts. Under plain Vitest/Node the `server-only`
// specifier is aliased to an empty stub — see vitest.config.ts.
import "server-only";

import { desc, eq } from "drizzle-orm";
import type { Database, DatabaseTransaction } from "@/db";
import { withCompany } from "@/db";
import { notification } from "@/db/schema/notification";
import { appUser } from "@/db/schema/user";
import type { Session } from "@/lib/auth";
import { env, hasIntegration } from "@/lib/env";
import { captureError } from "@/lib/observability";

export interface NotifyParams {
  companyId: string;
  userId: string;
  kind: string;
  title: string;
  body: string;
  href?: string;
}

export interface NotifyResult {
  id: string;
}

/**
 * Either an already-open, tenant-scoped transaction (reused directly — the
 * notification row commits/rolls back with the caller's larger unit of
 * work, same pattern as `writeAudit`/src/modules/audit) or a `Session` when
 * the caller has no open transaction — `notify` opens its own
 * `withCompany(params.companyId, ...)` scope in that case.
 */
export type NotifyContext = DatabaseTransaction | Session;

function isTransaction(ctx: NotifyContext): ctx is DatabaseTransaction {
  // A Session is plain data ({ userId, companyId, role }); only a
  // DatabaseTransaction exposes `.execute`. Structural, not `instanceof`,
  // because drizzle transaction objects aren't a single exported class.
  return typeof (ctx as Partial<DatabaseTransaction>).execute === "function";
}

interface InsertResult {
  id: string;
  recipientEmail: string | null;
}

async function insertNotification(tx: DatabaseTransaction, params: NotifyParams): Promise<InsertResult> {
  const [row] = await tx
    .insert(notification)
    .values({
      companyId: params.companyId,
      userId: params.userId,
      kind: params.kind,
      title: params.title,
      body: params.body,
      href: params.href ?? null,
    })
    .returning({ id: notification.id });
  if (!row) {
    throw new Error("notify: insert returned no row");
  }

  const [userRow] = await tx
    .select({ email: appUser.email })
    .from(appUser)
    .where(eq(appUser.id, params.userId))
    .limit(1);

  return { id: row.id, recipientEmail: userRow?.email ?? null };
}

const RESEND_FROM = "Construction OS <notifications@construction-os.app>";

export function escapeHtml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

export interface SendEmailParams {
  to: string;
  subject: string;
  html: string;
}

/**
 * Raw Resend REST call (fetch, no SDK) — the shared primitive `notify`'s
 * internal `sendNotificationEmail` uses below, and reused directly by
 * src/jobs/lead-created.ts for the CUSTOMER-facing acknowledgment email
 * (FR-003: "email acknowledgment when an email is on file") — a genuinely
 * different recipient/purpose than `notify`'s own staff-facing in-app +
 * email fan-out, but the SAME transport. Callers are responsible for
 * gating on `hasIntegration("resend")` first; this throws when Resend
 * rejects the request (never swallows — callers decide how to handle a
 * failed send, matching `notify`'s own "caller decides" contract for this
 * layer).
 *
 * Returns Resend's own message id when the response carries one — the bid
 * email delivery job (src/jobs/bidding.ts, T074) records it as
 * `bid_delivery.provider_ref` so a replayed provider outcome can be deduped.
 * Null when the response body has no id; existing callers ignore the return
 * value entirely, so this widening changes nothing for them.
 */
export async function sendEmail(params: SendEmailParams): Promise<{ providerId: string | null }> {
  const response = await fetch("https://api.resend.com/emails", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${env.RESEND_API_KEY}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ from: RESEND_FROM, to: params.to, subject: params.subject, html: params.html }),
    signal: AbortSignal.timeout(5000),
  });

  if (!response.ok) {
    throw new Error(`sendEmail: Resend responded ${response.status}`);
  }

  let providerId: string | null = null;
  try {
    const body = (await response.json()) as { id?: unknown };
    providerId = typeof body.id === "string" && body.id.length > 0 ? body.id : null;
  } catch {
    // A 2xx with an unparseable body is still a sent email; the id is a
    // bonus for dedupe, never a reason to report a delivered message failed.
    providerId = null;
  }
  return { providerId };
}

async function sendNotificationEmail(to: string, params: NotifyParams): Promise<void> {
  const html = params.href
    ? `<p>${escapeHtml(params.body)}</p><p><a href="${escapeHtml(params.href)}">View details</a></p>`
    : `<p>${escapeHtml(params.body)}</p>`;
  await sendEmail({ to, subject: params.title, html });
}

/**
 * Write an in-app notification row for `params.userId`, then (best-effort)
 * fan out an email via the Resend REST API (fetch, no SDK) when
 * RESEND_API_KEY is configured and the user has an email on file.
 *
 * Email failures are captured to observability and swallowed — they NEVER
 * fail the `notify` call. The in-app row is the durable source of truth;
 * email is a convenience fallback, not the primary channel.
 *
 * `ctx` distinguishes two call shapes:
 *   - a `DatabaseTransaction` (typically from an enclosing
 *     `withCompany(companyId, tx => ...)`) — the row is inserted directly
 *     on it. Note: in this mode the email send still happens before the
 *     caller's surrounding transaction commits (there is no "after commit"
 *     hook here) — if that outer transaction later rolls back, an email
 *     may already have gone out for a notification that no longer exists.
 *     Acceptable for a best-effort fallback channel; pass a `Session`
 *     instead when that ordering matters.
 *   - a `Session` — no open transaction; `notify` opens its own.
 */
export async function notify(ctx: NotifyContext, params: NotifyParams, db?: Database): Promise<NotifyResult> {
  let result: InsertResult;
  if (isTransaction(ctx)) {
    result = await insertNotification(ctx, params);
  } else {
    if (ctx.companyId !== params.companyId) {
      throw new Error(
        `notify: session.companyId (${ctx.companyId}) does not match params.companyId (${params.companyId}).`,
      );
    }
    result = await withCompany(params.companyId, (tx) => insertNotification(tx, params), db);
  }

  if (hasIntegration("resend") && result.recipientEmail) {
    await sendNotificationEmail(result.recipientEmail, params).catch((error: unknown) => {
      captureError(error, { stage: "notify-email", notificationId: result.id });
    });
  }

  return { id: result.id };
}

export interface NotificationListItem {
  id: string;
  kind: string;
  title: string;
  body: string;
  href: string | null;
  readAt: Date | null;
  createdAt: Date;
}

/**
 * Latest `limit` notifications for `session.userId`, newest first — powers
 * `GET /api/notifications`. Bell/inbox UI (marking read, etc.) is a later
 * task; this is read-only.
 */
export async function listNotifications(
  session: Session,
  limit = 20,
  db?: Database,
): Promise<NotificationListItem[]> {
  return withCompany(
    session.companyId,
    (tx) =>
      tx
        .select({
          id: notification.id,
          kind: notification.kind,
          title: notification.title,
          body: notification.body,
          href: notification.href,
          readAt: notification.readAt,
          createdAt: notification.createdAt,
        })
        .from(notification)
        .where(eq(notification.userId, session.userId))
        .orderBy(desc(notification.createdAt))
        .limit(limit),
    db,
  );
}
