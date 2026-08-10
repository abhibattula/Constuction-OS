import Link from "next/link";
import { eq } from "drizzle-orm";
import { notFound } from "next/navigation";
import { withCompany } from "@/db";
import { company } from "@/db/schema/company";
import { property } from "@/db/schema/property";
import { appUser } from "@/db/schema/user";
import { AuthError, requireSession } from "@/lib/auth";
import { hasIntegration } from "@/lib/env";
import { getWithLines, isAiDraftStale, type EstimateLineWithAmounts } from "@/modules/estimate";
import { getProposalReadiness } from "@/modules/estimate/dispositions";
import { listAssemblies } from "@/modules/pricebook";
import { createProposalFromEstimateAction } from "../../proposals/actions";
import {
  addLineAction,
  approveAction,
  deleteLineAction,
  insertAssemblyAction,
  newRevisionAction,
  requestAiDraftAction,
  submitForReviewAction,
  updateLineAction,
} from "./actions";

interface EstimatePageProps {
  params: Promise<{ id: string }>;
  searchParams: Promise<{ error?: string }>;
}

const FIELD_CLASS =
  "rounded-default border border-muted bg-background px-2 py-1.5 text-sm focus-visible:outline focus-visible:outline-2 focus-visible:outline-accent";
const LABEL_CLASS = "flex flex-col gap-1 text-xs text-foreground/70";
const PRIMARY_BUTTON_CLASS =
  "self-start rounded-default bg-accent px-4 py-2 text-sm font-medium text-white hover:opacity-90 focus-visible:outline focus-visible:outline-2 focus-visible:outline-accent focus-visible:outline-offset-2";
const SECONDARY_BUTTON_CLASS =
  "self-start rounded-default border border-muted px-3 py-1.5 text-xs font-medium hover:bg-muted focus-visible:outline focus-visible:outline-2 focus-visible:outline-accent";
const DANGER_LINK_CLASS = "text-xs font-medium text-red-700 hover:underline";

const currency = new Intl.NumberFormat("en-US", { style: "currency", currency: "USD" });
function formatCents(cents: number): string {
  return currency.format(cents / 100);
}

const relativeFormatter = new Intl.RelativeTimeFormat("en-US", { numeric: "auto" });
const RELATIVE_THRESHOLDS: [number, Intl.RelativeTimeFormatUnit][] = [
  [60, "second"],
  [60, "minute"],
  [24, "hour"],
  [30, "day"],
  [12, "month"],
  [Number.POSITIVE_INFINITY, "year"],
];
function formatRelative(date: Date): string {
  let diffSeconds = (date.getTime() - Date.now()) / 1000;
  let unit: Intl.RelativeTimeFormatUnit = "second";
  for (const [limit, nextUnit] of RELATIVE_THRESHOLDS) {
    if (Math.abs(diffSeconds) < limit) {
      unit = nextUnit;
      break;
    }
    diffSeconds /= limit;
  }
  return relativeFormatter.format(Math.round(diffSeconds), unit);
}

export default async function EstimatePage({ params, searchParams }: EstimatePageProps) {
  let session;
  try {
    session = await requireSession();
  } catch (error) {
    if (error instanceof AuthError) {
      return null;
    }
    throw error;
  }

  const { id: estimateId } = await params;
  const { error } = await searchParams;

  if (!hasIntegration("database")) {
    notFound();
  }

  const result = await getWithLines(session, estimateId);
  if (!result) {
    notFound();
  }
  const { estimate, lines, totals } = result;

  // Polish audit M2 (minimum fix): `getProposalReadiness` only depends on
  // `isLocked`, known before this Promise.all — run it here instead of
  // serialized after (a full collapse into one withCompany transaction is
  // deferred; each of these helpers still opens its own).
  const isLockedForReadiness = estimate.status === "approved";
  const [propertyRow, companyRow, assemblies, lineAuthors, readiness] = await Promise.all([
    withCompany(session.companyId, async (tx) => {
      const [row] = await tx
        .select({ addressLine1: property.addressLine1, city: property.city, state: property.state })
        .from(property)
        .where(eq(property.id, estimate.propertyId))
        .limit(1);
      return row ?? null;
    }),
    withCompany(session.companyId, async (tx) => {
      const [row] = await tx.select({ taxRateBps: company.taxRateBps }).from(company).where(eq(company.id, session.companyId)).limit(1);
      return row ?? null;
    }),
    listAssemblies(session),
    withCompany(session.companyId, (tx) => tx.select({ id: appUser.id, name: appUser.name }).from(appUser)),
    isLockedForReadiness ? getProposalReadiness(session, estimateId) : Promise.resolve(null),
  ]);

  const authorNameById = new Map(lineAuthors.map((u) => [u.id, u.name]));
  // Fix round 2 (review N1): a `rejected` line is a DELETED line here — the
  // totals below already exclude it (getWithLines), so rendering it as an
  // ordinary editable row made the table disagree with its own subtotal, and
  // its live Save silently put the money back. The AI draft review screen is
  // the surface that owns rejected lines (it groups and strikes them through,
  // and its Accept button is the explicit, audited restore).
  const editableLines = lines.filter((line) => line.reviewState !== "rejected");
  const deletedLineCount = lines.length - editableLines.length;
  const isLocked = estimate.status === "approved";
  // Same predicate as the domain layer's access gate (owner_office, or the
  // estimate's creator) — matches src/modules/estimate/index.ts's
  // `isAccessible`/`assertAccessible`, which is what actually enforces this;
  // this is only the UI's "should I show the button" mirror of that rule.
  const canTransitionStatus = !isLocked && (session.role === "owner_office" || estimate.createdBy === session.userId);
  const canSubmitForReview = canTransitionStatus && estimate.status === "draft";
  const taxNotConfigured = companyRow?.taxRateBps == null;

  // Mirrors requestAiDraft's own guard (group-H-brief.md binding decision 1;
  // group-H fix-round-1 Finding 1b: a stale queued/drafting draft no longer
  // counts as "in flight") — this is only the UI's "should I show the
  // button" reflection of that rule; requestAiDraft enforces it server-side
  // regardless.
  const draftInFlight =
    (estimate.draftStatus === "queued" || estimate.draftStatus === "drafting") && !isAiDraftStale(estimate.updatedAt);
  const canRequestAiDraft = estimate.jobType === "replacement" && Boolean(estimate.measurementReportId) && !isLocked && !draftInFlight;

  // "Create proposal" (group-I-brief.md binding decision 3): visible only
  // once the estimate is approved AND FR-008-ready — mirrors the SAME gate
  // src/modules/proposal's `createProposal` enforces server-side; this is
  // only the UI's "should I show the button" reflection of it. (Fetched in
  // the Promise.all above — polish audit M2.)
  const canCreateProposal = isLocked && (readiness?.ready ?? false);

  return (
    <div className="flex flex-col gap-8">
      <header className="flex flex-col gap-1">
        <Link
          href={`/properties/${estimate.propertyId}`}
          className="text-sm text-accent underline underline-offset-2 hover:no-underline"
        >
          &larr; {propertyRow ? `${propertyRow.addressLine1}, ${propertyRow.city} ${propertyRow.state}` : "Property"}
        </Link>
        <div className="flex flex-wrap items-center gap-2">
          <h1 className="text-2xl font-semibold">
            Estimate &middot; {estimate.jobType} &middot; revision {estimate.revision}
          </h1>
          <span className="rounded-default bg-muted px-2 py-0.5 text-xs font-medium capitalize">{estimate.status}</span>
          {estimate.draftStatus !== "none" && (
            <Link
              href={`/estimates/${estimate.id}/review`}
              className="rounded-default bg-muted px-2 py-0.5 text-xs font-medium capitalize underline underline-offset-2"
            >
              AI draft: {estimate.draftStatus}
            </Link>
          )}
        </div>
      </header>

      {canRequestAiDraft && (
        <form action={requestAiDraftAction} className="flex flex-wrap items-center gap-3 rounded-default border border-accent/40 bg-accent/5 p-4">
          <div className="flex flex-col gap-0.5">
            <span className="text-sm font-medium">Draft this estimate with AI</span>
            <span className="text-xs text-foreground/70">
              Proposes line items from the linked measurement and your price book. Every line lands unreviewed — you verify each one before it counts.
            </span>
          </div>
          <input type="hidden" name="estimateId" value={estimate.id} />
          <button type="submit" className={PRIMARY_BUTTON_CLASS}>
            Draft with AI
          </button>
        </form>
      )}

      {error && (
        <p role="alert" className="rounded-default border border-red-300 bg-red-50 p-3 text-sm text-red-800">
          {error}
        </p>
      )}

      {taxNotConfigured && (
        <p role="alert" className="rounded-default border border-amber-300 bg-amber-50 p-3 text-sm text-amber-900">
          No tax rate configured — this estimate is untaxed.{" "}
          <Link href="/settings/company" className="underline underline-offset-2">
            Configure it in Settings
          </Link>
          .
        </p>
      )}

      {isLocked && (
        <div className="flex flex-wrap items-center justify-between gap-3 rounded-default border border-muted bg-muted p-4 text-sm">
          <span>Approved — create a new revision to edit its lines.</span>
          <form action={newRevisionAction}>
            <input type="hidden" name="estimateId" value={estimate.id} />
            <button type="submit" className={PRIMARY_BUTTON_CLASS}>
              Create new revision
            </button>
          </form>
        </div>
      )}

      {isLocked && !canCreateProposal && readiness && readiness.blockers.length > 0 && (
        <p role="alert" className="rounded-default border border-amber-300 bg-amber-50 p-3 text-sm text-amber-900">
          {readiness.blockers.length} line{readiness.blockers.length === 1 ? "" : "s"} still need review (unreviewed or
          industry-baseline) before a proposal can be created.
        </p>
      )}

      {canCreateProposal && (
        <form action={createProposalFromEstimateAction} className="flex flex-wrap items-center gap-3 rounded-default border border-accent/40 bg-accent/5 p-4">
          <div className="flex flex-col gap-0.5">
            <span className="text-sm font-medium">Ready for a proposal</span>
            <span className="text-xs text-foreground/70">
              Creates a starter Good option from every line here — refine tiers, upgrades, and pricing in the builder.
            </span>
          </div>
          <input type="hidden" name="estimateId" value={estimate.id} />
          <button type="submit" className={PRIMARY_BUTTON_CLASS}>
            Create proposal
          </button>
        </form>
      )}

      <section className="flex flex-col gap-3">
        <h2 className="text-lg font-medium">Lines</h2>
        <div className="overflow-x-auto rounded-default border border-muted">
          <table className="w-full min-w-[720px] text-left text-sm">
            <thead className="border-b border-muted bg-muted text-xs uppercase text-foreground/60">
              <tr>
                <th className="p-2">Description</th>
                <th className="p-2">Qty</th>
                <th className="p-2">Unit</th>
                <th className="p-2">Unit cost</th>
                <th className="p-2">Markup</th>
                <th className="p-2">Price</th>
                <th className="p-2">Source</th>
                <th className="p-2">Updated</th>
                {!isLocked && <th className="p-2" />}
              </tr>
            </thead>
            <tbody>
              {editableLines.length === 0 ? (
                <tr>
                  <td colSpan={9} className="p-4 text-center text-foreground/60">
                    No lines yet.
                  </td>
                </tr>
              ) : (
                editableLines.map((line) => (
                  <EstimateLineRow key={line.id} line={line} estimateId={estimate.id} isLocked={isLocked} authorNameById={authorNameById} />
                ))
              )}
            </tbody>
          </table>
        </div>

        {deletedLineCount > 0 && (
          <p className="text-xs text-foreground/60">
            {deletedLineCount} deleted line{deletedLineCount === 1 ? "" : "s"} hidden — they count for nothing here.{" "}
            <Link href={`/estimates/${estimate.id}/review`} className="underline underline-offset-2">
              Restore one from AI draft review
            </Link>
            .
          </p>
        )}

        {!isLocked && (
          <form action={addLineAction} className="flex flex-wrap items-end gap-3 rounded-default border border-muted p-4">
            <input type="hidden" name="estimateId" value={estimate.id} />
            <label className={LABEL_CLASS}>
              Description
              <input type="text" name="description" required className={FIELD_CLASS} />
            </label>
            <label className={LABEL_CLASS}>
              Qty
              <input type="number" step="0.001" name="quantity" required className={`${FIELD_CLASS} w-24`} />
            </label>
            <label className={LABEL_CLASS}>
              Unit
              <input type="text" name="unit" required className={`${FIELD_CLASS} w-20`} />
            </label>
            <label className={LABEL_CLASS}>
              Unit cost ($)
              <input type="number" step="0.01" name="unitCostDollars" required className={`${FIELD_CLASS} w-28`} />
            </label>
            <label className={LABEL_CLASS}>
              Markup (%)
              <input type="number" step="0.01" name="markupPercent" defaultValue={0} className={`${FIELD_CLASS} w-24`} />
            </label>
            <button type="submit" className={PRIMARY_BUTTON_CLASS}>
              Add line
            </button>
          </form>
        )}

        {!isLocked && (
          <form action={insertAssemblyAction} className="flex flex-wrap items-end gap-3 rounded-default border border-muted p-4">
            <input type="hidden" name="estimateId" value={estimate.id} />
            <label className={LABEL_CLASS}>
              Insert assembly
              <select name="assemblyId" required className={FIELD_CLASS} disabled={!estimate.measurementReportId}>
                <option value="">Choose an assembly&hellip;</option>
                {assemblies.map((asm) => (
                  <option key={asm.id} value={asm.id}>
                    {asm.name} ({asm.jobType})
                  </option>
                ))}
              </select>
            </label>
            <button type="submit" className={SECONDARY_BUTTON_CLASS} disabled={!estimate.measurementReportId}>
              Insert
            </button>
            {!estimate.measurementReportId && (
              <p className="text-xs text-foreground/60">Link a measurement to this estimate to insert assemblies.</p>
            )}
          </form>
        )}
      </section>

      <section className="grid max-w-sm grid-cols-2 gap-x-6 gap-y-2 rounded-default border border-muted p-4 text-sm">
        <h2 className="col-span-2 text-lg font-medium">Totals</h2>
        <span className="text-foreground/70">Subtotal</span>
        <span className="text-right font-medium">{formatCents(totals.subtotalCents)}</span>
        <span className="text-foreground/70">Tax</span>
        <span className="text-right font-medium">{formatCents(totals.taxCents)}</span>
        <span className="text-foreground/70">Total</span>
        <span className="text-right font-medium">{formatCents(totals.totalCents)}</span>
        <span className="text-foreground/70">Cost</span>
        <span className="text-right font-medium">{formatCents(totals.totalCostCents)}</span>
        <span className="text-foreground/70">Gross profit</span>
        <span className="text-right font-medium">{formatCents(totals.grossProfitCents)}</span>
        <span className="text-foreground/70">Margin</span>
        <span className="text-right font-medium">{(totals.marginBps / 100).toFixed(1)}%</span>
      </section>

      {(canSubmitForReview || canTransitionStatus) && (
        <div className="flex flex-wrap gap-3">
          {canSubmitForReview && (
            <form action={submitForReviewAction}>
              <input type="hidden" name="estimateId" value={estimate.id} />
              <button type="submit" className={SECONDARY_BUTTON_CLASS}>
                Submit for review
              </button>
            </form>
          )}
          {canTransitionStatus && (
            <form action={approveAction}>
              <input type="hidden" name="estimateId" value={estimate.id} />
              <button type="submit" className={PRIMARY_BUTTON_CLASS}>
                Approve
              </button>
            </form>
          )}
        </div>
      )}
    </div>
  );
}

function EstimateLineRow({
  line,
  estimateId,
  isLocked,
  authorNameById,
}: {
  line: EstimateLineWithAmounts;
  estimateId: string;
  isLocked: boolean;
  authorNameById: Map<string, string>;
}) {
  return (
    <tr className="border-b border-muted last:border-0">
      <td className="p-2">
        {/*
         * Empty `<form>` with the row's inputs/buttons wired to it via the
         * HTML `form="line-<id>"` attribute rather than DOM nesting — a
         * `<form>` cannot itself wrap a `<tr>`/span across `<td>`
         * boundaries (only `<td>`/`<th>` may be a direct child of `<tr>`),
         * so this is the standard "one form per table row" technique: the
         * (empty, invisible) form element just needs to exist somewhere
         * valid in the document; every cell's input/button below points at
         * it by id regardless of DOM position.
         */}
        {!isLocked && (
          <>
            <form action={updateLineAction} id={`line-${line.id}`} />
            <input type="hidden" name="estimateId" value={estimateId} form={`line-${line.id}`} />
            <input type="hidden" name="estimateLineId" value={line.id} form={`line-${line.id}`} />
          </>
        )}
        {isLocked ? (
          line.description
        ) : (
          <input
            type="text"
            name="description"
            defaultValue={line.description}
            form={`line-${line.id}`}
            className={FIELD_CLASS}
          />
        )}
      </td>
      <td className="p-2">
        {isLocked ? (
          line.quantity
        ) : (
          <input
            type="number"
            step="0.001"
            name="quantity"
            defaultValue={line.quantity}
            form={`line-${line.id}`}
            className={`${FIELD_CLASS} w-20`}
          />
        )}
      </td>
      <td className="p-2">
        {isLocked ? (
          line.unit
        ) : (
          <input type="text" name="unit" defaultValue={line.unit} form={`line-${line.id}`} className={`${FIELD_CLASS} w-16`} />
        )}
      </td>
      <td className="p-2">
        {isLocked ? (
          formatCents(line.unitCostCents)
        ) : (
          <input
            type="number"
            step="0.01"
            name="unitCostDollars"
            defaultValue={(line.unitCostCents / 100).toFixed(2)}
            form={`line-${line.id}`}
            className={`${FIELD_CLASS} w-24`}
          />
        )}
      </td>
      <td className="p-2">
        {isLocked ? (
          `${(line.markupBps / 100).toFixed(1)}%`
        ) : (
          <input
            type="number"
            step="0.01"
            name="markupPercent"
            defaultValue={(line.markupBps / 100).toFixed(2)}
            form={`line-${line.id}`}
            className={`${FIELD_CLASS} w-20`}
          />
        )}
      </td>
      <td className="p-2 font-medium">{formatCents(line.customerPriceCents)}</td>
      <td className="p-2 text-xs text-foreground/60">{line.source}</td>
      <td className="p-2 text-xs text-foreground/60">
        {authorNameById.get(line.updatedBy) ?? "unknown"} &middot; {formatRelative(line.updatedAt)}
      </td>
      {!isLocked && (
        <td className="flex items-center gap-3 p-2">
          <button type="submit" form={`line-${line.id}`} className={SECONDARY_BUTTON_CLASS}>
            Save
          </button>
          <form action={deleteLineAction} className="contents">
            <input type="hidden" name="estimateId" value={estimateId} />
            <input type="hidden" name="estimateLineId" value={line.id} />
            <button type="submit" className={DANGER_LINK_CLASS}>
              Delete
            </button>
          </form>
        </td>
      )}
    </tr>
  );
}
