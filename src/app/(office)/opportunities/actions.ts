"use server";

import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import { z } from "zod";
import { AuthError, requireSession } from "@/lib/auth";
import { OPPORTUNITY_DECISIONS } from "@/db/schema/opportunity";
import { OpportunityDomainError, recordOpportunityDecision, refreshOpportunities } from "@/modules/opportunity";

/**
 * Server actions for the public opportunities view (T089, T090). Same shape as
 * every other office action file: requireSession -> zod-parse -> domain call ->
 * revalidatePath -> redirect, with a domain refusal turned into a real
 * `?error=` redirect so the page degrades correctly with client JS disabled.
 *
 * THE REFRESH IS AN ACTION AND NOT A RENDER (FR-033, research.md D13).
 * Retrieval happens because a person pressed a button. A page that fetched on
 * render would be a background schedule wearing a page's clothes, and
 * contracts/events.md says the absence of that schedule is deliberate.
 *
 * Note what is NOT passed to `refreshOpportunities` here: no fetch seam. The
 * injection point exists so tests read a checked-in fixture instead of the
 * internet, and a walker in src/modules/opportunity/refresh.test.ts fails the
 * day a non-test caller starts passing one.
 */

const PATH = "/opportunities";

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

export async function refreshOpportunitiesAction(): Promise<void> {
  const session = await requireSessionOrRedirectToSignIn();

  let result;
  try {
    result = await refreshOpportunities(session);
  } catch (error) {
    if (error instanceof OpportunityDomainError) {
      redirect(`${PATH}?error=${encodeURIComponent(error.message)}`);
    }
    throw error;
  }

  revalidatePath(PATH);
  // What the pass actually did, carried back onto the page. A refresh that
  // changed nothing looks identical to one that failed unless it says so.
  const summary = `${result.newCount} new, ${result.updatedCount} updated, ${result.withdrawnCount} withdrawn.`;
  const failed = result.sources.filter((source) => source.status === "failed");
  if (failed.length > 0) {
    // FR-033b and T082: the partial failure is named, not swallowed under a
    // shorter list. The list itself is still whatever was already stored.
    redirect(
      `${PATH}?notice=${encodeURIComponent(summary)}&error=${encodeURIComponent(
        failed.map((source) => `${source.name} could not be read: ${source.error}`).join(" "),
      )}`,
    );
  }
  redirect(`${PATH}?notice=${encodeURIComponent(summary)}`);
}

const decisionSchema = z.object({
  opportunityId: z.string().uuid(),
  decision: z.enum(OPPORTUNITY_DECISIONS),
  reason: z.string().trim().optional(),
});

export async function recordOpportunityDecisionAction(formData: FormData): Promise<void> {
  const session = await requireSessionOrRedirectToSignIn();

  const parsed = decisionSchema.safeParse({
    opportunityId: formData.get("opportunityId"),
    decision: formData.get("decision"),
    reason: formData.get("reason") ?? undefined,
  });
  if (!parsed.success) {
    redirect(`${PATH}?error=${encodeURIComponent("Choose pursue or no-bid, and give a reason for a no-bid.")}`);
  }

  let result;
  try {
    result = await recordOpportunityDecision(session, {
      opportunityId: parsed.data.opportunityId,
      decision: parsed.data.decision,
      reason: parsed.data.reason && parsed.data.reason.length > 0 ? parsed.data.reason : null,
    });
  } catch (error) {
    if (error instanceof OpportunityDomainError) {
      redirect(`${PATH}?error=${encodeURIComponent(error.message)}`);
    }
    // A no-bid with no reason is refused by the domain's own schema, which
    // throws a ZodError rather than a domain error. Say the same sentence.
    if (error instanceof z.ZodError) {
      redirect(
        `${PATH}?error=${encodeURIComponent(
          "A no-bid decision needs a reason — it is what the company reads back next quarter.",
        )}`,
      );
    }
    throw error;
  }

  revalidatePath(PATH);
  if (result.bidPackageId) {
    // Straight to the package, because pursuing is the start of pricing it.
    revalidatePath("/bids");
    redirect(`/bids/${result.bidPackageId}`);
  }
  redirect(PATH);
}
