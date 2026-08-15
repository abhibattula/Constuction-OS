"use server";

import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import { z } from "zod";
import { AuthError, requireSession } from "@/lib/auth";
import { EstimateDomainError } from "@/modules/estimate";
import { acceptAllHighConfidence, acceptLine, editLine, rejectLine } from "@/modules/estimate/dispositions";

/**
 * Server actions for the AI draft review UI (T038): every action
 * requireSession -> domain call (dispositions.ts, which is itself
 * session/accessibility/editability-guarded via
 * `requireEstimate`/`assertEditable`) -> revalidatePath. Same
 * EstimateDomainError -> `?error=` redirect pattern as
 * src/app/(office)/estimates/[id]/actions.ts.
 */

function path(estimateId: string): string {
  return `/estimates/${estimateId}/review`;
}

async function requireSessionOrRedirectToSignIn() {
  try {
    return await requireSession();
  } catch (error) {
    if (error instanceof AuthError) {
      redirect("/sign-in");
    }
    throw error;
  }
}

function redirectWithError(estimateId: string, message: string): never {
  redirect(`${path(estimateId)}?error=${encodeURIComponent(message)}`);
}

export async function acceptLineAction(formData: FormData): Promise<void> {
  const session = await requireSessionOrRedirectToSignIn();
  const estimateId = String(formData.get("estimateId") ?? "");
  const estimateLineId = String(formData.get("estimateLineId") ?? "");

  try {
    await acceptLine(session, { estimateLineId });
  } catch (err) {
    if (err instanceof EstimateDomainError) {
      redirectWithError(estimateId, err.message);
    }
    throw err;
  }

  revalidatePath(path(estimateId));
  redirect(path(estimateId));
}

export async function rejectLineAction(formData: FormData): Promise<void> {
  const session = await requireSessionOrRedirectToSignIn();
  const estimateId = String(formData.get("estimateId") ?? "");
  const estimateLineId = String(formData.get("estimateLineId") ?? "");

  try {
    await rejectLine(session, { estimateLineId });
  } catch (err) {
    if (err instanceof EstimateDomainError) {
      redirectWithError(estimateId, err.message);
    }
    throw err;
  }

  revalidatePath(path(estimateId));
  redirect(path(estimateId));
}

const dollarsToCents = z.coerce.number().finite().min(0).transform((v) => Math.round(v * 100));

const editLineFormSchema = z.object({
  quantity: z.coerce.number().finite().min(0),
  unitCostDollars: dollarsToCents,
});

export async function editLineAction(formData: FormData): Promise<void> {
  const session = await requireSessionOrRedirectToSignIn();
  const estimateId = String(formData.get("estimateId") ?? "");
  const estimateLineId = String(formData.get("estimateLineId") ?? "");

  const parsed = editLineFormSchema.safeParse({
    quantity: formData.get("quantity"),
    unitCostDollars: formData.get("unitCostDollars"),
  });
  if (!parsed.success) {
    redirectWithError(estimateId, "Enter a valid quantity and unit cost.");
  }

  try {
    await editLine(session, {
      estimateLineId,
      patch: { quantity: parsed.data.quantity, unitCostCents: parsed.data.unitCostDollars },
    });
  } catch (err) {
    if (err instanceof EstimateDomainError) {
      redirectWithError(estimateId, err.message);
    }
    throw err;
  }

  revalidatePath(path(estimateId));
  redirect(path(estimateId));
}

export async function acceptAllHighConfidenceAction(formData: FormData): Promise<void> {
  const session = await requireSessionOrRedirectToSignIn();
  const estimateId = String(formData.get("estimateId") ?? "");

  try {
    await acceptAllHighConfidence(session, { estimateId });
  } catch (err) {
    if (err instanceof EstimateDomainError) {
      redirectWithError(estimateId, err.message);
    }
    throw err;
  }

  revalidatePath(path(estimateId));
  redirect(path(estimateId));
}
