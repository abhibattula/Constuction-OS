/**
 * OTP provision (T048), on real Postgres (pglite, zero env vars): stub mode
 * (`0000`, FR-013a audit-flagged), real-mode challenge lifecycle (hash,
 * 10-min expiry, 5-attempt cap), the `option_selected`-only gate, the
 * signing-grant cookie (issue/verify, tamper/expiry/mismatch rejection),
 * and the DB-count-based rate limit. Zero env vars means `hasIntegration
 * ("twilio"/"resend")` is always false here, so every real-mode request in
 * this file exercises the `deliveryUnavailable: true` no-op-fail path —
 * exactly the behavior a zero-secrets CI run must prove (contracts/api.md:
 * "both no-op-fail gracefully when unconfigured").
 */
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { DatabaseTransaction } from "@/db";
import { company } from "@/db/schema/company";
import { customer } from "@/db/schema/customer";
import { estimate, estimateLine } from "@/db/schema/estimate";
import { OTP_CHALLENGE_MAX_ATTEMPTS, otpChallenge } from "@/db/schema/otp";
import { proposal, proposalEvent } from "@/db/schema/proposal";
import { property } from "@/db/schema/property";
import { appUser } from "@/db/schema/user";
import { withCompany, withoutTenant } from "@/db/tenancy";
import type { Session } from "@/lib/auth";
import { createProposal } from "@/modules/proposal";
import { approveAndSend } from "@/modules/proposal/send";
import { selectOption } from "@/modules/proposal/share-actions";
import { createTestDb, type TestDb } from "@/test/db";
import {
  extractCookieValue,
  issueSigningGrant,
  OtpDomainError,
  requestOtp,
  SIGNING_GRANT_COOKIE_NAME,
  verifyOtp,
  verifySigningGrant,
} from "./otp";

let testDb: TestDb;
let ownerId: string;

async function makeCompany(signVerificationMode: "stub" | "otp_sms" | "otp_email"): Promise<string> {
  return withoutTenant(async (tx) => {
    const [row] = await tx
      .insert(company)
      .values({
        name: `OTP Test Co (${signVerificationMode})`,
        slug: `otp-test-co-${signVerificationMode}-${Math.random().toString(36).slice(2, 8)}`,
        termsText: "Standard terms.",
        proposalExpiryDays: 30,
        signVerificationMode,
      })
      .returning({ id: company.id });
    return row!.id;
  }, testDb.db);
}

/** A proposal already at `option_selected` for the given company (mode), with a customer carrying phone+email on file. */
async function makeOptionSelectedProposal(
  companyId: string,
): Promise<{ shareToken: string; proposalId: string }> {
  const session: Session = { userId: ownerId, companyId, role: "owner_office" };
  const { estimateId, lineId } = await withCompany(
    companyId,
    async (tx) => {
      const [cust] = await tx
        .insert(customer)
        .values({ companyId, primaryName: "Otp Customer", phone: "+15555551234", email: "otp-homeowner@example.test" })
        .returning({ id: customer.id });
      const [prop] = await tx
        .insert(property)
        .values({ companyId, customerId: cust!.id, addressLine1: "1 Otp Ln", city: "Testville", state: "TX", zip: "78700" })
        .returning({ id: property.id });
      const [est] = await tx
        .insert(estimate)
        .values({ companyId, propertyId: prop!.id, createdBy: ownerId, jobType: "replacement", revision: 1, status: "approved", taxRateBps: 0 })
        .returning({ id: estimate.id });
      const [line] = await tx
        .insert(estimateLine)
        .values({ companyId, estimateId: est!.id, position: 1, description: "Line", quantity: 1, baseQuantity: 1, unit: "ea", unitCostCents: 50_000, otherCostCents: 50_000, costUnclassified: true, markupBps: 0, source: "manual", reviewState: "accepted", updatedBy: ownerId })
        .returning({ id: estimateLine.id });
      return { estimateId: est!.id, lineId: line!.id };
    },
    testDb.db,
  );
  const created = await createProposal(
    session,
    estimateId,
    { options: [{ tier: "good", title: "Good", includedLineIds: [lineId], upgradeLineIds: [] }], paymentSchedule: [{ label: "Due", percentBps: 10_000 }] },
    testDb.db,
  );
  await approveAndSend(session, created.id, testDb.db);
  await selectOption(created.shareToken, { tier: "good" }, testDb.db);
  return { shareToken: created.shareToken, proposalId: created.id };
}

beforeAll(async () => {
  testDb = await createTestDb();
  const bootstrapCompanyId = await withoutTenant(async (tx) => {
    const [row] = await tx.insert(company).values({ name: "Otp Bootstrap Co", slug: "otp-bootstrap-co" }).returning({ id: company.id });
    return row!.id;
  }, testDb.db);
  ownerId = await withCompany(
    bootstrapCompanyId,
    async (tx) => {
      const [owner] = await tx.insert(appUser).values({ companyId: bootstrapCompanyId, email: "owner@otp-bootstrap.test", name: "Owner", role: "owner_office" }).returning({ id: appUser.id });
      return owner!.id;
    },
    testDb.db,
  );
});

afterAll(async () => {
  await testDb.close();
});

describe("requestOtp — stub mode", () => {
  it("returns {mode: 'stub'} and logs otp_requested without creating an otp_challenge row", async () => {
    const companyId = await makeCompany("stub");
    const { shareToken, proposalId } = await makeOptionSelectedProposal(companyId);

    const result = await requestOtp(shareToken, testDb.db);
    expect(result).toEqual({ mode: "stub" });

    const events = await withCompany(companyId, (tx) => tx.select({ type: proposalEvent.type, metadata: proposalEvent.metadata }).from(proposalEvent).where(eq(proposalEvent.proposalId, proposalId)), testDb.db);
    expect(events).toContainEqual({ type: "otp_requested", metadata: { mode: "stub" } });

    const challenges = await withCompany(companyId, (tx) => tx.select().from(otpChallenge).where(eq(otpChallenge.proposalId, proposalId)), testDb.db);
    expect(challenges).toHaveLength(0);
  });
});

describe("requestOtp — real modes (zero env vars: always deliveryUnavailable)", () => {
  it("otp_sms: creates a hashed challenge row and reports deliveryUnavailable", async () => {
    const companyId = await makeCompany("otp_sms");
    const { shareToken, proposalId } = await makeOptionSelectedProposal(companyId);

    const result = await requestOtp(shareToken, testDb.db);
    expect(result).toEqual({ mode: "otp_sms", deliveryUnavailable: true });

    const challenges = await withCompany(companyId, (tx) => tx.select().from(otpChallenge).where(eq(otpChallenge.proposalId, proposalId)), testDb.db);
    expect(challenges).toHaveLength(1);
    expect(challenges[0]).toMatchObject({ mode: "otp_sms", attempts: 0, consumedAt: null });
    // Scheme-tagged KEYED digest — plaintext never stored, and (unlike the
    // bare sha256 hex this used to assert) not enumerable from the row alone.
    expect(challenges[0]!.codeHash).toMatch(/^hmac-sha256-v1:[0-9a-f]{64}$/);

    const events = await withCompany(companyId, (tx) => tx.select({ type: proposalEvent.type, metadata: proposalEvent.metadata }).from(proposalEvent).where(eq(proposalEvent.proposalId, proposalId)), testDb.db);
    expect(events).toContainEqual({ type: "otp_requested", metadata: { mode: "otp_sms", delivered: false } });
  });

  it("otp_email: creates a hashed challenge row and reports deliveryUnavailable", async () => {
    const companyId = await makeCompany("otp_email");
    const { shareToken, proposalId } = await makeOptionSelectedProposal(companyId);

    const result = await requestOtp(shareToken, testDb.db);
    expect(result).toEqual({ mode: "otp_email", deliveryUnavailable: true });

    const challenges = await withCompany(companyId, (tx) => tx.select().from(otpChallenge).where(eq(otpChallenge.proposalId, proposalId)), testDb.db);
    expect(challenges).toHaveLength(1);
    expect(challenges[0]).toMatchObject({ mode: "otp_email" });
  });
});

describe("requestOtp / verifyOtp — gating", () => {
  it("rejects a nonexistent token (not_found)", async () => {
    await expect(requestOtp("does-not-exist", testDb.db)).rejects.toMatchObject({ code: "not_found" });
    await expect(verifyOtp("does-not-exist", "0000", testDb.db)).rejects.toMatchObject({ code: "not_found" });
  });

  it("rejects a proposal that is active but has not yet had an option selected (wrong_state)", async () => {
    const companyId = await makeCompany("stub");
    const session: Session = { userId: ownerId, companyId, role: "owner_office" };
    const { estimateId, lineId } = await withCompany(
      companyId,
      async (tx) => {
        const [cust] = await tx.insert(customer).values({ companyId, primaryName: "No Selection Yet" }).returning({ id: customer.id });
        const [prop] = await tx.insert(property).values({ companyId, customerId: cust!.id, addressLine1: "2 Otp Ln", city: "Testville", state: "TX", zip: "78700" }).returning({ id: property.id });
        const [est] = await tx.insert(estimate).values({ companyId, propertyId: prop!.id, createdBy: ownerId, jobType: "replacement", revision: 1, status: "approved", taxRateBps: 0 }).returning({ id: estimate.id });
        const [line] = await tx.insert(estimateLine).values({ companyId, estimateId: est!.id, position: 1, description: "Line", quantity: 1, baseQuantity: 1, unit: "ea", unitCostCents: 1000, otherCostCents: 1000, costUnclassified: true, markupBps: 0, source: "manual", reviewState: "accepted", updatedBy: ownerId }).returning({ id: estimateLine.id });
        return { estimateId: est!.id, lineId: line!.id };
      },
      testDb.db,
    );
    const created = await createProposal(session, estimateId, { options: [{ tier: "good", title: "Good", includedLineIds: [lineId], upgradeLineIds: [] }], paymentSchedule: [{ label: "Due", percentBps: 10_000 }] }, testDb.db);
    await approveAndSend(session, created.id, testDb.db);

    await expect(requestOtp(created.shareToken, testDb.db)).rejects.toMatchObject({ code: "wrong_state" });
  });

  it("rejects with code 'terminal' and the resolved state for a declined proposal", async () => {
    const companyId = await makeCompany("stub");
    const { shareToken, proposalId } = await makeOptionSelectedProposal(companyId);
    await withoutTenant((tx) => tx.update(proposal).set({ status: "declined" }).where(eq(proposal.id, proposalId)), testDb.db);

    await expect(requestOtp(shareToken, testDb.db)).rejects.toMatchObject({ code: "terminal", state: "declined" });
  });
});

describe("verifyOtp — stub mode", () => {
  it("accepts exactly '0000', logs otp_verified, and issues a valid signing grant", async () => {
    const companyId = await makeCompany("stub");
    const { shareToken, proposalId } = await makeOptionSelectedProposal(companyId);
    await requestOtp(shareToken, testDb.db);

    const result = await verifyOtp(shareToken, "0000", testDb.db);
    expect(result.mode).toBe("stub");
    expect(verifySigningGrant(result.grant, proposalId)).toMatchObject({ proposalId, mode: "stub" });

    const events = await withCompany(companyId, (tx) => tx.select({ type: proposalEvent.type, metadata: proposalEvent.metadata }).from(proposalEvent).where(eq(proposalEvent.proposalId, proposalId)), testDb.db);
    expect(events).toContainEqual({ type: "otp_verified", metadata: { mode: "stub" } });
  });

  it("rejects any code other than '0000'", async () => {
    const companyId = await makeCompany("stub");
    const { shareToken } = await makeOptionSelectedProposal(companyId);

    await expect(verifyOtp(shareToken, "1234", testDb.db)).rejects.toMatchObject({ code: "invalid_code" });
    await expect(verifyOtp(shareToken, "00000", testDb.db)).rejects.toMatchObject({ code: "invalid_code" });
  });
});

describe("verifyOtp — real modes", () => {
  it("rejects verify when no code was ever requested (invalid_code)", async () => {
    const companyId = await makeCompany("otp_sms");
    const { shareToken } = await makeOptionSelectedProposal(companyId);

    await expect(verifyOtp(shareToken, "123456", testDb.db)).rejects.toMatchObject({ code: "invalid_code" });
  });

  it("increments attempts and rejects a wrong code, then caps out after 5 wrong attempts", async () => {
    const companyId = await makeCompany("otp_sms");
    const { shareToken, proposalId } = await makeOptionSelectedProposal(companyId);
    await requestOtp(shareToken, testDb.db);

    for (let i = 0; i < 5; i++) {
      await expect(verifyOtp(shareToken, "000000", testDb.db)).rejects.toMatchObject({ code: "invalid_code" });
    }
    const [challenge] = await withCompany(companyId, (tx) => tx.select({ attempts: otpChallenge.attempts }).from(otpChallenge).where(eq(otpChallenge.proposalId, proposalId)), testDb.db);
    expect(challenge!.attempts).toBe(5);

    await expect(verifyOtp(shareToken, "000000", testDb.db)).rejects.toMatchObject({ code: "attempts_exceeded" });
  });

  it("rejects a code once its challenge has expired", async () => {
    const companyId = await makeCompany("otp_sms");
    const { shareToken, proposalId } = await makeOptionSelectedProposal(companyId);
    await requestOtp(shareToken, testDb.db);

    await withoutTenant((tx) => tx.update(otpChallenge).set({ expiresAt: new Date(Date.now() - 1000) }).where(eq(otpChallenge.proposalId, proposalId)), testDb.db);

    await expect(verifyOtp(shareToken, "000000", testDb.db)).rejects.toMatchObject({ code: "expired" });
  });
});

/**
 * RACE HARNESS for the attempt cap.
 *
 * pglite is a SINGLE, non-concurrent connection (src/test/db.ts) — two
 * `verifyOtp` transactions cannot genuinely interleave in-process, the same
 * limitation src/modules/proposal/index.test.ts documents for its own guarded
 * UPDATE. Firing verifications with `Promise.all` therefore proves nothing
 * about the race: they simply run one after another and the old check-then-act
 * code looks fine.
 *
 * So instead of faking concurrency, this reproduces the STATE the race
 * produces, which is what the fix has to survive. Under READ COMMITTED an
 * UPDATE that blocks on a row lock re-evaluates its WHERE against the value
 * the rival transaction committed — while the blocked transaction's own
 * earlier SELECT still holds the stale pre-image. These proxies place exactly
 * that: the code under test reads the challenge normally, then rival
 * verifications land their increments, and only then does the code under test
 * issue its own UPDATE against `otp_challenge`.
 *
 * The read-then-write version could not survive it: having read
 * `attempts = 0`, it wrote back the absolute value `0 + 1`, erasing the
 * rivals' increments and reopening the cap for another five guesses. The
 * atomic version computes `attempts + 1` in Postgres under an
 * `attempts < cap` predicate, so it sees the rivals' work and refuses.
 */
function withRivalAttemptsBetweenReadAndWrite(
  db: TestDb["db"],
  rival: (tx: DatabaseTransaction) => Promise<void>,
): TestDb["db"] {
  const bind = (target: object, value: unknown) => (typeof value === "function" ? (value as (...a: unknown[]) => unknown).bind(target) : value);

  /** Wraps a drizzle query builder so awaiting it runs `before()` first. */
  const defer = <T extends object>(query: T, before: () => Promise<void>): T =>
    new Proxy(query, {
      get(target, prop) {
        const value = Reflect.get(target, prop) as unknown;
        if (prop === "then") {
          return (onOk?: (v: unknown) => unknown, onErr?: (e: unknown) => unknown) =>
            before()
              .then(() => target as unknown as PromiseLike<unknown>)
              .then(onOk, onErr);
        }
        if ((prop === "where" || prop === "returning") && typeof value === "function") {
          return (...args: unknown[]) => defer((value as (...a: unknown[]) => object).apply(target, args), before);
        }
        return bind(target, value);
      },
    });

  const wrapTx = (tx: DatabaseTransaction): DatabaseTransaction => {
    let landed = false;
    // One-shot: the rivals commit exactly once, immediately before the first
    // otp_challenge UPDATE the code under test issues.
    const once = async () => {
      if (landed) return;
      landed = true;
      await rival(tx);
    };
    return new Proxy(tx as object, {
      get(target, prop) {
        const value = Reflect.get(target, prop) as unknown;
        if (prop !== "update" || typeof value !== "function") return bind(target, value);
        return (table: unknown) => {
          const builder = (value as (t: unknown) => { set: (v: unknown) => object }).call(target, table);
          if (table !== otpChallenge || landed) return builder;
          return { set: (values: unknown) => defer(builder.set(values), once) };
        };
      },
    }) as DatabaseTransaction;
  };

  return new Proxy(db as object, {
    get(target, prop) {
      const value = Reflect.get(target, prop) as unknown;
      if (prop !== "transaction" || typeof value !== "function") return bind(target, value);
      return (fn: (tx: DatabaseTransaction) => Promise<unknown>, ...rest: unknown[]) =>
        (value as (...a: unknown[]) => unknown).call(target, (tx: DatabaseTransaction) => fn(wrapTx(tx)), ...rest);
    },
  }) as TestDb["db"];
}

describe("verifyOtp — the attempt cap is atomic, not check-then-act", () => {
  it("refuses when rival verifications fill the cap between this one's read and its write — and never writes their increments away", async () => {
    const companyId = await makeCompany("otp_sms");
    const { shareToken, proposalId } = await makeOptionSelectedProposal(companyId);
    await requestOtp(shareToken, testDb.db);

    const readAttempts = async () => {
      const [row] = await withoutTenant(
        (tx) => tx.select({ attempts: otpChallenge.attempts }).from(otpChallenge).where(eq(otpChallenge.proposalId, proposalId)),
        testDb.db,
      );
      return row!.attempts;
    };

    // Five rival wrong guesses land while this verification is mid-flight,
    // having already read `attempts = 0`.
    const racyDb = withRivalAttemptsBetweenReadAndWrite(testDb.db, async (tx) => {
      await tx.update(otpChallenge).set({ attempts: OTP_CHALLENGE_MAX_ATTEMPTS }).where(eq(otpChallenge.proposalId, proposalId));
    });

    await expect(verifyOtp(shareToken, "000000", racyDb)).rejects.toMatchObject({ code: "attempts_exceeded" });
    // The rivals' count stands. (Read-then-write clobbered this back to 1.)
    expect(await readAttempts()).toBe(OTP_CHALLENGE_MAX_ATTEMPTS);
    // ...so the cap is still shut for the next guess, rather than reopened.
    await expect(verifyOtp(shareToken, "000000", testDb.db)).rejects.toMatchObject({ code: "attempts_exceeded" });

    // Regression half (not the race proof — pglite serialises these): an
    // ordinary burst of verifications still stops exactly at the cap.
    const second = await makeOptionSelectedProposal(companyId);
    await requestOtp(second.shareToken, testDb.db);
    const outcomes = await Promise.allSettled(
      Array.from({ length: OTP_CHALLENGE_MAX_ATTEMPTS + 3 }, (_, i) => verifyOtp(second.shareToken, String(100000 + i), testDb.db)),
    );
    expect(outcomes.every((o) => o.status === "rejected")).toBe(true);
    const [secondRow] = await withoutTenant(
      (tx) => tx.select({ attempts: otpChallenge.attempts }).from(otpChallenge).where(eq(otpChallenge.proposalId, second.proposalId)),
      testDb.db,
    );
    expect(secondRow!.attempts).toBe(OTP_CHALLENGE_MAX_ATTEMPTS);
  });
});

describe("issueSigningGrant / verifySigningGrant / extractCookieValue (pure)", () => {
  it("round-trips a freshly issued grant", () => {
    const grant = issueSigningGrant("prop-123", "stub");
    expect(verifySigningGrant(grant, "prop-123")).toMatchObject({ proposalId: "prop-123", mode: "stub" });
  });

  it("rejects a grant issued for a DIFFERENT proposal id", () => {
    const grant = issueSigningGrant("prop-123", "stub");
    expect(verifySigningGrant(grant, "prop-999")).toBeNull();
  });

  it("rejects a tampered payload (mode flipped after signing)", () => {
    const grant = issueSigningGrant("prop-123", "otp_sms");
    const tampered = grant.replace(".otp_sms.", ".stub.");
    expect(verifySigningGrant(tampered, "prop-123")).toBeNull();
  });

  it("rejects an expired grant", () => {
    const now = () => Date.now() - 20 * 60 * 1000; // issued as if 20 minutes ago
    const grant = issueSigningGrant("prop-123", "stub", now);
    expect(verifySigningGrant(grant, "prop-123")).toBeNull();
  });

  it("rejects null/empty/malformed cookie values", () => {
    expect(verifySigningGrant(null, "prop-123")).toBeNull();
    expect(verifySigningGrant("", "prop-123")).toBeNull();
    expect(verifySigningGrant("garbage", "prop-123")).toBeNull();
    expect(verifySigningGrant("a.b.c.d.e", "prop-123")).toBeNull();
  });

  it("extractCookieValue finds the named cookie among several", () => {
    const header = `foo=bar; ${SIGNING_GRANT_COOKIE_NAME}=abc.def.123.sig; baz=qux`;
    expect(extractCookieValue(header, SIGNING_GRANT_COOKIE_NAME)).toBe("abc.def.123.sig");
    expect(extractCookieValue(header, "missing")).toBeUndefined();
    expect(extractCookieValue(null, SIGNING_GRANT_COOKIE_NAME)).toBeUndefined();
  });
});

describe("OtpDomainError shape", () => {
  it("is an instance of OtpDomainError with the expected code", async () => {
    let thrown: unknown;
    try {
      await requestOtp("does-not-exist", testDb.db);
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(OtpDomainError);
    expect((thrown as OtpDomainError).code).toBe("not_found");
  });
});
