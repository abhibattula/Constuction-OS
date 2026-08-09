// SERVER-ONLY MODULE: writes to the database via withCompany and reads R2
// secrets indirectly (uploadObject/presignDownload). Under plain
// Vitest/Node the `server-only` specifier is aliased to an empty stub —
// see vitest.config.ts.
import "server-only";

import { and, desc, eq, gte, inArray } from "drizzle-orm";
import type { Database, DatabaseTransaction } from "@/db";
import { withCompany } from "@/db";
import { aiEvent } from "@/db/schema/ai";
import { assembly, assemblyItem, priceBookItem } from "@/db/schema/pricebook";
import { auditLog } from "@/db/schema/audit";
import { company } from "@/db/schema/company";
import { contract, signatureRecord } from "@/db/schema/contract";
import { customer } from "@/db/schema/customer";
import { EXPORT_JOB_LIVE_UNIQUE_INDEX, EXPORT_JOB_STATUSES, exportJob, type ExportJobStatus } from "@/db/schema/export";
import { importBatch } from "@/db/schema/import";
import { lead } from "@/db/schema/lead";
import { conversation, message } from "@/db/schema/messaging";
import { measurementReport } from "@/db/schema/measurement";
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

export interface MediaManifestEntry {
  entityType: string;
  entityId: string;
  storageKey: string;
  description: string;
}

export interface ExportBundleResult {
  zip: Buffer;
  /** folder name -> row count, for the "ready" audit row and (later) a UI summary. */
  entityCounts: Record<string, number>;
}

async function fetchExportData(tx: DatabaseTransaction) {
  const [
    companyRows,
    users,
    customers,
    properties,
    leads,
    conversations,
    messages,
    priceBookItems,
    assemblies,
    assemblyItems,
    measurementReports,
    estimates,
    estimateLines,
    proposals,
    proposalOptions,
    proposalEvents,
    contracts,
    signatureRecords,
    payments,
    notifications,
    auditLogRows,
    aiEvents,
    optOutRows,
    propertyPhotos,
    importBatches,
    exportJobs,
  ] = await Promise.all([
    tx.select().from(company),
    // "users (sans clerk ids)" (binding decision 5) — clerk_id is a
    // third-party account linkage, not the company's own data.
    tx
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
      .from(appUser),
    tx.select().from(customer),
    tx.select().from(property),
    tx.select().from(lead),
    tx.select().from(conversation),
    tx.select().from(message),
    tx.select().from(priceBookItem),
    tx.select().from(assembly),
    tx.select().from(assemblyItem),
    tx.select().from(measurementReport),
    tx.select().from(estimate),
    tx.select().from(estimateLine),
    tx.select().from(proposal),
    tx.select().from(proposalOption),
    tx.select().from(proposalEvent),
    tx.select().from(contract),
    tx.select().from(signatureRecord),
    tx.select().from(payment),
    tx.select().from(notification),
    tx.select().from(auditLog),
    tx.select().from(aiEvent),
    tx.select().from(smsOptOutRegistry),
    tx.select().from(propertyPhoto),
    tx.select().from(importBatch),
    tx.select().from(exportJob),
  ]);

  return {
    companyRows,
    users,
    customers,
    properties,
    leads,
    conversations,
    messages,
    priceBookItems,
    assemblies,
    assemblyItems,
    measurementReports,
    estimates,
    estimateLines,
    proposals,
    proposalOptions,
    proposalEvents,
    contracts,
    signatureRecords,
    payments,
    notifications,
    auditLogRows,
    aiEvents,
    optOutRows,
    propertyPhotos,
    importBatches,
    exportJobs,
  };
}

/**
 * Assembles the full export bundle for `companyId` — CSV + JSON per entity
 * (binding decision 5's list, plus `import_batch`/`export_job` themselves
 * for genuine completeness — the enumerated list predates T067/T071
 * creating those tables) — and `media/manifest.json` (storage keys +
 * human-readable descriptions for every stored media reference this
 * company has: property photos, measurement report documents, signed
 * contract documents, the company logo — NEVER the binary bytes; binding
 * decision 5: "media export via keys + presigned batch is a follow-up").
 * Excludes only `otp_challenge` (ephemeral verification codes) and
 * `webhook_events` (raw third-party payloads) — infra/security artifacts,
 * not company data, and not named in binding decision 5's list — and
 * platform secrets (never touched here at all: this function never reads
 * `process.env`). Everything else in the entity list is exported in FULL,
 * including soft-deleted/superseded rows — "complete" (FR-018) means the
 * whole history, not just the current live view.
 *
 * Takes NO R2 dependency — the ZIP is assembled entirely in memory
 * (binding decision 5: "the builder is fully unit-tested against pglite +
 * a mock R2 (bundle content assembled in memory)").
 */
export async function buildExportBundle(companyId: string, db?: Database, now: Date = new Date()): Promise<ExportBundleResult> {
  const data = await withCompany(companyId, fetchExportData, db);

  const media: MediaManifestEntry[] = [];
  for (const photo of data.propertyPhotos) {
    media.push({
      entityType: "property_photo",
      entityId: photo.id,
      storageKey: photo.storageKey,
      description: `Property photo (property ${photo.propertyId})`,
    });
  }
  for (const report of data.measurementReports) {
    if (report.reportDocumentUrl) {
      media.push({
        entityType: "measurement_report",
        entityId: report.id,
        storageKey: report.reportDocumentUrl,
        description: "Measurement report document",
      });
    }
  }
  for (const c of data.contracts) {
    if (c.documentUrl) {
      media.push({ entityType: "contract", entityId: c.id, storageKey: c.documentUrl, description: "Signed contract document" });
    }
  }
  for (const companyRow of data.companyRows) {
    if (companyRow.logoUrl) {
      media.push({ entityType: "company", entityId: companyRow.id, storageKey: companyRow.logoUrl, description: "Company logo" });
    }
  }

  const entities: { folder: string; rows: Record<string, unknown>[] }[] = [
    { folder: "company", rows: data.companyRows },
    { folder: "users", rows: data.users },
    { folder: "customers", rows: data.customers },
    { folder: "properties", rows: data.properties },
    { folder: "leads", rows: data.leads },
    { folder: "conversations", rows: data.conversations },
    { folder: "messages", rows: data.messages },
    { folder: "price_book_items", rows: data.priceBookItems },
    { folder: "assemblies", rows: data.assemblies },
    { folder: "assembly_items", rows: data.assemblyItems },
    { folder: "measurement_reports", rows: data.measurementReports },
    { folder: "estimates", rows: data.estimates },
    { folder: "estimate_lines", rows: data.estimateLines },
    { folder: "proposals", rows: data.proposals },
    { folder: "proposal_options", rows: data.proposalOptions },
    { folder: "proposal_events", rows: data.proposalEvents },
    { folder: "contracts", rows: data.contracts },
    { folder: "signature_records", rows: data.signatureRecords },
    { folder: "payments", rows: data.payments },
    { folder: "notifications", rows: data.notifications },
    { folder: "audit_log", rows: data.auditLogRows },
    { folder: "ai_events", rows: data.aiEvents },
    { folder: "sms_opt_out_registry", rows: data.optOutRows },
    { folder: "import_batches", rows: data.importBatches },
    { folder: "export_jobs", rows: data.exportJobs },
  ];

  const entries: ZipEntry[] = [];
  const entityCounts: Record<string, number> = {};
  for (const entity of entities) {
    entityCounts[entity.folder] = entity.rows.length;
    entries.push({ name: `${entity.folder}/${entity.folder}.json`, data: Buffer.from(toJson(entity.rows), "utf-8") });
    entries.push({ name: `${entity.folder}/${entity.folder}.csv`, data: Buffer.from(toCsv(entity.rows), "utf-8") });
  }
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
