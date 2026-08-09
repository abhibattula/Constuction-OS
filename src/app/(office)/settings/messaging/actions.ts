"use server";

import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import { z } from "zod";
import { AuthError, requireRole } from "@/lib/auth";
import { updateCompanySettings } from "@/modules/company";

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

/**
 * "Save messaging settings" (T061): ack template, sender number, quiet
 * hours window, and the "fixed" assignment rule's default assignee — one
 * form, one action, same pattern src/app/(office)/settings/company/
 * actions.ts's `updateSettingsAction` establishes. Reuses
 * `updateCompanySettings` (src/modules/company) rather than a parallel
 * write path, so this page and Settings > Company never disagree about
 * what's actually stored.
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

  await updateCompanySettings(session, {
    ackMessageTemplate:
      parsed.data.ackMessageTemplate && parsed.data.ackMessageTemplate.trim().length > 0 ? parsed.data.ackMessageTemplate : null,
    twilioNumber: parsed.data.twilioNumber && parsed.data.twilioNumber.trim().length > 0 ? parsed.data.twilioNumber.trim() : null,
    quietHoursStart: parsed.data.quietHoursStart,
    quietHoursEnd: parsed.data.quietHoursEnd,
    defaultAssigneeUserId:
      parsed.data.defaultAssigneeUserId && parsed.data.defaultAssigneeUserId.trim().length > 0 ? parsed.data.defaultAssigneeUserId : null,
  });

  revalidatePath(PATH);
  redirect(PATH);
}
