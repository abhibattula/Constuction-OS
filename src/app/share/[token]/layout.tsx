import type { ReactNode } from "react";

/**
 * Public, unauthenticated shell for homeowner share links (T021 stub;
 * real proposal rendering landed with T040/T042 — select/sign/pay actions
 * are still US2 scope). Mobile-first single column; this layout must NEVER
 * render other-company identifiers (no leadId/companyId/token echoed into
 * the DOM) — see src/modules/proposal/share.ts's `resolveShareToken`, whose
 * ONLY access control is the token itself (no session exists here). No
 * custom visual identity — restrained neutral UI only, same placeholder
 * tokens as the rest of the app (src/app/globals.css).
 */
export default function ShareLayout({ children }: { children: ReactNode }) {
  return (
    <div className="mx-auto flex min-h-screen w-full max-w-md flex-col bg-background p-4 text-foreground">
      {children}
    </div>
  );
}
