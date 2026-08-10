import { expect, test } from "@playwright/test";

/**
 * Golden-path e2e spec (T044, updated to real UI selectors + the honest
 * zero-Stripe/Dropbox-Sign baseline by T057): lead -> proposal ->
 * share-link -> OTP `0000` -> NATIVE sign -> pay-unavailable-message, per
 * specs/001-estimate-to-cash/quickstart.md's "Golden path smoke" and
 * tasks.md's US2 acceptance test.
 *
 * GATING (group-J-brief.md binding decision 1, unchanged by T057): this
 * sandboxed environment has no Postgres reachable — this spec skips itself
 * cleanly whenever `E2E_DATABASE_URL`/`E2E_ENABLED` are absent, which is
 * always true here. `playwright test --list` still parses this file
 * (structural correctness), and the skip guard itself is exercised by
 * `E2E_READY`'s own boolean logic below — both verified in this task's
 * report without a live browser/DB.
 *
 * FIXTURES + AUTH (binding decision 1: "Structure it against the seeded
 * demo company fixtures + dev-session auth"): src/db/seed.ts's `seedInto`
 * creates a self-contained "Demo Roofing Co." tenant with a lead already at
 * the `estimating` stage (Linda Nguyen / 118 Birchwood Ln), an `approved`
 * estimate on that lead's property with real formula-priced lines, and a
 * `draft` proposal with one "Good" option already composed — this spec
 * picks up from there (lead creation itself is US3/T058-T062 scope, not
 * this story, and no lead-list/lead-detail UI exists yet to drive it
 * through) rather than re-deriving those fixtures through UI the app
 * doesn't have. Auth is dev-session (src/lib/auth.ts's `getDevSession`):
 * e2e/playwright.config.ts wires `E2E_DATABASE_URL` -> the webServer
 * process's `DATABASE_URL`, and passes `DEV_COMPANY_ID`/`DEV_USER_EMAIL`
 * through from whoever invokes Playwright (set to the seeded demo
 * company's actual id after running `pnpm db:seed` against
 * `E2E_DATABASE_URL` — an operational step this config cannot derive on
 * its own) — every office-page request is then already authenticated as
 * the demo owner with no login UI to drive; the share-link pages this spec
 * also visits are correctly session-less (token-capability only), matching
 * production.
 *
 * REAL SELECTORS THROUGH SIGNING (T045-T049, T090 — this same story, all
 * landed): proposal builder, share page, option selection, question form,
 * OTP request/verify, and the NATIVE-FALLBACK sign capture form (typed
 * name + ESIGN consent checkbox — src/app/share/[token]/sign-panel.tsx's
 * `native-capture` step) all exercise real, already-shipped markup.
 *
 * WHY NATIVE SIGN, NOT EMBEDDED, AND WHY PAY-UNAVAILABLE, NOT A REAL CHARGE
 * (T057, group-L-brief.md's NATIVE-FALLBACK NOTE): this spec deliberately
 * models the "DATABASE_URL configured, everything else absent" baseline —
 * the one environment this repo can self-verify without a live Stripe/
 * Dropbox Sign sandbox. `hasIntegration("dropboxSign")` being false makes
 * signing take the NATIVE fallback automatically (src/modules/contract/
 * sign.ts's `embeddedPathAvailable`); `hasIntegration("stripe")` being
 * false makes `/share/{token}/pay` render the honest "payments not
 * configured — pay the contractor directly" state (src/app/share/[token]/
 * pay/page.tsx) rather than a Stripe Payment Element — money is NEVER
 * simulated when Stripe is unconfigured (constitution). The FULL paid flow
 * (embedded Dropbox Sign + a real Stripe test-card charge) only runs in a
 * fully-configured environment and is intentionally NOT this spec's job —
 * see e2e/payment-retry.spec.ts's docstring for where that gap is tracked.
 */

const E2E_READY = Boolean(process.env.E2E_DATABASE_URL) && process.env.E2E_ENABLED === "true";

test.skip(!E2E_READY, "requires E2E_DATABASE_URL + E2E_ENABLED=true (a seeded, configured Postgres) — see this file's docstring for the exact environment shape (DB configured; Stripe/Dropbox Sign deliberately NOT)");

test.describe("golden path: lead -> proposal -> share-link -> OTP 0000 -> native sign -> pay-unavailable", () => {
  test("homeowner completes view -> select -> OTP -> native sign on a mobile viewport, and the contractor sees every event live", async ({
    page,
    browser,
  }) => {
    let shareUrl = "";

    await test.step("office: open the seeded draft proposal and approve & send it", async () => {
      await page.goto("/proposals");
      // The seeded demo proposal is on the "118 Birchwood Ln" property
      // (Linda Nguyen's lead) — data-model.md's proposal list shows the
      // property address per row (src/app/(office)/proposals/page.tsx).
      await page.getByRole("link", { name: /Birchwood Ln/i }).click();

      await expect(page.getByText(/^draft$/i)).toBeVisible();
      await page.getByRole("link", { name: "Approve & Send" }).click();
      await page.getByRole("button", { name: "Confirm & send" }).click();

      await expect(page.getByRole("status")).toContainText(/sent/i);
      const shareLinkCode = page.locator("code");
      const relativeShareUrl = (await shareLinkCode.textContent())?.trim() ?? "";
      expect(relativeShareUrl).toMatch(/^\/share\//);
      shareUrl = relativeShareUrl;
    });

    // A fresh, unauthenticated mobile context — the share page carries NO
    // session; the token itself is the only capability (src/modules/
    // proposal/share.ts).
    const homeownerContext = await browser.newContext({ viewport: { width: 390, height: 844 } });
    const homeownerPage = await homeownerContext.newPage();

    await test.step("homeowner: view the proposal (active state) and select the Good option", async () => {
      await homeownerPage.goto(shareUrl);
      await expect(homeownerPage.getByText("Good")).toBeVisible();

      await homeownerPage.getByRole("button", { name: "Select this option" }).click();
      await expect(homeownerPage.getByRole("button", { name: "Selected" })).toBeVisible();
    });

    await test.step("homeowner: asks a question and it threads into the office conversation", async () => {
      await homeownerPage.getByPlaceholder(/ask your contractor/i).fill("Can we start the week of the 20th?");
      await homeownerPage.getByRole("button", { name: "Send" }).click();
      // The share page now keeps one live region mounted per interactive
      // panel (polish audit I14 — a region injected in the same paint as its
      // content announces unreliably), so this narrows to the one that
      // carries the confirmation rather than asserting there is only ever a
      // single `role="status"` on the page. Same behavior asserted: sending a
      // question announces "sent" through a live region.
      await expect(homeownerPage.getByRole("status").filter({ hasText: /sent/i })).toContainText(/sent/i);
    });

    await test.step("homeowner: requests and verifies the stub OTP (0000, FR-013a)", async () => {
      // T048 scope: POST /api/share/{token}/otp/request then /otp/verify.
      // In stub mode (SIGN_VERIFICATION_MODE=stub, the beta default) the
      // request step never actually sends anything and the verify step
      // accepts exactly "0000".
      await homeownerPage.getByRole("button", { name: /sign (this )?proposal/i }).click();
      await homeownerPage.getByLabel(/verification code/i).fill("0000");
      await homeownerPage.getByRole("button", { name: "Verify" }).click();
      await expect(homeownerPage.getByText(/verified/i)).toBeVisible();
    });

    await test.step("homeowner: completes NATIVE signing (Dropbox Sign unconfigured -> typed-name + ESIGN-consent fallback, src/modules/contract/sign.ts's `embeddedPathAvailable`)", async () => {
      await expect(homeownerPage.getByLabel(/type your full legal name/i)).toBeVisible();
      await homeownerPage.getByLabel(/type your full legal name/i).fill("Linda Nguyen");
      await homeownerPage.getByRole("checkbox").check();
      await homeownerPage.getByRole("button", { name: "Sign" }).click();

      await expect(homeownerPage.getByText(/signed — thank you/i)).toBeVisible();
    });

    await test.step("homeowner: the share page now shows the signed-unpaid state with a working link to the pay step", async () => {
      // The SignPanel's local "done" message above yields to the parent
      // page's server-rendered "signed" state once router.refresh() lands
      // (proposal.status flips option_selected -> signed) — this step
      // waits for THAT re-render, not the transient inline confirmation.
      await expect(homeownerPage.getByText(/deposit hasn.t been collected yet/i)).toBeVisible();
      await homeownerPage.getByRole("link", { name: "Pay deposit" }).click();
    });

    await test.step("homeowner: /pay renders the honest pay-unavailable state — Stripe is unconfigured, so no money is ever simulated (group-L-brief.md NATIVE-FALLBACK NOTE)", async () => {
      await expect(homeownerPage.getByText(/payments not configured — pay the contractor directly/i)).toBeVisible();
    });

    await homeownerContext.close();

    await test.step("office: the proposal page shows every homeowner event live through signing (deposit still unpaid — Stripe is unconfigured in this baseline)", async () => {
      await page.reload();
      const activity = page.getByRole("heading", { name: "Activity" }).locator("..");
      await expect(activity.getByText(/selected an option/i)).toBeVisible();
      await expect(activity.getByText(/asked a question/i)).toBeVisible();
      await expect(activity.getByText(/verification code confirmed/i)).toBeVisible();
      await expect(activity.getByText(/^signed$/i)).toBeVisible();
      await expect(activity.getByText(/deposit paid/i)).not.toBeVisible();
    });
  });
});
