"use server";

import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import { z } from "zod";
import { AuthError, requireRole } from "@/lib/auth";
import { captureError } from "@/lib/observability";
import { hasTwilioRestCredentials, listIncomingPhoneNumbers } from "@/integrations/twilio";
import { E164_PATTERN, updateCompanySettings } from "@/modules/company";

const PATH = "/settings/messaging";

async function requireOwnerOrRedirect() {
  try {
    return await requireRole("owner_office");
  } catch (error) {
    if (error instanceof AuthError) {
      redirect(error.reason === "unauthenticated" ? "/sign-in" : "/");
    }
    throw error;
  }
}

const HHMM_PATTERN = /^([01]\d|2[0-3]):[0-5]\d$/;

/**
 * `quietHoursStart`/`quietHoursEnd` store TRUE quiet hours — the window
 * during which non-transactional sends are BLOCKED (code review fix round
 * 1, IMPORTANT 5; see src/db/schema/company.ts's `quietHoursStart`
 * docstring for the full rationale). No cross-field ordering constraint is
 * enforced here on purpose: `start > end` is a VALID overnight-wrap window
 * (the default, 21:00-08:00) — `src/jobs/sms.ts`'s `isWithinQuietHours`
 * handles the wrap; only `start === end` degenerates to "never quiet,"
 * which is an accepted, harmless configuration (not rejected).
 */
const messagingFormSchema = z.object({
  ackMessageTemplate: z.string().optional(),
  twilioNumber: z.string().optional(),
  quietHoursStart: z.string().regex(HHMM_PATTERN),
  quietHoursEnd: z.string().regex(HHMM_PATTERN),
  defaultAssigneeUserId: z.string().optional(),
});

/** Postgres unique-violation (23505) against `company_twilio_number_unique` specifically — the signature of a second tenant trying to claim an already-claimed sender number (polish audit C1). Same error-shape handling as src/modules/proposal/index.ts's `isLiveProposalUniqueViolation`. */
function isTwilioNumberUniqueViolation(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  const direct = error as { code?: unknown; constraint?: unknown };
  const cause = error.cause instanceof Error ? (error.cause as { code?: unknown; constraint?: unknown }) : undefined;
  const isUniqueViolation = direct.code === "23505" || cause?.code === "23505";
  if (!isUniqueViolation) return false;
  const constraint = direct.constraint ?? cause?.constraint;
  if (typeof constraint === "string") {
    return constraint === "company_twilio_number_unique";
  }
  return true;
}

/**
 * "Save messaging settings" (T061): ack template, sender number, quiet
 * hours window, and the "fixed" assignment rule's default assignee — one
 * form, one action, same pattern src/app/(office)/settings/company/
 * actions.ts's `updateSettingsAction` establishes. Reuses
 * `updateCompanySettings` (src/modules/company) rather than a parallel
 * write path, so this page and Settings > Company never disagree about
 * what's actually stored.
 *
 * Sender-number hardening (polish audit C1; tightened by fix round 1,
 * review finding 5) — three independent layers:
 *   1. E.164 shape (rejected here with a friendly message; enforced again
 *      by the domain layer's schema so no other caller can bypass it);
 *   2. ownership: the number must be verified against the PLATFORM
 *      account's own numbers (`listIncomingPhoneNumbers`) — and a number
 *      that CANNOT be verified is REFUSED outright, including when the
 *      Twilio REST credentials are absent. The stored value is durable
 *      and becomes the authoritative inbound routing key / outbound From
 *      the moment Twilio IS configured, with no re-verification — so
 *      "no sends possible right now" was never a safe reason to accept an
 *      unverified claim, and the unique index would have turned a squat
 *      into a permanent denial of service against the number's legitimate
 *      owner. Fail closed at the write. (Gated on the REST credentials
 *      verification actually needs — SID + token — not on
 *      hasIntegration("twilio"), which also demands the messaging-service
 *      SID that verification never uses.)
 *   3. uniqueness: the `company_twilio_number_unique` partial unique index
 *      makes a second tenant's claim of an already-claimed number a
 *      database error, translated to a friendly message below.
 * Clearing the number (empty field) is always allowed.
 */
export async function updateMessagingSettingsAction(formData: FormData): Promise<void> {
  const session = await requireOwnerOrRedirect();

  const parsed = messagingFormSchema.safeParse({
    ackMessageTemplate: formData.get("ackMessageTemplate"),
    twilioNumber: formData.get("twilioNumber"),
    quietHoursStart: formData.get("quietHoursStart"),
    quietHoursEnd: formData.get("quietHoursEnd"),
    defaultAssigneeUserId: formData.get("defaultAssigneeUserId"),
  });
  if (!parsed.success) {
    redirect(`${PATH}?error=${encodeURIComponent("Check the highlighted fields and try again.")}`);
  }

  const twilioNumber =
    parsed.data.twilioNumber && parsed.data.twilioNumber.trim().length > 0 ? parsed.data.twilioNumber.trim() : null;

  if (twilioNumber !== null) {
    if (!E164_PATTERN.test(twilioNumber)) {
      redirect(`${PATH}?error=${encodeURIComponent("Sender number must be in E.164 format, e.g. +15125550142.")}`);
    }
    if (!hasTwilioRestCredentials()) {
      // Fail closed (review finding 5): an unverifiable number is never
      // persisted — the value would survive into a configured deploy as
      // the inbound routing key with no re-check.
      redirect(
        `${PATH}?error=${encodeURIComponent("A sender number can only be saved once Twilio credentials are configured, so ownership can be verified.")}`,
      );
    }
    let ownedNumbers: string[];
    try {
      ownedNumbers = await listIncomingPhoneNumbers();
    } catch (error) {
      captureError(error, { stage: "messaging-settings-verify-number" });
      redirect(`${PATH}?error=${encodeURIComponent("Could not verify this number against the SMS provider — try again.")}`);
    }
    if (!ownedNumbers.includes(twilioNumber)) {
      redirect(
        `${PATH}?error=${encodeURIComponent("That number is not provisioned for your company — contact support to get a sender number assigned.")}`,
      );
    }
  }

  try {
    await updateCompanySettings(session, {
      ackMessageTemplate:
        parsed.data.ackMessageTemplate && parsed.data.ackMessageTemplate.trim().length > 0 ? parsed.data.ackMessageTemplate : null,
      twilioNumber,
      quietHoursStart: parsed.data.quietHoursStart,
      quietHoursEnd: parsed.data.quietHoursEnd,
      defaultAssigneeUserId:
        parsed.data.defaultAssigneeUserId && parsed.data.defaultAssigneeUserId.trim().length > 0 ? parsed.data.defaultAssigneeUserId : null,
    });
  } catch (error) {
    if (isTwilioNumberUniqueViolation(error)) {
      redirect(`${PATH}?error=${encodeURIComponent("That sender number is already in use by another company.")}`);
    }
    throw error;
  }

  revalidatePath(PATH);
  redirect(PATH);
}
