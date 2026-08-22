import { z } from "zod";

/**
 * THE SERVER'S VERDICT ON EVERYTHING THE MODEL ONLY SUGGESTED — the shape, in
 * one place, so the job that writes it and the screen that reads it cannot
 * disagree about it.
 *
 * `src/jobs/estimate-draft.ts` builds this and stores it on
 * `ai_event.suggestion_review` (migration 0058, FR-042, contracts/api.md
 * §5.2–§5.3). It is a `jsonb` column and therefore `unknown` on the way back,
 * so the reader parses rather than casts: a row written by an older shape must
 * make a screen say less, never make it say something wrong.
 *
 * WHY IT NEEDED A HOME OF ITS OWN. The types lived inside the job, and a page
 * cannot import the job — that module's graph reaches Inngest and the
 * Anthropic client. So the governance was complete, stored, tested, and
 * unreadable by any surface: `docs/known-limitations.md` 1.36, and the reason
 * a contractor met a line held at low confidence with nothing saying why.
 */

export const MEASUREMENT_SUGGESTION_STATUSES = [
  "awaiting_confirmation",
  "already_recorded",
  "not_a_measurement_field",
] as const;

export const measurementSuggestionSchema = z.object({
  field: z.string(),
  value: z.number(),
  status: z.enum(MEASUREMENT_SUGGESTION_STATUSES),
  /**
   * How many of this run's lines are held at low confidence because a
   * condition could not be evaluated for want of THIS field. Zero is a real
   * answer: the model observed something no condition reads.
   */
  heldLineCount: z.number(),
});

export const modifierSuggestionVerdictSchema = z.object({ code: z.string(), reason: z.string() });

export const aiSuggestionReviewSchema = z.object({
  modifierCodes: z.object({
    suggested: z.array(z.string()),
    /** Suggested AND applied on at least one line, because the predicate held against the report. */
    accepted: z.array(modifierSuggestionVerdictSchema),
    /** Suggested and NOT applied to any line, with the server's own reason. */
    rejected: z.array(modifierSuggestionVerdictSchema),
    /** Applied although the model never suggested it — the other half of §5.2. */
    appliedUnsuggested: z.array(z.string()),
  }),
  /**
   * FR-041 / §5.3. Each model-observed measurement value, as a SUGGESTION
   * awaiting a human. `status` is always `awaiting_confirmation` for a field
   * the report leaves empty; a field the report already records is
   * `already_recorded` and changes nothing at all, and a key that is not a
   * measurement field is `not_a_measurement_field`.
   */
  measurementSuggestions: z.array(measurementSuggestionSchema),
});

export type MeasurementSuggestionStatus = (typeof MEASUREMENT_SUGGESTION_STATUSES)[number];
export type MeasurementSuggestion = z.infer<typeof measurementSuggestionSchema>;
export type ModifierSuggestionVerdict = z.infer<typeof modifierSuggestionVerdictSchema>;
export type AiSuggestionReview = z.infer<typeof aiSuggestionReviewSchema>;

/**
 * A measurement identifier as a person says it: `layer_count` -> "layer
 * count". Deliberately a transformation and not a lookup table — a table would
 * go stale against `MEASUREMENT_FORMULA_KEYS` silently, and every key in that
 * list is already a readable phrase with underscores in it.
 */
export function measurementFieldWords(field: string): string {
  return field.replace(/_/g, " ");
}

/**
 * Whether this review has anything to put in front of a human at all.
 *
 * An estimate whose draft suggested nothing and observed nothing produces an
 * empty review, and a block headed "what the AI suggested" over four empty
 * lists is noise on the one screen that must stay about inking lines.
 */
export function suggestionReviewHasContent(review: AiSuggestionReview): boolean {
  const { accepted, rejected, appliedUnsuggested } = review.modifierCodes;
  return (
    accepted.length > 0 ||
    rejected.length > 0 ||
    appliedUnsuggested.length > 0 ||
    review.measurementSuggestions.length > 0
  );
}
