"use server";

import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import { z } from "zod";
import { AuthError, requireSession } from "@/lib/auth";
import {
  PROPOSAL_OPTION_TIERS,
  ProposalDomainError,
  updateProposalOptions,
  type PaymentScheduleRow,
  type ProposalOptionInput,
} from "@/modules/proposal";
import { approveAndSend } from "@/modules/proposal/send";

/**
 * Server actions for the proposal builder (T041). Same shape as
 * src/app/(office)/estimates/[id]/actions.ts: requireSession -> parse ->
 * domain call (withCompany-scoped inside the module) -> revalidatePath.
 * `ProposalDomainError` (not ready, terms not configured, already sent,
 * invalid option/payment-schedule shape, not found/not accessible) becomes
 * a `?error=` redirect back to the builder.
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

function path(proposalId: string): string {
  return `/proposals/${proposalId}`;
}

function redirectWithError(proposalId: string, message: string): never {
  redirect(`${path(proposalId)}?error=${encodeURIComponent(message)}`);
}

/** Floor matching the builder's `MIN_PAYMENT_SCHEDULE_ROW_SLOTS` — used only when the form's own `scheduleRowCount` hidden field is missing/invalid (defensive; JS-disabled/malformed submissions still parse the first 6 slots rather than none). */
const DEFAULT_PAYMENT_SCHEDULE_ROW_SLOTS = 6;

function isChecked(formData: FormData, name: string): boolean {
  return formData.get(name) === "on";
}

/**
 * Reads the line x tier checkbox matrix: for each of the three fixed tiers,
 * an option exists only if it has a non-empty title AND at least one
 * included line — an empty tier column is simply not submitted as an
 * option, so the builder naturally supports 1, 2, or 3 active tiers.
 */
function parseOptionsFromForm(formData: FormData, lineIds: string[]): ProposalOptionInput[] {
  const options: ProposalOptionInput[] = [];
  for (const tier of PROPOSAL_OPTION_TIERS) {
    const title = String(formData.get(`title-${tier}`) ?? "").trim();
    if (!title) continue;
    const description = String(formData.get(`description-${tier}`) ?? "").trim();
    const includedLineIds = lineIds.filter((id) => isChecked(formData, `included-${tier}-${id}`));
    const upgradeLineIds = lineIds.filter((id) => isChecked(formData, `upgrade-${tier}-${id}`));
    if (includedLineIds.length === 0) continue;
    options.push({ tier, title, description: description || null, includedLineIds, upgradeLineIds });
  }
  return options;
}

/**
 * Each row slot accepts EITHER a percent OR a dollar amount (never both —
 * percent wins if somehow both are filled in); a slot with no label is
 * dropped. Reads the ACTUAL number of slots this render produced from the
 * `scheduleRowCount` hidden field (code review fix round 1, Finding 3) —
 * the builder renders more than the default 6 when an existing schedule is
 * longer, and a hardcoded slot count here would silently truncate it back
 * down to 6 on save.
 */
function parsePaymentScheduleFromForm(formData: FormData): PaymentScheduleRow[] {
  const rowCountRaw = Number(formData.get("scheduleRowCount"));
  const rowCount = Number.isInteger(rowCountRaw) && rowCountRaw > 0 ? rowCountRaw : DEFAULT_PAYMENT_SCHEDULE_ROW_SLOTS;

  const rows: PaymentScheduleRow[] = [];
  for (let i = 0; i < rowCount; i++) {
    const label = String(formData.get(`schedule-label-${i}`) ?? "").trim();
    if (!label) continue;
    const percentRaw = String(formData.get(`schedule-percent-${i}`) ?? "").trim();
    const amountRaw = String(formData.get(`schedule-amount-${i}`) ?? "").trim();
    if (percentRaw !== "") {
      rows.push({ label, percentBps: Math.round(Number(percentRaw) * 100) });
    } else if (amountRaw !== "") {
      rows.push({ label, amountCents: Math.round(Number(amountRaw) * 100) });
    }
  }
  return rows;
}

export async function saveOptionsAction(formData: FormData): Promise<void> {
  const session = await requireSessionOrRedirectToSignIn();
  const proposalId = String(formData.get("proposalId") ?? "");
  const lineIds = String(formData.get("lineIds") ?? "")
    .split(",")
    .filter(Boolean);

  const options = parseOptionsFromForm(formData, lineIds);
  const paymentSchedule = parsePaymentScheduleFromForm(formData);

  if (options.length === 0) {
    redirectWithError(proposalId, "Add at least one option with a title and at least one included line.");
  }
  if (paymentSchedule.length === 0) {
    redirectWithError(proposalId, "Add at least one payment schedule row.");
  }

  try {
    await updateProposalOptions(session, proposalId, { options, paymentSchedule });
  } catch (err) {
    if (err instanceof ProposalDomainError) {
      redirectWithError(proposalId, err.message);
    }
    if (err instanceof z.ZodError) {
      redirectWithError(proposalId, "Some fields were invalid — check the highlighted rows.");
    }
    throw err;
  }

  revalidatePath(path(proposalId));
  redirect(path(proposalId));
}

/**
 * FR-016 human gate (T042): the ONLY UI entry point that calls
 * `approveAndSend`. The builder page requires a `confirm=1` query param
 * (set by a distinct "confirm" link, not the initial button) before this
 * form even renders — see proposals/[id]/page.tsx — so this action itself
 * has no separate confirmation step to perform; by the time it runs, a human
 * has already seen and clicked through an explicit confirmation screen.
 */
export async function approveAndSendAction(formData: FormData): Promise<void> {
  const session = await requireSessionOrRedirectToSignIn();
  const proposalId = String(formData.get("proposalId") ?? "");

  try {
    await approveAndSend(session, proposalId);
  } catch (err) {
    if (err instanceof ProposalDomainError) {
      redirectWithError(proposalId, err.message);
    }
    throw err;
  }

  revalidatePath(path(proposalId));
  revalidatePath("/proposals");
  redirect(`${path(proposalId)}?sent=1`);
}
