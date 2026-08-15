import { estimateMonthlyPaymentCents, generatePrequalLink, isWisetackConfigured } from "@/integrations/wisetack";
import { IconExternal } from "@/app/_ui/icons";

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
 *
 * Polish audit I16: the consumer-lending disclosure underneath used to be
 * `text-foreground/50` — 3.69:1, below AA — on the smallest type in the
 * product. It is a disclosure that exists for regulatory reasons; it is now
 * set in `--ink-soft` at 12px and reads.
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
    <section aria-labelledby="share-financing" className="border border-edge bg-ground-raised">
      <h2 id="share-financing" className="t-label border-b border-rule bg-ground-sunk px-4 py-2">
        Financing
      </h2>
      <div className="flex flex-col gap-2 px-4 py-3">
        <p className="text-sm text-ink">
          {monthlyCents ? (
            <>
              As low as <span className="t-data font-bold">{currency.format(monthlyCents / 100)}</span>/mo with
              financing
            </>
          ) : (
            <>Financing available</>
          )}{" "}
          &mdash;{" "}
          <a href={link} target="_blank" rel="noopener noreferrer" className="t-link inline-flex items-center gap-1">
            check your rate
            <IconExternal className="h-3 w-3" />
          </a>
        </p>
        <p className="text-xs leading-relaxed text-ink-soft">
          Provided by Wisetack, a third-party lender. Checking your rate won&apos;t affect your credit score. Not a loan
          offer or a guarantee of financing.
        </p>
      </div>
    </section>
  );
}
