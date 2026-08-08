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
  },
  projects: [
    {
      name: "chromium",
      use: { ...devices["Desktop Chrome"] },
    },
  ],
});
