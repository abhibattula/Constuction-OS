/**
 * Root middleware (lives in src/ because the app directory does — Next
 * requires middleware.ts alongside app/).
 *
 * - Clerk keys present: clerkMiddleware protects everything except the
 *   public surface — `/`, `/sign-in`, `/share/*`, `/api/share/*`,
 *   `/forms/*`, `/api/forms/*`, `/api/webhooks/*`, `/api/inngest`.
 *   `/api/share/*` (T047: select-option, question) is listed alongside
 *   `/share/*` because BOTH are the same token-capability-only homeowner
 *   surface — no Clerk session ever exists there (src/modules/proposal/
 *   share-actions.ts's docstring). `/api/forms/*` (T058's hosted lead form
 *   POST route) is listed SEPARATELY from `/forms/*` — despite looking
 *   like the same feature, `/forms(.*)` and `/api/forms(.*)` are two
 *   UNRELATED path prefixes to the route matcher (code review fix round 1,
 *   CRITICAL 1: this repo previously listed only `/forms(.*)`, which does
 *   NOT match `/api/forms/...` — every anonymous homeowner form submission
 *   404'd on `auth.protect()` in any Clerk-configured deploy; caught only
 *   because this sandbox has no Clerk keys, so the bug was invisible
 *   locally). `src/middleware.test.ts` pins both prefixes independently so
 *   this can't regress silently again. `/` is listed DELIBERATELY (it is
 *   now the office dashboard, src/app/(office)/page.tsx): this app
 *   implements its own sign-in UX (src/app/sign-in — dual Clerk/dev-mode
 *   rendering) rather than Clerk's default hosted redirect, so `/`'s auth
 *   gate is the (office) layout's own `requireSession()` +
 *   `redirect("/sign-in")` (src/app/(office)/layout.tsx), not
 *   `auth.protect()` here. `/sign-in` itself must be public so Clerk's
 *   middleware never intercepts it before our page can render. FUTURE
 *   office routes (src/app/(office)/leads, /customers, ...) are NOT yet
 *   listed here — they don't exist yet, so today they simply 404 under the
 *   catch-all `auth.protect()` for an unauthenticated Clerk-configured
 *   visitor. Whoever adds a route there should add it to PUBLIC_ROUTES too
 *   (matching `/`'s treatment) if it should use the same
 *   layout-level-redirect pattern instead of Clerk's default hosted
 *   sign-in.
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

/** Exported for src/middleware.test.ts — pins the exact public/private split against Clerk's own route matcher (CRITICAL 1 regression guard). */
export const PUBLIC_ROUTES = [
  "/",
  "/sign-in(.*)",
  "/share(.*)",
  "/api/share(.*)",
  "/forms(.*)",
  "/api/forms(.*)",
  // The two destinations the hosted lead form's SMS consent disclosure links
  // to (src/lib/consent-copy.ts). A homeowner reading them has no session and
  // never will — a Clerk redirect here would be the same dead end the 404
  // was.
  "/privacy-policy(.*)",
  "/terms(.*)",
  "/api/webhooks(.*)",
  "/api/inngest(.*)",
];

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
