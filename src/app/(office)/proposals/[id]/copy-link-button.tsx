"use client";

import { useState } from "react";

/**
 * Client "Copy" affordance for the share URL (T041: "Approve & Send button
 * with confirmation (shows share URL on success + copy button)"). The share
 * URL itself is always rendered server-side as plain text/link first — this
 * button is a convenience on top, not the only way to get the link (works
 * with JS disabled, just without the one-click copy).
 */
export function CopyLinkButton({ url }: { url: string }) {
  const [copied, setCopied] = useState(false);

  async function handleClick() {
    try {
      await navigator.clipboard.writeText(url);
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    } catch {
      // Clipboard API unavailable/denied — the URL is already visible as
      // selectable text next to this button, so there's nothing else to do.
    }
  }

  return (
    <button
      type="button"
      onClick={handleClick}
      className="rounded-default border border-muted px-3 py-1.5 text-xs font-medium hover:bg-muted focus-visible:outline focus-visible:outline-2 focus-visible:outline-accent"
    >
      {copied ? "Copied!" : "Copy link"}
    </button>
  );
}
