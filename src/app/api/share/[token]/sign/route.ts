/**
 * `POST /api/share/{shareToken}/sign` (contracts/api.md, T049): requires a
 * valid signing-grant cookie (issued by .../otp/verify) + `option_selected`
 * state. Creates the `contract` row on first call, then either initiates
 * Dropbox Sign embedded signing (config-gated — finalizes later via the
 * webhook + src/jobs/signing.ts) or the NATIVE fallback: a first call with
 * no body returns `{provider: "native", awaitingCapture: true}` (render the
 * typed-name + ESIGN-consent capture step); a second call with
 * `{signerName, consent}` finalizes synchronously through the SAME
 * provider-agnostic finalize function the webhook path uses. Public route
 * (src/middleware.ts's PUBLIC_ROUTES) — token-capability auth only.
 */
import { NextResponse } from "next/server";
import { z } from "zod";
import { hasIntegration } from "@/lib/env";
import { extractCookieValue, SIGNING_GRANT_COOKIE_NAME } from "@/modules/contract/otp";
import { SignDomainError, startOrFinalizeSigning } from "@/modules/contract/sign";

interface RouteParams {
  params: Promise<{ token: string }>;
}

const captureSchema = z.object({ signerName: z.string().optional(), consent: z.boolean().optional() });

function statusForCode(code: SignDomainError["code"]): number {
  switch (code) {
    case "not_found":
      return 404;
    case "terminal":
      return 409;
    case "wrong_state":
      return 409;
    case "invalid_grant":
      return 401;
    case "consent_required":
      return 400;
    case "deposit_not_configured":
      return 409;
    case "proposal_superseded":
      return 409;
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

  let parsed: z.infer<typeof captureSchema>;
  try {
    parsed = captureSchema.parse(json ?? {});
  } catch (error) {
    if (error instanceof z.ZodError) {
      return NextResponse.json({ error: "invalid request body", issues: error.issues }, { status: 400 });
    }
    throw error;
  }
  const nativeCapture =
    parsed.signerName !== undefined || parsed.consent !== undefined
      ? { signerName: parsed.signerName ?? "", consent: parsed.consent ?? false }
      : undefined;

  const signingGrantCookie = extractCookieValue(request.headers.get("cookie"), SIGNING_GRANT_COOKIE_NAME);

  try {
    const result = await startOrFinalizeSigning({ token, signingGrantCookie, nativeCapture });
    return NextResponse.json({ ok: true, ...result }, { status: 200 });
  } catch (error) {
    if (error instanceof SignDomainError) {
      return NextResponse.json({ error: error.message, code: error.code, state: error.state }, { status: statusForCode(error.code) });
    }
    throw error;
  }
}
