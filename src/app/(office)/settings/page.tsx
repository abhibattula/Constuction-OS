import Link from "next/link";
import { IconNext } from "@/app/_ui/icons";
import { Masthead, TicketFrame } from "@/app/_ui/ticket";

const SETTINGS_SHEETS = [
  {
    href: "/settings/company",
    title: "Company",
    blurb: "Branding, contract terms, deposits, tax rate, and lead assignment.",
  },
  {
    href: "/settings/messaging",
    title: "Messaging",
    blurb: "Lead acknowledgment template, sender number, and quiet hours.",
  },
  {
    href: "/settings/price-book",
    title: "Price book",
    blurb: "Materials, labor, and assemblies used to build estimates.",
  },
  {
    href: "/settings/crews",
    title: "Crews",
    blurb: "What an hour of work costs once burden is on it — the basis every derived labor cost divides.",
  },
  {
    href: "/settings/conditions",
    title: "Site conditions",
    blurb: "Pitch, storey height and layer count: the named bands that make a price reflect the job.",
  },
  {
    href: "/settings/compliance",
    title: "Compliance",
    blurb: "Insurance, the additional-insured endorsement, your W-9 and your licence — and which of them a bid cannot be submitted without.",
  },
  {
    href: "/settings/payments",
    title: "Payments",
    blurb: "Connect Stripe to collect signed-contract deposits.",
  },
  {
    href: "/settings/ai",
    title: "AI drafting",
    blurb: "Acceptance rollups, the SC-002 gate, and the default-on switch.",
  },
  {
    href: "/settings/export",
    title: "Export your data",
    blurb: "Free, complete, structured export of everything you've entered — no fees, no ticket.",
  },
] as const;

/**
 * Settings index (spartan): links to the settings pages that exist so far.
 * Company branding/terms/tax rate/deposits/assignment landed with T088 — the
 * estimate builder's "no tax rate configured" banner (group-G-brief.md
 * deferred minor 7) links here.
 */
export default function SettingsIndexPage() {
  return (
    <div className="flex max-w-3xl flex-col gap-6">
      <Masthead title="Settings" meta={`${SETTINGS_SHEETS.length} sheets`} />
      <TicketFrame title="On the pad">
        <ul className="ruled">
          {SETTINGS_SHEETS.map((sheet) => (
            <li key={sheet.href}>
              <Link
                href={sheet.href}
                className="ruled-row flex items-center justify-between gap-4 px-4 py-3 hover:bg-ground-sunk"
              >
                <span className="flex min-w-0 flex-col gap-0.5">
                  <span className="t-label">{sheet.title}</span>
                  <span className="text-sm text-ink-soft">{sheet.blurb}</span>
                </span>
                <IconNext className="h-4 w-4 shrink-0 text-ink-soft" />
              </Link>
            </li>
          ))}
        </ul>
      </TicketFrame>
    </div>
  );
}
