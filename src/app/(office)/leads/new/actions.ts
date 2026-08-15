"use server";

import { redirect } from "next/navigation";
import { z } from "zod";
import { LEAD_SOURCES } from "@/db/schema/lead";
import { AuthError, requireSession } from "@/lib/auth";
import { inngest } from "@/jobs/client";
import { DOMAIN_EVENTS } from "@/jobs/events";
import { captureError } from "@/lib/observability";
import { isCheckablePhone, UNCHECKABLE_PHONE_MESSAGE } from "@/modules/crm/dedupe";
import { createLead } from "@/modules/crm/leads";

const PATH = "/leads/new";

const manualLeadSchema = z.object({
  source: z.enum(LEAD_SOURCES).default("manual"),
  primaryName: z.string().trim().min(1),
  // See `isCheckablePhone` — a number with too few DIGITS cannot be checked
  // against the opt-out registry, so it is refused here rather than stored.
  phone: z.string().trim().min(7).refine(isCheckablePhone, UNCHECKABLE_PHONE_MESSAGE).optional().or(z.literal("")),
  email: z.string().trim().email().optional().or(z.literal("")),
  addressLine1: z.string().trim().min(1),
  addressLine2: z.string().trim().optional().or(z.literal("")),
  city: z.string().trim().min(1),
  state: z.string().trim().min(1),
  zip: z.string().trim().min(1),
  notes: z.string().trim().optional().or(z.literal("")),
  /** "verbal SMS-consent basis checkbox" (T062 binding decision 6) — checked only for a staff-logged phone call where the homeowner verbally agreed to texts. */
  verbalSmsConsent: z.boolean().default(false),
});

/**
 * Manual lead creation (T062, group-M-brief.md binding decision 6):
 * "incl. staff-logged phone calls, verbal SMS-consent basis checkbox."
 * `smsConsentBasis` is `"verbal"` ONLY when the checkbox is explicitly
 * ticked — never inferred from the source being `manual` alone
 * (createLead's binding decision 1: "Manual path captures
 * sms_consent_basis 'verbal' only when the checkbox is ticked, else
 * 'none'").
 */
export async function createManualLeadAction(formData: FormData): Promise<void> {
  let session;
  try {
    session = await requireSession();
  } catch (error) {
    if (error instanceof AuthError) {
      redirect("/sign-in");
    }
    throw error;
  }

  const parsed = manualLeadSchema.safeParse({
    source: formData.get("source") || "manual",
    primaryName: formData.get("primaryName"),
    phone: formData.get("phone"),
    email: formData.get("email"),
    addressLine1: formData.get("addressLine1"),
    addressLine2: formData.get("addressLine2"),
    city: formData.get("city"),
    state: formData.get("state"),
    zip: formData.get("zip"),
    notes: formData.get("notes"),
    verbalSmsConsent: formData.get("verbalSmsConsent") === "on",
  });
  if (!parsed.success) {
    redirect(`${PATH}?error=${encodeURIComponent("Check the highlighted fields and try again.")}`);
  }
  const data = parsed.data;

  const result = await createLead(
    session.companyId,
    {
      source: data.source,
      customer: {
        primaryName: data.primaryName,
        phone: data.phone || null,
        email: data.email || null,
        smsConsentBasis: data.verbalSmsConsent ? "verbal" : "none",
      },
      property: {
        addressLine1: data.addressLine1,
        addressLine2: data.addressLine2 || null,
        city: data.city,
        state: data.state,
        zip: data.zip,
      },
      notes: data.notes || null,
    },
    { actorUserId: session.userId },
  );

  try {
    await inngest.send({ name: DOMAIN_EVENTS.lead.created, data: { companyId: session.companyId, leadId: result.leadId } });
  } catch (error) {
    captureError(error, { stage: "lead-created-enqueue", leadId: result.leadId, companyId: session.companyId });
  }

  redirect(`/leads/${result.leadId}`);
}
