"use server";

import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import { z } from "zod";
import { AuthError, requireSession } from "@/lib/auth";
import { sendOutboundMessage } from "@/jobs/sms";
import { DedupeError, mergeCustomers } from "@/modules/crm/dedupe";
import { getLeadDetail, LeadDomainError, recordVerbalConsent } from "@/modules/crm/leads";

function pathFor(leadId: string): string {
  return `/leads/${leadId}`;
}

const sendMessageSchema = z.object({
  leadId: z.string().uuid(),
  body: z.string().trim().min(1).max(1600),
});

/** T063: "send box ... server action -> sendSms" — goes through src/jobs/sms.ts's `sendOutboundMessage`, the SAME consent/quiet-hours-gated path the ack pipeline uses (`kind: "reply"`, so quiet hours DO apply here, unlike the ack). */
export async function sendLeadMessageAction(formData: FormData): Promise<void> {
  let session;
  try {
    session = await requireSession();
  } catch (error) {
    if (error instanceof AuthError) {
      redirect("/sign-in");
    }
    throw error;
  }

  const parsed = sendMessageSchema.safeParse({ leadId: formData.get("leadId"), body: formData.get("body") });
  if (!parsed.success) {
    redirect(`${pathFor(String(formData.get("leadId") ?? ""))}?error=${encodeURIComponent("Message text is required.")}`);
  }

  // Re-check visibility (FR-021) before sending — sendOutboundMessage
  // itself is a system-level operation keyed only by leadId/companyId, so
  // the ACTION layer is where a sales session's assignment scope is
  // enforced, same as every other lead-scoped action here.
  const leadRow = await getLeadDetail(session, parsed.data.leadId);
  if (!leadRow) {
    redirect(`/leads?error=${encodeURIComponent("Lead not found.")}`);
  }

  const result = await sendOutboundMessage({ companyId: session.companyId, leadId: parsed.data.leadId, body: parsed.data.body, kind: "reply" });
  if (result.status === "blocked") {
    redirect(`${pathFor(parsed.data.leadId)}?error=${encodeURIComponent(result.reason)}`);
  }

  revalidatePath(pathFor(parsed.data.leadId));
}

const recordConsentSchema = z.object({
  leadId: z.string().uuid(),
  attested: z.literal("on"),
});

/**
 * Consent-capture attestation (code review fix round 1, IMPORTANT 8): an
 * SMS-origin lead is created with `sms_consent_basis: "none"` (an inbound
 * text alone is not marketing consent, FR-003) — permanently blocking
 * `sendOutboundMessage`'s consent gate unless a human records a REAL
 * consent basis obtained some other way (e.g. a follow-up call). The
 * checkbox itself IS the attestation — zod's `z.literal("on")` means an
 * unchecked box (absent from the FormData entirely) fails validation, so
 * this can never record consent that wasn't explicitly ticked.
 */
export async function recordVerbalConsentAction(formData: FormData): Promise<void> {
  let session;
  try {
    session = await requireSession();
  } catch (error) {
    if (error instanceof AuthError) {
      redirect("/sign-in");
    }
    throw error;
  }

  const parsed = recordConsentSchema.safeParse({ leadId: formData.get("leadId"), attested: formData.get("attested") });
  if (!parsed.success) {
    redirect(`${pathFor(String(formData.get("leadId") ?? ""))}?error=${encodeURIComponent("You must confirm the attestation checkbox to record consent.")}`);
  }

  try {
    await recordVerbalConsent(session, parsed.data.leadId, true);
  } catch (error) {
    if (error instanceof LeadDomainError) {
      redirect(`${pathFor(parsed.data.leadId)}?error=${encodeURIComponent(error.message)}`);
    }
    throw error;
  }

  revalidatePath(pathFor(parsed.data.leadId));
}

const mergeSchema = z.object({
  leadId: z.string().uuid(),
  primaryCustomerId: z.string().uuid(),
  duplicateCustomerId: z.string().uuid(),
});

/** T064's merge confirm flow — human-confirmed, audited (src/modules/crm/dedupe.ts's `mergeCustomers`). */
export async function mergeCustomerAction(formData: FormData): Promise<void> {
  let session;
  try {
    session = await requireSession();
  } catch (error) {
    if (error instanceof AuthError) {
      redirect("/sign-in");
    }
    throw error;
  }

  const parsed = mergeSchema.safeParse({
    leadId: formData.get("leadId"),
    primaryCustomerId: formData.get("primaryCustomerId"),
    duplicateCustomerId: formData.get("duplicateCustomerId"),
  });
  if (!parsed.success) {
    redirect(`/leads?error=${encodeURIComponent("Invalid merge request.")}`);
  }

  try {
    await mergeCustomers(session, {
      primaryCustomerId: parsed.data.primaryCustomerId,
      duplicateCustomerId: parsed.data.duplicateCustomerId,
    });
  } catch (error) {
    if (error instanceof DedupeError) {
      redirect(`${pathFor(parsed.data.leadId)}?error=${encodeURIComponent(error.message)}`);
    }
    throw error;
  }

  revalidatePath(pathFor(parsed.data.leadId));
  redirect(pathFor(parsed.data.leadId));
}
