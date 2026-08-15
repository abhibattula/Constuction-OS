"use client";

import { useEffect, useRef, type ReactNode } from "react";

/**
 * Polish audit I14: asynchronous state changes are neither announced nor
 * focused.
 *
 * Four `router.refresh()` pollers mutate their page silently, and every
 * "swap the form for a confirmation" pattern unmounts the element holding
 * focus and mounts a fresh `<p role="status">` in its place — so focus falls
 * back to `<body>` and a live region injected in the same paint as its content
 * announces unreliably across NVDA/JAWS. On the ESIGN and deposit moments that
 * means a homeowner can get neither focus nor announcement at the exact
 * instant something irreversible happened.
 *
 * One pattern, applied at every site:
 *
 *   <Announce>{done ? <Outcome>…</Outcome> : null}</Announce>
 *
 * `Announce` is mounted BEFORE the change and then filled, which is what makes
 * the announcement reliable. `Outcome` takes focus when it appears, so the
 * keyboard user lands on the result instead of the top of the document.
 */

/**
 * A live region that is present from first render and filled later. Render it
 * unconditionally — an empty one costs nothing and is the whole point.
 */
export function Announce({
  children,
  className,
  assertive = false,
}: {
  children?: ReactNode;
  className?: string;
  /** Only for outcomes a user must not miss mid-task (a failed payment). */
  assertive?: boolean;
}) {
  return (
    <div
      role="status"
      aria-live={assertive ? "assertive" : "polite"}
      aria-atomic="true"
      className={className}
    >
      {children}
    </div>
  );
}

/** The result itself: takes focus on mount so the reader's position follows the outcome. */
export function Outcome({ children, className }: { children: ReactNode; className?: string }) {
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    ref.current?.focus();
  }, []);
  return (
    <div ref={ref} tabIndex={-1} className={className}>
      {children}
    </div>
  );
}

/**
 * A field-level failure, tied to its input (polish audit I13(b)): give the
 * input `aria-invalid` and `aria-describedby={id}`, and render this next to it
 * rather than in a panel footer.
 */
export function FieldError({ id, children }: { id: string; children: ReactNode }) {
  return (
    <p id={id} className="t-data text-xs text-stamp-text">
      {children}
    </p>
  );
}

/**
 * Move focus to the control that failed after a submit is rejected. Pass a
 * changing token (the error message) so a second identical failure still
 * re-focuses.
 */
export function useFocusOnError(
  ref: { current: HTMLElement | null },
  error: string | null,
): void {
  useEffect(() => {
    if (error) ref.current?.focus();
  }, [error, ref]);
}
