import type { ReactNode } from "react";

/**
 * Public, unauthenticated shell for homeowner share links (T021 stub;
 * real proposal rendering landed with T040/T042 — select/sign/pay actions
 * are still US2 scope). Mobile-first single column; this layout must NEVER
 * render other-company identifiers (no leadId/companyId/token echoed into
 * the DOM) — see src/modules/proposal/share.ts's `resolveShareToken`, whose
 * ONLY access control is the token itself (no session exists here).
 *
 * VISUALLY this is the homeowner's CANARY COPY: the same ruled ticket the
 * contractor works from, printed on the customer's sheet. That is the trust
 * message the carbon-copy world exists to carry — your copy is identical,
 * nothing is hidden. The stock behind it stays neutral so the canary sheet
 * reads as a document handed to you rather than as a themed web page.
 */
export default function ShareLayout({ children }: { children: ReactNode }) {
  return (
    <div className="min-h-screen bg-ground-sunk px-3 py-4 text-ink sm:px-6 sm:py-8">
      <div className="mx-auto flex w-full max-w-md flex-col sm:max-w-lg">{children}</div>
    </div>
  );
}
