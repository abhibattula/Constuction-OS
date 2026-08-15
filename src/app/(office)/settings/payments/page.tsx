import { AuthError, requireRole } from "@/lib/auth";
import { hasIntegration } from "@/lib/env";
import { getConnectStatus } from "@/modules/payment/connect";
import { dateTimeFormatter } from "@/app/_ui/format";
import { ErrorNotice } from "@/app/_ui/error-notice";
import { Blanks, Chip, Entry, Masthead, Notice, TicketBlock } from "@/app/_ui/ticket";
import { refreshStatusAction, startOnboardingAction } from "./actions";

interface PaymentsSettingsPageProps {
  searchParams: Promise<{ error?: string; onboarded?: string }>;
}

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
 *
 * Polish audit I16: the four status labels used to be `text-foreground/50`
 * at 3.69:1. They are the difference between a contractor being able to take
 * a deposit and not, so they are set in a token that passes AA in both modes.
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
        <Masthead title="Payments" />
        <Blanks lines={3}>Database is not configured.</Blanks>
      </div>
    );
  }

  if (!hasIntegration("stripe")) {
    return (
      <div className="flex max-w-3xl flex-col gap-6">
        <Masthead title="Payments" lede="Collect signed-contract deposits by card or bank transfer." />
        <Notice tone="pencil" heading="Stripe not wired up" role="status">
          This environment has no Stripe keys set up yet — deposit collection is unavailable until it is. See{" "}
          <code className="t-data">docs/ops/services.md</code> for setup steps.
        </Notice>
      </div>
    );
  }

  const status = await getConnectStatus(session);

  return (
    <div className="flex max-w-3xl flex-col gap-6">
      <Masthead title="Payments" lede="Collect signed-contract deposits by card or bank transfer." />

      {error && <ErrorNotice heading="Not saved">{error}</ErrorNotice>}

      {onboarded === "1" && !status.chargesEnabled && (
        <Notice tone="pencil" heading="Stripe is reviewing" role="status">
          Thanks — Stripe is reviewing your details. This can take a few minutes; refresh status below once you&apos;re
          done.
        </Notice>
      )}

      <TicketBlock title="Stripe Connect account">
        {!status.stripeAccountId ? (
          <div className="flex flex-col items-start gap-4">
            <p className="max-w-[68ch] text-sm text-ink-soft">
              Connect a Stripe account to collect deposits directly — the platform never holds your funds; Stripe pays
              you out on its normal schedule.
            </p>
            <form action={startOnboardingAction}>
              <button type="submit" className="t-btn-stamp">
                Connect with Stripe
              </button>
            </form>
          </div>
        ) : (
          <div className="flex flex-col gap-4">
            <dl className="ruled">
              <Entry term="Account">{status.stripeAccountId}</Entry>
              <Entry term="Details submitted">{status.detailsSubmitted ? "Yes" : "No"}</Entry>
              <Entry term="Accepting charges">
                <Chip tone={status.chargesEnabled ? "ink" : "pencil"}>{status.chargesEnabled ? "Enabled" : "Not yet"}</Chip>
              </Entry>
              <Entry term="Status as of">
                {status.refreshedAt ? dateTimeFormatter.format(new Date(status.refreshedAt)) : "never refreshed"}
              </Entry>
            </dl>

            {!status.chargesEnabled && (
              <p className="max-w-[68ch] text-sm text-stamp-text">
                This account can&apos;t accept deposit payments yet — finish onboarding to unlock the share-page pay
                step for your homeowners.
              </p>
            )}

            <div className="flex flex-wrap gap-3">
              <form action={startOnboardingAction}>
                <button type="submit" className="t-btn">
                  {status.chargesEnabled ? "Update Stripe details" : "Finish onboarding"}
                </button>
              </form>
              <form action={refreshStatusAction}>
                <button type="submit" className="t-btn">
                  Refresh status
                </button>
              </form>
            </div>
          </div>
        )}
      </TicketBlock>
    </div>
  );
}
