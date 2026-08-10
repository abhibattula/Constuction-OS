import type { ConversationMessageItem } from "@/modules/crm/leads";
import { dateTimeFormatter } from "@/app/_ui/format";
import { Blanks, Chip, Field, Notice } from "@/app/_ui/ticket";
import { recordVerbalConsentAction, sendLeadMessageAction } from "./actions";

/**
 * Delivery state in the world's own grammar: ink once it is settled with the
 * carrier, pencil while it is still in flight, stamp red when it failed.
 * The word is always the label — tone only reinforces it.
 */
const STATUS_TONE: Record<string, "ink" | "red" | "pencil"> = {
  queued: "pencil",
  sent: "pencil",
  delivered: "ink",
  failed: "red",
  received: "ink",
};

const STATUS_LABEL: Record<string, string> = {
  queued: "Queued",
  sent: "Sent",
  delivered: "Delivered",
  failed: "Failed",
  received: "Received",
};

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
 *
 * Polish audit I15: the reply box had only `placeholder="Type a reply…"` for
 * its name — which vanishes the moment you type, leaving a half-composed
 * message with nothing to re-orient from, and gives voice-control users
 * nothing to say. It has a real label now; the placeholder stayed on as an
 * example.
 *
 * VISUALLY the homeowner's side of the thread is printed on CANARY — the
 * customer's copy — and the office's side on stock, so which way a message
 * went is legible before a word is read.
 */
export function LeadMessages({ leadId, messages, sendDisabledReason, canRecordConsent }: LeadMessagesProps) {
  return (
    <div className="flex flex-col gap-4">
      {messages.length === 0 ? (
        <Blanks lines={2}>No messages yet.</Blanks>
      ) : (
        <ul className="flex flex-col gap-2">
          {messages.map((m) => {
            const isOut = m.direction === "out";
            return (
              <li
                key={m.id}
                className={`flex flex-col gap-2 border p-3 text-sm ${
                  isOut ? "ml-6 border-edge bg-ground-raised" : "mr-6 border-edge bg-canary-wash"
                }`}
              >
                <div className="flex items-center justify-between gap-2">
                  <span className="t-label text-ink-soft">{isOut ? "Office" : "Homeowner"}</span>
                  <span className="t-data text-xs text-ink-soft">{dateTimeFormatter.format(new Date(m.createdAt))}</span>
                </div>
                {m.body && <p className="whitespace-pre-wrap text-ink">{m.body}</p>}
                {m.mediaUrls && m.mediaUrls.length > 0 && (
                  <div className="flex flex-wrap gap-3">
                    {m.mediaUrls.map((url) => (
                      <a key={url} href={url} target="_blank" rel="noreferrer" className="t-link text-xs">
                        Attachment
                      </a>
                    ))}
                  </div>
                )}
                <div className="flex flex-wrap items-center gap-2">
                  <Chip tone={STATUS_TONE[m.status] ?? "ink"}>{STATUS_LABEL[m.status] ?? m.status}</Chip>
                  {m.status === "failed" && m.errorCode && (
                    <span className="t-data text-xs text-stamp-text">Reason: {m.errorCode}</span>
                  )}
                </div>
              </li>
            );
          })}
        </ul>
      )}

      {sendDisabledReason ? (
        <div className="flex flex-col gap-3">
          <Notice tone="pencil" heading="Sending is off" role="status">
            {sendDisabledReason}
          </Notice>
          {canRecordConsent && (
            <form action={recordVerbalConsentAction} className="flex flex-col gap-3 border border-edge p-3">
              <input type="hidden" name="leadId" value={leadId} />
              <label className="flex items-start gap-2 text-sm text-ink">
                <input type="checkbox" name="attested" required className="mt-0.5 h-4 w-4 shrink-0" />
                <span>I confirm the homeowner verbally agreed to receive SMS updates (e.g. during a follow-up call).</span>
              </label>
              <button type="submit" className="t-btn self-start">
                Record consent
              </button>
            </form>
          )}
        </div>
      ) : (
        <form action={sendLeadMessageAction} className="flex flex-col gap-3">
          <input type="hidden" name="leadId" value={leadId} />
          <Field label="Reply to this homeowner">
            <textarea name="body" required rows={3} placeholder="Type a reply…" className="t-field" />
          </Field>
          <button type="submit" className="t-btn-stamp self-start">
            Send
          </button>
        </form>
      )}
    </div>
  );
}
