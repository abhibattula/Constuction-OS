// SERVER-ONLY MODULE: writes to the database via withCompany and reads R2
// secrets indirectly (uploadObject/presignDownload). Under plain
// Vitest/Node the `server-only` specifier is aliased to an empty stub —
// see vitest.config.ts.
import "server-only";

import { createHash } from "node:crypto";
import { and, asc, desc, eq, getTableName, gt, gte, inArray } from "drizzle-orm";
import type { AnyPgColumn, PgTable } from "drizzle-orm/pg-core";
import type { Database, DatabaseTransaction } from "@/db";
import { withCompany } from "@/db";
import { aiEvent } from "@/db/schema/ai";
import { conditionModifier, estimateLineModifier } from "@/db/schema/conditions";
import { assembly, assemblyItem, assemblyVariable, crew, priceBookItem } from "@/db/schema/pricebook";
import { auditLog } from "@/db/schema/audit";
import { company } from "@/db/schema/company";
import { bidAddendum, bidDelivery, bidPackage, scopeStatement } from "@/db/schema/bidding";
import { complianceDocument, complianceDocumentNotice } from "@/db/schema/compliance";
import { opportunity, opportunityDecision, opportunitySource } from "@/db/schema/opportunity";
import { contract, signatureRecord } from "@/db/schema/contract";
import { customer } from "@/db/schema/customer";
import { EXPORT_JOB_LIVE_UNIQUE_INDEX, EXPORT_JOB_STATUSES, exportJob, type ExportJobStatus } from "@/db/schema/export";
import { importBatch } from "@/db/schema/import";
import { lead } from "@/db/schema/lead";
import { conversation, message } from "@/db/schema/messaging";
import { measurementFacet, measurementReport } from "@/db/schema/measurement";
import { notification } from "@/db/schema/notification";
import { smsOptOutRegistry } from "@/db/schema/opt-out";
import { payment } from "@/db/schema/payment";
import { property } from "@/db/schema/property";
import { propertyPhoto } from "@/db/schema/property-photo";
import { proposal, proposalEvent, proposalOption } from "@/db/schema/proposal";
import { estimate, estimateLine } from "@/db/schema/estimate";
import { appUser } from "@/db/schema/user";
import { presignDownload, uploadObject } from "@/integrations/r2";
import type { Session } from "@/lib/auth";
import { captureError } from "@/lib/observability";
import { notify } from "@/modules/notifications";
import { writeAudit } from "@/modules/audit";
import { buildZip, type ZipEntry } from "./zip";

/**
 * Export bundle builder (T071, FR-018 — constitutional, "free, complete,
 * structured export ... on demand", no fee gate). Two halves, deliberately
 * split so the SLOW/dependency-free part is what gets exhaustively tested
 * (binding decision 5: "the builder is fully unit-tested against pglite +
 * a mock R2 (bundle content assembled in memory)"):
 *
 *   - `buildExportBundle` — pure data assembly (every company entity as
 *     CSV + JSON, plus `media/manifest.json`) into an in-memory ZIP
 *     (src/modules/export/zip.ts). Takes NO dependency on R2 — a company
 *     with R2 unconfigured can still have this function exercised directly
 *     in tests.
 *   - `runExportBuild` — the orchestration around it (mark `building`,
 *     build, upload to R2, presign, mark `ready`/`failed`, notify) — the
 *     ONLY part that touches R2, and even that is injectable
 *     (`uploadFn`/`presignFn`) so tests never need real credentials.
 */

export { EXPORT_JOB_STATUSES };
export type { ExportJobStatus };

export class ExportDomainError extends Error {
  constructor(
    message: string,
    readonly code: "rate_limited" | "not_found" | "forbidden",
  ) {
    super(message);
    this.name = "ExportDomainError";
  }
}

// --- Rate limiting + request (binding decision 5: "1 concurrent + 5/day") ---

const EXPORT_DAILY_LIMIT = 5;
const EXPORT_RATE_WINDOW_MS = 24 * 60 * 60 * 1000;
const EXPORT_LIVE_STATUSES: ExportJobStatus[] = ["queued", "building"];

const CONCURRENT_EXPORT_MESSAGE =
  "An export is already in progress for your company — wait for it to finish before requesting another.";

export interface CreateExportJobResult {
  exportJobId: string;
}

/**
 * True when `error` is a Postgres unique-violation (SQLSTATE 23505)
 * against `EXPORT_JOB_LIVE_UNIQUE_INDEX` specifically (code review fix
 * round 1, IMPORTANT 4) — the signature of a genuine concurrent
 * `createExportJob` race: two transactions both read "no live export yet"
 * before either committed, and the second insert loses to the partial
 * unique index. Same shape as src/modules/proposal/index.ts's
 * `isLiveProposalUniqueViolation` / src/modules/payment/pay.ts's
 * equivalent — checks both the raw driver error shape and a possible
 * `cause` wrapper, and requires an exact constraint-name match when the
 * driver exposes one (falls back to the SQLSTATE alone otherwise).
 */
function isExportJobLiveUniqueViolation(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  const direct = error as { code?: unknown; constraint?: unknown };
  const cause = error.cause instanceof Error ? (error.cause as { code?: unknown; constraint?: unknown }) : undefined;

  const isUniqueViolation = direct.code === "23505" || cause?.code === "23505";
  if (!isUniqueViolation) return false;

  const constraint = direct.constraint ?? cause?.constraint;
  if (typeof constraint === "string") {
    return constraint === EXPORT_JOB_LIVE_UNIQUE_INDEX;
  }
  return true;
}

/**
 * Owner-only (contracts/api.md: "Owner role only"). Rejects with
 * `ExportDomainError("rate_limited")` when another export is already
 * in-flight for this company (`queued`/`building`) OR this company has
 * already requested `EXPORT_DAILY_LIMIT` exports in the last 24h.
 *
 * TWO DIFFERENT ENFORCEMENT STRENGTHS (code review fix round 1, IMPORTANT
 * 4 — the previous version's docstring incorrectly claimed the
 * in-transaction SELECT-then-INSERT shape alone was race-proof; it is
 * NOT, under Postgres's default READ COMMITTED isolation two concurrent
 * transactions can both read "no live export" before either commits):
 *   - The CONCURRENT (1-live-export) check is a hard DATABASE guarantee —
 *     `EXPORT_JOB_LIVE_UNIQUE_INDEX` (src/db/schema/export.ts), a partial
 *     unique index on `(company_id) WHERE status IN ('queued','building')`.
 *     The in-transaction SELECT above is only a fast-path for a nicer
 *     error message in the common (non-racing) case; the ACTUAL guarantee
 *     against two concurrent requests both passing that check is the
 *     index — a losing concurrent insert's 23505 is caught below
 *     (`isExportJobLiveUniqueViolation`) and translated to the exact same
 *     clean error a non-racing caller sees.
 *   - The DAILY (5/day) check is a best-effort, COUNT-based limit — same
 *     pattern as src/modules/crm/leads.ts's `assertFormNotRateLimited` —
 *     not a hard DB constraint, since "at most 5 rows in a rolling 24h
 *     window" isn't expressible as a simple uniqueness constraint. An
 *     adversarial, tightly-timed concurrent burst could theoretically let
 *     a 6th request slip past the count check in the same instant; an
 *     accepted tradeoff for a soft usage cap that most callers already
 *     hit synchronously through this same UI/API path.
 */
export async function createExportJob(session: Session, db?: Database): Promise<CreateExportJobResult> {
  if (session.role !== "owner_office") {
    throw new ExportDomainError("Only an owner/office user can request a data export.", "forbidden");
  }

  try {
    return await withCompany(
      session.companyId,
      async (tx) => {
        const [concurrent] = await tx
          .select({ id: exportJob.id })
          .from(exportJob)
          .where(and(eq(exportJob.companyId, session.companyId), inArray(exportJob.status, EXPORT_LIVE_STATUSES)))
          .limit(1);
        if (concurrent) {
          throw new ExportDomainError(CONCURRENT_EXPORT_MESSAGE, "rate_limited");
        }

        const windowStart = new Date(Date.now() - EXPORT_RATE_WINDOW_MS);
        const recent = await tx
          .select({ id: exportJob.id })
          .from(exportJob)
          .where(and(eq(exportJob.companyId, session.companyId), gte(exportJob.createdAt, windowStart)));
        if (recent.length >= EXPORT_DAILY_LIMIT) {
          throw new ExportDomainError(
            `You've reached the daily export limit (${EXPORT_DAILY_LIMIT}/day) — try again tomorrow.`,
            "rate_limited",
          );
        }

        const [row] = await tx
          .insert(exportJob)
          .values({ companyId: session.companyId, requestedBy: session.userId, status: "queued" })
          .returning({ id: exportJob.id });
        if (!row) {
          throw new Error("createExportJob: insert returned no row");
        }

        await writeAudit(tx, {
          companyId: session.companyId,
          entityType: "export_job",
          entityId: row.id,
          action: "requested",
          actorUserId: session.userId,
        });

        return { exportJobId: row.id };
      },
      db,
    );
  } catch (error) {
    if (isExportJobLiveUniqueViolation(error)) {
      throw new ExportDomainError(CONCURRENT_EXPORT_MESSAGE, "rate_limited");
    }
    throw error;
  }
}

export async function getExportJob(session: Session, exportJobId: string, db?: Database): Promise<typeof exportJob.$inferSelect | null> {
  return withCompany(
    session.companyId,
    async (tx) => {
      const [row] = await tx.select().from(exportJob).where(eq(exportJob.id, exportJobId)).limit(1);
      return row ?? null;
    },
    db,
  );
}

/** Company-scoped export job history (settings/export page, IMPORTANT 7c), newest first. */
export async function listExportJobs(session: Session, db?: Database): Promise<(typeof exportJob.$inferSelect)[]> {
  return withCompany(
    session.companyId,
    (tx) => tx.select().from(exportJob).where(eq(exportJob.companyId, session.companyId)).orderBy(desc(exportJob.createdAt)),
    db,
  );
}

// --- CSV/JSON serialization ---------------------------------------------------

/**
 * CSV/"formula" injection (CWE-1236, code review fix round 1 CRITICAL 1):
 * Excel/Sheets/LibreOffice treat a cell beginning with `=`, `+`, `-`, `@`,
 * or a leading tab/carriage return as the start of a formula when a CSV is
 * opened — an attacker-controlled string landing raw in an exported cell
 * (an inbound SMS body, a public-form customer name, an imported price-
 * book/customer row) can execute as a formula the moment someone opens the
 * file, e.g. a customer named `=HYPERLINK("http://evil","click")`. The
 * OWASP-documented mitigation is a leading apostrophe: every spreadsheet
 * app treats a leading `'` as "force text," which is stripped from the
 * DISPLAYED value while making formula evaluation impossible.
 */
const FORMULA_INJECTION_PREFIX_RE = /^[=+\-@\t\r]/;

function sanitizeCsvString(str: string): string {
  return FORMULA_INJECTION_PREFIX_RE.test(str) ? `'${str}` : str;
}

/**
 * Applied ONLY to string-typed values — never to numbers/booleans/Dates
 * (serialized from typed columns by THIS code, never attacker-controlled
 * free text landing raw) and never to JSON-stringified objects/arrays
 * (which always start with `{`/`[`, structurally immune to this class of
 * injection). A numeric column's negative value (e.g. `-500`) therefore
 * stays clean — it is `typeof "number"`, not a string — while a STRING
 * column whose actual content happens to start with `-` (a customer note
 * reading "-5 degrees", say) is intentionally, safely prefixed like any
 * other risky string.
 */
function csvCell(value: unknown): string {
  let str: string;
  if (value === null || value === undefined) {
    str = "";
  } else if (value instanceof Date) {
    str = value.toISOString();
  } else if (typeof value === "object") {
    str = JSON.stringify(value);
  } else if (typeof value === "string") {
    str = sanitizeCsvString(value);
  } else {
    str = String(value);
  }
  if (/[",\r\n]/.test(str)) {
    str = `"${str.replace(/"/g, '""')}"`;
  }
  return str;
}

/** Header row from the UNION of every row's keys (drizzle `select()` rows for one table are uniform, but this stays robust even if a caller passes a projected/partial row shape). Empty input -> empty string (an empty CSV file, not a header-only stub with no rows to justify one). */
export function toCsv(rows: Record<string, unknown>[]): string {
  if (rows.length === 0) return "";
  const headers = Array.from(rows.reduce((set, row) => {
    for (const key of Object.keys(row)) set.add(key);
    return set;
  }, new Set<string>()));
  const lines = [headers.map(csvCell).join(",")];
  for (const row of rows) {
    lines.push(headers.map((h) => csvCell(row[h])).join(","));
  }
  return lines.join("\r\n") + "\r\n";
}

function toJson(value: unknown): string {
  return JSON.stringify(value, null, 2);
}

// --- Bundle assembly -----------------------------------------------------------

/**
 * Fix round 1 (review finding 1): the manifest identifies media WITHOUT
 * publishing raw bucket paths. Storage keys are cross-tenant-readable the
 * moment any read path trusts a key (that is C2's whole attack), so the
 * bundle carries an opaque per-object `ref` (a digest of the key — stable
 * across exports, so two bundles can be diffed) plus the human-meaningful
 * `filename` (the key's basename, which includes the original upload name)
 * and an extension-inferred `contentType`. `size` is deliberately absent:
 * object sizes are not persisted anywhere and fetching them would add one
 * R2 HEAD round trip per object to every export; a media-metadata column
 * can add it later. The follow-up "media export via keys + presigned
 * batch" (binding decision 5) will resolve refs server-side.
 */
export interface MediaManifestEntry {
  /** Opaque, stable identifier: sha256(storage key), truncated. NOT the key. */
  ref: string;
  entityType: string;
  entityId: string;
  filename: string;
  contentType: string | null;
  description: string;
}

const MEDIA_CONTENT_TYPES: Record<string, string> = {
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  png: "image/png",
  webp: "image/webp",
  heic: "image/heic",
  pdf: "application/pdf",
  csv: "text/csv",
  zip: "application/zip",
};

/** The manifest's opaque per-object identifier — a truncated digest of the storage key, never the key. */
function mediaRef(storageKey: string): string {
  return createHash("sha256").update(storageKey).digest("hex").slice(0, 24);
}

function mediaManifestEntry(entityType: string, entityId: string, storageKey: string, description: string): MediaManifestEntry {
  const filename = storageKey.split("/").pop() ?? storageKey;
  const extension = filename.includes(".") ? filename.split(".").pop()!.toLowerCase() : "";
  return {
    ref: mediaRef(storageKey),
    entityType,
    entityId,
    filename,
    contentType: MEDIA_CONTENT_TYPES[extension] ?? null,
    description,
  };
}

/**
 * Fix round 2 (review N3): the round-1 redaction covered `media/manifest.json`
 * and stopped there — `company.json` still shipped `logo_url`,
 * `contracts.json` `document_url` and `measurement_reports.json`
 * `report_document_url`, i.e. the very keys the manifest had just been
 * scrubbed of. Every key-bearing column is replaced with the SAME opaque
 * `ref` the manifest uses, so a bundle consumer can still join a row to its
 * media entry (and diff two bundles) without ever holding a bucket path.
 */
function redactStorageKeyColumn(row: ExportRow, column: string): ExportRow {
  const value = row[column];
  if (!value) return row;
  return { ...row, [column]: mediaRef(String(value)) };
}

export interface ExportBundleResult {
  zip: Buffer;
  /** folder name -> row count, for the "ready" audit row and (later) a UI summary. */
  entityCounts: Record<string, number>;
}

/**
 * Keyset page size (polish audit I10): peak memory scales with ONE table's
 * rows + the accumulated per-entity output buffers, never 25 unbounded
 * parallel result sets held simultaneously.
 */
const EXPORT_PAGE_SIZE = 5000;

type ExportRow = Record<string, unknown> & { id: string };

interface ExportEntitySpec {
  folder: string;
  /**
   * The database table this entry covers. Carried on the spec so
   * `exportedTableNames()` — and therefore the catalog-derived coverage
   * invariant in `coverage.test.ts` — reads the SAME array that does the
   * exporting, rather than a second list someone maintains alongside it.
   */
  table: PgTable;
  fetchPage: (tx: DatabaseTransaction, afterId: string | null) => Promise<ExportRow[]>;
  /**
   * The one column of this entity that holds a private storage key, if it has
   * one — and BOTH things that happen to it, from one declaration.
   *
   * IT USED TO BE TWO INDEPENDENT HOOKS (review J, R16). `collectMedia` put the
   * file in `media/manifest.json`; `redact` replaced the raw bucket path in the
   * row with the manifest's opaque ref. Deleting the redaction is caught. But
   * deleting `collectMedia` while keeping `redact` left the export suite green
   * at 26 passed — and the result is a bundle in which the addendum's document
   * is neither named by its key nor listed in the manifest. The file has
   * silently left the export, which is the whole of what FR-018 and
   * constitution VII's portability guarantee are about.
   *
   * Two halves of one fact should not be two fields somebody can delete one of.
   * `buildExportBundle` now derives both from this, so a bundle cannot redact a
   * key it did not list, or list one it did not redact.
   */
  media?: MediaColumnSpec;
  /** True -> rows feed ONLY the media manifest; no folder/CSV/JSON/count is emitted. */
  mediaOnly?: boolean;
}

/** One storage-key column: what it is called, whose file it is, and how to describe it. */
export interface MediaColumnSpec {
  /** The row property holding the raw storage key. Redacted in the bundle; digested into the manifest ref. */
  column: string;
  /** `entityType` on the manifest entry — the domain word, not the folder name. */
  entityType: string;
  /** The human sentence beside the file in the manifest. */
  describe: (row: ExportRow) => string;
}

/**
 * The full entity list (binding decision 5's list, plus `import_batch`/
 * `export_job` for genuine completeness). Declared as page-fetching
 * closures so `buildExportBundle` can stream one table at a time —
 * everything still runs inside ONE `withCompany` transaction, so the
 * bundle stays a consistent snapshot.
 */
function exportEntities(): ExportEntitySpec[] {
  // Every exported table has a uuid `id` PK — keyset pagination is
  // `WHERE id > $last ORDER BY id LIMIT n` (any total order works; uuid
  // order is fine, output ordering was never part of the bundle contract).
  const simple = (folder: string, table: PgTable & { id: AnyPgColumn }): ExportEntitySpec => ({
    folder,
    table,
    fetchPage: async (tx, afterId) =>
      (await tx
        .select()
        .from(table)
        .where(afterId === null ? undefined : gt(table.id, afterId))
        .orderBy(asc(table.id))
        .limit(EXPORT_PAGE_SIZE)) as ExportRow[],
  });

  return [
    {
      ...simple("company", company),
      media: { column: "logoUrl", entityType: "company", describe: () => "Company logo" },
    },
    {
      // "users (sans clerk ids)" (binding decision 5) — clerk_id is a
      // third-party account linkage, not the company's own data.
      folder: "users",
      table: appUser,
      fetchPage: async (tx, afterId) =>
        (await tx
          .select({
            id: appUser.id,
            companyId: appUser.companyId,
            email: appUser.email,
            name: appUser.name,
            role: appUser.role,
            phone: appUser.phone,
            createdAt: appUser.createdAt,
            updatedAt: appUser.updatedAt,
          })
          .from(appUser)
          .where(afterId === null ? undefined : gt(appUser.id, afterId))
          .orderBy(asc(appUser.id))
          .limit(EXPORT_PAGE_SIZE)) as ExportRow[],
    },
    simple("customers", customer),
    simple("properties", property),
    simple("leads", lead),
    simple("conversations", conversation),
    simple("messages", message),
    // Feature 002 (T015). A crew is the contractor's own wage, burden and
    // size — the inputs a derived labor cost is computed FROM, and useless
    // to reconstruct from the derived number. It leaves with them.
    simple("crews", crew),
    simple("price_book_items", priceBookItem),
    simple("assemblies", assembly),
    simple("assembly_items", assemblyItem),
    // Feature 002 (T028). An assembly's named variables are half of what its
    // item formulas mean — export the items without them and the formulas
    // that reference them are unreadable.
    simple("assembly_variables", assemblyVariable),
    // Feature 002 (T031). A company's condition bands are its own judgement
    // about what a steep, two-storey, three-layer roof costs it — the part
    // of the catalog that is hardest to reconstruct and most specific to the
    // contractor. They leave with the price book.
    simple("condition_modifiers", conditionModifier),
    {
      ...simple("measurement_reports", measurementReport),
      media: {
        column: "reportDocumentUrl",
        entityType: "measurement_report",
        describe: () => "Measurement report document",
      },
    },
    // Feature 002 (T025). A facet is per-plane measurement the contractor's
    // own estimator recorded; the report's `facets` jsonb holds whatever a
    // provider sent, and these are the rows the product reads. Both leave.
    simple("measurement_facets", measurementFacet),
    simple("estimates", estimate),
    simple("estimate_lines", estimateLine),
    // Feature 002 (T031). Without these, an exported estimate line carries a
    // cost with no account of how it got there — the snapshot rows ARE the
    // answer to "why is this number what it is", and a bundle that dropped
    // them would export the price and lose the reasoning behind it.
    simple("estimate_line_modifiers", estimateLineModifier),
    simple("proposals", proposal),
    simple("proposal_options", proposalOption),
    simple("proposal_events", proposalEvent),
    {
      ...simple("contracts", contract),
      media: { column: "documentUrl", entityType: "contract", describe: () => "Signed contract document" },
    },
    simple("signature_records", signatureRecord),
    // Feature 002 (T062). A bid package IS the record of what this company
    // told a general contractor and when — FR-029 calls it permanent, and a
    // portability guarantee (constitution VII) that shipped the residential
    // deals and dropped the commercial ones would be a narrower promise than
    // the one made. The scope statement travels because it is the half of a
    // bid that is not a number; the addenda because an acknowledgement is a
    // commitment; the deliveries because "what did we send them, and when"
    // must keep having one answer after the export.
    simple("bid_packages", bidPackage),
    simple("scope_statements", scopeStatement),
    {
      // THE ADDENDUM'S OWN DOCUMENT, REDACTED LIKE EVERY OTHER STORED FILE
      // (T106). This was `simple(...)` until a fixture finally seeded
      // `document_storage_key`, and it shipped the raw
      // `<companyId>/document/<uuid>-name.pdf` path for every addendum a
      // general contractor had ever issued — the same defect review N3 found
      // on `compliance_document`, still live here because no test row carried
      // the column and the assertion could only inspect what was seeded.
      // Keys are what the private bucket's tenant prefix protects; the
      // manifest's opaque ref is what a consumer joins on.
      ...simple("bid_addenda", bidAddendum),
      media: {
        column: "documentStorageKey",
        entityType: "bid_addendum",
        describe: (row) => `Bid addendum ${String(row.number)}`,
      },
    },
    simple("bid_deliveries", bidDelivery),
    // Feature 002 (T083). The opportunity rows themselves are copies of a
    // public record and would be dull to carry out on their own; the DECISIONS
    // are not. FR-033a keeps "a contractor's bidding history reviewable after
    // a solicitation closes", and a history of what this company chose to
    // chase and what it walked away from -- with the reason it gave -- is
    // exactly the sort of thing constitution VII's portability guarantee is
    // for. The decision rows are meaningless without the solicitations they
    // point at, so all three travel, registry included: which sources a
    // company had switched on, and on what basis, is part of the record of
    // where its work came from.
    simple("opportunity_sources", opportunitySource),
    simple("opportunities", opportunity),
    simple("opportunity_decisions", opportunityDecision),
    // Feature 002 (T093). The compliance vault travels IN FULL, superseded
    // rows included, which is the whole point of superseding rather than
    // overwriting: "what cover was in force on the day of the loss" is a
    // question a general contractor asks after a claim, and a contractor who
    // leaves this product must take the answer with them. The storage keys
    // are redacted to the manifest's opaque ref like every other one and the
    // PDFs themselves are listed in `media/manifest.json`, never inlined.
    // The notice rows travel too: they are the record of which warnings were
    // sent about which document and when, and a bundle that carried the
    // certificates without them would leave "were we told?" unanswerable.
    {
      ...simple("compliance_documents", complianceDocument),
      media: {
        column: "storageKey",
        entityType: "compliance_document",
        describe: (row) => `Compliance document (${String(row.kind)}: ${String(row.label)})`,
      },
    },
    simple("compliance_document_notices", complianceDocumentNotice),
    simple("payments", payment),
    simple("notifications", notification),
    simple("audit_log", auditLog),
    simple("ai_events", aiEvent),
    simple("sms_opt_out_registry", smsOptOutRegistry),
    {
      // MEDIA-ONLY: property photos have never been an entity folder in the
      // bundle (their storage keys go in media/manifest.json) — mediaOnly
      // keeps the bundle contents identical to the pre-I10 shape.
      ...simple("property_photos", propertyPhoto),
      mediaOnly: true,
      media: {
        column: "storageKey",
        entityType: "property_photo",
        describe: (row) => `Property photo (property ${String(row.propertyId)})`,
      },
    },
    simple("import_batches", importBatch),
    simple("export_jobs", exportJob),
  ];
}

/**
 * Every database table `exportEntities()` covers, derived from the specs
 * themselves. Read by `src/modules/export/coverage.test.ts`, never
 * hand-maintained.
 */
export function exportedTableNames(): string[] {
  return exportEntities().map((spec) => getTableName(spec.table));
}

/**
 * Every storage-key column the bundle carries, derived from the specs
 * themselves — the list `src/modules/export/index.test.ts` holds the whole
 * manifest to, rather than one assertion per entity written by hand.
 *
 * The property it exists for: EVERY redacted storage-key column in the bundle
 * has a matching `media/manifest.json` entry. One assertion over the bundle,
 * so a new key-bearing column joins it the day its spec does (review J, R16).
 */
export function exportedMediaColumns(): { folder: string; column: string; entityType: string; mediaOnly: boolean }[] {
  return exportEntities()
    .filter((spec): spec is ExportEntitySpec & { media: MediaColumnSpec } => spec.media !== undefined)
    .map((spec) => ({
      folder: spec.folder,
      column: spec.media.column,
      entityType: spec.media.entityType,
      mediaOnly: spec.mediaOnly === true,
    }));
}

/**
 * THE COVERAGE INVARIANT'S OTHER HALF (finding I-2). Constitution VII calls
 * the export "a contractual guarantee" and FR-018 calls it "complete", and
 * until now that guarantee stood behind a hand-written array. A new tenant
 * table gets RLS coverage automatically — `src/db/rls-coverage.test.ts`
 * reads the migrated Postgres catalog — but nothing noticed when one was
 * missing from the bundle. A contractor exercising the portability
 * guarantee would have got a bundle quietly missing their data.
 *
 * `coverage.test.ts` now enumerates every catalog table carrying a
 * `company_id` column and requires each to be either an `exportEntities()`
 * entry or a member of THIS set. Adding a tenant table without a folder is
 * a red test and a visible diff to this list — never a silent omission.
 *
 * Each entry is a deliberate decision, restated from the prose below:
 *
 *   - `otp_challenge` — ephemeral verification codes (security artifact).
 *     Exporting live signing codes would be a defect, not completeness.
 *   - `ai_acceptance_rollup` — the SC-002 gate's derived acceptance
 *     snapshots, recomputable from `ai_event`, which IS exported.
 *   - `job_actuals` — schema-only in this slice (zero writers, so empty for
 *     every tenant). It MUST gain a folder in the same change that gives it
 *     a writer, or constitution VII's guarantee silently narrows — that is
 *     launch gate 3.6's condition and known-limitations §10's, and this
 *     entry is the third place it is written down.
 *
 * NOT listed, because the catalog query cannot reach them and the test
 * asserts that directly: `webhook_events` has no `company_id` at all (raw
 * third-party payloads, an infra artifact), and
 * `contested_twilio_number_claim` (migration 0031, raw SQL) is keyed
 * `claimant_company_id` — a claim spans two companies, so there is no
 * single tenant it belongs to.
 */
export const EXPORT_DELIBERATELY_OMITTED: ReadonlySet<string> = new Set([
  "otp_challenge",
  "ai_acceptance_rollup",
  "job_actuals",
]);

/**
 * Assembles the full export bundle for `companyId` — CSV + JSON per entity
 * (binding decision 5's list, plus `import_batch`/`export_job` themselves
 * for genuine completeness — the enumerated list predates T067/T071
 * creating those tables) — and `media/manifest.json` (opaque refs +
 * human-readable descriptions for every stored media reference this
 * company has: property photos, measurement report documents, signed
 * contract documents, the company logo — NEVER the binary bytes; binding
 * decision 5: "media export via keys + presigned batch is a follow-up").
 *
 * WHAT THE BUNDLE OMITS — the full list, because FR-018 promises
 * "complete" and an understated exclusion list is how that promise quietly
 * stops being true. The whole-table omissions below are ALSO checked in as
 * `EXPORT_DELIBERATELY_OMITTED` above, and `coverage.test.ts` requires
 * every tenant table in the migrated catalog to be either an entity folder
 * or a member of that set — so this prose can no longer drift from what
 * actually ships. Whole tables:
 *
 *   - `otp_challenge` — ephemeral verification codes (security artifact).
 *   - `webhook_events` — raw third-party payloads (infra artifact).
 *   - `ai_acceptance_rollup` — the SC-002 gate's derived acceptance
 *     snapshots. Recomputable from `ai_event`, which IS exported.
 *   - `job_actuals` — schema-only in this slice (no writers), so it is
 *     empty for every tenant; it still needs a folder once the Money slice
 *     starts writing it, or the estimate-versus-actual history leaves with
 *     nothing to show. See docs/known-limitations.md.
 *   - `contested_twilio_number_claim` — created by migration 0031 in raw
 *     SQL, not in the Drizzle schema, and keyed `claimant_company_id`
 *     rather than `company_id`. An operational dispute record, but it is
 *     the tenant's own sender-number claim.
 *   - `property_photo` metadata — the ONLY entity in the list below marked
 *     `mediaOnly`: its rows feed `media/manifest.json` and get no
 *     `property_photos/` folder, so caption/order/upload metadata never
 *     ships (docs/known-limitations.md 5.3).
 *
 * Column-level, on tables that ARE exported:
 *
 *   - `app_user.clerk_id` — a third-party account linkage, dropped by the
 *     `users` projection below (note `company.clerk_org_id` is NOT dropped
 *     — an inconsistency, recorded rather than silently fixed here).
 *   - Every storage-key column (`company.logo_url`,
 *     `measurement_report.report_document_url`, `contract.document_url`,
 *     `compliance_document.storage_key`) is replaced with the manifest's
 *     opaque `ref` digest, never the bucket path — see
 *     `redactStorageKeyColumn`.
 *   - Media BYTES are never included, only manifest references.
 *
 * Platform secrets are never touched at all: this function never reads
 * `process.env`. Everything else in the entity list is exported in FULL,
 * including soft-deleted/superseded rows — "complete" (FR-018) means the
 * whole history, not just the current live view.
 *
 * Takes NO R2 dependency — the ZIP is assembled entirely in memory
 * (binding decision 5: "the builder is fully unit-tested against pglite +
 * a mock R2 (bundle content assembled in memory)").
 */
export async function buildExportBundle(companyId: string, db?: Database, now: Date = new Date()): Promise<ExportBundleResult> {
  const media: MediaManifestEntry[] = [];
  const entries: ZipEntry[] = [];
  const entityCounts: Record<string, number> = {};

  // Polish audit I10: iterate ONE entity at a time with a keyset-paginated
  // cursor, serialize it, and release its rows before the next table —
  // previously 25 unbounded selects ran in a Promise.all and every table's
  // rows + JSON string + CSV string + Buffers were all live at once (~4x
  // the tenant's full dataset in memory; OOM territory for exactly the
  // large tenants the FR-018 export guarantee matters most to). Peak is now
  // roughly the finished zip entries (~1x) plus a single table's rows. One
  // withCompany transaction keeps the bundle a consistent snapshot.
  await withCompany(
    companyId,
    async (tx) => {
      for (const entity of exportEntities()) {
        // Fix round 1 (review finding 6): serialize PER PAGE and release
        // each page's row objects immediately — the first cut paged the
        // query but accumulated the entire table into one array before
        // serializing, so the largest tables (message, audit_log) were
        // still fully materialized as JS objects. Honest residual, stated
        // plainly: the per-entity JSON/CSV strings, the accumulated zip
        // entries, and buildZip's final concatenation are all still
        // O(dataset) — true chunk-scaled memory needs a streaming zip
        // writer + R2 multipart upload, which is a deliberate deferral
        // (recorded in the group report), not an oversight.
        let rowCount = 0;
        const jsonRowChunks: string[] = [];
        const csvLineChunks: string[] = [];
        let headers: string[] | null = null;
        let afterId: string | null = null;
        for (;;) {
          const page = await entity.fetchPage(tx, afterId);
          if (page.length > 0 && !entity.mediaOnly && headers === null) {
            // Drizzle rows for one table are uniform — the first page's key
            // union is the header set for every page.
            headers = Array.from(
              page.reduce((set, row) => {
                for (const key of Object.keys(row)) set.add(key);
                return set;
              }, new Set<string>()),
            );
          }
          for (const rawRow of page) {
            // ONE DECLARATION, BOTH HALVES (review J, R16). The manifest entry
            // needs the REAL key (it digests it into the ref); everything
            // written into the bundle sees the redacted row (review N3). They
            // are the same column, read once, so a bundle cannot redact a key
            // it never listed or list one it never redacted.
            let row = rawRow;
            if (entity.media && rawRow[entity.media.column]) {
              const key = String(rawRow[entity.media.column]);
              media.push(mediaManifestEntry(entity.media.entityType, rawRow.id, key, entity.media.describe(rawRow)));
              row = redactStorageKeyColumn(rawRow, entity.media.column);
            }
            if (!entity.mediaOnly) {
              // Matches JSON.stringify(rows, null, 2)'s per-element layout so
              // the emitted file is parse- and format-identical to the
              // pre-streaming output.
              jsonRowChunks.push(
                JSON.stringify(row, null, 2)
                  .split("\n")
                  .map((line) => `  ${line}`)
                  .join("\n"),
              );
              csvLineChunks.push(headers!.map((h) => csvCell(row[h])).join(","));
            }
          }
          rowCount += page.length;
          if (page.length < EXPORT_PAGE_SIZE) break;
          afterId = page[page.length - 1]!.id;
        }

        if (!entity.mediaOnly) {
          entityCounts[entity.folder] = rowCount;
          const json = rowCount === 0 ? "[]" : `[\n${jsonRowChunks.join(",\n")}\n]`;
          const csv = rowCount === 0 ? "" : [headers!.map(csvCell).join(","), ...csvLineChunks].join("\r\n") + "\r\n";
          entries.push({ name: `${entity.folder}/${entity.folder}.json`, data: Buffer.from(json, "utf-8") });
          entries.push({ name: `${entity.folder}/${entity.folder}.csv`, data: Buffer.from(csv, "utf-8") });
        }
      }
    },
    db,
  );

  entries.push({ name: "media/manifest.json", data: Buffer.from(toJson(media), "utf-8") });

  return { zip: buildZip(entries, now), entityCounts };
}

// --- Orchestration (R2 upload + presign + notify) ------------------------------

/** Presigned bundle links expire in 7 days (binding decision 5). */
export const EXPORT_BUNDLE_EXPIRES_IN_SECONDS = 7 * 24 * 60 * 60;

export interface RunExportBuildParams {
  companyId: string;
  exportJobId: string;
  db?: Database;
  /** Injectable for tests — defaults to `uploadObject` (real R2 PUT). */
  uploadFn?: (params: { key: string; body: Buffer; contentType: string }) => Promise<void>;
  /** Injectable for tests — defaults to `presignDownload` (real R2 presigned GET). */
  presignFn?: (params: { key: string; expiresInSeconds?: number }) => Promise<string>;
}

export interface RunExportBuildResult {
  status: "ready" | "failed" | "skipped-not-found";
  error?: string;
}

/**
 * `export/requested`'s consumer steps (contracts/events.md: "build bundle
 * ...; presign; notify"). Directly testable (no Inngest `step` wrapper —
 * mirrors src/jobs/estimate-draft.ts's `runEstimateDraft`); the thin
 * Inngest wrapper lives in src/jobs/export.ts. Never throws: every failure
 * resolves to `{status: "failed"}` after marking the job `failed` with a
 * human-readable reason (same "never a silent stall" convention every other
 * async job in this codebase follows).
 */
export async function runExportBuild(params: RunExportBuildParams): Promise<RunExportBuildResult> {
  const { companyId, exportJobId, db } = params;
  // Default R2 calls carry the tenant id so the R2 boundary's own prefix
  // assertion applies (polish audit C2); injected test fns keep their
  // original narrower signatures.
  const uploadFn = params.uploadFn ?? ((p: { key: string; body: Buffer; contentType: string }) => uploadObject({ ...p, companyId }));
  const presignFn = params.presignFn ?? ((p: { key: string; expiresInSeconds?: number }) => presignDownload({ ...p, companyId }));

  const job = await withCompany(
    companyId,
    async (tx) => {
      const [row] = await tx.select().from(exportJob).where(eq(exportJob.id, exportJobId)).limit(1);
      return row ?? null;
    },
    db,
  );
  if (!job) {
    return { status: "skipped-not-found" };
  }

  await withCompany(companyId, (tx) => tx.update(exportJob).set({ status: "building" }).where(eq(exportJob.id, exportJobId)), db);

  try {
    const { zip, entityCounts } = await buildExportBundle(companyId, db);
    const key = `${companyId}/export/${exportJobId}.zip`;
    await uploadFn({ key, body: zip, contentType: "application/zip" });
    const bundleUrl = await presignFn({ key, expiresInSeconds: EXPORT_BUNDLE_EXPIRES_IN_SECONDS });
    const expiresAt = new Date(Date.now() + EXPORT_BUNDLE_EXPIRES_IN_SECONDS * 1000);

    await withCompany(
      companyId,
      async (tx) => {
        await tx.update(exportJob).set({ status: "ready", bundleUrl, expiresAt }).where(eq(exportJob.id, exportJobId));
        await writeAudit(tx, {
          companyId,
          entityType: "export_job",
          entityId: exportJobId,
          action: "ready",
          newValue: { entityCounts, expiresAt },
        });
        await notify(
          tx,
          {
            companyId,
            userId: job.requestedBy,
            kind: "export_ready",
            title: "Your data export is ready",
            body: "Your complete company data export is ready to download — the link expires in 7 days.",
            href: "/settings/export",
          },
          db,
        );
      },
      db,
    );

    return { status: "ready" };
  } catch (error) {
    captureError(error, { companyId, exportJobId, stage: "export-build" });
    const message = "The export failed unexpectedly — try again.";
    await withCompany(
      companyId,
      async (tx) => {
        await tx.update(exportJob).set({ status: "failed", error: message }).where(eq(exportJob.id, exportJobId));
        await writeAudit(tx, { companyId, entityType: "export_job", entityId: exportJobId, action: "failed", newValue: { error: message } });
      },
      db,
    );
    return { status: "failed", error: message };
  }
}
