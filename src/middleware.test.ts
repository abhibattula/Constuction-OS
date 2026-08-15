/**
 * Middleware route-matcher regression guard (code review fix round 1,
 * CRITICAL 1): `/api/forms/{companySlug}/leads` (T058's hosted lead form
 * POST) was NOT in `PUBLIC_ROUTES` — only `/forms(.*)` was listed, which
 * does NOT match `/api/forms/...` (two unrelated path prefixes to Clerk's
 * matcher). Every anonymous homeowner submission would 404 on
 * `auth.protect()` in any Clerk-configured deploy; invisible in this
 * sandbox (no Clerk keys). Uses Clerk's OWN `createRouteMatcher` (the exact
 * function `middleware.ts` uses at runtime) against the real
 * `PUBLIC_ROUTES` array, so this test exercises the real matching
 * semantics, not a reimplementation of them.
 */
import { NextRequest } from "next/server";
import { describe, expect, it } from "vitest";
import { createRouteMatcher } from "@clerk/nextjs/server";
import { PRIVACY_POLICY_HREF, TERMS_HREF } from "@/lib/consent-copy";
import { PUBLIC_ROUTES } from "./middleware";

const isPublicRoute = createRouteMatcher(PUBLIC_ROUTES);

function pathIsPublic(pathname: string): boolean {
  return isPublicRoute(new NextRequest(new URL(pathname, "https://app.construction-os.test")));
}

describe("middleware PUBLIC_ROUTES", () => {
  it("includes every public API surface", () => {
    expect(pathIsPublic("/api/forms/demo-roofing/leads")).toBe(true);
    expect(pathIsPublic("/api/share/some-token/select-option")).toBe(true);
    expect(pathIsPublic("/api/share/some-token/sign")).toBe(true);
    expect(pathIsPublic("/api/webhooks/twilio")).toBe(true);
    expect(pathIsPublic("/api/webhooks/stripe")).toBe(true);
    expect(pathIsPublic("/api/webhooks/sign")).toBe(true);
    expect(pathIsPublic("/api/inngest")).toBe(true);
  });

  it("includes the public office-adjacent pages", () => {
    expect(pathIsPublic("/")).toBe(true);
    expect(pathIsPublic("/sign-in")).toBe(true);
    expect(pathIsPublic("/share/some-token")).toBe(true);
    expect(pathIsPublic("/forms/demo-roofing")).toBe(true);
  });

  it("includes the two pages the SMS consent disclosure links to", () => {
    // A homeowner reading these has no session and never will — a Clerk
    // redirect here would be the same dead end the 404 was.
    expect(pathIsPublic(PRIVACY_POLICY_HREF)).toBe(true);
    expect(pathIsPublic(TERMS_HREF)).toBe(true);
  });

  it("excludes authenticated office API routes", () => {
    expect(pathIsPublic("/api/uploads")).toBe(false);
    expect(pathIsPublic("/api/notifications")).toBe(false);
  });

  it("excludes authenticated office pages", () => {
    expect(pathIsPublic("/leads")).toBe(false);
    expect(pathIsPublic("/leads/new")).toBe(false);
    expect(pathIsPublic("/settings/messaging")).toBe(false);
    expect(pathIsPublic("/estimates")).toBe(false);
    expect(pathIsPublic("/proposals")).toBe(false);
  });
});
