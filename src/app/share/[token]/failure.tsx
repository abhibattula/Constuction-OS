import type { ReactNode } from "react";

/**
 * What a homeowner is told when a share-flow action is refused.
 *
 * Every share route serialises the same envelope — `{ error, code, state }`
 * (every `route.ts` under src/app/api/share/[token]/) — over four domain
 * error types:
 * `ShareActionError`, `OtpDomainError`, `SignDomainError`, `PayDomainError`.
 * Only the option picker ever translated it. The other four surfaces threw
 * `new Error(data.error)` and printed the domain sentence unmodified, seam and
 * all: `This proposal no longer accepts changes (current state: expired).`
 * reaches a homeowner who was simply composing a question as the review window
 * lapsed — no second actor required, just the wall clock (review P-14).
 *
 * So the switch lives here, keyed on `code` (and on `state` for the terminal
 * split), and every surface uses it. The shape is the one the option picker
 * established: the problem in the homeowner's own words, then the next step.
 * No HTTP status, no domain code, no dead end.
 */

export interface ShareApiError {
  error?: string;
  code?: string;
  state?: string;
}

export interface ShareFailure {
  heading: string;
  body: string;
  nextStep?: string;
}

export interface ShareAttempt {
  /** Completes "Couldn't …" — e.g. "send your question", "start signing". */
  couldNot: string;
  /** What to do when nothing more specific applies. */
  retry: string;
  /** The option picker only: which tier was just pressed. */
  tierLabel?: string;
}

export function explainShareFailure(payload: ShareApiError, attempt: ShareAttempt): ShareFailure {
  const thing = attempt.tierLabel ?? "this";

  switch (payload.code) {
    case "signing_started":
      return {
        heading: "Signing is already under way",
        body: `Your choice was locked when signing started, so ${thing} can't be picked now. This is deliberate: it makes sure the price you sign is the price you were shown.`,
        nextStep:
          "Ask your contractor for an updated proposal — they can send a new version with the option you want, and it arrives as a fresh link.",
      };

    case "terminal":
    case "proposal_superseded":
      return {
        heading: terminalHeading(payload.state ?? (payload.code === "proposal_superseded" ? "superseded" : undefined)),
        body: terminalBody(payload.state ?? (payload.code === "proposal_superseded" ? "superseded" : undefined)),
        nextStep: "Contact your contractor for a current link.",
      };

    case "not_found":
      return {
        heading: "This link is not available",
        body: "It may have expired, been replaced, or the address may have been mistyped.",
        nextStep: "Contact your contractor for a fresh link.",
      };

    case "rate_limited":
      return {
        heading: "Too many tries just now",
        body: "This proposal has been acted on several times in the last few minutes.",
        nextStep: "Wait a minute and try again.",
      };

    case "invalid_option":
      return {
        heading: "That option isn't on this proposal",
        body: payload.error ?? `This proposal no longer has a ${thing} option.`,
        nextStep: "Reload the page to see the current options, or contact your contractor.",
      };

    case "invalid_message":
      return {
        heading: "That message can't be sent",
        body: payload.error ?? "Your message was empty or too long.",
        nextStep: "Shorten it and send again.",
      };

    case "wrong_state":
      return {
        heading: "There's a step to do first",
        body: payload.error ?? "Something else has to happen before this can.",
        nextStep: "Reload the page — it will show you what's next.",
      };

    case "invalid_code":
      return {
        heading: "That code didn't match",
        body: payload.error ?? "The verification code you entered isn't the one we sent.",
        nextStep: "Check the message again and re-type it.",
      };

    case "expired":
      return {
        heading: "That code has expired",
        body: "Verification codes are only good for a few minutes.",
        nextStep: "Reload this page and start signing again to get a new one.",
      };

    case "attempts_exceeded":
      return {
        heading: "Too many incorrect codes",
        body: "This code has been tried too many times, so it has been shut off.",
        nextStep: "Reload this page and start signing again to get a new one.",
      };

    case "invalid_grant":
      return {
        heading: "Your signing session timed out",
        body: "For your protection, the verified session only lasts a few minutes. Nothing was signed.",
        nextStep: "Reload this page and start signing again.",
      };

    case "consent_required":
      return {
        heading: "The consent box isn't checked",
        body: "Signing electronically needs your agreement to do it electronically (the ESIGN Act).",
        nextStep: "Tick the consent box, then sign.",
      };

    case "deposit_not_configured":
      return {
        heading: "No deposit is set up on this contract",
        body: "There is nothing for you to pay here yet.",
        nextStep: "Contact your contractor — they can set the deposit and send you back here.",
      };

    case "already_paid":
      return {
        heading: "This deposit is already paid",
        body: "Your payment went through — you haven't been charged twice.",
        nextStep: "Reload the page to see the receipt.",
      };

    case "concurrent_attempt":
      return {
        heading: "A payment is already going through",
        body: "Another attempt on this deposit is still being processed, so this one was refused rather than risk charging you twice.",
        nextStep: "Wait a moment and reload the page.",
      };

    case "stripe_not_configured":
    case "connect_not_ready":
      return {
        heading: "Card payment isn't available here",
        body: "This contractor hasn't finished setting up online payments.",
        nextStep: "Pay the contractor directly.",
      };

    case "no_deposit_due":
      return {
        heading: "Nothing is due right now",
        body: "No deposit is owed on this contract.",
        nextStep: "Contact your contractor if you think that's wrong.",
      };

    default:
      return {
        heading: `Couldn't ${attempt.couldNot}`,
        body: "Something went wrong on our side — nothing was changed.",
        nextStep: attempt.retry,
      };
  }
}

/**
 * The same failure as one readable line, for the surfaces that print it beside
 * the field that failed rather than in a panel of its own. The heading is
 * dropped there because the field already is one.
 */
export function shareFailureSentence(failure: ShareFailure): string {
  return failure.nextStep ? `${failure.body} ${failure.nextStep}` : failure.body;
}

/** The panel-level rendering: problem, then next step, in the ticket's voice. */
export function ShareFailureBody({ id, failure }: { id?: string; failure: ShareFailure }): ReactNode {
  return (
    <p id={id} className="flex flex-col gap-1 px-3 py-2.5">
      <span className="t-label text-stamp-text">{failure.heading}</span>
      <span className="text-sm text-ink">{failure.body}</span>
      {failure.nextStep ? <span className="text-sm text-ink-soft">{failure.nextStep}</span> : null}
    </p>
  );
}

function terminalHeading(state?: string): string {
  if (state === "expired") return "This link has expired";
  if (state === "superseded") return "There's a newer version of this proposal";
  if (state === "declined") return "This proposal was declined";
  if (state === "signed" || state === "paid") return "This proposal is already signed";
  return "This proposal is closed";
}

function terminalBody(state?: string): string {
  if (state === "expired") return "The review window on this proposal has closed, so it can no longer be changed.";
  if (state === "superseded") return "Your contractor replaced this proposal with an updated one, so this copy is no longer live.";
  if (state === "declined") return "This proposal was declined, so it can no longer be changed.";
  if (state === "signed" || state === "paid") return "A signed proposal keeps the terms that were signed for.";
  return "This proposal can no longer be changed.";
}
