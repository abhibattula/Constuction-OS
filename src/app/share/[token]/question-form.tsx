"use client";

import { useId, useRef, useState, type FormEvent } from "react";
import { Announce, FieldError, Outcome, useFocusOnError } from "@/app/_ui/live";
import { explainShareFailure, shareFailureSentence, type ShareApiError } from "./failure";

interface QuestionFormProps {
  token: string;
}

const ATTEMPT = {
  couldNot: "send your question",
  retry: "Try again in a moment. If it keeps happening, call your contractor.",
} as const;

/**
 * Client "Ask a question" form (T046/T047): POSTs to
 * `/api/share/[token]/question`, which threads the message into the lead's
 * conversation and notifies the assigned user. No `router.refresh()` here —
 * unlike option selection, there is nothing on THIS page that changes as a
 * result (the question lands in the office conversation view, a different
 * surface) — the form just confirms it was sent.
 *
 * Polish audit I13/I14: the confirmation is written into a live region that
 * was mounted before it existed and then takes focus, instead of unmounting
 * the form (and the focused element with it) and mounting a fresh
 * `<p role="status">` in its place. Failures are tied to the textarea.
 */
export function QuestionForm({ token }: QuestionFormProps) {
  const [message, setMessage] = useState("");
  const [status, setStatus] = useState<"idle" | "submitting" | "sent">("idle");
  const [error, setError] = useState<string | null>(null);
  const fieldRef = useRef<HTMLTextAreaElement>(null);
  const errorId = useId();

  useFocusOnError(fieldRef, error);

  async function handleSubmit(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    if (!message.trim()) return;

    setStatus("submitting");
    setError(null);
    try {
      const response = await fetch(`/api/share/${encodeURIComponent(token)}/question`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ message: message.trim() }),
      });
      if (!response.ok) {
        // The domain sentence never reaches the homeowner (review P-14): the
        // most ordinary failure here is the review window lapsing while a
        // question is being typed, which used to print
        // "(current state: expired)" at someone who did nothing wrong.
        const body: ShareApiError = await response.json().catch(() => ({}));
        setStatus("idle");
        setError(shareFailureSentence(explainShareFailure(body, ATTEMPT)));
        return;
      }
      setStatus("sent");
      setMessage("");
    } catch {
      setStatus("idle");
      setError(shareFailureSentence(explainShareFailure({}, ATTEMPT)));
    }
  }

  return (
    <div className="flex flex-col gap-3">
      <Announce>
        {status === "sent" ? (
          <Outcome className="border border-ink bg-ground-raised px-3 py-2.5 text-sm text-ink">
            Sent — your contractor will follow up soon.
          </Outcome>
        ) : null}
      </Announce>

      {status !== "sent" && (
        <form onSubmit={handleSubmit} className="flex flex-col gap-3">
          <label className="flex flex-col gap-1">
            <span className="t-label text-ink-soft">Your question</span>
            <textarea
              ref={fieldRef}
              value={message}
              onChange={(event) => setMessage(event.target.value)}
              rows={3}
              maxLength={2000}
              placeholder="Ask your contractor anything about this proposal…"
              aria-invalid={error ? true : undefined}
              aria-describedby={error ? errorId : undefined}
              className="t-field"
            />
          </label>
          {error && <FieldError id={errorId}>{error}</FieldError>}
          <button type="submit" disabled={status === "submitting" || !message.trim()} className="t-btn t-tap self-start">
            {status === "submitting" ? "Sending…" : "Send"}
          </button>
        </form>
      )}
    </div>
  );
}
