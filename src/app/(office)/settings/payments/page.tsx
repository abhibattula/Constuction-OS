import { AuthError, requireRole } from "@/lib/auth";
import { hasIntegration } from "@/lib/env";
import { getConnectStatus } from "@/modules/payment/connect";
import { refreshStatusAction, startOnboardingAction } from "./actions";

interface PaymentsSettingsPageProps {
  searchParams: Promise<{ error?: string; onboarded?: string }>;
}

const PRIMARY_BUTTON_CLASS =
  "self-start rounded-default bg-accent px-4 py-2 text-sm font-medium text-white hover:opacity-90 focus-visible:outline focus-visible:outline-2 focus-visible:outline-accent focus-visible:outline-offset-2";
const SECONDARY_BUTTON_CLASS =
  "self-start rounded-default border border-muted px-3 py-1.5 text-xs font-medium hover:bg-muted focus-visible:outline focus-visible:outline-2 focus-visible:outline-accent";

/**
 * Stripe Connect Standard onboarding (T050, group-L-brief.md binding
 * decision 1). `owner_office`-only (settings/layout.tsx's boundary +
 * `requireRole` here, belt-and-suspenders, same as every other settings
 * page). Three honest states:
 *   - Stripe unconfigured (`STRIPE_SECRET_KEY`/`STRIPE_WEBHOOK_SECRET`
 *     absent): a plain "not configured" card linking docs/ops/services.md —
 *     never a broken "Connect with Stripe" button that would 500.
 *   - Configured, no `stripe_account_id` yet: "Connect with Stripe" starts
 *     onboarding.
 *   - Configured, account exists: cached `charges_enabled`/
 *     `details_submitted` status (with "as of" timestamp) + a "Finish
 *     onboarding" link (re-runs the Account Link flow — Stripe allows this
 *     any number of times) + a manual "Refresh status" action.
 */
export default async function PaymentsSettingsPage({ searchParams }: PaymentsSettingsPageProps) {
  let session;
  try {
    session = await requireRole("owner_office");
  } catch (error) {
    if (error instanceof AuthError) {
      return null;
    }
    throw error;
  }
  const { error, onboarded } = await searchParams;

  if (!hasIntegration("database")) {
    return (
      <div className="flex flex-col gap-6">
        <h1 className="text-2xl font-semibold">Payments</h1>
        <p className="text-sm text-foreground/70">Database is not configured.</p>
      </div>
    );
  }

  if (!hasIntegration("stripe")) {
    return (
      <div className="flex flex-col gap-8">
        <header className="flex flex-col gap-1">
          <h1 className="text-2xl font-semibold">Payments</h1>
          <p className="text-sm text-foreground/70">Collect signed-contract deposits by card or bank transfer.</p>
        </header>
        <section className="flex flex-col gap-2 rounded-default border border-muted p-4">
          <h2 className="text-sm font-medium">Stripe is not configured</h2>
          <p className="text-sm text-foreground/70">
            This environment has no Stripe keys set up yet — deposit collection is unavailable until it is. See{" "}
            <code className="rounded-default bg-muted px-1 py-0.5 text-xs">docs/ops/services.md</code> for setup steps.
          </p>
        </section>
      </div>
    );
  }

  const status = await getConnectStatus(session);

  return (
    <div className="flex flex-col gap-8">
      <header className="flex flex-col gap-1">
        <h1 className="text-2xl font-semibold">Payments</h1>
        <p className="text-sm text-foreground/70">Collect signed-contract deposits by card or bank transfer.</p>
      </header>

      {error && (
        <p role="alert" className="rounded-default border border-red-300 bg-red-50 p-3 text-sm text-red-800">
          {error}
        </p>
      )}
      {onboarded === "1" && !status.chargesEnabled && (
        <p role="status" className="rounded-default border border-accent/40 bg-accent/5 p-3 text-sm text-foreground">
          Thanks — Stripe is reviewing your details. This can take a few minutes; refresh status below once you&apos;re done.
        </p>
      )}

      <section className="flex flex-col gap-3 rounded-default border border-muted p-4">
        <h2 className="text-sm font-medium">Stripe Connect account</h2>

        {!status.stripeAccountId ? (
          <>
            <p className="text-sm text-foreground/70">
              Connect a Stripe account to collect deposits directly — the platform never holds your funds; Stripe pays
              you out on its normal schedule.
            </p>
            <form action={startOnboardingAction}>
              <button type="submit" className={PRIMARY_BUTTON_CLASS}>
                Connect with Stripe
              </button>
            </form>
          </>
        ) : (
          <>
            <dl className="grid gap-2 text-sm sm:grid-cols-2">
              <div>
                <dt className="text-xs uppercase text-foreground/50">Account</dt>
                <dd className="font-mono text-xs">{status.stripeAccountId}</dd>
              </div>
              <div>
                <dt className="text-xs uppercase text-foreground/50">Details submitted</dt>
                <dd>{status.detailsSubmitted ? "Yes" : "No"}</dd>
              </div>
              <div>
                <dt className="text-xs uppercase text-foreground/50">Accepting charges</dt>
                <dd>
                  <StatusPill enabled={status.chargesEnabled} />
                </dd>
              </div>
              <div>
                <dt className="text-xs uppercase text-foreground/50">Status as of</dt>
                <dd>{status.refreshedAt ? new Date(status.refreshedAt).toLocaleString() : "never refreshed"}</dd>
              </div>
            </dl>

            {!status.chargesEnabled && (
              <p className="text-sm text-amber-900">
                This account can&apos;t accept deposit payments yet — finish onboarding to unlock the share-page pay
                step for your homeowners.
              </p>
            )}

            <div className="flex flex-wrap gap-3">
              <form action={startOnboardingAction}>
                <button type="submit" className={SECONDARY_BUTTON_CLASS}>
                  {status.chargesEnabled ? "Update Stripe details" : "Finish onboarding"}
                </button>
              </form>
              <form action={refreshStatusAction}>
                <button type="submit" className={SECONDARY_BUTTON_CLASS}>
                  Refresh status
                </button>
              </form>
            </div>
          </>
        )}
      </section>
    </div>
  );
}

function StatusPill({ enabled }: { enabled: boolean }) {
  const cls = enabled ? "bg-emerald-100 text-emerald-900" : "bg-amber-100 text-amber-900";
  return <span className={`rounded-default px-2 py-0.5 text-xs font-medium ${cls}`}>{enabled ? "Enabled" : "Not yet"}</span>;
}
