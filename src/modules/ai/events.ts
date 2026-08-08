// SERVER-ONLY MODULE: writes ai_event rows via withCompany. Under plain
// Vitest/Node the `server-only` specifier is aliased to an empty stub —
// see vitest.config.ts.
import "server-only";

import { eq } from "drizzle-orm";
import type { Database } from "@/db";
import { withCompany } from "@/db";
import { aiEvent, type AiEventDisposition, type AiEventKind } from "@/db/schema/ai";
import type { Session } from "@/lib/auth";

export interface CreatePendingAiEventParams {
  companyId: string;
  kind: AiEventKind;
  model: string;
  inputHash: string;
  inputRefs: unknown;
}

/**
 * Insert the `pending` ai_event row BEFORE the model is ever called
 * (constitution II — every AI output is governed from the moment the
 * attempt starts, not just once it succeeds). Returns the new row's id.
 *
 * `db` is injectable for tests (pglite); defaults to the app database via
 * `withCompany`.
 */
export async function createPendingAiEvent(
  params: CreatePendingAiEventParams,
  db?: Database,
): Promise<string> {
  return withCompany(
    params.companyId,
    async (tx) => {
      const [row] = await tx
        .insert(aiEvent)
        .values({
          companyId: params.companyId,
          kind: params.kind,
          model: params.model,
          inputHash: params.inputHash,
          inputRefs: params.inputRefs,
          disposition: "pending",
        })
        .returning({ id: aiEvent.id });
      return row!.id;
    },
    db,
  );
}

export interface CompleteAiEventParams {
  companyId: string;
  aiEventId: string;
  output: unknown;
  confidenceSummary?: string;
  sources?: unknown;
  latencyMs: number;
  tokenUsage: unknown;
}

/** Fill in a pending ai_event row once the model call has completed. */
export async function completeAiEvent(params: CompleteAiEventParams, db?: Database): Promise<void> {
  await withCompany(
    params.companyId,
    (tx) =>
      tx
        .update(aiEvent)
        .set({
          output: params.output,
          confidenceSummary: params.confidenceSummary ?? null,
          sources: params.sources ?? null,
          latencyMs: params.latencyMs,
          tokenUsage: params.tokenUsage,
        })
        .where(eq(aiEvent.id, params.aiEventId)),
    db,
  );
}

/**
 * Record a human's review outcome for an ai_event (constitution II: every
 * AI output stays labeled until a human verifies it). `session` supplies
 * both the tenant context (`withCompany`) and the reviewing user
 * (`disposition_by`).
 */
export async function recordDisposition(
  session: Session,
  aiEventId: string,
  disposition: AiEventDisposition,
  db?: Database,
): Promise<void> {
  await withCompany(
    session.companyId,
    (tx) =>
      tx
        .update(aiEvent)
        .set({ disposition, dispositionBy: session.userId })
        .where(eq(aiEvent.id, aiEventId)),
    db,
  );
}
