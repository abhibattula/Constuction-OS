import { hasIntegration } from "@/lib/env";

/**
 * Sign-in landing (T020): where the (office) layout redirects an
 * unauthenticated visitor. Renders Clerk's `<SignIn />` when Clerk is
 * configured; otherwise a dev-mode explainer, since `getDevSession`
 * (src/lib/auth.ts) needs `DEV_COMPANY_ID`/`DEV_USER_EMAIL` set to mint a
 * synthetic session locally. `@clerk/nextjs` is imported lazily and only
 * when keys are present, same pattern as src/middleware.ts and
 * src/lib/auth.ts, so this route renders fine with zero env vars.
 *
 * The first thing anyone sees of this product is a blank counter ticket on the
 * pad: masthead, double rule, and the one thing to do.
 */
export default async function SignInPage() {
  if (hasIntegration("clerk")) {
    const { SignIn } = await import("@clerk/nextjs");
    return (
      <main className="flex min-h-screen items-center justify-center bg-ground-sunk p-6 text-ink">
        <SignIn />
      </main>
    );
  }

  return (
    <main className="flex min-h-screen items-center justify-center bg-ground-sunk p-6 text-ink">
      <div className="w-full max-w-md border border-edge bg-ground-raised">
        <div className="ticket-head flex items-baseline justify-between gap-3 px-5 py-4">
          <span className="t-display text-xl leading-none">Construction OS</span>
          <span className="t-data text-xs uppercase text-ink-soft">Dev mode</span>
        </div>
        <div className="flex flex-col gap-3 px-5 py-6">
          <h1 className="t-display text-2xl">Sign in</h1>
          <p className="text-sm leading-relaxed text-ink-soft">
            Clerk is not configured in this environment. Set <code className="t-data text-ink">DEV_COMPANY_ID</code> and{" "}
            <code className="t-data text-ink">DEV_USER_EMAIL</code> (optionally{" "}
            <code className="t-data text-ink">DEV_USER_ROLE</code>) in your local environment to get a synthetic
            session — see quickstart.md.
          </p>
        </div>
        <div aria-hidden="true" className="ruled-blank h-24 border-t border-dashed border-pencil" />
      </div>
    </main>
  );
}
