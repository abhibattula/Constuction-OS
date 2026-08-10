"use client";

import { useState } from "react";
import { IconCheck, IconCopy } from "@/app/_ui/icons";

/**
 * Client "Copy" affordance for the share URL (T041: "Approve & Send button
 * with confirmation (shows share URL on success + copy button)"). The share
 * URL itself is always rendered server-side as plain text/link first — this
 * button is a convenience on top, not the only way to get the link (works
 * with JS disabled, just without the one-click copy).
 *
 * The confirmation is announced rather than only shown: a copy that silently
 * did nothing is indistinguishable from one that worked.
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
    <button type="button" onClick={handleClick} className="t-btn">
      {copied ? <IconCheck className="h-3.5 w-3.5" /> : <IconCopy className="h-3.5 w-3.5" />}
      <span aria-live="polite">{copied ? "Copied" : "Copy link"}</span>
    </button>
  );
}
