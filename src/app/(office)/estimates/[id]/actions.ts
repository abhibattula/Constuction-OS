"use server";

import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import { z } from "zod";
import { ESTIMATE_LINE_TYPES } from "@/db/schema/estimate";
import { costMovedSearch } from "./cost-moved-notice";
import { requestAndEnqueueEstimateDraft } from "@/jobs/estimate-draft";
import { AuthError, requireSession } from "@/lib/auth";
import {
  addLine,
  approve,
  deleteLine,
  EstimateDomainError,
  insertAssembly,
  newRevision,
  setEstimatePricing,
  setPricingMode,
  submitForReview,
  updateLine,
} from "@/modules/estimate";
import { ESTIMATE_OVERHEAD_METHODS, ESTIMATE_PROFIT_METHODS, ESTIMATE_TAX_BASES } from "@/db/schema/estimate";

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

/**
 * T043a — CARRY THE UNIT-COST MOVEMENT ACROSS THE REDIRECT.
 *
 * A quantity edit re-reads the catalog, because the per-component
 * pre-condition base genuinely cannot be recovered from the stored snapshot
 * (see `updateLineInTx`). So an edit that only meant to change a quantity can
 * pick up a catalog price that moved underneath the estimator. Measured on
 * this codebase: 20 -> 21 took a subtotal from $1,650.00 to $2,194.50 where
 * the quantity alone accounts for $1,732.50 — $462.00, +26.7%, with
 * `review_state` untouched and nothing on screen saying so.
 *
 * The domain returns the movement precisely so a surface can show it. These
 * actions redirect, which discards a return value, so it travels in the query
 * string and the page prints it. Left in an audit row it would be nowhere the
 * estimator is looking, which is the same as not returning it at all.
 */
function redirectAfterEdit(
  base: string,
  result: { unitCostChange?: { fromCents: number; toCents: number } },
  lineId: string,
): never {
  redirect(`${base}${costMovedSearch(lineId, result.unitCostChange)}`);
}

const dollarsToCents = z.coerce.number().finite().min(0).transform((v) => Math.round(v * 100));
/** A component blank means zero, not "leave it alone" — the five are posted together and decide the total between them. */
const componentDollars = z.preprocess(
  (v) => (typeof v === "string" && v.trim() === "" ? 0 : v),
  z.coerce.number().finite().min(0),
);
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

  let result;
  try {
    result = await updateLine(session, {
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
  redirectAfterEdit(path(estimateId), result, estimateLineId);
}

/**
 * T043 — the line's whole detail: the pre-waste quantity and its factor, the
 * line type, the tax flag, and the five cost components.
 *
 * SEPARATE FROM THE LEDGER ROW'S SAVE on purpose. The row is the fast path an
 * estimator lives in; this is where a cost gets taken apart, and a form that
 * posted both would make every quick markup edit re-assert a component split.
 */
const lineDetailSchema = z.object({
  baseQuantity: z.coerce.number().finite().min(0),
  wastePercent: z.preprocess(
    (v) => (typeof v === "string" && v.trim() === "" ? 0 : v),
    z.coerce.number().finite().min(0),
  ),
  lineType: z.enum(ESTIMATE_LINE_TYPES),
  taxable: z.preprocess((v) => v === "on" || v === "true", z.boolean()),
  materialDollars: componentDollars,
  laborDollars: componentDollars,
  equipmentDollars: componentDollars,
  subDollars: componentDollars,
  otherDollars: componentDollars,
});

export async function updateLineDetailAction(formData: FormData): Promise<void> {
  const session = await requireSessionOrRedirectToSignIn();
  const estimateId = String(formData.get("estimateId") ?? "");
  const estimateLineId = String(formData.get("estimateLineId") ?? "");

  const parsed = lineDetailSchema.safeParse({
    baseQuantity: formData.get("baseQuantity"),
    wastePercent: formData.get("wastePercent"),
    lineType: formData.get("lineType"),
    taxable: formData.get("taxable"),
    materialDollars: formData.get("materialDollars"),
    laborDollars: formData.get("laborDollars"),
    equipmentDollars: formData.get("equipmentDollars"),
    subDollars: formData.get("subDollars"),
    otherDollars: formData.get("otherDollars"),
  });
  if (!parsed.success) {
    redirectWithError(estimateId, "Enter a valid pre-waste quantity, waste factor, and component costs.");
  }

  const cents = (dollars: number): number => Math.round(dollars * 100);

  try {
    await updateLine(session, {
      estimateLineId,
      patch: {
        baseQuantity: parsed.data.baseQuantity,
        wasteBps: Math.round(parsed.data.wastePercent * 100),
        lineType: parsed.data.lineType,
        taxable: parsed.data.taxable,
        components: {
          materialCostCents: cents(parsed.data.materialDollars),
          laborCostCents: cents(parsed.data.laborDollars),
          equipmentCostCents: cents(parsed.data.equipmentDollars),
          subCostCents: cents(parsed.data.subDollars),
          otherCostCents: cents(parsed.data.otherDollars),
        },
      },
    });
  } catch (err) {
    if (err instanceof EstimateDomainError) {
      redirectWithError(estimateId, err.message);
    }
    throw err;
  }

  revalidatePath(path(estimateId));
  // No cost-movement notice here, and that is correct rather than an
  // omission: this form SUPPLIES the cost, so `unitCostChange` is undefined by
  // construction — an estimator who typed a new price does not need telling
  // that the price changed.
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

/**
 * T077 — the pricing MODE. Its own action because it is its own invariant:
 * the domain refuses `cost_plus` while any line carries a markup (naming
 * them), and refuses the way back while estimate-level overhead, contingency
 * or profit is still set. Both refusals land on the page verbatim through
 * the `?error=` redirect.
 */
export async function setPricingModeAction(formData: FormData): Promise<void> {
  const session = await requireSessionOrRedirectToSignIn();
  const estimateId = String(formData.get("estimateId") ?? "");
  const mode = String(formData.get("pricingMode") ?? "");
  if (mode !== "line_markup" && mode !== "cost_plus") {
    redirectWithError(estimateId, "Choose per-line markup or cost-plus pricing.");
  }

  try {
    await setPricingMode(session, { estimateId, pricingMode: mode });
  } catch (err) {
    if (err instanceof EstimateDomainError) {
      redirectWithError(estimateId, err.message);
    }
    throw err;
  }

  revalidatePath(path(estimateId));
  redirect(path(estimateId));
}

const pricingFormSchema = z.object({
  overheadMethod: z.enum(ESTIMATE_OVERHEAD_METHODS),
  overheadPercent: percentToBps,
  overheadRatePerHourDollars: z.preprocess(
    (v) => (typeof v === "string" && v.trim() === "" ? 0 : v),
    z.coerce.number().finite().min(0).transform((v) => Math.round(v * 100)),
  ),
  profitMethod: z.enum(ESTIMATE_PROFIT_METHODS),
  profitPercent: percentToBps,
  contingencyPercent: percentToBps,
  taxBasis: z.enum(ESTIMATE_TAX_BASES),
});

/**
 * T077 — the estimate-level rates: overhead method and rate, profit method
 * and rate, contingency, tax basis. The domain is the arbiter of what may be
 * set under which mode (`setEstimatePricing` refuses a non-neutral rate on a
 * `line_markup` estimate, and a margin at or past 100%); this action only
 * turns the form's percent-and-dollar blanks into basis points and cents.
 */
export async function setEstimatePricingAction(formData: FormData): Promise<void> {
  const session = await requireSessionOrRedirectToSignIn();
  const estimateId = String(formData.get("estimateId") ?? "");

  const parsed = pricingFormSchema.safeParse({
    overheadMethod: formData.get("overheadMethod"),
    overheadPercent: formData.get("overheadPercent"),
    overheadRatePerHourDollars: formData.get("overheadRatePerHourDollars"),
    profitMethod: formData.get("profitMethod"),
    profitPercent: formData.get("profitPercent"),
    contingencyPercent: formData.get("contingencyPercent"),
    taxBasis: formData.get("taxBasis"),
  });
  if (!parsed.success) {
    redirectWithError(estimateId, "Enter valid overhead, profit, contingency and tax-basis values.");
  }

  try {
    await setEstimatePricing(session, {
      estimateId,
      patch: {
        overheadMethod: parsed.data.overheadMethod,
        overheadBps: parsed.data.overheadPercent,
        overheadRateCentsPerHour: parsed.data.overheadRatePerHourDollars,
        profitMethod: parsed.data.profitMethod,
        profitBps: parsed.data.profitPercent,
        contingencyBps: parsed.data.contingencyPercent,
        taxBasis: parsed.data.taxBasis,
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
