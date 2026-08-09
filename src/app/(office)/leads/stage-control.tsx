"use client";

import { moveLeadStageAction } from "./actions";

/**
 * Shared per-card stage-move control (polish audit C7). One CLIENT
 * component means the server-action reference is serialized ONCE into the
 * client bundle instead of a distinct action-id hidden input per card —
 * previously every card carried its own RSC-rendered `<form>` + 8-option
 * `<select>`, ~2000 forms / ~16000 options at 2k leads, megabytes of HTML
 * on the one board a contractor lives in all day.
 *
 * Accessible names (C7's fix text, verbatim — the design group inherits
 * this labeling in its I15 pass): the select carries
 * `aria-label={`Stage for ${customerName}`}` and the submit
 * `aria-label={`Move ${customerName}`}`, so N cards never render N
 * identical unnamed comboboxes/buttons.
 */
export interface StageOption {
  value: string;
  label: string;
}

const SELECT_CLASS =
  "w-full rounded-default border border-muted bg-background px-1.5 py-1 text-xs focus-visible:outline focus-visible:outline-2 focus-visible:outline-accent";

export function StageMoveControl({
  leadId,
  customerName,
  currentStage,
  stages,
}: {
  leadId: string;
  customerName: string;
  currentStage: string;
  stages: StageOption[];
}) {
  return (
    <form action={moveLeadStageAction} className="flex items-center gap-1">
      <input type="hidden" name="leadId" value={leadId} />
      <select name="stage" defaultValue={currentStage} aria-label={`Stage for ${customerName}`} className={SELECT_CLASS}>
        {stages.map((s) => (
          <option key={s.value} value={s.value}>
            {s.label}
          </option>
        ))}
      </select>
      <button
        type="submit"
        aria-label={`Move ${customerName}`}
        className="shrink-0 rounded-default border border-muted px-1.5 py-1 text-[10px] font-medium hover:bg-muted focus-visible:outline focus-visible:outline-2 focus-visible:outline-accent"
      >
        Move
      </button>
    </form>
  );
}
