import { hasIntegration } from "@/lib/env";

/**
 * Sign-in landing (T020): where the (office) layout redirects an
 * unauthenticated visitor. Renders Clerk's `<SignIn />` when Clerk is
 * configured; otherwise a dev-mode explainer, since `getDevSession`
 * (src/lib/auth.ts) needs `DEV_COMPANY_ID`/`DEV_USER_EMAIL` set to mint a
 * synthetic session locally. `@clerk/nextjs` is imported lazily and only
 * when keys are present, same pattern as src/middleware.ts and
 * src/lib/auth.ts, so this route renders fine with zero env vars.
 */
export default async function SignInPage() {
  if (hasIntegration("clerk")) {
    const { SignIn } = await import("@clerk/nextjs");
    return (
      <main className="flex min-h-screen items-center justify-center bg-background p-6 text-foreground">
        <SignIn />
      </main>
    );
  }

  return (
    <main className="mx-auto flex min-h-screen max-w-md flex-col justify-center gap-4 bg-background p-6 text-foreground">
      <h1 className="text-xl font-semibold">Sign in (dev mode)</h1>
      <p className="text-sm text-foreground/70">
        Clerk is not configured in this environment. Set <code>DEV_COMPANY_ID</code> and{" "}
        <code>DEV_USER_EMAIL</code> (optionally <code>DEV_USER_ROLE</code>) in your local environment
        to get a synthetic session — see quickstart.md.
      </p>
    </main>
  );
}
