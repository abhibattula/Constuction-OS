import { Fragment } from "react";
import Link from "next/link";
import { notFound } from "next/navigation";
import { AuthError, requireSession } from "@/lib/auth";
import { hasIntegration } from "@/lib/env";
import {
  PROPOSAL_OPTION_TIERS,
  getProposalBuilderData,
  listProposalEvents,
  type ProposalOptionTier,
} from "@/modules/proposal";
import { getLatestPaymentStatusForProposal } from "@/modules/payment/pay";
import { approveAndSendAction, saveOptionsAction } from "./actions";
import { ActivityFeed } from "./activity";
import { CopyLinkButton } from "./copy-link-button";

interface ProposalPageProps {
  params: Promise<{ id: string }>;
  searchParams: Promise<{ error?: string; sent?: string; confirmSend?: string }>;
}

const FIELD_CLASS =
  "rounded-default border border-muted bg-background px-2 py-1.5 text-sm focus-visible:outline focus-visible:outline-2 focus-visible:outline-accent";
const LABEL_CLASS = "flex flex-col gap-1 text-xs text-foreground/70";
const PRIMARY_BUTTON_CLASS =
  "self-start rounded-default bg-accent px-4 py-2 text-sm font-medium text-white hover:opacity-90 focus-visible:outline focus-visible:outline-2 focus-visible:outline-accent focus-visible:outline-offset-2";
const SECONDARY_BUTTON_CLASS =
  "self-start rounded-default border border-muted px-3 py-1.5 text-xs font-medium hover:bg-muted focus-visible:outline focus-visible:outline-2 focus-visible:outline-accent";

const TIER_LABELS: Record<ProposalOptionTier, string> = { good: "Good", better: "Better", best: "Best" };

const currency = new Intl.NumberFormat("en-US", { style: "currency", currency: "USD" });
function formatCents(cents: number): string {
  return currency.format(cents / 100);
}

interface DisplayScheduleRow {
  label: string;
  percentBps?: number;
  amountCents?: number;
}

/**
 * `proposal.payment_schedule` is stored as `jsonb` (typed `unknown` by
 * drizzle) — safely coerce it back into the shape the editor renders.
 * Code review fix round 1, Finding 3: this is what was MISSING before —
 * the builder read the stored schedule but never passed it down to
 * `PaymentScheduleEditor`, so saved rows were invisible and any save
 * without re-typing every row from scratch silently wiped them.
 */
function parseStoredSchedule(raw: unknown): DisplayScheduleRow[] {
  if (!Array.isArray(raw)) return [];
  return raw
    .filter((row): row is Record<string, unknown> => typeof row === "object" && row !== null)
    .map((row) => ({
      label: typeof row.label === "string" ? row.label : "",
      percentBps: typeof row.percentBps === "number" ? row.percentBps : undefined,
      amountCents: typeof row.amountCents === "number" ? row.amountCents : undefined,
    }))
    .filter((row) => row.label.length > 0);
}

/**
 * Proposal builder (T041): three-column G/B/B composer over the estimate's
 * eligible lines while `status === 'draft'`; a read-only summary + share
 * link once it has been sent (send is a ONE-WAY door — FR-016, no undo).
 */
export default async function ProposalPage({ params, searchParams }: ProposalPageProps) {
  let session;
  try {
    session = await requireSession();
  } catch (error) {
    if (error instanceof AuthError) {
      return null;
    }
    throw error;
  }

  const { id: proposalId } = await params;
  const { error, sent, confirmSend } = await searchParams;

  if (!hasIntegration("database")) {
    notFound();
  }

  const data = await getProposalBuilderData(session, proposalId);
  if (!data) {
    notFound();
  }
  const { proposal, estimate, options, lines } = data;
  const isDraft = proposal.status === "draft";
  // Minimal contractor visibility into homeowner activity (T046/T047, group-
  // J-brief.md binding decision 4) — a draft has never been shared, so
  // there is nothing to show yet; full activity-feed styling is T053.
  const events = isDraft ? [] : await listProposalEvents(session, proposalId);
  // T052 binding decision 3: "processing ... visible ... on share + office"
  // — `proposal_event` has no distinct "processing" row to show in the
  // activity feed above, so this reads the payment table directly. Only
  // fetched while `signed` (the only status a contract-with-payment-
  // attempts can be in without having already resolved to deposit_paid).
  const latestPayment = proposal.status === "signed" ? await getLatestPaymentStatusForProposal(session, proposalId) : null;

  return (
    <div className="flex flex-col gap-8">
      <header className="flex flex-col gap-1">
        <Link href={`/estimates/${estimate.id}`} className="text-sm text-accent underline underline-offset-2 hover:no-underline">
          &larr; Estimate
        </Link>
        <div className="flex flex-wrap items-center gap-2">
          <h1 className="text-2xl font-semibold">Proposal &middot; v{proposal.version}</h1>
          <span className="rounded-default bg-muted px-2 py-0.5 text-xs font-medium capitalize">{proposal.status.replace("_", " ")}</span>
        </div>
      </header>

      {error && (
        <p role="alert" className="rounded-default border border-red-300 bg-red-50 p-3 text-sm text-red-800">
          {error}
        </p>
      )}

      {sent === "1" && (
        <p role="status" className="rounded-default border border-emerald-300 bg-emerald-50 p-3 text-sm text-emerald-900">
          Sent. The homeowner can now view this proposal at the link below.
        </p>
      )}

      {latestPayment?.status === "processing" && (
        <p role="status" className="rounded-default border border-accent/40 bg-accent/5 p-3 text-sm text-foreground">
          Bank transfer processing — the homeowner&apos;s ACH deposit is in progress and can take a few business days to
          clear.
        </p>
      )}

      {latestPayment?.status === "failed" && (
        <p role="alert" className="rounded-default border border-red-300 bg-red-50 p-3 text-sm text-red-800">
          The homeowner&apos;s last deposit attempt failed{latestPayment.failureCode ? ` (${latestPayment.failureCode})` : ""} — they can retry from their
          share link.
        </p>
      )}

      {!isDraft && proposal.sentAt && (
        <section className="flex flex-col gap-2 rounded-default border border-muted p-4">
          <h2 className="text-sm font-medium">Share link</h2>
          <div className="flex flex-wrap items-center gap-3">
            <code className="rounded-default bg-muted px-2 py-1 text-xs">/share/{proposal.shareToken}</code>
            <CopyLinkButton url={`/share/${proposal.shareToken}`} />
          </div>
          <p className="text-xs text-foreground/60">
            Sent {new Date(proposal.sentAt).toLocaleString()}
            {proposal.expiresAt && <> &middot; expires {new Date(proposal.expiresAt).toLocaleDateString()}</>}
          </p>
        </section>
      )}

      {!isDraft && (
        <section className="flex flex-col gap-2 rounded-default border border-muted p-4">
          <h2 className="text-sm font-medium">Activity</h2>
          <ActivityFeed status={proposal.status} events={events} />
        </section>
      )}

      <section className="flex flex-col gap-3">
        <h2 className="text-lg font-medium">Options</h2>
        {options.length === 0 ? (
          <p className="rounded-default border border-muted p-4 text-sm text-foreground/70">No options yet.</p>
        ) : (
          <ul className="grid gap-4 md:grid-cols-3">
            {options.map((option) => (
              <li key={option.id} className="flex flex-col gap-2 rounded-default border border-muted p-4">
                <span className="rounded-default bg-accent/10 px-2 py-0.5 text-xs font-medium text-accent">{TIER_LABELS[option.tier]}</span>
                <span className="font-medium">{option.title}</span>
                {option.description && <span className="text-sm text-foreground/70">{option.description}</span>}
                <span className="text-lg font-semibold">{formatCents(option.totalPriceCents)}</span>
                <span className="text-xs text-foreground/60">
                  {option.includedLineIds.length} line{option.includedLineIds.length === 1 ? "" : "s"} included
                  {option.upgradeLineIds.length > 0 && <>, {option.upgradeLineIds.length} upgrade{option.upgradeLineIds.length === 1 ? "" : "s"}</>}
                </span>
              </li>
            ))}
          </ul>
        )}
      </section>

      {isDraft && (
        <>
          <BuilderForm proposalId={proposal.id} lines={lines} options={options} paymentSchedule={parseStoredSchedule(proposal.paymentSchedule)} />
          <SendConfirmation proposalId={proposal.id} confirming={confirmSend === "1"} />
        </>
      )}
    </div>
  );
}

function BuilderForm({
  proposalId,
  lines,
  options,
  paymentSchedule,
}: {
  proposalId: string;
  lines: { id: string; description: string; quantity: number; unit: string; customerPriceCents: number }[];
  options: { tier: ProposalOptionTier; title: string; description: string | null; includedLineIds: string[]; upgradeLineIds: string[] }[];
  paymentSchedule: DisplayScheduleRow[];
}) {
  const optionByTier = new Map(options.map((o) => [o.tier, o]));
  const scheduleRowCount = Math.max(MIN_PAYMENT_SCHEDULE_ROW_SLOTS, paymentSchedule.length);

  return (
    <form action={saveOptionsAction} className="flex flex-col gap-6 rounded-default border border-muted p-4">
      <input type="hidden" name="proposalId" value={proposalId} />
      <input type="hidden" name="lineIds" value={lines.map((l) => l.id).join(",")} />
      {/* Tells the action how many row slots this render actually has (code review fix round 1, Finding 3) — a schedule longer than the usual 6 rows still round-trips completely rather than being silently truncated on save. */}
      <input type="hidden" name="scheduleRowCount" value={scheduleRowCount} />

      <div className="grid gap-4 md:grid-cols-3">
        {PROPOSAL_OPTION_TIERS.map((tier) => {
          const existing = optionByTier.get(tier);
          return (
            <fieldset key={tier} className="flex flex-col gap-2 rounded-default border border-muted p-3">
              <legend className="px-1 text-sm font-medium">{TIER_LABELS[tier]}</legend>
              <label className={LABEL_CLASS}>
                Title
                <input type="text" name={`title-${tier}`} defaultValue={existing?.title ?? (tier === "good" ? "Good" : "")} className={FIELD_CLASS} />
              </label>
              <label className={LABEL_CLASS}>
                Description
                <textarea name={`description-${tier}`} defaultValue={existing?.description ?? ""} rows={2} className={FIELD_CLASS} />
              </label>
            </fieldset>
          );
        })}
      </div>

      <div className="overflow-x-auto rounded-default border border-muted">
        <table className="w-full min-w-[560px] text-left text-sm">
          <thead className="border-b border-muted bg-muted text-xs uppercase text-foreground/60">
            <tr>
              <th className="p-2">Line</th>
              <th className="p-2">Price</th>
              {PROPOSAL_OPTION_TIERS.map((tier) => (
                <th key={tier} className="p-2 text-center" colSpan={2}>
                  {TIER_LABELS[tier]}
                </th>
              ))}
            </tr>
            <tr>
              <th className="p-2" colSpan={2} />
              {PROPOSAL_OPTION_TIERS.map((tier) => (
                <Fragment key={tier}>
                  <th className="p-1 text-center text-[10px] font-normal normal-case text-foreground/50">Included</th>
                  <th className="p-1 text-center text-[10px] font-normal normal-case text-foreground/50">Upgrade</th>
                </Fragment>
              ))}
            </tr>
          </thead>
          <tbody>
            {lines.map((line) => (
              <tr key={line.id} className="border-b border-muted last:border-0">
                <td className="p-2">
                  {line.description} <span className="text-foreground/50">({line.quantity} {line.unit})</span>
                </td>
                <td className="p-2">{formatCents(line.customerPriceCents)}</td>
                {PROPOSAL_OPTION_TIERS.map((tier) => {
                  const existing = optionByTier.get(tier);
                  return (
                    <Fragment key={tier}>
                      <td className="p-2 text-center">
                        <input type="checkbox" name={`included-${tier}-${line.id}`} defaultChecked={existing?.includedLineIds.includes(line.id)} />
                      </td>
                      <td className="p-2 text-center">
                        <input type="checkbox" name={`upgrade-${tier}-${line.id}`} defaultChecked={existing?.upgradeLineIds.includes(line.id)} />
                      </td>
                    </Fragment>
                  );
                })}
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      <PaymentScheduleEditor schedule={paymentSchedule} />

      <button type="submit" className={PRIMARY_BUTTON_CLASS}>
        Save
      </button>
    </form>
  );
}

/** At least 6 slots (the usual case), or one per existing row if a schedule somehow has more — every already-saved row always gets a slot to render into, so re-saving without touching this section never silently drops one. */
const MIN_PAYMENT_SCHEDULE_ROW_SLOTS = 6;

function PaymentScheduleEditor({ schedule }: { schedule: DisplayScheduleRow[] }) {
  const rowCount = Math.max(MIN_PAYMENT_SCHEDULE_ROW_SLOTS, schedule.length);
  const rows = Array.from({ length: rowCount }, (_, i) => i);
  return (
    <fieldset className="flex flex-col gap-2 rounded-default border border-muted p-3">
      <legend className="px-1 text-sm font-medium">Payment schedule</legend>
      <p className="text-xs text-foreground/60">Fill in either a percent or a dollar amount per row. Percent rows must total 100%.</p>
      {rows.map((i) => {
        const existing = schedule[i];
        return (
          <div key={i} className="flex flex-wrap items-end gap-2">
            <label className={LABEL_CLASS}>
              Label
              <input
                type="text"
                name={`schedule-label-${i}`}
                defaultValue={existing?.label ?? ""}
                className={`${FIELD_CLASS} w-40`}
                placeholder={i === 0 && !existing ? "Deposit" : ""}
              />
            </label>
            <label className={LABEL_CLASS}>
              Percent
              <input
                type="number"
                step="0.01"
                name={`schedule-percent-${i}`}
                defaultValue={existing?.percentBps != null ? (existing.percentBps / 100).toFixed(2) : ""}
                className={`${FIELD_CLASS} w-24`}
              />
            </label>
            <span className="pb-1.5 text-xs text-foreground/50">or</span>
            <label className={LABEL_CLASS}>
              Amount ($)
              <input
                type="number"
                step="0.01"
                name={`schedule-amount-${i}`}
                defaultValue={existing?.amountCents != null ? (existing.amountCents / 100).toFixed(2) : ""}
                className={`${FIELD_CLASS} w-28`}
              />
            </label>
          </div>
        );
      })}
    </fieldset>
  );
}

function SendConfirmation({ proposalId, confirming }: { proposalId: string; confirming: boolean }) {
  if (!confirming) {
    return (
      <Link href={`/proposals/${proposalId}?confirmSend=1`} className={PRIMARY_BUTTON_CLASS}>
        Approve &amp; Send
      </Link>
    );
  }
  return (
    <div className="flex flex-col gap-3 rounded-default border border-accent/40 bg-accent/5 p-4">
      <p className="text-sm font-medium">Send this proposal to the homeowner?</p>
      <p className="text-xs text-foreground/70">
        This creates a live share link and cannot be undone — save any composition changes first.
      </p>
      <div className="flex flex-wrap gap-3">
        <form action={approveAndSendAction}>
          <input type="hidden" name="proposalId" value={proposalId} />
          <button type="submit" className={PRIMARY_BUTTON_CLASS}>
            Confirm &amp; send
          </button>
        </form>
        <Link href={`/proposals/${proposalId}`} className={SECONDARY_BUTTON_CLASS}>
          Cancel
        </Link>
      </div>
    </div>
  );
}

