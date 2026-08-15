import type { ReactNode } from "react";
import { redirect } from "next/navigation";
import { AuthError, requireRole } from "@/lib/auth";

/**
 * Settings is owner_office-only. The (office) layout only hides the nav
 * link for non-owners (src/app/(office)/layout.tsx: "a hidden nav link is
 * not an access control boundary") — THIS layout is the actual boundary
 * for every route under /settings, real access control, not just
 * visibility. Every settings page (and, per group-G-brief.md, every
 * settings mutation too, for defense in depth) sits behind this.
 */
export default async function SettingsLayout({ children }: { children: ReactNode }) {
  try {
    await requireRole("owner_office");
  } catch (error) {
    if (error instanceof AuthError) {
      redirect(error.reason === "unauthenticated" ? "/sign-in" : "/");
    }
    throw error;
  }

  return <div className="flex flex-col gap-6">{children}</div>;
}
