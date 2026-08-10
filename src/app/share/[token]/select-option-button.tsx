"use client";

import { useId, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import type { ProposalOptionTier } from "@/modules/proposal";
import { Announce, Outcome } from "@/app/_ui/live";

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
 */
export function SelectOptionButton({ token, tier, selected, tierLabel }: SelectOptionButtonProps) {
  const router = useRouter();
  const [status, setStatus] = useState<"idle" | "submitting">("idle");
  const [failure, setFailure] = useState<Failure | null>(null);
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
        const body: ApiError = await response.json().catch(() => ({}));
        setFailure(explain(body, tierLabel));
        return;
      }
      router.refresh();
    } catch {
      setFailure(explain({}, tierLabel));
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
          <Outcome className="border border-stamp bg-stamp-wash" >
            <p id={messageId} className="flex flex-col gap-1 px-3 py-2.5">
              <span className="t-label text-stamp-text">{failure.heading}</span>
              <span className="text-sm text-ink">{failure.body}</span>
              {failure.nextStep ? <span className="text-sm text-ink-soft">{failure.nextStep}</span> : null}
            </p>
          </Outcome>
        ) : null}
      </Announce>
    </div>
  );
}

interface ApiError {
  error?: string;
  code?: string;
  state?: string;
}

interface Failure {
  heading: string;
  body: string;
  nextStep?: string;
}

/**
 * Every refusal this endpoint can produce, said the way a contractor would say
 * it standing at a kitchen table — the problem, then the next step. No HTTP
 * status, no domain code, no dead end.
 */
function explain(body: ApiError, tierLabel: string): Failure {
  switch (body.code) {
    case "signing_started":
      return {
        heading: "Signing is already under way",
        body: `Your choice was locked when signing started, so ${tierLabel} can't be picked now. This is deliberate: it makes sure the price you sign is the price you were shown.`,
        nextStep: "Ask your contractor for an updated proposal — they can send a new version with the option you want, and it arrives as a fresh link.",
      };
    case "terminal":
      return {
        heading: terminalHeading(body.state),
        body: terminalBody(body.state),
        nextStep: "Contact your contractor for a current link.",
      };
    case "rate_limited":
      return {
        heading: "Too many changes just now",
        body: "This proposal has been updated several times in the last few minutes.",
        nextStep: "Wait a minute and pick again.",
      };
    case "invalid_option":
      return {
        heading: "That option isn't on this proposal",
        body: body.error ?? `This proposal no longer has a ${tierLabel} option.`,
        nextStep: "Reload the page to see the current options, or contact your contractor.",
      };
    default:
      return {
        heading: "Couldn't record your choice",
        body: body.error ?? "Something went wrong on our side — nothing was changed.",
        nextStep: "Try again in a moment. If it keeps happening, contact your contractor.",
      };
  }
}

function terminalHeading(state?: string): string {
  if (state === "expired") return "This link has expired";
  if (state === "superseded") return "There's a newer version of this proposal";
  if (state === "declined") return "This proposal was declined";
  if (state === "signed" || state === "paid") return "This proposal is already signed";
  return "This proposal is closed";
}

function terminalBody(state?: string): string {
  if (state === "expired") return "The review window on this proposal has closed, so options can no longer be selected.";
  if (state === "superseded") return "Your contractor replaced this proposal with an updated one, so this copy is no longer live.";
  if (state === "declined") return "This proposal was declined, so options can no longer be selected.";
  if (state === "signed" || state === "paid") return "A signed proposal keeps the option that was signed for.";
  return "This proposal can no longer be changed.";
}
