// SERVER-ONLY MODULE: this file reads process.env (including secrets) and
// must never be imported from a Client Component or any code shipped to the
// browser bundle. `server-only` enforces this at build time — importing this
// module from client-bundled code throws. (Under plain Vitest/Node, the
// `server-only` specifier is aliased to an empty stub — see
// vitest.config.ts and src/test/stubs/server-only.ts — so unit tests keep
// working.)
import "server-only";

import { z } from "zod";

/**
 * Environment schema for Construction OS.
 *
 * Every external-service variable group is OPTIONAL. The app must boot with
 * zero secrets configured — integrations feature-flag themselves off when
 * their required variables are absent (see `hasIntegration` below).
 */
export const envSchema = z.object({
  // --- Runtime ---------------------------------------------------------------
  // Set by Next/Node ("development" | "test" | "production"). Kept as a
  // plain optional string so an unusual host value can never fail env
  // parsing; consumers compare against "production" (e.g. the dev-session
  // guard in src/lib/auth.ts).
  NODE_ENV: z.string().optional(),

  // --- Database -----------------------------------------------------------
  DATABASE_URL: z.string().url().optional(),

  // --- Clerk (auth + organizations) ---------------------------------------
  CLERK_PUBLISHABLE_KEY: z.string().optional(),
  CLERK_SECRET_KEY: z.string().optional(),
  CLERK_WEBHOOK_SECRET: z.string().optional(),

  // --- Stripe (payments) + Stripe Connect (marketplace payouts) -----------
  STRIPE_SECRET_KEY: z.string().optional(),
  STRIPE_WEBHOOK_SECRET: z.string().optional(),
  STRIPE_CONNECT_CLIENT_ID: z.string().optional(),
  STRIPE_CONNECT_WEBHOOK_SECRET: z.string().optional(),
  /**
   * The Connect platform's own publishable key (`pk_...`) — safe to expose
   * to the browser (it authorizes nothing by itself), but deliberately NOT
   * `NEXT_PUBLIC_`-prefixed: same convention CLERK_PUBLISHABLE_KEY already
   * establishes in this file (src/middleware.ts's docstring) — server code
   * reads it from here and passes it explicitly as a prop to the client
   * component that calls `loadStripe` (src/app/share/[token]/pay/pay-panel.tsx),
   * rather than relying on Next's build-time NEXT_PUBLIC_ inlining.
   */
  STRIPE_PUBLISHABLE_KEY: z.string().optional(),

  // --- Wisetack (homeowner financing referral — T054) ----------------------
  // Referral-only: no API calls carry these; WISETACK_MERCHANT_ID composes a
  // static prequalification link. Absent -> the financing section never
  // renders (src/integrations/wisetack.ts).
  WISETACK_MERCHANT_ID: z.string().optional(),

  // --- Twilio (SMS / A2P 10DLC) --------------------------------------------
  TWILIO_ACCOUNT_SID: z.string().optional(),
  TWILIO_AUTH_TOKEN: z.string().optional(),
  TWILIO_MESSAGING_SERVICE_SID: z.string().optional(),

  // --- Dropbox Sign (embedded e-sign) --------------------------------------
  // No separate "webhook secret" — Dropbox Sign's callback verification
  // scheme (src/integrations/webhook-verify.ts's `verifySignSignature`) uses
  // the API key itself as the HMAC key, so DROPBOX_SIGN_API_KEY covers both
  // calling the API and verifying its callbacks (T085, group-J-brief.md).
  DROPBOX_SIGN_API_KEY: z.string().optional(),
  DROPBOX_SIGN_CLIENT_ID: z.string().optional(),

  // --- Anthropic (Claude API) ----------------------------------------------
  ANTHROPIC_API_KEY: z.string().optional(),

  // --- Cloudflare R2 (photos/documents/report PDFs) ------------------------
  // NOTE (fix round 1, review finding 1): there is deliberately NO
  // R2_PUBLIC_URL and the bucket MUST stay private. It holds every
  // tenant's photos, imports, logos, signed-contract documents, and export
  // bundles under nothing but a companyId/ key prefix — a public bucket
  // would make any known key an anonymous cross-tenant read (C2's exact
  // attack). All reads go through short-lived presigned GETs
  // (src/integrations/r2.ts `presignMediaUrl`/`presignDownload`), which
  // assert the tenant prefix.
  R2_ACCOUNT_ID: z.string().optional(),
  R2_ACCESS_KEY_ID: z.string().optional(),
  R2_SECRET_ACCESS_KEY: z.string().optional(),
  R2_BUCKET_NAME: z.string().optional(),

  // --- Google Maps (geocoding) ---------------------------------------------
  GOOGLE_MAPS_KEY: z.string().optional(),

  // --- Resend (transactional email — notification fallback) ----------------
  RESEND_API_KEY: z.string().optional(),

  // --- Inngest (background jobs) -------------------------------------------
  INNGEST_EVENT_KEY: z.string().optional(),
  INNGEST_SIGNING_KEY: z.string().optional(),

  // --- Sentry (error + trace capture) ---------------------------------------
  SENTRY_DSN: z.string().optional(),

  // --- PostHog (product analytics + SC funnel measurement) ------------------
  POSTHOG_API_KEY: z.string().optional(),
  POSTHOG_HOST: z.string().default("https://us.i.posthog.com"),

  // --- Signing verification mode --------------------------------------------
  // Polish audit C3 — two jobs, both real now (previously declared but never
  // read anywhere):
  //   1. PRODUCTION OPT-IN: `company.sign_verification_mode` defaults to
  //      "stub" (OTP always `0000`). In production, stub-mode OTP is
  //      REFUSED (src/modules/contract/otp.ts fails closed) unless this var
  //      is EXPLICITLY set to "stub" — deliberately no z.default() here,
  //      because a defaulted value is indistinguishable from an explicit
  //      operator decision, and this gate exists precisely to force one.
  //   2. PROVISIONING DEFAULT: scripts/provision-company.ts seeds new
  //      companies' sign_verification_mode from it when set.
  // Vocabulary matches company.sign_verification_mode exactly (the old
  // "live" value mapped to no real mode and was never read).
  SIGN_VERIFICATION_MODE: z.enum(["stub", "otp_sms", "otp_email"]).optional(),

  // --- App secret (HMAC signing key for short-lived capability grants) ------
  // Used by src/modules/contract/otp.ts to sign the post-OTP-verify
  // "signing grant" cookie (proves a homeowner passed the OTP step before
  // POST /api/share/[token]/sign will proceed). Optional so the app boots
  // with zero env vars (constitution: zero-env boot) — when absent, otp.ts
  // falls back to a fixed DEV-ONLY constant.
  //
  // LOUD WARNING: that fallback constant ships in this repo's source and is
  // therefore PUBLIC — it is fine for local dev/tests (where OTP is always
  // stub mode `0000` anyway) but must NEVER be relied on in a production
  // deploy: anyone who read this file could forge a valid signing grant
  // without ever passing OTP. Set a real random APP_SECRET before public
  // launch (T082 launch-gate scope).
  APP_SECRET: z.string().optional(),

  // --- Dev/no-keys session (see src/lib/auth.ts) -----------------------------
  // When Clerk keys are absent AND NODE_ENV is not "production",
  // `getSession()` returns a synthetic session built from these two (or
  // null when they're unset). Ignored entirely once Clerk is configured,
  // and NEVER honored in production — a prod deploy carrying these vars
  // must not grant anonymous visitors a session. DEV_USER_ROLE defaults to
  // "owner_office" in auth.ts.
  DEV_COMPANY_ID: z.string().uuid().optional(),
  DEV_USER_EMAIL: z.string().optional(),
  // Spelled out rather than imported from src/db/schema/user.ts: this module
  // must stay parseable with zero database dependencies (it is what decides
  // whether a database is configured at all). src/lib/auth.roles.test.ts
  // asserts this list against APP_USER_ROLES so the two cannot drift — a role
  // a developer cannot select in dev is a role nobody exercises.
  DEV_USER_ROLE: z.enum(["owner_office", "sales", "estimator"]).optional(),
});

export type Env = z.infer<typeof envSchema>;

/** A plain string-keyed env source, e.g. `process.env` or a test fixture. */
export type EnvSource = Record<string, string | undefined>;

/**
 * Parse an environment source (defaults to `process.env`) against the
 * schema. Exposed separately from the `env` singleton so tests can parse
 * arbitrary env shapes without mutating `process.env` or reaching for
 * module-registry tricks.
 */
export function parseEnv(source: EnvSource = process.env): Env {
  return envSchema.parse(source);
}

/** The parsed, typed environment for this process. */
export const env: Env = parseEnv();

/**
 * Names of optional external integrations whose availability can be
 * feature-flagged based on which variables are present.
 */
export type IntegrationName =
  | "database"
  | "clerk"
  | "stripe"
  | "stripeConnect"
  | "twilio"
  | "dropboxSign"
  | "anthropic"
  | "r2"
  | "googleMaps"
  | "resend"
  | "inngest"
  | "sentry"
  | "posthog"
  | "wisetack";

const integrationChecks: Record<IntegrationName, (e: Env) => boolean> = {
  database: (e) => Boolean(e.DATABASE_URL),
  clerk: (e) => Boolean(e.CLERK_PUBLISHABLE_KEY && e.CLERK_SECRET_KEY),
  stripe: (e) => Boolean(e.STRIPE_SECRET_KEY && e.STRIPE_WEBHOOK_SECRET),
  stripeConnect: (e) => Boolean(e.STRIPE_CONNECT_CLIENT_ID && e.STRIPE_CONNECT_WEBHOOK_SECRET),
  twilio: (e) =>
    Boolean(e.TWILIO_ACCOUNT_SID && e.TWILIO_AUTH_TOKEN && e.TWILIO_MESSAGING_SERVICE_SID),
  dropboxSign: (e) => Boolean(e.DROPBOX_SIGN_API_KEY && e.DROPBOX_SIGN_CLIENT_ID),
  anthropic: (e) => Boolean(e.ANTHROPIC_API_KEY),
  r2: (e) =>
    Boolean(e.R2_ACCOUNT_ID && e.R2_ACCESS_KEY_ID && e.R2_SECRET_ACCESS_KEY && e.R2_BUCKET_NAME),
  googleMaps: (e) => Boolean(e.GOOGLE_MAPS_KEY),
  resend: (e) => Boolean(e.RESEND_API_KEY),
  inngest: (e) => Boolean(e.INNGEST_EVENT_KEY && e.INNGEST_SIGNING_KEY),
  sentry: (e) => Boolean(e.SENTRY_DSN),
  posthog: (e) => Boolean(e.POSTHOG_API_KEY),
  wisetack: (e) => Boolean(e.WISETACK_MERCHANT_ID),
};

/**
 * Whether a given integration's required variables are present. Defaults to
 * checking the process-wide `env` singleton; pass an explicit `Env` (e.g.
 * from `parseEnv`) in tests.
 */
export function hasIntegration(name: IntegrationName, source: Env = env): boolean {
  return integrationChecks[name](source);
}
