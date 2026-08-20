/**
 * Shared fixtures for the bidding domain's tests (group G1).
 *
 * Lives under src/test/ rather than beside the module for two reasons: it is
 * not matched by vitest.config.ts's `src/**\/*.test.ts` include (so it never
 * runs as a suite of its own and can never "pass" with no tests), and no
 * application code may import it — the same place, and the same reasoning, as
 * src/test/db.ts.
 *
 * Every helper here writes RAW ROWS rather than going through the domain
 * module wherever the fixture's exactness matters. A test that builds its
 * subject by calling the code under test cannot fail on that code being
 * wrong, which is the failure mode this feature has produced more than once.
 */
import { eq } from "drizzle-orm";
import { conditionModifier, estimateLineModifier } from "@/db/schema/conditions";
import { company } from "@/db/schema/company";
import { customer } from "@/db/schema/customer";
import { estimate, estimateLine, unclassifiedLineCost } from "@/db/schema/estimate";
import { property } from "@/db/schema/property";
import { appUser } from "@/db/schema/user";
import { withCompany, withoutTenant } from "@/db/tenancy";
import type { Session } from "@/lib/auth";
import { createTestDb, type TestDb } from "@/test/db";

export interface BiddingFixture {
  testDb: TestDb;
  companyId: string;
  ownerId: string;
  salesId: string;
  estimatorId: string;
  propertyId: string;
  owner: Session;
  sales: Session;
  estimator: Session;
  close: () => Promise<void>;
}

/** A company with one seat per role, a property to hang estimates off, and a live pglite instance. */
export async function createBiddingFixture(slug: string): Promise<BiddingFixture> {
  const testDb = await createTestDb();

  const companyId = await withoutTenant(async (tx) => {
    const [row] = await tx
      .insert(company)
      .values({ name: `Bidding ${slug}`, slug, termsText: "Standard attorney-approved terms." })
      .returning({ id: company.id });
    return row!.id;
  }, testDb.db);

  const seats = await withCompany(
    companyId,
    async (tx) => {
      const [owner] = await tx
        .insert(appUser)
        .values({ companyId, email: `owner@${slug}.test`, name: "Dana Owner", role: "owner_office" })
        .returning({ id: appUser.id });
      const [sales] = await tx
        .insert(appUser)
        .values({ companyId, email: `sales@${slug}.test`, name: "Sam Sales", role: "sales" })
        .returning({ id: appUser.id });
      const [estimator] = await tx
        .insert(appUser)
        .values({ companyId, email: `estimator@${slug}.test`, name: "Eli Estimator", role: "estimator" })
        .returning({ id: appUser.id });
      const [cust] = await tx.insert(customer).values({ companyId, primaryName: "Bid Test Customer" }).returning({ id: customer.id });
      const [prop] = await tx
        .insert(property)
        .values({ companyId, customerId: cust!.id, addressLine1: "1 Bid Ln", city: "Testville", state: "TX", zip: "78700" })
        .returning({ id: property.id });
      return { ownerId: owner!.id, salesId: sales!.id, estimatorId: estimator!.id, propertyId: prop!.id };
    },
    testDb.db,
  );

  return {
    testDb,
    companyId,
    ...seats,
    owner: { userId: seats.ownerId, companyId, role: "owner_office" },
    sales: { userId: seats.salesId, companyId, role: "sales" },
    estimator: { userId: seats.estimatorId, companyId, role: "estimator" },
    close: () => testDb.close(),
  };
}

export interface FixtureLineSpec {
  quantity?: number;
  unitCostCents?: number;
  markupBps?: number;
  /** `manual`, `price_book:<id>`, `baseline:<id>` — the FR-008 gate reads this prefix. */
  source?: string;
  reviewState?: "unreviewed" | "accepted" | "edited" | "rejected";
}

/** An estimate with the given lines, approved by default — raw rows, so the review-state and source fixtures are exactly what they say. */
export async function makeEstimate(
  fixture: BiddingFixture,
  createdBy: string,
  lines: FixtureLineSpec[],
  status: "draft" | "review" | "approved" = "approved",
): Promise<{ estimateId: string; lineIds: string[] }> {
  return withCompany(
    fixture.companyId,
    async (tx) => {
      const [est] = await tx
        .insert(estimate)
        .values({
          companyId: fixture.companyId,
          propertyId: fixture.propertyId,
          createdBy,
          jobType: "replacement",
          revision: 1,
          status,
          taxRateBps: 0,
        })
        .returning({ id: estimate.id });
      const lineIds: string[] = [];
      let position = 1;
      for (const spec of lines) {
        const unitCostCents = spec.unitCostCents ?? 10_000;
        const [row] = await tx
          .insert(estimateLine)
          .values({
            companyId: fixture.companyId,
            estimateId: est!.id,
            position: position++,
            description: "Line",
            quantity: spec.quantity ?? 10,
            baseQuantity: spec.quantity ?? 10,
            unit: "sq",
            unitCostCents,
            ...unclassifiedLineCost(unitCostCents),
            markupBps: spec.markupBps ?? 2000,
            lineType: "standard",
            source: spec.source ?? "manual",
            reviewState: spec.reviewState ?? "accepted",
            updatedBy: createdBy,
          })
          .returning({ id: estimateLine.id });
        lineIds.push(row!.id);
      }
      return { estimateId: est!.id, lineIds };
    },
    fixture.testDb.db,
  );
}

/**
 * Attach an industry-baseline CONDITION band to a line — FR-010's condition
 * side, which `getProposalReadinessInTx` resolves through the catalog row.
 *
 * Written as a real `condition_modifier` plus a real `estimate_line_modifier`
 * snapshot, because that pair is what the gate actually reads: a snapshot
 * alone with no catalog row takes the "the band was deleted" branch, and the
 * two branches are not the same test.
 */
export async function attachBaselineCondition(
  fixture: BiddingFixture,
  estimateLineId: string,
  code = "STEEP_GT",
): Promise<{ conditionModifierId: string }> {
  return withCompany(
    fixture.companyId,
    async (tx) => {
      const [band] = await tx
        .insert(conditionModifier)
        .values({
          companyId: fixture.companyId,
          code,
          name: "Steep slope 10/12 and above",
          category: "pitch",
          target: "labor",
          factorBps: 3500,
          applyOrder: 100,
          origin: "baseline",
          baselineLabeled: true,
        })
        .returning({ id: conditionModifier.id });
      await tx.insert(estimateLineModifier).values({
        companyId: fixture.companyId,
        estimateLineId,
        conditionModifierId: band!.id,
        code,
        name: "Steep slope 10/12 and above",
        target: "labor",
        factorBps: 3500,
        applyOrder: 100,
        basisCents: 10_000,
        deltaCents: 3_500,
        lineDeltaCents: 35_000,
        reason: "Pitch is 10/12",
        source: "auto",
        baselineLabeled: true,
      });
      return { conditionModifierId: band!.id };
    },
    fixture.testDb.db,
  );
}

/** Clear the industry-baseline flag on a band, the way `updateConditionModifier` does when a contractor types their own factor. */
export async function unlabelConditionBand(fixture: BiddingFixture, conditionModifierId: string): Promise<void> {
  await withCompany(
    fixture.companyId,
    (tx) =>
      tx
        .update(conditionModifier)
        .set({ baselineLabeled: false })
        .where(eq(conditionModifier.id, conditionModifierId)),
    fixture.testDb.db,
  );
}
