// SERVER-ONLY MODULE: writes to the database via withCompany. Under plain
// Vitest/Node the `server-only` specifier is aliased to an empty stub —
// see vitest.config.ts.
import "server-only";

import { eq } from "drizzle-orm";
import { z } from "zod";
import type { Database } from "@/db";
import { withCompany } from "@/db";
import {
  company,
  COMPANY_ASSIGNMENT_RULES,
  COMPANY_DEPOSIT_TYPES,
  COMPANY_SIGN_VERIFICATION_MODES,
  type CompanyAssignmentRule,
  type CompanyDepositType,
  type CompanySignVerificationMode,
} from "@/db/schema/company";
import { appUser } from "@/db/schema/user";
import type { Session } from "@/lib/auth";
import { writeAudit } from "@/modules/audit";
import { COUNTY_PATTERN, NAICS_PATTERN, US_STATE_CODES } from "@/modules/opportunity/service-area";

/**
 * Company settings module (T088, group-I-brief.md binding decision 4).
 * `owner_office`-only in practice — enforced at the ACTION layer
 * (`requireRole("owner_office")` in settings/company/actions.ts) and the
 * `/settings` layout boundary, the SAME two-layer pattern
 * settings/price-book already uses; this module itself does not re-check
 * role (matching `src/modules/pricebook/index.ts`'s convention — the domain
 * layer trusts the `Session` it is given was resolved by an authorized
 * caller).
 *
 * `terms_text` is the UPL guardrail's source column: `src/modules/proposal`'s
 * `createProposal` reads it directly (empty/whitespace-only = not
 * configured, blocking both creation and — via the immutable
 * `terms_snapshot` it copies — every downstream send).
 */

export interface CompanySettings {
  id: string;
  name: string;
  logoUrl: string | null;
  brandColor: string | null;
  termsText: string | null;
  depositType: CompanyDepositType | null;
  depositValue: number | null;
  taxRateBps: number | null;
  proposalExpiryDays: number;
  ackMessageTemplate: string | null;
  assignmentRule: CompanyAssignmentRule | null;
  /** Signature identity verification mode (polish audit C3): stub (0000, beta default) / otp_sms / otp_email. Written ONLY here (Settings > Company) and by scripts/provision-company.ts. */
  signVerificationMode: CompanySignVerificationMode;
  /** T061 (Settings > Messaging) — see src/db/schema/company.ts. */
  twilioNumber: string | null;
  quietHoursStart: string;
  quietHoursEnd: string;
  defaultAssigneeUserId: string | null;
  /**
   * T089a (FR-033d) — what this company bids and where, which is what public
   * opportunities are matched against. NULL means NOT CONFIGURED, and the
   * opportunities view says which of the two is missing rather than showing an
   * unexplained empty list.
   */
  serviceAreaStates: string[] | null;
  serviceAreaCounties: string[] | null;
  tradeClassificationCodes: string[] | null;
}

export async function getCompanySettings(session: Session, db?: Database): Promise<CompanySettings> {
  return withCompany(
    session.companyId,
    async (tx) => {
      const [row] = await tx.select().from(company).where(eq(company.id, session.companyId)).limit(1);
      if (!row) {
        throw new Error(`getCompanySettings: company ${session.companyId} not found`);
      }
      return {
        id: row.id,
        name: row.name,
        logoUrl: row.logoUrl,
        brandColor: row.brandColor,
        termsText: row.termsText,
        depositType: row.depositType,
        depositValue: row.depositValue,
        taxRateBps: row.taxRateBps,
        proposalExpiryDays: row.proposalExpiryDays,
        ackMessageTemplate: row.ackMessageTemplate,
        assignmentRule: row.assignmentRule,
        signVerificationMode: row.signVerificationMode,
        twilioNumber: row.twilioNumber,
        quietHoursStart: row.quietHoursStart,
        quietHoursEnd: row.quietHoursEnd,
        defaultAssigneeUserId: row.defaultAssigneeUserId,
        serviceAreaStates: row.serviceAreaStates,
        serviceAreaCounties: row.serviceAreaCounties,
        tradeClassificationCodes: row.tradeClassificationCodes,
      };
    },
    db,
  );
}

const HHMM_PATTERN = /^([01]\d|2[0-3]):[0-5]\d$/;
const hhmm = z.string().regex(HHMM_PATTERN, "must be HH:MM (24h)");

/**
 * E.164 (polish audit C1): the sender number is a cross-tenant routing key
 * (src/jobs/sms.ts routes inbound SMS by exact match on it), so free-text
 * is never acceptable here — enforced at the DOMAIN layer, not just the
 * settings form, so no caller can store a malformed value. Ownership
 * verification against the platform Twilio account happens in the action
 * layer (src/app/(office)/settings/messaging/actions.ts), where the
 * integration boundary lives; uniqueness across tenants is the database's
 * own `company_twilio_number_unique` index.
 */
export const E164_PATTERN = /^\+[1-9]\d{1,14}$/;

/**
 * `quietHoursStart`/`quietHoursEnd` store TRUE quiet hours (code review
 * fix round 1, IMPORTANT 5 — see src/db/schema/company.ts's docstring):
 * the BLOCKED window for non-transactional sends, not the allowed one.
 * `start > end` (e.g. the default 21:00-08:00) is a valid overnight wrap —
 * no cross-field ordering is enforced here.
 */

const updateCompanySettingsSchema = z.object({
  name: z.string().trim().min(1).optional(),
  logoUrl: z.string().trim().nullable().optional(),
  brandColor: z.string().trim().nullable().optional(),
  termsText: z.string().nullable().optional(),
  depositType: z.enum(COMPANY_DEPOSIT_TYPES).nullable().optional(),
  depositValue: z.number().int().min(0).nullable().optional(),
  taxRateBps: z.number().int().min(0).nullable().optional(),
  proposalExpiryDays: z.number().int().min(1).optional(),
  ackMessageTemplate: z.string().nullable().optional(),
  assignmentRule: z.enum(COMPANY_ASSIGNMENT_RULES).nullable().optional(),
  signVerificationMode: z.enum(COMPANY_SIGN_VERIFICATION_MODES).optional(),
  twilioNumber: z.string().trim().regex(E164_PATTERN, "must be an E.164 phone number (+15125550142)").nullable().optional(),
  quietHoursStart: hhmm.optional(),
  quietHoursEnd: hhmm.optional(),
  defaultAssigneeUserId: z.string().uuid().nullable().optional(),
  /**
   * T089a. Validated HERE and not only at the settings form, the same
   * reasoning `twilioNumber` above carries: these three lists are the only
   * thing standing between a contractor and a blank opportunities page, and a
   * state typed `TZ` stores cleanly, matches nothing, and explains nothing.
   *
   * An empty array is refused rather than silently treated as null, because
   * `company_service_area_states_check` refuses it at the database too and a
   * caller meaning "not configured" must say so with `null`.
   */
  serviceAreaStates: z
    .array(z.enum(US_STATE_CODES as unknown as [string, ...string[]]))
    .min(1)
    .nullable()
    .optional(),
  serviceAreaCounties: z.array(z.string().regex(COUNTY_PATTERN)).min(1).nullable().optional(),
  tradeClassificationCodes: z.array(z.string().regex(NAICS_PATTERN)).min(1).nullable().optional(),
});
export type UpdateCompanySettingsInput = z.input<typeof updateCompanySettingsSchema>;

/** Updates only the fields present in `patch` (omitted keys are left untouched — same "absent vs explicitly null" discipline as estimate/index.ts's `updateLine`). */
export async function updateCompanySettings(session: Session, patch: UpdateCompanySettingsInput, db?: Database): Promise<void> {
  const parsed = updateCompanySettingsSchema.parse(patch);

  await withCompany(
    session.companyId,
    async (tx) => {
      const [existing] = await tx.select().from(company).where(eq(company.id, session.companyId)).limit(1);
      if (!existing) {
        throw new Error(`updateCompanySettings: company ${session.companyId} not found`);
      }

      const changes: Partial<typeof company.$inferInsert> = {};
      if (parsed.name !== undefined) changes.name = parsed.name;
      if (parsed.logoUrl !== undefined) changes.logoUrl = parsed.logoUrl;
      if (parsed.brandColor !== undefined) changes.brandColor = parsed.brandColor;
      if (parsed.termsText !== undefined) changes.termsText = parsed.termsText;
      if (parsed.depositType !== undefined) changes.depositType = parsed.depositType;
      if (parsed.depositValue !== undefined) changes.depositValue = parsed.depositValue;
      if (parsed.taxRateBps !== undefined) changes.taxRateBps = parsed.taxRateBps;
      if (parsed.proposalExpiryDays !== undefined) changes.proposalExpiryDays = parsed.proposalExpiryDays;
      if (parsed.ackMessageTemplate !== undefined) changes.ackMessageTemplate = parsed.ackMessageTemplate;
      if (parsed.assignmentRule !== undefined) changes.assignmentRule = parsed.assignmentRule;
      if (parsed.signVerificationMode !== undefined) changes.signVerificationMode = parsed.signVerificationMode;
      if (parsed.twilioNumber !== undefined) changes.twilioNumber = parsed.twilioNumber;
      if (parsed.quietHoursStart !== undefined) changes.quietHoursStart = parsed.quietHoursStart;
      if (parsed.quietHoursEnd !== undefined) changes.quietHoursEnd = parsed.quietHoursEnd;
      if (parsed.serviceAreaStates !== undefined) changes.serviceAreaStates = parsed.serviceAreaStates;
      if (parsed.serviceAreaCounties !== undefined) changes.serviceAreaCounties = parsed.serviceAreaCounties;
      if (parsed.tradeClassificationCodes !== undefined) {
        changes.tradeClassificationCodes = parsed.tradeClassificationCodes;
      }
      if (parsed.defaultAssigneeUserId !== undefined) {
        if (parsed.defaultAssigneeUserId !== null) {
          // Bare-uuid column (src/db/schema/company.ts's docstring — no DB
          // FK to avoid an import cycle): validate membership here instead.
          const [candidate] = await tx.select({ id: appUser.id }).from(appUser).where(eq(appUser.id, parsed.defaultAssigneeUserId)).limit(1);
          if (!candidate) {
            throw new Error(`updateCompanySettings: defaultAssigneeUserId ${parsed.defaultAssigneeUserId} is not a member of this company`);
          }
        }
        changes.defaultAssigneeUserId = parsed.defaultAssigneeUserId;
      }

      if (Object.keys(changes).length === 0) {
        return;
      }

      await tx.update(company).set(changes).where(eq(company.id, session.companyId));

      await writeAudit(tx, {
        companyId: session.companyId,
        entityType: "company",
        entityId: session.companyId,
        action: "settings_updated",
        actorUserId: session.userId,
        previousValue: existing,
        newValue: changes,
      });
    },
    db,
  );
}
