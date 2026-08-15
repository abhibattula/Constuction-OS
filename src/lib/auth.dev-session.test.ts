/**
 * The dev/no-keys session against a real database.
 *
 * `getDevSession` derives a deterministic synthetic user id from
 * `DEV_USER_EMAIL` and — by design — never looked it up in `app_user`, so
 * that the app boots with zero environment variables and no database at all.
 * That is correct while there is nothing to write to.
 *
 * The moment a database IS configured, writes become reachable, and
 * `audit_log.actor_user_id` is a foreign key to `app_user.id`. A synthetic id
 * matching no row makes EVERY audited mutation fail — creating a proposal,
 * approving an estimate, recording a payment — with a 500 and a foreign-key
 * violation that names none of this.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { company } from "@/db/schema/company";
import { appUser } from "@/db/schema/user";
import { withoutTenant } from "@/db/tenancy";
import { createTestDb, type TestDb } from "@/test/db";
import { getSession } from "./auth";
import { parseEnv } from "./env";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const DEV_EMAIL = "owner@demo.local";

let testDb: TestDb;
let companyId: string;
let ownerUserId: string;

beforeAll(async () => {
  testDb = await createTestDb();
  ({ companyId, ownerUserId } = await withoutTenant(async (tx) => {
    const [c] = await tx
      .insert(company)
      .values({ name: "Demo Roofing Co.", slug: "demo-roofing" })
      .returning({ id: company.id });
    const [u] = await tx
      .insert(appUser)
      .values({ companyId: c!.id, email: DEV_EMAIL, name: "Dana Owner", role: "owner_office" })
      .returning({ id: appUser.id });
    return { companyId: c!.id, ownerUserId: u!.id };
  }, testDb.db));
});

afterAll(async () => {
  await testDb.close();
});

describe("getSession (dev mode, database configured)", () => {
  it("resolves the real app_user id, so an audited write does not violate the FK", async () => {
    const env = parseEnv({
      DATABASE_URL: "postgres://user:pass@localhost:5432/db",
      DEV_COMPANY_ID: companyId,
      DEV_USER_EMAIL: DEV_EMAIL,
    });

    const session = await getSession(env, testDb.db);

    expect(session?.userId).toBe(ownerUserId);
    expect(session?.companyId).toBe(companyId);
    expect(session?.role).toBe("owner_office");
  });

  it("matches the seat case-insensitively, the way an operator types an email", async () => {
    const env = parseEnv({
      DATABASE_URL: "postgres://user:pass@localhost:5432/db",
      DEV_COMPANY_ID: companyId,
      DEV_USER_EMAIL: "Owner@Demo.Local",
    });

    await expect(getSession(env, testDb.db)).resolves.toMatchObject({ userId: ownerUserId });
  });

  it("refuses rather than hand back a session whose every write will 500", async () => {
    // No `app_user` row for this address: a session here would look fine and
    // then fail on the first audited mutation. Failing at sign-in names the
    // problem where an operator can act on it.
    const env = parseEnv({
      DATABASE_URL: "postgres://user:pass@localhost:5432/db",
      DEV_COMPANY_ID: companyId,
      DEV_USER_EMAIL: "nobody@demo.local",
    });

    await expect(getSession(env, testDb.db)).resolves.toBeNull();
  });
});

describe("getSession (dev mode, no database)", () => {
  it("keeps the deterministic synthetic id when there is nothing to write to", async () => {
    // The zero-env posture is load-bearing: the app must boot and every test
    // must run with no DATABASE_URL. No database means no reachable write, so
    // no foreign key to violate.
    const env = parseEnv({ DEV_COMPANY_ID: companyId, DEV_USER_EMAIL: DEV_EMAIL });

    const first = await getSession(env);
    const second = await getSession(env);

    expect(first?.userId).toMatch(UUID_RE);
    expect(first?.userId).not.toBe(ownerUserId);
    expect(second?.userId).toBe(first?.userId);
  });
});
