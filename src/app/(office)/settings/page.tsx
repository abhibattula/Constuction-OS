import Link from "next/link";

/**
 * Settings index (spartan): links to the settings pages that exist so far.
 * Company branding/tax rate/deposits/etc. land with T088 — the estimate
 * builder's "no tax rate configured" banner (group-G-brief.md deferred
 * minor 7) links here until that page exists.
 */
export default function SettingsIndexPage() {
  return (
    <div className="flex flex-col gap-6">
      <h1 className="text-2xl font-semibold">Settings</h1>
      <ul className="flex flex-col divide-y divide-muted rounded-default border border-muted">
        <li>
          <Link href="/settings/price-book" className="block p-4 text-sm hover:bg-muted">
            <span className="font-medium">Price book</span>
            <p className="text-foreground/70">Materials, labor, and assemblies used to build estimates.</p>
          </Link>
        </li>
      </ul>
      <p className="text-xs text-foreground/60">
        Company branding, tax rate, deposits, and other settings arrive in a later update.
      </p>
    </div>
  );
}
