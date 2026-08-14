import Link from "next/link";
import { env } from "@/lib/env";
import { getPayPageData } from "@/modules/payment/pay";
import { money } from "@/app/_ui/format";
import { IconBack } from "@/app/_ui/icons";
import { Stamp } from "@/app/_ui/ticket";
import { PayPanel } from "./pay-panel";
import { PaymentStatusPoller } from "./payment-status-poller";

interface PayPageProps {
  params: Promise<{ token: string }>;
}

const UNAVAILABLE_COPY: Record<"stripe_not_configured" | "connect_not_ready" | "no_deposit_due", string> = {
  // Exact phrase e2e/golden-path.spec.ts asserts on when Stripe is
  // unconfigured (group-L-brief.md's NATIVE-FALLBACK NOTE) — money is never
  // simulated, so this is the honest terminal state for that case, not a
  // fake success.
  stripe_not_configured: "Payments not configured — pay the contractor directly.",
  connect_not_ready: "This contractor hasn't finished setting up payments yet — pay the contractor directly.",
  no_deposit_due: "No deposit is due on this contract.",
};

/** The one sentence the persistent live region carries through every phase. */
function phaseSentence(kind: string, reason?: keyof typeof UNAVAILABLE_COPY): string {
  switch (kind) {
    case "paid":
      return "Thank you — your contractor has been notified.";
    case "processing":
      // No email is ever sent to the homeowner on confirmation — the only
      // notification `deposit_paid` produces goes to the estimate's creator
      // (src/jobs/notify-sales.ts). What IS true is that this page refreshes
      // itself (payment-status-poller.tsx) and that the link stays good, so
      // that is what it now promises.
      return "Your bank transfer is processing — this can take a few business days. This page updates itself when it clears, and this link keeps working if you close it.";
    case "unavailable":
      return reason ? UNAVAILABLE_COPY[reason] : "";
    case "not_available":
      return "This proposal isn't ready for payment.";
    default:
      return "";
  }
}

/**
 * Deposit payment page (T051): a signed contract's own `/share/{token}/pay`
 * route. Reached from the share page's "signed" banner (src/app/share/
 * [token]/page.tsx). No session — token-capability only, same as every
 * other share surface (src/modules/proposal/share.ts).
 *
 * Polish audit I14: the page used to swap between three separately-mounted
 * `<main>`s, each with its own `<p role="status">` — so a deposit clearing
 * under a poller rewrote the `<h1>` with no announcement at all, on
 * money-critical state the constitution requires to be user-visible. There is
 * now ONE persistent live region at a stable position in the tree, and every
 * phase (ready -> processing -> paid, plus the honest unavailable states)
 * writes its sentence into that same region as the poller refreshes the page.
 *
 * VISUALLY it is the deposit stub torn from the bottom of the ticket: the
 * amount due typed large, the state stamped beside it.
 */
export default async function PayPage({ params }: PayPageProps) {
  const { token } = await params;
  const data = await getPayPageData(token);

  const heading =
    data.kind === "paid" ? "Deposit received" : data.kind === "not_available" ? "Nothing to pay yet" : "Pay your deposit";

  return (
    <main className="flex flex-col gap-4">
      <Link href={`/share/${token}`} className="t-link inline-flex w-fit items-center gap-2 text-sm">
        <IconBack className="h-3.5 w-3.5" />
        Back to proposal
      </Link>

      <section className="border border-edge bg-canary-wash">
        <div className="flex items-start justify-between gap-3 border-b border-edge bg-canary px-4 py-3">
          <h1 className="t-display text-2xl text-band-ink">{heading}</h1>
          {data.kind === "paid" ? (
            <Stamp onBand className="shrink-0">
              Paid
            </Stamp>
          ) : null}
        </div>

        {data.kind !== "not_available" && (
          <dl className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1 border-b border-edge px-4 py-3">
            <dt className="t-label text-ink-soft">
              Deposit due <span className="font-normal normal-case">to {data.companyName}</span>
            </dt>
            <dd className="t-data text-2xl font-bold text-ink">{money(data.amountCents)}</dd>
          </dl>
        )}

        {/* Mounted at a stable position for every phase, so the webhook-driven
            flip from processing to paid is actually announced. */}
        {/* Never `display:none` when empty — a hidden live region announces
            nothing when it is later filled, which is the whole defect. */}
        <div role="status" aria-live="polite" aria-atomic="true" className="px-4">
          {phaseSentence(data.kind, data.kind === "unavailable" ? data.reason : undefined) ? (
            <p className="py-3 text-sm text-ink">
              {phaseSentence(data.kind, data.kind === "unavailable" ? data.reason : undefined)}
            </p>
          ) : null}
        </div>
      </section>

      {data.kind === "not_available" && (
        <p className="text-sm text-ink-soft">
          <Link href={`/share/${token}`} className="t-link">
            Back to the proposal
          </Link>
          .
        </p>
      )}

      {data.kind === "processing" && <PaymentStatusPoller />}

      {data.kind === "ready" && (
        <>
          {data.lastAttemptFailed && (
            <p role="alert" className="border border-stamp bg-stamp-wash px-3 py-2.5 text-sm text-ink">
              Your last payment attempt didn&apos;t go through — you can try again below.
            </p>
          )}
          {env.STRIPE_PUBLISHABLE_KEY ? (
            <PayPanel token={token} publishableKey={env.STRIPE_PUBLISHABLE_KEY} amountCents={data.amountCents} />
          ) : (
            <p className="border border-pencil border-dashed px-3 py-2.5 text-sm text-ink">
              {UNAVAILABLE_COPY.stripe_not_configured}
            </p>
          )}
        </>
      )}
    </main>
  );
}
