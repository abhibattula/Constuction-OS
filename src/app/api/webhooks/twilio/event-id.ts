/**
 * The dedupe identity of a Twilio webhook delivery.
 *
 * `webhook_events` deduplicates on `(source, event_id)` — that is the whole
 * replay-safety mechanism, and it is only as correct as the id the route hands
 * it. This route handed it `MessageSid`, which identifies the MESSAGE, not the
 * event. Twilio posts a fresh status callback for every transition of the same
 * message — `queued`, `sent`, `delivered` or `failed`/`undelivered` — and every
 * one of them carries that same `MessageSid`. So the first callback was
 * processed and every later one hit `ON CONFLICT DO NOTHING` and was discarded
 * as a replay. `src/jobs/sms.ts`'s `handleStatusCallback` is fully implemented
 * and simply never ran a second time: an outbound text stayed `sent` forever,
 * and a text Twilio FAILED to deliver displayed as `sent` indefinitely with
 * nobody told — a silent failure on the lead-contact path, and precisely the
 * delivery evidence a TCPA dispute turns on.
 *
 * Twilio sends no per-event identifier of its own (unlike Stripe's `evt_...`
 * or Dropbox Sign's `event_hash`), so the event's identity has to be composed:
 * the message it is about, plus the status it reports. Genuine replay
 * protection is intact — the same status delivered twice is the same key and
 * is still ignored — while a different status is a different event and gets
 * through. `src/integrations/twilio.contract.test.ts:163` already documented
 * `(source, MessageSid + MessageStatus)` as "this app's own dedupe key at the
 * route layer in practice"; it was never actually the key.
 *
 * Inbound messages carry `SmsStatus=received` and no `MessageStatus`, so they
 * key as `<sid>:received` — one event, one key, retries still deduped. A
 * payload with a sid but no status at all keeps the bare sid, and a payload
 * with no sid at all stays `null` (never deduped, one row per delivery), both
 * exactly as before.
 */
export function deriveTwilioWebhookEventId(params: URLSearchParams): string | null {
  const sid = params.get("MessageSid") ?? params.get("SmsSid") ?? params.get("CallSid");
  if (!sid) return null;
  const status = params.get("MessageStatus") ?? params.get("SmsStatus") ?? params.get("CallStatus");
  if (!status) return sid;
  return `${sid}:${status.toLowerCase()}`;
}
