// SERVER-ONLY MODULE: writes to the database via withCompany. Under plain
// Vitest/Node the `server-only` specifier is aliased to an empty stub — see
// vitest.config.ts.
import "server-only";

import { and, asc, desc, eq, inArray, isNotNull, isNull } from "drizzle-orm";
import { z } from "zod";
import type { Database, DatabaseTransaction } from "@/db";
import { withCompany } from "@/db";
import { company } from "@/db/schema/company";
import {
  COMPLIANCE_DOCUMENT_KINDS,
  complianceKindLabel,
  complianceDocument,
  complianceDocumentNotice,
  type ComplianceDocument,
  type ComplianceDocumentKind,
} from "@/db/schema/compliance";
import type { Session } from "@/lib/auth";
import { isChanged } from "@/lib/patch";
import { assertOwnedStorageKey, StorageKeyError } from "@/lib/storage-keys";
import { complianceDay, complianceHasLapsed } from "@/modules/bidding/compliance";
import { writeAudit } from "@/modules/audit";

/**
 * THE COMPLIANCE VAULT (T095, US4, FR-030 to FR-032a).
 *
 * A general contractor will not accept a bid from a subcontractor who cannot
 * produce proof of insurance, a W-9, a licence and — separately from the
 * certificate — the additional-insured endorsement their subcontract
 * requires. Those documents expire, and the sub finds out at the worst
 * possible moment. US4's job is that there is one place holding the current
 * versions, with warning before anything lapses.
 *
 * FOUR DECISIONS THIS FILE IS BUILT ON, each with a wrong version that looks
 * tidier:
 *
 *   1. SUPERSEDE, NEVER OVERWRITE (`supersedeComplianceDocument`). Filing a
 *      renewal writes a NEW row and points the old one at it. The lapsed
 *      certificate is not stale data to be cleaned up: it is the record of
 *      what cover was in force between its issue and expiry dates, which is
 *      exactly what a general contractor's audit asks about after a claim.
 *      An UPDATE in place answers that question with this year's policy. Once
 *      a row has been replaced it can be neither edited nor removed — BOTH
 *      paths refuse it, because a record only one of them protects is not
 *      protected.
 *
 *   2. OWNER/OFFICE WRITES, ESTIMATOR READS (FR-029g, data-model.md section
 *      8's capability table). An estimator prices the job and assembles the
 *      package, and must be able to SEE that the certificate lapsed —
 *      otherwise the assembly warning names a document they cannot look at.
 *      They may not create, edit, supersede or delete one, because a
 *      compliance document is a representation the company makes to a
 *      general contractor. `sales` may not touch the vault at all.
 *
 *   3. EVERY STORAGE KEY IS THIS TENANT'S OWN, CHECKED HERE AND AT THE
 *      DATABASE. The shared R2 bucket has no row-level security and storage
 *      keys are not secrets — they ship verbatim in the export bundle's media
 *      manifest. A compliance document is the worst thing in this product to
 *      leak sideways: a competitor's carrier, limits, policy number and
 *      licence. `assertOwnedStorageKey` guards every write here and
 *      `compliance_document_storage_key_check` guards every writer nobody has
 *      written yet.
 *
 *   4. A CORRECTED EXPIRY CLEARS THAT DOCUMENT'S NOTICES, and a supersession
 *      does not. The 60/30/7 notices are about a date; when the date changes
 *      the warnings that were sent are about a fact that is no longer true,
 *      and the thresholds must be allowed to fire again. A superseded
 *      document's own expiry has not changed at all, so its notices stand as
 *      the record of what it was warned about — and the replacement is a new
 *      row with no notices, which is correct.
 *
 * READS RETURN SUPERSEDED ROWS UNLESS ASKED NOT TO. `listComplianceDocuments`
 * defaults to the live set because that is what a settings page is for, and
 * takes `includeSuperseded` because the history is the reason it was kept.
 */

/** Who may READ the vault: owner/office and estimator (data-model.md section 8 — the estimator's row is "read"). */
export const COMPLIANCE_READ_ROLES = ["owner_office", "estimator"] as const;

export class ComplianceDomainError extends Error {
  constructor(
    message: string,
    readonly code:
      /** An action this session's role may not take. The message always names the role required. */
      | "forbidden"
      | "not_found"
      /** The document has already been superseded — a second replacement would fork the chain. */
      | "already_superseded"
      | "invalid_input",
  ) {
    super(message);
    this.name = "ComplianceDomainError";
  }
}

/**
 * Reading the vault is owner/office or estimator. An estimator who assembles
 * a bid package is told by name which document has lapsed (T098); a surface
 * that names it and then refuses to show it would be worse than useless.
 */
function assertCanReadCompliance(session: Session, action: string): void {
  if (!(COMPLIANCE_READ_ROLES as readonly string[]).includes(session.role)) {
    throw new ComplianceDomainError(
      `${action}: reading compliance documents requires the owner/office or estimator role (this session is "${session.role}").`,
      "forbidden",
    );
  }
}

/**
 * Writing is owner/office and nobody else (FR-029g: "System MUST restrict
 * submitting a bid package and creating, editing or deleting compliance
 * documents to owner/office. An estimator MUST NOT be able to perform either,
 * and the refusal MUST state which role is required").
 *
 * A compliance document is a representation the company makes to a general
 * contractor about its insurance and its licence. Filing one is the same
 * class of act as submitting the bid, and it is restricted the same way.
 *
 * THE PREDICATE IS EXPORTED and the guard calls it, so a surface deciding
 * whether to draw a "file the renewal" control asks this rather than restating
 * the role — the same shape `seesWholeCompany` already has. The read-only
 * vault at `/compliance` is the caller: it is drawn for both reading roles and
 * must offer the Settings link to only one of them.
 */
export function canFileComplianceDocuments(role: Session["role"]): boolean {
  return role === "owner_office";
}

function assertCanWriteCompliance(session: Session, action: string): void {
  if (!canFileComplianceDocuments(session.role)) {
    throw new ComplianceDomainError(
      `${action}: filing, editing or removing a compliance document requires the owner/office role (this session is "${session.role}") — ` +
        "an estimator can read the vault, but what this company tells a general contractor about its insurance is the owner's to state.",
      "forbidden",
    );
  }
}

const isoDate = z
  .string()
  .trim()
  .regex(/^\d{4}-\d{2}-\d{2}$/, "a date must be written as YYYY-MM-DD");

const documentInputSchema = z.object({
  kind: z.enum(COMPLIANCE_DOCUMENT_KINDS),
  label: z.string().trim().min(1),
  issuer: z.string().trim().min(1).nullish(),
  reference: z.string().trim().min(1).nullish(),
  issuedOn: isoDate.nullish(),
  expiresOn: isoDate.nullish(),
  storageKey: z.string().trim().min(1).nullish(),
  notes: z.string().trim().min(1).nullish(),
});

export type FileComplianceDocumentParams = z.input<typeof documentInputSchema>;

function parseInput(action: string, params: unknown): z.output<typeof documentInputSchema> {
  const parsed = documentInputSchema.safeParse(params);
  if (!parsed.success) {
    throw new ComplianceDomainError(
      `${action}: ${parsed.error.issues.map((issue) => `${issue.path.join(".") || "input"} ${issue.message}`).join("; ")}`,
      "invalid_input",
    );
  }
  const data = parsed.data;
  if (data.issuedOn && data.expiresOn && data.expiresOn < data.issuedOn) {
    throw new ComplianceDomainError(
      `${action}: this document expires on ${data.expiresOn}, before it was issued on ${data.issuedOn} — one of the two dates is wrong.`,
      "invalid_input",
    );
  }
  return data;
}

/**
 * Validate a client-supplied storage key against this tenant's own prefix.
 *
 * Re-thrown as a domain error rather than letting `StorageKeyError` out: a
 * server action catches `ComplianceDomainError` and shows its message, and a
 * key that does not belong to this company should read as a refusal about
 * this document rather than as a stack trace.
 */
function assertStorageKey(action: string, companyId: string, storageKey: string | null): void {
  if (storageKey === null) return;
  try {
    assertOwnedStorageKey(companyId, storageKey, ["document"]);
  } catch (error) {
    if (error instanceof StorageKeyError) {
      throw new ComplianceDomainError(
        `${action}: that file reference does not belong to this company, so it will not be filed against a compliance document.`,
        "invalid_input",
      );
    }
    throw error;
  }
}

export interface FileComplianceDocumentResult {
  complianceDocumentId: string;
}

/**
 * Accumulate one field's change, if it IS one.
 *
 * A generic over the single key rather than a loop body with a cast: with `K`
 * bound to one property, `changes[key] = next[key]` is provably well typed,
 * and the alternative (`(changes as any)[key]`) would silence exactly the
 * check that would catch a mismatched pair.
 */
function collectChange<K extends keyof ComplianceDocumentValues>(
  key: K,
  existing: Pick<ComplianceDocument, K>,
  next: ComplianceDocumentValues,
  changes: Partial<ComplianceDocumentValues>,
  previousValue: Record<string, unknown>,
): void {
  if (!isChanged(existing[key], next[key])) return;
  changes[key] = next[key];
  previousValue[key] = existing[key];
}

/** The columns a caller may set, as one type — read by the guarded update and by both write paths. */
type ComplianceDocumentValues = ReturnType<typeof rowValuesFrom>;

/** `params` normalised onto the row's nullable columns — one place the `?? null` happens, so create and supersede cannot disagree. */
function rowValuesFrom(data: z.output<typeof documentInputSchema>) {
  return {
    kind: data.kind as ComplianceDocumentKind,
    label: data.label,
    issuer: data.issuer ?? null,
    reference: data.reference ?? null,
    issuedOn: data.issuedOn ?? null,
    expiresOn: data.expiresOn ?? null,
    storageKey: data.storageKey ?? null,
    notes: data.notes ?? null,
  };
}

/** File a document into the vault. Owner/office only. */
export async function fileComplianceDocument(
  session: Session,
  params: FileComplianceDocumentParams,
  db?: Database,
): Promise<FileComplianceDocumentResult> {
  assertCanWriteCompliance(session, "fileComplianceDocument");
  const data = parseInput("fileComplianceDocument", params);
  assertStorageKey("fileComplianceDocument", session.companyId, data.storageKey ?? null);

  return withCompany(
    session.companyId,
    async (tx) => {
      const values = rowValuesFrom(data);
      const [row] = await tx
        .insert(complianceDocument)
        .values({ companyId: session.companyId, createdBy: session.userId, ...values })
        .returning({ id: complianceDocument.id });

      await writeAudit(tx, {
        companyId: session.companyId,
        entityType: "compliance_document",
        entityId: row!.id,
        action: "created",
        actorUserId: session.userId,
        newValue: values,
      });

      return { complianceDocumentId: row!.id };
    },
    db,
  );
}

export interface SupersedeComplianceDocumentParams extends FileComplianceDocumentParams {
  /** The document being replaced. Must be live — a second replacement of the same row would fork the chain. */
  supersedesId: string;
}

/**
 * File a replacement and retire what it replaces, in ONE transaction.
 *
 * THE OLD ROW IS NOT TOUCHED EXCEPT TO POINT AT ITS SUCCESSOR. Its dates, its
 * label, its storage key and its notice history all stand: it is the record
 * of what was true then. The `already_superseded` refusal exists because a
 * chain that forks stops being a chain — two rows claiming to replace the same
 * certificate leave "what replaced it" with two answers.
 *
 * The replacement KEEPS THE KIND OPEN rather than copying it: a contractor who
 * finally gets the CG 20 10 endorsement their GC asked for files it as an
 * `additional_insured_endorsement` superseding the placeholder they had; the
 * caller says what it is.
 */
export async function supersedeComplianceDocument(
  session: Session,
  params: SupersedeComplianceDocumentParams,
  db?: Database,
): Promise<FileComplianceDocumentResult> {
  assertCanWriteCompliance(session, "supersedeComplianceDocument");
  const { supersedesId, ...rest } = params;
  const data = parseInput("supersedeComplianceDocument", rest);
  assertStorageKey("supersedeComplianceDocument", session.companyId, data.storageKey ?? null);

  return withCompany(
    session.companyId,
    async (tx) => {
      const previous = await requireComplianceDocumentInTx(tx, supersedesId, { forUpdate: true });
      if (previous.supersededBy) {
        throw new ComplianceDomainError(
          `supersedeComplianceDocument: "${previous.label}" was already replaced on ${previous.supersededAt!.toISOString()} — ` +
            "replace the document that replaced it, not this one.",
          "already_superseded",
        );
      }

      const values = rowValuesFrom(data);
      const [row] = await tx
        .insert(complianceDocument)
        .values({ companyId: session.companyId, createdBy: session.userId, ...values })
        .returning({ id: complianceDocument.id });

      const supersededAt = new Date();
      await tx
        .update(complianceDocument)
        .set({ supersededBy: row!.id, supersededAt })
        .where(and(eq(complianceDocument.id, supersedesId), isNull(complianceDocument.supersededBy)));

      await writeAudit(tx, {
        companyId: session.companyId,
        entityType: "compliance_document",
        entityId: row!.id,
        action: "created",
        actorUserId: session.userId,
        newValue: { ...values, supersedes: supersedesId },
      });
      await writeAudit(tx, {
        companyId: session.companyId,
        entityType: "compliance_document",
        entityId: supersedesId,
        action: "superseded",
        actorUserId: session.userId,
        previousValue: { supersededBy: null, label: previous.label, expiresOn: previous.expiresOn },
        newValue: { supersededBy: row!.id, supersededAt: supersededAt.toISOString() },
      });

      return { complianceDocumentId: row!.id };
    },
    db,
  );
}

export interface UpdateComplianceDocumentParams extends Partial<FileComplianceDocumentParams> {
  complianceDocumentId: string;
}

/**
 * Correct a document in place — a typo'd policy number, a mis-keyed expiry,
 * the PDF that was uploaded after the record was made.
 *
 * THIS IS NOT THE RENEWAL PATH. Renewing files a new document and supersedes
 * the old one; editing is for fixing what was written down about THIS one.
 * The distinction matters because it is the difference between a record of
 * two policies and a record of one policy with its history erased.
 *
 * AND IT IS NOT A PATH INTO HISTORY. A document that has been REPLACED is
 * refused here, in the same words and for the same reason
 * `deleteComplianceDocument` refuses it: it is this company's record of what
 * cover was in force between its dates, which is the question a general
 * contractor's audit asks after a claim, and this module's whole argument is
 * that the record survives. Guarding delete and leaving update open would
 * have made that argument false in the cheaper direction -- a retired
 * certificate could be given a new kind, a new label and a 2099 expiry, and
 * (because a changed `expiresOn` clears that row's notices) the record of
 * which 60/30/7 warnings were sent about it would go with it. `audit_log`
 * keeps the pre-image either way; the primary record is not supposed to need
 * it.
 *
 * GUARDED: nothing is written when nothing changed (`isChanged`), so an
 * `audit_log` row whose previousValue equals its newValue never appears, and
 * pressing Save without typing does not restart the expiry warnings.
 *
 * CHANGING `expiresOn` CLEARS THIS DOCUMENT'S NOTICES. The 60/30/7 warnings
 * are about a date; once the date moves, warnings already sent describe a
 * fact that is no longer true, and the thresholds must be free to fire again
 * against the corrected date.
 */
export async function updateComplianceDocument(
  session: Session,
  params: UpdateComplianceDocumentParams,
  db?: Database,
): Promise<{ changed: boolean }> {
  assertCanWriteCompliance(session, "updateComplianceDocument");
  const { complianceDocumentId, ...rest } = params;

  return withCompany(
    session.companyId,
    async (tx) => {
      const existing = await requireComplianceDocumentInTx(tx, complianceDocumentId, { forUpdate: true });
      if (existing.supersededBy) {
        throw new ComplianceDomainError(
          `updateComplianceDocument: "${existing.label}" has already been replaced and is part of this company's record of what was in force — correct the document that replaced it, not this one.`,
          "invalid_input",
        );
      }
      const merged = parseInput("updateComplianceDocument", {
        kind: rest.kind ?? existing.kind,
        label: rest.label ?? existing.label,
        issuer: rest.issuer === undefined ? existing.issuer : rest.issuer,
        reference: rest.reference === undefined ? existing.reference : rest.reference,
        issuedOn: rest.issuedOn === undefined ? existing.issuedOn : rest.issuedOn,
        expiresOn: rest.expiresOn === undefined ? existing.expiresOn : rest.expiresOn,
        storageKey: rest.storageKey === undefined ? existing.storageKey : rest.storageKey,
        notes: rest.notes === undefined ? existing.notes : rest.notes,
      });
      const next = rowValuesFrom(merged);
      assertStorageKey("updateComplianceDocument", session.companyId, next.storageKey);

      const changes: Partial<ComplianceDocumentValues> = {};
      const previousValue: Record<string, unknown> = {};
      for (const key of Object.keys(next) as (keyof ComplianceDocumentValues)[]) {
        collectChange(key, existing, next, changes, previousValue);
      }
      if (Object.keys(changes).length === 0) return { changed: false };

      await tx.update(complianceDocument).set(changes).where(eq(complianceDocument.id, complianceDocumentId));

      if ("expiresOn" in changes) {
        await tx
          .delete(complianceDocumentNotice)
          .where(eq(complianceDocumentNotice.complianceDocumentId, complianceDocumentId));
      }

      await writeAudit(tx, {
        companyId: session.companyId,
        entityType: "compliance_document",
        entityId: complianceDocumentId,
        action: "updated",
        actorUserId: session.userId,
        previousValue,
        newValue: changes,
      });

      return { changed: true };
    },
    db,
  );
}

/**
 * Remove a document from the vault entirely (FR-029g names deleting as one of
 * the two owner-only acts, and contracts/events.md gives
 * `compliance_document` a `deleted` audit action).
 *
 * A REAL DELETE, WITH THE WHOLE ROW IN THE AUDIT PRE-IMAGE. This is the path
 * for a document that should never have been filed — the wrong company's
 * certificate, a duplicate, a PDF uploaded to the wrong record. It is NOT the
 * path for a lapsed document, which is superseded so the history survives,
 * and it refuses on a document that has been superseded or that supersedes
 * one, because removing a link out of a chain would leave the rest of it
 * pointing at nothing.
 *
 * The notice rows go with it — they are about a document that will not exist,
 * and the foreign key would refuse the delete anyway. They are in the audit
 * pre-image by count, so "were we warned about this one?" is still answerable
 * after the row is gone.
 */
export async function deleteComplianceDocument(
  session: Session,
  complianceDocumentId: string,
  db?: Database,
): Promise<void> {
  assertCanWriteCompliance(session, "deleteComplianceDocument");

  return withCompany(
    session.companyId,
    async (tx) => {
      const existing = await requireComplianceDocumentInTx(tx, complianceDocumentId, { forUpdate: true });
      if (existing.supersededBy) {
        throw new ComplianceDomainError(
          `deleteComplianceDocument: "${existing.label}" has already been replaced and is part of this company's record of what was in force — it cannot be removed.`,
          "invalid_input",
        );
      }
      const [replaces] = await tx
        .select({ id: complianceDocument.id, label: complianceDocument.label })
        .from(complianceDocument)
        .where(eq(complianceDocument.supersededBy, complianceDocumentId))
        .limit(1);
      if (replaces) {
        throw new ComplianceDomainError(
          `deleteComplianceDocument: "${existing.label}" replaced "${replaces.label}", and removing it would leave that record pointing at nothing.`,
          "invalid_input",
        );
      }

      const notices = await tx
        .delete(complianceDocumentNotice)
        .where(eq(complianceDocumentNotice.complianceDocumentId, complianceDocumentId))
        .returning({ id: complianceDocumentNotice.id });
      await tx.delete(complianceDocument).where(eq(complianceDocument.id, complianceDocumentId));

      await writeAudit(tx, {
        companyId: session.companyId,
        entityType: "compliance_document",
        entityId: complianceDocumentId,
        action: "deleted",
        actorUserId: session.userId,
        previousValue: {
          kind: existing.kind,
          label: existing.label,
          issuer: existing.issuer,
          reference: existing.reference,
          issuedOn: existing.issuedOn,
          expiresOn: existing.expiresOn,
          storageKey: existing.storageKey,
          notes: existing.notes,
          noticesRemoved: notices.length,
        },
      });
    },
    db,
  );
}

/** The single access gate every per-id lookup routes through (mirrors `requireBidPackage`). RLS is what scopes it to the tenant. */
export async function requireComplianceDocumentInTx(
  tx: DatabaseTransaction,
  complianceDocumentId: string,
  options: { forUpdate?: boolean } = {},
): Promise<ComplianceDocument> {
  const query = tx
    .select()
    .from(complianceDocument)
    .where(eq(complianceDocument.id, complianceDocumentId))
    .limit(1);
  const [row] = options.forUpdate ? await query.for("update") : await query;
  if (!row) {
    throw new ComplianceDomainError(`Compliance document ${complianceDocumentId} was not found.`, "not_found");
  }
  return row;
}

/** One vault row as a surface reads it: the record, plus what this product concludes about it at a given instant. */
export interface ComplianceDocumentView extends ComplianceDocument {
  /** The kind in human words — "certificate of insurance". */
  kindLabel: string;
  /** True when this document has been replaced. A superseded document answers for nothing. */
  superseded: boolean;
  /** Null when the document does not expire, otherwise whole days from `asOf` to `expires_on`. Negative once it has lapsed. */
  daysUntilExpiry: number | null;
  /** Lapsed at `asOf` — in force ON the expiry date, lapsed the day after. */
  expired: boolean;
  /** Is this kind one the company designated as blocking a submission (FR-032a)? */
  required: boolean;
}

const MS_PER_DAY = 24 * 60 * 60 * 1000;

/**
 * Whole days from `asOf` to `expiresOn`, both read as UTC calendar days.
 *
 * CALENDAR DAYS, NOT ELAPSED MILLISECONDS. `Date.parse` on `YYYY-MM-DD`
 * yields UTC midnight, so differencing two of them and dividing gives an
 * exact integer — no rounding, no drift, and 0 means "expires today and is
 * still in force".
 */
export function daysUntil(expiresOn: string, asOf: Date): number {
  return Math.round((Date.parse(`${expiresOn}T00:00:00.000Z`) - Date.parse(`${complianceDay(asOf)}T00:00:00.000Z`)) / MS_PER_DAY);
}

export interface ListComplianceDocumentsOptions {
  /** Include replaced documents. Off by default: a settings page shows what is in force, and asks for the history deliberately. */
  includeSuperseded?: boolean;
  /** The instant expiry is judged against. Passed, never assumed, for the same reason the submit gate passes it. */
  asOf?: Date;
}

/**
 * The vault, SOONEST EXPIRY FIRST and a null expiry last — what the settings
 * page (T097) reads. Owner/office or estimator.
 *
 * Which puts anything already lapsed at the TOP, and that is the order this
 * page wants: a lapsed certificate is the row blocking a submission today,
 * and a W-9 that never expires is never the most urgent thing on the page.
 * This sentence used to begin "in force first", which the `order by` has
 * never done — the half about null expiries was held by a test and the half
 * about lapsed documents was held by nothing, so it said the opposite of
 * what shipped.
 */
export async function listComplianceDocuments(
  session: Session,
  options: ListComplianceDocumentsOptions = {},
  db?: Database,
): Promise<ComplianceDocumentView[]> {
  assertCanReadCompliance(session, "listComplianceDocuments");
  const asOf = options.asOf ?? new Date();

  return withCompany(
    session.companyId,
    async (tx) => {
      const requiredKinds = new Set(
        (await tx
          .select({ kinds: company.bidRequiredDocumentKinds })
          .from(company)
          .where(eq(company.id, session.companyId))
          .limit(1))[0]?.kinds ?? [],
      );

      const rows = await tx
        .select()
        .from(complianceDocument)
        .where(
          options.includeSuperseded
            ? eq(complianceDocument.companyId, session.companyId)
            : and(eq(complianceDocument.companyId, session.companyId), isNull(complianceDocument.supersededBy)),
        )
        // A null expiry sorts last: a W-9 that never lapses is not the most
        // urgent thing on the page.
        .orderBy(asc(complianceDocument.expiresOn), asc(complianceDocument.kind), asc(complianceDocument.id));

      const onDay = complianceDay(asOf);
      return rows.map((row) => ({
        ...row,
        kindLabel: complianceKindLabel(row.kind),
        superseded: row.supersededBy !== null,
        daysUntilExpiry: row.expiresOn === null ? null : daysUntil(row.expiresOn, asOf),
        expired: complianceHasLapsed(row.expiresOn, onDay),
        required: requiredKinds.has(row.kind),
      }));
    },
    db,
  );
}

/** One designated kind and what the vault holds for it — the settings page's "what is required, and what is on file" pairing (FR-032a). */
export interface ComplianceRequirementStatus {
  kind: string;
  label: string;
  /** True when the company designated this kind as blocking a submission. */
  required: boolean;
  /** Live documents of this kind, in force or not. */
  onFile: number;
  /** True when at least one live document of this kind has not lapsed at `asOf` — i.e. this requirement is satisfied. */
  satisfied: boolean;
  /**
   * The soonest expiry among the live documents of this kind that have NOT
   * lapsed, or null when none of them expire (or none exist, or the only
   * ones on file have lapsed).
   *
   * THE LAPSED ONES ARE FILTERED OUT because the page prints this as "next
   * expires {date}", and the minimum over every live document is a date in
   * the past the moment a company holds one lapsed certificate and one
   * current one — "2 on file · next expires 2025-01-01", printed on the
   * surface built to make this transition legible.
   */
  soonestExpiry: string | null;
}

/**
 * THE TRANSITION, MADE VISIBLE (FR-032a).
 *
 * Migration 0056 is the moment a company that has designated required kinds
 * gets a real submission verdict for the first time. A submission that
 * silently starts refusing, for a reason nobody surfaced, is the worst way
 * for a contractor to learn that. So the settings page shows every kind, says
 * which are designated, and says what is on file against each — from the same
 * rows and the same expiry rule the submit gate uses, rather than from a
 * second reading of them.
 */
export async function getComplianceRequirementStatus(
  session: Session,
  options: { asOf?: Date } = {},
  db?: Database,
): Promise<ComplianceRequirementStatus[]> {
  assertCanReadCompliance(session, "getComplianceRequirementStatus");
  const asOf = options.asOf ?? new Date();

  return withCompany(
    session.companyId,
    async (tx) => {
      const [row] = await tx
        .select({ kinds: company.bidRequiredDocumentKinds })
        .from(company)
        .where(eq(company.id, session.companyId))
        .limit(1);
      const required = new Set(row?.kinds ?? []);

      const live = await tx
        .select({ kind: complianceDocument.kind, expiresOn: complianceDocument.expiresOn })
        .from(complianceDocument)
        .where(and(eq(complianceDocument.companyId, session.companyId), isNull(complianceDocument.supersededBy)));

      const onDay = complianceDay(asOf);
      return COMPLIANCE_DOCUMENT_KINDS.map((kind) => {
        const ofKind = live.filter((doc) => doc.kind === kind);
        const expiries = ofKind
          .map((doc) => doc.expiresOn)
          .filter((value): value is string => value !== null && !complianceHasLapsed(value, onDay))
          .sort();
        return {
          kind,
          label: complianceKindLabel(kind),
          required: required.has(kind),
          onFile: ofKind.length,
          // THE SAME PREDICATE THE SUBMIT GATE USES, not a third spelling of
          // it: this line is what the settings page prints, and a page that
          // disagreed with the gate by one day would tell a contractor their
          // certificate is current on the morning a submission refuses it.
          satisfied: ofKind.some((doc) => !complianceHasLapsed(doc.expiresOn, onDay)),
          soonestExpiry: expiries[0] ?? null,
        };
      });
    },
    db,
  );
}

/**
 * Designate which kinds block a bid submission (FR-032a).
 *
 * AN EMPTY LIST IS A LEGAL ANSWER and means "nothing about compliance stops a
 * submission here" — see the column's docstring in src/db/schema/company.ts
 * for why that is the opposite rule from the service-area columns. Owner/office
 * only: it decides what this company must be able to prove.
 */
export async function setBidRequiredDocumentKinds(
  session: Session,
  kinds: readonly string[],
  db?: Database,
): Promise<{ changed: boolean }> {
  assertCanWriteCompliance(session, "setBidRequiredDocumentKinds");

  const unknown = kinds.filter((kind) => !(COMPLIANCE_DOCUMENT_KINDS as readonly string[]).includes(kind));
  if (unknown.length > 0) {
    throw new ComplianceDomainError(
      `setBidRequiredDocumentKinds: ${unknown.join(", ")} ${unknown.length === 1 ? "is not a" : "are not"} document kind this product stores.`,
      "invalid_input",
    );
  }
  // Deduplicated and ordered by the enum, so "what is designated" has one
  // spelling however the form posted it — otherwise a re-save in a different
  // checkbox order would read as a change and write an audit row saying so.
  const next = COMPLIANCE_DOCUMENT_KINDS.filter((kind) => kinds.includes(kind));

  return withCompany(
    session.companyId,
    async (tx) => {
      const [existing] = await tx
        .select({ kinds: company.bidRequiredDocumentKinds })
        .from(company)
        .where(eq(company.id, session.companyId))
        .limit(1)
        .for("update");
      if (!existing) {
        throw new ComplianceDomainError("setBidRequiredDocumentKinds: this company was not found.", "not_found");
      }
      if (!isChanged(existing.kinds, [...next])) return { changed: false };

      await tx
        .update(company)
        .set({ bidRequiredDocumentKinds: [...next] })
        .where(eq(company.id, session.companyId));

      await writeAudit(tx, {
        companyId: session.companyId,
        entityType: "company",
        entityId: session.companyId,
        action: "bid_required_document_kinds_changed",
        actorUserId: session.userId,
        previousValue: { bidRequiredDocumentKinds: existing.kinds },
        newValue: { bidRequiredDocumentKinds: next },
      });

      return { changed: true };
    },
    db,
  );
}

/** The warnings already sent about a document, newest threshold first — read by the settings page and by the expiry job's own tests. */
export async function listComplianceNotices(
  session: Session,
  complianceDocumentIds: readonly string[],
  db?: Database,
): Promise<{ complianceDocumentId: string; thresholdDays: number; expiresOn: string; notifiedAt: Date }[]> {
  assertCanReadCompliance(session, "listComplianceNotices");
  if (complianceDocumentIds.length === 0) return [];

  return withCompany(
    session.companyId,
    (tx) =>
      tx
        .select({
          complianceDocumentId: complianceDocumentNotice.complianceDocumentId,
          thresholdDays: complianceDocumentNotice.thresholdDays,
          expiresOn: complianceDocumentNotice.expiresOn,
          notifiedAt: complianceDocumentNotice.notifiedAt,
        })
        .from(complianceDocumentNotice)
        .where(inArray(complianceDocumentNotice.complianceDocumentId, [...complianceDocumentIds]))
        .orderBy(desc(complianceDocumentNotice.thresholdDays), asc(complianceDocumentNotice.notifiedAt)),
    db,
  );
}

/** The history of one kind, replacement chain included — "what cover was in force on the day of the loss". Owner/office or estimator. */
export async function listSupersededComplianceDocuments(
  session: Session,
  db?: Database,
): Promise<ComplianceDocument[]> {
  assertCanReadCompliance(session, "listSupersededComplianceDocuments");
  return withCompany(
    session.companyId,
    (tx) =>
      tx
        .select()
        .from(complianceDocument)
        .where(
          and(eq(complianceDocument.companyId, session.companyId), isNotNull(complianceDocument.supersededBy)),
        )
        .orderBy(desc(complianceDocument.supersededAt), asc(complianceDocument.id)),
    db,
  );
}

export { COMPLIANCE_DOCUMENT_KINDS };
