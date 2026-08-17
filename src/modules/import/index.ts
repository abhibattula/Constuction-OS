// SERVER-ONLY MODULE: writes to the database via withCompany and reads
// R2/Anthropic secrets indirectly (getObjectText/aiCall). Under plain
// Vitest/Node the `server-only` specifier is aliased to an empty stub —
// see vitest.config.ts.
import "server-only";

import { and, desc, eq, inArray, isNull } from "drizzle-orm";
import { z } from "zod";
import type { Database, DatabaseTransaction } from "@/db";
import { withCompany } from "@/db";
import { auditLog } from "@/db/schema/audit";
import {
  importBatch,
  IMPORT_BATCH_STATUSES,
  IMPORT_BATCH_TYPES,
  type ImportBatchStatus,
  type ImportBatchType,
} from "@/db/schema/import";
import {
  costComponentsForKind,
  priceBookItem,
  PRICE_BOOK_ITEM_KINDS,
  PRICE_BOOK_ITEM_UNITS,
  type PriceBookItemKind,
  type PriceBookItemUnit,
} from "@/db/schema/pricebook";
import { getObjectText } from "@/integrations/r2";
import type { Session } from "@/lib/auth";
import { hasIntegration } from "@/lib/env";
import { assertOwnedStorageKey, StorageKeyError } from "@/lib/storage-keys";
import { captureError } from "@/lib/observability";
import { AiUnavailableError, aiCall } from "@/modules/ai/client";
import { recordDispositionInTx } from "@/modules/ai/events";
import { writeAudit } from "@/modules/audit";

/**
 * Import engine (T067, group-N-brief.md): a shared, TYPE-AGNOSTIC pipeline —
 * CSV parsing, deterministic header-mapping heuristics, an optional
 * `claude-sonnet-5` mapping refinement (as an `ai_event`, kind
 * `import_mapping`), and a chunked/audited apply runner — that both
 * `src/modules/import` (price book, this file) and
 * `src/modules/import/customers.ts` (customers/history, T069) build on top
 * of by supplying their own `ImportTargetField[]` + row-applier callback.
 * `src/modules/import/index.ts` never imports `customers.ts` (one-directional
 * dependency — see that file's docstring) so there is no type-keyed registry
 * to keep in sync.
 *
 * State machine (data-model.md, US4-AS1 "nothing imports silently wrong"):
 *   `uploaded` -[runMapping]-> `mapping` -[confirmMapping]-> `review`
 *   -[applyImportBatch, owner_office only]-> `applied` | `failed`.
 * `applyImportBatch` is the ONLY function that reads a batch out of
 * `review` — every earlier stage is, by construction, pre-human-review, so
 * this is where "nothing applies unreviewed" is enforced structurally.
 */

export { IMPORT_BATCH_STATUSES, IMPORT_BATCH_TYPES };
export type { ImportBatchStatus, ImportBatchType };

export class ImportDomainError extends Error {
  constructor(
    message: string,
    readonly code: "not_found" | "invalid_status" | "invalid_content_type" | "forbidden",
  ) {
    super(message);
    this.name = "ImportDomainError";
  }
}

// --- CSV parsing (RFC-4180-safe, hand-rolled — same "no eval/no exotic
// dependency for a closed, security-sensitive parsing job" posture as
// src/modules/pricebook/formula.ts's formula evaluator) --------------------

export interface ParsedCsv {
  headers: string[];
  rows: string[][];
}

/**
 * Character-by-character state machine: handles quoted fields (embedded
 * commas/newlines), the `""` escaped-quote convention, and both CRLF and
 * bare-LF line endings. Deliberately lenient about a stray `"` appearing
 * mid-field (treated as a literal character, not a syntax error) — real-
 * world "CSV" exports are not always strictly RFC-4180, and a hard parse
 * failure on a merely-unusual file is a worse outcome than accepting it.
 * A trailing blank line (the common "file ends with a newline" case) is
 * dropped, not returned as a spurious empty final row.
 */
export function parseCsv(text: string): ParsedCsv {
  const records: string[][] = [];
  let row: string[] = [];
  let field = "";
  let inQuotes = false;
  let sawAnyContentInRecord = false;

  const endField = () => {
    row.push(field);
    field = "";
  };
  const endRow = () => {
    endField();
    records.push(row);
    row = [];
    sawAnyContentInRecord = false;
  };

  let i = 0;
  const len = text.length;
  while (i < len) {
    const ch = text[i];
    if (inQuotes) {
      if (ch === '"') {
        if (text[i + 1] === '"') {
          field += '"';
          i += 2;
          continue;
        }
        inQuotes = false;
        i += 1;
        continue;
      }
      field += ch;
      i += 1;
      continue;
    }

    if (ch === '"' && field === "") {
      inQuotes = true;
      sawAnyContentInRecord = true;
      i += 1;
      continue;
    }
    if (ch === ",") {
      endField();
      sawAnyContentInRecord = true;
      i += 1;
      continue;
    }
    if (ch === "\r" || ch === "\n") {
      if (ch === "\r" && text[i + 1] === "\n") i += 1;
      endRow();
      i += 1;
      continue;
    }
    field += ch;
    sawAnyContentInRecord = true;
    i += 1;
  }
  if (sawAnyContentInRecord || field !== "" || row.length > 0) {
    endRow();
  }

  if (records.length === 0) {
    return { headers: [], rows: [] };
  }
  const [headerRow, ...dataRows] = records;
  const headers = headerRow!.map((h) => h.trim());
  return { headers, rows: dataRows };
}

/** Zip-family binary signature (`PK\x03\x04`) — catches XLSX/DOCX/etc. uploaded despite the content-type check, decoded losslessly through UTF-8 since these are single-byte ASCII/control code points. */
function looksLikeZipArchive(text: string): boolean {
  return text.startsWith("PK");
}

// --- Header-mapping heuristics ---------------------------------------------

export interface ImportTargetField {
  key: string;
  label: string;
  required: boolean;
  /** Additional header spellings this field should match, compared normalized (see `normalizeHeaderToken`). */
  aliases: string[];
}

function normalizeHeaderToken(value: string): string {
  return value.trim().toLowerCase().replace(/[^a-z0-9]+/g, "");
}

export interface HeaderMatchResult {
  /** targetField.key -> the ORIGINAL header string it matched, or `null` when nothing matched. */
  mapping: Record<string, string | null>;
  unmatchedHeaders: string[];
  missingRequiredFields: string[];
}

/**
 * Deterministic heuristic mapping (binding decision 2: "Deterministic
 * heuristics FIRST"): exact normalized match against a field's key/label/
 * aliases, then a substring-containment fuzzy fallback. Each header claims
 * at most one field and vice versa (first target field in `targetFields`
 * order wins a contested header) — deterministic, no randomness, same
 * output for the same input every time (required for this to be
 * "fully sufficient" with zero AI configured).
 *
 * TWO FULL PASSES over every field — exact match for ALL fields, THEN fuzzy
 * for whatever's left — rather than one field doing exact-then-fuzzy before
 * moving to the next. That ordering matters: e.g. header "Unit Cost ($)"
 * normalizes to "unitcost", which is a fuzzy substring match for field
 * `unit` ("unit".includes-of "unitcost") as well as an EXACT match for
 * field `unitCost`. A single interleaved pass would let `unit` (earlier in
 * `PRICE_BOOK_IMPORT_FIELDS`) greedily fuzzy-claim that header before
 * `unitCost` ever gets a chance at its exact match. Two passes guarantee
 * every exact match wins over every fuzzy match, regardless of field order.
 */
export function matchHeaders(headers: string[], targetFields: ImportTargetField[]): HeaderMatchResult {
  const normalizedHeaders = headers.map((h) => ({ original: h, normalized: normalizeHeaderToken(h) }));
  const claimed = new Set<string>();
  const mapping: Record<string, string | null> = {};
  const candidatesByField = new Map<string, string[]>();
  for (const field of targetFields) {
    candidatesByField.set(field.key, [field.key, field.label, ...field.aliases].map(normalizeHeaderToken).filter((c) => c.length > 0));
  }

  for (const field of targetFields) {
    const candidates = candidatesByField.get(field.key)!;
    const match = normalizedHeaders.find((h) => !claimed.has(h.original) && candidates.includes(h.normalized));
    if (match) {
      claimed.add(match.original);
      mapping[field.key] = match.original;
    }
  }

  for (const field of targetFields) {
    if (mapping[field.key]) continue;
    const candidates = candidatesByField.get(field.key)!;
    const match = normalizedHeaders.find(
      (h) =>
        !claimed.has(h.original) &&
        h.normalized.length > 0 &&
        candidates.some((c) => h.normalized.includes(c) || c.includes(h.normalized)),
    );
    if (match) {
      claimed.add(match.original);
      mapping[field.key] = match.original;
    } else {
      mapping[field.key] = null;
    }
  }

  const unmatchedHeaders = normalizedHeaders.filter((h) => !claimed.has(h.original)).map((h) => h.original);
  const missingRequiredFields = targetFields.filter((f) => f.required && !mapping[f.key]).map((f) => f.key);

  return { mapping, unmatchedHeaders, missingRequiredFields };
}

// --- AI mapping refinement (kind `import_mapping`) -------------------------

const aiMappingSchema = z.object({ mapping: z.record(z.string(), z.string().nullable()) });

export interface SuggestMappingWithAiParams {
  session: Session;
  headers: string[];
  sampleRows: string[][];
  targetFields: ImportTargetField[];
  db?: Database;
}

export interface AiMappingSuggestion {
  aiEventId: string;
  mapping: Record<string, string | null>;
}

/**
 * `aiCall` kind `import_mapping` (constitution II — governed exactly like
 * every other AI pipeline). Called ONLY when the deterministic heuristic
 * above left a required field unmapped, and ONLY augments the heuristic's
 * result (never overrides a header the heuristic already matched
 * confidently) — see `runMapping`. Returns `null` (never throws) when AI is
 * unavailable or the call itself fails for any reason: AI is never
 * load-bearing for import (binding decision 2: "the deterministic path must
 * be fully sufficient").
 */
export async function suggestMappingWithAi(params: SuggestMappingWithAiParams): Promise<AiMappingSuggestion | null> {
  const { session, headers, sampleRows, targetFields, db } = params;
  try {
    const result = await aiCall({
      session,
      kind: "import_mapping",
      input: {
        headers,
        sampleRows: sampleRows.slice(0, 3),
        targetFields: targetFields.map((f) => ({ key: f.key, label: f.label, required: f.required })),
      },
      schema: aiMappingSchema,
      system:
        'You map spreadsheet column headers to a fixed set of target fields for a construction company data import. Respond with JSON {"mapping": {"<targetFieldKey>": "<headerStringOrNull>", ...}} — one entry per target field key given. Every non-null value MUST be copied verbatim from the provided headers list; never invent a header name. Use null when no header is a good match for that field.',
      db,
    });
    return { aiEventId: result.aiEventId, mapping: result.output.mapping };
  } catch (error) {
    if (error instanceof AiUnavailableError) return null;
    captureError(error, { stage: "import-mapping-ai" });
    return null;
  }
}

// --- Mapping record stored on import_batch.mapping -------------------------

export interface ImportMappingRecord {
  fieldMapping: Record<string, string | null>;
  unmatchedHeaders: string[];
  missingRequiredFields: string[];
  source: "heuristic" | "ai" | "human";
  aiEventId?: string | null;
}

function mappingValuesEqual(a: Record<string, string | null>, b: Record<string, string | null>, targetFields: ImportTargetField[]): boolean {
  return targetFields.every((f) => (a[f.key] ?? null) === (b[f.key] ?? null));
}

// --- Batch CRUD --------------------------------------------------------------

/** Only CSV is supported this slice (binding decision 1: "XLSX explicitly OUT of scope"). */
const ALLOWED_IMPORT_CONTENT_TYPES = new Set(["text/csv"]);

export interface CreateImportBatchParams {
  type: ImportBatchType;
  /** R2 storage key the client already presigned-uploaded the CSV to (POST /api/uploads, purpose "import"). */
  fileUrl: string;
  contentType: string;
}

export interface ImportBatchResult {
  batchId: string;
}

/**
 * Creates the batch row (`status: "uploaded"`). Content-type is validated
 * HERE — not just at the presigned-upload step — because `/api/uploads`'s
 * allowlist is shared across every upload purpose (photos, logos, PDFs) and
 * intentionally permits XLSX for OTHER purposes; only the import path
 * rejects it, with an honest, specific message (binding decision 1) rather
 * than a generic "unsupported file" — XLSX import is a documented, explicit
 * non-goal for this slice, not a bug.
 */
export async function createImportBatch(session: Session, params: CreateImportBatchParams, db?: Database): Promise<ImportBatchResult> {
  if (!ALLOWED_IMPORT_CONTENT_TYPES.has(params.contentType)) {
    throw new ImportDomainError(
      `"${params.contentType}" is not supported — only CSV import is supported in this release. Export/save your spreadsheet as CSV (.csv) and try again.`,
      "invalid_content_type",
    );
  }

  // Polish audit C2: `fileUrl` is a CLIENT-SUPPLIED R2 key that runMapping
  // will later dereference (`getObjectText`) and surface parsed content
  // from — it MUST sit under this tenant's own `import/` prefix, or a key
  // lifted from another tenant's export bundle becomes a cross-tenant read
  // straight through the mapping preview, entirely outside RLS.
  try {
    assertOwnedStorageKey(session.companyId, params.fileUrl, ["import"]);
  } catch (error) {
    if (error instanceof StorageKeyError) {
      throw new ImportDomainError("This file reference does not belong to your company.", "forbidden");
    }
    throw error;
  }

  return withCompany(
    session.companyId,
    async (tx) => {
      const [row] = await tx
        .insert(importBatch)
        .values({
          companyId: session.companyId,
          type: params.type,
          fileUrl: params.fileUrl,
          status: "uploaded",
          createdBy: session.userId,
        })
        .returning({ id: importBatch.id });
      if (!row) {
        throw new Error("createImportBatch: insert returned no row");
      }

      await writeAudit(tx, {
        companyId: session.companyId,
        entityType: "import_batch",
        entityId: row.id,
        action: "created",
        actorUserId: session.userId,
        newValue: { type: params.type, fileUrl: params.fileUrl, contentType: params.contentType },
      });

      return { batchId: row.id };
    },
    db,
  );
}

export async function requireImportBatch(tx: DatabaseTransaction, batchId: string): Promise<typeof importBatch.$inferSelect> {
  const [row] = await tx.select().from(importBatch).where(eq(importBatch.id, batchId)).limit(1);
  if (!row) {
    throw new ImportDomainError(`Import batch ${batchId} not found`, "not_found");
  }
  return row;
}

export async function getImportBatch(session: Session, batchId: string, db?: Database): Promise<typeof importBatch.$inferSelect | null> {
  return withCompany(
    session.companyId,
    async (tx) => {
      const [row] = await tx.select().from(importBatch).where(eq(importBatch.id, batchId)).limit(1);
      return row ?? null;
    },
    db,
  );
}

export interface ImportApplyAuditSummary {
  appliedCount: number;
  unmatchedCount: number;
  rowCount: number;
  /** `applied: true` entries are notes on rows that DID apply (e.g. a possible customer duplicate, or a markup that couldn't be parsed) — never a skip reason. See `ApplyRowIssue`. */
  issues: { rowIndex: number; reason: string; applied?: boolean }[];
}

/**
 * The most recent `applied`/`apply_failed` audit row for this batch, if
 * any — the review UI's "here's exactly which rows were skipped and why"
 * detail (binding decision 3: "unmatched rows listed with reasons ...
 * never silent"). `applyImportBatch` writes exactly ONE such row per apply
 * attempt (never per-row), so "most recent" is unambiguous even across a
 * batch that was somehow applied more than once.
 */
export async function getLastApplyAudit(session: Session, batchId: string, db?: Database): Promise<ImportApplyAuditSummary | null> {
  return withCompany(
    session.companyId,
    async (tx) => {
      const rows = await tx
        .select({ newValue: auditLog.newValue })
        .from(auditLog)
        .where(and(eq(auditLog.entityType, "import_batch"), eq(auditLog.entityId, batchId), inArray(auditLog.action, ["applied", "apply_failed"])))
        .orderBy(desc(auditLog.at))
        .limit(1);
      const row = rows[0];
      return (row?.newValue as ImportApplyAuditSummary | undefined) ?? null;
    },
    db,
  );
}

export async function listImportBatches(session: Session, type: ImportBatchType, db?: Database): Promise<(typeof importBatch.$inferSelect)[]> {
  return withCompany(
    session.companyId,
    (tx) => tx.select().from(importBatch).where(eq(importBatch.type, type)),
    db,
  );
}

/**
 * Marks a batch `failed`. `expectedStatus`, when given, guards the UPDATE
 * with `WHERE status = expectedStatus` and reports (via the return value)
 * whether it actually applied — used by `runMapping` (code review fix
 * round 1, IMPORTANT 3) so a late/duplicate delivery that loses the race
 * against a batch the human has already moved past `uploaded` cannot
 * stomp its status/error. Omitted (the `applyImportBatch` catch path)
 * preserves the original unconditional-update behavior, since that call
 * site has already validated `status === "review"` immediately before the
 * apply run started and isn't guarding against the same race.
 */
async function markImportBatchFailed(
  session: Session,
  batchId: string,
  message: string,
  db?: Database,
  expectedStatus?: ImportBatchStatus,
): Promise<boolean> {
  return withCompany(
    session.companyId,
    async (tx) => {
      const whereClause = expectedStatus
        ? and(eq(importBatch.id, batchId), eq(importBatch.status, expectedStatus))
        : eq(importBatch.id, batchId);
      const updated = await tx.update(importBatch).set({ status: "failed", error: message }).where(whereClause).returning({ id: importBatch.id });
      if (updated.length === 0) {
        return false;
      }
      await writeAudit(tx, {
        companyId: session.companyId,
        entityType: "import_batch",
        entityId: batchId,
        action: "failed",
        actorUserId: session.userId,
        newValue: { error: message },
      });
      return true;
    },
    db,
  );
}

// --- Step 1: parse + propose mapping (uploaded -> mapping | failed) --------

export interface RunMappingParams {
  session: Session;
  batchId: string;
  targetFields: ImportTargetField[];
  /** Injectable for tests — defaults to `getObjectText` (real R2 fetch). */
  fetchText?: (fileUrl: string) => Promise<string>;
  db?: Database;
}

export interface RunMappingResult {
  status: "mapping" | "failed" | "skipped";
  error?: string;
}

/**
 * `import/batch.uploaded`'s "parse; propose mapping" steps (contracts/
 * events.md), directly testable (no Inngest `step` wrapper — mirrors
 * src/jobs/estimate-draft.ts's `runEstimateDraft`/src/jobs/geocode.ts's
 * `runGeocodeProperty` pattern; the thin Inngest wrapper lives in
 * src/jobs/import.ts). Re-fetches and re-parses the CSV from R2 rather than
 * persisting parsed rows in Postgres — the file is the single source of
 * truth throughout the batch's lifecycle, so every stage (`confirmMapping`,
 * `applyImportBatch`) independently re-derives from it.
 *
 * STATUS-GUARDED (code review fix round 1, IMPORTANT 3): this function
 * ONLY ever transitions a batch OUT of `uploaded`. Inngest's at-least-once
 * delivery means `import/batch.uploaded` can legitimately arrive more than
 * once for the same batch (a retry after a lost ack, redelivery, ...) — a
 * SECOND `runMapping` run for a batch a human has ALREADY confirmed a
 * mapping for (now `review`, or even `applied`) must never silently knock
 * it back to `mapping` and overwrite that human-confirmed mapping with a
 * freshly-recomputed heuristic/AI one. The check at the top handles the
 * common case (the batch has moved on by the time this runs); the FINAL
 * write is additionally a guarded `UPDATE ... WHERE status = 'uploaded'`
 * (checking the affected row count) so an even narrower race — two
 * `runMapping` invocations both passing the top-of-function check before
 * either writes — still can't produce two conflicting writes. Either guard
 * losing resolves to `{status: "skipped"}`, never an error and never a
 * silent no-op that pretends to have succeeded.
 */
export async function runMapping(params: RunMappingParams): Promise<RunMappingResult> {
  // Default fetch is tenant-scoped at the R2 boundary too (polish audit C2)
  // — the persisted key was validated at createImportBatch time, but the
  // dereference itself re-asserts the prefix so a legacy/hand-edited row
  // can never read outside this tenant.
  const { session, batchId, targetFields, fetchText = (fileUrl: string) => getObjectText(fileUrl, params.session.companyId), db } = params;

  const batch = await withCompany(session.companyId, (tx) => requireImportBatch(tx, batchId), db);
  if (batch.status !== "uploaded") {
    return { status: "skipped" };
  }

  let text: string;
  try {
    text = await fetchText(batch.fileUrl);
  } catch (error) {
    captureError(error, { batchId, stage: "import-mapping-fetch" });
    const message = "Could not read the uploaded file from storage.";
    const applied = await markImportBatchFailed(session, batchId, message, db, "uploaded");
    return applied ? { status: "failed", error: message } : { status: "skipped" };
  }

  if (looksLikeZipArchive(text)) {
    const message =
      "This looks like an Excel (.xlsx) or other binary file, not CSV — only CSV import is supported in this release. Export/save as CSV and re-upload.";
    const applied = await markImportBatchFailed(session, batchId, message, db, "uploaded");
    return applied ? { status: "failed", error: message } : { status: "skipped" };
  }

  const parsed = parseCsv(text);
  if (parsed.headers.length === 0) {
    const message = "This file has no header row — nothing to map.";
    const applied = await markImportBatchFailed(session, batchId, message, db, "uploaded");
    return applied ? { status: "failed", error: message } : { status: "skipped" };
  }

  const heuristic = matchHeaders(parsed.headers, targetFields);
  let mappingRecord: ImportMappingRecord = {
    fieldMapping: heuristic.mapping,
    unmatchedHeaders: heuristic.unmatchedHeaders,
    missingRequiredFields: heuristic.missingRequiredFields,
    source: "heuristic",
    aiEventId: null,
  };

  if (heuristic.missingRequiredFields.length > 0 && hasIntegration("anthropic")) {
    const ai = await suggestMappingWithAi({ session, headers: parsed.headers, sampleRows: parsed.rows, targetFields, db });
    if (ai) {
      // AI only fills gaps the heuristic left unmapped, and only with a
      // header that genuinely exists in this file — never overrides a
      // confident heuristic match, never invents a column (binding
      // decision 2).
      const merged: Record<string, string | null> = { ...heuristic.mapping };
      for (const field of targetFields) {
        const suggestion = ai.mapping[field.key];
        if (!merged[field.key] && suggestion && parsed.headers.includes(suggestion)) {
          merged[field.key] = suggestion;
        }
      }
      const missingRequiredFields = targetFields.filter((f) => f.required && !merged[f.key]).map((f) => f.key);
      const mappedHeaders = new Set(Object.values(merged).filter((h): h is string => h !== null));
      const unmatchedHeaders = parsed.headers.filter((h) => !mappedHeaders.has(h));
      mappingRecord = { fieldMapping: merged, unmatchedHeaders, missingRequiredFields, source: "ai", aiEventId: ai.aiEventId };
    }
  }

  const wrote = await withCompany(
    session.companyId,
    async (tx) => {
      // Guarded UPDATE + rowcount check (IMPORTANT 3): closes the narrower
      // race where a SECOND runMapping call for this batch passed the
      // top-of-function status check before this one's write landed.
      const updated = await tx
        .update(importBatch)
        .set({ status: "mapping", rowCount: parsed.rows.length, mapping: mappingRecord })
        .where(and(eq(importBatch.id, batchId), eq(importBatch.status, "uploaded")))
        .returning({ id: importBatch.id });
      if (updated.length === 0) {
        return false;
      }
      await writeAudit(tx, {
        companyId: session.companyId,
        entityType: "import_batch",
        entityId: batchId,
        action: "mapping_proposed",
        // Guarded transition uploaded -> mapping: the guard predicate IS
        // the pre-image (fix round 1, review finding 7 rule).
        previousValue: { status: "uploaded" },
        newValue: mappingRecord,
      });
      return true;
    },
    db,
  );

  return wrote ? { status: "mapping" } : { status: "skipped" };
}

// --- Step 2: human confirms the mapping (mapping -> review) ----------------

export interface ConfirmMappingParams {
  session: Session;
  batchId: string;
  targetFields: ImportTargetField[];
  finalMapping: Record<string, string | null>;
  db?: Database;
}

/**
 * The human review step for the MAPPING itself (distinct from the apply
 * gate below): records `ai_event.disposition` (`accepted` if the human's
 * final mapping matches the AI suggestion verbatim, `edited` otherwise —
 * same disposition semantics as estimate line review) when this batch's
 * mapping carries an `ai_event_id`, then advances `mapping -> review`.
 */
export async function confirmMapping(params: ConfirmMappingParams): Promise<void> {
  const { session, batchId, targetFields, finalMapping, db } = params;

  await withCompany(
    session.companyId,
    async (tx) => {
      const batch = await requireImportBatch(tx, batchId);
      if (batch.status !== "mapping") {
        throw new ImportDomainError(
          `Import batch ${batchId} must be in "mapping" status to confirm a mapping (current: ${batch.status}).`,
          "invalid_status",
        );
      }

      const missingRequiredFields = targetFields.filter((f) => f.required && !finalMapping[f.key]).map((f) => f.key);
      if (missingRequiredFields.length > 0) {
        throw new ImportDomainError(
          `Map every required field before continuing: ${missingRequiredFields.join(", ")}.`,
          "invalid_status",
        );
      }

      const existing = batch.mapping as ImportMappingRecord | null;
      if (existing?.aiEventId) {
        const disposition = mappingValuesEqual(existing.fieldMapping, finalMapping, targetFields) ? "accepted" : "edited";
        await recordDispositionInTx(tx, session, existing.aiEventId, disposition);
      }

      const newMapping: ImportMappingRecord = {
        fieldMapping: finalMapping,
        unmatchedHeaders: existing?.unmatchedHeaders ?? [],
        missingRequiredFields: [],
        source: "human",
        aiEventId: existing?.aiEventId ?? null,
      };

      await tx.update(importBatch).set({ status: "review", mapping: newMapping }).where(eq(importBatch.id, batchId));
      await writeAudit(tx, {
        companyId: session.companyId,
        entityType: "import_batch",
        entityId: batchId,
        action: "mapping_confirmed",
        actorUserId: session.userId,
        previousValue: existing,
        newValue: newMapping,
      });
    },
    db,
  );
}

// --- Step 3: apply (review -> applied | failed), owner_office only, chunked+audited ---

export const IMPORT_APPLY_CHUNK_SIZE = 500;

export type RowRecord = Record<string, string>;

/**
 * `ok: true` optionally carries `note` (code review fix round 1, IMPORTANT
 * 7b): a row can APPLY successfully and still be worth flagging for human
 * attention — e.g. a customer import row that matches an existing
 * customer's dedupe fingerprint (a live suggestion, not silently merged —
 * see src/modules/import/customers.ts) is still inserted as its own row,
 * but the batch's issues list should say so, not stay silent about it. A
 * `note` is NEVER counted toward `unmatchedCount`/`ApplyRowIssue.applied`
 * distinguishes the two shapes downstream (see `ApplyRowIssue`).
 */
export type ApplyRowOutcome = { ok: true; note?: string } | { ok: false; reason: string };

export type ApplyRowFn<TOptions> = (
  tx: DatabaseTransaction,
  session: Session,
  row: RowRecord,
  rowIndex: number,
  options: TOptions,
) => Promise<ApplyRowOutcome>;

export interface ApplyRowIssue {
  rowIndex: number;
  reason: string;
  /** `true` when this row DID apply (its `note`, not a skip reason) — never counted toward `unmatchedCount`. Omitted/`false` for an actual skip. */
  applied?: boolean;
}

export interface ApplyImportBatchResult {
  appliedCount: number;
  unmatchedCount: number;
  issues: ApplyRowIssue[];
}

export interface ApplyImportBatchParams<TOptions> {
  session: Session;
  batchId: string;
  targetFields: ImportTargetField[];
  applyRow: ApplyRowFn<TOptions>;
  options: TOptions;
  fetchText?: (fileUrl: string) => Promise<string>;
  db?: Database;
}

/**
 * The human 'apply' action (US4-AS1, binding decision 3: "owner_office").
 * Requires `status = "review"` — the ONLY place a batch is read OUT of
 * `review`, which is what makes "nothing applies unreviewed" structural
 * rather than a UI convention. Re-fetches + re-parses the CSV (same
 * rationale as `runMapping`), maps each row into a `RowRecord` keyed by
 * target-field key using the batch's CONFIRMED mapping, then applies in
 * chunks of `IMPORT_APPLY_CHUNK_SIZE` rows, each chunk its own
 * `withCompany` transaction (binding decision 3: "500 rows/tx"). Every row
 * the caller's `applyRow` rejects is collected with its reason — "unmatched
 * rows listed with reasons and skipped on apply (never silent)" — and the
 * batch ends with exactly ONE audit row carrying the full counts + issue
 * list (binding decision 3: "batch-level audit row with counts"), not one
 * per row. An unexpected failure mid-apply (a bug, a DB error — as opposed
 * to an expected per-row validation rejection) marks the batch `failed`
 * with whatever succeeded before the failure, rather than leaving it
 * silently stuck in `review`.
 */
export async function applyImportBatch<TOptions>(params: ApplyImportBatchParams<TOptions>): Promise<ApplyImportBatchResult> {
  // Same tenant-scoped default fetch as runMapping (polish audit C2).
  const { session, batchId, targetFields, applyRow, options, fetchText = (fileUrl: string) => getObjectText(fileUrl, params.session.companyId), db } = params;

  if (session.role !== "owner_office") {
    throw new ImportDomainError("Only an owner/office user can apply an import.", "forbidden");
  }

  const batch = await withCompany(session.companyId, (tx) => requireImportBatch(tx, batchId), db);
  if (batch.status !== "review") {
    throw new ImportDomainError(
      `Import batch ${batchId} must be in "review" status to apply (current: ${batch.status}) — nothing applies without human review.`,
      "invalid_status",
    );
  }
  const mappingRecord = batch.mapping as ImportMappingRecord | null;
  if (!mappingRecord) {
    throw new ImportDomainError(`Import batch ${batchId} has no confirmed mapping.`, "invalid_status");
  }

  let text: string;
  try {
    text = await fetchText(batch.fileUrl);
  } catch (error) {
    captureError(error, { batchId, stage: "import-apply-fetch" });
    const message = "Could not read the uploaded file from storage.";
    await markImportBatchFailed(session, batchId, message, db);
    throw new ImportDomainError(message, "invalid_status");
  }
  const parsed = parseCsv(text);

  const rows: RowRecord[] = parsed.rows.map((cells) => {
    const record: RowRecord = {};
    for (const field of targetFields) {
      const header = mappingRecord.fieldMapping[field.key];
      const colIndex = header ? parsed.headers.indexOf(header) : -1;
      record[field.key] = colIndex >= 0 ? (cells[colIndex] ?? "").trim() : "";
    }
    return record;
  });

  const issues: ApplyRowIssue[] = [];
  let appliedCount = 0;
  let unmatchedCount = 0;

  try {
    for (let chunkStart = 0; chunkStart < rows.length; chunkStart += IMPORT_APPLY_CHUNK_SIZE) {
      const chunk = rows.slice(chunkStart, chunkStart + IMPORT_APPLY_CHUNK_SIZE);
      // Accumulate this chunk's outcomes LOCALLY, not into the outer
      // appliedCount/unmatchedCount/issues — code review fix round 1,
      // IMPORTANT 2: the outer variables used to be mutated DIRECTLY
      // inside this callback, so a row that threw partway through a chunk
      // (rows 1..N-1 already recorded "applied" in memory) left those
      // in-memory counts standing even though withCompany's transaction
      // wrapper rolls back the ENTIRE chunk — including those earlier
      // rows' inserts — the moment any row in it throws. The counts
      // reported to the caller (and written into the failure message /
      // apply_failed audit row below) must reflect only chunks that
      // actually COMMITTED; folding a chunk's results into the outer
      // counters is therefore deferred until AFTER `withCompany` returns
      // successfully.
      const chunkIssues: ApplyRowIssue[] = [];
      let chunkAppliedCount = 0;
      let chunkUnmatchedCount = 0;
      await withCompany(
        session.companyId,
        async (tx) => {
          for (let offset = 0; offset < chunk.length; offset += 1) {
            const rowIndex = chunkStart + offset;
            const outcome = await applyRow(tx, session, chunk[offset]!, rowIndex, options);
            if (outcome.ok) {
              chunkAppliedCount += 1;
              // A note on an APPLIED row (IMPORTANT 7b, e.g. "possible
              // duplicate of an existing customer") is recorded for
              // visibility but never counted as unmatched — the row
              // genuinely applied.
              if (outcome.note) {
                chunkIssues.push({ rowIndex, reason: outcome.note, applied: true });
              }
            } else {
              chunkUnmatchedCount += 1;
              chunkIssues.push({ rowIndex, reason: outcome.reason });
            }
          }
        },
        db,
      );
      // Reached only once the chunk's transaction has committed.
      appliedCount += chunkAppliedCount;
      unmatchedCount += chunkUnmatchedCount;
      issues.push(...chunkIssues);
    }
  } catch (error) {
    captureError(error, { batchId, stage: "import-apply" });
    const message = `The import failed partway through (after ${appliedCount} row(s) applied) — see audit_log for what was applied before the failure.`;
    await withCompany(
      session.companyId,
      async (tx) => {
        await tx
          .update(importBatch)
          .set({ status: "failed", error: message, rowCount: rows.length, unmatchedCount })
          .where(eq(importBatch.id, batchId));
        await writeAudit(tx, {
          companyId: session.companyId,
          entityType: "import_batch",
          entityId: batchId,
          action: "apply_failed",
          actorUserId: session.userId,
          previousValue: { status: "review" },
          newValue: { appliedCount, unmatchedCount, issues: issues.slice(0, 500) },
        });
      },
      db,
    );
    throw new ImportDomainError(message, "invalid_status");
  }

  await withCompany(
    session.companyId,
    async (tx) => {
      await tx
        .update(importBatch)
        .set({ status: "applied", rowCount: rows.length, unmatchedCount })
        .where(eq(importBatch.id, batchId));
      await writeAudit(tx, {
        companyId: session.companyId,
        entityType: "import_batch",
        entityId: batchId,
        action: "applied",
        actorUserId: session.userId,
        // review -> applied: applyImportBatch validated `review` before the
        // run and is the only reader out of it.
        previousValue: { status: "review" },
        newValue: { appliedCount, unmatchedCount, rowCount: rows.length, issues: issues.slice(0, 500) },
      });
    },
    db,
  );

  return { appliedCount, unmatchedCount, issues };
}

// --- Price book target fields + applier -------------------------------------

export const PRICE_BOOK_IMPORT_FIELDS: ImportTargetField[] = [
  { key: "name", label: "Name", required: true, aliases: ["item", "item name", "description", "material"] },
  { key: "kind", label: "Kind", required: false, aliases: ["type", "category"] },
  { key: "unit", label: "Unit", required: true, aliases: ["uom", "unit of measure"] },
  { key: "unitCost", label: "Unit cost ($)", required: true, aliases: ["cost", "price", "unit price", "rate", "unit cost"] },
  { key: "markup", label: "Markup (%)", required: false, aliases: ["markup percent", "margin"] },
  { key: "sku", label: "SKU", required: false, aliases: ["item code", "part number", "code"] },
  /**
   * Feature 002, review finding 6. Optional: a catalog export from another
   * system may carry it, and most will not. Absent or blank means `false` —
   * research.md D7's important default, because waste applies to field
   * shingles and not to starter course, ridge cap, drip edge or flashing.
   */
  {
    key: "wasteApplies",
    label: "Waste applies",
    required: false,
    aliases: ["waste", "takes waste", "apply waste", "waste factor applies"],
  },
];

/**
 * The spellings a spreadsheet actually uses for yes. Anything else — blank
 * included — is `false`, which is the safe direction: a waste factor
 * applied to an item that does not take one silently inflates a quantity,
 * while a missing one is visible in the number.
 */
const TRUTHY_CELLS: ReadonlySet<string> = new Set(["true", "t", "yes", "y", "1", "x"]);

function parseBooleanCell(value: string | undefined): boolean {
  return TRUTHY_CELLS.has((value ?? "").trim().toLowerCase());
}

const PRICE_BOOK_KIND_ALIASES: Record<string, PriceBookItemKind> = {
  materials: "material",
  labour: "labor",
  equip: "equipment",
  dump: "disposal",
  misc: "other",
  miscellaneous: "other",
};

/**
 * `kind` is NOT a required target field (unlike `unit`/`unitCost` — many
 * real-world price-book exports have no "type" column at all), so a BLANK
 * cell defaults to `"material"` (the most common catalog kind) rather than
 * failing the row — there is no ambiguity risk in that default the way
 * there would be for `unit` (sq vs. sqft vs. lf are NOT interchangeable
 * defaults; see `normalizePriceBookUnit`, which stays strict). Only
 * NON-BLANK, unrecognized text returns `null` ("unknown kind -> unmatched",
 * binding decision 2) — a typo should never be silently reinterpreted as
 * "material".
 */
function normalizePriceBookKind(raw: string): PriceBookItemKind | null {
  const trimmed = raw.trim().toLowerCase();
  if (!trimmed) return "material";
  const found = PRICE_BOOK_ITEM_KINDS.find((k) => k === trimmed);
  if (found) return found;
  return PRICE_BOOK_KIND_ALIASES[trimmed] ?? null;
}

const PRICE_BOOK_UNIT_ALIASES: Record<string, PriceBookItemUnit> = {
  squares: "sq",
  "square feet": "sqft",
  sf: "sqft",
  "linear feet": "lf",
  "linear ft": "lf",
  each: "ea",
  hour: "hr",
  hours: "hr",
  hrs: "hr",
  rolls: "roll",
  bundles: "bundle",
};

function normalizePriceBookUnit(raw: string): PriceBookItemUnit | null {
  const trimmed = raw.trim().toLowerCase();
  if (!trimmed) return null;
  const found = PRICE_BOOK_ITEM_UNITS.find((u) => u === trimmed);
  if (found) return found;
  return PRICE_BOOK_UNIT_ALIASES[trimmed] ?? null;
}

/**
 * Strict grammar for a dollar amount cell (code review fix round 1,
 * IMPORTANT 5): optional leading `$`, then EITHER a plain digit run
 * (`35`, `1234`) OR a POSITIONALLY-valid comma-thousands-grouped integer
 * (`1,234`, `12,345,678` — first group 1-3 digits, every subsequent group
 * EXACTLY 3 digits, so a European decimal-comma amount like `12,34` — 2
 * digits after the comma — simply does not match), then an optional `.`
 * followed by EXACTLY 1 or 2 decimal digits. No exponent notation, no
 * hex, no whitespace inside the number, no sign.
 */
const DOLLARS_RE = /^\$?(\d+|\d{1,3}(?:,\d{3})+)(?:\.(\d{1,2}))?$/;

/**
 * Replaces a naive `Number(cleaned)` float parse (code review fix round 1,
 * IMPORTANT 5), which silently:
 *   - accepted `"12,34"` (a EUROPEAN decimal-comma amount) by blindly
 *     stripping ALL commas before parsing, turning $12.34 into $1,234.00
 *     — a silent 100x corruption of a plausible real-world CSV value;
 *   - accepted `"1e3"` (exponential notation) and `"0x10"` (hex) as valid
 *     JS number literals, neither of which is a sane dollar amount in a
 *     spreadsheet cell;
 *   - computed cents via a FLOAT multiply (`value * 100`), which is
 *     lossy for some decimal inputs in IEEE 754 double precision (e.g.
 *     `1.005 * 100` is `100.49999999999999`, so `Math.round(...)`
 *     silently produces `100`, not `101` — an off-by-one-cent bug).
 *
 * This version validates the WHOLE string against `DOLLARS_RE` first —
 * anything that doesn't match (including 3+ decimal places, which this
 * grammar deliberately never accepts: there is no unambiguous way to
 * round a sub-cent amount without guessing what the source system meant)
 * returns `null`, becoming an unmatched-row issue upstream, never a
 * best-effort guess — then computes cents directly from the STRING's
 * integer/fractional parts with plain integer arithmetic. There is no
 * float multiply anywhere in this function, so there is no rounding step
 * that can get an unambiguous input wrong.
 */
function parseDollarsToCents(raw: string): number | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const match = DOLLARS_RE.exec(trimmed);
  if (!match) return null;

  const integerPart = match[1]!.replace(/,/g, "");
  const fractionalPart = (match[2] ?? "").padEnd(2, "0");

  const dollars = Number.parseInt(integerPart, 10);
  if (!Number.isSafeInteger(dollars)) return null;
  const cents = Number.parseInt(fractionalPart, 10);

  return dollars * 100 + cents;
}

function parsePercentToBps(raw: string): number | null {
  const cleaned = raw.trim().replace(/%/g, "");
  if (!cleaned) return null;
  const value = Number(cleaned);
  if (!Number.isFinite(value) || value < 0) return null;
  return Math.round(value * 100);
}

export interface PriceBookImportOptions {
  /** Binding decision 3: "duplicate names (existing item, same name+unit) -> update-in-place with audit OR skip per a per-batch toggle (default skip)". */
  duplicateStrategy: "skip" | "update";
}

/**
 * Per-RUN apply context (fix round 1, review finding 13): the duplicate
 * cache lives HERE, distinct from the public `PriceBookImportOptions`
 * type, so a direct `applyPriceBookImportRow` caller can never pass a
 * shared options constant (least of all DEFAULT_PRICE_BOOK_IMPORT_OPTIONS)
 * and leak one tenant's `name+unit -> id` map into another tenant's
 * import. `applyPriceBookImportBatch` constructs a fresh context per run;
 * the holder starts `null` and is lazily loaded ONCE from a single query
 * (polish audit I12 — previously every row ran its own `lower(name)`
 * expression scan), then maintained as rows insert.
 */
export interface PriceBookApplyContext extends PriceBookImportOptions {
  duplicateCache: { map: Map<string, string> | null };
}

export const DEFAULT_PRICE_BOOK_IMPORT_OPTIONS: PriceBookImportOptions = { duplicateStrategy: "skip" };

/**
 * NUL-delimited via the EXPLICIT \u0000 escape (review finding 13 — the
 * first cut embedded a raw NUL byte in this source file, which made tools
 * treat it as binary): a naive separator would let ("foo bar","ea") and
 * ("foo","bar ea") collide; U+0000 cannot occur in a unit (a closed enum)
 * and cannot survive in a Postgres text value, so the key is injective.
 * Both sides of every comparison go through THIS function — the cache is
 * self-consistent in JS (nothing probes SQL `lower()` per row any more),
 * so JS/Postgres locale divergence for non-ASCII names cannot mis-match;
 * at worst a non-ASCII near-duplicate inserts as a new row, the pre-cache
 * behavior for distinct names.
 */
function priceBookDuplicateKey(name: string, unit: string): string {
  return `${name.toLowerCase()}\u0000${unit}`;
}

/**
 * Row applier for a `price_book` batch (T067/T068). `baseline_labeled` ends
 * up `false` either way (data-model.md/FR-008: imported rows are the
 * contractor's OWN numbers, never industry baseline — only the seeded
 * starter catalog is baseline-labeled): a new row inserts with
 * `origin: "imported"` and the flag clear, and an update-in-place CLEARS
 * the flag on a matched row that still had it, because the price this
 * import just wrote over it is the contractor's. `origin` is left alone on
 * the update path — it records how the row entered the catalog, which an
 * import does not retroactively change. Duplicate = an existing,
 * non-deleted item with the same (case-insensitive) name AND unit.
 */
export async function applyPriceBookImportRow(
  tx: DatabaseTransaction,
  session: Session,
  row: RowRecord,
  _rowIndex: number,
  options: PriceBookApplyContext,
): Promise<ApplyRowOutcome> {
  const name = row.name?.trim();
  if (!name) return { ok: false, reason: "missing name" };

  // Blank never fails here — normalizePriceBookKind defaults it to
  // "material" (see that function's docstring); this branch only fires for
  // non-blank, unrecognized text.
  const kind = normalizePriceBookKind(row.kind ?? "");
  if (!kind) return { ok: false, reason: `unrecognized kind "${row.kind}"` };

  const unit = normalizePriceBookUnit(row.unit ?? "");
  if (!unit) return { ok: false, reason: row.unit ? `unrecognized unit "${row.unit}"` : "missing unit" };

  const wasteApplies = parseBooleanCell(row.wasteApplies);

  const unitCostCents = parseDollarsToCents(row.unitCost ?? "");
  if (unitCostCents === null) {
    return { ok: false, reason: row.unitCost ? `invalid unit cost "${row.unitCost}"` : "missing unit cost" };
  }

  // A non-blank markup that fails to parse (code review fix round 1,
  // IMPORTANT 6) still applies — markup is optional and always correctable
  // by hand later, unlike name/kind/unit/cost — but it must NEVER be
  // silently dropped: the row's outcome carries a `note` so the batch's
  // issues list says exactly which rows need a markup double-checked,
  // consistent with unit/kind's "never silent" discipline even though the
  // resolution (apply-with-a-note vs. skip) differs.
  const markupParseFailed = Boolean(row.markup) && parsePercentToBps(row.markup!) === null;
  const defaultMarkupBps = row.markup ? parsePercentToBps(row.markup) : null;
  const markupNote = markupParseFailed ? `unrecognized markup "${row.markup}" — item saved with no markup` : undefined;
  const sku = row.sku?.trim() || null;

  // Polish audit I12: the duplicate lookup is a per-BATCH Map, loaded once
  // (from the functional index's own key shape: lower(name) + unit over
  // live rows) and maintained as rows insert — never a per-row expression
  // scan. In-file duplicates keep working: an earlier row's insert lands in
  // the cache before the later row consults it, same visibility the old
  // per-row SELECT had inside the chunk transaction.
  if (options.duplicateCache.map === null) {
    const existingItems = await tx
      .select({ id: priceBookItem.id, name: priceBookItem.name, unit: priceBookItem.unit })
      .from(priceBookItem)
      .where(and(eq(priceBookItem.companyId, session.companyId), isNull(priceBookItem.deletedAt)));
    options.duplicateCache.map = new Map(existingItems.map((item) => [priceBookDuplicateKey(item.name, item.unit), item.id]));
  }
  const duplicateCache = options.duplicateCache.map;
  const duplicateKey = priceBookDuplicateKey(name, unit);
  const existingId = duplicateCache.get(duplicateKey);

  if (existingId) {
    if (options.duplicateStrategy === "skip") {
      return { ok: false, reason: `duplicate of existing item "${name}" (${unit}) — skipped (update-in-place not selected)` };
    }
    const [previous] = await tx.select().from(priceBookItem).where(eq(priceBookItem.id, existingId)).limit(1);
    // An imported cost is the contractor's OWN number, so a matched row
    // that was still carrying the industry-baseline label stops being ours
    // the moment this import writes over its price — the same rule
    // `updatePriceBookItem` applies to a hand edit (see its docstring, and
    // `docs/known-limitations.md` 5.7/7.17). Every price_book row that
    // reaches here has a parsed `unitCostCents` (a row without one is
    // rejected above), so an update-in-place ALWAYS supplies a price;
    // there is no "nothing was repriced" case to guard for. Conditioned on
    // the pre-image so the audit's `newValue` names the flag only on the
    // write that actually cleared it.
    const clearsBaselineLabel = previous?.baselineLabeled === true;
    // Feature 002 (T014): the five components must sum to `unit_cost_cents`
    // or `price_book_item_components_sum_check` rejects the write outright —
    // a whole import batch failing on its first repriced row. Derived from
    // the kind THIS row is importing as (which may differ from the matched
    // row's previous kind, and the patch sets both together), by the same
    // shared mapping the insert path and migration 0037 use.
    const patch = {
      kind,
      unitCostCents,
      ...costComponentsForKind(kind, unitCostCents),
      defaultMarkupBps,
      sku,
      wasteApplies,
      ...(clearsBaselineLabel ? { baselineLabeled: false } : {}),
    };
    await tx.update(priceBookItem).set(patch).where(eq(priceBookItem.id, existingId));
    await writeAudit(tx, {
      companyId: session.companyId,
      entityType: "price_book_item",
      entityId: existingId,
      action: "updated",
      actorUserId: session.userId,
      previousValue: previous,
      newValue: { ...patch, importUpdated: true },
    });
    return markupNote ? { ok: true, note: markupNote } : { ok: true };
  }

  const [inserted] = await tx
    .insert(priceBookItem)
    .values({
      companyId: session.companyId,
      kind,
      name,
      unit,
      unitCostCents,
      // Feature 002 (T014) — see the update path above.
      ...costComponentsForKind(kind, unitCostCents),
      defaultMarkupBps,
      sku,
      // Feature 002 (review finding 6): the only writer of this column
      // outside the seed. Absent or unrecognised means false.
      wasteApplies,
      origin: "imported",
      baselineLabeled: false,
    })
    .returning({ id: priceBookItem.id });
  if (!inserted) {
    throw new Error("applyPriceBookImportRow: insert returned no row");
  }
  duplicateCache.set(duplicateKey, inserted.id);
  await writeAudit(tx, {
    companyId: session.companyId,
    entityType: "price_book_item",
    entityId: inserted.id,
    action: "created",
    actorUserId: session.userId,
    newValue: { kind, name, unit, unitCostCents, defaultMarkupBps, sku, origin: "imported" },
  });
  return markupNote ? { ok: true, note: markupNote } : { ok: true };
}

/** `fetchText` is injectable (tests only — production callers omit it and get the real `getObjectText`/R2 fetch). */
export function runPriceBookMapping(
  session: Session,
  batchId: string,
  db?: Database,
  fetchText?: (fileUrl: string) => Promise<string>,
): Promise<RunMappingResult> {
  return runMapping({ session, batchId, targetFields: PRICE_BOOK_IMPORT_FIELDS, fetchText, db });
}

export function confirmPriceBookMapping(
  session: Session,
  batchId: string,
  finalMapping: Record<string, string | null>,
  db?: Database,
): Promise<void> {
  return confirmMapping({ session, batchId, targetFields: PRICE_BOOK_IMPORT_FIELDS, finalMapping, db });
}

/** `fetchText` is injectable (tests only — see `runPriceBookMapping`). */
export function applyPriceBookImportBatch(
  session: Session,
  batchId: string,
  options: PriceBookImportOptions = DEFAULT_PRICE_BOOK_IMPORT_OPTIONS,
  db?: Database,
  fetchText?: (fileUrl: string) => Promise<string>,
): Promise<ApplyImportBatchResult> {
  // Fresh context per run (review finding 13): the duplicate cache is
  // per-run state on its own type, never on the caller's options object.
  const runContext: PriceBookApplyContext = { duplicateStrategy: options.duplicateStrategy, duplicateCache: { map: null } };
  return applyImportBatch({ session, batchId, targetFields: PRICE_BOOK_IMPORT_FIELDS, applyRow: applyPriceBookImportRow, options: runContext, fetchText, db });
}
