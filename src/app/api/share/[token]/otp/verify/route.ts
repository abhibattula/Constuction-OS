/**
 * `POST /api/share/{shareToken}/otp/verify` (contracts/api.md, T048): body
 * `{code}` — stub mode accepts exactly `"0000"`; real modes check the
 * latest unconsumed, unexpired hashed challenge (5-attempt cap). On success
 * issues the short-lived signing grant as an HttpOnly cookie. Public route
 * (src/middleware.ts's PUBLIC_ROUTES) — token-capability auth only.
 */
import { NextResponse } from "next/server";
import { z } from "zod";
import { env, hasIntegration } from "@/lib/env";
import { OtpDomainError, SIGNING_GRANT_COOKIE_NAME, SIGNING_GRANT_TTL_SECONDS, verifyOtp } from "@/modules/contract/otp";

interface RouteParams {
  params: Promise<{ token: string }>;
}

const bodySchema = z.object({ code: z.string().trim().min(1) });

/** Maps `OtpDomainError.code` to an HTTP status (same mapping as .../otp/request/route.ts). */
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

export async function POST(request: Request, { params }: RouteParams): Promise<Response> {
  if (!hasIntegration("database")) {
    return NextResponse.json({ error: "database is not configured" }, { status: 503 });
  }

  const { token } = await params;
  const json = await request.json().catch(() => null);

  let code: string;
  try {
    ({ code } = bodySchema.parse(json));
  } catch (error) {
    if (error instanceof z.ZodError) {
      return NextResponse.json({ error: "invalid request body", issues: error.issues }, { status: 400 });
    }
    throw error;
  }

  try {
    const result = await verifyOtp(token, code);
    const response = NextResponse.json({ ok: true, mode: result.mode }, { status: 200 });
    // HttpOnly + short TTL (15 min) — the ONLY thing POST /api/share/[token]/sign
    // will accept as proof the homeowner passed OTP. `path: "/"` (not scoped
    // to /share/[token]) because it must also reach /api/share/[token]/sign,
    // a DIFFERENT URL prefix Next's routing gives no shared parent path with
    // /share/[token] — see src/modules/contract/otp.ts's `issueSigningGrant`
    // docstring: the grant is cryptographically bound to this proposal id
    // regardless of which paths the cookie happens to be sent on.
    response.cookies.set(SIGNING_GRANT_COOKIE_NAME, result.grant, {
      httpOnly: true,
      secure: env.NODE_ENV === "production",
      sameSite: "lax",
      path: "/",
      maxAge: SIGNING_GRANT_TTL_SECONDS,
    });
    return response;
  } catch (error) {
    if (error instanceof OtpDomainError) {
      return NextResponse.json({ error: error.message, code: error.code, state: error.state }, { status: statusForCode(error.code) });
    }
    throw error;
  }
}
