import { estimateMonthlyPaymentCents, generatePrequalLink, isWisetackConfigured } from "@/integrations/wisetack";

interface FinancingSectionProps {
  financingEnabled: boolean;
  /** The price to illustrate a monthly payment against — typically the selected option's total, or the lowest-priced option before one is picked. */
  priceCents: number;
}

const currency = new Intl.NumberFormat("en-US", { style: "currency", currency: "USD" });

/**
 * Wisetack financing referral (T054, research.md D9): a plain, static
 * server-rendered section — no client JS, no widget SDK, just a link out to
 * Wisetack's own hosted prequalification flow. Renders NOTHING (not even an
 * empty wrapper) unless Wisetack is configured (`WISETACK_MERCHANT_ID`) AND
 * the company opted in (`company.financing_enabled`) — "zero impact when
 * absent" per the binding decision; every other share-page behavior is
 * identical whether or not this section ever renders for a given company.
 */
export function FinancingSection({ financingEnabled, priceCents }: FinancingSectionProps) {
  if (!financingEnabled || !isWisetackConfigured()) {
    return null;
  }

  const link = generatePrequalLink({ amountCents: priceCents });
  if (!link) {
    return null;
  }

  const monthlyCents = priceCents > 0 ? estimateMonthlyPaymentCents(priceCents) : null;

  return (
    <section className="flex flex-col gap-1 rounded-default border border-muted p-4">
      <p className="text-sm text-foreground">
        {monthlyCents ? <>As low as {currency.format(monthlyCents / 100)}/mo with financing</> : <>Financing available</>} —{" "}
        <a href={link} target="_blank" rel="noopener noreferrer" className="text-accent underline underline-offset-2 hover:no-underline">
          check your rate
        </a>
      </p>
      <p className="text-xs text-foreground/50">
        Provided by Wisetack, a third-party lender. Checking your rate won&apos;t affect your credit score. Not a loan
        offer or a guarantee of financing.
      </p>
    </section>
  );
}
