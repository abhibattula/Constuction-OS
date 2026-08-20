"use server";

import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import { AuthError, requireSession } from "@/lib/auth";
import { getWithLines } from "@/modules/estimate";
import { createProposal, eligibleForProposalOption, ProposalDomainError } from "@/modules/proposal";

/**
 * Cross-cutting proposal actions not scoped to an EXISTING proposal id (that
 * scoped set — save the builder, approve & send — lives in
 * src/app/(office)/proposals/[id]/actions.ts). Currently just the estimate
 * page's "Create proposal" entry point (group-I-brief.md binding decision
 * 3).
 */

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

/**
 * "Create proposal" (estimates/[id]/page.tsx, shown only when the estimate
 * is approved + FR-008 ready): seeds a single starter "Good" option
 * containing every eligible (non-rejected) line at 100%-due-on-completion,
 * then redirects straight to the builder (T041) for refinement — Better/
 * Best tiers, upgrades, and the real payment schedule are all edited there,
 * never on this page. `createProposal` itself re-validates readiness/terms
 * atomically — this is a convenience default, not a second source of truth.
 */
export async function createProposalFromEstimateAction(formData: FormData): Promise<void> {
  const session = await requireSessionOrRedirectToSignIn();
  const estimateId = String(formData.get("estimateId") ?? "");

  const result = await getWithLines(session, estimateId);
  if (!result) {
    redirect(`/estimates/${estimateId}`);
  }
  // THE SAME SET THE BUILDER OFFERS, and for the same reason: a tier is one
  // fixed price and its total is the sum of the lines it contains, so an
  // alternate, an optional item, a unit-price rate or a note cannot be in
  // one (`eligibleForProposalOption`). Seeding them here would hand
  // `createProposal` a starter option it refuses by name — an error message
  // where a working proposal should be.
  const eligibleLineIds = result.lines
    .filter((line) => line.reviewState !== "rejected" && eligibleForProposalOption(line.lineType))
    .map((line) => line.id);
  if (eligibleLineIds.length === 0) {
    redirect(
      `/estimates/${estimateId}?error=${encodeURIComponent(
        "Add at least one standard or allowance line before creating a proposal — alternates, optional items, unit prices and notes belong to the bid form.",
      )}`,
    );
  }

  let created;
  try {
    created = await createProposal(session, estimateId, {
      options: [{ tier: "good", title: "Good", includedLineIds: eligibleLineIds, upgradeLineIds: [] }],
      paymentSchedule: [{ label: "Due on completion", percentBps: 10_000 }],
    });
  } catch (err) {
    if (err instanceof ProposalDomainError) {
      redirect(`/estimates/${estimateId}?error=${encodeURIComponent(err.message)}`);
    }
    throw err;
  }

  revalidatePath(`/estimates/${estimateId}`);
  revalidatePath("/proposals");
  redirect(`/proposals/${created.id}`);
}
