// SERVER-ONLY MODULE: writes to the database via withCompany. Under plain
// Vitest/Node the `server-only` specifier is aliased to an empty stub —
// see vitest.config.ts.
import "server-only";

import { and, eq, inArray, isNull, ne } from "drizzle-orm";
import type { Database, DatabaseTransaction } from "@/db";
import { withCompany } from "@/db";
import { customer, type CustomerSmsConsentBasis } from "@/db/schema/customer";
import { lead } from "@/db/schema/lead";
import { property } from "@/db/schema/property";
import type { Session } from "@/lib/auth";
import { writeAudit } from "@/modules/audit";
import { recordPhoneOptOut } from "./optout";

/**
 * CRM dedupe suggestion engine + human-confirmed merge flow (T064,
 * group-M-brief.md binding decision 8). `customer.dedupe_fingerprint`
 * (FR-017) is a normalized phone-or-email string computed HERE (pure
 * functions, no DB) and stored at customer-creation time
 * (src/modules/crm/leads.ts); everything else in this module reads it back
 * to find/merge probable duplicates. Suggestions are always a LIVE query
 * (never a stored pointer row) — a merge or a later data change is
 * automatically reflected without a stale suggestion lingering.
 */

// --- Pure normalization (unit-testable, no DB) -----------------------------------------

/**
 * "E.164-ish" digits-only normalization (group-M-brief.md binding decision
 * 8): strips everything but digits, then drops a leading US country-code
 * "1" from an 11-digit number so `+15125550142`, `15125550142`, and
 * `512-555-0142` all normalize identically. Returns `null` for anything
 * that doesn't look like a real phone number (fewer than 7 digits) rather
 * than fingerprinting garbage.
 */
export function normalizePhoneDigits(phone: string | null | undefined): string | null {
  if (!phone) return null;
  const digits = phone.replace(/\D/g, "");
  const normalized = digits.length === 11 && digits.startsWith("1") ? digits.slice(1) : digits;
  return normalized.length >= 7 ? normalized : null;
}

/**
 * True when a submitted phone number carries enough digits to be normalized —
 * and therefore to be CHECKED against `sms_opt_out_registry`, which is keyed
 * on exactly this normalized form.
 *
 * The consent gates used to validate phone with zod's `min(7)`, which counts
 * CHARACTERS. `"12-34-5"` is seven characters and five digits: it passed
 * validation, normalized to `null`, and every registry lookup keyed on that
 * null was skipped — on `createLead`'s creation gate and on
 * `queueOutboundMessageTx`'s send gate both. A number that cannot be checked
 * is not a number that is known to be clear, so the gates now refuse it and
 * this predicate is where the surface schemas say so.
 */
export function isCheckablePhone(value: string | null | undefined): boolean {
  return normalizePhoneDigits(value) !== null;
}

/** The one wording for that refusal, so all three intake surfaces say the same thing. */
export const UNCHECKABLE_PHONE_MESSAGE = "Enter a phone number with at least 7 digits.";

/** Trim + lowercase; `null` for empty/absent. */
export function normalizeEmail(email: string | null | undefined): string | null {
  if (!email) return null;
  const trimmed = email.trim().toLowerCase();
  return trimmed.length > 0 ? trimmed : null;
}

/**
 * `customer.dedupe_fingerprint` (data-model.md: "normalized phone/email").
 * Phone wins when both are present — a phone number is the more reliable
 * identity signal for a roofing lead (one household, one primary number)
 * and is what FR-003's own textable-number gate already keys on. Prefixed
 * (`phone:`/`email:`) so a phone digit string can never collide with an
 * unrelated email local-part. `null` when neither is present.
 */
export function computeDedupeFingerprint(input: { phone?: string | null; email?: string | null }): string | null {
  const phone = normalizePhoneDigits(input.phone);
  if (phone) return `phone:${phone}`;
  const email = normalizeEmail(input.email);
  if (email) return `email:${email}`;
  return null;
}

// --- Suggestions (live query) ----------------------------------------------------------

export interface DuplicateCandidate {
  customerId: string;
  primaryName: string;
  phone: string | null;
  email: string | null;
}

/** Core query, callable from an ALREADY-OPEN transaction (src/jobs/lead-created.ts's dedupe step) or via `suggestDuplicatesForCustomer` below. Never returns the customer being checked, and never a soft-deleted (already-merged) row. */
export async function findDuplicateCustomers(
  tx: DatabaseTransaction,
  fingerprint: string,
  excludeCustomerId: string,
): Promise<DuplicateCandidate[]> {
  const rows = await tx
    .select({ customerId: customer.id, primaryName: customer.primaryName, phone: customer.phone, email: customer.email })
    .from(customer)
    .where(and(eq(customer.dedupeFingerprint, fingerprint), ne(customer.id, excludeCustomerId), isNull(customer.deletedAt)));
  return rows;
}

/** Session-scoped wrapper for the merge UI (T064 `merge.tsx`): "who else shares this customer's fingerprint." Returns `[]` (never throws) for a customer with no fingerprint or that this session can't see. */
export async function suggestDuplicatesForCustomer(
  session: Session,
  customerId: string,
  db?: Database,
): Promise<DuplicateCandidate[]> {
  return withCompany(
    session.companyId,
    async (tx) => {
      const [row] = await tx
        .select({ fingerprint: customer.dedupeFingerprint })
        .from(customer)
        .where(and(eq(customer.id, customerId), isNull(customer.deletedAt)))
        .limit(1);
      if (!row?.fingerprint) return [];
      return findDuplicateCustomers(tx, row.fingerprint, customerId);
    },
    db,
  );
}

/**
 * Consent-basis strength order for merge (code review fix round 1,
 * CRITICAL 2): `none` < `verbal` < `web_form`. A merge takes the WEAKER of
 * the two records' bases (never the stronger) — the two rows are, by
 * definition, being treated as "the same person" only now, at merge time;
 * inflating confidence by picking whichever side happens to claim the
 * stronger basis would let a duplicate row with NO real consent silently
 * borrow the primary's. Conservative by design.
 */
const CONSENT_BASIS_STRENGTH: Record<CustomerSmsConsentBasis, number> = { none: 0, verbal: 1, web_form: 2 };

function weakerConsentBasis(a: CustomerSmsConsentBasis | null, b: CustomerSmsConsentBasis | null): CustomerSmsConsentBasis {
  const basisA = a ?? "none";
  const basisB = b ?? "none";
  return CONSENT_BASIS_STRENGTH[basisA] <= CONSENT_BASIS_STRENGTH[basisB] ? basisA : basisB;
}

// --- Merge (human-confirmed, audited) ---------------------------------------------------

export class DedupeError extends Error {
  constructor(
    message: string,
    readonly code: "not_found" | "same_customer" | "already_merged" | "forbidden",
  ) {
    super(message);
    this.name = "DedupeError";
  }
}

export interface MergeCustomersParams {
  /** The customer record that survives. */
  primaryCustomerId: string;
  /** The customer record being folded into `primaryCustomerId` — soft-deleted at the end. */
  duplicateCustomerId: string;
}

export interface MergeCustomersResult {
  primaryCustomerId: string;
  mergedCustomerId: string;
  repointedPropertyCount: number;
  repointedLeadCount: number;
}

/**
 * Human-confirmed merge of `duplicateCustomerId` INTO `primaryCustomerId`
 * (group-M-brief.md binding decision 8): repoints every `property`/`lead`
 * row from the duplicate onto the primary (conversations follow for free —
 * `conversation.lead_id` doesn't change, and the lead it belongs to now
 * points at the primary customer), then soft-deletes the duplicate. Single
 * transaction; audited with the FULL previous refs (every repointed
 * property/lead id + a snapshot of the duplicate row) so the merge is
 * completely reconstructable from `audit_log` alone.
 *
 * Confirm-flow permission (binding decision 8: "owner or assigned sales"):
 * `owner_office` may always merge; a `sales` session must be
 * `assigned_user_id` on at least one lead belonging to EITHER customer
 * (i.e., this merge touches a lead they actually work) — otherwise
 * `DedupeError("forbidden")`.
 */
export async function mergeCustomers(session: Session, params: MergeCustomersParams, db?: Database): Promise<MergeCustomersResult> {
  if (params.primaryCustomerId === params.duplicateCustomerId) {
    throw new DedupeError("A customer cannot be merged into itself.", "same_customer");
  }

  return withCompany(
    session.companyId,
    async (tx) => {
      const [primary] = await tx.select().from(customer).where(eq(customer.id, params.primaryCustomerId)).limit(1);
      const [duplicate] = await tx.select().from(customer).where(eq(customer.id, params.duplicateCustomerId)).limit(1);
      if (!primary || !duplicate) {
        throw new DedupeError("One or both customers were not found.", "not_found");
      }
      if (primary.deletedAt || duplicate.deletedAt) {
        throw new DedupeError("One of these customers has already been merged/removed.", "already_merged");
      }

      if (session.role !== "owner_office") {
        const assignedRows = await tx
          .select({ id: lead.id })
          .from(lead)
          .where(and(inArray(lead.customerId, [primary.id, duplicate.id]), eq(lead.assignedUserId, session.userId)))
          .limit(1);
        if (assignedRows.length === 0) {
          throw new DedupeError("Only the owner or a sales user assigned to one of these leads can merge them.", "forbidden");
        }
      }

      const duplicateProperties = await tx.select({ id: property.id }).from(property).where(eq(property.customerId, duplicate.id));
      const duplicateLeads = await tx.select({ id: lead.id }).from(lead).where(eq(lead.customerId, duplicate.id));

      if (duplicateProperties.length > 0) {
        await tx.update(property).set({ customerId: primary.id }).where(eq(property.customerId, duplicate.id));
      }
      if (duplicateLeads.length > 0) {
        await tx.update(lead).set({ customerId: primary.id }).where(eq(lead.customerId, duplicate.id));
      }

      // CRITICAL 2 (code review fix round 1): "opted-out wins" — the
      // surviving PRIMARY row must end up opted out if EITHER side was,
      // never silently un-opt someone by merging with a non-opted-out
      // duplicate. Consent basis is downgraded to the WEAKER of the two
      // (see `weakerConsentBasis` above) — conservative, never inflated.
      const mergedSmsOptOut = primary.smsOptOut || duplicate.smsOptOut;
      const mergedConsentBasis = weakerConsentBasis(primary.smsConsentBasis, duplicate.smsConsentBasis);
      if (mergedSmsOptOut !== primary.smsOptOut || mergedConsentBasis !== primary.smsConsentBasis) {
        await tx.update(customer).set({ smsOptOut: mergedSmsOptOut, smsConsentBasis: mergedConsentBasis }).where(eq(customer.id, primary.id));
      }

      // Belt-and-suspenders registry sync: ensure the durable opt-out
      // registry (src/modules/crm/optout.ts) reflects EVERY phone number
      // that was actually opted out on either side of this merge, so a
      // FUTURE lead from either historical number is still blocked — never
      // relies solely on this merge's own in-memory OR above.
      for (const side of [primary, duplicate]) {
        if (side.smsOptOut) {
          const phoneFingerprint = normalizePhoneDigits(side.phone);
          if (phoneFingerprint) {
            await recordPhoneOptOut(tx, session.companyId, phoneFingerprint, "manual");
          }
        }
      }

      await tx.update(customer).set({ deletedAt: new Date() }).where(eq(customer.id, duplicate.id));

      // Polish audit M10: a row under the DUPLICATE's own id too — querying
      // the merged-away customer's id must return the record of its merge,
      // not silence.
      await writeAudit(tx, {
        companyId: session.companyId,
        entityType: "customer",
        entityId: duplicate.id,
        action: "merged_into",
        actorUserId: session.userId,
        previousValue: { snapshot: duplicate },
        newValue: { mergedInto: primary.id },
      });

      await writeAudit(tx, {
        companyId: session.companyId,
        entityType: "customer",
        entityId: primary.id,
        action: "merged",
        actorUserId: session.userId,
        previousValue: {
          duplicateCustomerId: duplicate.id,
          duplicateSnapshot: duplicate,
          repointedPropertyIds: duplicateProperties.map((p) => p.id),
          repointedLeadIds: duplicateLeads.map((l) => l.id),
        },
        newValue: { mergedFrom: duplicate.id, smsOptOut: mergedSmsOptOut, smsConsentBasis: mergedConsentBasis },
      });

      return {
        primaryCustomerId: primary.id,
        mergedCustomerId: duplicate.id,
        repointedPropertyCount: duplicateProperties.length,
        repointedLeadCount: duplicateLeads.length,
      };
    },
    db,
  );
}
