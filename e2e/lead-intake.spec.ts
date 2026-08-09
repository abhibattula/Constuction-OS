import { expect, test } from "@playwright/test";

/**
 * Lead-intake integration spec (T066, group-M-brief.md binding decision
 * 10): "form submit -> thank-you; manual creation -> board placement;
 * (inbound-text simulation documented as job-level covered — vitest covers
 * it; the spec asserts UI-reachable paths)." Inbound-SMS auto-lead-creation
 * has no UI to drive (it's a webhook -> Inngest job path) — that channel is
 * exercised on real Postgres in src/jobs/sms.test.ts and
 * src/integrations/twilio.contract.test.ts instead; this spec covers only
 * the two UI-reachable channels.
 *
 * GATING (same as golden-path.spec.ts/payment-retry.spec.ts): this
 * sandboxed environment has no Postgres reachable — skips itself cleanly
 * whenever E2E_DATABASE_URL/E2E_ENABLED are absent (always true here).
 * `playwright test --list` still parses this file structurally.
 *
 * FIXTURES + AUTH: same seeded "Demo Roofing Co." tenant (src/db/seed.ts,
 * slug "demo-roofing") and dev-session auth every other e2e spec uses.
 */

const E2E_READY = Boolean(process.env.E2E_DATABASE_URL) && process.env.E2E_ENABLED === "true";

test.skip(!E2E_READY, "requires E2E_DATABASE_URL + E2E_ENABLED=true (a seeded, configured Postgres) — see this file's docstring");

test.describe("lead intake: hosted form + manual creation", () => {
  test("hosted form: a homeowner submission reaches the thank-you state", async ({ page }) => {
    await page.goto("/forms/demo-roofing");
    await expect(page.getByRole("heading", { name: /request a roofing quote/i })).toBeVisible();

    await page.getByLabel("Name").fill("Playwright Test Homeowner");
    await page.getByLabel("Phone").fill("+15125559999");
    await page.getByLabel(/address line 1/i).fill("42 Test Ln");
    await page.getByLabel("City").fill("Austin");
    await page.getByLabel("State").fill("TX");
    await page.getByLabel("ZIP").fill("78701");
    await page.getByRole("button", { name: /request a quote/i }).click();

    await expect(page.getByRole("status")).toContainText(/thanks — we received your request/i);
  });

  test("manual creation: a staff-logged phone call lands on the pipeline board in the New column", async ({ page }) => {
    await page.goto("/leads/new");
    await expect(page.getByRole("heading", { name: "New lead" })).toBeVisible();

    const uniqueName = `Playwright Manual Lead ${Date.now()}`;
    await page.getByLabel("Customer name").fill(uniqueName);
    await page.getByLabel(/address line 1/i).fill("99 Manual Ave");
    await page.getByLabel("City").fill("Austin");
    await page.getByLabel("State").fill("TX");
    await page.getByLabel("ZIP").fill("78702");
    await page.getByRole("button", { name: "Create lead" }).click();

    // Redirects to the new lead's detail page.
    await expect(page.getByRole("heading", { name: uniqueName })).toBeVisible();
    await expect(page.getByText(/^new$/i)).toBeVisible();

    // Board placement: the same lead shows up under the "New" column.
    await page.goto("/leads");
    await expect(page.getByRole("link", { name: uniqueName })).toBeVisible();
  });
});
