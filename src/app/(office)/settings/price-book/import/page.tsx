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
import { applyImportAction, confirmMappingAction } from "./actions";
import { BatchStatusPoller } from "./batch-status-poller";
import { CsvUploader } from "./csv-uploader";

interface PageProps {
  searchParams: Promise<{ batchId?: string; error?: string }>;
}

const FIELD_CLASS =
  "rounded-default border border-muted bg-background px-3 py-2 text-sm focus-visible:outline focus-visible:outline-2 focus-visible:outline-accent";
const LABEL_CLASS = "flex flex-col gap-1 text-sm";
const PRIMARY_BUTTON_CLASS =
  "self-start rounded-default bg-accent px-4 py-2 text-sm font-medium text-white hover:opacity-90 focus-visible:outline focus-visible:outline-2 focus-visible:outline-accent focus-visible:outline-offset-2";

const dateFormatter = new Intl.DateTimeFormat("en-US", { dateStyle: "medium", timeStyle: "short" });

/**
 * Price-book import (T068, group-N-brief.md): upload -> `claude-sonnet-5`
 * mapping suggestion (as an `ai_event`, when configured — deterministic
 * heuristics alone otherwise) -> human review -> apply. NOTHING applies
 * unreviewed (US4-AS1): the "Apply" button below only ever renders once the
 * batch is in `review` status, which `applyPriceBookImportBatch` itself
 * also enforces server-side.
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
        <h1 className="text-2xl font-semibold">Import price book</h1>
        <p className="text-sm text-foreground/70">Database is not configured.</p>
      </div>
    );
  }

  const batches = await listImportBatches(session, "price_book");
  const activeBatch = batchId ? await getImportBatch(session, batchId) : null;
  const applyAudit = activeBatch && (activeBatch.status === "applied" || activeBatch.status === "failed")
    ? await getLastApplyAudit(session, activeBatch.id)
    : null;

  return (
    <div className="flex flex-col gap-8">
      <header className="flex flex-col gap-1">
        <div className="flex items-center justify-between gap-3">
          <h1 className="text-2xl font-semibold">Import price book</h1>
          <Link href="/settings/price-book" className="text-sm text-accent underline underline-offset-2 hover:no-underline">
            Back to price book
          </Link>
        </div>
        <p className="max-w-2xl text-sm text-foreground/70">
          Bring your own materials, labor, and equipment rates in from a spreadsheet (CSV). You review and confirm the
          column mapping before anything is applied — nothing imports silently wrong (FR-006).
        </p>
      </header>

      {error && (
        <p role="alert" className="rounded-default border border-red-300 bg-red-50 p-3 text-sm text-red-800">
          {error}
        </p>
      )}

      {!hasIntegration("r2") && (
        <p className="rounded-default border border-muted p-4 text-sm text-foreground/70">
          File storage is not configured — CSV import is unavailable until it is.
        </p>
      )}
      {hasIntegration("r2") && !activeBatch && <CsvUploader />}

      {activeBatch && (
        <section className="flex flex-col gap-4 rounded-default border border-muted p-4">
          <h2 className="text-lg font-medium">
            Batch <span className="font-mono text-sm text-foreground/60">{activeBatch.id}</span>
          </h2>

          {activeBatch.status === "uploaded" && <BatchStatusPoller />}

          {activeBatch.status === "mapping" && (
            <MappingForm batchId={activeBatch.id} mapping={activeBatch.mapping as ImportMappingRecord} rowCount={activeBatch.rowCount} />
          )}

          {activeBatch.status === "review" && (
            <form action={applyImportAction} className="flex flex-col gap-3">
              <input type="hidden" name="batchId" value={activeBatch.id} />
              <p className="text-sm text-foreground/80">
                Mapping confirmed — <strong>{activeBatch.rowCount}</strong> row{activeBatch.rowCount === 1 ? "" : "s"} ready
                to apply.
              </p>
              <fieldset className="flex flex-col gap-1 text-sm">
                <legend className="mb-1 font-medium">If a row matches an existing item (same name + unit)</legend>
                <label className="flex items-center gap-2">
                  <input type="radio" name="duplicateStrategy" value="skip" defaultChecked /> Skip it (default)
                </label>
                <label className="flex items-center gap-2">
                  <input type="radio" name="duplicateStrategy" value="update" /> Update it in place
                </label>
              </fieldset>
              <button type="submit" className={PRIMARY_BUTTON_CLASS}>
                Apply import
              </button>
            </form>
          )}

          {activeBatch.status === "applied" && (
            <div className="flex flex-col gap-2 text-sm">
              <p className="text-foreground/80">
                Applied — <strong>{activeBatch.rowCount - activeBatch.unmatchedCount}</strong> item
                {activeBatch.rowCount - activeBatch.unmatchedCount === 1 ? "" : "s"} added/updated,{" "}
                <strong>{activeBatch.unmatchedCount}</strong> row{activeBatch.unmatchedCount === 1 ? "" : "s"} skipped, out
                of {activeBatch.rowCount} total.
              </p>
              {applyAudit && applyAudit.issues.length > 0 && (
                <details>
                  {/* `applied: true` entries are notes on rows that DID apply
                      (e.g. a markup that couldn't be parsed) — distinct from a
                      genuine skip, so the summary/label says "row notes," not
                      "skipped rows," and each line says which it was. */}
                  <summary className="cursor-pointer text-foreground/70">Row notes</summary>
                  <ul className="mt-2 flex flex-col gap-1 text-xs text-foreground/70">
                    {applyAudit.issues.slice(0, 50).map((issue) => (
                      <li key={issue.rowIndex}>
                        Row {issue.rowIndex + 1} ({issue.applied ? "applied" : "skipped"}): {issue.reason}
                      </li>
                    ))}
                  </ul>
                  {applyAudit.issues.length > 50 && (
                    <p className="mt-1 text-xs text-foreground/60">
                      +{applyAudit.issues.length - 50} more — see the full list in the audit log.
                    </p>
                  )}
                </details>
              )}
              <Link href="/settings/price-book" className="text-accent underline underline-offset-2 hover:no-underline">
                View price book
              </Link>
            </div>
          )}

          {activeBatch.status === "failed" && (
            <p role="alert" className="text-sm text-red-800">
              {activeBatch.error ?? "This import failed."}
            </p>
          )}
        </section>
      )}

      <section className="flex flex-col gap-3">
        <h2 className="text-lg font-medium">Past imports</h2>
        {batches.length === 0 ? (
          <p className="rounded-default border border-muted p-4 text-sm text-foreground/70">No imports yet.</p>
        ) : (
          <ul className="flex flex-col divide-y divide-muted rounded-default border border-muted">
            {batches.map((batch) => (
              <li key={batch.id} className="flex flex-wrap items-center justify-between gap-2 p-3 text-sm">
                <Link
                  href={`/settings/price-book/import?batchId=${batch.id}`}
                  className="text-accent underline underline-offset-2 hover:no-underline"
                >
                  {dateFormatter.format(batch.createdAt)}
                </Link>
                <span className="text-foreground/70">
                  {batch.status} &middot; {batch.rowCount} row{batch.rowCount === 1 ? "" : "s"}
                  {batch.status === "applied" ? ` (${batch.unmatchedCount} skipped)` : ""}
                </span>
              </li>
            ))}
          </ul>
        )}
      </section>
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
      <p className="text-sm text-foreground/80">
        {rowCount} row{rowCount === 1 ? "" : "s"} found.{" "}
        {mapping?.source === "ai" ? "Claude suggested the mapping below — " : "We matched columns automatically — "}
        review and adjust before continuing.
      </p>
      <div className="flex flex-col gap-3">
        {PRICE_BOOK_IMPORT_FIELDS.map((field) => (
          <label key={field.key} className={LABEL_CLASS}>
            {field.label}
            {field.required && <span className="text-red-700"> *</span>}
            <select name={`mapping.${field.key}`} defaultValue={fieldMapping[field.key] ?? ""} className={FIELD_CLASS} required={field.required}>
              <option value="">— none —</option>
              {allHeaders.map((header) => (
                <option key={header} value={header}>
                  {header}
                </option>
              ))}
            </select>
          </label>
        ))}
      </div>
      <button type="submit" className={PRIMARY_BUTTON_CLASS}>
        Confirm mapping
      </button>
    </form>
  );
}
