"use server";

import { headers } from "next/headers";
import { redirect } from "next/navigation";
import { AuthError, requireRole } from "@/lib/auth";
import { refreshConnectStatus, startConnectOnboarding } from "@/modules/payment/connect";

const PATH = "/settings/payments";

async function requireOwnerOrRedirect() {
  try {
    return await requireRole("owner_office");
  } catch (error) {
    if (error instanceof AuthError) {
      redirect(error.reason === "unauthenticated" ? "/sign-in" : "/");
    }
    throw error;
  }
}

/**
 * This app has no configured "canonical base URL" env var (every other href
 * in the codebase — e.g. src/modules/notifications — is deliberately
 * relative, since it's rendered inside this same app). Stripe Account Links
 * are the one place an ABSOLUTE `refresh_url`/`return_url` is required
 * (Stripe redirects the owner's browser away to Stripe-hosted onboarding and
 * back) — derived from the incoming request's own `Host`/`X-Forwarded-*`
 * headers (`next/headers`), the standard Next.js Server Action way to learn
 * "what origin is this app being served from" without a new env var.
 */
async function requestOrigin(): Promise<string> {
  const h = await headers();
  const proto = h.get("x-forwarded-proto") ?? "http";
  const host = h.get("x-forwarded-host") ?? h.get("host") ?? "localhost:3000";
  return `${proto}://${host}`;
}

/**
 * "Connect with Stripe" (T050): creates the company's Connect Standard
 * account on first call (idempotent thereafter), then redirects the owner's
 * browser straight to Stripe's hosted Account Link onboarding flow.
 */
export async function startOnboardingAction(): Promise<void> {
  const session = await requireOwnerOrRedirect();
  const origin = await requestOrigin();

  const { url } = await startConnectOnboarding(session, {
    refreshUrl: `${origin}${PATH}`,
    returnUrl: `${origin}${PATH}?onboarded=1`,
  });

  redirect(url);
}

/** "Refresh status" (T050): re-fetches `charges_enabled`/`details_submitted` from Stripe — a manual complement to the `account.updated` webhook for "I just finished onboarding, why hasn't this updated yet" moments. */
export async function refreshStatusAction(): Promise<void> {
  const session = await requireOwnerOrRedirect();

  try {
    await refreshConnectStatus(session);
  } catch (error) {
    const message = error instanceof Error ? error.message : "Could not refresh Stripe status.";
    redirect(`${PATH}?error=${encodeURIComponent(message)}`);
  }

  redirect(PATH);
}
