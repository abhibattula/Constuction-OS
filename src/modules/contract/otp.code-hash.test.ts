/**
 * `otp_challenge.code_hash` is a KEYED digest — isolated from otp.test.ts's
 * zero-env coverage the same way otp.grant.test.ts and otp.stub-guard.test.ts
 * isolate their own guards: `@/lib/env` is mocked so this file can drive
 * `APP_SECRET` directly and therefore KNOW the key, which is the only way to
 * assert what the stored digest actually is.
 *
 * Why this matters: a 6-digit code has a 10^6 keyspace. The digest this
 * column used to hold was an unkeyed `sha256(code)`, which anyone able to
 * read the row — a backup dump, a support query, a compromised read replica —
 * can reverse offline in under a second, yielding a LIVE signing code for a
 * legally binding contract. These tests pin both halves of the fix: the
 * digest is keyed under `APP_SECRET` (so the row alone is worthless), and a
 * row still holding the OLD unkeyed digest can never verify — while still
 * telling the homeowner what happened rather than calling their correct code
 * wrong.
 */
import { createHash, createHmac } from "node:crypto";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const { mockEnv } = vi.hoisted(() => ({
  mockEnv: { APP_SECRET: "code-hash-test-secret" as string | undefined, NODE_ENV: "test" as string | undefined },
}));

vi.mock("@/lib/env", () => ({ env: mockEnv, hasIntegration: vi.fn(() => false) }));

import { company } from "@/db/schema/company";
import { customer } from "@/db/schema/customer";
import { estimate } from "@/db/schema/estimate";
import { OTP_CHALLENGE_TTL_MINUTES, otpChallenge } from "@/db/schema/otp";
import { proposal } from "@/db/schema/proposal";
import { property } from "@/db/schema/property";
import { appUser } from "@/db/schema/user";
import { withCompany, withoutTenant } from "@/db/tenancy";
import { createTestDb, type TestDb } from "@/test/db";
import { requestOtp, verifySigningGrant, verifyOtp } from "./otp";

let testDb: TestDb;
let companyId: string;

/** The stored format this fix introduced: `<scheme>:<hex>`. */
const KEYED = (secret: string, code: string) => `hmac-sha256-v1:${createHmac("sha256", secret).update(code).digest("hex")}`;
/** EXACTLY what the pre-fix code wrote: a bare, unkeyed SHA-256 hex digest. */
const LEGACY_UNKEYED = (code: string) => createHash("sha256").update(code).digest("hex");

/** A fresh `option_selected` proposal in `otp_sms` mode, plus its share token. */
async function makeChallengeableProposal(): Promise<{ shareToken: string; proposalId: string }> {
  return withCompany(
    companyId,
    async (tx) => {
      const [cust] = await tx.insert(customer).values({ companyId, primaryName: "Code Hash Homeowner", phone: "+15125550199" }).returning({ id: customer.id });
      const [prop] = await tx
        .insert(property)
        .values({ companyId, customerId: cust!.id, addressLine1: "1 Code Hash Ln", city: "Testville", state: "TX", zip: "78700" })
        .returning({ id: property.id });
      const [owner] = await tx.select({ id: appUser.id }).from(appUser).where(eq(appUser.companyId, companyId)).limit(1);
      const [est] = await tx
        .insert(estimate)
        .values({ companyId, propertyId: prop!.id, createdBy: owner!.id, jobType: "replacement", revision: 1, status: "approved", taxRateBps: 0 })
        .returning({ id: estimate.id });
      const token = `code-hash-token-${Math.random().toString(36).slice(2)}`;
      const [prop2] = await tx
        .insert(proposal)
        .values({ companyId, estimateId: est!.id, version: 1, status: "option_selected", shareToken: token, termsSnapshot: "Terms.", paymentSchedule: [] })
        .returning({ id: proposal.id });
      return { shareToken: token, proposalId: prop2!.id };
    },
    testDb.db,
  );
}

/** Plants a challenge row holding `codeHash` verbatim — the only way to control which scheme the row is in. */
async function plantChallenge(proposalId: string, codeHash: string): Promise<void> {
  await withoutTenant(
    (tx) =>
      tx.insert(otpChallenge).values({
        companyId,
        proposalId,
        codeHash,
        mode: "otp_sms",
        expiresAt: new Date(Date.now() + OTP_CHALLENGE_TTL_MINUTES * 60_000),
      }),
    testDb.db,
  );
}

async function readChallenge(proposalId: string) {
  const [row] = await withoutTenant(
    (tx) => tx.select({ attempts: otpChallenge.attempts, consumedAt: otpChallenge.consumedAt, codeHash: otpChallenge.codeHash }).from(otpChallenge).where(eq(otpChallenge.proposalId, proposalId)),
    testDb.db,
  );
  return row;
}

beforeAll(async () => {
  testDb = await createTestDb();
  companyId = await withoutTenant(async (tx) => {
    const [row] = await tx
      .insert(company)
      .values({ name: "Code Hash Co", slug: "code-hash-co", termsText: "Terms.", proposalExpiryDays: 30, signVerificationMode: "otp_sms" })
      .returning({ id: company.id });
    return row!.id;
  }, testDb.db);
  await withCompany(
    companyId,
    (tx) => tx.insert(appUser).values({ companyId, email: "owner@code-hash.test", name: "Owner", role: "owner_office" }),
    testDb.db,
  );
}, 60_000);

afterAll(async () => {
  await testDb.close();
});

beforeEach(() => {
  mockEnv.APP_SECRET = "code-hash-test-secret";
  mockEnv.NODE_ENV = "test";
});

describe("otp_challenge.code_hash is keyed under APP_SECRET", () => {
  it("round-trips: a code hashed with the configured key verifies, and the SAME code stops verifying once the key changes", async () => {
    const { shareToken, proposalId } = await makeChallengeableProposal();
    await plantChallenge(proposalId, KEYED("code-hash-test-secret", "314159"));

    // Round trip: the digest the app derives for "314159" is the keyed one,
    // so the planted row accepts it and mints a real signing grant.
    const result = await verifyOtp(shareToken, "314159", testDb.db);
    expect(result.mode).toBe("otp_sms");
    expect(verifySigningGrant(result.grant, proposalId)).toMatchObject({ proposalId, mode: "otp_sms" });
    expect((await readChallenge(proposalId))!.consumedAt).not.toBeNull();

    // The key genuinely participates: a digest produced under a DIFFERENT
    // APP_SECRET does not verify. (Under an unkeyed hash this would have
    // been indistinguishable — which is precisely the hole.)
    const other = await makeChallengeableProposal();
    await plantChallenge(other.proposalId, KEYED("some-other-deployments-secret", "314159"));
    await expect(verifyOtp(other.shareToken, "314159", testDb.db)).rejects.toMatchObject({ code: "invalid_code" });
  });

  it("what requestOtp really stores survives the offline enumeration the old digest did not", async () => {
    const { shareToken, proposalId } = await makeChallengeableProposal();
    await requestOtp(shareToken, testDb.db);

    const stored = (await readChallenge(proposalId))!.codeHash;
    expect(stored).toMatch(/^hmac-sha256-v1:[0-9a-f]{64}$/);

    // The actual attack, run for real against both schemes: walk the entire
    // 10^6 keyspace hashing each candidate the OLD (unkeyed) way. It recovers
    // the plaintext from a pre-fix digest on the first pass — that is how
    // cheap reading one row used to be — and finds nothing at all in the
    // digest the app now writes, whose key never lives in the database.
    const enumerateUnkeyed = (digest: string): string | null => {
      for (let i = 0; i < 1_000_000; i++) {
        const candidate = String(i).padStart(6, "0");
        if (LEGACY_UNKEYED(candidate) === digest) return candidate;
      }
      return null;
    };
    expect(enumerateUnkeyed(LEGACY_UNKEYED("428931"))).toBe("428931");
    expect(enumerateUnkeyed(stored.slice("hmac-sha256-v1:".length))).toBeNull();
  }, 120_000);
});

describe("hash-scheme migration: a pre-fix unkeyed row can never verify, and says so honestly", () => {
  it("refuses a code whose stored digest is the OLD unkeyed sha256 — with the 'request a new one' answer, not 'incorrect code'", async () => {
    const { shareToken, proposalId } = await makeChallengeableProposal();
    // Exactly the row the pre-fix code would have written for "271828":
    // a bare 64-char sha256 hex with no scheme prefix.
    const legacyHash = LEGACY_UNKEYED("271828");
    expect(legacyHash).toMatch(/^[0-9a-f]{64}$/);
    await plantChallenge(proposalId, legacyHash);

    // The homeowner types the CORRECT code for that digest. It must not
    // verify (the whole point — the old digest is enumerable), and it must
    // not silently fail either: `expired` + "request a new one" is the
    // honest answer, since invalidation is what actually happened to it.
    let thrown: { code?: string; message?: string } | undefined;
    try {
      await verifyOtp(shareToken, "271828", testDb.db);
    } catch (error) {
      thrown = error as { code?: string; message?: string };
    }
    expect(thrown?.code).toBe("expired");
    expect(thrown?.message).toMatch(/request a new one/i);
    expect(thrown?.message).not.toMatch(/incorrect/i);

    // Retired on first touch rather than left sitting in the live set as an
    // enumerable row, and never counted as a wrong guess against the cap.
    const row = await readChallenge(proposalId);
    expect(row!.consumedAt).not.toBeNull();
    expect(row!.attempts).toBe(0);
  });
});
