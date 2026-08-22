import type { ReactNode } from "react";
import { redirect } from "next/navigation";
import { AuthError, requireSession, seesWholeCompany } from "@/lib/auth";
import { OfficeNav, type NavItem } from "./nav";

/**
 * The office destinations that EXIST. Every entry here is a shipped route —
 * this nav is on every screen, so a link that 404s is a defect on every
 * screen, not a placeholder.
 *
 * `/customers` was in this list and had no route module (review, additional
 * defect 1). It is removed rather than built: no task in this slice creates a
 * customers surface (tasks.md's only customer work is T069's CSV import), and
 * `customer` carries neither `assigned_user_id` nor `created_by`, so a
 * customers list would first need an FR-021 visibility rule decided in the
 * domain layer. Customers are reachable today through Leads and Properties.
 * Settings is owner_office-only (appended conditionally below).
 */
const NAV_ITEMS: readonly NavItem[] = [
  { href: "/", label: "Today" },
  { href: "/leads", label: "Leads" },
  { href: "/properties", label: "Properties" },
  { href: "/estimates", label: "Estimates" },
  { href: "/proposals", label: "Proposals" },
] as const;

const ROLE_LABELS: Record<string, string> = {
  owner_office: "Owner",
  sales: "Sales",
};

const dateFormatter = new Intl.DateTimeFormat("en-US", { dateStyle: "medium" });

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
 *
 * VISUALLY: the office is the contractor's own working copy of the ticket —
 * the pad's spine down the left on a desk or truck laptop, folded into a strip
 * of index tabs under the masthead on a phone. Everything the homeowner will
 * ever see is printed on canary further down the money path; nothing on this
 * shell is.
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
  // Bids is drawn only for the roles the bidding domain will answer:
  // `sales` is on neither side of a bid package (data-model.md section 8),
  // and a tab whose every destination refuses is worse than no tab. The
  // predicate is the exported one, never a restated role list.
  const items: NavItem[] = [
    ...NAV_ITEMS,
    // Opportunities and Bids are drawn for the same roles and by the same
    // predicate: a pursue decision on a solicitation creates a bid package, so
    // a seat that can reach one can reach the other. `sales` reaches neither,
    // and a tab whose every destination refuses is worse than no tab.
    ...(seesWholeCompany(session.role) ? [{ href: "/opportunities", label: "Opportunities" }] : []),
    ...(seesWholeCompany(session.role) ? [{ href: "/bids", label: "Bids" }] : []),
    ...(isOwner ? [{ href: "/settings", label: "Settings" }] : []),
  ];

  return (
    <div className="flex min-h-screen flex-col bg-ground text-ink md:flex-row">
      <a
        href="#office-main"
        className="t-btn-stamp sr-only focus-visible:not-sr-only focus-visible:absolute focus-visible:left-2 focus-visible:top-2 focus-visible:z-50"
      >
        Skip to content
      </a>

      <div className="shrink-0 border-b border-edge bg-ground-sunk md:w-60 md:border-b-0 md:border-r">
        <div className="ticket-head flex items-baseline justify-between gap-2 px-4 py-3 md:flex-col md:items-start md:gap-1">
          <span className="t-display text-xl leading-none">Construction OS</span>
          <span className="t-data text-[0.6875rem] uppercase text-ink-soft">
            {ROLE_LABELS[session.role] ?? session.role} · {dateFormatter.format(new Date())}
          </span>
        </div>
        <nav aria-label="Primary" className="p-2">
          <OfficeNav items={items} />
        </nav>
      </div>

      {/*
        `tabIndex={-1}` is what makes the skip link above actually skip
        (known-limitations 9.3, the half that was still open). A `<main>` is
        not focusable by default, so Safari scrolls to the fragment and leaves
        focus where it was — the next Tab returns the keyboard user to the top
        of the nav rail they had just asked to skip. Negative, so it is a
        programmatic focus target and never a tab stop of its own.
      */}
      <main id="office-main" tabIndex={-1} className="min-w-0 flex-1 p-4 sm:p-6">
        {children}
      </main>
    </div>
  );
}
