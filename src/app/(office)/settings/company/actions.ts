"use server";

import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import { z } from "zod";
import { COMPANY_ASSIGNMENT_RULES, COMPANY_DEPOSIT_TYPES, COMPANY_SIGN_VERIFICATION_MODES } from "@/db/schema/company";
import { AuthError, requireRole } from "@/lib/auth";
import { env } from "@/lib/env";
import { assertOwnedStorageKey, StorageKeyError } from "@/lib/storage-keys";
import { updateCompanySettings } from "@/modules/company";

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

/** Blank-string-safe non-negative number, used for every "amount or percent, dollars or points" input below — an empty field parses to `undefined` (leave unset), never `0`/`NaN`. */
const optionalNonNegativeNumber = z.preprocess(
  (v) => (typeof v === "string" && v.trim() === "" ? undefined : v),
  z.coerce.number().finite().min(0),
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
  });

  revalidatePath(PATH);
  redirect(PATH);
}

const setLogoSchema = z.object({ storageKey: z.string().trim().min(1) });

/**
 * Called by the client logo uploader (T088: "branding/logo ... via existing
 * uploads presign purpose 'logo'") immediately after the direct-to-R2 PUT
 * succeeds — same three-step flow as
 * src/app/(office)/properties/[id]/measurement/photo-uploader.tsx. Resolves
 * the storage key to a publicly-fetchable URL (when `R2_PUBLIC_URL` is
 * configured — see src/app/(office)/properties/[id]/measurement/page.tsx's
 * same fallback) ONCE, here, since `company.logo_url` is read downstream as
 * an already-usable URL (the share page and print view render it directly
 * in an `<img src>`, with no R2_PUBLIC_URL awareness of their own).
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

  const logoUrl = env.R2_PUBLIC_URL ? `${env.R2_PUBLIC_URL}/${parsed.storageKey}` : parsed.storageKey;

  await updateCompanySettings(session, { logoUrl });

  revalidatePath(PATH);
}
