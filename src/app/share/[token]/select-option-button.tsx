"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import type { ProposalOptionTier } from "@/modules/proposal";

interface SelectOptionButtonProps {
  token: string;
  tier: ProposalOptionTier;
  selected: boolean;
}

/**
 * Client "Select this option" affordance (T046/T047): POSTs to
 * `/api/share/[token]/select-option`, then `router.refresh()` so the server
 * component re-resolves the share token and reflects the new `selected`
 * state (and, on later share-page renders, the activity list a contractor
 * would eventually see via T053). Progressive enhancement note: this is the
 * one interactive affordance on the share page that genuinely needs JS —
 * everything else (viewing the proposal, reading terms) already works
 * without it.
 */
export function SelectOptionButton({ token, tier, selected }: SelectOptionButtonProps) {
  const router = useRouter();
  const [status, setStatus] = useState<"idle" | "submitting">("idle");
  const [error, setError] = useState<string | null>(null);

  async function handleClick(): Promise<void> {
    setStatus("submitting");
    setError(null);
    try {
      const response = await fetch(`/api/share/${encodeURIComponent(token)}/select-option`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ tier }),
      });
      if (!response.ok) {
        const body: { error?: string } = await response.json().catch(() => ({}));
        throw new Error(body.error ?? "Could not select this option — try again.");
      }
      router.refresh();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not select this option — try again.");
    } finally {
      setStatus("idle");
    }
  }

  return (
    <div className="flex flex-col gap-1">
      <button
        type="button"
        onClick={handleClick}
        disabled={status === "submitting" || selected}
        aria-pressed={selected}
        className={
          selected
            ? "rounded-default bg-accent px-4 py-2 text-sm font-medium text-white"
            : "rounded-default border border-accent px-4 py-2 text-sm font-medium text-accent hover:bg-accent/10 focus-visible:outline focus-visible:outline-2 focus-visible:outline-accent focus-visible:outline-offset-2 disabled:opacity-50"
        }
      >
        {selected ? "Selected" : status === "submitting" ? "Selecting…" : "Select this option"}
      </button>
      {error && (
        <p role="alert" className="text-xs text-red-700">
          {error}
        </p>
      )}
    </div>
  );
}
