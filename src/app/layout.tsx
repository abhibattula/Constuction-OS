import type { Metadata } from "next";
import "./globals.css";
import { hasIntegration } from "@/lib/env";

export const metadata: Metadata = {
  title: "Construction OS",
  description: "Estimate-to-cash for roofing contractors.",
};

/**
 * `@clerk/nextjs`'s `ClerkProvider` is imported lazily and only rendered
 * when Clerk is configured (same pattern as src/middleware.ts and
 * src/lib/auth.ts) — the root layout wraps EVERY route, so evaluating
 * ClerkProvider unconditionally would break the zero-env-vars boot
 * requirement. `<SignIn />` (src/app/sign-in/page.tsx) needs a
 * `ClerkProvider` ancestor to function, hence wiring it here rather than
 * scoped to a single route.
 */
export default async function RootLayout({
  children,
}: Readonly<{
  children: React.ReactNode;
}>) {
  if (!hasIntegration("clerk")) {
    return (
      <html lang="en">
        <body>{children}</body>
      </html>
    );
  }

  const { ClerkProvider } = await import("@clerk/nextjs");
  return (
    <ClerkProvider>
      <html lang="en">
        <body>{children}</body>
      </html>
    </ClerkProvider>
  );
}
