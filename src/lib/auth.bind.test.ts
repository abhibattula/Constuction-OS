/**
 * `bindClerkIdentity` — the invited-owner login fix (docs/known-limitations
 * 7.2), against real Postgres (pglite) with zero environment variables.
 *
 * WHAT THIS PINS. Before this function existed, `scripts/provision-company.ts`
 * wrote the owner's `app_user` row with `clerk_id = null` and NOTHING ever
 * filled it in, while `getSession()` matched on it — so the first thing a
 * paying customer does could not produce a session. These tests drive the
 * bind directly (Clerk's own API is the injected `loadVerifiedEmails`
 * thunk, the only part that needs an account) and assert both halves: the
 * invited person gets in, and nobody else can get in on their address.
 *
 * The takeover cases are the point. `bindClerkIdentity` hands a human
 * access to a tenant, so every refusal below is asserted on the DATABASE
 * (`clerk_id` unchanged, no audit row), not just on the returned value.
 */
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { auditLog } from "@/db/schema/audit";
import { company } from "@/db/schema/company";
import { appUser } from "@/db/schema/user";
import { withoutTenant } from "@/db/tenancy";
import { createTestDb, type TestDb } from "@/test/db";
import { bindClerkIdentity, verifiedEmailsOf } from "./auth";

let testDb: TestDb;

/** company slug -> ids, so each case gets an isolated tenant. */
interface Fixture {
  companyId: string;
  ownerUserId: string;
  salesUserId: string;
}

const ORG_A = "org_alpha";
const ORG_B = "org_bravo";

async function makeCompany(
  slug: string,
  clerkOrgId: string | null,
  seats: { email: string; role: "owner_office" | "sales"; clerkId?: string }[],
): Promise<{ companyId: string; seatIds: string[] }> {
  return withoutTenant(async (tx) => {
    const [row] = await tx
      .insert(company)
      .values({ name: slug, slug, ...(clerkOrgId ? { clerkOrgId } : {}) })
      .returning({ id: company.id });
    const companyId = row!.id;
    const seatIds: string[] = [];
    for (const seat of seats) {
      const [created] = await tx
        .insert(appUser)
        .values({
          companyId,
          email: seat.email,
          name: seat.email.split("@")[0]!,
          role: seat.role,
          ...(seat.clerkId ? { clerkId: seat.clerkId } : {}),
        })
        .returning({ id: appUser.id });
      seatIds.push(created!.id);
    }
    return { companyId, seatIds };
  }, testDb.db);
}

async function clerkIdOf(userId: string): Promise<string | null> {
  const [row] = await withoutTenant(
    (tx) => tx.select({ clerkId: appUser.clerkId }).from(appUser).where(eq(appUser.id, userId)).limit(1),
    testDb.db,
  );
  return row?.clerkId ?? null;
}

async function bindAuditRowsFor(userId: string) {
  return withoutTenant(
    (tx) => tx.select().from(auditLog).where(eq(auditLog.entityId, userId)),
    testDb.db,
  );
}

/** Clerk reports only VERIFIED addresses — `loadClerkVerifiedEmails` filters them. */
const verified = (...emails: string[]) => vi.fn(async () => emails);

beforeAll(async () => {
  testDb = await createTestDb();
});

afterAll(async () => {
  await testDb.close();
});

describe("the invited owner can log in (7.2)", () => {
  let fx: Fixture;

  beforeAll(async () => {
    const made = await makeCompany("acme-roofing", ORG_A, [
      { email: "owner@acme.test", role: "owner_office" },
      { email: "rep@acme.test", role: "sales" },
    ]);
    fx = { companyId: made.companyId, ownerUserId: made.seatIds[0]!, salesUserId: made.seatIds[1]! };
  });

  it("binds the provisioned owner seat on the first authenticated request and returns its session", async () => {
    expect(await clerkIdOf(fx.ownerUserId)).toBeNull();

    const session = await bindClerkIdentity(
      { clerkUserId: "user_owner", clerkOrgId: ORG_A, loadVerifiedEmails: verified("owner@acme.test") },
      testDb.db,
    );

    expect(session).toEqual({ userId: fx.ownerUserId, companyId: fx.companyId, role: "owner_office" });
    expect(await clerkIdOf(fx.ownerUserId)).toBe("user_owner");
  });

  it("audits the grant with its pre-image, because it gives a human access to a tenant", async () => {
    const rows = (await bindAuditRowsFor(fx.ownerUserId)).filter(
      (r) => r.entityType === "app_user" && r.action === "clerk_identity_bound",
    );
    expect(rows).toHaveLength(1);
    expect(rows[0]!.actor).toBe("system");
    expect(rows[0]!.previousValue).toMatchObject({ clerkId: null, email: "owner@acme.test" });
    expect(rows[0]!.newValue).toMatchObject({
      clerkId: "user_owner",
      clerkOrgId: ORG_A,
      matchedEmail: "owner@acme.test",
    });
  });

  it("is idempotent: the same identity re-binding writes no second audit row", async () => {
    const session = await bindClerkIdentity(
      { clerkUserId: "user_owner", clerkOrgId: ORG_A, loadVerifiedEmails: verified("owner@acme.test") },
      testDb.db,
    );
    expect(session).toEqual({ userId: fx.ownerUserId, companyId: fx.companyId, role: "owner_office" });

    const rows = (await bindAuditRowsFor(fx.ownerUserId)).filter((r) => r.action === "clerk_identity_bound");
    expect(rows).toHaveLength(1);
  });

  it("binds an invited SALES seat with its own role — not everyone becomes an owner", async () => {
    const session = await bindClerkIdentity(
      { clerkUserId: "user_rep", clerkOrgId: ORG_A, loadVerifiedEmails: verified("rep@acme.test") },
      testDb.db,
    );
    expect(session).toEqual({ userId: fx.salesUserId, companyId: fx.companyId, role: "sales" });
  });

  it("matches the seat case- and whitespace-insensitively (Clerk's casing is not ours)", async () => {
    const made = await makeCompany("casing-co", "org_casing", [
      { email: "owner@casing.test", role: "owner_office" },
    ]);
    const session = await bindClerkIdentity(
      {
        clerkUserId: "user_casing",
        clerkOrgId: "org_casing",
        loadVerifiedEmails: verified("  Owner@Casing.TEST  "),
      },
      testDb.db,
    );
    expect(session).toMatchObject({ userId: made.seatIds[0], companyId: made.companyId });
  });
});

describe("nobody else can get in on the invited person's address", () => {
  it("a SECOND Clerk identity with the same verified email cannot take over a bound seat", async () => {
    const made = await makeCompany("takeover-co", "org_takeover", [
      { email: "owner@takeover.test", role: "owner_office" },
    ]);
    const seatId = made.seatIds[0]!;

    const first = await bindClerkIdentity(
      { clerkUserId: "user_legit", clerkOrgId: "org_takeover", loadVerifiedEmails: verified("owner@takeover.test") },
      testDb.db,
    );
    expect(first).toMatchObject({ userId: seatId });

    const attacker = await bindClerkIdentity(
      { clerkUserId: "user_attacker", clerkOrgId: "org_takeover", loadVerifiedEmails: verified("owner@takeover.test") },
      testDb.db,
    );

    expect(attacker).toBeNull();
    expect(await clerkIdOf(seatId)).toBe("user_legit");
    const rows = (await bindAuditRowsFor(seatId)).filter((r) => r.action === "clerk_identity_bound");
    expect(rows).toHaveLength(1);
  });

  it("no verified email means no bind at all (an unverified claim never reaches here)", async () => {
    const made = await makeCompany("unverified-co", "org_unverified", [
      { email: "owner@unverified.test", role: "owner_office" },
    ]);
    const session = await bindClerkIdentity(
      { clerkUserId: "user_unverified", clerkOrgId: "org_unverified", loadVerifiedEmails: verified() },
      testDb.db,
    );
    expect(session).toBeNull();
    expect(await clerkIdOf(made.seatIds[0]!)).toBeNull();
  });

  it("an email with no provisioned seat in the company binds nothing", async () => {
    const made = await makeCompany("stranger-co", "org_stranger", [
      { email: "owner@stranger.test", role: "owner_office" },
    ]);
    const session = await bindClerkIdentity(
      { clerkUserId: "user_stranger", clerkOrgId: "org_stranger", loadVerifiedEmails: verified("someone@else.test") },
      testDb.db,
    );
    expect(session).toBeNull();
    expect(await clerkIdOf(made.seatIds[0]!)).toBeNull();
  });

  it("the TENANT comes from Clerk's org, not the email: org B's member never binds company A's seat", async () => {
    const alpha = await makeCompany("tenant-alpha", "org_tenant_alpha", [
      { email: "shared@both.test", role: "owner_office" },
    ]);
    const bravo = await makeCompany("tenant-bravo", "org_tenant_bravo", [
      { email: "shared@both.test", role: "sales" },
    ]);

    const session = await bindClerkIdentity(
      {
        clerkUserId: "user_bravo_member",
        clerkOrgId: "org_tenant_bravo",
        loadVerifiedEmails: verified("shared@both.test"),
      },
      testDb.db,
    );

    // It bound BRAVO's seat (the org it is a member of) and left ALPHA's
    // identically-addressed seat untouched.
    expect(session).toEqual({ userId: bravo.seatIds[0], companyId: bravo.companyId, role: "sales" });
    expect(await clerkIdOf(alpha.seatIds[0]!)).toBeNull();
  });

  it("an org with no company row binds nothing AND never calls Clerk's API", async () => {
    const loadVerifiedEmails = verified("owner@acme.test");
    const session = await bindClerkIdentity(
      { clerkUserId: "user_orphan", clerkOrgId: "org_never_provisioned", loadVerifiedEmails },
      testDb.db,
    );
    expect(session).toBeNull();
    expect(loadVerifiedEmails).not.toHaveBeenCalled();
  });

  it("refuses an ambiguous match (two seats differing only by case) rather than guessing", async () => {
    // The (company_id, email) unique index is case-SENSITIVE, so this pair
    // is storable; the case-insensitive match would otherwise pick one.
    const made = await makeCompany("ambiguous-co", "org_ambiguous", [
      { email: "owner@ambiguous.test", role: "owner_office" },
      { email: "OWNER@ambiguous.test", role: "sales" },
    ]);
    const session = await bindClerkIdentity(
      { clerkUserId: "user_ambiguous", clerkOrgId: "org_ambiguous", loadVerifiedEmails: verified("owner@ambiguous.test") },
      testDb.db,
    );
    expect(session).toBeNull();
    expect(await clerkIdOf(made.seatIds[0]!)).toBeNull();
    expect(await clerkIdOf(made.seatIds[1]!)).toBeNull();
  });

  it("empty clerk identifiers bind nothing", async () => {
    await expect(
      bindClerkIdentity(
        { clerkUserId: "", clerkOrgId: ORG_A, loadVerifiedEmails: verified("owner@acme.test") },
        testDb.db,
      ),
    ).resolves.toBeNull();
    await expect(
      bindClerkIdentity(
        { clerkUserId: "user_owner_2", clerkOrgId: "", loadVerifiedEmails: verified("owner@acme.test") },
        testDb.db,
      ),
    ).resolves.toBeNull();
  });
});

describe("verifiedEmailsOf — the one line that decides an address may claim a seat", () => {
  it("keeps ONLY addresses Clerk itself marked verified", () => {
    expect(
      verifiedEmailsOf({
        emailAddresses: [
          { emailAddress: "verified@acme.test", verification: { status: "verified" } },
          { emailAddress: "pending@acme.test", verification: { status: "unverified" } },
          { emailAddress: "failed@acme.test", verification: { status: "failed" } },
          { emailAddress: "expired@acme.test", verification: { status: "expired" } },
          { emailAddress: "null-status@acme.test", verification: { status: null } },
          { emailAddress: "no-verification@acme.test", verification: null },
        ],
      }),
    ).toEqual(["verified@acme.test"]);
  });

  it("returns nothing when the account has no verified address at all", () => {
    expect(
      verifiedEmailsOf({
        emailAddresses: [{ emailAddress: "typed-someone-elses@acme.test", verification: { status: "unverified" } }],
      }),
    ).toEqual([]);
    expect(verifiedEmailsOf({ emailAddresses: [] })).toEqual([]);
  });
});

describe("a company that was never linked to Clerk", () => {
  it("cannot be entered: clerk_org_id null matches no org", async () => {
    const made = await makeCompany("unlinked-co", null, [
      { email: "owner@unlinked.test", role: "owner_office" },
    ]);
    const session = await bindClerkIdentity(
      { clerkUserId: "user_unlinked", clerkOrgId: ORG_B, loadVerifiedEmails: verified("owner@unlinked.test") },
      testDb.db,
    );
    expect(session).toBeNull();
    expect(await clerkIdOf(made.seatIds[0]!)).toBeNull();
  });
});
