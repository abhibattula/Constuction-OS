/**
 * `POST /api/share/{shareToken}/select-option` (contracts/api.md, T047):
 * body `{ tier: "good" | "better" | "best" }` → records `option_selected`
 * against the live proposal. Public route (src/middleware.ts's
 * PUBLIC_ROUTES includes `/api/share(.*)`) — token-capability auth only, no
 * Clerk session; see src/modules/proposal/share-actions.ts's docstring for
 * why that is the sanctioned pattern on this surface.
 */
import { NextResponse } from "next/server";
import { z } from "zod";
import { hasIntegration } from "@/lib/env";
import { ShareActionError, selectOption } from "@/modules/proposal/share-actions";

interface RouteParams {
  params: Promise<{ token: string }>;
}

/** Maps `ShareActionError.code` to the HTTP status contracts/api.md's "distinct 4xx for expired/superseded/declined/signed states" calls for. */
function statusForCode(code: ShareActionError["code"]): number {
  switch (code) {
    case "not_found":
      return 404;
    case "terminal":
      return 409;
    case "invalid_option":
      return 400;
    case "rate_limited":
      return 429;
    case "invalid_message":
      return 400;
    case "signing_started":
      return 409;
  }
}

export async function POST(request: Request, { params }: RouteParams): Promise<Response> {
  if (!hasIntegration("database")) {
    return NextResponse.json({ error: "database is not configured" }, { status: 503 });
  }

  const { token } = await params;
  const json = await request.json().catch(() => null);

  try {
    const result = await selectOption(token, json);
    return NextResponse.json({ ok: true, selectedTier: result.selectedTier }, { status: 200 });
  } catch (error) {
    if (error instanceof ShareActionError) {
      return NextResponse.json({ error: error.message, code: error.code, state: error.state }, { status: statusForCode(error.code) });
    }
    if (error instanceof z.ZodError) {
      return NextResponse.json({ error: "invalid request body", issues: error.issues }, { status: 400 });
    }
    throw error;
  }
}
