// SERVER-ONLY MODULE: reads/writes the database via `withCompany`/
// `withoutTenant` and calls src/integrations/stripe.ts (which reads
// STRIPE_SECRET_KEY). Under plain Vitest/Node the `server-only` specifier
// is aliased to an empty stub — see vitest.config.ts.
import "server-only";

import { and, eq } from "drizzle-orm";
import type { Database } from "@/db";
import { withCompany, withoutTenant } from "@/db";
import { company } from "@/db/schema/company";
import type { Session } from "@/lib/auth";
import { createAccountLink, createConnectAccount, retrieveAccount } from "@/integrations/stripe";
import { writeAudit } from "@/modules/audit";

/**
 * Stripe Connect Standard onboarding (T050, group-L-brief.md binding
 * decision 1): create the connected account for a company (once, if
 * absent), drive Account Link onboarding, and keep the cached
 * `charges_enabled`/`details_submitted` status columns current — from
 * BOTH the settings page's explicit "refresh status" action and the
 * `account.updated` webhook consumer (src/jobs/payments.ts), which share
 * the one write path here (`writeConnectStatus`) so there is only one place
 * that ever touches those columns.
 *
 * `owner_office`-only in practice — enforced at the route/action layer
 * (same two-layer pattern src/modules/company/index.ts documents), not
 * re-checked here.
 */

export interface ConnectStatus {
  stripeAccountId: string | null;
  chargesEnabled: boolean;
  detailsSubmitted: boolean;
  refreshedAt: Date | null;
}

export async function getConnectStatus(session: Session, db?: Database): Promise<ConnectStatus> {
  return withCompany(
    session.companyId,
    async (tx) => {
      const [row] = await tx
        .select({
          stripeAccountId: company.stripeAccountId,
          chargesEnabled: company.stripeChargesEnabled,
          detailsSubmitted: company.stripeDetailsSubmitted,
          refreshedAt: company.stripeStatusRefreshedAt,
        })
        .from(company)
        .where(eq(company.id, session.companyId))
        .limit(1);
      if (!row) {
        throw new Error(`getConnectStatus: company ${session.companyId} not found`);
      }
      return row;
    },
    db,
  );
}

interface RemoteAccountStatus {
  chargesEnabled: boolean;
  detailsSubmitted: boolean;
}

/**
 * Shared write path (fix-scoped, not exported): updates the cached status
 * columns for `companyId`, guarded by `stripe_account_id = accountId` so a
 * stale/racing update can never overwrite a DIFFERENT connected account's
 * status onto this row (e.g. a company that disconnected and reconnected
 * between when an event was enqueued and when this runs).
 */
async function writeConnectStatus(companyId: string, accountId: string, remote: RemoteAccountStatus, db?: Database): Promise<ConnectStatus> {
  const refreshedAt = new Date();
  return withCompany(
    companyId,
    async (tx) => {
      // Polish audit M10: flipping stripe_charges_enabled gates whether
      // real deposit charges can start — audit the flip (only when the
      // flags actually changed; webhook replays re-asserting the same
      // state stay quiet).
      // FOR UPDATE (fix round 1, review finding 8): the pre-image must be
      // the value this write replaces, not the value at read time.
      const [before] = await tx
        .select({ chargesEnabled: company.stripeChargesEnabled, detailsSubmitted: company.stripeDetailsSubmitted })
        .from(company)
        .where(and(eq(company.id, companyId), eq(company.stripeAccountId, accountId)))
        .limit(1)
        .for("update");

      await tx
        .update(company)
        .set({
          stripeChargesEnabled: remote.chargesEnabled,
          stripeDetailsSubmitted: remote.detailsSubmitted,
          stripeStatusRefreshedAt: refreshedAt,
        })
        .where(and(eq(company.id, companyId), eq(company.stripeAccountId, accountId)));

      if (before && (before.chargesEnabled !== remote.chargesEnabled || before.detailsSubmitted !== remote.detailsSubmitted)) {
        await writeAudit(tx, {
          companyId,
          entityType: "company",
          entityId: companyId,
          action: "stripe_connect_status_changed",
          previousValue: { stripeChargesEnabled: before.chargesEnabled, stripeDetailsSubmitted: before.detailsSubmitted },
          newValue: { stripeChargesEnabled: remote.chargesEnabled, stripeDetailsSubmitted: remote.detailsSubmitted, stripeAccountId: accountId },
        });
      }
      return { stripeAccountId: accountId, chargesEnabled: remote.chargesEnabled, detailsSubmitted: remote.detailsSubmitted, refreshedAt };
    },
    db,
  );
}

export interface StartOnboardingInput {
  refreshUrl: string;
  returnUrl: string;
}

/**
 * Creates the connected account on first call (idempotent — a company keeps
 * ONE connected account across every re-onboarding attempt: `stripe_
 * account_id` is set once and never cleared), then always mints a fresh
 * Account Link (Stripe Account Links expire quickly and are single-use).
 */
export async function startConnectOnboarding(session: Session, input: StartOnboardingInput, db?: Database): Promise<{ url: string }> {
  const accountId = await withCompany(
    session.companyId,
    async (tx) => {
      const [row] = await tx.select({ stripeAccountId: company.stripeAccountId }).from(company).where(eq(company.id, session.companyId)).limit(1);
      if (!row) {
        throw new Error(`startConnectOnboarding: company ${session.companyId} not found`);
      }
      if (row.stripeAccountId) {
        return row.stripeAccountId;
      }

      const created = await createConnectAccount();
      await tx.update(company).set({ stripeAccountId: created.accountId }).where(eq(company.id, session.companyId));
      await writeAudit(tx, {
        companyId: session.companyId,
        entityType: "company",
        entityId: session.companyId,
        action: "stripe_connect_account_created",
        actorUserId: session.userId,
        newValue: { stripeAccountId: created.accountId },
      });
      return created.accountId;
    },
    db,
  );

  const link = await createAccountLink({ accountId, refreshUrl: input.refreshUrl, returnUrl: input.returnUrl });
  return { url: link.url };
}

/** Explicit "refresh status" action (settings page): re-fetches the connected account from Stripe (`retrieveAccount`) and writes the result through the shared path. Throws if onboarding was never started. */
export async function refreshConnectStatus(session: Session, db?: Database): Promise<ConnectStatus> {
  const accountId = await withCompany(
    session.companyId,
    async (tx) => {
      const [row] = await tx.select({ stripeAccountId: company.stripeAccountId }).from(company).where(eq(company.id, session.companyId)).limit(1);
      return row?.stripeAccountId ?? null;
    },
    db,
  );
  if (!accountId) {
    throw new Error("refreshConnectStatus: Stripe Connect onboarding has not been started for this company yet.");
  }
  const remote = await retrieveAccount(accountId);
  return writeConnectStatus(session.companyId, accountId, remote, db);
}

/**
 * `account.updated` webhook consumer path (src/jobs/payments.ts): looks up
 * the company by `stripe_account_id` (privileged — a webhook carries no
 * tenant/session context, same sanctioned `withoutTenant` category
 * src/jobs/proposal-expiry.ts's cross-tenant sweeps use) and applies the
 * status straight from the ALREADY-VERIFIED event payload (Stripe account
 * events are point-in-time snapshots, not "go check" triggers the way
 * Dropbox Sign's callbacks are — src/integrations/webhook-verify.ts's
 * `verifySignSignature` docstring's distinction does not apply here; no
 * extra Stripe API round trip is needed or made). Returns `null` (no-op,
 * not an error) when no company has this account id — an account this app
 * never onboarded, or a stale/rotated test fixture.
 */
export async function updateConnectStatusFromAccountEvent(accountId: string, remote: RemoteAccountStatus, db?: Database): Promise<ConnectStatus | null> {
  const [row] = await withoutTenant((tx) => tx.select({ companyId: company.id }).from(company).where(eq(company.stripeAccountId, accountId)).limit(1), db);
  if (!row) return null;
  return writeConnectStatus(row.companyId, accountId, remote, db);
}
