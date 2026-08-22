"use server";

import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import { z } from "zod";
import { COMPANY_ASSIGNMENT_RULES, COMPANY_DEPOSIT_TYPES, COMPANY_SIGN_VERIFICATION_MODES } from "@/db/schema/company";
import { AuthError, requireRole } from "@/lib/auth";
import { assertOwnedStorageKey, StorageKeyError } from "@/lib/storage-keys";
import { updateCompanySettings } from "@/modules/company";
import {
  parseCountyCodes,
  parseNaicsCodes,
  parseStateCodes,
  ServiceAreaFormatError,
} from "@/modules/opportunity/service-area";

const PATH = "/settings/company";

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
 * Blank-string-safe non-negative number, used for every "amount or percent,
 * dollars or points" input below — an empty field parses to `undefined`
 * (leave unset), never `0`/`NaN`.
 *
 * THE `.optional()` HAS TO BE INSIDE THE PIPE, and it was outside. An outer
 * `.optional()` short-circuits on an `undefined` INPUT, and the input here is
 * `""` — the browser's value for an empty `<input type="number">`, which is
 * what both of these fields submit for a company that has not set a deposit or
 * a tax rate. So the preprocess turned `""` into `undefined`, the inner
 * `z.coerce.number()` turned that into `NaN`, `.finite()` refused it, and the
 * whole save died on "Check the highlighted fields and try again" with nothing
 * highlighted. A company that had never set a deposit value could not save its
 * trade classification or its service area at all, which is FR-033d made
 * unreachable by a blank box three sections up the same form.
 *
 * Found by the first test ever pointed at this action.
 */
const optionalNonNegativeNumber = z.preprocess(
  (v) => (typeof v === "string" && v.trim() === "" ? undefined : v),
  z.coerce.number().finite().min(0).optional(),
);

const settingsFormSchema = z.object({
  name: z.string().trim().min(1),
  brandColor: z.string().trim().optional(),
  termsText: z.string().optional(),
  depositType: z.enum(COMPANY_DEPOSIT_TYPES).optional(),
  depositValueInput: optionalNonNegativeNumber.optional(),
  taxRatePercent: optionalNonNegativeNumber.optional(),
  proposalExpiryDays: z.coerce.number().int().min(1),
  ackMessageTemplate: z.string().optional(),
  assignmentRule: z.enum(COMPANY_ASSIGNMENT_RULES).optional(),
  /** Polish audit C3: the previously-missing write path for `company.sign_verification_mode` — owner_office only (this whole action is). */
  signVerificationMode: z.enum(COMPANY_SIGN_VERIFICATION_MODES).optional(),
  /**
   * T089a (FR-033d). Free text out of three boxes, parsed by the shared rules
   * in `@/modules/opportunity/service-area` so the refusal names the entry
   * that was wrong rather than saying "check the highlighted fields": a state
   * typed `TZ` stores cleanly, matches nothing, and leaves a contractor
   * staring at a blank opportunities page.
   */
  serviceAreaStatesInput: z.string().optional(),
  serviceAreaCountiesInput: z.string().optional(),
  tradeClassificationInput: z.string().optional(),
});

/**
 * "Save settings" (T088): one form, one action, covering branding (name,
 * brand color — logo is its own action, `setLogoAction` below), terms_text
 * (the UPL guardrail source — src/modules/proposal's `createProposal` reads
 * this column directly), deposit type/value, tax rate, proposal expiry, the
 * ack message template, and the lead-assignment rule.
 *
 * `deposit_value`'s UNIT depends on `deposit_type` (data-model.md: flat ->
 * integer cents; percent -> basis points, same convention the seed fixture
 * uses) — this form always submits ONE `depositValueInput` field whose
 * dollars-vs-percent interpretation is chosen client-side by which
 * `depositType` radio is selected; parsed here as basis points when
 * `depositType === "percent"`, cents otherwise.
 */
export async function updateSettingsAction(formData: FormData): Promise<void> {
  const session = await requireOwnerOrRedirect();

  const parsed = settingsFormSchema.safeParse({
    name: formData.get("name"),
    brandColor: formData.get("brandColor"),
    termsText: formData.get("termsText"),
    depositType: formData.get("depositType") || undefined,
    depositValueInput: formData.get("depositValue"),
    taxRatePercent: formData.get("taxRatePercent"),
    proposalExpiryDays: formData.get("proposalExpiryDays"),
    ackMessageTemplate: formData.get("ackMessageTemplate"),
    assignmentRule: formData.get("assignmentRule") || undefined,
    signVerificationMode: formData.get("signVerificationMode") || undefined,
    serviceAreaStatesInput: formData.get("serviceAreaStates"),
    serviceAreaCountiesInput: formData.get("serviceAreaCounties"),
    tradeClassificationInput: formData.get("tradeClassification"),
  });
  if (!parsed.success) {
    redirect(`${PATH}?error=${encodeURIComponent("Check the highlighted fields and try again.")}`);
  }

  const depositType = parsed.data.depositType ?? null;
  // `deposit_value`'s unit follows `deposit_type` (data-model.md): dollars ->
  // cents when flat, a percentage -> basis points when percent — both
  // conversions happen to be the SAME "multiply by 100," so one line covers
  // both without a branch (documented so the coincidence isn't mistaken for
  // a bug on a later edit).
  const depositValue = parsed.data.depositValueInput === undefined ? null : Math.round(parsed.data.depositValueInput * 100);
  const taxRateBps = parsed.data.taxRatePercent === undefined ? null : Math.round(parsed.data.taxRatePercent * 100);

  let serviceAreaStates: string[] | null;
  let serviceAreaCounties: string[] | null;
  let tradeClassificationCodes: string[] | null;
  try {
    serviceAreaStates = parseStateCodes(parsed.data.serviceAreaStatesInput ?? "");
    serviceAreaCounties = parseCountyCodes(parsed.data.serviceAreaCountiesInput ?? "");
    tradeClassificationCodes = parseNaicsCodes(parsed.data.tradeClassificationInput ?? "");
  } catch (error) {
    if (error instanceof ServiceAreaFormatError) {
      redirect(`${PATH}?error=${encodeURIComponent(error.message)}`);
    }
    throw error;
  }

  await updateCompanySettings(session, {
    name: parsed.data.name,
    brandColor: parsed.data.brandColor && parsed.data.brandColor.length > 0 ? parsed.data.brandColor : null,
    termsText: parsed.data.termsText && parsed.data.termsText.trim().length > 0 ? parsed.data.termsText : null,
    depositType,
    depositValue,
    taxRateBps,
    proposalExpiryDays: parsed.data.proposalExpiryDays,
    ackMessageTemplate:
      parsed.data.ackMessageTemplate && parsed.data.ackMessageTemplate.trim().length > 0 ? parsed.data.ackMessageTemplate : null,
    assignmentRule: parsed.data.assignmentRule ?? null,
    signVerificationMode: parsed.data.signVerificationMode,
    serviceAreaStates,
    serviceAreaCounties,
    tradeClassificationCodes,
  });

  revalidatePath(PATH);
  redirect(PATH);
}

const setLogoSchema = z.object({ storageKey: z.string().trim().min(1) });

/**
 * Called by the client logo uploader (T088: "branding/logo ... via existing
 * uploads presign purpose 'logo'") immediately after the direct-to-R2 PUT
 * succeeds — same three-step flow as
 * src/app/(office)/properties/[id]/measurement/photo-uploader.tsx.
 *
 * Fix round 1 (review finding 1): `company.logo_url` stores the raw
 * STORAGE KEY, never a public URL — the bucket is private by design (see
 * src/integrations/r2.ts). Every renderer presigns at render time via
 * `presignMediaUrl`.
 */
export async function setLogoAction(storageKey: string): Promise<void> {
  const session = await requireOwnerOrRedirect();
  const parsed = setLogoSchema.parse({ storageKey });

  // Polish audit C2: the storage key is CLIENT-SUPPLIED — reject anything
  // outside this tenant's own `logo/` prefix before it becomes a company
  // logo_url rendered on the share page and print view.
  try {
    assertOwnedStorageKey(session.companyId, parsed.storageKey, ["logo"]);
  } catch (error) {
    if (error instanceof StorageKeyError) {
      redirect(`${PATH}?error=${encodeURIComponent("That uploaded file does not belong to your company.")}`);
    }
    throw error;
  }

  await updateCompanySettings(session, { logoUrl: parsed.storageKey });

  revalidatePath(PATH);
}
