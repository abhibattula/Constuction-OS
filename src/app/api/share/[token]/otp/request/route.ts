/**
 * `POST /api/share/{shareToken}/otp/request` (contracts/api.md, T048):
 * stub mode returns `{mode: "stub"}` without sending; real modes generate +
 * store a hashed code and attempt best-effort delivery. Public route
 * (src/middleware.ts's PUBLIC_ROUTES includes `/api/share(.*)`) —
 * token-capability auth only, no Clerk session (see src/modules/proposal/
 * share-actions.ts's docstring for why that is the sanctioned pattern).
 */
import { NextResponse } from "next/server";
import { hasIntegration } from "@/lib/env";
import { OtpDomainError, requestOtp } from "@/modules/contract/otp";

interface RouteParams {
  params: Promise<{ token: string }>;
}

/** Maps `OtpDomainError.code` to an HTTP status. */
function statusForCode(code: OtpDomainError["code"]): number {
  switch (code) {
    case "not_found":
      return 404;
    case "terminal":
      return 409;
    case "wrong_state":
      return 409;
    case "invalid_code":
      return 400;
    case "expired":
      return 400;
    case "attempts_exceeded":
      return 429;
    case "rate_limited":
      return 429;
  }
}

export async function POST(_request: Request, { params }: RouteParams): Promise<Response> {
  if (!hasIntegration("database")) {
    return NextResponse.json({ error: "database is not configured" }, { status: 503 });
  }

  const { token } = await params;

  try {
    const result = await requestOtp(token);
    return NextResponse.json({ ok: true, ...result }, { status: 200 });
  } catch (error) {
    if (error instanceof OtpDomainError) {
      return NextResponse.json({ error: error.message, code: error.code, state: error.state }, { status: statusForCode(error.code) });
    }
    throw error;
  }
}
