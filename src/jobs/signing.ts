import { eq } from "drizzle-orm";
import type { Database } from "@/db";
import { withoutTenant } from "@/db";
import { contract } from "@/db/schema/contract";
import { webhookEvent } from "@/db/schema/webhook-events";
import { getSignatureRequestState } from "@/integrations/sign";
import { extractSignEventFields, type SignEventFields } from "@/integrations/webhook-verify";
import { captureError } from "@/lib/observability";
import { finalizeSignature, markSigningStuck } from "@/modules/contract/sign";
import { inngest } from "./client";
import { WEBHOOK_EVENTS } from "./events";

/**
 * Dropbox Sign webhook finalize job (T049) — consumes
 * `webhook/sign.received` (enqueued by src/app/api/webhooks/sign/route.ts
 * after signature verification + durable intake). Per
 * src/integrations/webhook-verify.ts's `verifySignSignature` docstring, a
 * validly-signed callback proves Dropbox Sign produced this payload at SOME
 * point — never that the signature request is STILL in that state. This
 * job therefore NEVER trusts `webhook_events.payload`'s own
 * `is_complete`/`is_declined` fields for what happened; the payload is only
 * used to find WHICH signature request to re-fetch (`event_type` +
 * `signature_request_id`), and the CURRENT state is always re-fetched fresh
 * from the Dropbox Sign API (`getSignatureRequestState`) before anything is
 * written. Finalization itself goes through `finalizeSignature`
 * (src/modules/contract/sign.ts) — the SAME function the native-fallback
 * signing path calls, so this is genuinely one finalize code path
 * regardless of provider.
 */

export interface SigningReceivedData {
  webhookEventId: string;
}

interface ResolvedSignEvent {
  contractRow: typeof contract.$inferSelect;
  fields: SignEventFields & { signatureRequestId: string; eventType: string };
}

/**
 * Loads the persisted webhook_events row, extracts the fields needed to
 * re-fetch, and finds the `contract` row this signature request belongs to
 * (`contract.sign_provider_ref`). Returns `null` for anything not
 * actionable: a missing webhook_events row, an event type this app doesn't
 * finalize on (only `signature_request_signed`/`signature_request_declined`
 * — other Dropbox Sign event types, e.g. `signature_request_viewed`, are
 * intake-durable per T085 but have nothing for this job to DO), or a
 * signature request this app never initiated (no matching `contract.
 * sign_provider_ref` — including the narrow race where a contract's
 * `sign_provider_ref` hasn't committed yet; safe to let Inngest's normal
 * delivery retry catch that).
 */
async function resolveContractForSignEvent(webhookEventId: string, db?: Database): Promise<ResolvedSignEvent | null> {
  const [eventRow] = await withoutTenant(
    (tx) => tx.select().from(webhookEvent).where(eq(webhookEvent.id, webhookEventId)).limit(1),
    db,
  );
  if (!eventRow) return null;

  const fields = extractSignEventFields(eventRow.payload);
  if (!fields.signatureRequestId || !fields.eventType) return null;
  if (fields.eventType !== "signature_request_signed" && fields.eventType !== "signature_request_declined") {
    return null;
  }

  const [contractRow] = await withoutTenant(
    (tx) => tx.select().from(contract).where(eq(contract.signProviderRef, fields.signatureRequestId!)).limit(1),
    db,
  );
  if (!contractRow) return null;

  return { contractRow, fields: fields as ResolvedSignEvent["fields"] };
}

export type RunSigningFinalizeResult =
  | { status: "signed" }
  | { status: "declined" }
  | { status: "already_finalized" }
  | { status: "skipped-not-actionable" }
  | { status: "stuck"; reason: string };

/**
 * Core finalize logic (mirrors src/jobs/geocode.ts's `runGeocodeProperty` /
 * src/jobs/estimate-draft.ts's `runEstimateDraft` pattern: no Inngest
 * `step` wrapper, so a plain unit test can drive it directly with
 * `getSignatureRequestState` mocked).
 *
 * TWO distinct "stuck" triggers per events.md's failure-mode contract
 * ("the job exhausts retries OR the API re-fetch says unsigned/error"):
 *   1. `getSignatureRequestState` THROWS (network/API error) — that is
 *      NOT caught here; it propagates so Inngest's own function-level
 *      retries (see `signingFinalize` below) apply. Only once those are
 *      exhausted does `onFailure` mark the visible failure state.
 *   2. `getSignatureRequestState` resolves successfully but reports
 *      `"pending"` despite a signed/declined callback having fired — an
 *      inconsistent state that retrying will not fix (the callback already
 *      told Dropbox Sign's own webhook delivery this happened; re-querying
 *      again is not the fix). Marked stuck IMMEDIATELY, no retry.
 */
export async function runSigningFinalize(data: SigningReceivedData, db?: Database): Promise<RunSigningFinalizeResult> {
  const resolved = await resolveContractForSignEvent(data.webhookEventId, db);
  if (!resolved) {
    return { status: "skipped-not-actionable" };
  }
  const { contractRow, fields } = resolved;

  const state = await getSignatureRequestState(fields.signatureRequestId);

  if (state.status === "signed") {
    const outcome = await finalizeSignature(
      {
        outcome: "signed",
        contractId: contractRow.id,
        signerName: state.signer?.name ?? "Unknown signer",
        signerContact: state.signer?.email ?? "unknown",
        providerAuditRef: fields.signatureRequestId,
        signedAt: state.signedAt ?? undefined,
      },
      db,
    );
    if (outcome.status === "signed" || outcome.status === "already_finalized") {
      return { status: outcome.status };
    }
    if (outcome.status === "conflict") {
      // Fix round 2, Finding 3 (mirror case): raced with a concurrent
      // createProposal supersede. finalizeSignature already wrote the
      // sign_failed event + notified — do NOT call markSigningStuck again
      // (that would double-log).
      return { status: "stuck", reason: "proposal was superseded before finalize could complete" };
    }
    // Should be unreachable (contractRow was just loaded above) — defensive.
    await markSigningStuck(contractRow.id, `finalize returned unexpected outcome "${outcome.status}"`, db);
    return { status: "stuck", reason: outcome.status };
  }

  if (state.status === "declined") {
    const outcome = await finalizeSignature(
      { outcome: "declined", contractId: contractRow.id, declineReason: state.declineReason, providerAuditRef: fields.signatureRequestId },
      db,
    );
    if (outcome.status === "declined" || outcome.status === "already_finalized") {
      return { status: outcome.status };
    }
    if (outcome.status === "conflict") {
      return { status: "stuck", reason: "proposal was superseded before finalize could complete" };
    }
    await markSigningStuck(contractRow.id, `finalize returned unexpected outcome "${outcome.status}"`, db);
    return { status: "stuck", reason: outcome.status };
  }

  const reason =
    "Dropbox Sign API re-fetch reported the signature request as still pending after a signed/declined callback.";
  await markSigningStuck(contractRow.id, reason, db);
  return { status: "stuck", reason };
}

/** Last-resort visible-failure write once Inngest's own retries are exhausted (trigger 1 above) — called from `signingFinalize`'s `onFailure`. Never throws. */
async function markStuckAfterRetriesExhausted(webhookEventId: string, db?: Database): Promise<void> {
  try {
    const resolved = await resolveContractForSignEvent(webhookEventId, db);
    if (!resolved) return;
    await markSigningStuck(
      resolved.contractRow.id,
      "The signing confirmation job could not complete after repeated attempts — Dropbox Sign may be unreachable.",
      db,
    );
  } catch (error) {
    captureError(error, { webhookEventId, stage: "signing-finalize-mark-stuck-after-retries" });
  }
}

/** Real event wiring (registered in src/app/api/inngest/route.ts). `retries: 4` gives transient Dropbox Sign API failures room to resolve on their own before `onFailure` writes the visible "signing needs attention" state. */
export const signingFinalize = inngest.createFunction(
  {
    id: "signing-finalize",
    triggers: [{ event: WEBHOOK_EVENTS.signReceived }],
    retries: 4,
    onFailure: async ({ event }) => {
      const original = event.data.event.data as SigningReceivedData;
      await markStuckAfterRetriesExhausted(original.webhookEventId);
    },
  },
  async ({ event, logger }) => {
    const result = await runSigningFinalize(event.data as SigningReceivedData);
    logger.info("signing-finalize: done", { ...event.data, ...result });
    return result;
  },
);
