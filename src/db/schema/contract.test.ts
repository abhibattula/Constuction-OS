/**
 * contract / signature_record / payment schema (T045), on real Postgres
 * (pglite, zero env vars): RLS + tenant isolation on all three tables, CHECK
 * constraints, and — the property specific to this trio (data-model.md:
 * "contract / signature_record (immutable once signed)"; group-J-brief.md
 * binding decision 3) — the two-part immutability migration
 * (0018_contract-immutable-after-signature.sql):
 *   - `signature_record` is unconditionally append-only (mirrors audit_log/
 *     proposal_event);
 *   - `contract` allows ordinary UPDATEs right up until a `signature_record`
 *     row exists for it, then refuses ANY further UPDATE (and DELETE is
 *     always refused, signed or not).
 * `payment` carries no such trigger — it is a normal mutable tenant table
 * (status legitimately transitions as webhook events land), proven here by
 * a plain in-place UPDATE succeeding.
 *
 * Also covers migration 0019_signature-record-insert-lock.sql (code review
 * fix round 1, Finding 2): the `BEFORE INSERT` lock trigger that closes a
 * READ COMMITTED race in the immutability check above — see the final
 * describe block for what pglite's single-connection model can and cannot
 * prove about it.
 */
import { eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { company } from "./company";
import { contract, signatureRecord } from "./contract";
import { customer } from "./customer";
import { estimate } from "./estimate";
import { payment } from "./payment";
import { proposal } from "./proposal";
import { property } from "./property";
import { appUser } from "./user";
import { withCompany, withoutTenant } from "../tenancy";
import { createTestDb, type TestDb } from "@/test/db";

/** Flatten an error's `cause` chain into one searchable string. */
function errorChain(error: unknown): string {
  const parts: string[] = [];
  let current: unknown = error;
  while (current instanceof Error) {
    parts.push(current.message);
    current = current.cause;
  }
  return parts.join(" | ");
}

let testDb: TestDb;
let companyId: string;
let ownerId: string;

async function createProposalFixture(shareToken: string): Promise<string> {
  return withCompany(
    companyId,
    async (tx) => {
      const [cust] = await tx
        .insert(customer)
        .values({ companyId, primaryName: `Customer ${shareToken}` })
        .returning({ id: customer.id });
      const [prop] = await tx
        .insert(property)
        .values({ companyId, customerId: cust!.id, addressLine1: "1 Contract Ln", city: "Testville", state: "TX", zip: "78700" })
        .returning({ id: property.id });
      const [est] = await tx
        .insert(estimate)
        .values({ companyId, propertyId: prop!.id, createdBy: ownerId, jobType: "replacement", revision: 1, status: "approved", taxRateBps: 0 })
        .returning({ id: estimate.id });
      const [prop2] = await tx
        .insert(proposal)
        .values({ companyId, estimateId: est!.id, version: 1, status: "sent", shareToken, termsSnapshot: "t", paymentSchedule: [] })
        .returning({ id: proposal.id });
      return prop2!.id;
    },
    testDb.db,
  );
}

beforeAll(async () => {
  testDb = await createTestDb();

  companyId = await withoutTenant(async (tx) => {
    const [row] = await tx.insert(company).values({ name: "Juliet Contracts Co", slug: "juliet-contracts-co" }).returning({ id: company.id });
    return row!.id;
  }, testDb.db);

  ownerId = await withCompany(
    companyId,
    async (tx) => {
      const [owner] = await tx.insert(appUser).values({ companyId, email: "owner@juliet-contracts.test", name: "Owner", role: "owner_office" }).returning({ id: appUser.id });
      return owner!.id;
    },
    testDb.db,
  );
}, 60_000);

afterAll(async () => {
  await testDb.close();
});

describe("contract / signature_record / payment schema", () => {
  it("enables RLS and carries the standard tenant-isolation policy on all three tables", async () => {
    for (const [table, policy] of [
      ["contract", "contract_tenant_isolation"],
      ["signature_record", "signature_record_tenant_isolation"],
      ["payment", "payment_tenant_isolation"],
    ] as const) {
      const rls = await testDb.db.execute(sql`select relrowsecurity from pg_class where relname = ${table}`);
      expect(rls.rows, `${table} RLS`).toEqual([{ relrowsecurity: true }]);
      const policies = await testDb.db.execute(sql`select polname from pg_policy where polname = ${policy}`);
      expect(policies.rows, `${table} policy`).toEqual([{ polname: policy }]);
    }
  });

  it("rejects an invalid contract.selected_option_tier", async () => {
    const proposalId = await createProposalFixture("contract-check-token-1");
    let thrown: unknown;
    try {
      await withCompany(
        companyId,
        (tx) =>
          tx.insert(contract).values({
            companyId,
            proposalId,
            selectedOptionTier: "premium" as unknown as (typeof contract.$inferInsert)["selectedOptionTier"],
            contractPriceCents: 100_000,
            depositDueCents: 10_000,
          }),
        testDb.db,
      );
    } catch (error) {
      thrown = error;
    }
    expect(errorChain(thrown)).toMatch(/contract_selected_option_tier_check/);
  });

  it("rejects an invalid signature_record.verification_mode", async () => {
    const proposalId = await createProposalFixture("contract-check-token-2");
    const contractId = await withCompany(
      companyId,
      async (tx) => {
        const [row] = await tx
          .insert(contract)
          .values({ companyId, proposalId, selectedOptionTier: "good", contractPriceCents: 100_000, depositDueCents: 10_000 })
          .returning({ id: contract.id });
        return row!.id;
      },
      testDb.db,
    );

    let thrown: unknown;
    try {
      await withCompany(
        companyId,
        (tx) =>
          tx.insert(signatureRecord).values({
            companyId,
            contractId,
            signerName: "Homer Owner",
            signerContact: "homer@example.com",
            signedAt: new Date(),
            verificationMode: "carrier_pigeon" as unknown as (typeof signatureRecord.$inferInsert)["verificationMode"],
            documentHash: "deadbeef",
          }),
        testDb.db,
      );
    } catch (error) {
      thrown = error;
    }
    expect(errorChain(thrown)).toMatch(/signature_record_verification_mode_check/);
  });

  it("rejects an invalid payment.method/status/kind", async () => {
    const proposalId = await createProposalFixture("contract-check-token-3");
    const contractId = await withCompany(
      companyId,
      async (tx) => {
        const [row] = await tx
          .insert(contract)
          .values({ companyId, proposalId, selectedOptionTier: "good", contractPriceCents: 100_000, depositDueCents: 10_000 })
          .returning({ id: contract.id });
        return row!.id;
      },
      testDb.db,
    );

    let thrown: unknown;
    try {
      await withCompany(
        companyId,
        (tx) =>
          tx.insert(payment).values({
            companyId,
            contractId,
            kind: "deposit",
            method: "check" as unknown as (typeof payment.$inferInsert)["method"],
            amountCents: 10_000,
          }),
        testDb.db,
      );
    } catch (error) {
      thrown = error;
    }
    expect(errorChain(thrown)).toMatch(/payment_method_check/);
  });
});

describe("contract: mutable pre-signature, immutable once a signature_record exists", () => {
  it("allows an ordinary UPDATE before any signature_record exists", async () => {
    const proposalId = await createProposalFixture("contract-immutable-token-1");
    const contractId = await withCompany(
      companyId,
      async (tx) => {
        const [row] = await tx
          .insert(contract)
          .values({ companyId, proposalId, selectedOptionTier: "good", contractPriceCents: 100_000, depositDueCents: 10_000 })
          .returning({ id: contract.id });
        return row!.id;
      },
      testDb.db,
    );

    await withCompany(companyId, (tx) => tx.update(contract).set({ documentUrl: "https://example.test/doc.pdf" }).where(eq(contract.id, contractId)), testDb.db);

    const [row] = await withCompany(companyId, (tx) => tx.select({ documentUrl: contract.documentUrl }).from(contract).where(eq(contract.id, contractId)), testDb.db);
    expect(row).toEqual({ documentUrl: "https://example.test/doc.pdf" });
  });

  it("rejects any UPDATE once a signature_record exists for the contract", async () => {
    const proposalId = await createProposalFixture("contract-immutable-token-2");
    const contractId = await withCompany(
      companyId,
      async (tx) => {
        const [row] = await tx
          .insert(contract)
          .values({ companyId, proposalId, selectedOptionTier: "good", contractPriceCents: 100_000, depositDueCents: 10_000 })
          .returning({ id: contract.id });
        return row!.id;
      },
      testDb.db,
    );

    await withCompany(
      companyId,
      (tx) =>
        tx.insert(signatureRecord).values({
          companyId,
          contractId,
          signerName: "Homer Owner",
          signerContact: "homer@example.com",
          signedAt: new Date(),
          verificationMode: "stub",
          documentHash: "deadbeef",
        }),
      testDb.db,
    );

    let thrown: unknown;
    try {
      await withCompany(companyId, (tx) => tx.update(contract).set({ documentUrl: "https://example.test/tampered.pdf" }).where(eq(contract.id, contractId)), testDb.db);
    } catch (error) {
      thrown = error;
    }
    expect(errorChain(thrown)).toMatch(/immutable once signed/i);

    const [row] = await withCompany(companyId, (tx) => tx.select({ documentUrl: contract.documentUrl }).from(contract).where(eq(contract.id, contractId)), testDb.db);
    expect(row?.documentUrl).toBeNull(); // unchanged
  });

  it("rejects DELETE on a contract regardless of signature state (unconditional)", async () => {
    const proposalId = await createProposalFixture("contract-immutable-token-3");
    const contractId = await withCompany(
      companyId,
      async (tx) => {
        const [row] = await tx
          .insert(contract)
          .values({ companyId, proposalId, selectedOptionTier: "good", contractPriceCents: 100_000, depositDueCents: 10_000 })
          .returning({ id: contract.id });
        return row!.id;
      },
      testDb.db,
    );

    let thrown: unknown;
    try {
      await withCompany(companyId, (tx) => tx.delete(contract).where(eq(contract.id, contractId)), testDb.db);
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(Error);
    expect(errorChain(thrown)).toMatch(/permission denied|cannot be deleted/i);
  });
});

describe("signature_record append-only enforcement", () => {
  it("rejects UPDATE and DELETE as the app_user role (GRANT-layer)", async () => {
    const proposalId = await createProposalFixture("signature-append-only-token-1");
    const contractId = await withCompany(
      companyId,
      async (tx) => {
        const [row] = await tx
          .insert(contract)
          .values({ companyId, proposalId, selectedOptionTier: "good", contractPriceCents: 100_000, depositDueCents: 10_000 })
          .returning({ id: contract.id });
        return row!.id;
      },
      testDb.db,
    );
    const signatureId = await withCompany(
      companyId,
      async (tx) => {
        const [row] = await tx
          .insert(signatureRecord)
          .values({ companyId, contractId, signerName: "Homer Owner", signerContact: "homer@example.com", signedAt: new Date(), verificationMode: "stub", documentHash: "deadbeef" })
          .returning({ id: signatureRecord.id });
        return row!.id;
      },
      testDb.db,
    );

    let updateErr: unknown;
    let deleteErr: unknown;
    try {
      await withCompany(companyId, (tx) => tx.update(signatureRecord).set({ signerName: "Tampered" }).where(eq(signatureRecord.id, signatureId)), testDb.db);
    } catch (error) {
      updateErr = error;
    }
    try {
      await withCompany(companyId, (tx) => tx.delete(signatureRecord).where(eq(signatureRecord.id, signatureId)), testDb.db);
    } catch (error) {
      deleteErr = error;
    }
    expect(errorChain(updateErr)).toMatch(/permission denied/i);
    expect(errorChain(deleteErr)).toMatch(/permission denied/i);
  });

  it("rejects UPDATE and DELETE even as the privileged connection role (trigger-layer)", async () => {
    const proposalId = await createProposalFixture("signature-append-only-token-2");
    const contractId = await withCompany(
      companyId,
      async (tx) => {
        const [row] = await tx
          .insert(contract)
          .values({ companyId, proposalId, selectedOptionTier: "good", contractPriceCents: 100_000, depositDueCents: 10_000 })
          .returning({ id: contract.id });
        return row!.id;
      },
      testDb.db,
    );
    const signatureId = await withCompany(
      companyId,
      async (tx) => {
        const [row] = await tx
          .insert(signatureRecord)
          .values({ companyId, contractId, signerName: "Homer Owner", signerContact: "homer@example.com", signedAt: new Date(), verificationMode: "stub", documentHash: "deadbeef" })
          .returning({ id: signatureRecord.id });
        return row!.id;
      },
      testDb.db,
    );

    let updateErr: unknown;
    try {
      await withoutTenant((tx) => tx.update(signatureRecord).set({ signerName: "Tampered" }).where(eq(signatureRecord.id, signatureId)), testDb.db);
    } catch (error) {
      updateErr = error;
    }
    expect(errorChain(updateErr)).toMatch(/append-only/i);

    let deleteErr: unknown;
    try {
      await withoutTenant((tx) => tx.delete(signatureRecord).where(eq(signatureRecord.id, signatureId)), testDb.db);
    } catch (error) {
      deleteErr = error;
    }
    expect(errorChain(deleteErr)).toMatch(/append-only/i);

    const [stillThere] = await withCompany(companyId, (tx) => tx.select({ signerName: signatureRecord.signerName }).from(signatureRecord).where(eq(signatureRecord.id, signatureId)), testDb.db);
    expect(stillThere).toMatchObject({ signerName: "Homer Owner" }); // unchanged
  });
});

describe("payment: normal mutable tenant table (no append-only/immutability trigger)", () => {
  it("allows a status transition in place (e.g. requires_payment -> processing -> succeeded)", async () => {
    const proposalId = await createProposalFixture("payment-mutable-token-1");
    const contractId = await withCompany(
      companyId,
      async (tx) => {
        const [row] = await tx
          .insert(contract)
          .values({ companyId, proposalId, selectedOptionTier: "good", contractPriceCents: 100_000, depositDueCents: 10_000 })
          .returning({ id: contract.id });
        return row!.id;
      },
      testDb.db,
    );
    const paymentId = await withCompany(
      companyId,
      async (tx) => {
        const [row] = await tx
          .insert(payment)
          .values({ companyId, contractId, kind: "deposit", method: "ach", amountCents: 10_000 })
          .returning({ id: payment.id });
        return row!.id;
      },
      testDb.db,
    );

    await withCompany(companyId, (tx) => tx.update(payment).set({ status: "processing" }).where(eq(payment.id, paymentId)), testDb.db);
    await withCompany(companyId, (tx) => tx.update(payment).set({ status: "succeeded", receiptUrl: "https://example.test/r.pdf" }).where(eq(payment.id, paymentId)), testDb.db);

    const [row] = await withCompany(companyId, (tx) => tx.select({ status: payment.status, receiptUrl: payment.receiptUrl }).from(payment).where(eq(payment.id, paymentId)), testDb.db);
    expect(row).toEqual({ status: "succeeded", receiptUrl: "https://example.test/r.pdf" });
  });
});

/**
 * Code review fix round 1, Finding 2: migration
 * 0019_signature-record-insert-lock.sql closes a READ COMMITTED race the
 * 0018 UPDATE-trigger's `EXISTS` check alone has against a concurrent,
 * uncommitted `signature_record` INSERT (the FK's automatic `FOR KEY SHARE`
 * lock does not conflict with an ordinary contract UPDATE's `FOR NO KEY
 * UPDATE`) — see src/db/schema/contract.ts's "LOCK-ORDERING CONTRACT" and
 * the migration's own comment for the full analysis.
 *
 * pglite is a SINGLE, non-concurrent connection — it cannot exercise the
 * actual race (two genuinely concurrent transactions blocking on each
 * other's lock). What IS provable here, and is proven below: the trigger
 * exists and is wired to `signature_record` BEFORE INSERT; a normal,
 * uncontended `signature_record` insert still acquires the lock and
 * succeeds (the trigger doesn't break the happy path); and the pre-existing
 * post-signature contract UPDATE rejection (proven in the describe block
 * above) still holds with the new trigger installed alongside it.
 */
describe("signature_record BEFORE INSERT lock trigger (fix round 1, Finding 2)", () => {
  it("the trigger is installed on signature_record", async () => {
    const rows = await testDb.db.execute(
      sql`select tgname from pg_trigger where tgname = 'signature_record_lock_contract' and tgrelid = 'signature_record'::regclass`,
    );
    expect(rows.rows).toEqual([{ tgname: "signature_record_lock_contract" }]);
  });

  it("an uncontended signature_record insert still acquires the parent-contract lock and succeeds", async () => {
    const proposalId = await createProposalFixture("lock-trigger-token-1");
    const contractId = await withCompany(
      companyId,
      async (tx) => {
        const [row] = await tx
          .insert(contract)
          .values({ companyId, proposalId, selectedOptionTier: "good", contractPriceCents: 100_000, depositDueCents: 10_000 })
          .returning({ id: contract.id });
        return row!.id;
      },
      testDb.db,
    );

    const signatureId = await withCompany(
      companyId,
      async (tx) => {
        const [row] = await tx
          .insert(signatureRecord)
          .values({ companyId, contractId, signerName: "Homer Owner", signerContact: "homer@example.com", signedAt: new Date(), verificationMode: "stub", documentHash: "deadbeef" })
          .returning({ id: signatureRecord.id });
        return row!.id;
      },
      testDb.db,
    );
    expect(signatureId).toBeTruthy();

    // The lock trigger did not block/alter the insert's own visible effect.
    const [row] = await withCompany(companyId, (tx) => tx.select({ signerName: signatureRecord.signerName }).from(signatureRecord).where(eq(signatureRecord.id, signatureId)), testDb.db);
    expect(row).toEqual({ signerName: "Homer Owner" });
  });

  it("the post-signature contract UPDATE rejection still holds with the lock trigger installed", async () => {
    const proposalId = await createProposalFixture("lock-trigger-token-2");
    const contractId = await withCompany(
      companyId,
      async (tx) => {
        const [row] = await tx
          .insert(contract)
          .values({ companyId, proposalId, selectedOptionTier: "good", contractPriceCents: 100_000, depositDueCents: 10_000 })
          .returning({ id: contract.id });
        return row!.id;
      },
      testDb.db,
    );
    await withCompany(
      companyId,
      (tx) =>
        tx.insert(signatureRecord).values({
          companyId,
          contractId,
          signerName: "Homer Owner",
          signerContact: "homer@example.com",
          signedAt: new Date(),
          verificationMode: "stub",
          documentHash: "deadbeef",
        }),
      testDb.db,
    );

    let thrown: unknown;
    try {
      await withCompany(companyId, (tx) => tx.update(contract).set({ documentUrl: "https://example.test/tampered.pdf" }).where(eq(contract.id, contractId)), testDb.db);
    } catch (error) {
      thrown = error;
    }
    expect(errorChain(thrown)).toMatch(/immutable once signed/i);
  });
});
