"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";

export interface NavItem {
  href: string;
  label: string;
}

/**
 * The ticket's index tabs.
 *
 * A client component for one reason: `usePathname` is what lets the current
 * destination carry `aria-current="page"`. The rail previously had no active
 * state at all, so a screen-reader user (and anyone glancing at a truck laptop)
 * had no way to tell which sheet they were on.
 *
 * The active tab is INKED — filled carbon with stock lettering, the way a clerk
 * marks the copy they are working from. State is carried by fill and by
 * `aria-current`, never by color alone.
 */
export function OfficeNav({ items }: { items: readonly NavItem[] }) {
  const pathname = usePathname();

  return (
    <ul className="flex gap-px overflow-x-auto md:flex-col md:overflow-visible">
      {items.map((item) => {
        const active = item.href === "/" ? pathname === "/" : pathname.startsWith(item.href);
        return (
          <li key={item.href} className="shrink-0 md:shrink">
            <Link
              href={item.href}
              aria-current={active ? "page" : undefined}
              className={`t-label t-tap flex items-center whitespace-nowrap border border-transparent px-3 py-2.5 ${
                active
                  ? "bg-ink text-ground"
                  : "text-ink-soft hover:border-edge hover:bg-ground-sunk hover:text-ink"
              }`}
            >
              {item.label}
            </Link>
          </li>
        );
      })}
    </ul>
  );
}
