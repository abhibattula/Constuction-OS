import Link from "next/link";

/**
 * Settings index (spartan): links to the settings pages that exist so far.
 * Company branding/terms/tax rate/deposits/assignment landed with T088 — the
 * estimate builder's "no tax rate configured" banner (group-G-brief.md
 * deferred minor 7) links here.
 */
export default function SettingsIndexPage() {
  return (
    <div className="flex flex-col gap-6">
      <h1 className="text-2xl font-semibold">Settings</h1>
      <ul className="flex flex-col divide-y divide-muted rounded-default border border-muted">
        <li>
          <Link href="/settings/company" className="block p-4 text-sm hover:bg-muted">
            <span className="font-medium">Company</span>
            <p className="text-foreground/70">Branding, contract terms, deposits, tax rate, and lead assignment.</p>
          </Link>
        </li>
        <li>
          <Link href="/settings/messaging" className="block p-4 text-sm hover:bg-muted">
            <span className="font-medium">Messaging</span>
            <p className="text-foreground/70">Lead acknowledgment template, sender number, and quiet hours.</p>
          </Link>
        </li>
        <li>
          <Link href="/settings/price-book" className="block p-4 text-sm hover:bg-muted">
            <span className="font-medium">Price book</span>
            <p className="text-foreground/70">Materials, labor, and assemblies used to build estimates.</p>
          </Link>
        </li>
        <li>
          <Link href="/settings/payments" className="block p-4 text-sm hover:bg-muted">
            <span className="font-medium">Payments</span>
            <p className="text-foreground/70">Connect Stripe to collect signed-contract deposits.</p>
          </Link>
        </li>
        <li>
          <Link href="/settings/ai" className="block p-4 text-sm hover:bg-muted">
            <span className="font-medium">AI drafting</span>
            <p className="text-foreground/70">Acceptance rollups, the SC-002 gate, and the default-on switch.</p>
          </Link>
        </li>
        <li>
          <Link href="/settings/export" className="block p-4 text-sm hover:bg-muted">
            <span className="font-medium">Export your data</span>
            <p className="text-foreground/70">Free, complete, structured export of everything you&apos;ve entered — no fees, no ticket.</p>
          </Link>
        </li>
      </ul>
    </div>
  );
}
