import type { ReactNode } from "react";
import Link from "next/link";
import { redirect } from "next/navigation";
import { AuthError, requireSession } from "@/lib/auth";

/**
 * MVP office destinations (spec: leads, customers, properties, estimates,
 * proposals, settings). Most target pages don't exist yet — link them
 * anyway; Next renders its default 404 until the later tasks land each
 * route. Settings is owner_office-only (rendered conditionally below).
 */
const NAV_ITEMS = [
  { href: "/", label: "Dashboard" },
  { href: "/leads", label: "Leads" },
  { href: "/customers", label: "Customers" },
  { href: "/properties", label: "Properties" },
  { href: "/estimates", label: "Estimates" },
  { href: "/proposals", label: "Proposals" },
] as const;

const NAV_LINK_CLASS =
  "block rounded-default px-2 py-1.5 text-sm text-foreground/80 hover:bg-muted hover:text-foreground " +
  "focus-visible:outline focus-visible:outline-2 focus-visible:outline-accent focus-visible:outline-offset-2";

/**
 * Authenticated office shell (T020): every route under src/app/(office)/
 * requires a session — `requireSession()` redirects to `/sign-in` when
 * there isn't one, whether that's because Clerk rejected the request or
 * (no-keys dev mode) DEV_COMPANY_ID/DEV_USER_EMAIL are unset. This is the
 * app's own auth gate, independent of Clerk middleware's edge-level
 * protection (see src/middleware.ts) — the two are complementary, not
 * redundant: this one also runs during static generation with zero env
 * vars, producing a clean build-time redirect rather than a crash.
 *
 * Settings is gated to `owner_office` via a plain role comparison here for
 * nav *visibility*; the real /settings page (a later task) is the one that
 * must call `requireRole("owner_office")` itself — a hidden nav link is not
 * an access control boundary.
 */
export default async function OfficeLayout({ children }: { children: ReactNode }) {
  let session;
  try {
    session = await requireSession();
  } catch (error) {
    if (error instanceof AuthError) {
      redirect("/sign-in");
    }
    throw error;
  }

  const isOwner = session.role === "owner_office";

  return (
    <div className="flex min-h-screen flex-col bg-background text-foreground md:flex-row">
      <a
        href="#office-main"
        className="sr-only focus-visible:not-sr-only focus-visible:absolute focus-visible:z-50 focus-visible:m-2 focus-visible:rounded-default focus-visible:bg-background focus-visible:p-2 focus-visible:text-foreground focus-visible:outline focus-visible:outline-2 focus-visible:outline-accent"
      >
        Skip to content
      </a>
      <nav
        aria-label="Primary"
        className="flex shrink-0 flex-col gap-1 border-b border-muted p-4 md:w-56 md:border-b-0 md:border-r"
      >
        <span className="mb-2 px-2 text-sm font-semibold">Construction OS</span>
        <ul className="flex flex-col gap-1">
          {NAV_ITEMS.map((item) => (
            <li key={item.href}>
              <Link href={item.href} className={NAV_LINK_CLASS}>
                {item.label}
              </Link>
            </li>
          ))}
          {isOwner && (
            <li>
              <Link href="/settings" className={NAV_LINK_CLASS}>
                Settings
              </Link>
            </li>
          )}
        </ul>
      </nav>
      <main id="office-main" className="flex-1 p-6">
        {children}
      </main>
    </div>
  );
}
