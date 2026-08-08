import type { ReactNode } from "react";

/**
 * Public, unauthenticated shell for homeowner share links (T021 stub — full
 * proposal rendering lands with T040/T046). Mobile-first single column;
 * this layout must NEVER render other-company identifiers (no
 * leadId/companyId/token echoed into the DOM) — see
 * src/modules/proposal/share.ts's `resolveShareToken` for the (currently
 * stubbed) tenant resolution this shell intentionally does not perform yet.
 * No custom visual identity — restrained neutral UI only, same placeholder
 * tokens as the rest of the app (src/app/globals.css).
 */
export default function ShareLayout({ children }: { children: ReactNode }) {
  return (
    <div className="mx-auto flex min-h-screen w-full max-w-md flex-col bg-background p-4 text-foreground">
      {children}
    </div>
  );
}
