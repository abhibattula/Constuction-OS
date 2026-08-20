import { Fragment } from "react";
import Link from "next/link";
import { notFound } from "next/navigation";
import { AuthError, requireSession } from "@/lib/auth";
import { hasIntegration } from "@/lib/env";
import {
  PROPOSAL_OPTION_TIERS,
  getProposalBuilderData,
  listProposalEvents,
  type ProposalBuilderLine,
  type ProposalLineFigure,
  type ProposalOptionTier,
} from "@/modules/proposal";
import { getLatestPaymentStatusForProposal } from "@/modules/payment/pay";
import { dateTimeFormatter, money, ticketNo } from "@/app/_ui/format";
import { ErrorNotice } from "@/app/_ui/error-notice";
import { Blanks, Chip, Field, Masthead, Notice, Stamp, TicketBlock, TicketFrame } from "@/app/_ui/ticket";
import { approveAndSendAction, saveOptionsAction } from "./actions";
import { ActivityFeed } from "./activity";
import { CopyLinkButton } from "./copy-link-button";

interface ProposalPageProps {
  params: Promise<{ id: string }>;
  searchParams: Promise<{ error?: string; sent?: string; confirmSend?: string }>;
}

const TIER_LABELS: Record<ProposalOptionTier, string> = { good: "Good", better: "Better", best: "Best" };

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
 *
 * The copy grammar does real work here: the share-link block is printed on
 * CANARY because it is the customer's copy, and the activity feed on PINK
 * because it is the record. A contractor can tell at a glance which parts of
 * this page the homeowner can see.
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
  const { proposal, estimate, options, lines, lineFigure } = data;
  // Review L-2: a stored option row that still holds a line no tier may
  // contain. Both writers refuse one today, so this is empty for anything
  // written since the refusal landed — and NOT empty for a row written
  // before it, which the matrix would otherwise draw as though the line were
  // not in the tier at all while the signed document lists it as scope.
  const strandedLines = options
    .flatMap((option) => option.ineligibleLineIds.map((id) => ({ tier: option.tier, id })))
    .map(({ tier, id }) => ({ tier, line: lines.find((row) => row.id === id) }))
    .filter((entry): entry is { tier: ProposalOptionTier; line: ProposalBuilderLine } => entry.line !== undefined);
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
    <div className="flex flex-col gap-6">
      <Masthead
        backHref={`/estimates/${estimate.id}`}
        backLabel="Estimate"
        title="Proposal"
        meta={
          <span className="flex flex-wrap items-center gap-x-3">
            <span>{ticketNo(proposal.id)}</span>
            <span aria-hidden="true">·</span>
            <span>V{proposal.version}</span>
          </span>
        }
        chips={<Stamp tone={isDraft ? "pencil" : "ink"}>{proposal.status.replace("_", " ")}</Stamp>}
      />

      {error && <ErrorNotice heading="Not saved">{error}</ErrorNotice>}

      {/*
       * Review L-2. Below, the matrix draws no checkbox for a line no tier
       * may contain — so a tier that STILL holds one (a row written before
       * the refusal existed) looks like a tier that does not, while the
       * signed document lists the line as scope and the tier's price charges
       * nothing for it. Nothing else on this page would say so.
       */}
      {strandedLines.length > 0 && (
        <Notice tone="stamp" heading="A tier still lists a line a proposal cannot contain" role="alert">
          {/* The ruled line is this system's list: one hairline between rows, no bullet glyphs. */}
          <ul className="ruled">
            {strandedLines.map(({ tier, line }) => (
              <li key={`${tier}-${line.id}`} className="py-1.5 first:pt-0">
                <span className="font-medium">{TIER_LABELS[tier]}</span> lists {line.description} ({line.lineType.replace("_", " ")}
                ), which is on the bid form rather than in a tier. It is in the scope the homeowner would sign and in none of that
                tier&apos;s price.
              </li>
            ))}
          </ul>
          <p className="mt-2 border-t border-rule pt-2">
            {isDraft
              ? "Save below to drop it and re-price the tier."
              : `This proposal is already ${proposal.status.replace("_", " ")} — create a new version to correct it.`}
          </p>
        </Notice>
      )}

      {sent === "1" && (
        <div role="status" className="border-2 border-ink bg-canary-wash px-4 py-3">
          <p className="text-sm text-ink">Sent. The homeowner can now view this proposal at the link below.</p>
        </div>
      )}

      {latestPayment?.status === "processing" && (
        <Notice tone="pencil" heading="Bank transfer processing" role="status">
          The homeowner&apos;s ACH deposit is in progress and can take a few business days to clear.
        </Notice>
      )}

      {latestPayment?.status === "failed" && (
        <Notice tone="stamp" heading="Deposit attempt failed" role="alert">
          The homeowner&apos;s last deposit attempt failed
          {latestPayment.failureCode ? ` (${latestPayment.failureCode})` : ""} — they can retry from their share link.
        </Notice>
      )}

      {!isDraft && proposal.sentAt && (
        <TicketBlock title="Customer copy" tone="canary" note="Canary">
          <div className="flex flex-col gap-3">
            <div className="flex flex-wrap items-center gap-3">
              <code className="t-data border border-edge bg-ground-raised px-2 py-1 text-xs text-ink">
                /share/{proposal.shareToken}
              </code>
              <CopyLinkButton url={`/share/${proposal.shareToken}`} />
            </div>
            <p className="t-data text-xs text-ink-soft">
              Sent {dateTimeFormatter.format(new Date(proposal.sentAt))}
              {proposal.expiresAt && <> · expires {new Date(proposal.expiresAt).toLocaleDateString()}</>}
            </p>
          </div>
        </TicketBlock>
      )}

      {!isDraft && (
        // The h2 and the feed are deliberate siblings under one section: the
        // record copy, printed on pink.
        <section className="border border-edge bg-pink-wash">
          <h2 className="t-label border-b border-edge bg-pink px-4 py-2 text-band-ink">Activity</h2>
          <div className="px-4 py-3">
            <ActivityFeed status={proposal.status} events={events} />
          </div>
        </section>
      )}

      <TicketFrame title="Options" note={`${options.length} of 3`}>
        {options.length === 0 ? (
          <div className="p-4">
            <Blanks lines={3}>No options yet — compose Good, Better and Best below.</Blanks>
          </div>
        ) : (
          <ul className="grid gap-px bg-rule md:grid-cols-3">
            {options.map((option) => (
              <li key={option.id} className="flex flex-col gap-2 bg-ground-raised p-4">
                <div className="flex items-baseline justify-between gap-3">
                  <h3 className="t-display text-xl">{TIER_LABELS[option.tier]}</h3>
                  <p className="t-data text-xl font-bold text-ink">{money(option.totalPriceCents)}</p>
                </div>
                <p className="text-sm font-medium text-ink">{option.title}</p>
                {option.description && <p className="text-sm text-ink-soft">{option.description}</p>}
                <p className="t-data text-xs text-ink-soft">
                  {option.includedLineIds.length} line{option.includedLineIds.length === 1 ? "" : "s"} included
                  {option.upgradeLineIds.length > 0 && (
                    <>
                      , {option.upgradeLineIds.length} upgrade{option.upgradeLineIds.length === 1 ? "" : "s"}
                    </>
                  )}
                </p>
              </li>
            ))}
          </ul>
        )}
      </TicketFrame>

      {isDraft && (
        <>
          <BuilderForm
            proposalId={proposal.id}
            lines={lines}
            lineFigure={lineFigure}
            options={options}
            paymentSchedule={parseStoredSchedule(proposal.paymentSchedule)}
          />
          <SendConfirmation proposalId={proposal.id} confirming={confirmSend === "1"} />
        </>
      )}
    </div>
  );
}

function BuilderForm({
  proposalId,
  lines,
  lineFigure,
  options,
  paymentSchedule,
}: {
  proposalId: string;
  lines: ProposalBuilderLine[];
  lineFigure: ProposalLineFigure;
  options: { tier: ProposalOptionTier; title: string; description: string | null; includedLineIds: string[]; upgradeLineIds: string[] }[];
  paymentSchedule: DisplayScheduleRow[];
}) {
  const optionByTier = new Map(options.map((o) => [o.tier, o]));
  const scheduleRowCount = Math.max(MIN_PAYMENT_SCHEDULE_ROW_SLOTS, paymentSchedule.length);

  return (
    <form action={saveOptionsAction} className="flex flex-col gap-5">
      <input type="hidden" name="proposalId" value={proposalId} />
      <input type="hidden" name="lineIds" value={lines.map((l) => l.id).join(",")} />
      {/* Tells the action how many row slots this render actually has (code review fix round 1, Finding 3) — a schedule longer than the usual 6 rows still round-trips completely rather than being silently truncated on save. */}
      <input type="hidden" name="scheduleRowCount" value={scheduleRowCount} />

      <div className="grid gap-4 md:grid-cols-3">
        {PROPOSAL_OPTION_TIERS.map((tier) => {
          const existing = optionByTier.get(tier);
          return (
            <fieldset key={tier} className="flex flex-col gap-3 border border-edge bg-ground-raised p-3">
              <legend className="t-label px-1">{TIER_LABELS[tier]}</legend>
              <Field label="Title">
                <input
                  type="text"
                  name={`title-${tier}`}
                  defaultValue={existing?.title ?? (tier === "good" ? "Good" : "")}
                  aria-label={`${TIER_LABELS[tier]} title`}
                  className="t-field"
                />
              </Field>
              <Field label="Description">
                <textarea
                  name={`description-${tier}`}
                  defaultValue={existing?.description ?? ""}
                  rows={2}
                  aria-label={`${TIER_LABELS[tier]} description`}
                  className="t-field"
                />
              </Field>
            </fieldset>
          );
        })}
      </div>

      <TicketFrame title="What goes in each option" headingLevel={2}>
        <div className="overflow-x-auto" data-density="ledger">
          <table className="w-full min-w-[640px] border-collapse text-left text-sm">
            <thead className="border-b border-ink bg-ground-sunk">
              <tr>
                <th scope="col" className="t-label px-2 py-2">
                  Line
                </th>
                {/*
                 * PRICE OR COST, AND IT SAYS WHICH. A tier is priced over
                 * its own lines, so under `cost_plus` — where contingency,
                 * overhead and profit are recovered at the estimate and
                 * per-labour-hour overhead follows the bid's own hours —
                 * this line is worth different money in Good than in Better,
                 * and a line can be in both. There is no per-line price to
                 * print, so the column prints the line's cost, which is the
                 * same figure whichever tier holds it. Under `line_markup`
                 * the line's price IS its own and the column adds up to the
                 * tier, which is what the sentence below the table says.
                 */}
                <th scope="col" className="t-label px-2 py-2 text-right">
                  {lineFigure === "price" ? "Price" : "Cost"}
                </th>
                {PROPOSAL_OPTION_TIERS.map((tier) => (
                  <th key={tier} scope="colgroup" colSpan={2} className="t-label border-l border-rule px-2 py-2 text-center">
                    {TIER_LABELS[tier]}
                  </th>
                ))}
              </tr>
              <tr className="border-b border-rule">
                {/* An unnamed `th` announces as nothing (polish audit C8). */}
                <th colSpan={2} className="px-2 py-1">
                  <span className="sr-only">Line item</span>
                </th>
                {PROPOSAL_OPTION_TIERS.map((tier) => (
                  <Fragment key={tier}>
                    <th scope="col" className="t-label border-l border-rule px-1 py-1 text-center font-normal text-ink-soft">
                      Included
                    </th>
                    <th scope="col" className="t-label px-1 py-1 text-center font-normal text-ink-soft">
                      Upgrade
                    </th>
                  </Fragment>
                ))}
              </tr>
            </thead>
            <tbody>
              {lines.map((line) => (
                <tr key={line.id} className="ruled-row border-b border-rule last:border-0">
                  {/* The row header the checkboxes are read against. */}
                  <th scope="row" className="px-2 py-2 text-left font-normal">
                    <span className="text-ink">{line.description}</span>{" "}
                    <span className="t-data text-xs text-ink-soft">
                      ({line.quantity} {line.unit})
                    </span>{" "}
                    {line.lineType !== "standard" && <Chip>{line.lineType.replace("_", " ")}</Chip>}
                  </th>
                  <td className="t-data px-2 py-2 text-right text-ink">{money(line.figureCents)}</td>
                  {/*
                   * A LINE A TIER CANNOT CONTAIN GETS NO CHECKBOX, and says
                   * so where the checkboxes would be. The domain refuses it
                   * (`optionLineRefusal`), and a matrix that offered it
                   * anyway would be an interface whose only feedback is an
                   * error on Save. It is still drawn, with its own price:
                   * the line is on the estimate and is priced on the bid
                   * form, and dropping the row would answer "where did my
                   * alternate go?" with nothing.
                   */}
                  {!line.eligibleForOption ? (
                    <td colSpan={PROPOSAL_OPTION_TIERS.length * 2} className="border-l border-rule px-2 py-2 text-xs text-ink-soft">
                      Not offered in a proposal — this line belongs to the bid form.
                    </td>
                  ) : (
                  PROPOSAL_OPTION_TIERS.map((tier) => {
                    const existing = optionByTier.get(tier);
                    return (
                      <Fragment key={tier}>
                        <td className="border-l border-rule px-2 py-2 text-center">
                          {/*
                           * Polish audit C8: six unnamed checkboxes per line
                           * decided what a homeowner is quoted, and therefore
                           * what the contract is worth, on a one-way-door send
                           * with no undo. Each now names the decision it makes.
                           */}
                          <input
                            type="checkbox"
                            name={`included-${tier}-${line.id}`}
                            defaultChecked={existing?.includedLineIds.includes(line.id)}
                            aria-label={`Include in ${TIER_LABELS[tier]}: ${line.description}`}
                            className="h-4 w-4"
                          />
                        </td>
                        <td className="px-2 py-2 text-center">
                          <input
                            type="checkbox"
                            name={`upgrade-${tier}-${line.id}`}
                            defaultChecked={existing?.upgradeLineIds.includes(line.id)}
                            aria-label={`Offer as upgrade in ${TIER_LABELS[tier]}: ${line.description}`}
                            className="h-4 w-4"
                          />
                        </td>
                      </Fragment>
                    );
                  })
                  )}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        {/*
         * The column's meaning, on the same sheet as the column — the M3
         * precedent: a figure whose basis is not obvious gets the sentence
         * beside it rather than a row in a limitations file nobody reading
         * this screen will open.
         */}
        <p className="border-t border-rule px-4 py-2 text-xs text-ink-soft">
          {lineFigure === "price"
            ? "A tier's price is the lines it contains, plus tax."
            : "This estimate recovers overhead and profit at the estimate, so a line has no price of its own — what a tier is worth depends on the lines in it. Each tier is priced over its own lines; the totals above are those prices."}
        </p>
      </TicketFrame>

      <PaymentScheduleEditor schedule={paymentSchedule} />

      <button type="submit" className="t-btn self-start">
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
    <fieldset className="flex flex-col gap-3 border border-edge bg-ground-raised p-4">
      <legend className="t-label px-1">Payment schedule</legend>
      <p className="text-sm text-ink-soft">Fill in either a percent or a dollar amount per row. Percent rows must total 100%.</p>
      <div className="ruled">
        {rows.map((i) => {
          const existing = schedule[i];
          // Repeated controls need to say WHICH row they act on (polish audit
          // I15's shape, applied here for the same reason).
          const rowName = `Row ${i + 1}`;
          return (
            <div key={i} className="flex flex-wrap items-end gap-3 py-2">
              <Field label="Label" className="w-40">
                <input
                  type="text"
                  name={`schedule-label-${i}`}
                  defaultValue={existing?.label ?? ""}
                  aria-label={`${rowName} label`}
                  className="t-field"
                  placeholder={i === 0 && !existing ? "Deposit" : ""}
                />
              </Field>
              <Field label="Percent" className="w-24">
                <input
                  type="number"
                  step="0.01"
                  name={`schedule-percent-${i}`}
                  defaultValue={existing?.percentBps != null ? (existing.percentBps / 100).toFixed(2) : ""}
                  aria-label={`${rowName} percent`}
                  className="t-field text-right"
                />
              </Field>
              <span className="pb-2 text-xs text-ink-soft">or</span>
              <Field label="Amount ($)" className="w-28">
                <input
                  type="number"
                  step="0.01"
                  name={`schedule-amount-${i}`}
                  defaultValue={existing?.amountCents != null ? (existing.amountCents / 100).toFixed(2) : ""}
                  aria-label={`${rowName} amount in dollars`}
                  className="t-field text-right"
                />
              </Field>
            </div>
          );
        })}
      </div>
    </fieldset>
  );
}

function SendConfirmation({ proposalId, confirming }: { proposalId: string; confirming: boolean }) {
  if (!confirming) {
    return (
      <div className="border-t-[3px] border-double border-ink pt-4">
        <Link href={`/proposals/${proposalId}?confirmSend=1`} className="t-btn-stamp">
          Approve &amp; Send
        </Link>
      </div>
    );
  }
  return (
    <TicketBlock title="Send this proposal to the homeowner?" tone="canary">
      <div className="flex flex-col gap-4">
        <p className="text-sm text-ink">
          This prints the homeowner&apos;s canary copy and creates a live share link. It cannot be undone — save any
          composition changes first.
        </p>
        <div className="flex flex-wrap gap-3">
          <form action={approveAndSendAction}>
            <input type="hidden" name="proposalId" value={proposalId} />
            <button type="submit" className="t-btn-stamp">
              Confirm &amp; send
            </button>
          </form>
          <Link href={`/proposals/${proposalId}`} className="t-btn">
            Cancel
          </Link>
        </div>
      </div>
    </TicketBlock>
  );
}
