/**
 * Share-token resolution stub (T021). Real resolution lands with T040 — for
 * now this just pins the "always null" contract the share page shell
 * depends on (src/app/share/[token]/page.tsx).
 */
import { describe, expect, it } from "vitest";
import { resolveShareToken } from "./share";

describe("resolveShareToken", () => {
  it("returns null for any token (no proposal schema yet)", async () => {
    await expect(resolveShareToken("any-token")).resolves.toBeNull();
    await expect(resolveShareToken("")).resolves.toBeNull();
    await expect(resolveShareToken("' OR 1=1 --")).resolves.toBeNull();
  });
});
