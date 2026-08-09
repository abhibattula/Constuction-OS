// SERVER-ONLY MODULE: writes to the database via a caller-supplied
// transaction (through src/modules/import/index.ts's chunked apply runner).
// Under plain Vitest/Node the `server-only` specifier is aliased to an
// empty stub — see vitest.config.ts.
import "server-only";

import type { DatabaseTransaction } from "@/db";
import { customer } from "@/db/schema/customer";
import { property } from "@/db/schema/property";
import type { Session } from "@/lib/auth";
import { writeAudit } from "@/modules/audit";
import { computeDedupeFingerprint, findDuplicateCustomers, normalizePhoneDigits } from "@/modules/crm/dedupe";
import { isPhoneOptedOut } from "@/modules/crm/optout";
import {
  applyImportBatch,
  confirmMapping,
  runMapping,
  type ApplyImportBatchResult,
  type ApplyRowOutcome,
  type ImportTargetField,
  type RowRecord,
  type RunMappingResult,
} from "./index";
import type { Database } from "@/db";

/**
 * Customer/history CSV import (T069, group-N-brief.md binding decision 3):
 * a `createLead`-LESS customer(+property) creation path — imported rows
 * become CRM records directly, with no synthetic lead, since a bulk
 * historical import is not a live sales pipeline event. Built entirely on
 * top of `src/modules/import/index.ts`'s type-agnostic engine (CSV parsing,
 * header-mapping heuristics + AI, the chunked/audited apply runner) — this
 * file imports FROM index.ts only, never the reverse, so there is no
 * type-keyed registry to keep in sync between the two import kinds.
 *
 * `history` (data-model.md `import_batch.type`) is treated as an alias of
 * `customers` for field-mapping/apply purposes: data-model.md defines no
 * distinct target-field set for "customer history," and a batch of past
 * jobs is, at the CRM-spine level, just customers (optionally with a
 * property address) entering the system for the first time — exactly what
 * this module already does. Documented here as the deliberate simplification
 * it is, not an oversight.
 *
 * TCPA (constitution-adjacent, non-negotiable — group-N-brief.md: "imported
 * contacts NEVER receive an SMS consent basis"): every imported customer's
 * `sms_consent_basis` is written as `"none"`, unconditionally, REGARDLESS of
 * what a "consent" column in the source spreadsheet might claim. A prior
 * export/CRM system's "opted in" flag is not verifiable, revocable-by-us,
 * or FCC/TCPA-compliant consent language captured by THIS company at THIS
 * moment — it is, at best, hearsay. The only questions this import path is
 * allowed to answer about SMS are "have we independently verified consent
 * later" (a human, via src/modules/crm/leads.ts's `recordVerbalConsent`, a
 * SEPARATE, explicit, attested action) and "is this number on our STOP
 * registry" (checked below — an opt-out survives and is honored even for a
 * brand-new imported row, same as `createLead`).
 */

export const CUSTOMER_IMPORT_FIELDS: ImportTargetField[] = [
  { key: "name", label: "Name", required: true, aliases: ["customer name", "primary name", "full name", "contact"] },
  { key: "secondaryName", label: "Secondary name", required: false, aliases: ["spouse", "co-owner", "secondary contact"] },
  { key: "email", label: "Email", required: false, aliases: ["email address", "e-mail"] },
  { key: "phone", label: "Phone", required: false, aliases: ["phone number", "mobile", "cell"] },
  { key: "addressLine1", label: "Address", required: false, aliases: ["address line 1", "street", "street address"] },
  { key: "addressLine2", label: "Address line 2", required: false, aliases: ["apt", "unit", "suite"] },
  { key: "city", label: "City", required: false, aliases: [] },
  { key: "state", label: "State", required: false, aliases: ["province"] },
  { key: "zip", label: "Zip", required: false, aliases: ["zip code", "postal code", "zipcode"] },
  { key: "notes", label: "Notes", required: false, aliases: ["comments", "memo"] },
];

export interface CustomerImportOptions {
  /** No behavioral toggle today (customers never silently merge — see below); kept as an explicit, extensible options bag matching the price-book applier's shape. */
  readonly _reserved?: never;
}

export const DEFAULT_CUSTOMER_IMPORT_OPTIONS: CustomerImportOptions = {};

function hasAllAddressFields(row: RowRecord): boolean {
  return Boolean(row.addressLine1?.trim() && row.city?.trim() && row.state?.trim() && row.zip?.trim());
}

/**
 * Row applier for `customers`/`history` batches. Always inserts a FRESH
 * customer row (never reuses/merges an existing one) — exactly `createLead`'s
 * "dedupe-suggest, never silent-merge" policy (binding decision 3:
 * "duplicates -> suggestion rows, not silent merges"). Because
 * `customer.dedupe_fingerprint` is written here too, the EXISTING live
 * dedupe-suggestion query (`src/modules/crm/dedupe.ts`'s
 * `findDuplicateCustomers`) automatically surfaces any duplicate the moment
 * both rows exist — no separate "import-time merge queue" is needed, and
 * none is built; a duplicate found during a bulk import is therefore never
 * treated as a `false`/skip outcome here.
 *
 * Instead (code review fix round 1, IMPORTANT 7b), the SAME
 * `findDuplicateCustomers` query is run right here, right after insert, so
 * a duplicate found during a bulk import is never silently invisible
 * either: the row still applies (never blocked/skipped on a mere
 * duplicate — that's the whole point of "suggestion, not silent merge"),
 * but the outcome carries a `note` naming the existing customer it
 * matches, so the batch's issues list surfaces it for a human to review
 * on the ordinary CRM merge flow — without this, a human reviewing the
 * import's results would have zero indication that dozens of imported
 * rows were, in fact, duplicates of already-known customers until they
 * happened to notice the dedupe-suspected badge somewhere else entirely.
 */
export async function applyCustomerImportRow(
  tx: DatabaseTransaction,
  session: Session,
  row: RowRecord,
  _rowIndex: number,
  _options: CustomerImportOptions,
): Promise<ApplyRowOutcome> {
  const primaryName = row.name?.trim();
  if (!primaryName) {
    return { ok: false, reason: "missing name" };
  }

  const email = row.email?.trim() || null;
  const phone = row.phone?.trim() || null;
  const fingerprint = computeDedupeFingerprint({ phone, email });

  // STOP always wins, even for a brand-new imported row (same rule
  // src/modules/crm/leads.ts's `createLead` applies) — but imported rows
  // NEVER get an affirmative consent basis either way; see module docstring.
  const phoneFingerprint = normalizePhoneDigits(phone);
  const registryOptedOut = phoneFingerprint ? await isPhoneOptedOut(tx, session.companyId, phoneFingerprint) : false;

  const [customerRow] = await tx
    .insert(customer)
    .values({
      companyId: session.companyId,
      primaryName,
      secondaryName: row.secondaryName?.trim() || null,
      email,
      phone,
      notes: row.notes?.trim() || null,
      smsConsentBasis: "none",
      smsOptOut: registryOptedOut,
      dedupeFingerprint: fingerprint,
    })
    .returning({ id: customer.id });
  if (!customerRow) {
    throw new Error("applyCustomerImportRow: customer insert returned no row");
  }

  await writeAudit(tx, {
    companyId: session.companyId,
    entityType: "customer",
    entityId: customerRow.id,
    action: "imported",
    actorUserId: session.userId,
    newValue: { primaryName, email, phone, smsConsentBasis: "none", smsOptOut: registryOptedOut },
  });

  let duplicateNote: string | undefined;
  if (fingerprint) {
    const duplicates = await findDuplicateCustomers(tx, fingerprint, customerRow.id);
    if (duplicates.length > 0) {
      const names = duplicates.map((d) => d.primaryName).join(", ");
      duplicateNote = `possible duplicate of existing customer ${names} — review on the customer/lead page`;
    }
  }

  if (hasAllAddressFields(row)) {
    const [propertyRow] = await tx
      .insert(property)
      .values({
        companyId: session.companyId,
        customerId: customerRow.id,
        addressLine1: row.addressLine1!.trim(),
        addressLine2: row.addressLine2?.trim() || null,
        city: row.city!.trim(),
        state: row.state!.trim(),
        zip: row.zip!.trim(),
      })
      .returning({ id: property.id });
    if (!propertyRow) {
      throw new Error("applyCustomerImportRow: property insert returned no row");
    }
    await writeAudit(tx, {
      companyId: session.companyId,
      entityType: "property",
      entityId: propertyRow.id,
      action: "imported",
      actorUserId: session.userId,
      newValue: { customerId: customerRow.id, addressLine1: row.addressLine1, city: row.city, state: row.state, zip: row.zip },
    });
  }

  return duplicateNote ? { ok: true, note: duplicateNote } : { ok: true };
}

/** `fetchText` is injectable (tests only — production callers omit it and get the real `getObjectText`/R2 fetch). */
export function runCustomerMapping(
  session: Session,
  batchId: string,
  db?: Database,
  fetchText?: (fileUrl: string) => Promise<string>,
): Promise<RunMappingResult> {
  return runMapping({ session, batchId, targetFields: CUSTOMER_IMPORT_FIELDS, fetchText, db });
}

export function confirmCustomerMapping(
  session: Session,
  batchId: string,
  finalMapping: Record<string, string | null>,
  db?: Database,
): Promise<void> {
  return confirmMapping({ session, batchId, targetFields: CUSTOMER_IMPORT_FIELDS, finalMapping, db });
}

/** `fetchText` is injectable (tests only — see `runCustomerMapping`). */
export function applyCustomerImportBatch(
  session: Session,
  batchId: string,
  options: CustomerImportOptions = DEFAULT_CUSTOMER_IMPORT_OPTIONS,
  db?: Database,
  fetchText?: (fileUrl: string) => Promise<string>,
): Promise<ApplyImportBatchResult> {
  return applyImportBatch({ session, batchId, targetFields: CUSTOMER_IMPORT_FIELDS, applyRow: applyCustomerImportRow, options, fetchText, db });
}
