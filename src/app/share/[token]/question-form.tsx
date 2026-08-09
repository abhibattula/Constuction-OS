"use client";

import { useState, type FormEvent } from "react";

interface QuestionFormProps {
  token: string;
}

/**
 * Client "Ask a question" form (T046/T047): POSTs to
 * `/api/share/[token]/question`, which threads the message into the lead's
 * conversation and notifies the assigned user. No `router.refresh()` here —
 * unlike option selection, there is nothing on THIS page that changes as a
 * result (the question lands in the office conversation view, a different
 * surface) — the form just confirms it was sent.
 */
export function QuestionForm({ token }: QuestionFormProps) {
  const [message, setMessage] = useState("");
  const [status, setStatus] = useState<"idle" | "submitting" | "sent">("idle");
  const [error, setError] = useState<string | null>(null);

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
        const body: { error?: string } = await response.json().catch(() => ({}));
        throw new Error(body.error ?? "Could not send your question — try again.");
      }
      setStatus("sent");
      setMessage("");
    } catch (err) {
      setStatus("idle");
      setError(err instanceof Error ? err.message : "Could not send your question — try again.");
    }
  }

  if (status === "sent") {
    return (
      <p role="status" className="rounded-default border border-emerald-300 bg-emerald-50 p-3 text-sm text-emerald-900">
        Sent — your contractor will follow up soon.
      </p>
    );
  }

  return (
    <form onSubmit={handleSubmit} className="flex flex-col gap-2">
      <label className="flex flex-col gap-1 text-sm">
        Have a question?
        <textarea
          value={message}
          onChange={(event) => setMessage(event.target.value)}
          rows={3}
          maxLength={2000}
          placeholder="Ask your contractor anything about this proposal…"
          className="rounded-default border border-muted bg-background px-2 py-1.5 text-sm focus-visible:outline focus-visible:outline-2 focus-visible:outline-accent"
        />
      </label>
      {error && (
        <p role="alert" className="text-xs text-red-700">
          {error}
        </p>
      )}
      <button
        type="submit"
        disabled={status === "submitting" || !message.trim()}
        className="self-start rounded-default border border-muted px-3 py-1.5 text-xs font-medium hover:bg-muted focus-visible:outline focus-visible:outline-2 focus-visible:outline-accent disabled:opacity-50"
      >
        {status === "submitting" ? "Sending…" : "Send"}
      </button>
    </form>
  );
}
