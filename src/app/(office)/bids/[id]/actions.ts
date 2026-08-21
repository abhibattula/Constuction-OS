"use server";

import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import { z } from "zod";
import { SCOPE_STATEMENT_KINDS, type ScopeStatementKind } from "@/db/schema/bidding";
import { enqueueBidPackageDeliver } from "@/jobs/bidding";
import { AuthError, requireSession } from "@/lib/auth";
import {
  acknowledgeAddendum,
  addScopeStatement,
  attachEstimate,
  beginBidding,
  BidDomainError,
  recordAddendum,
  recordBidDelivery,
  recordBidNoBid,
  recordOutcome,
  recordSubcontract,
  removeScopeStatement,
  reopenMissedBidPackage,
  reorderScopeStatements,
  submitBid,
  updateScopeStatement,
  listScopeStatements,
} from "@/modules/bidding";
import { renderBidDocument } from "@/modules/bidding/render";

/**
 * Server actions for the bid package detail page (T071/T073/T074). Every
 * action: requireSession -> zod-parse -> domain call -> revalidatePath ->
 * redirect; a `BidDomainError` becomes a `?error=` redirect back to the
 * package, which is how the SUBMIT refusal — including the deliberate
 * "no compliance store to consult" refusal that stands until group I lands
 * T093 — reaches the person who pressed the button, verbatim.
 *
 * THE DOCUMENT HASH IS NEVER CALLER-SUPPLIED. `submitBidAction` and the
 * re-send assemble the document server-side (T069's one renderer) and hash
 * what they assembled, so the recorded hash pins the document that actually
 * existed at that moment — a form field carrying a hash would let the two
 * drift apart.
 */

function path(bidPackageId: string): string {
  return `/bids/${bidPackageId}`;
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

function redirectWithError(bidPackageId: string, message: string): never {
  redirect(`${path(bidPackageId)}?error=${encodeURIComponent(message)}`);
}

/** Run one domain call; turn its refusal into the page's `?error=` redirect. */
async function domain<T>(bidPackageId: string, fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (err) {
    if (err instanceof BidDomainError) {
      redirectWithError(bidPackageId, err.message);
    }
    throw err;
  }
}

function idOf(formData: FormData): string {
  return String(formData.get("bidPackageId") ?? "");
}

function done(bidPackageId: string): never {
  revalidatePath(path(bidPackageId));
  redirect(path(bidPackageId));
}

export async function beginBiddingAction(formData: FormData): Promise<void> {
  const session = await requireSessionOrRedirectToSignIn();
  const bidPackageId = idOf(formData);
  await domain(bidPackageId, () => beginBidding(session, { bidPackageId }));
  done(bidPackageId);
}

export async function recordBidNoBidAction(formData: FormData): Promise<void> {
  const session = await requireSessionOrRedirectToSignIn();
  const bidPackageId = idOf(formData);
  const reason = String(formData.get("reason") ?? "").trim();
  if (!reason) redirectWithError(bidPackageId, "A no-bid decision needs a reason.");
  await domain(bidPackageId, () => recordBidNoBid(session, { bidPackageId, reason }));
  done(bidPackageId);
}

export async function attachEstimateAction(formData: FormData): Promise<void> {
  const session = await requireSessionOrRedirectToSignIn();
  const bidPackageId = idOf(formData);
  const parsed = z.string().uuid().safeParse(formData.get("estimateId"));
  if (!parsed.success) redirectWithError(bidPackageId, "Choose an approved estimate to attach.");
  await domain(bidPackageId, () => attachEstimate(session, { bidPackageId, estimateId: parsed.data }));
  done(bidPackageId);
}

function scopeKindOf(formData: FormData, bidPackageId: string): ScopeStatementKind {
  const kind = String(formData.get("kind") ?? "");
  if (!(SCOPE_STATEMENT_KINDS as readonly string[]).includes(kind)) {
    redirectWithError(bidPackageId, "Unknown scope statement kind.");
  }
  return kind as ScopeStatementKind;
}

export async function addScopeStatementAction(formData: FormData): Promise<void> {
  const session = await requireSessionOrRedirectToSignIn();
  const bidPackageId = idOf(formData);
  const kind = scopeKindOf(formData, bidPackageId);
  const body = String(formData.get("body") ?? "").trim();
  if (!body) redirectWithError(bidPackageId, "A scope statement cannot be empty.");
  await domain(bidPackageId, () => addScopeStatement(session, { bidPackageId, kind, body }));
  done(bidPackageId);
}

export async function updateScopeStatementAction(formData: FormData): Promise<void> {
  const session = await requireSessionOrRedirectToSignIn();
  const bidPackageId = idOf(formData);
  const scopeStatementId = String(formData.get("scopeStatementId") ?? "");
  const body = String(formData.get("body") ?? "").trim();
  if (!body) redirectWithError(bidPackageId, "A scope statement cannot be empty.");
  await domain(bidPackageId, () => updateScopeStatement(session, { scopeStatementId, body }));
  done(bidPackageId);
}

export async function removeScopeStatementAction(formData: FormData): Promise<void> {
  const session = await requireSessionOrRedirectToSignIn();
  const bidPackageId = idOf(formData);
  const scopeStatementId = String(formData.get("scopeStatementId") ?? "");
  await domain(bidPackageId, () => removeScopeStatement(session, { scopeStatementId }));
  done(bidPackageId);
}

/**
 * Move one statement up or down within its collection. The domain's reorder
 * takes the WHOLE permutation (a partial reorder leaves rows on positions
 * the assignment is about to claim), so this action reads the current order
 * and hands back the swap.
 */
export async function moveScopeStatementAction(formData: FormData): Promise<void> {
  const session = await requireSessionOrRedirectToSignIn();
  const bidPackageId = idOf(formData);
  const kind = scopeKindOf(formData, bidPackageId);
  const scopeStatementId = String(formData.get("scopeStatementId") ?? "");
  const direction = String(formData.get("direction") ?? "");
  if (direction !== "up" && direction !== "down") {
    redirectWithError(bidPackageId, "A statement moves up or down.");
  }

  await domain(bidPackageId, async () => {
    const grouped = await listScopeStatements(session, bidPackageId);
    const ordered = grouped[kind].map((row) => row.id);
    const index = ordered.indexOf(scopeStatementId);
    const target = direction === "up" ? index - 1 : index + 1;
    if (index < 0 || target < 0 || target >= ordered.length) {
      return; // already at the edge — nothing to reorder, nothing to audit
    }
    [ordered[index], ordered[target]] = [ordered[target]!, ordered[index]!];
    await reorderScopeStatements(session, { bidPackageId, kind, orderedIds: ordered });
  });
  done(bidPackageId);
}

export async function recordAddendumAction(formData: FormData): Promise<void> {
  const session = await requireSessionOrRedirectToSignIn();
  const bidPackageId = idOf(formData);
  const number = String(formData.get("number") ?? "").trim();
  const summary = String(formData.get("summary") ?? "").trim();
  const issuedOn = String(formData.get("issuedOn") ?? "").trim();
  if (!number || !summary) {
    redirectWithError(bidPackageId, "An addendum needs the number the GC put on it and a summary of what changed.");
  }
  await domain(bidPackageId, () =>
    recordAddendum(session, { bidPackageId, number, summary, issuedOn: issuedOn || null }),
  );
  done(bidPackageId);
}

export async function acknowledgeAddendumAction(formData: FormData): Promise<void> {
  const session = await requireSessionOrRedirectToSignIn();
  const bidPackageId = idOf(formData);
  const addendumId = String(formData.get("addendumId") ?? "");
  await domain(bidPackageId, () => acknowledgeAddendum(session, { addendumId }));
  done(bidPackageId);
}

const submitSchema = z.object({
  method: z.enum(["download", "email"]),
  recipient: z
    .string()
    .trim()
    .optional()
    .transform((value) => (value ? value : null)),
});

/**
 * Submit the bid (owner/office — the domain refuses anyone else). The
 * document is assembled and hashed HERE, and for an email the delivery job
 * is enqueued AFTER the submission committed — the attempt row is durable
 * first, so a lost enqueue leaves an honest "believed sent, no provider
 * outcome" history rather than a lost submission.
 */
export async function submitBidAction(formData: FormData): Promise<void> {
  const session = await requireSessionOrRedirectToSignIn();
  const bidPackageId = idOf(formData);
  const parsed = submitSchema.safeParse({
    method: formData.get("method"),
    recipient: formData.get("recipient") ?? undefined,
  });
  if (!parsed.success) redirectWithError(bidPackageId, "Choose how the bid goes out — a download, or an email with its recipient.");

  const { bidDeliveryId, method } = await domain(bidPackageId, async () => {
    const { documentHash } = await renderBidDocument(session, bidPackageId);
    const result = await submitBid(session, {
      bidPackageId,
      method: parsed.data.method,
      recipient: parsed.data.recipient,
      documentHash,
    });
    return { bidDeliveryId: result.bidDeliveryId, method: parsed.data.method };
  });

  if (method === "email") {
    await enqueueBidPackageDeliver({ companyId: session.companyId, bidPackageId, bidDeliveryId });
  }
  done(bidPackageId);
}

/** A further email of the already-submitted document (FR-029e) — owner/office, because the recipient is free text. */
export async function resendBidEmailAction(formData: FormData): Promise<void> {
  const session = await requireSessionOrRedirectToSignIn();
  const bidPackageId = idOf(formData);
  const recipient = String(formData.get("recipient") ?? "").trim();
  if (!recipient) redirectWithError(bidPackageId, "An emailed bid needs its recipient.");

  const bidDeliveryId = await domain(bidPackageId, async () => {
    const { documentHash } = await renderBidDocument(session, bidPackageId);
    const result = await recordBidDelivery(session, { bidPackageId, method: "email", recipient, documentHash });
    return result.bidDeliveryId;
  });

  await enqueueBidPackageDeliver({ companyId: session.companyId, bidPackageId, bidDeliveryId });
  done(bidPackageId);
}

const outcomeSchema = z.object({
  outcome: z.enum(["awarded", "lost", "no_decision"]),
  subcontractValueDollars: z
    .string()
    .trim()
    .optional()
    .transform((value) => (value ? Math.round(Number(value) * 100) : null)),
  subcontractExecutedOn: z
    .string()
    .trim()
    .optional()
    .transform((value) => (value ? value : null)),
});

export async function recordOutcomeAction(formData: FormData): Promise<void> {
  const session = await requireSessionOrRedirectToSignIn();
  const bidPackageId = idOf(formData);
  const parsed = outcomeSchema.safeParse({
    outcome: formData.get("outcome"),
    subcontractValueDollars: formData.get("subcontractValueDollars") ?? undefined,
    subcontractExecutedOn: formData.get("subcontractExecutedOn") ?? undefined,
  });
  if (!parsed.success) redirectWithError(bidPackageId, "Record the outcome as awarded, lost, or no decision.");
  await domain(bidPackageId, () =>
    recordOutcome(session, {
      bidPackageId,
      outcome: parsed.data.outcome,
      subcontractValueCents: parsed.data.subcontractValueDollars,
      subcontractExecutedOn: parsed.data.subcontractExecutedOn,
    }),
  );
  done(bidPackageId);
}

export async function recordSubcontractAction(formData: FormData): Promise<void> {
  const session = await requireSessionOrRedirectToSignIn();
  const bidPackageId = idOf(formData);
  const valueRaw = String(formData.get("valueDollars") ?? "").trim();
  const executedOn = String(formData.get("executedOn") ?? "").trim();
  const valueCents = valueRaw ? Math.round(Number(valueRaw) * 100) : NaN;
  if (!Number.isFinite(valueCents) || !executedOn) {
    redirectWithError(bidPackageId, "A subcontract is recorded as its value and its execution date, both read off the document the GC sent.");
  }
  await domain(bidPackageId, () => recordSubcontract(session, { bidPackageId, valueCents, executedOn }));
  done(bidPackageId);
}

export async function reopenMissedBidPackageAction(formData: FormData): Promise<void> {
  const session = await requireSessionOrRedirectToSignIn();
  const bidPackageId = idOf(formData);
  const reason = String(formData.get("reason") ?? "").trim();
  const dueAtRaw = String(formData.get("dueAt") ?? "").trim();
  const dueAt = new Date(dueAtRaw);
  if (!dueAtRaw || Number.isNaN(dueAt.getTime())) {
    redirectWithError(bidPackageId, "Reopening needs the new date and time the GC named.");
  }
  await domain(bidPackageId, () => reopenMissedBidPackage(session, { bidPackageId, dueAt, reason }));
  done(bidPackageId);
}
