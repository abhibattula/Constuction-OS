/**
 * `POST /api/share/{shareToken}/request-refresh` (T090, contracts/api.md
 * pattern): only valid for an `expired` proposal — logs `refresh_requested`
 * and notifies whoever can issue a fresh proposal version. Public route
 * (src/middleware.ts's PUBLIC_ROUTES) — token-capability auth only.
 */
import { NextResponse } from "next/server";
import { hasIntegration } from "@/lib/env";
import { requestRefresh, ShareActionError } from "@/modules/proposal/share-actions";

interface RouteParams {
  params: Promise<{ token: string }>;
}

/** Same mapping as select-option/question's routes (src/modules/proposal/share-actions.ts's `ShareActionError.code`). */
function statusForCode(code: ShareActionError["code"]): number {
  switch (code) {
    case "not_found":
      return 404;
    case "terminal":
      return 409;
    case "invalid_option":
      return 400;
    case "invalid_message":
      return 400;
    case "rate_limited":
      return 429;
    case "signing_started":
      return 409;
  }
}

export async function POST(_request: Request, { params }: RouteParams): Promise<Response> {
  if (!hasIntegration("database")) {
    return NextResponse.json({ error: "database is not configured" }, { status: 503 });
  }

  const { token } = await params;

  try {
    const result = await requestRefresh(token);
    return NextResponse.json({ ok: true, proposalId: result.proposalId }, { status: 200 });
  } catch (error) {
    if (error instanceof ShareActionError) {
      return NextResponse.json({ error: error.message, code: error.code, state: error.state }, { status: statusForCode(error.code) });
    }
    throw error;
  }
}
