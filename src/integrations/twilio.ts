// SERVER-ONLY MODULE: reads TWILIO_AUTH_TOKEN (a secret) via
// src/lib/env.ts. Under plain Vitest/Node the `server-only` specifier is
// aliased to an empty stub — see vitest.config.ts.
import "server-only";

import { env, hasIntegration } from "@/lib/env";

/**
 * Twilio Messages REST wrapper (T060) — fetch-based, no `twilio` SDK
 * dependency, same convention src/integrations/{stripe,sign,maps}.ts
 * already establish. PURE transport only: no DB, no consent/quiet-hours
 * logic (that lives in src/jobs/sms.ts, which is the layer that actually
 * knows about `lead`/`customer`/`message` rows) — mirrors
 * src/integrations/stripe.ts's split between "call the provider" and
 * "decide whether/what to write."
 *
 * Every export throws `TwilioUnavailableError` when Twilio isn't
 * configured (`TWILIO_ACCOUNT_SID`/`TWILIO_AUTH_TOKEN`/
 * `TWILIO_MESSAGING_SERVICE_SID` — see `hasIntegration("twilio")`,
 * src/lib/env.ts, which requires all three) — callers treat that as
 * "render/route the honest not-configured state," never a crash. TCPA/
 * A2P-10DLC compliance is a constitutional release blocker (docs/ops/
 * 10dlc.md): this module NEVER simulates a send when unconfigured.
 */

const API_BASE = "https://api.twilio.com/2010-04-01";
const TIMEOUT_MS = 10_000;

export class TwilioUnavailableError extends Error {
  // The message names ALL THREE variables `hasIntegration("twilio")`
  // actually requires (src/lib/env.ts). It used to name only the first two,
  // which sent an operator debugging a silent no-send to check the two
  // variables that were already set.
  constructor(
    message = "Twilio is not configured (TWILIO_ACCOUNT_SID / TWILIO_AUTH_TOKEN / TWILIO_MESSAGING_SERVICE_SID — all three are required; check for the one that is absent).",
  ) {
    super(message);
    this.name = "TwilioUnavailableError";
  }
}

function assertConfigured(): void {
  if (!hasIntegration("twilio")) {
    throw new TwilioUnavailableError();
  }
}

function authHeader(): string {
  const token = Buffer.from(`${env.TWILIO_ACCOUNT_SID}:${env.TWILIO_AUTH_TOKEN}`).toString("base64");
  return `Basic ${token}`;
}

export interface SendSmsInput {
  /** E.164 destination number. */
  to: string;
  /** The company's own sender number (`company.twilio_number`) — per-company sender, per research.md D6 / docs/ops/10dlc.md ("one platform campaign for the beta with per-company sender numbers"). */
  from: string;
  body: string;
  mediaUrls?: string[];
}

export interface SendSmsResult {
  sid: string;
  status: string;
}

/**
 * `POST /Messages.json` — a single outbound SMS/MMS. Throws on any non-2xx
 * Twilio response (callers, src/jobs/sms.ts, catch this and record
 * `message.status = "failed"` + `error_code`).
 *
 * SENDS UNDER THE MESSAGING SERVICE, WITH THE COMPANY'S OWN NUMBER AS `From`.
 * Both parameters, deliberately, and this is the one send path in the app:
 *
 *   - `From` keeps the per-company sender (research.md D6 / docs/ops/10dlc.md:
 *     "one platform campaign for the beta with per-company sender numbers").
 *     Inbound routing depends on it — src/jobs/sms.ts finds the tenant by
 *     exact match on the `To` of the reply — so a service-picked sender would
 *     break every reply and every STOP.
 *   - `MessagingServiceSid` is what puts the traffic under the Messaging
 *     Service whose Advanced Opt-Out configuration answers STOP and HELP at
 *     the carrier level, and under the campaign the traffic is registered to.
 *     This used to be absent here while `src/modules/contract/otp.ts` sent
 *     with it and nothing else — two outbound paths, two different senders,
 *     and docs/ops/10dlc.md's whole HELP/STOP argument resting on the one the
 *     lead traffic did not use.
 *
 * `TWILIO_MESSAGING_SERVICE_SID` is already required for
 * `hasIntegration("twilio")` (src/lib/env.ts), which `assertConfigured()` has
 * always gated this function on, so this adds no new environment requirement.
 * It does add an OPERATIONAL one, recorded in docs/ops/10dlc.md: every
 * `company.twilio_number` must be a sender in that Messaging Service's sender
 * pool, or Twilio refuses the send. That refusal is a visible non-2xx which
 * lands as `message.status = "failed"` with the error text — loud, not silent.
 */
export async function sendSms(input: SendSmsInput): Promise<SendSmsResult> {
  assertConfigured();

  const body = new URLSearchParams();
  body.set("To", input.to);
  body.set("From", input.from);
  body.set("MessagingServiceSid", env.TWILIO_MESSAGING_SERVICE_SID as string);
  body.set("Body", input.body);
  for (const url of input.mediaUrls ?? []) {
    body.append("MediaUrl", url);
  }

  const response = await fetch(`${API_BASE}/Accounts/${env.TWILIO_ACCOUNT_SID}/Messages.json`, {
    method: "POST",
    headers: {
      Authorization: authHeader(),
      "Content-Type": "application/x-www-form-urlencoded",
    },
    body: body.toString(),
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });

  const payload = (await response.json().catch(() => null)) as
    | { sid?: string; status?: string; message?: string; code?: number }
    | null;
  if (!response.ok) {
    const message = payload?.message ?? `Twilio responded ${response.status}`;
    throw new Error(`twilio sendSms: ${message}`);
  }
  if (payload === null || typeof payload.sid !== "string") {
    throw new Error("twilio sendSms: malformed (non-JSON) Twilio response");
  }
  return { sid: payload.sid, status: payload.status ?? "queued" };
}

/**
 * `GET /IncomingPhoneNumbers.json` — every phone number provisioned on the
 * PLATFORM Twilio account (research.md D6: one shared platform account,
 * per-company sender numbers). Polish audit C1: Settings > Messaging uses
 * this to verify a submitted sender number is actually one of ours before
 * accepting it — a tenant must never be able to claim an arbitrary string
 * (least of all another tenant's number) as its `From`. Follows pagination
 * (`next_page_uri`) so an account with more numbers than one page is still
 * fully verified. Throws when unconfigured or on any non-2xx — callers
 * treat a thrown error as "cannot verify -> reject" (fail closed).
 */
/**
 * True when the REST credentials `listIncomingPhoneNumbers` actually needs
 * are present (fix round 1, review finding 5): SID + auth token only —
 * `hasIntegration("twilio")` additionally requires the messaging-service
 * SID, which number-ownership verification does not use, so gating
 * verification on it created a window (SID+token set, messaging SID not)
 * where verification was silently skipped.
 */
export function hasTwilioRestCredentials(): boolean {
  return Boolean(env.TWILIO_ACCOUNT_SID && env.TWILIO_AUTH_TOKEN);
}

export async function listIncomingPhoneNumbers(): Promise<string[]> {
  if (!hasTwilioRestCredentials()) {
    throw new TwilioUnavailableError();
  }

  const numbers: string[] = [];
  // `next_page_uri` comes back with the `/2010-04-01` version prefix
  // already included, so subsequent pages join against the bare host.
  let url: string | null = `${API_BASE}/Accounts/${env.TWILIO_ACCOUNT_SID}/IncomingPhoneNumbers.json?PageSize=400`;
  while (url) {
    const response: Response = await fetch(url, {
      headers: { Authorization: authHeader() },
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    const payload = (await response.json().catch(() => null)) as
      | { incoming_phone_numbers?: { phone_number?: string }[]; next_page_uri?: string | null; message?: string }
      | null;
    if (!response.ok) {
      throw new Error(`twilio listIncomingPhoneNumbers: ${payload?.message ?? `Twilio responded ${response.status}`}`);
    }
    for (const entry of payload?.incoming_phone_numbers ?? []) {
      if (typeof entry.phone_number === "string") numbers.push(entry.phone_number);
    }
    url = payload?.next_page_uri ? `https://api.twilio.com${payload.next_page_uri}` : null;
  }
  return numbers;
}

/**
 * Carrier-mandated opt-out keywords Twilio itself already auto-handles at
 * the number/Messaging-Service level (docs/ops/10dlc.md: "Twilio handles
 * standard STOP automatically ... our flag mirrors it") — this app still
 * checks a message body against this list to reflect the opt-out on our
 * OWN `customer.sms_opt_out` for UI/consent-gating purposes (src/jobs/
 * sms.ts). Matched case-insensitively against the FULL trimmed body (an
 * exact keyword message, not merely containing the word — matches Twilio's
 * own carrier-recognized-keyword behavior).
 */
export const STOP_KEYWORDS = ["STOP", "STOPALL", "UNSUBSCRIBE", "CANCEL", "END", "QUIT"] as const;

export function isStopKeyword(body: string | null | undefined): boolean {
  if (!body) return false;
  return (STOP_KEYWORDS as readonly string[]).includes(body.trim().toUpperCase());
}
