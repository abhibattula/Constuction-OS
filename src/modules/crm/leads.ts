// SERVER-ONLY MODULE: writes to the database via withCompany. Under plain
// Vitest/Node the `server-only` specifier is aliased to an empty stub —
// see vitest.config.ts.
import "server-only";

import { and, desc, eq, gte, isNull, sql } from "drizzle-orm";
import { z } from "zod";
import type { Database, DatabaseTransaction } from "@/db";
import { withCompany } from "@/db";
import { auditLog } from "@/db/schema/audit";
import { CUSTOMER_SMS_CONSENT_BASES, customer, type CustomerSmsConsentBasis } from "@/db/schema/customer";
import { LEAD_SOURCES, LEAD_STAGES, lead, type LeadSource, type LeadStage } from "@/db/schema/lead";
import { conversation, message, type MessageDirection, type MessageStatus } from "@/db/schema/messaging";
import { property } from "@/db/schema/property";
import { appUser } from "@/db/schema/user";
import { scopedToAssignments, seesWholeCompany, type Session } from "@/lib/auth";
import { writeAudit } from "@/modules/audit";
import { computeDedupeFingerprint, isCheckablePhone, normalizePhoneDigits, UNCHECKABLE_PHONE_MESSAGE } from "./dedupe";
import { isPhoneOptedOut } from "./optout";

/**
 * CRM lead domain module (T058/T059/T062, group-M-brief.md binding
 * decision 1): `createLead` (public-form / manual / inbound-sms contexts —
 * takes a bare `companyId`, NOT a `Session`, so the public form path can
 * call it under the "system context scoped to the company resolved from
 * the slug" pattern share.ts/share-actions.ts already sanction), the
 * pipeline board's read/write surface, and `autoAdvanceLeadStage` (reused
 * by src/modules/proposal/send.ts and src/modules/contract/sign.ts —
 * data-model.md: "auto-advances where the system knows: proposal send,
 * signature, deposit -> won"; the deposit->won leg already lives inline in
 * src/jobs/payments.ts and is left as-is).
 *
 * `createLead` deliberately NEVER reuses an existing customer/property row
 * (binding decision 2: "dedupe-suggest, never silent-merge") — every call
 * inserts a fresh customer + property, and the dedupe PIPELINE STEP
 * (src/jobs/lead-created.ts, not this function) flags `lead.dedupe_
 * suspected` from a live fingerprint match for a human to review via T064's
 * merge flow. `createLead` also never enqueues `lead/created` itself —
 * matching src/modules/estimate/index.ts's `requestAiDraft` convention
 * ("this module stays decoupled from src/jobs/*"): callers enqueue via
 * src/jobs/lead-created.ts's `enqueueLeadCreated` after this resolves.
 */

export class LeadDomainError extends Error {
  constructor(
    message: string,
    readonly code: "not_found" | "rate_limited" | "invalid",
  ) {
    super(message);
    this.name = "LeadDomainError";
  }
}

// --- create ---------------------------------------------------------------------------

const createLeadCustomerSchema = z.object({
  primaryName: z.string().trim().min(1),
  secondaryName: z.string().trim().min(1).nullish(),
  email: z.string().trim().email().nullish(),
  // `min(7)` counts CHARACTERS, not digits — `"12-34-5"` used to pass here,
  // normalize to null, and walk straight past the opt-out registry check
  // below. See `isCheckablePhone`.
  phone: z.string().trim().min(7).refine(isCheckablePhone, UNCHECKABLE_PHONE_MESSAGE).nullish(),
  smsConsentBasis: z.enum(CUSTOMER_SMS_CONSENT_BASES),
});

const createLeadPropertySchema = z.object({
  addressLine1: z.string().trim().min(1),
  addressLine2: z.string().trim().min(1).nullish(),
  city: z.string().trim().min(1),
  state: z.string().trim().min(1),
  zip: z.string().trim().min(1),
});

const createLeadInputSchema = z.object({
  source: z.enum(LEAD_SOURCES),
  customer: createLeadCustomerSchema,
  property: createLeadPropertySchema,
  notes: z.string().trim().min(1).nullish(),
});
export type CreateLeadInput = z.input<typeof createLeadInputSchema>;

export interface CreateLeadOptions {
  /** Omit/null for system-initiated leads (public form, inbound SMS) — no human actor. */
  actorUserId?: string | null;
  /** Recorded on the `created` audit row for the form route's rate limiter (see `assertFormNotRateLimited`). */
  clientIp?: string | null;
}

export interface CreateLeadResult {
  leadId: string;
  customerId: string;
  propertyId: string;
}

/** New customer + new property + new lead (`stage: "new"`), always. Audited; returns the three new ids. */
export async function createLead(
  companyId: string,
  input: CreateLeadInput,
  options: CreateLeadOptions = {},
  db?: Database,
): Promise<CreateLeadResult> {
  const parsed = createLeadInputSchema.parse(input);

  return withCompany(
    companyId,
    async (tx) => {
      const fingerprint = computeDedupeFingerprint({ phone: parsed.customer.phone, email: parsed.customer.email });

      // CRITICAL 2 (code review fix round 1): "STOP always wins" must hold
      // even for a BRAND-NEW customer row — createLead never reuses an
      // existing customer (never silent-merge), so a fresh row's own
      // `sms_opt_out` always starts `false` regardless of history. Consult
      // the durable, phone-keyed registry HERE, at creation time, and
      // mirror a registered opt-out onto this new row immediately:
      // consent basis forced to "none" (opted-out wins over whatever basis
      // was submitted) and `sms_opt_out` set true. This is what makes "STOP
      // -> later fresh lead, same number -> no ack" hold — the ack-branch
      // gate in src/jobs/lead-created.ts reads exactly these two fields.
      const phoneFingerprint = normalizePhoneDigits(parsed.customer.phone);
      const registryOptedOut = phoneFingerprint ? await isPhoneOptedOut(tx, companyId, phoneFingerprint) : false;

      const [customerRow] = await tx
        .insert(customer)
        .values({
          companyId,
          primaryName: parsed.customer.primaryName,
          secondaryName: parsed.customer.secondaryName ?? null,
          email: parsed.customer.email ?? null,
          phone: parsed.customer.phone ?? null,
          notes: parsed.notes ?? null,
          smsConsentBasis: registryOptedOut ? "none" : parsed.customer.smsConsentBasis,
          smsOptOut: registryOptedOut,
          dedupeFingerprint: fingerprint,
        })
        .returning({ id: customer.id });
      const customerId = customerRow!.id;

      const [propertyRow] = await tx
        .insert(property)
        .values({
          companyId,
          customerId,
          addressLine1: parsed.property.addressLine1,
          addressLine2: parsed.property.addressLine2 ?? null,
          city: parsed.property.city,
          state: parsed.property.state,
          zip: parsed.property.zip,
        })
        .returning({ id: property.id });
      const propertyId = propertyRow!.id;

      // Polish audit I5: the customer + property rows (INCLUDING the TCPA
      // consent basis captured at this moment — the entire legal basis for
      // every outbound SMS this number will ever receive) get their own
      // audit rows, mirroring applyCustomerImportRow's shape exactly so
      // both creation paths produce the same audit trail.
      await writeAudit(tx, {
        companyId,
        entityType: "customer",
        entityId: customerId,
        action: "created",
        actorUserId: options.actorUserId ?? null,
        newValue: {
          primaryName: parsed.customer.primaryName,
          email: parsed.customer.email ?? null,
          phone: parsed.customer.phone ?? null,
          smsConsentBasis: registryOptedOut ? "none" : parsed.customer.smsConsentBasis,
          smsOptOut: registryOptedOut,
          registryOptedOut,
          source: parsed.source,
          clientIp: options.clientIp ?? null,
        },
      });
      await writeAudit(tx, {
        companyId,
        entityType: "property",
        entityId: propertyId,
        action: "created",
        actorUserId: options.actorUserId ?? null,
        newValue: {
          customerId,
          addressLine1: parsed.property.addressLine1,
          city: parsed.property.city,
          state: parsed.property.state,
          zip: parsed.property.zip,
        },
      });

      const [leadRow] = await tx
        .insert(lead)
        .values({ companyId, customerId, propertyId, source: parsed.source, stage: "new", createdBy: options.actorUserId ?? null })
        .returning({ id: lead.id });
      const leadId = leadRow!.id;

      await writeAudit(tx, {
        companyId,
        entityType: "lead",
        entityId: leadId,
        action: "created",
        actorUserId: options.actorUserId ?? null,
        newValue: {
          source: parsed.source,
          customerId,
          propertyId,
          clientIp: options.clientIp ?? null,
          // M4: the secondary form-rate-limiter key (see
          // `assertFormNotRateLimited`) — an IP-rotating attacker still
          // trips the per-contact cap.
          dedupeFingerprint: fingerprint,
        },
      });

      return { leadId, customerId, propertyId };
    },
    db,
  );
}

// --- public-form rate limit (T058) -----------------------------------------------------

const FORM_RATE_LIMIT_MAX_PER_HOUR = 5;
const FORM_RATE_LIMIT_WINDOW_MS = 60 * 60 * 1000;

/**
 * DB-count-based rate limit (group-M-brief.md binding decision 2: "reuse/
 * adapt the limiter pattern; DB-count acceptable"), keyed on (company,
 * client IP) — same shape as src/modules/proposal/share-actions.ts's
 * `assertNotRateLimited`, but counting this company's own `lead created`
 * audit rows carrying a matching `clientIp` in `new_value` (no new table)
 * instead of `proposal_event` rows. Call BEFORE `createLead` from the form
 * route.
 */
export interface FormRateLimitOptions {
  /** Optional secondary key (polish audit M4): the submitted contact's dedupe fingerprint — caps per-CONTACT submissions so an IP-rotating attacker cannot SMS-bomb one number with ack texts. */
  contactFingerprint?: string | null;
}

export async function assertFormNotRateLimited(
  companyId: string,
  clientIp: string,
  // Options object (fix round 1, review finding 12): a positional
  // string-ish param directly before `db` was a silent-miscall footgun.
  options: FormRateLimitOptions = {},
  db?: Database,
): Promise<void> {
  const contactFingerprint = options.contactFingerprint ?? null;
  const windowStart = new Date(Date.now() - FORM_RATE_LIMIT_WINDOW_MS);
  await withCompany(
    companyId,
    async (tx) => {
      const byIp = await tx
        .select({ id: auditLog.id })
        .from(auditLog)
        .where(
          and(
            eq(auditLog.entityType, "lead"),
            eq(auditLog.action, "created"),
            gte(auditLog.at, windowStart),
            sql`${auditLog.newValue}->>'clientIp' = ${clientIp}`,
          ),
        );
      if (byIp.length >= FORM_RATE_LIMIT_MAX_PER_HOUR) {
        throw new LeadDomainError("Too many submissions from this address — try again later.", "rate_limited");
      }

      if (contactFingerprint) {
        const byContact = await tx
          .select({ id: auditLog.id })
          .from(auditLog)
          .where(
            and(
              eq(auditLog.entityType, "lead"),
              eq(auditLog.action, "created"),
              gte(auditLog.at, windowStart),
              sql`${auditLog.newValue}->>'dedupeFingerprint' = ${contactFingerprint}`,
            ),
          );
        if (byContact.length >= FORM_RATE_LIMIT_MAX_PER_HOUR) {
          throw new LeadDomainError("Too many submissions for this contact — try again later.", "rate_limited");
        }
      }
    },
    db,
  );
}

// --- auto-advance (data-model.md: "auto-advances ... proposal send, signature, deposit -> won") ---

const LEAD_STAGE_ORDER: Record<LeadStage, number> = Object.fromEntries(LEAD_STAGES.map((stage, i) => [stage, i])) as Record<
  LeadStage,
  number
>;

/**
 * Auto-advance `leadId` to `targetStage`, but ONLY forward, and NEVER out of
 * a terminal stage (`won`/`lost` are left completely alone — a human already
 * closed this deal one way or the other). Called from
 * src/modules/proposal/send.ts (`approveAndSend` -> `"proposal_sent"`) and
 * src/modules/contract/sign.ts (`finalizeSignature`'s signed branch ->
 * `"negotiation"`, the last non-terminal stage — deposit -> `"won"` is
 * src/jobs/payments.ts's own existing inline transition, left as-is).
 * Idempotent/no-op when the lead is already at or past `targetStage`.
 * Audited exactly like the deposit->won transition (`action:
 * "stage_auto_advanced"`) for one consistent audit-log shape across all
 * three auto-advance triggers. Returns `true` only when it actually moved
 * the stage.
 */
export async function autoAdvanceLeadStage(tx: DatabaseTransaction, companyId: string, leadId: string, targetStage: LeadStage): Promise<boolean> {
  const [row] = await tx.select({ stage: lead.stage }).from(lead).where(eq(lead.id, leadId)).limit(1);
  if (!row) return false;
  if (row.stage === "won" || row.stage === "lost") return false;
  if (LEAD_STAGE_ORDER[row.stage] >= LEAD_STAGE_ORDER[targetStage]) return false;

  const updated = await tx
    .update(lead)
    .set({ stage: targetStage })
    .where(and(eq(lead.id, leadId), eq(lead.stage, row.stage)))
    .returning({ id: lead.id });
  if (updated.length === 0) return false;

  await writeAudit(tx, {
    companyId,
    entityType: "lead",
    entityId: leadId,
    action: "stage_auto_advanced",
    previousValue: { stage: row.stage },
    newValue: { stage: targetStage },
  });
  return true;
}

// --- access + reads (T062 board, T063 messages, T064 merge) ----------------------------

/**
 * The same "sees the whole company vs sees only their own" rule as every
 * domain module — `assigned_user_id` OR `created_by` (code review fix
 * round 1, IMPORTANT 6: without `created_by`, a sales rep who manually
 * created a lead lost access to it the moment round-robin assignment
 * handed it to a colleague). `scopedToAssignments(session, lead)` (used by
 * `listLeads`) picks up the same OR automatically now that `lead` carries
 * both columns — this function is the per-id equivalent for
 * `requireLead`/`getLeadDetail`.
 */
/**
 * READ access. `seesWholeCompany` RATHER THAN a bare `owner_office`
 * comparison (T068): `listLeads` above scopes with `scopedToAssignments`,
 * which asks the same predicate, so leaving this one spelled out by hand when
 * the `estimator` role arrived would have given a board that lists every lead
 * in the company and a detail page that refuses each of them. `sales` is
 * unchanged either way (FR-029h).
 */
export function isLeadAccessible(session: Session, leadRow: { assignedUserId: string | null; createdBy: string | null }): boolean {
  return seesWholeCompany(session.role) || leadRow.assignedUserId === session.userId || leadRow.createdBy === session.userId;
}

/**
 * WRITE access, and it is DELIBERATELY NARROWER THAN THE READ.
 *
 * `isLeadAccessible` is a visibility predicate and widening it to
 * `seesWholeCompany` was right for the board. But it was also the gate inside
 * `requireLead`, which `updateLeadStage` and `recordVerbalConsent` both pass
 * through — so the same widening quietly handed an estimator the power to move
 * any lead's stage and, far worse, to ATTEST VERBAL SMS CONSENT for any
 * contact in the company (G1 review, M7).
 *
 * That is not a convenience question. `recordVerbalConsent` writes the row a
 * TCPA complaint would be answered with, and the constitution's legal
 * guardrails name TCPA/A2P 10DLC compliance as a release blocker.
 * data-model.md section 8's capability table grants an estimator estimates and
 * bid packages and is SILENT on leads, so the permission was inherited from a
 * predicate rather than chosen — and a permission nobody chose is not a
 * permission this product hands to a compliance attestation.
 *
 * So mutations keep the rule they had before the estimator role existed:
 * owner/office, or the person the lead is assigned to, or the person who
 * created it. `sales` is untouched in both directions (FR-029h), and an
 * estimator who genuinely owns a lead — assigned or creator — can still work
 * it.
 */
export function isLeadMutable(session: Session, leadRow: { assignedUserId: string | null; createdBy: string | null }): boolean {
  return (
    session.role === "owner_office" ||
    leadRow.assignedUserId === session.userId ||
    leadRow.createdBy === session.userId
  );
}

export interface RequireLeadOptions {
  /** `read` (default) uses `isLeadAccessible`; `mutate` uses the narrower `isLeadMutable`. */
  access?: "read" | "mutate";
}

export async function requireLead(
  tx: DatabaseTransaction,
  session: Session,
  leadId: string,
  options: RequireLeadOptions = {},
): Promise<typeof lead.$inferSelect> {
  const [row] = await tx.select().from(lead).where(and(eq(lead.id, leadId), isNull(lead.deletedAt))).limit(1);
  const permitted = row && (options.access === "mutate" ? isLeadMutable(session, row) : isLeadAccessible(session, row));
  if (!permitted) {
    throw new LeadDomainError(`Lead ${leadId} not found`, "not_found");
  }
  return row;
}

export interface LeadListItem {
  id: string;
  stage: LeadStage;
  source: LeadSource;
  createdAt: Date;
  assignedUserId: string | null;
  assignedUserName: string | null;
  customerName: string;
  propertyAddressLine1: string;
  propertyCity: string;
  propertyState: string;
  ackSentAt: Date | null;
  needsFirstTouchAt: Date | null;
  dedupeSuspected: boolean;
}

/** Pipeline board list (T062): company-scoped, FR-021-scoped (sales sees only assigned leads), newest first. */
export async function listLeads(session: Session, db?: Database): Promise<LeadListItem[]> {
  return withCompany(
    session.companyId,
    (tx) =>
      tx
        .select({
          id: lead.id,
          stage: lead.stage,
          source: lead.source,
          createdAt: lead.createdAt,
          assignedUserId: lead.assignedUserId,
          assignedUserName: appUser.name,
          customerName: customer.primaryName,
          propertyAddressLine1: property.addressLine1,
          propertyCity: property.city,
          propertyState: property.state,
          ackSentAt: lead.ackSentAt,
          needsFirstTouchAt: lead.needsFirstTouchAt,
          dedupeSuspected: lead.dedupeSuspected,
        })
        .from(lead)
        .innerJoin(customer, eq(customer.id, lead.customerId))
        .innerJoin(property, eq(property.id, lead.propertyId))
        .leftJoin(appUser, eq(appUser.id, lead.assignedUserId))
        .where(and(isNull(lead.deletedAt), scopedToAssignments(session, lead)))
        .orderBy(desc(lead.createdAt)),
    db,
  );
}

/** One board column: the newest `limit` leads in a stage, plus the honest total so the column header/"show more" affordance never lies. */
export interface LeadsBoardColumn {
  stage: LeadStage;
  leads: LeadListItem[];
  totalCount: number;
  hasMore: boolean;
}

export const LEADS_BOARD_DEFAULT_PER_STAGE = 50;

/**
 * Paginated pipeline board (polish audit C7): the stage filter and LIMIT
 * are pushed into the QUERY — previously `listLeads` fetched every lead
 * with no LIMIT and the page bucketed them in JS, so a 2k-lead tenant
 * shipped ~2000 server-action forms in one RSC payload. One `withCompany`
 * transaction runs a small indexed query per stage
 * (`lead_company_stage_created_idx`) plus one grouped count for the column
 * badges; per-stage `limit` overrides come from the page's "show more"
 * affordance. FR-021 scoping (`scopedToAssignments`) applies identically
 * to both the rows and the counts.
 */
export async function listLeadsBoard(
  session: Session,
  stageLimits: Partial<Record<LeadStage, number>> = {},
  db?: Database,
): Promise<LeadsBoardColumn[]> {
  return withCompany(
    session.companyId,
    async (tx) => {
      const countRows = await tx
        .select({ stage: lead.stage, count: sql<number>`count(*)::int` })
        .from(lead)
        .where(and(isNull(lead.deletedAt), scopedToAssignments(session, lead)))
        .groupBy(lead.stage);
      const countByStage = new Map(countRows.map((r) => [r.stage, r.count]));

      const columns: LeadsBoardColumn[] = [];
      for (const stage of LEAD_STAGES) {
        const limit = Math.max(1, Math.min(stageLimits[stage] ?? LEADS_BOARD_DEFAULT_PER_STAGE, 500));
        const totalCount = countByStage.get(stage) ?? 0;
        const leads =
          totalCount === 0
            ? []
            : await tx
                .select({
                  id: lead.id,
                  stage: lead.stage,
                  source: lead.source,
                  createdAt: lead.createdAt,
                  assignedUserId: lead.assignedUserId,
                  assignedUserName: appUser.name,
                  customerName: customer.primaryName,
                  propertyAddressLine1: property.addressLine1,
                  propertyCity: property.city,
                  propertyState: property.state,
                  ackSentAt: lead.ackSentAt,
                  needsFirstTouchAt: lead.needsFirstTouchAt,
                  dedupeSuspected: lead.dedupeSuspected,
                })
                .from(lead)
                .innerJoin(customer, eq(customer.id, lead.customerId))
                .innerJoin(property, eq(property.id, lead.propertyId))
                .leftJoin(appUser, eq(appUser.id, lead.assignedUserId))
                .where(and(isNull(lead.deletedAt), eq(lead.stage, stage), scopedToAssignments(session, lead)))
                .orderBy(desc(lead.createdAt))
                .limit(limit);
        columns.push({ stage, leads, totalCount, hasMore: totalCount > leads.length });
      }
      return columns;
    },
    db,
  );
}

export interface LeadDetail {
  id: string;
  stage: LeadStage;
  source: LeadSource;
  createdAt: Date;
  assignedUserId: string | null;
  assignedUserName: string | null;
  createdBy: string | null;
  valueEstimateCents: number | null;
  lostReason: string | null;
  ackSentAt: Date | null;
  needsFirstTouchAt: Date | null;
  dedupeSuspected: boolean;
  customerId: string;
  customerName: string;
  customerPhone: string | null;
  customerEmail: string | null;
  customerSmsOptOut: boolean;
  customerSmsConsentBasis: CustomerSmsConsentBasis | null;
  propertyId: string;
  propertyAddressLine1: string;
  propertyAddressLine2: string | null;
  propertyCity: string;
  propertyState: string;
  propertyZip: string;
}

/** Lead detail page's single read (T062). `null` (never throws) for a nonexistent id OR one this session can't see — same indistinguishable shape every other domain module's per-id read uses. */
export async function getLeadDetail(session: Session, leadId: string, db?: Database): Promise<LeadDetail | null> {
  return withCompany(
    session.companyId,
    async (tx) => {
      const [row] = await tx
        .select({
          id: lead.id,
          stage: lead.stage,
          source: lead.source,
          createdAt: lead.createdAt,
          assignedUserId: lead.assignedUserId,
          assignedUserName: appUser.name,
          createdBy: lead.createdBy,
          valueEstimateCents: lead.valueEstimateCents,
          lostReason: lead.lostReason,
          ackSentAt: lead.ackSentAt,
          needsFirstTouchAt: lead.needsFirstTouchAt,
          dedupeSuspected: lead.dedupeSuspected,
          customerId: customer.id,
          customerName: customer.primaryName,
          customerPhone: customer.phone,
          customerEmail: customer.email,
          customerSmsOptOut: customer.smsOptOut,
          customerSmsConsentBasis: customer.smsConsentBasis,
          propertyId: property.id,
          propertyAddressLine1: property.addressLine1,
          propertyAddressLine2: property.addressLine2,
          propertyCity: property.city,
          propertyState: property.state,
          propertyZip: property.zip,
        })
        .from(lead)
        .innerJoin(customer, eq(customer.id, lead.customerId))
        .innerJoin(property, eq(property.id, lead.propertyId))
        .leftJoin(appUser, eq(appUser.id, lead.assignedUserId))
        .where(and(eq(lead.id, leadId), isNull(lead.deletedAt)))
        .limit(1);
      if (!row || !isLeadAccessible(session, { assignedUserId: row.assignedUserId, createdBy: row.createdBy })) {
        return null;
      }
      return row;
    },
    db,
  );
}

/**
 * Manual stage move (T062: "manual stage move (select/dropdown per card —
 * no drag dependency)"). Unlike `autoAdvanceLeadStage`, a MANUAL move is
 * allowed forward OR backward (data-model.md) and MAY re-open a terminal
 * lead (moving off `won`/`lost` back into the active pipeline is a
 * legitimate human correction). `lostReason` is recorded only when moving
 * INTO `lost`; left untouched otherwise (never cleared on a later move —
 * it's a historical note, not a live field).
 */
export async function updateLeadStage(session: Session, leadId: string, targetStage: LeadStage, lostReason?: string | null, db?: Database): Promise<void> {
  await withCompany(
    session.companyId,
    async (tx) => {
      const row = await requireLead(tx, session, leadId, { access: "mutate" });
      if (row.stage === targetStage) return;

      const changes: Partial<typeof lead.$inferInsert> = { stage: targetStage };
      if (targetStage === "lost" && lostReason?.trim()) {
        changes.lostReason = lostReason.trim();
      }

      await tx.update(lead).set(changes).where(eq(lead.id, leadId));

      await writeAudit(tx, {
        companyId: session.companyId,
        entityType: "lead",
        entityId: leadId,
        action: "stage_manually_moved",
        actorUserId: session.userId,
        previousValue: { stage: row.stage },
        newValue: { stage: targetStage, lostReason: changes.lostReason ?? null },
      });
    },
    db,
  );
}

/**
 * Consent-capture attestation (code review fix round 1, IMPORTANT 8):
 * an SMS-origin lead (inbound text from an unknown number) is created with
 * `sms_consent_basis: "none"` — an inbound text is NOT marketing consent
 * (FR-003) — which permanently blocks `sendOutboundMessage`'s consent gate
 * unless a human records a REAL consent basis obtained some other way
 * (e.g. a follow-up phone call). This is that recording action: staff must
 * explicitly attest (`attested: true` — a ticked checkbox, never inferred),
 * mirroring the manual-lead-creation form's verbal-consent checkbox
 * (src/app/(office)/leads/new/actions.ts). Refuses when the contact is
 * opted out (`customer.sms_opt_out`) — STOP always wins; re-subscription
 * after an explicit opt-out needs fresh, unambiguous consent language this
 * simple attestation does not provide (out of scope here — see
 * docs/ops/10dlc.md's re-subscription note). Audited.
 */
export async function recordVerbalConsent(session: Session, leadId: string, attested: boolean, db?: Database): Promise<void> {
  if (!attested) {
    throw new LeadDomainError("Consent was not attested — nothing recorded.", "invalid");
  }

  await withCompany(
    session.companyId,
    async (tx) => {
      const row = await requireLead(tx, session, leadId, { access: "mutate" });
      const [customerRow] = await tx.select().from(customer).where(eq(customer.id, row.customerId)).limit(1);
      if (!customerRow) {
        throw new LeadDomainError(`Lead ${leadId} has no customer record`, "not_found");
      }
      if (customerRow.smsOptOut) {
        throw new LeadDomainError("This contact has opted out of SMS — consent cannot be recorded over an opt-out.", "invalid");
      }
      // The per-row flag above is a MIRROR of the durable registry, and a
      // mirror can be missing: `createLead` never reuses a customer row, so a
      // number that texted STOP before this lead existed gets a fresh row
      // with `sms_opt_out = false` unless the registry was consulted — which
      // it now is at creation time, but rows written by other paths (import)
      // never were. `queueOutboundMessageTx` re-checks the registry at send
      // time, so nothing was ever actually TEXTED over a STOP; what could be
      // written was the attestation itself — an audit row saying a human
      // swore this opted-out number consented. That is the row a TCPA
      // complaint would be answered with, so it is the row that must not
      // exist.
      const phoneFingerprint = normalizePhoneDigits(customerRow.phone);
      if (customerRow.phone && !phoneFingerprint) {
        throw new LeadDomainError(
          "This contact's phone number cannot be checked against the opt-out list — correct the number before recording consent.",
          "invalid",
        );
      }
      if (phoneFingerprint && (await isPhoneOptedOut(tx, session.companyId, phoneFingerprint))) {
        throw new LeadDomainError("This contact has opted out of SMS — consent cannot be recorded over an opt-out.", "invalid");
      }

      await tx.update(customer).set({ smsConsentBasis: "verbal" }).where(eq(customer.id, customerRow.id));

      await writeAudit(tx, {
        companyId: session.companyId,
        entityType: "customer",
        entityId: customerRow.id,
        action: "sms_consent_recorded",
        actorUserId: session.userId,
        previousValue: { smsConsentBasis: customerRow.smsConsentBasis },
        newValue: { smsConsentBasis: "verbal", attestedBy: session.userId, leadId },
      });
    },
    db,
  );
}

// --- messages (T063) --------------------------------------------------------------------

export interface ConversationMessageItem {
  id: string;
  direction: MessageDirection;
  channel: string;
  body: string | null;
  mediaUrls: string[] | null;
  status: MessageStatus;
  errorCode: string | null;
  createdAt: Date;
}

/** Thread for the lead detail page's messages section (T063). `[]` (never throws) for an inaccessible/nonexistent lead OR one with no conversation yet — same "quietly nothing" shape every other per-id read in this codebase uses. */
export async function listConversationMessages(session: Session, leadId: string, db?: Database): Promise<ConversationMessageItem[]> {
  return withCompany(
    session.companyId,
    async (tx) => {
      try {
        await requireLead(tx, session, leadId);
      } catch (err) {
        if (err instanceof LeadDomainError) return [];
        throw err;
      }
      const [conv] = await tx.select({ id: conversation.id }).from(conversation).where(eq(conversation.leadId, leadId)).limit(1);
      if (!conv) return [];
      // Polish audit M1: fetch the NEWEST 200 (indexed, bounded) and
      // reverse in JS so the UI still renders oldest-first — an SMS thread
      // grows without bound and the page only ever needs the recent tail.
      const newest = await tx
        .select({
          id: message.id,
          direction: message.direction,
          channel: message.channel,
          body: message.body,
          mediaUrls: message.mediaUrls,
          status: message.status,
          errorCode: message.errorCode,
          createdAt: message.createdAt,
        })
        .from(message)
        .where(eq(message.conversationId, conv.id))
        .orderBy(desc(message.createdAt))
        .limit(200);
      return newest.reverse();
    },
    db,
  );
}

export { LEAD_SOURCES, LEAD_STAGES };
export type { LeadSource, LeadStage };
