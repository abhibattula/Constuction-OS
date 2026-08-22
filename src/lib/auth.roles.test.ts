/**
 * T068 / FR-029h — "Adding the estimator role MUST NOT widen what the
 * existing sales role can see or do."
 *
 * "One writer was missed" has been the finding on this feature five times, and
 * twice by an enumeration that called itself complete. So this file does not
 * take a list of role checks from anywhere: it WALKS THE SOURCE TREE, finds
 * every line that compares against a role literal, and holds that set against
 * a checked-in map of what each site does and why. A role check added
 * anywhere in src/ is a red test and a visible diff to that map — never a
 * silent third answer.
 *
 * The behavioural half runs against real Postgres (pglite, zero env vars): the
 * two predicates that decide visibility are driven with all three roles, and
 * the lead round-robin — the one query in the product that selects users BY
 * ROLE — is driven with an estimator present to prove they do not join the
 * sales rotation.
 */
import { readFileSync, readdirSync, statSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { company } from "@/db/schema/company";
import { customer } from "@/db/schema/customer";
import { lead } from "@/db/schema/lead";
import { property } from "@/db/schema/property";
import { APP_USER_ROLES, appUser } from "@/db/schema/user";
import { withCompany, withoutTenant } from "@/db/tenancy";
import { envSchema } from "@/lib/env";
import { assignLead } from "@/modules/crm/assignment";
import { isAccessible } from "@/modules/estimate";
import { createTestDb, type TestDb } from "@/test/db";
import { AuthError, requireRole, scopedToAssignments, seesWholeCompany, type Session } from "./auth";

// --- the enumeration, walked from the tree -------------------------------------------

const SRC_DIR = fileURLToPath(new URL("..", import.meta.url));

/**
 * Every product source file under src/. `src/test/` is excluded because it is
 * test SUPPORT (fixtures that create one seat per role, so the behavioural
 * half below has somebody to be) rather than product code — nothing there
 * decides a permission, and including it would put a fixture in the register
 * of the product's role checks.
 */
function sourceFiles(dir: string, acc: string[] = []): string[] {
  for (const entry of readdirSync(dir)) {
    const full = `${dir}/${entry}`;
    if (statSync(full).isDirectory()) {
      if (entry === "node_modules") continue;
      if (full === `${SRC_DIR}/test`) continue;
      sourceFiles(full, acc);
      continue;
    }
    if (!/\.(ts|tsx)$/.test(entry)) continue;
    if (/\.test\.tsx?$/.test(entry)) continue;
    acc.push(full);
  }
  return acc;
}

/** A source line that compares against, filters on, or enumerates a role literal. */
const ROLE_LITERAL = /["'](owner_office|sales|estimator)["']/;

interface RoleSite {
  /** Path relative to src/. */
  file: string;
  /**
   * HOW MANY LINES in that file name a role literal, and the count is the
   * point. The register used to hold file paths only, so a role check added to
   * any of the thirty-six files already listed changed nothing — a
   * `salesMaySeeEverything` dropped into `modules/estimate/index.ts` passed the
   * whole suite (G1 review, M3a, mutation RG04), while the report's own probe
   * chose `src/lib/patch.ts`, a file the register did NOT list, which is the
   * case that always worked. The count is the shape `markup-writers.test.ts`
   * already uses for the same reason.
   */
  lines: number;
  /** What this site does, and why a third role does not change its answer. */
  reason: string;
}

/**
 * EVERY place in src/ that names a role, and what it does. Derived by running
 * this file's own walker and reading each hit — not copied from a brief.
 *
 * The point of the `reason` column is that it forces the question for each
 * site individually: does adding a third role change THIS answer for `sales`?
 * Every entry below answers no, and the two behavioural describes at the
 * bottom of this file check the ones that are not answerable by inspection.
 */
const ROLE_SITES: RoleSite[] = [
  { file: "app/(office)/layout.tsx", lines: 2, reason: "isOwner drives nav visibility; exact match on owner_office, so a third role is simply not an owner. The Bids tab itself is gated by the exported seesWholeCompany predicate, never a restated role list." },
  { file: "app/(office)/bids/[id]/page.tsx", lines: 1, reason: "isOwner decides which CONTROLS are drawn (submit, email, outcome, subcontract, reopen) — exact match; the domain refuses anyone else regardless (FR-029g)." },
  { file: "app/(office)/estimates/[id]/page.tsx", lines: 1, reason: "isOwner decides whether T077's pricing-control forms are drawn — exact match; setPricingMode/setEstimatePricing refuse anyone else regardless." },
  { file: "app/(office)/settings/ai/actions.ts", lines: 1, reason: "requireRole('owner_office') — exact match." },
  { file: "app/(office)/settings/ai/page.tsx", lines: 1, reason: "requireRole('owner_office') — exact match." },
  { file: "app/(office)/settings/company/actions.ts", lines: 1, reason: "requireRole('owner_office') — exact match." },
  { file: "app/(office)/settings/company/page.tsx", lines: 1, reason: "requireRole('owner_office') — exact match." },
  { file: "app/(office)/settings/compliance/actions.ts", lines: 1, reason: "requireRole('owner_office') — exact match. Defence in depth behind settings/layout.tsx and the domain's own FR-029g write guard; a server action is reachable by POST whatever the page drew." },
  { file: "app/(office)/settings/compliance/page.tsx", lines: 1, reason: "requireRole('owner_office') — exact match." },
  { file: "app/(office)/settings/conditions/actions.ts", lines: 1, reason: "requireRole('owner_office') — exact match." },
  { file: "app/(office)/settings/conditions/page.tsx", lines: 1, reason: "requireRole('owner_office') — exact match." },
  { file: "app/(office)/settings/crews/actions.ts", lines: 1, reason: "requireRole('owner_office') — exact match." },
  { file: "app/(office)/settings/crews/page.tsx", lines: 1, reason: "requireRole('owner_office') — exact match." },
  { file: "app/(office)/settings/export/actions.ts", lines: 1, reason: "requireRole('owner_office') — exact match." },
  { file: "app/(office)/settings/export/page.tsx", lines: 1, reason: "requireRole('owner_office') — exact match." },
  { file: "app/(office)/settings/layout.tsx", lines: 1, reason: "requireRole('owner_office') — exact match." },
  { file: "app/(office)/settings/messaging/actions.ts", lines: 1, reason: "requireRole('owner_office') — exact match." },
  { file: "app/(office)/settings/messaging/page.tsx", lines: 2, reason: "requireRole('owner_office') — exact match." },
  { file: "app/(office)/settings/payments/actions.ts", lines: 1, reason: "requireRole('owner_office') — exact match." },
  { file: "app/(office)/settings/payments/page.tsx", lines: 1, reason: "requireRole('owner_office') — exact match." },
  { file: "app/(office)/settings/price-book/actions.ts", lines: 1, reason: "requireRole('owner_office') — exact match." },
  { file: "app/(office)/settings/price-book/import/actions.ts", lines: 2, reason: "requireRole('owner_office') — exact match." },
  { file: "app/(office)/settings/price-book/import/page.tsx", lines: 1, reason: "requireRole('owner_office') — exact match." },
  { file: "app/(office)/settings/price-book/page.tsx", lines: 2, reason: "requireRole('owner_office') — exact match." },
  { file: "app/api/export/[id]/route.ts", lines: 1, reason: "requireRole('owner_office') — exact match." },
  { file: "app/api/export/route.ts", lines: 1, reason: "requireRole('owner_office') — exact match." },
  { file: "jobs/compliance.ts", lines: 1, reason: "eq(appUser.role, 'owner_office') — the expiry sweep tells the seats that may file a renewal, and FR-029g makes that owner/office only. The second query in the product that selects users BY ROLE; an estimator must not enter it for the same reason they may not write the vault." },
  { file: "db/schema/user.ts", lines: 3, reason: "The role enum and its CHECK constraint — where estimator was ADDED (T068)." },
  { file: "db/seed.ts", lines: 2, reason: "Seeds one owner_office and one sales user; names the literals, decides nothing." },
  { file: "lib/auth.ts", lines: 5, reason: "requireRole (exact match) and seesWholeCompany — where estimator was ADDED (T068). sales falls to the assignment-scoped branch, unchanged." },
  { file: "lib/env.ts", lines: 2, reason: "DEV_USER_ROLE's enum — widened for estimator so the role is selectable in dev; decides no permission." },
  { file: "modules/ai/rollup.ts", lines: 1, reason: "session.role !== 'owner_office' — exact match." },
  { file: "modules/bidding/index.ts", lines: 2, reason: "BID_ASSEMBLY_ROLES (owner_office, estimator) and the owner-only submit guard — this feature's own surface, which sales could never reach because it did not exist." },
  { file: "modules/company/index.ts", lines: 1, reason: "A docstring quoting the requireRole('owner_office') guard that lives in settings/company/actions.ts; no check of its own." },
  { file: "modules/compliance/index.ts", lines: 2, reason: "COMPLIANCE_READ_ROLES (owner_office, estimator) for reads, and an exact-match owner-only guard for every write — FR-029g's two halves. Group I's own surface, which sales could never reach because it did not exist." },
  { file: "modules/crm/assignment.ts", lines: 2, reason: "Round-robin selects app_user rows WHERE role = 'sales'. An estimator is not a sales rep and must not enter the rotation; driven below." },
  { file: "modules/crm/dedupe.ts", lines: 1, reason: "session.role !== 'owner_office' for a cross-owner merge — exact match." },
  { file: "modules/crm/leads.ts", lines: 1, reason: "isLeadMutable's owner_office branch — the narrower WRITE gate (G1 review, M7). Reads still go through seesWholeCompany; sales is unchanged in both." },
  { file: "modules/estimate/index.ts", lines: 3, reason: "Three owner-only pricing guards (exact match). isAccessible now delegates to seesWholeCompany and names no literal; the sales branch is untouched." },
  { file: "modules/export/index.ts", lines: 1, reason: "session.role !== 'owner_office' — exact match." },
  { file: "modules/import/index.ts", lines: 2, reason: "session.role !== 'owner_office' — exact match." },
  { file: "modules/opportunity/index.ts", lines: 1, reason: "OPPORTUNITY_ROLES (owner_office, estimator) — one list, read by one guard. Group H's own surface, which sales could never reach because it did not exist; and the two roles are the same two that may assemble a bid package, because a pursue decision creates one." },
  { file: "modules/pricebook/index.ts", lines: 2, reason: "Two owner-only catalog guards — exact match." },
];

/** Every file naming a role, and HOW MANY of its lines do — file granularity was not enough (see `RoleSite.lines`). */
function filesNamingARole(): Record<string, number> {
  const found: Record<string, number> = {};
  for (const full of sourceFiles(SRC_DIR)) {
    const matching = readFileSync(full, "utf8")
      .split("\n")
      .filter((line) => ROLE_LITERAL.test(line)).length;
    if (matching > 0) {
      found[full.slice(SRC_DIR.length + 1).replace(/\\/g, "/")] = matching;
    }
  }
  return found;
}

/**
 * Role literals read out of the shapes that DECIDE a permission, with an OPEN
 * capture — `[a-z_]+`, not the three known roles.
 *
 * The closed alternative is what used to be here, and it was a case incapable
 * of failing on the thing it was named for: a regex that can only match
 * `owner_office|sales|estimator` cannot see a fourth, so
 * `session.role === ("estimater" as never)` survived it (G1 review, M3b,
 * mutation RG05). The assertion below is therefore a SUBSET check against
 * `APP_USER_ROLES` — anything captured that is not a real role is a typo, and
 * a typo in a role comparison is a guard that silently never fires.
 *
 * Value assignments (`role: "…"`) are deliberately NOT captured: the AI
 * gateway writes `{ role: "user", content }` on every message it sends, and a
 * detector that flags the Anthropic message role is a detector somebody
 * deletes. A typo'd role in an INSERT is caught by `app_user_role_check`,
 * driven at the bottom of this file.
 */
const ROLE_DECISION_NAME_PATTERNS: RegExp[] = [
  // session.role === "x" / role !== ("x" as never)
  /\brole\s*(?:===|!==)\s*\(?\s*["']([a-z_]+)["']/g,
  // requireRole("x")
  /requireRole\(\s*["']([a-z_]+)["']/g,
  // eq(appUser.role, "x") — the one query that SELECTS users by role
  /eq\(\s*[\w.]*\brole\s*,\s*["']([a-z_]+)["']/g,
];

const ROLE_DECISION_LIST_PATTERNS: RegExp[] = [
  // `${t.role} in ('x', 'y')` — the database CHECK
  /\brole[^\n]{0,20}\bin\s*\(\s*(["'][^)]*)\)/g,
  // APP_USER_ROLES = [...], BID_ASSEMBLY_ROLES = [...], DEV_USER_ROLE: z.enum([...]).
  // The list must OPEN with a quote, so `(typeof APP_USER_ROLES)[number]` is
  // an index access rather than a role list.
  /\b\w*ROLES?\b[^[\n]{0,40}\[\s*(["'][^\]]*)\]/g,
];

function roleDecisionLiterals(): { literals: string[]; sites: number } {
  const literals: string[] = [];
  let sites = 0;
  for (const full of sourceFiles(SRC_DIR)) {
    const source = readFileSync(full, "utf8");
    for (const pattern of ROLE_DECISION_NAME_PATTERNS) {
      for (const match of source.matchAll(pattern)) {
        sites += 1;
        literals.push(match[1]!);
      }
    }
    for (const pattern of ROLE_DECISION_LIST_PATTERNS) {
      for (const match of source.matchAll(pattern)) {
        sites += 1;
        for (const quoted of match[1]!.matchAll(/["']([a-z_]+)["']/g)) literals.push(quoted[1]!);
      }
    }
  }
  return { literals, sites };
}

describe("every role check in the product is accounted for", () => {
  it("walks src/ and finds a plausible number of files, so an empty walk cannot pass everything below", () => {
    expect(sourceFiles(SRC_DIR).length).toBeGreaterThan(150);
    expect(Object.keys(filesNamingARole()).length).toBeGreaterThan(20);
  });

  it("is exactly the checked-in set, file AND line count — a new role check fails HERE even inside a file already listed", () => {
    expect(filesNamingARole()).toEqual(Object.fromEntries(ROLE_SITES.map((site) => [site.file, site.lines])));
  });

  it("every role literal in a role DECISION is a real role, so a typo cannot create a fourth", () => {
    const { literals, sites } = roleDecisionLiterals();
    // Non-vacuity, both ways: the scan must find a lot of decision sites, and
    // it must find all three real roles. A scanner that quietly matched
    // nothing would make the subset assertion below pass on an empty set.
    expect(sites).toBeGreaterThan(30);
    expect([...new Set(literals)].sort()).toEqual([...APP_USER_ROLES].sort());

    const strangers = [...new Set(literals)].filter((literal) => !(APP_USER_ROLES as readonly string[]).includes(literal));
    expect(
      strangers,
      "a role comparison names something that is not a role — a guard spelled with a typo never fires, and nothing else in the tree would say so.",
    ).toEqual([]);
  });

  it("names `estimator` in exactly the places it has been allowed to reach", () => {
    const mentioning = sourceFiles(SRC_DIR)
      .filter((full) => /["']estimator["']/.test(readFileSync(full, "utf8")))
      .map((full) => full.slice(SRC_DIR.length + 1).replace(/\\/g, "/"))
      .sort();
    expect(mentioning).toEqual([
      // The role's definition and its database CHECK.
      "db/schema/user.ts",
      // The visibility predicate, and nothing else in auth.
      "lib/auth.ts",
      // Selectable in dev, so the role is actually exercised.
      "lib/env.ts",
      // The surface the role exists for.
      "modules/bidding/index.ts",
      // Group I's sixth. The compliance vault is the one place an estimator
      // may READ but not write (data-model.md section 8's capability table,
      // FR-029g): the assembly warning names the certificate that lapsed, and
      // a surface that names a document the reader may not open would send
      // them to ask the owner what it said. `sales` is on neither half.
      "modules/compliance/index.ts",
      // T068's four became five in group H. Public opportunities are the
      // channel that FEEDS a bid package — a pursue decision creates one
      // through the bidding module — so the two roles that may assemble a
      // package are the two that may work with opportunities, and giving them
      // a different answer would mean an estimator could build the bid but not
      // find the job. `sales` is on neither list, unchanged (FR-029h).
      "modules/opportunity/index.ts",
    ]);
  });
});

// --- the behavioural half ------------------------------------------------------------

let testDb: TestDb;
let companyId: string;
let ownerId: string;
let salesId: string;
let estimatorId: string;
let propertyId: string;

const sessionFor = (userId: string, role: (typeof APP_USER_ROLES)[number]): Session => ({ userId, companyId, role });

beforeAll(async () => {
  testDb = await createTestDb();
  companyId = await withoutTenant(async (tx) => {
    const [row] = await tx
      .insert(company)
      .values({ name: "Role Test Co", slug: "role-test-co", assignmentRule: "round_robin" })
      .returning({ id: company.id });
    return row!.id;
  }, testDb.db);

  const seats = await withCompany(
    companyId,
    async (tx) => {
      const [owner] = await tx
        .insert(appUser)
        .values({ companyId, email: "owner@role-test.co", name: "Owner", role: "owner_office" })
        .returning({ id: appUser.id });
      const [sales] = await tx
        .insert(appUser)
        .values({ companyId, email: "sales@role-test.co", name: "Sales", role: "sales" })
        .returning({ id: appUser.id });
      const [estimator] = await tx
        .insert(appUser)
        .values({ companyId, email: "estimator@role-test.co", name: "Estimator", role: "estimator" })
        .returning({ id: appUser.id });
      const [cust] = await tx.insert(customer).values({ companyId, primaryName: "Rotation Customer" }).returning({ id: customer.id });
      const [prop] = await tx
        .insert(property)
        .values({ companyId, customerId: cust!.id, addressLine1: "1 Role Ln", city: "Testville", state: "TX", zip: "78700" })
        .returning({ id: property.id });
      return { ownerId: owner!.id, salesId: sales!.id, estimatorId: estimator!.id, propertyId: prop!.id };
    },
    testDb.db,
  );
  ownerId = seats.ownerId;
  salesId = seats.salesId;
  estimatorId = seats.estimatorId;
  propertyId = seats.propertyId;
});

afterAll(async () => {
  await testDb.close();
});

describe("the two predicates that decide visibility, driven with all three roles", () => {
  it("scopedToAssignments: sales is still filtered, and owner_office is still not", () => {
    const table = { assignedUserId: lead.assignedUserId, createdBy: lead.createdBy };
    expect(scopedToAssignments(sessionFor(ownerId, "owner_office"), table)).toBeUndefined();
    expect(scopedToAssignments(sessionFor(salesId, "sales"), table)).toBeDefined();
    expect(scopedToAssignments(sessionFor(estimatorId, "estimator"), table)).toBeUndefined();
  });

  it("isAccessible: sales still sees only what it created", () => {
    const someoneElses = { createdBy: ownerId };
    const theirOwn = { createdBy: salesId };
    expect(isAccessible(sessionFor(salesId, "sales"), someoneElses)).toBe(false);
    expect(isAccessible(sessionFor(salesId, "sales"), theirOwn)).toBe(true);
    expect(isAccessible(sessionFor(estimatorId, "estimator"), someoneElses)).toBe(true);
  });

  it("seesWholeCompany names owner_office and estimator, and not sales", () => {
    expect(seesWholeCompany("owner_office")).toBe(true);
    expect(seesWholeCompany("estimator")).toBe(true);
    expect(seesWholeCompany("sales")).toBe(false);
  });

  it("requireRole stays an exact match, so an estimator is not an owner", async () => {
    await expect(
      requireRole("owner_office", {
        NODE_ENV: "development",
        DEV_COMPANY_ID: companyId,
        DEV_USER_EMAIL: "estimator@role-test.co",
        DEV_USER_ROLE: "estimator",
      } as never),
    ).rejects.toBeInstanceOf(AuthError);
  });
});

describe("the one query in the product that selects users BY role", () => {
  it("does not put an estimator into the sales round-robin", async () => {
    // Two rotations with three seats present: every assignment must land on
    // the single sales rep, never on the estimator or the owner.
    const assigned: (string | null)[] = [];
    for (const index of [0, 1, 2]) {
      const userId = await withCompany(
        companyId,
        async (tx) => {
          const [cust] = await tx
            .insert(customer)
            .values({ companyId, primaryName: `Rotation ${index}` })
            .returning({ id: customer.id });
          const [row] = await tx
            .insert(lead)
            .values({ companyId, customerId: cust!.id, propertyId, source: "manual", createdBy: ownerId })
            .returning({ id: lead.id });
          return assignLead(tx, companyId, row!.id);
        },
        testDb.db,
      );
      assigned.push(userId);
    }
    expect(assigned).toEqual([salesId, salesId, salesId]);
  });
});

describe("the role's other two definitions cannot drift from APP_USER_ROLES", () => {
  it("the database CHECK accepts every role and refuses one that is not", async () => {
    for (const role of APP_USER_ROLES) {
      await withCompany(
        companyId,
        (tx) => tx.insert(appUser).values({ companyId, email: `check-${role}@role-test.co`, name: role, role }),
        testDb.db,
      );
    }
    let chain = "";
    try {
      await withCompany(
        companyId,
        (tx) =>
          tx.insert(appUser).values({
            companyId,
            email: "superuser@role-test.co",
            name: "Not a role",
            role: "superuser" as never,
          }),
        testDb.db,
      );
    } catch (error) {
      const parts: string[] = [];
      let current: unknown = error;
      while (current instanceof Error) {
        parts.push(current.message);
        current = current.cause;
      }
      chain = parts.join(" | ");
    }
    expect(chain).toMatch(/app_user_role_check/);
  });

  it("DEV_USER_ROLE accepts exactly the roles that exist", () => {
    for (const role of APP_USER_ROLES) {
      expect(envSchema.parse({ NODE_ENV: "development", DEV_USER_ROLE: role }).DEV_USER_ROLE).toBe(role);
    }
    expect(() => envSchema.parse({ NODE_ENV: "development", DEV_USER_ROLE: "superuser" })).toThrow();
  });

  it("no role has been removed while this file was not looking", () => {
    expect([...APP_USER_ROLES]).toEqual(["owner_office", "sales", "estimator"]);
  });
});

/**
 * NOT TESTED HERE, and said out loud rather than left as a gap: SC-011 also
 * requires that an estimator cannot ALTER A COMPLIANCE DOCUMENT.
 * `compliance_document` does not exist yet — it is migration 0053, group I
 * (tasks.md T093) — so there is no surface to drive and a test asserting one
 * would be theatre. The submit-side half of SC-011 is covered in
 * src/modules/bidding/roles.test.ts; the compliance half belongs to the group
 * that builds the table, and this paragraph is the third place that is
 * written down.
 */
