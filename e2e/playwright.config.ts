import { defineConfig, devices } from "@playwright/test";

/**
 * Playwright config for the Construction OS golden-workflow e2e suite.
 *
 * Locally: Playwright boots `pnpm dev` against this baseURL and reuses an
 * already-running dev server if one is up.
 * In CI: the workflow builds the app first and Playwright boots `pnpm start`
 * against the production build (see .github/workflows/ci.yml `e2e` job).
 *
 * See T004 in specs/001-estimate-to-cash/tasks.md. This is baseline
 * scaffolding — the golden workflow spec (lead -> paid deposit) lands with
 * the user-story tasks that implement each step.
 *
 * T057 (group-L-brief.md binding decision 7): the golden-path/payment-retry
 * specs gate themselves on `E2E_DATABASE_URL` + `E2E_ENABLED=true` (see
 * golden-path.spec.ts's docstring) — but gating the SPEC is not enough on
 * its own: the `webServer`-spawned Next.js PROCESS itself also needs
 * `DATABASE_URL` (so office/share pages can actually query real data) and
 * `DEV_COMPANY_ID`/`DEV_USER_EMAIL` (so `src/lib/auth.ts`'s dev-session path
 * authenticates every office request as the seeded demo company's owner —
 * see src/db/seed.ts). Wired here, once, rather than duplicated into every
 * spec file: `E2E_DATABASE_URL` (a distinct name from the app's own
 * `DATABASE_URL`, deliberately — running e2e must never accidentally point
 * at whatever `DATABASE_URL` happens to be set in the shell already) maps
 * onto the spawned process's `DATABASE_URL`, and `DEV_COMPANY_ID`/
 * `DEV_USER_EMAIL` pass through unchanged from whoever invokes Playwright
 * (that value is only known after running `pnpm db:seed` against
 * `E2E_DATABASE_URL` and reading back the seeded company's id — an
 * operational step, not something this config can derive on its own).
 * Every other env var (STRIPE_*, DROPBOX_SIGN_*, ...) also passes through
 * unchanged via the `...process.env` spread — a fully-configured E2E
 * environment exercises the real paid-deposit flow; the DB-only baseline
 * this repo can self-verify exercises the honest pay-unavailable path
 * instead (see golden-path.spec.ts).
 */
const PORT = 3000;
const baseURL = `http://localhost:${PORT}`;
const isCI = Boolean(process.env.CI);

export default defineConfig({
  testDir: "./",
  testMatch: /.*\.spec\.ts/,
  fullyParallel: true,
  forbidOnly: isCI,
  retries: isCI ? 2 : 0,
  workers: isCI ? 1 : undefined,
  reporter: isCI
    ? [["dot"], ["html", { open: "never", outputFolder: "playwright-report" }]]
    : "list",
  use: {
    baseURL,
    trace: "on-first-retry",
  },
  webServer: {
    command: isCI ? "pnpm start" : "pnpm dev",
    url: baseURL,
    reuseExistingServer: !isCI,
    timeout: 120_000,
    env: {
      ...process.env,
      ...(process.env.E2E_DATABASE_URL ? { DATABASE_URL: process.env.E2E_DATABASE_URL } : {}),
      ...(process.env.DEV_COMPANY_ID ? { DEV_COMPANY_ID: process.env.DEV_COMPANY_ID } : {}),
      DEV_USER_EMAIL: process.env.DEV_USER_EMAIL ?? "owner@demo.local",
      // e2e/export.spec.ts (T072): same "E2E_-prefixed, deliberately
      // distinct from whatever's already in the shell" pattern as
      // E2E_DATABASE_URL above — only mapped when explicitly provided, so
      // a shell that already exports plain R2_* (e.g. for local `pnpm dev`)
      // keeps working unchanged via the `...process.env` spread.
      ...(process.env.E2E_R2_ACCOUNT_ID ? { R2_ACCOUNT_ID: process.env.E2E_R2_ACCOUNT_ID } : {}),
      ...(process.env.E2E_R2_ACCESS_KEY_ID ? { R2_ACCESS_KEY_ID: process.env.E2E_R2_ACCESS_KEY_ID } : {}),
      ...(process.env.E2E_R2_SECRET_ACCESS_KEY ? { R2_SECRET_ACCESS_KEY: process.env.E2E_R2_SECRET_ACCESS_KEY } : {}),
      ...(process.env.E2E_R2_BUCKET_NAME ? { R2_BUCKET_NAME: process.env.E2E_R2_BUCKET_NAME } : {}),
    },
  },
  projects: [
    {
      name: "chromium",
      use: { ...devices["Desktop Chrome"] },
    },
  ],
});
