"use server";

import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import { AuthError, requireRole } from "@/lib/auth";
import { AiRollupDomainError, setAiDraftingDefaultOn } from "@/modules/ai/rollup";

const PATH = "/settings/ai";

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

/**
 * Toggle `company.ai_drafting_default_on` (T078). The >=80% SC-002 gate is
 * enforced by the DOMAIN layer (`setAiDraftingDefaultOn`) — this action
 * only translates its refusal into the page's `?error=` channel.
 */
export async function setAiDraftingDefaultOnAction(formData: FormData): Promise<void> {
  const session = await requireOwnerOrRedirect();
  const enabled = formData.get("aiDraftingDefaultOn") === "on";

  try {
    await setAiDraftingDefaultOn(session, enabled);
  } catch (error) {
    if (error instanceof AiRollupDomainError) {
      redirect(`${PATH}?error=${encodeURIComponent(error.message)}`);
    }
    throw error;
  }

  revalidatePath(PATH);
  redirect(PATH);
}
