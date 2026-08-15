"use client";

import { useId, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import type { ProposalOptionTier } from "@/modules/proposal";
import { Announce, Outcome } from "@/app/_ui/live";
import { explainShareFailure, ShareFailureBody, type ShareApiError, type ShareFailure } from "./failure";

interface SelectOptionButtonProps {
  token: string;
  tier: ProposalOptionTier;
  selected: boolean;
  tierLabel: string;
}

/**
 * Client "Select this option" affordance (T046/T047): POSTs to
 * `/api/share/[token]/select-option`, then `router.refresh()` so the server
 * component re-resolves the share token and reflects the new `selected`
 * state. Progressive enhancement note: this is the one interactive affordance
 * on the share page that genuinely needs JS — everything else (viewing the
 * proposal, reading terms) already works without it.
 *
 * INHERITED UX DEFECT, fixed here (Group O adversarial review, deferred to the
 * design pass): once signing has started, `selectOption` refuses a re-pick.
 * The refusal is correct — it is what stops a signature from being bound to a
 * price the homeowner never saw — but it used to surface as a bare `409` with
 * no affordance and no explanation, at the exact moment of highest intent on
 * the golden money path. Now every failure the API can return says, in the
 * homeowner's own language, what happened and what to do next. The route
 * already returns `{ error, code, state }`; nothing server-side changed.
 *
 * That switch now lives in `./failure` (review P-14) — it was the only one on
 * the share flow, and its four siblings were still printing raw domain
 * sentences, `(current state: expired)` and all.
 */
export function SelectOptionButton({ token, tier, selected, tierLabel }: SelectOptionButtonProps) {
  const router = useRouter();
  const [status, setStatus] = useState<"idle" | "submitting">("idle");
  const [failure, setFailure] = useState<ShareFailure | null>(null);
  const buttonRef = useRef<HTMLButtonElement>(null);
  const messageId = useId();

  async function handleClick(): Promise<void> {
    setStatus("submitting");
    setFailure(null);
    try {
      const response = await fetch(`/api/share/${encodeURIComponent(token)}/select-option`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ tier }),
      });
      if (!response.ok) {
        const body: ShareApiError = await response.json().catch(() => ({}));
        setFailure(explainShareFailure(body, ATTEMPT(tierLabel)));
        return;
      }
      router.refresh();
    } catch {
      setFailure(explainShareFailure({}, ATTEMPT(tierLabel)));
    } finally {
      setStatus("idle");
    }
  }

  return (
    <div className="flex flex-col gap-2">
      <button
        ref={buttonRef}
        type="button"
        onClick={handleClick}
        disabled={status === "submitting" || selected}
        aria-pressed={selected}
        aria-describedby={failure ? messageId : undefined}
        className={selected ? "t-btn t-tap w-full border-2 border-ink bg-ink text-ground" : "t-btn t-tap w-full"}
      >
        {selected ? "Selected" : status === "submitting" ? "Selecting…" : "Select this option"}
      </button>

      {/* Mounted before the failure exists so the explanation is announced
          reliably, and focused when it arrives so the homeowner is standing on
          the recovery rather than on the button that just refused them. */}
      <Announce assertive>
        {failure ? (
          <Outcome className="border border-stamp bg-stamp-wash">
            <ShareFailureBody id={messageId} failure={failure} />
          </Outcome>
        ) : null}
      </Announce>
    </div>
  );
}

const ATTEMPT = (tierLabel: string) => ({
  couldNot: "record your choice",
  retry: "Try again in a moment. If it keeps happening, contact your contractor.",
  tierLabel,
});
