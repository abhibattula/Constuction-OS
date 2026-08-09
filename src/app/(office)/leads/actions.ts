"use server";

import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import { z } from "zod";
import { LEAD_STAGES } from "@/db/schema/lead";
import { AuthError, requireSession } from "@/lib/auth";
import { LeadDomainError, updateLeadStage } from "@/modules/crm/leads";

const PATH = "/leads";

const moveStageSchema = z.object({
  leadId: z.string().uuid(),
  stage: z.enum(LEAD_STAGES),
  lostReason: z.string().optional(),
});

/** Manual stage move (T062: "manual stage move (select/dropdown per card — no drag dependency)"). Forward OR backward — see src/modules/crm/leads.ts's `updateLeadStage` docstring. */
export async function moveLeadStageAction(formData: FormData): Promise<void> {
  let session;
  try {
    session = await requireSession();
  } catch (error) {
    if (error instanceof AuthError) {
      redirect("/sign-in");
    }
    throw error;
  }

  const parsed = moveStageSchema.safeParse({
    leadId: formData.get("leadId"),
    stage: formData.get("stage"),
    lostReason: formData.get("lostReason") ?? undefined,
  });
  if (!parsed.success) {
    redirect(`${PATH}?error=${encodeURIComponent("Invalid stage move.")}`);
  }

  try {
    await updateLeadStage(session, parsed.data.leadId, parsed.data.stage, parsed.data.lostReason ?? null);
  } catch (error) {
    if (error instanceof LeadDomainError) {
      redirect(`${PATH}?error=${encodeURIComponent(error.message)}`);
    }
    throw error;
  }

  revalidatePath(PATH);
  revalidatePath(`/leads/${parsed.data.leadId}`);
}
