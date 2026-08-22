// SERVER-ONLY MODULE: calls the AI gateway (src/modules/ai/client.ts),
// which touches ANTHROPIC_API_KEY (a secret) and the database. Under plain
// Vitest/Node the `server-only` specifier is aliased to an empty stub —
// see vitest.config.ts. Under plain `tsx` (no bundler condition mapping)
// the real package throws unconditionally — so this module must NEVER be
// imported by evals/runner.ts; see that file's docstring and
// src/modules/ai/prompts/estimate.ts's docstring for the full reasoning.
import "server-only";

import type { Database } from "@/db";
import type { Session } from "@/lib/auth";
import { aiCall } from "./client";
import {
  buildEstimateDraftPrompt,
  estimateDraftOutputSchema,
  type EstimateDraftAssembly,
  type EstimateDraftCatalogItem,
  type EstimateDraftJobType,
  type EstimateDraftLine,
  type EstimateDraftMeasurement,
  type EstimateDraftOutput,
} from "./prompts/estimate";

/** Model used for estimate drafting (group-H-brief.md binding decision 2) — Claude's strongest reasoning tier, for a task with real cost/quantity judgment calls. */
export const ESTIMATE_DRAFT_MODEL = "claude-opus-5";

export interface DraftEstimateLinesParams {
  session: Session;
  jobType: EstimateDraftJobType;
  measurement: EstimateDraftMeasurement;
  catalog: EstimateDraftCatalogItem[];
  assemblies: EstimateDraftAssembly[];
  /** Injectable for tests (pglite); defaults to the app database. */
  db?: Database;
}

export interface DraftEstimateLinesResult {
  aiEventId: string;
  lines: EstimateDraftLine[];
  /**
   * ADVISORY ONLY (contracts/api.md §5.2). Carried through so the caller can
   * evaluate every predicate itself and RECORD its verdict; never so it can
   * be trusted. Handing the caller the model's suggestions is what makes the
   * refusal auditable — before T101 the pipeline simply did not read them,
   * which is safe and leaves FR-042 with nothing to record.
   */
  modifierCodesSuggested: string[];
  /**
   * NEVER FEEDS PRICING (contracts/api.md §5.3, FR-041). A measurement value
   * the model believes it has observed. The caller turns it into a
   * suggestion for a human and holds the affected lines at low confidence;
   * it must never reach `buildFormulaValues`.
   */
  conditionsObserved: Record<string, number>;
  /** The rest of the model's judgement, carried for the ai_event record and the review UI. */
  scopeNotes: string[];
  exclusions: string[];
  unknowns: EstimateDraftOutput["unknowns"];
}

/**
 * Context -> `aiCall` -> schema-validated proposed lines (group-H-brief.md
 * binding decision 6). This is the ONE place estimate-drafting ever calls
 * the model: src/jobs/estimate-draft.ts (the real Inngest pipeline) is its
 * only production caller. It does NOT price anything — every proposed
 * line's `price_book_item_id`/`base_quantity`/`rationale`/`confidence` is
 * returned exactly as the (schema-validated) model produced it; the caller
 * is entirely responsible for server-side pricing, unknown/deleted-item
 * rejection, and quantity-sanity clamping (constitution II: AI never
 * prices — this function has no pricing logic to even get wrong).
 *
 * "Usable outside Inngest": a plain async function, no Inngest `step`
 * dependency, so it is directly callable from tests. It is NOT, however,
 * importable from evals/runner.ts's standalone `tsx` execution (this
 * module — via `aiCall` — is `server-only`-gated, which throws
 * unconditionally under plain `tsx`); the eval harness's `ai` mode instead
 * calls `buildEstimateDraftPrompt` directly and makes its own,
 * ungoverned model call — see evals/runner.ts's docstring.
 */
export async function draftEstimateLines(params: DraftEstimateLinesParams): Promise<DraftEstimateLinesResult> {
  const { system, contentBlocks, sent } = buildEstimateDraftPrompt({
    jobType: params.jobType,
    measurement: params.measurement,
    catalog: params.catalog,
    assemblies: params.assemblies,
  });

  const { aiEventId, output } = await aiCall({
    session: params.session,
    kind: "estimate_draft",
    // WHAT WENT OVER, not what came in (review J LOW 2). `aiCall` stores this
    // as `ai_event.input_refs` — the human-readable half of "what did we ask
    // the AI" — and it used to be handed the caller's own objects. The prompt
    // withholds any assembly formula that applies waste itself, so on exactly
    // the companies where that matters, the record named a formula the model
    // never saw.
    input: sent,
    schema: estimateDraftOutputSchema,
    model: ESTIMATE_DRAFT_MODEL,
    system,
    contentBlocks,
    db: params.db,
  });

  return {
    aiEventId,
    lines: output.lines,
    modifierCodesSuggested: output.modifier_codes_suggested,
    conditionsObserved: output.conditions_observed,
    scopeNotes: output.scope_notes,
    exclusions: output.exclusions,
    unknowns: output.unknowns,
  };
}
