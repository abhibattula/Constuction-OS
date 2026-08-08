/**
 * `GET /api/notifications` (T024): the latest 20 in-app notifications for
 * the current session's user. Authenticated (any role); protected
 * automatically by Clerk middleware when configured (this route is not in
 * src/middleware.ts's PUBLIC_ROUTES) and by `requireSession()` here for the
 * no-keys dev-mode path. Bell/inbox UI (marking read, pagination, etc.)
 * lands in a later task — this is a minimal read endpoint.
 */
import { NextResponse } from "next/server";
import { AuthError, requireSession } from "@/lib/auth";
import { hasIntegration } from "@/lib/env";
import { listNotifications } from "@/modules/notifications";

export async function GET(): Promise<Response> {
  let session;
  try {
    session = await requireSession();
  } catch (error) {
    if (error instanceof AuthError) {
      return NextResponse.json(
        { error: error.message },
        { status: error.reason === "unauthenticated" ? 401 : 403 },
      );
    }
    throw error;
  }

  if (!hasIntegration("database")) {
    return NextResponse.json({ error: "database is not configured" }, { status: 503 });
  }

  const notifications = await listNotifications(session, 20);
  return NextResponse.json({ notifications }, { status: 200 });
}
