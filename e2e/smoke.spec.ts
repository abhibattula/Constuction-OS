import { expect, test } from "@playwright/test";

/**
 * Baseline fixture (T004): proves the Playwright harness itself works end to
 * end — the app boots, serves a 200, and renders the root layout/app shell.
 * The real golden-workflow spec (lead -> paid deposit) is added alongside
 * the user-story tasks that implement it.
 */
test("home page loads and renders the app shell", async ({ page }) => {
  const response = await page.goto("/");

  expect(response?.status()).toBe(200);
  await expect(page).toHaveTitle("Construction OS");
  await expect(page.getByRole("heading", { name: "Construction OS" })).toBeVisible();
});
