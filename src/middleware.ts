/**
 * Root middleware (lives in src/ because the app directory does — Next
 * requires middleware.ts alongside app/).
 *
 * - Clerk keys present: clerkMiddleware protects everything except the
 *   public surface — `/`, `/share/*`, `/forms/*`, `/api/webhooks/*`,
 *   `/api/inngest` (office UI will live under /(office) and is covered by
 *   the catch-all protection).
 * - Keys absent (dev/no-keys mode): transparent pass-through, so the app
 *   runs with zero env vars.
 *
 * @clerk/nextjs is imported lazily and only when keys are present, so the
 * build never evaluates Clerk without configuration. Reads process.env
 * directly (not src/lib/env.ts) to keep the edge bundle lean; the key
 * check mirrors `hasIntegration("clerk")` exactly.
 */
import { NextResponse } from "next/server";
import type { NextFetchEvent, NextRequest } from "next/server";

const PUBLIC_ROUTES = ["/", "/share(.*)", "/forms(.*)", "/api/webhooks(.*)", "/api/inngest(.*)"];

function clerkConfigured(): boolean {
  return Boolean(process.env.CLERK_PUBLISHABLE_KEY && process.env.CLERK_SECRET_KEY);
}

type MiddlewareHandler = (
  request: NextRequest,
  event: NextFetchEvent,
) => Response | null | undefined | void | Promise<Response | null | undefined | void>;

let clerkHandler: Promise<MiddlewareHandler> | null = null;

async function loadClerkMiddleware(): Promise<MiddlewareHandler> {
  const { clerkMiddleware, createRouteMatcher } = await import("@clerk/nextjs/server");
  const isPublicRoute = createRouteMatcher(PUBLIC_ROUTES);
  return clerkMiddleware(
    async (auth, request) => {
      if (!isPublicRoute(request)) {
        await auth.protect();
      }
    },
    {
      // Keys passed explicitly: the env contract (src/lib/env.ts) defines
      // CLERK_PUBLISHABLE_KEY, and Clerk's default lookup expects the
      // NEXT_PUBLIC_-prefixed variable instead.
      publishableKey: process.env.CLERK_PUBLISHABLE_KEY,
      secretKey: process.env.CLERK_SECRET_KEY,
    },
  );
}

export default function middleware(request: NextRequest, event: NextFetchEvent) {
  if (!clerkConfigured()) {
    return NextResponse.next();
  }
  clerkHandler ??= loadClerkMiddleware();
  return clerkHandler.then((handler) => handler(request, event));
}

export const config = {
  matcher: [
    // Skip Next.js internals and static assets unless referenced in search params.
    "/((?!_next|[^?]*\\.(?:html?|css|js(?!on)|jpe?g|webp|png|gif|svg|ttf|woff2?|ico|csv|docx?|xlsx?|zip|webmanifest)).*)",
    // Always run for API routes.
    "/(api|trpc)(.*)",
  ],
};
