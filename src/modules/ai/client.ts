// SERVER-ONLY MODULE: touches ANTHROPIC_API_KEY (a secret) and the
// database. Under plain Vitest/Node the `server-only` specifier is aliased
// to an empty stub — see vitest.config.ts.
import "server-only";

import { createHash } from "node:crypto";
import Anthropic from "@anthropic-ai/sdk";
import type { z } from "zod";
import type { Database } from "@/db";
import type { AiEventKind } from "@/db/schema/ai";
import { env, hasIntegration } from "@/lib/env";
import type { Session } from "@/lib/auth";
import { captureError } from "@/lib/observability";
import { completeAiEvent, createPendingAiEvent } from "./events";

/**
 * Thrown when `aiCall` is invoked without `ANTHROPIC_API_KEY` configured.
 * Callers MUST catch this and fall back to the manual path (constitution
 * II: "Every AI flow MUST degrade to a fully working manual path") — it is
 * never a bug for this to be thrown, just an unconfigured integration.
 */
export class AiUnavailableError extends Error {
  constructor(message = 'AI is not configured (ANTHROPIC_API_KEY absent) — use the manual path.') {
    super(message);
    this.name = "AiUnavailableError";
  }
}

/** Default model for high-volume work (classification, drafting, mapping). */
const DEFAULT_MODEL = "claude-sonnet-5";

/**
 * One block of the user message's content, sent to the Anthropic API as its
 * own `{type: "text", text, cache_control?}` entry. `cacheControl: true`
 * marks the block as a prompt-caching breakpoint (Anthropic's
 * `cache_control: {type: "ephemeral"}`) — pipelines with a large, stable
 * prefix (e.g. estimate-draft.ts's price book catalog) put that content in
 * its own cached block, ahead of the per-request instruction block.
 */
export interface AiCallContentBlock {
  text: string;
  cacheControl?: boolean;
}

export interface AiCallParams<TOutput> {
  /**
   * The invoking user's session — REQUIRED. Every AI call runs under the
   * caller's company RLS context and, being an ordinary session-scoped
   * action, is subject to the same role permissions the UI enforces
   * (constitution II: "AI MUST enforce the same role permissions as the
   * UI").
   */
  session: Session;
  kind: AiEventKind;
  /**
   * Domain input for the call (JSON-serializable). Hashed into
   * `ai_event.input_hash` and stored verbatim as `ai_event.input_refs`,
   * then sent to the model as the user message content — UNLESS
   * `contentBlocks` is given (below), in which case `input` is used only
   * for the hash/refs and `contentBlocks` becomes the actual wire content.
   */
  input: unknown;
  /**
   * Optional structured content for the user message, in place of a single
   * `JSON.stringify(input)` string — e.g. a stable, prompt-cached catalog
   * block followed by a per-request instruction block. Omitted (the common
   * case) falls back to the original single-string behavior.
   */
  contentBlocks?: AiCallContentBlock[];
  /** Validated against the model's parsed JSON output before it is trusted. */
  schema: z.ZodType<TOutput>;
  /** Defaults to `claude-sonnet-5`; callers pass `claude-opus-5` for estimate drafting. */
  model?: string;
  /** Optional system prompt — pipelines land in later tasks; this gateway is prompt-agnostic. */
  system?: string;
  maxTokens?: number;
  /** Injectable for tests (pglite); defaults to the app database. */
  db?: Database;
}

export interface AiCallResult<TOutput> {
  aiEventId: string;
  output: TOutput;
}

/**
 * The ONLY sanctioned path to the Claude API (constitution II — implemented
 * as a data layer, not a policy). Every caller across every pipeline routes
 * through this function so no AI output can reach the product without an
 * `ai_event` row.
 *
 * Order of operations, each one load-bearing:
 *   1. Require a real session (`userId`/`companyId`/`role`) — an AI call
 *      with no accountable actor is refused outright, before anything else
 *      is checked.
 *   2. Require `ANTHROPIC_API_KEY` — if absent, throw `AiUnavailableError`
 *      immediately. No `ai_event` row is written for this case: an
 *      unconfigured integration is not a governed AI attempt, it's a
 *      capability that doesn't exist yet.
 *   3. Write the `ai_event` row FIRST, `disposition: "pending"`, under
 *      `withCompany(session.companyId, ...)` — this is the row every
 *      later step updates, so a crash between here and step 5 still
 *      leaves an honest (if incomplete) governance record instead of
 *      silence.
 *   4. Call the Anthropic SDK.
 *   5. Parse the response as JSON and validate it against `schema` —
 *      output the caller cannot trust is never returned.
 *   6. Update the `ai_event` row with the validated output, latency, and
 *      token usage.
 *
 * Never load-bearing: any failure after step 3 propagates to the caller,
 * which is expected to fall back to its manual path (constitution II) —
 * the `ai_event` row is simply left `pending`, a visible "this attempt
 * didn't finish" signal for the disposition dashboard.
 */
export async function aiCall<TOutput>(params: AiCallParams<TOutput>): Promise<AiCallResult<TOutput>> {
  const { session, kind, input, contentBlocks, schema, model = DEFAULT_MODEL, system, maxTokens = 4096, db } = params;

  if (!session?.userId || !session.companyId || !session.role) {
    throw new Error("aiCall: a session with userId, companyId, and role is required.");
  }

  if (!hasIntegration("anthropic")) {
    throw new AiUnavailableError();
  }

  const inputHash = createHash("sha256").update(JSON.stringify(input) ?? "").digest("hex");

  const aiEventId = await createPendingAiEvent(
    { companyId: session.companyId, kind, model, inputHash, inputRefs: input },
    db,
  );

  try {
    const client = new Anthropic({ apiKey: env.ANTHROPIC_API_KEY });
    const startedAt = Date.now();
    // `contentBlocks` (when given) becomes the literal wire content — each
    // block its own `{type: "text", ...}` entry, with `cache_control`
    // attached only to blocks that opted in. Otherwise, fall back to the
    // original single JSON-stringified string.
    const content = contentBlocks
      ? contentBlocks.map((block) => ({
          type: "text" as const,
          text: block.text,
          ...(block.cacheControl ? { cache_control: { type: "ephemeral" as const } } : {}),
        }))
      : JSON.stringify(input);
    const message = await client.messages.create({
      model,
      max_tokens: maxTokens,
      ...(system ? { system } : {}),
      messages: [{ role: "user", content }],
    });
    const latencyMs = Date.now() - startedAt;

    const textBlock = message.content.find(
      (block): block is Extract<typeof block, { type: "text" }> => block.type === "text",
    );
    if (!textBlock) {
      throw new Error("aiCall: model response contained no text content block.");
    }
    const output = schema.parse(JSON.parse(textBlock.text));

    await completeAiEvent(
      {
        companyId: session.companyId,
        aiEventId,
        output,
        latencyMs,
        tokenUsage: {
          inputTokens: message.usage.input_tokens,
          outputTokens: message.usage.output_tokens,
        },
      },
      db,
    );

    return { aiEventId, output };
  } catch (error) {
    captureError(error, { aiEventId, kind, model });
    throw error;
  }
}

export { recordDisposition, recordDispositionInTx } from "./events";
