"use server";

import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import { z } from "zod";
import { requestAndEnqueueEstimateDraft } from "@/jobs/estimate-draft";
import { AuthError, requireSession } from "@/lib/auth";
import {
  addLine,
  approve,
  deleteLine,
  EstimateDomainError,
  insertAssembly,
  newRevision,
  submitForReview,
  updateLine,
} from "@/modules/estimate";

/**
 * Server actions for the estimate builder (T036). Every action:
 * requireSession -> zod-parse -> domain call (withCompany-scoped inside the
 * module) -> revalidatePath. `EstimateDomainError` (locked estimate, no
 * measurement linked, not found/not accessible to this session, invalid
 * status transition, ...) is caught and turned into a `?error=` redirect
 * back to the builder — a real HTTP redirect, so this degrades correctly
 * with client JS disabled. A sales user who supplies another user's
 * estimate id gets the module's "not_found" error here (the domain layer
 * makes it indistinguishable from a genuinely missing id — see
 * src/modules/estimate/index.ts's `requireEstimate`); the builder page
 * itself never even reaches that far for such a request, since
 * `getWithLines` returns `null` and the page calls `notFound()`.
 */

function path(estimateId: string): string {
  return `/estimates/${estimateId}`;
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

const dollarsToCents = z.coerce.number().finite().min(0).transform((v) => Math.round(v * 100));
const percentToBps = z.preprocess(
  (v) => (typeof v === "string" && v.trim() === "" ? 0 : v),
  z.coerce.number().finite().min(0).transform((v) => Math.round(v * 100)),
);

const lineFormSchema = z.object({
  description: z.string().trim().min(1),
  quantity: z.coerce.number().finite().min(0),
  unit: z.string().trim().min(1),
  unitCostDollars: dollarsToCents,
  markupPercent: percentToBps,
});

export async function addLineAction(formData: FormData): Promise<void> {
  const session = await requireSessionOrRedirectToSignIn();
  const estimateId = String(formData.get("estimateId") ?? "");

  const parsed = lineFormSchema.safeParse({
    description: formData.get("description"),
    quantity: formData.get("quantity"),
    unit: formData.get("unit"),
    unitCostDollars: formData.get("unitCostDollars"),
    markupPercent: formData.get("markupPercent"),
  });
  if (!parsed.success) {
    redirectWithError(estimateId, "Enter a valid description, quantity, unit, cost, and markup.");
  }

  try {
    await addLine(session, {
      estimateId,
      line: {
        description: parsed.data.description,
        quantity: parsed.data.quantity,
        unit: parsed.data.unit,
        unitCostCents: parsed.data.unitCostDollars,
        markupBps: parsed.data.markupPercent,
        source: "manual",
        reviewState: "accepted",
      },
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

export async function updateLineAction(formData: FormData): Promise<void> {
  const session = await requireSessionOrRedirectToSignIn();
  const estimateId = String(formData.get("estimateId") ?? "");
  const estimateLineId = String(formData.get("estimateLineId") ?? "");

  const parsed = lineFormSchema.safeParse({
    description: formData.get("description"),
    quantity: formData.get("quantity"),
    unit: formData.get("unit"),
    unitCostDollars: formData.get("unitCostDollars"),
    markupPercent: formData.get("markupPercent"),
  });
  if (!parsed.success) {
    redirectWithError(estimateId, "Enter a valid description, quantity, unit, cost, and markup.");
  }

  try {
    await updateLine(session, {
      estimateLineId,
      patch: {
        description: parsed.data.description,
        quantity: parsed.data.quantity,
        unit: parsed.data.unit,
        unitCostCents: parsed.data.unitCostDollars,
        markupBps: parsed.data.markupPercent,
      },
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

export async function deleteLineAction(formData: FormData): Promise<void> {
  const session = await requireSessionOrRedirectToSignIn();
  const estimateId = String(formData.get("estimateId") ?? "");
  const estimateLineId = String(formData.get("estimateLineId") ?? "");

  try {
    await deleteLine(session, { estimateLineId });
  } catch (err) {
    if (err instanceof EstimateDomainError) {
      redirectWithError(estimateId, err.message);
    }
    throw err;
  }

  revalidatePath(path(estimateId));
  redirect(path(estimateId));
}

const insertAssemblySchema = z.object({ assemblyId: z.string().uuid() });

export async function insertAssemblyAction(formData: FormData): Promise<void> {
  const session = await requireSessionOrRedirectToSignIn();
  const estimateId = String(formData.get("estimateId") ?? "");

  const parsed = insertAssemblySchema.safeParse({ assemblyId: formData.get("assemblyId") });
  if (!parsed.success) {
    redirectWithError(estimateId, "Choose an assembly to insert.");
  }

  try {
    await insertAssembly(session, { estimateId, assemblyId: parsed.data.assemblyId });
  } catch (err) {
    if (err instanceof EstimateDomainError) {
      redirectWithError(estimateId, err.message);
    }
    throw err;
  }

  revalidatePath(path(estimateId));
  redirect(path(estimateId));
}

export async function submitForReviewAction(formData: FormData): Promise<void> {
  const session = await requireSessionOrRedirectToSignIn();
  const estimateId = String(formData.get("estimateId") ?? "");

  try {
    await submitForReview(session, estimateId);
  } catch (err) {
    if (err instanceof EstimateDomainError) {
      redirectWithError(estimateId, err.message);
    }
    throw err;
  }

  revalidatePath(path(estimateId));
  redirect(path(estimateId));
}

export async function approveAction(formData: FormData): Promise<void> {
  const session = await requireSessionOrRedirectToSignIn();
  const estimateId = String(formData.get("estimateId") ?? "");

  try {
    await approve(session, estimateId);
  } catch (err) {
    if (err instanceof EstimateDomainError) {
      redirectWithError(estimateId, err.message);
    }
    throw err;
  }

  revalidatePath(path(estimateId));
  redirect(path(estimateId));
}

/**
 * "Draft with AI" (T037, group-H-brief.md binding decision 1;
 * group-H fix-round-1 Finding 1a): `requestAndEnqueueEstimateDraft`
 * (src/jobs/estimate-draft.ts) marks the estimate `draft_status = 'queued'`
 * THEN enqueues `estimate/draft.requested` — and, critically, marks the
 * draft `failed` itself if the enqueue fails, so this action never has to
 * (and never leaves the estimate silently stuck `queued`). Redirects to the
 * review page either way, where draft_status is polled live and a `failed`
 * outcome shows its own banner.
 */
export async function requestAiDraftAction(formData: FormData): Promise<void> {
  const session = await requireSessionOrRedirectToSignIn();
  const estimateId = String(formData.get("estimateId") ?? "");

  try {
    await requestAndEnqueueEstimateDraft(session, estimateId);
  } catch (err) {
    if (err instanceof EstimateDomainError) {
      redirectWithError(estimateId, err.message);
    }
    throw err;
  }

  revalidatePath(path(estimateId));
  redirect(`${path(estimateId)}/review`);
}

export async function newRevisionAction(formData: FormData): Promise<void> {
  const session = await requireSessionOrRedirectToSignIn();
  const estimateId = String(formData.get("estimateId") ?? "");

  let result;
  try {
    result = await newRevision(session, estimateId);
  } catch (err) {
    if (err instanceof EstimateDomainError) {
      redirectWithError(estimateId, err.message);
    }
    throw err;
  }

  revalidatePath(path(estimateId));
  redirect(path(result.id));
}
