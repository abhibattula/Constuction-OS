import Link from "next/link";
import { notFound } from "next/navigation";
import type { ScopeStatementKind } from "@/db/schema/bidding";
import { AuthError, requireSession } from "@/lib/auth";
import { hasIntegration } from "@/lib/env";
import {
  BidDomainError,
  getBidPackageDetail,
  getBidSubmissionReadiness,
  SCOPE_STATEMENT_KINDS,
  type BidPackageDetail,
  type BidSubmissionReadiness,
} from "@/modules/bidding";
import { formatBidDeadline } from "@/modules/bidding/document-html";
import { listEstimates, type EstimateListItem } from "@/modules/estimate";
import { dateTimeFormatter, money, ticketNo } from "@/app/_ui/format";
import { ErrorNotice } from "@/app/_ui/error-notice";
import { Blanks, Chip, Field, Masthead, Notice, Stamp, TicketBlock, TicketFrame } from "@/app/_ui/ticket";
import {
  acknowledgeAddendumAction,
  addScopeStatementAction,
  attachEstimateAction,
  beginBiddingAction,
  moveScopeStatementAction,
  recordAddendumAction,
  recordBidNoBidAction,
  recordOutcomeAction,
  recordSubcontractAction,
  removeScopeStatementAction,
  reopenMissedBidPackageAction,
  resendBidEmailAction,
  submitBidAction,
  updateScopeStatementAction,
} from "./actions";

interface BidPackagePageProps {
  params: Promise<{ id: string }>;
  searchParams: Promise<{ error?: string }>;
}

/** Which statuses still take assembly work — the scope editor, addenda recording and estimate attachment draw their live controls only here. */
const ASSEMBLING = ["invited", "bidding", "priced"] as const;

const SCOPE_LABELS: Record<ScopeStatementKind, string> = {
  inclusion: "Inclusions",
  exclusion: "Exclusions",
  clarification: "Clarifications",
  assumption: "Assumptions",
};

export default async function BidPackagePage({ params, searchParams }: BidPackagePageProps) {
  let session;
  try {
    session = await requireSession();
  } catch (error) {
    if (error instanceof AuthError) {
      return null;
    }
    throw error;
  }

  const { id: bidPackageId } = await params;
  const { error } = await searchParams;

  if (!hasIntegration("database")) {
    notFound();
  }

  // ONE INSTANT THROUGH BOTH READS. The detail page asks two questions about
  // the same certificates — "what should this page warn about" and "would a
  // submission be refused" — and each used to default its own `new Date()`.
  // The window is microseconds and neither read writes anything, but a page
  // that warns from one clock read and refuses from another is the shape of
  // the disagreement this whole group was arranged to prevent. The settings
  // sheet already stamps one `asOf` through both of its reads.
  const asOf = new Date();

  let detail: BidPackageDetail;
  try {
    detail = await getBidPackageDetail(session, bidPackageId, undefined, { asOf });
  } catch (caught) {
    if (caught instanceof BidDomainError) {
      // `sales` and a missing id land here alike — the same "not found"
      // shape the estimate page gives an inaccessible estimate.
      notFound();
    }
    throw caught;
  }
  const pkg = detail.package;

  const isAssembling = (ASSEMBLING as readonly string[]).includes(pkg.status);
  // The one role literal on this page, registered in src/lib/auth.roles.test.ts:
  // submitting, emailing, outcomes, subcontracts and reopening bind the
  // company, and the domain refuses anyone else — this only decides which
  // controls are DRAWN.
  const isOwner = session.role === "owner_office";

  const [readiness, approvedEstimates] = await Promise.all([
    pkg.status === "bidding" || pkg.status === "priced"
      ? getBidSubmissionReadiness(session, bidPackageId, { asOf })
      : Promise.resolve(null),
    isAssembling && pkg.status !== "invited"
      ? listEstimates(session).then((rows) => rows.filter((row) => row.status === "approved"))
      : Promise.resolve([] as EstimateListItem[]),
  ]);

  const needsReprice = detail.addenda.some((addendum) => addendum.requiresReprice);
  const postSubmissionAddenda = detail.addenda.filter((addendum) => addendum.recordedAfterSubmission);
  const unacknowledgedCount = detail.addenda.filter((addendum) => !addendum.acknowledgedAt).length;

  return (
    <div className="flex flex-col gap-6">
      <Masthead
        backHref="/bids"
        backLabel="Bids"
        title={pkg.projectName}
        meta={
          <span className="flex flex-wrap items-center gap-x-3">
            <span>{ticketNo(pkg.id)}</span>
            <span aria-hidden="true">·</span>
            <span>DUE {formatBidDeadline(pkg.dueAt)}</span>
          </span>
        }
        chips={
          <>
            <StatusStamp status={pkg.status} />
            {needsReprice && <Chip tone="red">Needs re-pricing</Chip>}
            {unacknowledgedCount > 0 && (
              <Chip tone="red">
                {unacknowledgedCount} addend{unacknowledgedCount === 1 ? "um" : "a"} unacknowledged
              </Chip>
            )}
          </>
        }
        lede={`${pkg.generalContractorName}${pkg.officialUrl ? ` · ${pkg.officialUrl}` : ""}`}
      />

      {error && <ErrorNotice heading="Not saved">{error}</ErrorNotice>}

      {/* FR-028a's third clause, surfaced where the decision lives: the
          submission stands, the change is recorded, and the sub decides. The
          revised-bid mechanism itself is tasks.md T069a / known-limitations
          1.32 — saying so beats a button that pretends. */}
      {postSubmissionAddenda.length > 0 && (
        <Notice tone="stamp" heading="Addendum arrived after submission" role="alert">
          Addend{postSubmissionAddenda.length === 1 ? "um" : "a"}{" "}
          {postSubmissionAddenda.map((addendum) => addendum.number).join(", ")} arrived after this bid was
          submitted. The submission stands — decide whether to submit a revised bid. This product cannot produce
          a revised bid yet; if the number no longer holds, tell the general contractor directly and record the
          outcome here when it lands.
        </Notice>
      )}

      {/* T098 / FR-032: ASSEMBLY WARNS, SUBMISSION REFUSES. Drawn high on
          the page and only while the package is still being assembled,
          because the whole value of the warning is that there is still time
          to call the agent — a subcontractor who learns about a lapsed
          certificate from the Submit button at 1:58pm has learned nothing.
          The refusal itself is in the readiness block further down; this one
          carries the fix. */}
      {isAssembling && detail.complianceWarnings.length > 0 && (
        <Notice tone="stamp" heading="A required document has lapsed" role="status">
          <ul className="flex flex-col gap-1.5">
            {detail.complianceWarnings.map((warning) => (
              <li key={`${warning.reason}-${warning.subject}`}>{warning.detail}</li>
            ))}
          </ul>
          {/* THE LINK GOES WHERE THE READER MAY ACTUALLY GO, which is a
              different page for each of the two roles that see this warning.
              `settings/layout.tsx` redirects every non-owner to `/`, and an
              estimator is EXACTLY who this warning is written for
              (compliance-gate.test.ts asserts they receive it) — so for one
              round the page named the lapsed certificate, offered the fix and
              bounced them to the home page when they took it, and for the
              round after that it drew them no link at all. `/compliance`
              (T127) is the read-only vault their capability row has always
              granted: the same list, every write control absent. The owner
              still goes straight to the sheet they can act on, because the
              value of this warning is the time it buys. */}
          <p className="mt-2">
            <Link href={isOwner ? "/settings/compliance" : "/compliance"} className="t-link">
              Open the compliance vault
            </Link>
            {!isOwner && " An owner or office user files the renewal."}
          </p>
        </Notice>
      )}

      {pkg.status === "no_bid" && (
        <TicketBlock title="Declined" tone="pink">
          <p className="text-sm text-ink">No bid: {pkg.bidNoBidReason}</p>
        </TicketBlock>
      )}

      {pkg.status === "invited" && (
        <TicketBlock title="Bid / no bid" tone="stock">
          <div className="flex flex-wrap items-end justify-between gap-4">
            <form action={beginBiddingAction}>
              <input type="hidden" name="bidPackageId" value={pkg.id} />
              <button type="submit" className="t-btn-stamp">
                Begin bidding
              </button>
            </form>
            <form action={recordBidNoBidAction} className="flex flex-wrap items-end gap-3">
              <input type="hidden" name="bidPackageId" value={pkg.id} />
              <Field label="No-bid reason" className="min-w-[16rem]">
                <input type="text" name="reason" className="t-field" />
              </Field>
              <button type="submit" className="t-btn-void">
                Decline
              </button>
            </form>
          </div>
        </TicketBlock>
      )}

      {pkg.status === "missed" && (
        <TicketBlock title="Deadline missed" tone="stamp">
          <p className="mb-3 text-sm text-ink">
            The due time passed with nothing submitted, and the sweep marked this package missed. General
            contractors extend bid dates — reopening restores the package to the state it was swept from, with
            the new deadline the GC named.
          </p>
          {isOwner ? (
            <form action={reopenMissedBidPackageAction} className="flex flex-wrap items-end gap-3">
              <input type="hidden" name="bidPackageId" value={pkg.id} />
              <Field label="New due date and time">
                <input type="datetime-local" name="dueAt" required className="t-field" />
              </Field>
              <Field label="Reason" className="min-w-[16rem] flex-1">
                <input type="text" name="reason" required className="t-field" />
              </Field>
              <button type="submit" className="t-btn-stamp">
                Reopen
              </button>
            </form>
          ) : (
            <p className="text-sm text-ink-soft">Reopening reverses an automatic decision about a commitment — it takes the owner/office role.</p>
          )}
        </TicketBlock>
      )}

      {/* --- the estimate this bid prices ---------------------------------- */}
      <TicketBlock title="Priced from" tone="stock" note={detail.estimate ? ticketNo(detail.estimate.id) : undefined}>
        {detail.estimate ? (
          <p className="text-sm text-ink">
            <Link href={`/estimates/${detail.estimate.id}`} className="t-link">
              Estimate rev {detail.estimate.revision}
            </Link>{" "}
            <span className="text-ink-soft">({detail.estimate.status})</span>
          </p>
        ) : (
          <p className="text-sm text-ink-soft">No estimate attached yet — a bid package carries an approved estimate.</p>
        )}
        {isAssembling && pkg.status !== "invited" && (
          <form action={attachEstimateAction} className="mt-3 flex flex-wrap items-end gap-3">
            <input type="hidden" name="bidPackageId" value={pkg.id} />
            <Field
              label={detail.estimate ? "Attach a newer approved revision" : "Attach an approved estimate"}
              className="min-w-[20rem]"
              hintId="attach-estimate-hint"
              hint="Attaching the approved estimate is what prices the package — and what re-prices it after an addendum."
            >
              <select name="estimateId" required aria-describedby="attach-estimate-hint" className="t-field">
                <option value="">Choose an approved estimate&hellip;</option>
                {approvedEstimates.map((row) => (
                  <option key={row.id} value={row.id}>
                    {row.propertyAddressLine1}, {row.propertyCity} · rev {row.revision}
                  </option>
                ))}
              </select>
            </Field>
            <button type="submit" className="t-btn">
              Attach
            </button>
          </form>
        )}
        {pkg.estimateId && (
          <p className="mt-3 text-sm">
            <Link href={`/bids/${pkg.id}/print`} className="t-link">
              Open the print-ready bid document
            </Link>
          </p>
        )}
      </TicketBlock>

      {/* --- scope statement (T065's editor) ------------------------------- */}
      <div className="grid gap-4 xl:grid-cols-2">
        {SCOPE_STATEMENT_KINDS.map((kind) => (
          <ScopeCollection
            key={kind}
            kind={kind}
            statements={detail.scope[kind]}
            bidPackageId={pkg.id}
            editable={isAssembling}
          />
        ))}
      </div>

      {/* --- addenda -------------------------------------------------------- */}
      <TicketFrame title="Addenda" note={`${detail.addenda.length} recorded`}>
        {detail.addenda.length === 0 ? (
          <Blanks lines={2}>No addenda recorded — when the GC issues one, record it here by its number.</Blanks>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full min-w-[640px] border-collapse text-left text-sm">
              <thead className="border-b border-ink bg-ground-sunk">
                <tr>
                  <th scope="col" className="t-label px-3 py-2">No.</th>
                  <th scope="col" className="t-label px-3 py-2">Summary</th>
                  <th scope="col" className="t-label px-3 py-2">Issued</th>
                  <th scope="col" className="t-label px-3 py-2">State</th>
                  <th scope="col" className="t-label px-3 py-2">Acknowledged</th>
                </tr>
              </thead>
              <tbody>
                {detail.addenda.map((addendum) => (
                  <tr key={addendum.id} className="ruled-row border-b border-rule align-middle last:border-0">
                    <th scope="row" className="t-data px-3 py-1.5 text-left font-normal">{addendum.number}</th>
                    <td className="px-3 py-1.5">{addendum.summary}</td>
                    <td className="t-data px-3 py-1.5 text-xs">{addendum.issuedOn ?? "—"}</td>
                    <td className="px-3 py-1.5">
                      <span className="flex flex-wrap gap-2">
                        {addendum.requiresReprice && <Chip tone="red">re-price</Chip>}
                        {addendum.recordedAfterSubmission && <Chip tone="pencil">after submission</Chip>}
                      </span>
                    </td>
                    <td className="px-3 py-1.5">
                      {addendum.acknowledgedAt ? (
                        <span className="t-data text-xs">{dateTimeFormatter.format(addendum.acknowledgedAt)}</span>
                      ) : (
                        <form action={acknowledgeAddendumAction}>
                          <input type="hidden" name="bidPackageId" value={pkg.id} />
                          <input type="hidden" name="addendumId" value={addendum.id} />
                          <button type="submit" className="t-btn" aria-label={`Acknowledge addendum ${addendum.number}`}>
                            Acknowledge
                          </button>
                        </form>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
        {pkg.status !== "no_bid" && (
          <form action={recordAddendumAction} className="flex flex-wrap items-end gap-3 border-t border-rule px-3 py-3">
            <input type="hidden" name="bidPackageId" value={pkg.id} />
            <Field label="Number" className="w-24">
              <input type="text" name="number" required className="t-field" />
            </Field>
            <Field label="What changed" className="min-w-[16rem] flex-1">
              <input type="text" name="summary" required className="t-field" />
            </Field>
            <Field label="Issued on" className="w-40">
              <input type="date" name="issuedOn" className="t-field" />
            </Field>
            <button type="submit" className="t-btn">
              Record addendum
            </button>
          </form>
        )}
      </TicketFrame>

      {/* --- readiness and submission --------------------------------------- */}
      {readiness && <ReadinessBlock readiness={readiness} />}

      {pkg.status === "priced" &&
        (isOwner ? (
          <TicketBlock title="Submit this bid" tone="stock">
            <form action={submitBidAction} className="flex flex-wrap items-end gap-3">
              <input type="hidden" name="bidPackageId" value={pkg.id} />
              <Field
                label="Delivery"
                hintId="bid-delivery-hint"
                hint="A download you hand over yourself, or an email sent for you."
              >
                <select name="method" aria-describedby="bid-delivery-hint" className="t-field">
                  <option value="download">Download</option>
                  <option value="email">Email</option>
                </select>
              </Field>
              <Field label="Email recipient" className="min-w-[16rem]">
                <input type="email" name="recipient" placeholder="estimating@gc.example" className="t-field" />
              </Field>
              <button type="submit" className="t-btn-stamp">
                Submit bid
              </button>
            </form>
            <p className="mt-2 max-w-[68ch] text-xs text-ink-soft">
              Submitting binds the company to this number. The document is assembled and its hash recorded at
              this moment — every later delivery must be the same document.
            </p>
          </TicketBlock>
        ) : (
          <Notice tone="pencil" heading="Priced and ready for the owner" role="status">
            Submitting a bid binds the company to its number, so it takes the owner/office role. Everything
            here is assembled — hand it over.
          </Notice>
        ))}

      {/* --- outcome and subcontract ---------------------------------------- */}
      {pkg.status === "submitted" && isOwner && (
        <TicketBlock title="Record the outcome" tone="stock">
          <form action={recordOutcomeAction} className="flex flex-wrap items-end gap-3">
            <input type="hidden" name="bidPackageId" value={pkg.id} />
            <Field label="Outcome">
              <select name="outcome" className="t-field">
                <option value="awarded">Awarded</option>
                <option value="lost">Lost</option>
                <option value="no_decision">No decision</option>
              </select>
            </Field>
            <Field
              label="Subcontract value ($)"
              className="w-40"
              hintId="subcontract-value-hint"
              hint="Awarded only — off the GC's document."
            >
              <input
                type="number"
                step="0.01"
                name="subcontractValueDollars"
                aria-describedby="subcontract-value-hint"
                className="t-field"
              />
            </Field>
            <Field label="Executed on" className="w-40">
              <input type="date" name="subcontractExecutedOn" className="t-field" />
            </Field>
            <button type="submit" className="t-btn">
              Record outcome
            </button>
          </form>
        </TicketBlock>
      )}

      {pkg.status === "awarded" && (
        <TicketBlock title="Subcontract" tone="pink" note={pkg.subcontractExecutedOn ?? undefined}>
          <p className="text-sm text-ink">
            {pkg.subcontractValueCents != null
              ? `Recorded at ${money(pkg.subcontractValueCents)}, executed ${pkg.subcontractExecutedOn}.`
              : "Awarded — record the subcontract the GC sends back. This product transcribes it; it never generates one."}
          </p>
          {isOwner && (
            <form action={recordSubcontractAction} className="mt-3 flex flex-wrap items-end gap-3">
              <input type="hidden" name="bidPackageId" value={pkg.id} />
              <Field label="Value ($)" className="w-40">
                <input type="number" step="0.01" name="valueDollars" required className="t-field" />
              </Field>
              <Field label="Executed on (YYYY-MM-DD)" className="w-44">
                <input type="date" name="executedOn" required className="t-field" />
              </Field>
              <button type="submit" className="t-btn">
                Record subcontract
              </button>
            </form>
          )}
        </TicketBlock>
      )}

      {/* --- delivery history (FR-029d/e) ------------------------------------ */}
      {(detail.deliveries.length > 0 || pkg.submittedAt) && (
        <TicketFrame
          title="Deliveries"
          tone="pink"
          note={pkg.submittedAt ? `submitted ${dateTimeFormatter.format(pkg.submittedAt)}${detail.submittedByName ? ` by ${detail.submittedByName}` : ""}` : undefined}
        >
          <div className="overflow-x-auto">
            <table className="w-full min-w-[640px] border-collapse text-left text-sm">
              <thead className="border-b border-ink bg-ground-sunk">
                <tr>
                  <th scope="col" className="t-label px-3 py-2">Sent</th>
                  <th scope="col" className="t-label px-3 py-2">Method</th>
                  <th scope="col" className="t-label px-3 py-2">Recipient</th>
                  <th scope="col" className="t-label px-3 py-2">Status</th>
                  <th scope="col" className="t-label px-3 py-2">Detail</th>
                </tr>
              </thead>
              <tbody>
                {detail.deliveries.map((delivery) => (
                  <tr key={delivery.id} className="ruled-row border-b border-rule align-middle last:border-0">
                    <td className="t-data px-3 py-1.5 text-xs">{dateTimeFormatter.format(delivery.sentAt)}</td>
                    <td className="px-3 py-1.5">{delivery.method}</td>
                    <td className="t-data px-3 py-1.5 text-xs">{delivery.recipient ?? "—"}</td>
                    <td className="px-3 py-1.5">
                      {delivery.deliveryStatus === "failed" ? (
                        <Chip tone="red">failed</Chip>
                      ) : (
                        <Chip>{delivery.deliveryStatus}</Chip>
                      )}
                    </td>
                    <td className="px-3 py-1.5 text-xs text-ink-soft">
                      {delivery.deliveryStatus === "failed"
                        ? delivery.failureReason
                        : delivery.providerRef
                          ? `provider ${delivery.providerRef}`
                          : delivery.sentBy
                            ? // A person wrote the row; what they recorded differs by
                              // method (G2 review, L6): an email attempt is handed to
                              // the delivery job — calling it "recorded by hand" claims
                              // a send that has not happened. A download really is a
                              // copy a person took themselves.
                              delivery.method === "email"
                              ? "queued for sending"
                              : "recorded by hand"
                            : "—"}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <div className="flex flex-wrap items-end justify-between gap-3 border-t border-rule px-3 py-3">
            <p className="text-sm">
              <a href={`/api/bids/${pkg.id}/document`} className="t-link">
                Download the submitted document
              </a>{" "}
              <span className="text-xs text-ink-soft">(each download is recorded as a delivery)</span>
            </p>
            {isOwner && (
              <form action={resendBidEmailAction} className="flex flex-wrap items-end gap-3">
                <input type="hidden" name="bidPackageId" value={pkg.id} />
                <Field label="Re-send by email to" className="min-w-[16rem]">
                  <input type="email" name="recipient" required className="t-field" />
                </Field>
                <button type="submit" className="t-btn">
                  Re-send
                </button>
              </form>
            )}
          </div>
        </TicketFrame>
      )}
    </div>
  );
}

/** Committed states get the stamp; in-flight states are written in pencil (DESIGN.md: stamps are reserved for settled facts). */
function StatusStamp({ status }: { status: BidPackageDetail["package"]["status"] }) {
  const settled = ["submitted", "awarded", "lost", "no_decision", "missed", "no_bid"].includes(status);
  if (!settled) {
    return <Stamp tone="pencil">{status}</Stamp>;
  }
  const tone = status === "missed" || status === "lost" ? "red" : "ink";
  return <Stamp tone={tone}>{status.replace("_", " ")}</Stamp>;
}

function ReadinessBlock({ readiness }: { readiness: BidSubmissionReadiness }) {
  if (readiness.ready) {
    return (
      <Notice tone="stock" heading="Ready to submit" role="status">
        Every addendum is acknowledged and nothing on the estimate is still in pencil.
      </Notice>
    );
  }
  return (
    <TicketBlock title="Cannot be submitted yet" tone="stamp" note={`${readiness.blockers.length} reason${readiness.blockers.length === 1 ? "" : "s"}`}>
      <ul className="ruled text-sm">
        {readiness.blockers.map((blocker, index) => (
          <li key={`${blocker.reason}-${index}`} className="ruled-row py-2">
            {blocker.detail}
          </li>
        ))}
      </ul>
    </TicketBlock>
  );
}

function ScopeCollection({
  kind,
  statements,
  bidPackageId,
  editable,
}: {
  kind: ScopeStatementKind;
  statements: BidPackageDetail["scope"][ScopeStatementKind];
  bidPackageId: string;
  editable: boolean;
}) {
  // An `<h2>`, like every other block on this page (group K's heading sweep).
  // These four sit in a grid at the page's own level, between "Priced from"
  // and "Addenda" — drawn as `<h3>` they read, in a heading list, as
  // subsections of whichever block precedes them, which is false: an exclusion
  // is not part of the estimate attachment. `t-label` is the same class at
  // either level, so nothing moves on the screen.
  return (
    <TicketFrame title={SCOPE_LABELS[kind]} note={`${statements.length}`}>
      {statements.length === 0 ? (
        <Blanks lines={2}>
          {kind === "exclusion"
            ? "Nothing excluded yet — the exclusions are the most-read paragraph of any bid."
            : `No ${SCOPE_LABELS[kind].toLowerCase()} yet.`}
        </Blanks>
      ) : (
        <ul className="ruled">
          {statements.map((statement, index) => (
            <li key={statement.id} className="flex flex-wrap items-center gap-2 border-b border-rule px-3 py-2 last:border-0">
              {editable ? (
                <>
                  <form action={updateScopeStatementAction} className="flex min-w-0 flex-1 items-center gap-2">
                    <input type="hidden" name="bidPackageId" value={bidPackageId} />
                    <input type="hidden" name="scopeStatementId" value={statement.id} />
                    <input
                      type="text"
                      name="body"
                      defaultValue={statement.body}
                      aria-label={`${SCOPE_LABELS[kind]} ${index + 1}`}
                      className="t-field min-w-[12rem] flex-1"
                    />
                    <button type="submit" className="t-btn">
                      Save
                    </button>
                  </form>
                  <div className="flex items-center gap-1">
                    <form action={moveScopeStatementAction}>
                      <input type="hidden" name="bidPackageId" value={bidPackageId} />
                      <input type="hidden" name="scopeStatementId" value={statement.id} />
                      <input type="hidden" name="kind" value={kind} />
                      <input type="hidden" name="direction" value="up" />
                      <button type="submit" className="t-btn" aria-label={`Move ${SCOPE_LABELS[kind]} ${index + 1} up`} disabled={index === 0}>
                        Up
                      </button>
                    </form>
                    <form action={moveScopeStatementAction}>
                      <input type="hidden" name="bidPackageId" value={bidPackageId} />
                      <input type="hidden" name="scopeStatementId" value={statement.id} />
                      <input type="hidden" name="kind" value={kind} />
                      <input type="hidden" name="direction" value="down" />
                      <button
                        type="submit"
                        className="t-btn"
                        aria-label={`Move ${SCOPE_LABELS[kind]} ${index + 1} down`}
                        disabled={index === statements.length - 1}
                      >
                        Down
                      </button>
                    </form>
                    <form action={removeScopeStatementAction}>
                      <input type="hidden" name="bidPackageId" value={bidPackageId} />
                      <input type="hidden" name="scopeStatementId" value={statement.id} />
                      <button type="submit" className="t-btn-void" aria-label={`Remove ${SCOPE_LABELS[kind]} ${index + 1}`}>
                        Remove
                      </button>
                    </form>
                  </div>
                </>
              ) : (
                <p className="py-1 text-sm text-ink">
                  {index + 1}. {statement.body}
                </p>
              )}
            </li>
          ))}
        </ul>
      )}
      {editable && (
        <form action={addScopeStatementAction} className="flex flex-wrap items-end gap-3 border-t border-rule px-3 py-3">
          <input type="hidden" name="bidPackageId" value={bidPackageId} />
          <input type="hidden" name="kind" value={kind} />
          <Field label={`Add ${kind.replace("_", " ")}`} className="min-w-[14rem] flex-1">
            <input type="text" name="body" required className="t-field" />
          </Field>
          <button type="submit" className="t-btn">
            Add
          </button>
        </form>
      )}
    </TicketFrame>
  );
}
