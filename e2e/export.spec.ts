import { expect, test } from "@playwright/test";

/**
 * Import -> export round-trip e2e spec (T072, group-N-brief.md): "import a
 * small CSV via UI -> apply -> run export -> assert bundle contains the
 * imported rows." This is the environment-gated half of T072 — the
 * ALWAYS-ON half (no live DB/R2 needed) is
 * src/modules/export/import-round-trip.test.ts's plain vitest test, which
 * proves the same completeness guarantee (FR-018) byte-faithfully without
 * depending on this spec ever running.
 *
 * GATING (same shape as e2e/golden-path.spec.ts's binding decision 1, plus
 * an ADDITIONAL requirement this story introduces: R2 credentials). Both
 * the price-book import UI (T068, presigned upload) and the export bundle
 * (T071, uploaded to R2 + presigned for download) are structurally
 * unavailable without R2 configured (`hasIntegration("r2")`) — so on top of
 * `E2E_DATABASE_URL`/`E2E_ENABLED=true`, this spec ALSO requires
 * `E2E_R2_ACCOUNT_ID`/`E2E_R2_ACCESS_KEY_ID`/`E2E_R2_SECRET_ACCESS_KEY`/
 * `E2E_R2_BUCKET_NAME` to be set (mapped onto the spawned server process's
 * `R2_*` vars the same way e2e/playwright.config.ts already maps
 * `E2E_DATABASE_URL` -> `DATABASE_URL`), or plain `R2_*` vars already
 * present in the invoking shell (the config's `...process.env` passthrough
 * covers that case for free). This sandboxed environment has none of these
 * — this spec skips itself cleanly; `playwright test --list` still parses
 * it (structural correctness).
 *
 * `run export` is driven via the authenticated API routes directly
 * (`POST /api/export` / `GET /api/export/{id}` — contracts/api.md), not a
 * dedicated settings page (T071's scope is the API surface, not a UI) —
 * `page.request` reuses the browser context's session, so this still
 * exercises the real `requireRole("owner_office")` gate.
 */

const E2E_READY =
  Boolean(process.env.E2E_DATABASE_URL) &&
  process.env.E2E_ENABLED === "true" &&
  Boolean(process.env.E2E_R2_ACCOUNT_ID || process.env.R2_ACCOUNT_ID) &&
  Boolean(process.env.E2E_R2_ACCESS_KEY_ID || process.env.R2_ACCESS_KEY_ID) &&
  Boolean(process.env.E2E_R2_SECRET_ACCESS_KEY || process.env.R2_SECRET_ACCESS_KEY) &&
  Boolean(process.env.E2E_R2_BUCKET_NAME || process.env.R2_BUCKET_NAME);

test.skip(
  !E2E_READY,
  "requires E2E_DATABASE_URL + E2E_ENABLED=true + R2 credentials (E2E_R2_* or R2_*) — see this file's docstring",
);

const CSV_ITEM_NAME = "E2E Round Trip Shingle Bundle";
const CSV_SKU = "E2E-RT-1";
const priceBookCsv = `name,unit,unitCost,sku\n${CSV_ITEM_NAME},bundle,42.50,${CSV_SKU}\n`;

test.describe("import -> export round trip: a CSV-imported price book item survives into a fresh export bundle", () => {
  test("upload CSV -> confirm mapping -> apply -> request export -> bundle contains the imported item", async ({ page }) => {
    await test.step("office: upload a price-book CSV via the import UI", async () => {
      await page.goto("/settings/price-book/import");
      const fileChooserPromise = page.waitForEvent("filechooser");
      await page.getByLabel(/upload a price book csv/i).click();
      const fileChooser = await fileChooserPromise;
      await fileChooser.setFiles({ name: "e2e-price-book.csv", mimeType: "text/csv", buffer: Buffer.from(priceBookCsv, "utf-8") });

      // The uploader navigates to ?batchId=... once the batch is created.
      await expect(page).toHaveURL(/batchId=/);
    });

    await test.step("office: wait for the mapping proposal, then confirm it (heuristic-only — headers match target field keys exactly)", async () => {
      await expect(page.getByRole("button", { name: "Confirm mapping" })).toBeVisible({ timeout: 30_000 });
      await page.getByRole("button", { name: "Confirm mapping" }).click();
    });

    await test.step("office: review step shows the row count, then apply (nothing applies unreviewed — US4-AS1)", async () => {
      await expect(page.getByRole("button", { name: "Apply import" })).toBeVisible();
      await page.getByRole("button", { name: "Apply import" }).click();
    });

    await test.step("office: the batch shows 'applied' with 1 item added and 0 skipped", async () => {
      await expect(page.getByText(/applied — 1 item/i)).toBeVisible();
    });

    await test.step("office: the imported item is visible in the price book", async () => {
      await page.goto("/settings/price-book");
      await expect(page.getByText(CSV_ITEM_NAME)).toBeVisible();
    });

    let bundleUrl = "";
    await test.step("office: request an export (POST /api/export) and poll until ready (GET /api/export/{id})", async () => {
      const postResponse = await page.request.post("/api/export");
      expect(postResponse.status()).toBe(202);
      const { exportJobId } = (await postResponse.json()) as { exportJobId: string };
      expect(exportJobId).toBeTruthy();

      for (let attempt = 0; attempt < 30; attempt += 1) {
        const getResponse = await page.request.get(`/api/export/${exportJobId}`);
        const body = (await getResponse.json()) as { status: string; bundleUrl: string | null };
        if (body.status === "ready") {
          bundleUrl = body.bundleUrl ?? "";
          break;
        }
        if (body.status === "failed") {
          throw new Error("export job failed");
        }
        await page.waitForTimeout(2000);
      }
      expect(bundleUrl).toMatch(/^https?:\/\//);
    });

    await test.step("the presigned bundle contains the imported price-book item, byte-faithfully", async () => {
      const zipResponse = await page.request.get(bundleUrl);
      expect(zipResponse.ok()).toBe(true);
      const zipBuffer = await zipResponse.body();

      const { readZip } = await import("../src/modules/export/zip");
      const entries = readZip(zipBuffer);
      const jsonEntry = entries.find((e) => e.name === "price_book_items/price_book_items.json");
      expect(jsonEntry).toBeDefined();
      const items = JSON.parse(jsonEntry!.data.toString("utf-8")) as Array<{ name: string; sku: string | null; origin: string }>;
      const imported = items.find((i) => i.name === CSV_ITEM_NAME);
      expect(imported).toBeDefined();
      expect(imported?.sku).toBe(CSV_SKU);
      expect(imported?.origin).toBe("imported");
    });
  });
});
