import { expect, test } from "@playwright/test";

/**
 * Baseline fixture (T004, updated by T020): proves the Playwright harness
 * itself works end to end — the app boots and renders the root layout/app
 * shell. "/" is now the authenticated office dashboard
 * (src/app/(office)/page.tsx); with zero env vars (no DEV_COMPANY_ID/
 * DEV_USER_EMAIL, no Clerk keys) there is no session, so the (office)
 * layout redirects to `/sign-in`, which renders the dev-mode explainer
 * (src/app/sign-in/page.tsx). The real golden-workflow spec (lead -> paid
 * deposit) is added alongside the user-story tasks that implement it.
 */
test("home page redirects an unauthenticated visitor to sign-in and renders the shell", async ({ page }) => {
  const response = await page.goto("/");

  expect(response?.status()).toBe(200);
  await expect(page).toHaveTitle("Construction OS");
  await expect(page).toHaveURL(/\/sign-in$/);
  await expect(page.getByRole("heading", { name: /sign in/i })).toBeVisible();
});
