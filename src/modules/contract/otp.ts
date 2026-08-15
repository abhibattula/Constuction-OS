// SERVER-ONLY MODULE: reads/writes the database via `withoutTenant` and
// touches secrets (APP_SECRET, TWILIO_*, RESEND_API_KEY) via src/lib/env.ts.
// Under plain Vitest/Node the `server-only` specifier is aliased to an
// empty stub — see vitest.config.ts.
import "server-only";

import { createHmac, randomInt, timingSafeEqual } from "node:crypto";
import { and, desc, eq, gte, inArray, isNull, lt, sql } from "drizzle-orm";
import type { Database, DatabaseTransaction } from "@/db";
import { withoutTenant } from "@/db/tenancy";
import { company } from "@/db/schema/company";
import { customer } from "@/db/schema/customer";
import { estimate } from "@/db/schema/estimate";
import { property } from "@/db/schema/property";
import { proposal, proposalEvent } from "@/db/schema/proposal";
import { SIGNATURE_VERIFICATION_MODES, type SignatureVerificationMode } from "@/db/schema/contract";
import { OTP_CHALLENGE_MAX_ATTEMPTS, OTP_CHALLENGE_TTL_MINUTES, otpChallenge, type OtpChallengeMode } from "@/db/schema/otp";
import { env, hasIntegration } from "@/lib/env";
import { captureError } from "@/lib/observability";
import { sendSms } from "@/integrations/twilio";
import { normalizePhoneDigits } from "@/modules/crm/dedupe";
import { isPhoneOptedOut } from "@/modules/crm/optout";
import { resolveShareTokenRow, type ShareState, type ShareTokenRow } from "@/modules/proposal/share";

/**
 * OTP provision (T048, FR-013a, group-K-brief.md binding decision 1):
 * request/verify against `company.sign_verification_mode`. `stub` (beta
 * default) never sends anything and accepts EXACTLY `"0000"` — but is still
 * fully audit-flagged (every `otp_requested`/`otp_verified` `proposal_event`
 * carries `mode` in its metadata, so a stub-mode signature is never
 * silently indistinguishable from a real one — data-model.md: "`stub`
 * recorded per FR-013a"). `otp_sms`/`otp_email` are FULLY implemented real
 * modes (hashed, expiring, attempt-capped codes; best-effort delivery) —
 * only the beta *default* is stub, per research.md D7.
 *
 * Auth model: same sanctioned token-capability pattern as
 * src/modules/proposal/share-actions.ts — no session exists on this public
 * surface; every read/write is scoped by the resolved row's OWN
 * `company_id`, never anything caller-supplied. Only proposals in
 * `option_selected` status (a homeowner has picked a tier) may request/
 * verify OTP — every other "active" status (`sent`/`viewed`, no option
 * picked yet) and every terminal status are refused.
 */
export class OtpDomainError extends Error {
  constructor(
    message: string,
    readonly code:
      | "not_found"
      | "terminal"
      | "wrong_state"
      | "invalid_code"
      | "expired"
      | "attempts_exceeded"
      | "rate_limited",
    /** Present only for `code: "terminal"` — which terminal state refused the request. */
    readonly state?: ShareState,
  ) {
    super(message);
    this.name = "OtpDomainError";
  }
}

/** Constant-time string comparison — mirrors src/integrations/webhook-verify.ts's private `safeEqual`. */
function safeEqual(a: string, b: string): boolean {
  const bufA = Buffer.from(a, "utf8");
  const bufB = Buffer.from(b, "utf8");
  if (bufA.length !== bufB.length) return false;
  return timingSafeEqual(bufA, bufB);
}

/**
 * Only ever entered when a proposal has `status === "option_selected"` —
 * every other "active" (sent/viewed) or terminal state is refused
 * (group-K-brief.md binding decision 1). src/modules/contract/sign.ts
 * (T049) applies the SAME "option selected, not yet finalized" eligibility
 * window via its own `requireSigningEligibleRow` (kept as a separate small
 * function, not imported from here, so each module's domain error stays
 * its own cohesive type for routes to switch on).
 */
function requireOptionSelectedRow(resolved: ShareTokenRow): typeof proposal.$inferSelect {
  if (resolved.state === "not_found") {
    throw new OtpDomainError("This link is not available.", "not_found");
  }
  if (resolved.state !== "active") {
    throw new OtpDomainError(
      `This proposal is not available for signing (current state: ${resolved.state}).`,
      "terminal",
      resolved.state,
    );
  }
  if (resolved.row.status !== "option_selected") {
    throw new OtpDomainError(
      "Select an option before requesting the signing verification code.",
      "wrong_state",
    );
  }
  return resolved.row;
}

/** DB-count-based rate limit (mirrors share-actions.ts's `assertNotRateLimited` rationale) over this proposal's own `otp_requested`/`otp_verified` events. */
const OTP_RATE_LIMIT_MAX_PER_HOUR = 10;
const OTP_RATE_LIMIT_WINDOW_MS = 60 * 60 * 1000;

async function assertNotRateLimited(tx: DatabaseTransaction, proposalId: string): Promise<void> {
  const windowStart = new Date(Date.now() - OTP_RATE_LIMIT_WINDOW_MS);
  const rows = await tx
    .select({ id: proposalEvent.id })
    .from(proposalEvent)
    .where(
      and(
        eq(proposalEvent.proposalId, proposalId),
        inArray(proposalEvent.type, ["otp_requested", "otp_verified"]),
        gte(proposalEvent.createdAt, windowStart),
      ),
    );
  if (rows.length >= OTP_RATE_LIMIT_MAX_PER_HOUR) {
    throw new OtpDomainError("Too many verification attempts on this link — try again later.", "rate_limited");
  }
}

// --- Signing grant (short-lived, post-OTP-verify capability) ------------------------

/**
 * DEV-ONLY fallback HMAC key — see src/lib/env.ts's `APP_SECRET` doc
 * comment for the full warning. This constant is PUBLIC (it ships in this
 * repo's source); it exists only so the app boots and OTP-stub e2e/demo
 * flows work with zero env vars, never as a production secret.
 */
const DEV_FALLBACK_APP_SECRET = "construction-os-INSECURE-dev-only-app-secret-49f3a2-DO-NOT-USE-IN-PRODUCTION";

/**
 * PRODUCTION GUARD (fix round 2, Finding 2 — mirrors src/lib/auth.ts's
 * `getDevSession` production guard): a production deploy missing
 * `APP_SECRET` must NEVER silently fall back to the public dev-only
 * constant above — anyone who read this file could forge a valid signing
 * grant without ever passing OTP, a full authentication bypass on the
 * legal-signature step. Refusing loudly here (both `issueSigningGrant` and
 * `verifySigningGrant` call this) is the fail-closed behavior: every
 * grant issue/verify throws instead of silently trusting a public key, so
 * a misconfigured production deploy breaks OBVIOUSLY (visible errors on
 * every OTP verify) rather than SILENTLY (a working-looking OTP flow any
 * outsider could bypass).
 */
function signingSecret(): string {
  if (env.APP_SECRET) {
    return env.APP_SECRET;
  }
  if (env.NODE_ENV === "production") {
    throw new Error(
      "src/modules/contract/otp.ts: APP_SECRET is not set. Refusing to sign/verify signing grants with the " +
        "public dev-only fallback constant in production (that would let anyone forge a valid grant without " +
        "passing OTP) — set a real random APP_SECRET before deploying.",
    );
  }
  return DEV_FALLBACK_APP_SECRET;
}

/** Cookie name for the signing grant (src/app/api/share/[token]/sign/route.ts reads this). */
export const SIGNING_GRANT_COOKIE_NAME = "cos_signing_grant";
/** 15-minute TTL (group-K-brief.md binding decision 1, verbatim). */
export const SIGNING_GRANT_TTL_SECONDS = 15 * 60;

export interface SigningGrant {
  proposalId: string;
  mode: SignatureVerificationMode;
  exp: number;
}

/**
 * Issues the signing-grant cookie VALUE (the route sets it as an HttpOnly
 * cookie — this function has no knowledge of HTTP). Format:
 * `<proposalId>.<mode>.<exp>.<hmac>` — an HMAC-SHA256 (keyed by
 * `signingSecret()`) over the `proposalId.mode.exp` payload, so the grant
 * cannot be forged or replayed for a different proposal/mode/expiry without
 * the key. `mode` is embedded so `POST /api/share/[token]/sign` can record
 * `contract.pending_verification_mode` from the grant itself — never from
 * anything else the client could influence.
 */
export function issueSigningGrant(
  proposalId: string,
  mode: SignatureVerificationMode,
  now: () => number = Date.now,
): string {
  const exp = Math.floor(now() / 1000) + SIGNING_GRANT_TTL_SECONDS;
  const payload = `${proposalId}.${mode}.${exp}`;
  const sig = createHmac("sha256", signingSecret()).update(payload).digest("hex");
  return `${payload}.${sig}`;
}

/**
 * Verifies a signing-grant cookie value against the EXPECTED `proposalId`
 * (the caller's already-resolved proposal — this function never trusts the
 * cookie's own claimed id without an external cross-check) and expiry.
 * Returns `null` for anything malformed, tampered, mismatched, or expired —
 * the caller (the sign route) turns that into a 401. The one exception:
 * `signingSecret()`'s production guard (fix round 2, Finding 2) THROWS
 * rather than returning null when `APP_SECRET` is unset in production —
 * deliberately loud, since silently returning null there would make a
 * misconfigured production deploy look like "OTP verification is just
 * always failing" instead of the actual, more urgent problem.
 */
export function verifySigningGrant(
  cookieValue: string | null | undefined,
  proposalId: string,
  now: () => number = Date.now,
): SigningGrant | null {
  if (!cookieValue) return null;
  const lastDot = cookieValue.lastIndexOf(".");
  if (lastDot === -1) return null;
  const payload = cookieValue.slice(0, lastDot);
  const sig = cookieValue.slice(lastDot + 1);
  if (!sig) return null;

  const expected = createHmac("sha256", signingSecret()).update(payload).digest("hex");
  if (!safeEqual(sig, expected)) return null;

  const parts = payload.split(".");
  if (parts.length !== 3) return null;
  const [pid, mode, expStr] = parts as [string, string, string];
  if (pid !== proposalId) return null;
  if (!(SIGNATURE_VERIFICATION_MODES as readonly string[]).includes(mode)) return null;

  const exp = Number(expStr);
  if (!Number.isFinite(exp) || now() / 1000 > exp) return null;

  return { proposalId: pid, mode: mode as SignatureVerificationMode, exp };
}

/** Parses a raw `Cookie` request header (`"a=1; b=2"`) and returns the value for `name`, or `undefined`. Route handlers here use the plain `Request` type (matching the rest of this codebase's convention), which has no built-in cookie jar — this is the minimal parser that gives them one. */
export function extractCookieValue(cookieHeader: string | null | undefined, name: string): string | undefined {
  if (!cookieHeader) return undefined;
  for (const part of cookieHeader.split(";")) {
    const eqIndex = part.indexOf("=");
    if (eqIndex === -1) continue;
    const key = part.slice(0, eqIndex).trim();
    if (key === name) {
      try {
        return decodeURIComponent(part.slice(eqIndex + 1).trim());
      } catch {
        return part.slice(eqIndex + 1).trim();
      }
    }
  }
  return undefined;
}

/**
 * PRODUCTION GUARD for stub mode (polish audit C3 — same fail-closed shape
 * as `signingSecret()` above and src/lib/auth.ts's `getDevSession`): in
 * stub mode `verifyOtp` accepts exactly `"0000"` and issues the 15-minute
 * signing grant that `POST /api/share/[token]/sign` treats as proof of
 * identity — anyone holding a forwarded share link could produce a
 * signature_record on a money-bearing contract. Every company sits on the
 * column default `"stub"` unless an owner changes it (Settings > Company),
 * so a production deploy MUST NOT silently run stub verification: it is
 * refused loudly unless the operator EXPLICITLY opts in by setting
 * `SIGN_VERIFICATION_MODE=stub` (src/lib/env.ts — deliberately no default,
 * so only a real, explicit env var counts). Both `requestOtp` and
 * `verifyOtp` call this before doing any stub-mode work.
 */
function assertStubModePermitted(): void {
  if (env.NODE_ENV === "production" && env.SIGN_VERIFICATION_MODE !== "stub") {
    throw new Error(
      "src/modules/contract/otp.ts: this company's sign_verification_mode is 'stub' (OTP is always 0000), which is " +
        "refused in production unless SIGN_VERIFICATION_MODE=stub is set explicitly. Either configure the company for " +
        "a real mode (Settings > Company: otp_sms / otp_email) or set SIGN_VERIFICATION_MODE=stub to accept " +
        "stub-mode signatures in this deploy.",
    );
  }
}

// --- Code generation / hashing -------------------------------------------------------

/**
 * Scheme tag stored INLINE in `otp_challenge.code_hash`, as
 * `<scheme>:<hex digest>`. Two jobs:
 *
 *   1. It records WHICH keyed scheme produced the digest, so a future key
 *      rotation or algorithm change can be introduced without ambiguity.
 *   2. It makes a pre-fix row (a bare 64-char hex SHA-256, no prefix)
 *      IDENTIFIABLE rather than merely "not matching" — see
 *      `isLegacyUnkeyedCodeHash` below for why that distinction is the
 *      whole migration story.
 */
const OTP_CODE_HASH_SCHEME = "hmac-sha256-v1";

/**
 * Keyed hash of a plaintext OTP code.
 *
 * A 6-digit code has a 10^6 keyspace — an UNKEYED digest (what this used to
 * be: `createHash("sha256").update(code)`) is therefore trivially reversible
 * offline by ANYONE who can read a `code_hash` value: a backup dump, a
 * support query over the row, a compromised read replica. Enumerating a
 * million SHA-256s takes well under a second, and the plaintext that falls
 * out is a live signing code for a legally binding contract. Keying the
 * digest with `signingSecret()` removes that: the digest is now worthless
 * without `APP_SECRET`, which never lives in the database.
 *
 * Deliberately reuses `signingSecret()` — the SAME key, guard, and
 * dev-fallback behaviour the signing grant already relies on — rather than a
 * separate one. That means this function INHERITS the production guard: a
 * production deploy with no `APP_SECRET` throws here (loudly, on every OTP
 * request AND verify) instead of silently hashing under the public dev-only
 * constant, which would leave the digest exactly as enumerable as it was
 * before this fix. Outside production the dev fallback keeps the zero-env
 * demo/e2e flows working, unchanged.
 */
function hashCode(code: string): string {
  return `${OTP_CODE_HASH_SCHEME}:${createHmac("sha256", signingSecret()).update(code).digest("hex")}`;
}

/**
 * MIGRATION (hash-scheme transition): rows written before the keyed-hash fix
 * hold a bare unkeyed SHA-256 digest with no scheme prefix. They can never
 * verify again — `hashCode` no longer produces that shape, and re-deriving
 * the old digest to keep accepting it would defeat the entire fix.
 *
 * The chosen transition is therefore to INVALIDATE outstanding challenges
 * rather than dual-verify them. That is safe precisely because a challenge
 * is short-lived by design (`OTP_CHALLENGE_TTL_MINUTES` = 10, and
 * `expiresAt` is enforced on every verify), so the blast radius is at most
 * one 10-minute window of homeowners at deploy time — each of whom simply
 * taps "resend".
 *
 * The prefix is what makes that invalidation HONEST instead of silent. A
 * legacy row is detected explicitly and answered with the `expired`
 * "request a new one" outcome — the same message a genuinely timed-out code
 * gets, which is what actually happened to it — never with "Incorrect
 * verification code", which would be a lie about a code the homeowner typed
 * correctly. It is also why this is a code-side transition rather than a
 * one-shot data migration: a rolling deploy can still have old instances
 * writing unkeyed rows for a few minutes AFTER any migration ran, and those
 * rows get the same honest answer.
 */
function isLegacyUnkeyedCodeHash(storedHash: string): boolean {
  return !storedHash.startsWith(`${OTP_CODE_HASH_SCHEME}:`);
}

function generateSixDigitCode(): string {
  return String(randomInt(0, 1_000_000)).padStart(6, "0");
}

// --- Best-effort delivery (real modes only; no-op-fail gracefully) -------------------

/**
 * The OTP text, sent through the app's ONE Twilio transport
 * (src/integrations/twilio.ts's `sendSms`).
 *
 * It used to be a second, private REST call that posted
 * `MessagingServiceSid` and no `From`, while `sendSms` posted `From` and no
 * `MessagingServiceSid` — two outbound paths, two different senders. That
 * split is what made docs/ops/10dlc.md's HELP/Advanced-Opt-Out reasoning fail
 * to cover the traffic it was written for, and it meant a homeowner's
 * verification code arrived from whichever number the service happened to
 * pick rather than from the contractor's own. One transport now, so the two
 * cannot diverge again.
 *
 * `from` is the company's own `company.twilio_number`. Without one there is
 * no sender to identify this contractor, so there is no send — the caller
 * surfaces that as `deliveryUnavailable`, the outcome the signing panel
 * already knows how to word.
 *
 * Never throws: returns `false` on any failure (unconfigured, network,
 * non-2xx) so `requestOtp` can surface `deliveryUnavailable` rather than fail
 * the whole request over a delivery-channel hiccup.
 */
async function sendOtpSms(phone: string, from: string | null, code: string): Promise<boolean> {
  if (!from || !hasIntegration("twilio")) return false;
  try {
    await sendSms({
      to: phone,
      from,
      body: `Your Construction OS verification code is ${code}. It expires in ${OTP_CHALLENGE_TTL_MINUTES} minutes.`,
    });
    return true;
  } catch (error) {
    captureError(error, { stage: "otp-sms-send" });
    return false;
  }
}

/** OTP-specific email send via the Resend REST API — same pattern as src/modules/notifications/index.ts's `sendNotificationEmail`. Never throws. */
async function sendOtpEmail(email: string, code: string): Promise<boolean> {
  if (!hasIntegration("resend")) return false;
  try {
    const response = await fetch("https://api.resend.com/emails", {
      method: "POST",
      headers: { Authorization: `Bearer ${env.RESEND_API_KEY}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        from: "Construction OS <notifications@construction-os.app>",
        to: email,
        subject: "Your signing verification code",
        html: `<p>Your verification code is <strong>${code}</strong>. It expires in ${OTP_CHALLENGE_TTL_MINUTES} minutes.</p>`,
      }),
      signal: AbortSignal.timeout(5000),
    });
    return response.ok;
  } catch (error) {
    captureError(error, { stage: "otp-email-send" });
    return false;
  }
}

export interface CustomerContact {
  name: string | null;
  phone: string | null;
  email: string | null;
}

/**
 * proposal -> estimate -> property -> customer: "the customer phone/email
 * on file" (group-K-brief.md binding decision 1). Exported: src/modules/
 * contract/sign.ts (T049) reuses this SAME lookup for the native-fallback
 * signer contact and the (config-gated) embedded signer email — one
 * definition of "the customer's contact info for this proposal."
 */
export async function loadCustomerContact(
  tx: DatabaseTransaction,
  proposalRow: typeof proposal.$inferSelect,
): Promise<CustomerContact> {
  const [row] = await tx
    .select({ name: customer.primaryName, phone: customer.phone, email: customer.email })
    .from(estimate)
    .innerJoin(property, eq(property.id, estimate.propertyId))
    .innerJoin(customer, eq(customer.id, property.customerId))
    .where(eq(estimate.id, proposalRow.estimateId))
    .limit(1);
  return { name: row?.name ?? null, phone: row?.phone ?? null, email: row?.email ?? null };
}

// --- Request ---------------------------------------------------------------------------

export interface RequestOtpResult {
  mode: SignatureVerificationMode;
  /** Present (and `true`) only for a real mode whose send attempt failed, was suppressed, or had no configured integration/contact — the UI surfaces this rather than falsely implying "check your phone". */
  deliveryUnavailable?: boolean;
}

/**
 * Why an `otp_sms` code was not put on the wire, when the reason was the
 * app's own decision rather than a delivery failure. Recorded in the
 * `otp_requested` event's metadata so the audit trail says which.
 */
type OtpSmsSuppression = "opt_out" | "unverifiable_number";

/**
 * THE ONE CONSENT RULE A TRANSACTIONAL EXEMPTION DOES NOT BUY YOU.
 *
 * This send used to consult nothing: not the opt-out registry, not
 * `customer.sms_consent_basis`, not quiet hours. Two of those three omissions
 * are defensible and stay omitted — a one-time code carries no marketing, and
 * the recipient asked for it in the same minute by pressing "Sign this
 * proposal", so consent basis and quiet hours are genuine transactional
 * exemptions (docs/manual/proposals-and-signing.md §10 states plainly that
 * this text is not gated by the consent rules).
 *
 * A STOP is not one of them. Carriers require STOP to be honoured for the
 * sending number regardless of message class, and this send now uses the same
 * per-company sender the lead traffic does — so a code texted to a number that
 * replied STOP is a violation attributable to that number, whatever the
 * message said.
 *
 * A number that will not normalize is refused for the same reason rather than
 * a different one: `sms_opt_out_registry` is keyed on the normalized digits,
 * so an un-normalizable number cannot be checked against it at all, and
 * "cannot check" is not "is not opted out."
 *
 * The homeowner is not stranded by this: `requestOtp` returns
 * `deliveryUnavailable`, which is the outcome `src/app/share/[token]/
 * sign-panel.tsx` already words as "We couldn't send your code … ask them to
 * check the phone number and email they have on file for you." Their route
 * forward is the contractor — who can fix the number on file, move the
 * company to `otp_email`, or read them the code on a stub deploy.
 */
async function suppressedOtpSmsReason(
  tx: DatabaseTransaction,
  companyId: string,
  phone: string,
): Promise<OtpSmsSuppression | null> {
  const fingerprint = normalizePhoneDigits(phone);
  if (!fingerprint) return "unverifiable_number";
  return (await isPhoneOptedOut(tx, companyId, fingerprint)) ? "opt_out" : null;
}

/**
 * `POST /api/share/[token]/otp/request` (contracts/api.md): `stub` mode
 * returns `{mode: "stub"}` without sending anything; real modes generate +
 * hash + store a fresh code (superseding any prior unconsumed one is NOT
 * necessary — `verifyOtp` always reads the LATEST unconsumed row) and
 * attempt delivery. Always logs `otp_requested` with `mode` in metadata
 * (FR-013a: audit-flagged, honest about which mode was actually used).
 *
 * `otp_sms` delivery is gated on the durable opt-out registry — see
 * `suppressedOtpSmsReason` for why that one gate applies to a transactional
 * message when consent basis and quiet hours deliberately do not. The
 * challenge row is minted either way, so a suppressed request is still a
 * verifiable code the contractor can read out.
 */
export async function requestOtp(token: string, db?: Database): Promise<RequestOtpResult> {
  // THREE-PHASE SPLIT (polish audit I2 — same discipline as
  // src/jobs/sms.ts's deliverQueuedMessage and src/modules/payment/pay.ts's
  // deposit flow): the Twilio/Resend delivery fetch (5s AbortSignal
  // timeout) must never run inside an open Postgres transaction holding a
  // pooled connection. Phase 1 persists the challenge (the code hash is
  // durable at that point); delivery runs with NO transaction open; phase 2
  // records the `otp_requested` event with the actual `delivered` flag.
  // Delivery was already best-effort and never throws, so failure
  // semantics are unchanged.
  const prepared = await withoutTenant(
    async (
      tx,
    ): Promise<
      | { kind: "stub" }
      | {
          kind: "real";
          companyId: string;
          proposalId: string;
          mode: SignatureVerificationMode;
          contact: CustomerContact;
          /** The company's own sender number — `sendOtpSms`'s `From`, so the code arrives from the contractor's number like every other text. */
          senderNumber: string | null;
          /** Non-null when the app itself declined to put an `otp_sms` code on the wire — see `suppressedOtpSmsReason`. */
          suppressed: OtpSmsSuppression | null;
          code: string;
        }
    > => {
      const resolved = await resolveShareTokenRow(tx, token);
      const row = requireOptionSelectedRow(resolved);
      await assertNotRateLimited(tx, row.id);

      const [companyRow] = await tx
        .select({ signVerificationMode: company.signVerificationMode, twilioNumber: company.twilioNumber })
        .from(company)
        .where(eq(company.id, row.companyId))
        .limit(1);
      const mode: SignatureVerificationMode = companyRow?.signVerificationMode ?? "stub";

      if (mode === "stub") {
        assertStubModePermitted();
        await tx.insert(proposalEvent).values({
          companyId: row.companyId,
          proposalId: row.id,
          type: "otp_requested",
          actor: "homeowner",
          metadata: { mode: "stub" },
        });
        return { kind: "stub" };
      }

      const contact = await loadCustomerContact(tx, row);
      const code = generateSixDigitCode();
      const expiresAt = new Date(Date.now() + OTP_CHALLENGE_TTL_MINUTES * 60_000);

      // Checked inside the transaction that mints the challenge, so the
      // registry cannot change under us between the decision and the send.
      const suppressed =
        mode === "otp_sms" && contact.phone ? await suppressedOtpSmsReason(tx, row.companyId, contact.phone) : null;

      await tx.insert(otpChallenge).values({
        companyId: row.companyId,
        proposalId: row.id,
        codeHash: hashCode(code),
        mode: mode as OtpChallengeMode,
        expiresAt,
      });

      return {
        kind: "real",
        companyId: row.companyId,
        proposalId: row.id,
        mode,
        contact,
        senderNumber: companyRow?.twilioNumber ?? null,
        suppressed,
        code,
      };
    },
    db,
  );

  if (prepared.kind === "stub") {
    return { mode: "stub" };
  }

  // Phase 2: best-effort delivery, NO transaction open. A suppressed
  // `otp_sms` never reaches the wire — the challenge row still exists, so a
  // code read out over the phone still verifies.
  let delivered = false;
  if (prepared.mode === "otp_sms" && prepared.contact.phone && !prepared.suppressed) {
    delivered = await sendOtpSms(prepared.contact.phone, prepared.senderNumber, prepared.code);
  } else if (prepared.mode === "otp_email" && prepared.contact.email) {
    delivered = await sendOtpEmail(prepared.contact.email, prepared.code);
  }

  // Phase 3: record the request event with the honest delivered flag — and,
  // when the app was the one that declined, with the reason it declined, so a
  // STOP honoured on the signing path leaves a trace rather than looking like
  // an ordinary delivery failure.
  await withoutTenant(
    (tx) =>
      tx.insert(proposalEvent).values({
        companyId: prepared.companyId,
        proposalId: prepared.proposalId,
        type: "otp_requested",
        actor: "homeowner",
        metadata: prepared.suppressed
          ? { mode: prepared.mode, delivered, suppressed: prepared.suppressed }
          : { mode: prepared.mode, delivered },
      }),
    db,
  );

  return { mode: prepared.mode, deliveryUnavailable: !delivered };
}

// --- Verify ----------------------------------------------------------------------------

export interface VerifyOtpResult {
  /** Cookie VALUE for the route to set as `SIGNING_GRANT_COOKIE_NAME` — never returned to the client body. */
  grant: string;
  mode: SignatureVerificationMode;
}

/** Discriminated outcome of the inner verify transaction — see `verifyOtp`'s docstring for why a failed verification still needs to COMMIT (the attempts increment). */
type VerifyOutcome =
  | { kind: "ok"; grant: string; mode: SignatureVerificationMode }
  | { kind: "error"; code: OtpDomainError["code"]; message: string };

/**
 * `POST /api/share/[token]/otp/verify` (contracts/api.md): `stub` mode
 * accepts EXACTLY `"0000"`; real modes check the latest unconsumed,
 * unexpired `otp_challenge` row for this proposal+mode, capped at
 * `OTP_CHALLENGE_MAX_ATTEMPTS` wrong tries (group-K-brief.md binding
 * decision 1: 5-attempt cap). On success: consumes the challenge (real
 * modes), logs `otp_verified` with `mode`, and issues the short-lived
 * signing grant.
 *
 * IMPORTANT: a wrong code on a real-mode challenge must still PERSIST its
 * `attempts` increment even though verification failed — but `db.
 * transaction(...)` rolls back the ENTIRE transaction when its callback
 * throws, which would silently undo that increment (a wrong-code attempt
 * would never count against the 5-attempt cap). So the inner transaction
 * never throws on a business failure — it returns a discriminated
 * `VerifyOutcome`, always commits, and `verifyOtp` throws the
 * `OtpDomainError` AFTER the transaction has committed, once the increment
 * (or any other write) is durable.
 */
export async function verifyOtp(token: string, code: string, db?: Database): Promise<VerifyOtpResult> {
  const outcome = await withoutTenant(async (tx): Promise<VerifyOutcome> => {
    const resolved = await resolveShareTokenRow(tx, token);
    const row = requireOptionSelectedRow(resolved);
    await assertNotRateLimited(tx, row.id);

    const [companyRow] = await tx
      .select({ signVerificationMode: company.signVerificationMode })
      .from(company)
      .where(eq(company.id, row.companyId))
      .limit(1);
    const mode: SignatureVerificationMode = companyRow?.signVerificationMode ?? "stub";

    if (mode === "stub") {
      assertStubModePermitted();
      if (code !== "0000") {
        return { kind: "error", code: "invalid_code", message: "Incorrect verification code." };
      }
    } else {
      const [challenge] = await tx
        .select()
        .from(otpChallenge)
        .where(
          and(
            eq(otpChallenge.proposalId, row.id),
            eq(otpChallenge.mode, mode as OtpChallengeMode),
            isNull(otpChallenge.consumedAt),
          ),
        )
        .orderBy(desc(otpChallenge.createdAt))
        .limit(1);

      if (!challenge) {
        return { kind: "error", code: "invalid_code", message: "No verification code was requested — request one first." };
      }
      if (challenge.expiresAt.getTime() < Date.now()) {
        return { kind: "error", code: "expired", message: "This verification code has expired — request a new one." };
      }
      if (isLegacyUnkeyedCodeHash(challenge.codeHash)) {
        // See `isLegacyUnkeyedCodeHash`. Consumed here (this "error" outcome
        // still COMMITS — see this function's docstring) so the unkeyed
        // digest is retired from the live set on first touch rather than
        // lingering as an enumerable row, and answered as `expired` so the
        // homeowner is told what to do instead of being called wrong.
        await tx.update(otpChallenge).set({ consumedAt: new Date() }).where(eq(otpChallenge.id, challenge.id));
        return { kind: "error", code: "expired", message: "This verification code is no longer valid — request a new one." };
      }

      // ATOMIC ATTEMPT RESERVATION. This used to be a check-then-act — read
      // `challenge.attempts`, compare it to the cap, then write back
      // `attempts + 1` computed in JS — which is a lost update: two
      // verifications that read the same value both pass the cap check and
      // both write the same number, so N concurrent requests get N guesses
      // against a cap of 5. On a 10^6 keyspace that is the difference
      // between a cap and a formality.
      //
      // The UPDATE itself is now the arbiter, exactly the
      // guarded-UPDATE-plus-rowcount discipline every payment/proposal
      // transition uses (src/modules/proposal/send.ts, src/jobs/payments.ts):
      // the increment is computed BY POSTGRES (`attempts = attempts + 1`, so
      // nothing stale can be written back) under a `attempts < cap`
      // predicate, and `.returning()`'s rowcount is the answer. Concurrent
      // UPDATEs serialise on the row lock and re-evaluate that predicate
      // against the freshly committed value, so the cap is a hard budget.
      //
      // Note the ordering: the slot is reserved BEFORE the code is compared.
      // Reserving afterwards would still let every concurrent request get its
      // guess in before any of them wrote — the counter would be right and
      // the cap would still be bypassed. One reserved slot per comparison is
      // the property that matters; a SUCCESSFUL verification therefore also
      // spends one, which is correct (it, too, was an attempt).
      const reserved = await tx
        .update(otpChallenge)
        .set({ attempts: sql`${otpChallenge.attempts} + 1` })
        .where(
          and(
            eq(otpChallenge.id, challenge.id),
            isNull(otpChallenge.consumedAt),
            lt(otpChallenge.attempts, OTP_CHALLENGE_MAX_ATTEMPTS),
          ),
        )
        .returning({ id: otpChallenge.id });
      if (reserved.length === 0) {
        // Zero rows means the row moved between the SELECT above and this
        // UPDATE. Re-read to say WHICH — same distinguish-on-rowcount-zero
        // shape src/jobs/payments.ts's `handleChargeRefunded` uses — rather
        // than reporting one cause for both.
        const [current] = await tx
          .select({ consumedAt: otpChallenge.consumedAt })
          .from(otpChallenge)
          .where(eq(otpChallenge.id, challenge.id))
          .limit(1);
        if (current?.consumedAt) {
          return { kind: "error", code: "invalid_code", message: "This verification code has already been used — request a new one." };
        }
        return { kind: "error", code: "attempts_exceeded", message: "Too many incorrect attempts — request a new code." };
      }

      if (!safeEqual(hashCode(code), challenge.codeHash)) {
        // The reservation above is already persisted (the transaction still
        // COMMITS on this "error" outcome — see this function's docstring)
        // rather than lost to a rollback.
        return { kind: "error", code: "invalid_code", message: "Incorrect verification code." };
      }
      await tx.update(otpChallenge).set({ consumedAt: new Date() }).where(eq(otpChallenge.id, challenge.id));
    }

    await tx.insert(proposalEvent).values({
      companyId: row.companyId,
      proposalId: row.id,
      type: "otp_verified",
      actor: "homeowner",
      metadata: { mode },
    });

    return { kind: "ok", grant: issueSigningGrant(row.id, mode), mode };
  }, db);

  if (outcome.kind === "error") {
    throw new OtpDomainError(outcome.message, outcome.code);
  }
  return { grant: outcome.grant, mode: outcome.mode };
}
