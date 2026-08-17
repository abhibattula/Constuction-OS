"use server";

import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import { z } from "zod";
import { AuthError, requireSession } from "@/lib/auth";
import { EstimateDomainError } from "@/modules/estimate";
import { acceptAllHighConfidence, acceptLine, editLine, rejectLine } from "@/modules/estimate/dispositions";
import { costMovedSearch } from "../cost-moved-notice";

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

  let result;
  try {
    result = await editLine(session, {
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

  // T043b — THE MOVEMENT, ON THE SCREEN WHERE A QUANTITY IS LIKELIEST TO BE
  // NUDGED. `editLine` threads `unitCostChange` through from `updateLineInTx`
  // precisely so this surface can show it; a redirect discards a return value,
  // so it travels in the query string. Group D measured what silence costs
  // here: a quantity edit picking up a moved catalog price took a subtotal
  // from $1,650.00 to $2,194.50 where the quantity alone accounts for
  // $1,732.50 — $462.00 arriving on an act the estimator understood as
  // "change a quantity".
  redirect(`${path(estimateId)}${costMovedSearch(estimateLineId, result.unitCostChange)}`);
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
