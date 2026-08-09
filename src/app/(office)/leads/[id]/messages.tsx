import type { ConversationMessageItem } from "@/modules/crm/leads";
import { recordVerbalConsentAction, sendLeadMessageAction } from "./actions";

const STATUS_BADGE: Record<string, { label: string; className: string }> = {
  queued: { label: "Queued", className: "bg-muted text-foreground/70" },
  sent: { label: "Sent", className: "bg-accent/10 text-accent" },
  delivered: { label: "Delivered", className: "bg-emerald-100 text-emerald-800" },
  failed: { label: "Failed", className: "bg-red-100 text-red-800" },
  received: { label: "Received", className: "bg-muted text-foreground/70" },
};

function formatTime(date: Date): string {
  return new Date(date).toLocaleString();
}

interface LeadMessagesProps {
  leadId: string;
  messages: ConversationMessageItem[];
  /** `null` = sending is allowed; otherwise the reason the send box is disabled (T063 binding decision 7: "consent-gated: disabled with explanation"). */
  sendDisabledReason: string | null;
  /**
   * True ONLY when `sendDisabledReason` is specifically "no recorded
   * consent basis" (never for opt-out / no phone / no sender configured) —
   * code review fix round 1, IMPORTANT 8: an SMS-origin lead's inbound
   * text alone is not consent, but staff can attest a REAL basis obtained
   * some other way (a follow-up call) so the thread isn't permanently
   * un-repliable. Computed by the server component (page.tsx).
   */
  canRecordConsent: boolean;
}

/**
 * Lead conversation UI (T063): direction-styled thread, per-message
 * delivery status chips (including `failed` + its reason), media links,
 * and a consent-gated send box. `sendDisabledReason` is computed by the
 * server component (page.tsx) from the lead's customer/company state —
 * this component only renders what it's told, no client-side consent
 * logic duplicated here.
 */
export function LeadMessages({ leadId, messages, sendDisabledReason, canRecordConsent }: LeadMessagesProps) {
  return (
    <div className="flex flex-col gap-4">
      {messages.length === 0 ? (
        <p className="rounded-default border border-muted p-4 text-sm text-foreground/70">No messages yet.</p>
      ) : (
        <ul className="flex flex-col gap-2">
          {messages.map((m) => {
            const badge = STATUS_BADGE[m.status] ?? { label: m.status, className: "bg-muted text-foreground/70" };
            const isOut = m.direction === "out";
            return (
              <li key={m.id} className={`flex flex-col gap-1 rounded-default border p-3 text-sm ${isOut ? "ml-8 border-accent/30 bg-accent/5" : "mr-8 border-muted bg-muted/40"}`}>
                <div className="flex items-center justify-between gap-2 text-xs text-foreground/60">
                  <span className="font-medium">{isOut ? "Office" : "Homeowner"}</span>
                  <span>{formatTime(m.createdAt)}</span>
                </div>
                {m.body && <p className="whitespace-pre-wrap">{m.body}</p>}
                {m.mediaUrls && m.mediaUrls.length > 0 && (
                  <div className="flex flex-wrap gap-2">
                    {m.mediaUrls.map((url) => (
                      <a key={url} href={url} target="_blank" rel="noreferrer" className="text-xs text-accent underline underline-offset-2">
                        Attachment
                      </a>
                    ))}
                  </div>
                )}
                <div className="flex items-center gap-2">
                  <span className={`w-fit rounded-default px-1.5 py-0.5 text-[10px] font-medium ${badge.className}`}>{badge.label}</span>
                  {m.status === "failed" && m.errorCode && <span className="text-[10px] text-red-700">Reason: {m.errorCode}</span>}
                </div>
              </li>
            );
          })}
        </ul>
      )}

      {sendDisabledReason ? (
        <div className="flex flex-col gap-2">
          <p role="status" className="rounded-default border border-amber-300 bg-amber-50 p-3 text-sm text-amber-900">
            Sending is disabled: {sendDisabledReason}
          </p>
          {canRecordConsent && (
            <form action={recordVerbalConsentAction} className="flex flex-col gap-2 rounded-default border border-muted p-3">
              <input type="hidden" name="leadId" value={leadId} />
              <label className="flex items-start gap-2 text-sm">
                <input type="checkbox" name="attested" required className="mt-0.5" />
                <span>I confirm the homeowner verbally agreed to receive SMS updates (e.g. during a follow-up call).</span>
              </label>
              <button
                type="submit"
                className="self-start rounded-default border border-muted px-3 py-1.5 text-sm font-medium hover:bg-muted focus-visible:outline focus-visible:outline-2 focus-visible:outline-accent"
              >
                Record consent
              </button>
            </form>
          )}
        </div>
      ) : (
        <form action={sendLeadMessageAction} className="flex flex-col gap-2">
          <input type="hidden" name="leadId" value={leadId} />
          <textarea
            name="body"
            required
            rows={3}
            placeholder="Type a reply…"
            className="rounded-default border border-muted bg-background px-3 py-2 text-sm focus-visible:outline focus-visible:outline-2 focus-visible:outline-accent"
          />
          <button
            type="submit"
            className="self-start rounded-default bg-accent px-4 py-2 text-sm font-medium text-white hover:opacity-90 focus-visible:outline focus-visible:outline-2 focus-visible:outline-accent focus-visible:outline-offset-2"
          >
            Send
          </button>
        </form>
      )}
    </div>
  );
}
