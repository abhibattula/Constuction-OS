"use client";

import { useEffect, useRef } from "react";
import { IconAttention } from "./icons";

/**
 * The red-stamped problem block, and the fix for polish audit I13(a).
 *
 * Roughly a dozen office pages surface failures through a `?error=` redirect.
 * Rendered as a plain server `<p role="alert">`, assistive tech never spoke it:
 * `role="alert"` only fires on DOM insertion AFTER load, and the App Router's
 * soft navigation does not reset focus — so a screen-reader user pressed
 * "Approve", the page re-rendered nearly identically, and the action appeared
 * to have silently done nothing (WCAG 3.3.1 / 4.1.3).
 *
 * This keeps the message in the SERVER-rendered HTML (so it is still readable
 * with JS off, and still readable by anyone who never gets to hydration), and
 * on mount moves focus onto it. Focus lands on the problem, so the message is
 * announced and the keyboard user is already standing where the recovery is.
 * `aria-live="assertive"` covers a later client-side change of the message.
 */
export function ErrorNotice({
  children,
  heading = "Stopped",
  className,
}: {
  children: React.ReactNode;
  /** What the stamp says. Name the class of problem, not the mechanism. */
  heading?: string;
  className?: string;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const message = typeof children === "string" ? children : undefined;

  useEffect(() => {
    ref.current?.focus();
  }, [message]);

  return (
    <div
      ref={ref}
      tabIndex={-1}
      role="alert"
      aria-live="assertive"
      className={`border border-stamp bg-stamp-wash ${className ?? ""}`}
    >
      <p className="t-label flex items-center gap-2 border-b border-stamp bg-stamp px-3 py-1.5 text-stamp-ink">
        <IconAttention className="h-3.5 w-3.5" />
        {heading}
      </p>
      <div className="px-3 py-2.5 text-sm text-ink">{children}</div>
    </div>
  );
}
