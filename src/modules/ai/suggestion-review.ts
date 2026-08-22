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
  /**
   * The key names a measurement field and the VALUE beside it could not be
   * read — not a number, or a number that is not finite (review J LOW 5).
   * Unreachable from a real model call, whose schema types the whole object as
   * `Record<string, number>`, and reachable from a replayed `ai_event`, which
   * is the same boundary the writer-side `line_type` check exists for.
   *
   * It is recorded rather than dropped for the reason a word we cannot read is
   * recorded: FR-042 is about telling an estimator what the model said,
   * including the parts of it the server could make no use of.
   */
  "unreadable_value",
] as const;

export const measurementSuggestionSchema = z.object({
  field: z.string(),
  /**
   * NULL when the model's value could not be read at all — `Infinity` does not
   * survive `JSON.stringify` and a non-number never belonged here, so there is
   * no number to keep. The field and the fact are what the estimator needs.
   */
  value: z.number().nullable(),
  status: z.enum(MEASUREMENT_SUGGESTION_STATUSES),
  /**
   * How many of this run's lines are held at low confidence because a
   * condition could not be evaluated for want of THIS field. Zero is a real
   * answer: the model observed something no condition reads.
   */
  heldLineCount: z.number(),
  /**
   * THE REPORT'S OWN NUMBER, when it has one — the difference between "the AI
   * agrees with you" and "the AI thinks your report is wrong" (review J, §5
   * ruling).
   *
   * `already_recorded` flattened those two into one word. They are not the
   * same fact: the second is the single most useful thing this channel can
   * tell an estimator, and it was being thrown away. Neither prices anything
   * and neither offers a swap — a choice between the number a human entered
   * and the number a model guessed, on a screen headed "the AI observed", is
   * how a verified measurement gets quietly replaced. What changes is that the
   * disagreement is now SAID.
   *
   * NULL for every other status, and for a row written before this field
   * existed.
   */
  recordedValue: z.number().nullable().default(null),
});

export const modifierSuggestionVerdictSchema = z.object({ code: z.string(), reason: z.string() });

/**
 * Why the server refused to WRITE a line the model proposed — the loudest half
 * of FR-042, and the half that had no home (review J MEDIUM 1).
 *
 * `src/jobs/estimate-draft.ts` drops a proposed line for one of these four
 * reasons and, until this shape carried them, said so only to `logger.info` in
 * the Inngest wrapper. So the model proposed ten lines, the server wrote nine
 * because one was an `allowance` — contracts/api.md §5.5's own worked example
 * — and nothing durable said which one or why. A contractor asking "why is
 * there no decking line" had no answer, while "the AI thought this roof was
 * steep and we disagreed" had one.
 */
export const DROPPED_LINE_REASONS = [
  /** No such `price_book_item` in this company's catalog, or it has been deleted. */
  "unknown_item",
  /** `base_quantity` was not a positive finite number. */
  "invalid_quantity",
  /** `base_quantity` exceeded the absolute hard ceiling, so the line was dropped rather than merely downgraded. */
  "quantity_exceeds_cap",
  /**
   * contracts/api.md §5.5: the model returned `allowance`, `alternate` or
   * `optional`. Those three are human-only — an allowance IS a dollar figure,
   * and an alternate or an optional decides what sits in the base bid.
   * Dropped rather than coerced to `standard`, because an allowance silently
   * repriced as ordinary work turns a dollar figure into billed scope.
   */
  "line_type_not_ai_assignable",
] as const;

export const droppedLineSchema = z.object({
  priceBookItemId: z.string(),
  reason: z.enum(DROPPED_LINE_REASONS),
});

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
   * awaiting a human. `status` is `awaiting_confirmation` for a field the
   * report leaves empty; a field the report already records is
   * `already_recorded` and changes nothing at all — with `recordedValue`
   * carrying the report's own number, so a contradiction can be SAID rather
   * than flattened into agreement; a key that is not a measurement field is
   * `not_a_measurement_field`; and a value that could not be read at all is
   * `unreadable_value`.
   */
  measurementSuggestions: z.array(measurementSuggestionSchema),
  /**
   * FR-042's other half: the lines the model proposed and the server REFUSED
   * to write, with the reason. `.default([])` deliberately — every row written
   * before this shape existed genuinely has no record of its dropped lines,
   * and an empty list is the honest reading of "this run's refusals were not
   * kept" for a run whose refusals were not kept.
   */
  droppedLines: z.array(droppedLineSchema).default([]),
  /**
   * How many lines the server WROTE but forced to `low` confidence because the
   * quantity was more than ten times the matching assembly formula's. Not a
   * refusal — the line is on the estimate — but it is the server disagreeing
   * with the model about a number, which is the same thing FR-042 is for.
   */
  clampedLineCount: z.number().default(0),
});

export type MeasurementSuggestionStatus = (typeof MEASUREMENT_SUGGESTION_STATUSES)[number];
export type MeasurementSuggestion = z.infer<typeof measurementSuggestionSchema>;
export type ModifierSuggestionVerdict = z.infer<typeof modifierSuggestionVerdictSchema>;
export type DroppedLineReason = (typeof DROPPED_LINE_REASONS)[number];
export type DroppedLine = z.infer<typeof droppedLineSchema>;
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
    review.measurementSuggestions.length > 0 ||
    review.droppedLines.length > 0 ||
    review.clampedLineCount > 0
  );
}

/** A refusal reason as a person says it, for the review screen. */
export function droppedLineWords(reason: DroppedLineReason): string {
  switch (reason) {
    case "unknown_item":
      return "it named a price book item that is not in your catalog (or has been deleted)";
    case "invalid_quantity":
      return "the quantity it gave was not a usable number";
    case "quantity_exceeds_cap":
      return "the quantity it gave was far beyond anything a single line can carry";
    case "line_type_not_ai_assignable":
      return "it tried to write an allowance, an alternate or an optional — those are yours to decide, not the model's";
  }
}
