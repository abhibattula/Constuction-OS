import Link from "next/link";
import { env } from "@/lib/env";
import { getPayPageData } from "@/modules/payment/pay";
import { PayPanel } from "./pay-panel";
import { PaymentStatusPoller } from "./payment-status-poller";

interface PayPageProps {
  params: Promise<{ token: string }>;
}

const currency = new Intl.NumberFormat("en-US", { style: "currency", currency: "USD" });
function formatCents(cents: number): string {
  return currency.format(cents / 100);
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

/**
 * Deposit payment page (T051): a signed contract's own `/share/{token}/pay`
 * route. Reached from the share page's "signed" banner (src/app/share/
 * [token]/page.tsx). No session — token-capability only, same as every
 * other share surface (src/modules/proposal/share.ts).
 */
export default async function PayPage({ params }: PayPageProps) {
  const { token } = await params;
  const data = await getPayPageData(token);

  if (data.kind === "not_available") {
    return (
      <main className="flex flex-1 flex-col items-center justify-center gap-2 text-center">
        <h1 className="text-lg font-semibold">Nothing to pay yet</h1>
        <p className="text-sm text-foreground/70">
          This proposal isn&apos;t ready for payment. <Link href={`/share/${token}`} className="underline underline-offset-2">Back to the proposal</Link>.
        </p>
      </main>
    );
  }

  if (data.kind === "paid") {
    return (
      <main className="flex flex-1 flex-col items-center justify-center gap-2 text-center">
        <h1 className="text-lg font-semibold">Deposit received — thank you!</h1>
        <p className="text-sm text-foreground/70">{data.companyName} has been notified.</p>
        <Link href={`/share/${token}`} className="text-sm underline underline-offset-2">Back to the proposal</Link>
      </main>
    );
  }

  return (
    <main className="flex flex-1 flex-col gap-6 py-4">
      <header className="flex flex-col gap-1">
        <Link href={`/share/${token}`} className="text-xs text-accent underline underline-offset-2 hover:no-underline">
          &larr; Back to proposal
        </Link>
        <h1 className="text-lg font-semibold">Pay your deposit</h1>
        <p className="text-sm text-foreground/70">
          {data.companyName} &middot; deposit due: <span className="font-medium text-foreground">{formatCents(data.amountCents)}</span>
        </p>
      </header>

      {data.kind === "unavailable" && (
        <div className="flex flex-col gap-2 rounded-default border border-amber-300 bg-amber-50 p-4">
          <p role="status" className="text-sm text-amber-900">
            {UNAVAILABLE_COPY[data.reason]}
          </p>
        </div>
      )}

      {data.kind === "processing" && (
        <div className="flex flex-col gap-2 rounded-default border border-accent/40 bg-accent/5 p-4">
          <p role="status" className="text-sm text-foreground">
            Your bank transfer is processing — this can take a few business days. We&apos;ll email you once it&apos;s
            confirmed.
          </p>
          <PaymentStatusPoller />
        </div>
      )}

      {data.kind === "ready" && (
        <>
          {data.lastAttemptFailed && (
            <p role="alert" className="rounded-default border border-red-300 bg-red-50 p-3 text-sm text-red-800">
              Your last payment attempt didn&apos;t go through — you can try again below.
            </p>
          )}
          {env.STRIPE_PUBLISHABLE_KEY ? (
            <PayPanel token={token} publishableKey={env.STRIPE_PUBLISHABLE_KEY} amountCents={data.amountCents} />
          ) : (
            <p role="status" className="rounded-default border border-amber-300 bg-amber-50 p-3 text-sm text-amber-900">
              {UNAVAILABLE_COPY.stripe_not_configured}
            </p>
          )}
        </>
      )}
    </main>
  );
}
