/**
 * `POST /api/share/{shareToken}/pay` (contracts/api.md, T051): requires a
 * signed contract; creates (or idempotently resumes) a direct-charge
 * PaymentIntent on the company's connected Stripe account for
 * `deposit_due_cents`, returning its client secret. Public route
 * (src/middleware.ts's PUBLIC_ROUTES) — token-capability auth only, same
 * sanctioned pattern src/modules/proposal/share-actions.ts documents.
 *
 * NEVER returns a fake/simulated success — when Stripe or the connected
 * account isn't ready, this 503s with an honest reason code (constitution:
 * money is never simulated).
 */
import { NextResponse } from "next/server";
import { hasIntegration } from "@/lib/env";
import { PayDomainError, createOrResumeDepositIntent } from "@/modules/payment/pay";

interface RouteParams {
  params: Promise<{ token: string }>;
}

function statusForCode(code: PayDomainError["code"]): number {
  switch (code) {
    case "not_found":
      return 404;
    case "wrong_state":
      return 409;
    case "already_paid":
      return 409;
    case "stripe_not_configured":
      return 503;
    case "connect_not_ready":
      return 503;
    case "no_deposit_due":
      return 409;
    case "rate_limited":
      return 429;
    case "concurrent_attempt":
      return 409;
  }
}

export async function POST(_request: Request, { params }: RouteParams): Promise<Response> {
  if (!hasIntegration("database")) {
    return NextResponse.json({ error: "database is not configured" }, { status: 503 });
  }

  const { token } = await params;

  try {
    const result = await createOrResumeDepositIntent(token);
    return NextResponse.json(
      {
        ok: true,
        clientSecret: result.clientSecret,
        accountId: result.accountId,
        amountCents: result.amountCents,
        paymentId: result.paymentId,
      },
      { status: 200 },
    );
  } catch (error) {
    if (error instanceof PayDomainError) {
      return NextResponse.json({ error: error.message, code: error.code, state: error.state }, { status: statusForCode(error.code) });
    }
    throw error;
  }
}
