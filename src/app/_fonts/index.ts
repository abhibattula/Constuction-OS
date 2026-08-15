import localFont from "next/font/local";

/**
 * The Counter Ticket's three voices, self-hosted (latin subset, woff2) so
 * `pnpm build` never reaches the network and no third-party font host sees a
 * homeowner's request for their own proposal.
 *
 * - Big Shoulders Display — condensed trade gothic. Ticket mastheads, section
 *   heads, stamps. Variable 400-800 in one 35KB file.
 * - Libre Franklin — the American printed-form workhorse. UI and body.
 * - Courier Prime — typewriter. Every value "typed into the ruled blanks":
 *   money, quantities, dates, ids, codes.
 *
 * `display: "swap"` everywhere: a contractor on a truck laptop reads the ticket
 * immediately in the fallback and it re-sets when the face lands. `adjustFontFallback`
 * is left on (the default) so that re-set does not move the ruled lines.
 */

export const displayFont = localFont({
  src: [{ path: "./big-shoulders-display-latin-var.woff2", weight: "400 800", style: "normal" }],
  display: "swap",
  variable: "--font-display",
  fallback: ["ui-sans-serif", "system-ui", "sans-serif"],
});

export const uiFont = localFont({
  src: [{ path: "./libre-franklin-latin-var.woff2", weight: "400 700", style: "normal" }],
  display: "swap",
  variable: "--font-ui",
  fallback: ["ui-sans-serif", "system-ui", "sans-serif"],
});

export const dataFont = localFont({
  src: [
    { path: "./courier-prime-latin-400.woff2", weight: "400", style: "normal" },
    { path: "./courier-prime-latin-700.woff2", weight: "700", style: "normal" },
  ],
  display: "swap",
  variable: "--font-data",
  fallback: ["ui-monospace", "SFMono-Regular", "monospace"],
});

/** Every font variable, for the `<html>` element in the root layout. */
export const fontVariables = `${displayFont.variable} ${uiFont.variable} ${dataFont.variable}`;
