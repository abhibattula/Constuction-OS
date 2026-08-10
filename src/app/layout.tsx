import type { Metadata, Viewport } from "next";
import "./globals.css";
import { fontVariables } from "./_fonts";
import { hasIntegration } from "@/lib/env";

export const metadata: Metadata = {
  title: "Construction OS",
  description: "Estimate-to-cash for roofing contractors.",
};

export const viewport: Viewport = {
  // The ticket is printed on stock in daylight and on the carbon sheet at
  // night; tell the browser chrome which sheet it is sitting on.
  themeColor: [
    { media: "(prefers-color-scheme: light)", color: "#FBFAF7" },
    { media: "(prefers-color-scheme: dark)", color: "#191713" },
  ],
};

/**
 * The direction contract (Impeccable new-work §5). It is emitted as a real
 * HTML comment at the top of every document — office, share and forms all
 * descend from this layout — so the world's terms survive the production build
 * and can be audited from the shipped markup rather than from a source file.
 * React only emits comment nodes through `dangerouslySetInnerHTML`, hence the
 * hidden wrapper; grep the built output for the seed key to confirm it lands.
 */
const DIRECTION_CONTRACT = `<!--
THESIS: Every money document here is one carbon-copy triplicate — AI drafts in pencil, only a human makes it ink. Refuses the category's blue-grey CRM of KPI tiles and status pills.
OWN-WORLD: Ticket stock #FBFAF7, carbon ink #23211C, pencil graphite #6E6A61, stamp red #C8372D, canary #F2D678 (the customer's copy), pink #EFC3BD (the record copy). Big Shoulders mastheads, Libre Franklin body, Courier Prime typed into the ruled blanks. Square-cut sheets, hairline rules, rubber stamps, perforated stubs.
STORY: The contractor reads what needs attention as numbered ruled lines with the action at the right margin; the homeowner receives an identical canary copy and signs it.
FIRST VIEWPORT: Masthead strip (company, date, ticket no.) over WHAT NEEDS ATTENTION — numbered ruled lines, stamped state, action at the right margin, counter-tape totals rail alongside. No tiles.
FORM: The Counter Ticket — candidate 3 of 7, seed key 0a74987a.
FINISH: unreviewed and undocumented is unfinished; this build ends with the finish review, the verdict, and DESIGN.md
-->`;

function Document({ children }: { children: React.ReactNode }) {
  return (
    <html lang="en" className={fontVariables}>
      <body>
        <div hidden dangerouslySetInnerHTML={{ __html: DIRECTION_CONTRACT }} />
        {children}
      </body>
    </html>
  );
}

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
    return <Document>{children}</Document>;
  }

  const { ClerkProvider } = await import("@clerk/nextjs");
  return (
    <ClerkProvider>
      <Document>{children}</Document>
    </ClerkProvider>
  );
}
