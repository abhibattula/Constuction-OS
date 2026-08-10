import Link from "next/link";
import { inArray } from "drizzle-orm";
import { notFound } from "next/navigation";
import { withCompany } from "@/db";
import { aiEvent } from "@/db/schema/ai";
import { AuthError, requireSession, type Session } from "@/lib/auth";
import { hasIntegration } from "@/lib/env";
import { estimateDraftOutputSchema } from "@/modules/ai/prompts/estimate";
import { getWithLines, type EstimateLineWithAmounts } from "@/modules/estimate";
import { acceptAllHighConfidenceAction, acceptLineAction, editLineAction, rejectLineAction } from "./actions";
import { DraftStatusPoller } from "./draft-status-poller";

interface ReviewPageProps {
  params: Promise<{ id: string }>;
  searchParams: Promise<{ error?: string }>;
}

const FIELD_CLASS =
  "rounded-default border border-muted bg-background px-2 py-1.5 text-sm focus-visible:outline focus-visible:outline-2 focus-visible:outline-accent";
const PRIMARY_BUTTON_CLASS =
  "self-start rounded-default bg-accent px-4 py-2 text-sm font-medium text-white hover:opacity-90 focus-visible:outline focus-visible:outline-2 focus-visible:outline-accent focus-visible:outline-offset-2";
const SECONDARY_BUTTON_CLASS =
  "self-start rounded-default border border-muted px-3 py-1.5 text-xs font-medium hover:bg-muted focus-visible:outline focus-visible:outline-2 focus-visible:outline-accent";
const DANGER_BUTTON_CLASS =
  "self-start rounded-default border border-red-300 px-3 py-1.5 text-xs font-medium text-red-700 hover:bg-red-50 focus-visible:outline focus-visible:outline-2 focus-visible:outline-accent";

const currency = new Intl.NumberFormat("en-US", { style: "currency", currency: "USD" });
function formatCents(cents: number): string {
  return currency.format(cents / 100);
}

const CONFIDENCE_CHIP_CLASS: Record<string, string> = {
  high: "bg-emerald-100 text-emerald-900 font-semibold",
  medium: "bg-amber-100 text-amber-900 font-medium",
  low: "bg-red-100 text-red-900 font-medium",
};

const REVIEW_STATE_SECTIONS = [
  { key: "unreviewed", label: "Needs review" },
  { key: "accepted", label: "Accepted" },
  { key: "edited", label: "Edited" },
  { key: "rejected", label: "Rejected" },
] as const;

/**
 * Map each AI-drafted line to the rationale the model gave for it. One
 * `ai_event` row covers every line from a single draft RUN (its `output`
 * is `{lines: [{price_book_item_id, quantity, rationale, confidence}]}` —
 * see src/modules/ai/prompts/estimate.ts) — a line's own `source` embeds
 * the price_book_item_id (`price_book:<id>`), so joining line -> event ->
 * rationale is a lookup, not a query per line.
 */
async function loadRationaleByLineId(session: Session, lines: EstimateLineWithAmounts[]): Promise<Map<string, string>> {
  const aiEventIds = [...new Set(lines.map((line) => line.aiEventId).filter((id): id is string => id !== null))];
  if (aiEventIds.length === 0) return new Map();

  const rows = await withCompany(session.companyId, (tx) =>
    tx.select({ id: aiEvent.id, output: aiEvent.output }).from(aiEvent).where(inArray(aiEvent.id, aiEventIds)),
  );

  const rationalesByEvent = new Map<string, Map<string, string>>();
  for (const row of rows) {
    const parsed = estimateDraftOutputSchema.safeParse(row.output);
    if (!parsed.success) continue;
    rationalesByEvent.set(row.id, new Map(parsed.data.lines.map((line) => [line.price_book_item_id, line.rationale])));
  }

  const result = new Map<string, string>();
  for (const line of lines) {
    if (!line.aiEventId || !line.source.startsWith("price_book:")) continue;
    const priceBookItemId = line.source.slice("price_book:".length);
    const rationale = rationalesByEvent.get(line.aiEventId)?.get(priceBookItemId);
    if (rationale) result.set(line.id, rationale);
  }
  return result;
}

export default async function EstimateReviewPage({ params, searchParams }: ReviewPageProps) {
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
  const { estimate, lines } = result;
  const isLocked = estimate.status === "approved";

  const rationaleByLineId = estimate.draftStatus === "ready" ? await loadRationaleByLineId(session, lines) : new Map();

  const hasUnreviewedHighConfidence = lines.some((line) => line.reviewState === "unreviewed" && line.confidence === "high");

  // Fix round 3 (review N8): the REJECTED section — the only surface that
  // can restore a soft-deleted line — is not gated on a draft being `ready`.
  // The builder filters rejected lines out and links here, so gating this
  // behind `draft_status = 'ready'` left lines with no surface at all
  // whenever a later re-draft was queued, drafting or failed: deleted from
  // the builder, invisible here, and the builder's restore link led nowhere.
  // Restoring a line the contractor deleted has nothing to do with whether a
  // NEW draft succeeded. The rest of the review workflow stays gated.
  const visibleSections = REVIEW_STATE_SECTIONS.filter(
    (section) => estimate.draftStatus === "ready" || section.key === "rejected",
  );

  return (
    <div className="flex flex-col gap-8">
      <header className="flex flex-col gap-1">
        <Link
          href={`/estimates/${estimate.id}`}
          className="text-sm text-accent underline underline-offset-2 hover:no-underline"
        >
          &larr; Back to builder
        </Link>
        <h1 className="text-2xl font-semibold">AI draft review</h1>
      </header>

      {error && (
        <p role="alert" className="rounded-default border border-red-300 bg-red-50 p-3 text-sm text-red-800">
          {error}
        </p>
      )}

      {(estimate.draftStatus === "queued" || estimate.draftStatus === "drafting") && (
        <div className="flex flex-col gap-2 rounded-default border border-muted bg-muted p-4 text-sm">
          <div className="flex items-center gap-3">
            <span aria-hidden className="inline-block h-3 w-3 animate-pulse rounded-full bg-accent" />
            <span>
              {estimate.draftStatus === "queued" ? "Your AI draft is queued…" : "Drafting line items from the linked measurement and price book…"}
            </span>
          </div>
          <DraftStatusPoller estimateId={estimate.id} updatedAt={estimate.updatedAt.toISOString()} />
        </div>
      )}

      {estimate.draftStatus === "none" && (
        <div className="rounded-default border border-muted p-4 text-sm text-foreground/70">
          No AI draft has been requested for this estimate yet.{" "}
          <Link href={`/estimates/${estimate.id}`} className="text-accent underline underline-offset-2">
            Go to the builder
          </Link>{" "}
          to draft one.
        </div>
      )}

      {estimate.draftStatus === "failed" && (
        <div className="flex flex-col gap-3 rounded-default border border-red-300 bg-red-50 p-4 text-sm text-red-900">
          <p>
            <strong>The AI draft failed.</strong> {estimate.draftError ?? "An unexpected error occurred."}
          </p>
          <p>The estimate is untouched and fully editable — build it manually instead.</p>
          <Link href={`/estimates/${estimate.id}`} className={`${PRIMARY_BUTTON_CLASS} inline-block`}>
            Build manually
          </Link>
        </div>
      )}

      {estimate.draftStatus === "ready" && hasUnreviewedHighConfidence && !isLocked && (
        <form action={acceptAllHighConfidenceAction}>
          <input type="hidden" name="estimateId" value={estimate.id} />
          <button type="submit" className={PRIMARY_BUTTON_CLASS}>
            Accept all high-confidence lines
          </button>
        </form>
      )}

      {visibleSections.map((section) => {
        const sectionLines = lines.filter((line) => line.reviewState === section.key);
        if (sectionLines.length === 0) return null;
        return (
          <section key={section.key} className="flex flex-col gap-3">
            <h2 className="text-lg font-medium">
              {section.label} <span className="text-sm font-normal text-foreground/60">({sectionLines.length})</span>
            </h2>
            {section.key === "rejected" && (
              <p className="text-sm text-foreground/70">
                Deleted lines. They count for nothing in the estimate — accept one to put it back.
              </p>
            )}
            <div className="overflow-x-auto rounded-default border border-muted">
              <table className="w-full min-w-[820px] text-left text-sm">
                <thead className="border-b border-muted bg-muted text-xs uppercase text-foreground/60">
                  <tr>
                    <th className="p-2">Line</th>
                    <th className="p-2">Confidence</th>
                    <th className="p-2">Qty</th>
                    <th className="p-2">Unit cost</th>
                    <th className="p-2">Price</th>
                    {!isLocked && <th className="p-2">Actions</th>}
                  </tr>
                </thead>
                <tbody>
                  {sectionLines.map((line) => (
                    <ReviewLineRow
                      key={line.id}
                      line={line}
                      estimateId={estimate.id}
                      isLocked={isLocked}
                      rationale={rationaleByLineId.get(line.id)}
                    />
                  ))}
                </tbody>
              </table>
            </div>
          </section>
        );
      })}
    </div>
  );
}

function ReviewLineRow({
  line,
  estimateId,
  isLocked,
  rationale,
}: {
  line: EstimateLineWithAmounts;
  estimateId: string;
  isLocked: boolean;
  rationale?: string;
}) {
  const isAiLine = line.aiEventId !== null;
  const isRejected = line.reviewState === "rejected";

  return (
    <tr className="border-b border-muted align-top last:border-0">
      <td className={`p-2 ${isRejected ? "line-through opacity-60" : ""}`}>
        <div className="flex flex-col gap-1">
          <span className="font-medium">{line.description}</span>
          <span className="text-xs text-foreground/60">
            {isAiLine ? "AI suggested" : "Manual"}
            {line.source ? ` · ${line.source}` : ""}
          </span>
          {rationale && (
            <details className="text-xs text-foreground/70">
              <summary className="cursor-pointer select-none">Why?</summary>
              <p className="mt-1">{rationale}</p>
            </details>
          )}
        </div>
      </td>
      <td className="p-2">
        {line.confidence ? (
          <span className={`rounded-default px-2 py-0.5 text-xs capitalize ${CONFIDENCE_CHIP_CLASS[line.confidence] ?? ""}`}>
            {line.confidence}
          </span>
        ) : (
          <span className="text-xs text-foreground/40">—</span>
        )}
      </td>
      <td className={`p-2 ${isRejected ? "line-through opacity-60" : ""}`}>
        {line.quantity} {line.unit}
      </td>
      <td className={`p-2 ${isRejected ? "line-through opacity-60" : ""}`}>{formatCents(line.unitCostCents)}</td>
      <td className={`p-2 font-medium ${isRejected ? "line-through opacity-60" : ""}`}>{formatCents(line.customerPriceCents)}</td>
      {!isLocked && (
        <td className="p-2">
          <div className="flex flex-wrap items-start gap-2">
            {line.reviewState !== "accepted" && (
              <form action={acceptLineAction} className="contents">
                <input type="hidden" name="estimateId" value={estimateId} />
                <input type="hidden" name="estimateLineId" value={line.id} />
                <button type="submit" className={SECONDARY_BUTTON_CLASS}>
                  Accept
                </button>
              </form>
            )}
            {line.reviewState !== "rejected" && (
              <form action={rejectLineAction} className="contents">
                <input type="hidden" name="estimateId" value={estimateId} />
                <input type="hidden" name="estimateLineId" value={line.id} />
                <button type="submit" className={DANGER_BUTTON_CLASS}>
                  Reject
                </button>
              </form>
            )}
            {!isRejected && (
              <details className="w-full">
                <summary className="cursor-pointer select-none rounded-default border border-muted px-3 py-1.5 text-xs font-medium hover:bg-muted">
                  Edit
                </summary>
                <form action={editLineAction} className="mt-2 flex flex-wrap items-end gap-2">
                  <input type="hidden" name="estimateId" value={estimateId} />
                  <input type="hidden" name="estimateLineId" value={line.id} />
                  <label className="flex flex-col gap-1 text-xs text-foreground/70">
                    Qty
                    <input type="number" step="0.001" name="quantity" defaultValue={line.quantity} className={`${FIELD_CLASS} w-20`} />
                  </label>
                  <label className="flex flex-col gap-1 text-xs text-foreground/70">
                    Unit cost ($)
                    <input
                      type="number"
                      step="0.01"
                      name="unitCostDollars"
                      defaultValue={(line.unitCostCents / 100).toFixed(2)}
                      className={`${FIELD_CLASS} w-24`}
                    />
                  </label>
                  <button type="submit" className={SECONDARY_BUTTON_CLASS}>
                    Save
                  </button>
                </form>
              </details>
            )}
          </div>
        </td>
      )}
    </tr>
  );
}
