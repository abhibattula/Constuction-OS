import Link from "next/link";
import { AuthError, requireRole } from "@/lib/auth";
import { hasIntegration } from "@/lib/env";
import {
  getImportBatch,
  getLastApplyAudit,
  listImportBatches,
  PRICE_BOOK_IMPORT_FIELDS,
  type ImportMappingRecord,
} from "@/modules/import";
import { dateTimeFormatter, ticketNo } from "@/app/_ui/format";
import { ErrorNotice } from "@/app/_ui/error-notice";
import { Blanks, Chip, Field, Masthead, Notice, Stamp, TicketBlock, TicketFrame } from "@/app/_ui/ticket";
import { applyImportAction, confirmMappingAction } from "./actions";
import { BatchStatusPoller } from "./batch-status-poller";
import { CsvUploader } from "./csv-uploader";

interface PageProps {
  searchParams: Promise<{ batchId?: string; error?: string }>;
}

const BATCH_TONE: Record<string, "ink" | "red" | "pencil"> = {
  uploaded: "pencil",
  mapping: "pencil",
  review: "pencil",
  applied: "ink",
  failed: "red",
};

/**
 * Price-book import (T068, group-N-brief.md): upload -> `claude-sonnet-5`
 * mapping suggestion (as an `ai_event`, when configured — deterministic
 * heuristics alone otherwise) -> human review -> apply. NOTHING applies
 * unreviewed (US4-AS1): the "Apply" button below only ever renders once the
 * batch is in `review` status, which `applyPriceBookImportBatch` itself
 * also enforces server-side.
 *
 * The whole flow is the world's mechanism in miniature: a machine-proposed
 * mapping sits in PENCIL until a human confirms it, and only then is anything
 * inked into the price book.
 */
export default async function PriceBookImportPage({ searchParams }: PageProps) {
  let session;
  try {
    session = await requireRole("owner_office");
  } catch (error) {
    if (error instanceof AuthError) {
      return null;
    }
    throw error;
  }
  const { batchId, error } = await searchParams;

  if (!hasIntegration("database")) {
    return (
      <div className="flex flex-col gap-6">
        <Masthead title="Import price book" />
        <Blanks lines={3}>Database is not configured.</Blanks>
      </div>
    );
  }

  const batches = await listImportBatches(session, "price_book");
  const activeBatch = batchId ? await getImportBatch(session, batchId) : null;
  const applyAudit = activeBatch && (activeBatch.status === "applied" || activeBatch.status === "failed")
    ? await getLastApplyAudit(session, activeBatch.id)
    : null;

  return (
    <div className="flex max-w-4xl flex-col gap-6">
      <Masthead
        backHref="/settings/price-book"
        backLabel="Price book"
        title="Import price book"
        lede="Bring your own materials, labor, and equipment rates in from a spreadsheet (CSV). You review and confirm the column mapping before anything is applied — nothing imports silently wrong (FR-006)."
      />

      {error && <ErrorNotice heading="Import stopped">{error}</ErrorNotice>}

      {!hasIntegration("r2") && (
        <Notice tone="pencil" heading="Storage not wired up" role="status">
          File storage is not configured — CSV import is unavailable until it is.
        </Notice>
      )}
      {hasIntegration("r2") && !activeBatch && (
        <TicketBlock title="Upload">
          <CsvUploader />
        </TicketBlock>
      )}

      {activeBatch && (
        <TicketBlock
          title="This batch"
          note={ticketNo(activeBatch.id)}
          tone={activeBatch.status === "failed" ? "stamp" : activeBatch.status === "applied" ? "stock" : "pencil"}
        >
          <div className="flex flex-col gap-4">
            <div className="flex flex-wrap items-center gap-3">
              <Chip tone={BATCH_TONE[activeBatch.status] ?? "ink"}>{activeBatch.status}</Chip>
              <span className="t-data text-sm text-ink-soft">
                {activeBatch.rowCount} row{activeBatch.rowCount === 1 ? "" : "s"}
              </span>
            </div>

            {activeBatch.status === "uploaded" && <BatchStatusPoller />}

            {activeBatch.status === "mapping" && (
              <MappingForm batchId={activeBatch.id} mapping={activeBatch.mapping as ImportMappingRecord} rowCount={activeBatch.rowCount} />
            )}

            {activeBatch.status === "review" && (
              <form action={applyImportAction} className="flex flex-col gap-4">
                <input type="hidden" name="batchId" value={activeBatch.id} />
                <p className="text-sm text-ink">
                  Mapping confirmed — <strong>{activeBatch.rowCount}</strong> row
                  {activeBatch.rowCount === 1 ? "" : "s"} ready to apply.
                </p>
                <fieldset className="flex flex-col gap-2 border border-rule p-3">
                  <legend className="t-label px-1">If a row matches an existing item (same name + unit)</legend>
                  <label className="flex items-center gap-2 text-sm text-ink">
                    <input type="radio" name="duplicateStrategy" value="skip" defaultChecked className="h-4 w-4" /> Skip it
                    (default)
                  </label>
                  <label className="flex items-center gap-2 text-sm text-ink">
                    <input type="radio" name="duplicateStrategy" value="update" className="h-4 w-4" /> Update it in place
                  </label>
                </fieldset>
                <button type="submit" className="t-btn-stamp self-start">
                  Apply import
                </button>
              </form>
            )}

            {activeBatch.status === "applied" && (
              <div className="flex flex-col items-start gap-3 text-sm">
                <Stamp>Applied</Stamp>
                <p className="text-ink">
                  Applied — <strong>{activeBatch.rowCount - activeBatch.unmatchedCount}</strong> item
                  {activeBatch.rowCount - activeBatch.unmatchedCount === 1 ? "" : "s"} added/updated,{" "}
                  <strong>{activeBatch.unmatchedCount}</strong> row{activeBatch.unmatchedCount === 1 ? "" : "s"} skipped,
                  out of {activeBatch.rowCount} total.
                </p>
                {applyAudit && applyAudit.issues.length > 0 && (
                  <details>
                    {/* `applied: true` entries are notes on rows that DID apply
                        (e.g. a markup that couldn't be parsed) — distinct from a
                        genuine skip, so the summary/label says "row notes," not
                        "skipped rows," and each line says which it was. */}
                    <summary className="t-label w-fit cursor-pointer text-ink-soft">Row notes</summary>
                    <ul className="ruled mt-2" data-density="ledger">
                      {applyAudit.issues.slice(0, 50).map((issue) => (
                        <li key={issue.rowIndex} className="t-data py-1 text-xs text-ink-soft">
                          Row {issue.rowIndex + 1} ({issue.applied ? "applied" : "skipped"}): {issue.reason}
                        </li>
                      ))}
                    </ul>
                    {applyAudit.issues.length > 50 && (
                      <p className="mt-1 text-xs text-ink-soft">
                        +{applyAudit.issues.length - 50} more — see the full list in the audit log.
                      </p>
                    )}
                  </details>
                )}
                <Link href="/settings/price-book" className="t-link">
                  View price book
                </Link>
              </div>
            )}

            {activeBatch.status === "failed" && (
              <p role="alert" className="text-sm text-ink">
                {activeBatch.error ?? "This import failed."}
              </p>
            )}
          </div>
        </TicketBlock>
      )}

      <TicketFrame title="Past imports" tone="pink" note="Record copy">
        {batches.length === 0 ? (
          <div className="p-4">
            <Blanks lines={2}>No imports yet.</Blanks>
          </div>
        ) : (
          <ul className="ruled" data-density="ledger">
            {batches.map((batch) => (
              <li key={batch.id} className="ruled-row flex flex-wrap items-center justify-between gap-3 px-4 py-2">
                <Link href={`/settings/price-book/import?batchId=${batch.id}`} className="t-link t-data text-sm">
                  {dateTimeFormatter.format(batch.createdAt)}
                </Link>
                <span className="flex flex-wrap items-center gap-3">
                  <Chip tone={BATCH_TONE[batch.status] ?? "ink"}>{batch.status}</Chip>
                  <span className="t-data text-xs text-ink-soft">
                    {batch.rowCount} row{batch.rowCount === 1 ? "" : "s"}
                    {batch.status === "applied" ? ` · ${batch.unmatchedCount} skipped` : ""}
                  </span>
                </span>
              </li>
            ))}
          </ul>
        )}
      </TicketFrame>
    </div>
  );
}

interface MappingFormProps {
  batchId: string;
  mapping: ImportMappingRecord | null;
  rowCount: number;
}

function MappingForm({ batchId, mapping, rowCount }: MappingFormProps) {
  const fieldMapping = mapping?.fieldMapping ?? {};
  const allHeaders = Array.from(
    new Set([...Object.values(fieldMapping).filter((h): h is string => Boolean(h)), ...(mapping?.unmatchedHeaders ?? [])]),
  );

  return (
    <form action={confirmMappingAction} className="flex flex-col gap-4">
      <input type="hidden" name="batchId" value={batchId} />
      <p className="max-w-[68ch] text-sm text-ink">
        {rowCount} row{rowCount === 1 ? "" : "s"} found.{" "}
        {mapping?.source === "ai" ? "Claude suggested the mapping below — " : "We matched columns automatically — "}
        review and adjust before continuing. Nothing is written until you confirm.
      </p>
      <div className="grid gap-4 sm:grid-cols-2">
        {PRICE_BOOK_IMPORT_FIELDS.map((field) => (
          <Field
            key={field.key}
            label={
              <>
                {field.label}
                {field.required && <span className="text-stamp-text"> *</span>}
              </>
            }
          >
            <select
              name={`mapping.${field.key}`}
              defaultValue={fieldMapping[field.key] ?? ""}
              aria-label={`Spreadsheet column for ${field.label}`}
              className="t-field"
              required={field.required}
            >
              <option value="">— none —</option>
              {allHeaders.map((header) => (
                <option key={header} value={header}>
                  {header}
                </option>
              ))}
            </select>
          </Field>
        ))}
      </div>
      <button type="submit" className="t-btn-stamp self-start">
        Confirm mapping
      </button>
    </form>
  );
}
