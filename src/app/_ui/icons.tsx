import type { SVGProps } from "react";

/**
 * The ticket's drawn marks.
 *
 * One stroke system for the whole product: a 24-unit grid, 1.75 stroke, BUTT
 * caps and MITER joins — the square-cornered geometry of a printed form, not
 * the rounded strokes of a generic icon set. Nothing here is a unicode glyph
 * or an emoji standing in for an icon.
 *
 * Every icon is `aria-hidden` by construction: an icon in this product never
 * carries meaning on its own, it always sits beside the words that do.
 */

type IconProps = Omit<SVGProps<SVGSVGElement>, "children">;

function Mark({ className = "h-4 w-4", ...props }: IconProps) {
  return (
    <svg
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.75}
      strokeLinecap="butt"
      strokeLinejoin="miter"
      aria-hidden="true"
      focusable="false"
      className={className}
      {...props}
    />
  );
}

/** Back up the ticket trail. */
export function IconBack(props: IconProps) {
  return (
    <Mark {...props}>
      <path d="M20 12H4" />
      <path d="M10 6 4 12l6 6" />
    </Mark>
  );
}

/** A checked box — the mark a human makes when a line is verified. */
export function IconCheck(props: IconProps) {
  return (
    <Mark {...props}>
      <path d="m4 12 5 5L20 6" />
    </Mark>
  );
}

/** Struck out — a voided line. */
export function IconVoid(props: IconProps) {
  return (
    <Mark {...props}>
      <path d="M5 5 19 19" />
      <path d="M19 5 5 19" />
    </Mark>
  );
}

/** A second copy of the sheet. */
export function IconCopy(props: IconProps) {
  return (
    <Mark {...props}>
      <path d="M9 3h12v12" />
      <path d="M3 9h12v12H3z" />
    </Mark>
  );
}

/** Another line on the ticket. */
export function IconPlus(props: IconProps) {
  return (
    <Mark {...props}>
      <path d="M12 4v16" />
      <path d="M4 12h16" />
    </Mark>
  );
}

/** Take the copy away with you. */
export function IconDownload(props: IconProps) {
  return (
    <Mark {...props}>
      <path d="M12 3v12" />
      <path d="m6 11 6 6 6-6" />
      <path d="M4 21h16" />
    </Mark>
  );
}

/** Off this ticket, onto someone else's. */
export function IconExternal(props: IconProps) {
  return (
    <Mark {...props}>
      <path d="M14 4h6v6" />
      <path d="M20 4 11 13" />
      <path d="M18 14v6H4V6h6" />
    </Mark>
  );
}

/** The exclamation stamped in the margin beside a problem. */
export function IconAttention(props: IconProps) {
  return (
    <Mark {...props}>
      <path d="M3 3h18v18H3z" />
      <path d="M12 7v7" />
      <path d="M12 16.5v1" />
    </Mark>
  );
}

/** Continues to the right. */
export function IconNext(props: IconProps) {
  return (
    <Mark {...props}>
      <path d="M4 12h16" />
      <path d="m14 6 6 6-6 6" />
    </Mark>
  );
}
