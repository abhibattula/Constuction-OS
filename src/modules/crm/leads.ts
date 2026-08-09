// SERVER-ONLY MODULE: writes to the database via withCompany. Under plain
// Vitest/Node the `server-only` specifier is aliased to an empty stub —
// see vitest.config.ts.
import "server-only";

import { and, asc, desc, eq, gte, isNull, sql } from "drizzle-orm";
import { z } from "zod";
import type { Database, DatabaseTransaction } from "@/db";
import { withCompany } from "@/db";
import { auditLog } from "@/db/schema/audit";
import { CUSTOMER_SMS_CONSENT_BASES, customer, type CustomerSmsConsentBasis } from "@/db/schema/customer";
import { LEAD_SOURCES, LEAD_STAGES, lead, type LeadSource, type LeadStage } from "@/db/schema/lead";
import { conversation, message, type MessageDirection, type MessageStatus } from "@/db/schema/messaging";
import { property } from "@/db/schema/property";
import { appUser } from "@/db/schema/user";
import { scopedToAssignments, type Session } from "@/lib/auth";
import { writeAudit } from "@/modules/audit";
import { computeDedupeFingerprint } from "./dedupe";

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
    readonly code: "not_found" | "rate_limited",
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
  phone: z.string().trim().min(7).nullish(),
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

      const [customerRow] = await tx
        .insert(customer)
        .values({
          companyId,
          primaryName: parsed.customer.primaryName,
          secondaryName: parsed.customer.secondaryName ?? null,
          email: parsed.customer.email ?? null,
          phone: parsed.customer.phone ?? null,
          notes: parsed.notes ?? null,
          smsConsentBasis: parsed.customer.smsConsentBasis,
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

      const [leadRow] = await tx
        .insert(lead)
        .values({ companyId, customerId, propertyId, source: parsed.source, stage: "new" })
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
export async function assertFormNotRateLimited(companyId: string, clientIp: string, db?: Database): Promise<void> {
  const windowStart = new Date(Date.now() - FORM_RATE_LIMIT_WINDOW_MS);
  const count = await withCompany(
    companyId,
    (tx) =>
      tx
        .select({ id: auditLog.id })
        .from(auditLog)
        .where(
          and(
            eq(auditLog.entityType, "lead"),
            eq(auditLog.action, "created"),
            gte(auditLog.at, windowStart),
            sql`${auditLog.newValue}->>'clientIp' = ${clientIp}`,
          ),
        ),
    db,
  );
  if (count.length >= FORM_RATE_LIMIT_MAX_PER_HOUR) {
    throw new LeadDomainError("Too many submissions from this address — try again later.", "rate_limited");
  }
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

/** Same "owner sees all, sales sees only their own" rule as every other domain module — lead has no `created_by` column (data-model.md), so this reduces to assignment-only, same as `scopedToAssignments(session, lead)` degrades to for list queries. */
export function isLeadAccessible(session: Session, leadRow: { assignedUserId: string | null }): boolean {
  return session.role === "owner_office" || leadRow.assignedUserId === session.userId;
}

export async function requireLead(tx: DatabaseTransaction, session: Session, leadId: string): Promise<typeof lead.$inferSelect> {
  const [row] = await tx.select().from(lead).where(and(eq(lead.id, leadId), isNull(lead.deletedAt))).limit(1);
  if (!row || !isLeadAccessible(session, row)) {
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

export interface LeadDetail {
  id: string;
  stage: LeadStage;
  source: LeadSource;
  createdAt: Date;
  assignedUserId: string | null;
  assignedUserName: string | null;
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
      if (!row || !isLeadAccessible(session, { assignedUserId: row.assignedUserId })) {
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
      const row = await requireLead(tx, session, leadId);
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
      return tx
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
        .orderBy(asc(message.createdAt));
    },
    db,
  );
}

export { LEAD_SOURCES, LEAD_STAGES };
export type { LeadSource, LeadStage };
