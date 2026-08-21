/**
 * T074/T075 — the email delivery job and the deadline sweep, driven on real
 * pglite through the real domain module. The provider call is injected, so
 * both outcomes are driven without the network — and the injected function
 * is also how the test asserts WHAT would have been sent.
 */
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { bidDelivery, bidPackage } from "@/db/schema/bidding";
import { company } from "@/db/schema/company";
import { customer } from "@/db/schema/customer";
import { notification } from "@/db/schema/notification";
import { property } from "@/db/schema/property";
import { appUser } from "@/db/schema/user";
import { withCompany, withoutTenant } from "@/db/tenancy";
import type { SendEmailParams } from "@/modules/notifications";
import {
  acknowledgeAddendum,
  attachEstimate,
  beginBidding,
  BidDomainError,
  createBidPackage,
  recordAddendum,
  reopenMissedBidPackage,
  submitBid,
  type ComplianceGate,
} from "@/modules/bidding";
import { renderBidDocument } from "@/modules/bidding/render";
import { createBiddingFixture, makeEstimate, type BiddingFixture } from "@/test/bidding-fixtures";
import { runBidDeadlineSweep, runBidPackageDeliver } from "./bidding";

let fx: BiddingFixture;
const cleanCompliance: ComplianceGate = async () => ({ available: true, expired: [], missing: [] });
const DUE_AT = new Date("2026-09-15T14:00:00.000Z");
const SUBMIT_AT = new Date("2026-09-10T10:00:00.000Z");

async function refusal(fn: () => Promise<unknown>): Promise<BidDomainError> {
  try {
    await fn();
  } catch (error) {
    if (error instanceof BidDomainError) return error;
    throw error;
  }
  throw new Error("expected a BidDomainError and the call succeeded");
}

/** A priced package over a fresh approved estimate. */
async function pricedPackage(projectName: string, dueAt: Date = DUE_AT): Promise<string> {
  const { estimateId } = await makeEstimate(fx, fx.ownerId, [{ quantity: 8 }]);
  const { bidPackageId } = await createBidPackage(
    fx.owner,
    { generalContractorName: "Skanska", projectName, dueAt },
    fx.testDb.db,
  );
  await beginBidding(fx.owner, { bidPackageId }, fx.testDb.db);
  await attachEstimate(fx.owner, { bidPackageId, estimateId }, fx.testDb.db);
  return bidPackageId;
}

/** Submit by email with the REAL document hash, so the job's own hash check passes on unchanged content. */
async function submittedByEmail(projectName: string): Promise<{ bidPackageId: string; bidDeliveryId: string }> {
  const bidPackageId = await pricedPackage(projectName);
  const { documentHash } = await renderBidDocument(fx.owner, bidPackageId, fx.testDb.db);
  const { bidDeliveryId } = await submitBid(
    fx.owner,
    { bidPackageId, method: "email", recipient: "estimating@gc.example", documentHash },
    fx.testDb.db,
    { complianceGate: cleanCompliance, now: SUBMIT_AT },
  );
  return { bidPackageId, bidDeliveryId };
}

async function deliveriesFor(bidPackageId: string) {
  return withCompany(
    fx.companyId,
    (tx) => tx.select().from(bidDelivery).where(eq(bidDelivery.bidPackageId, bidPackageId)),
    fx.testDb.db,
  );
}

beforeAll(async () => {
  fx = await createBiddingFixture("bid-jobs");
});

afterAll(async () => {
  await fx.close();
});

describe("bid/package.deliver — the three-phase email delivery", () => {
  it("sends the assembled document to the recorded recipient and appends a `sent` outcome carrying the provider's id", async () => {
    const { bidPackageId, bidDeliveryId } = await submittedByEmail("Delivered bid");
    const sends: SendEmailParams[] = [];

    const result = await runBidPackageDeliver(
      { companyId: fx.companyId, bidPackageId, bidDeliveryId },
      fx.testDb.db,
      {
        send: async (params) => {
          sends.push(params);
          return { providerId: "re_first" };
        },
      },
    );

    expect(result.status).toBe("sent");
    expect(sends).toHaveLength(1);
    expect(sends[0]!.to).toBe("estimating@gc.example");
    expect(sends[0]!.subject).toBe("Bid — Delivered bid");
    // The body IS the bid document — one renderer for the download and the
    // email, so what is mailed is what the hash pinned.
    expect(sends[0]!.html).toContain("Base bid");
    expect(sends[0]!.html).toContain("Skanska");

    const rows = await deliveriesFor(bidPackageId);
    expect(rows).toHaveLength(2);
    const outcome = rows.find((row) => row.id !== bidDeliveryId)!;
    expect(outcome.deliveryStatus).toBe("sent");
    expect(outcome.providerRef).toBe("re_first");
    // No person wrote the outcome row — the attempt row keeps the person.
    expect(outcome.sentBy).toBeNull();
    expect(rows.find((row) => row.id === bidDeliveryId)!.sentBy).toBe(fx.ownerId);
  });

  it("dedupes a replayed provider outcome on (package, provider_ref) — one outcome row, however many replays", async () => {
    const { bidPackageId, bidDeliveryId } = await submittedByEmail("Replayed outcome");
    const send = async () => ({ providerId: "re_replayed" });

    const first = await runBidPackageDeliver({ companyId: fx.companyId, bidPackageId, bidDeliveryId }, fx.testDb.db, { send });
    const second = await runBidPackageDeliver({ companyId: fx.companyId, bidPackageId, bidDeliveryId }, fx.testDb.db, { send });

    expect(first.status).toBe("sent");
    expect(second.status).toBe("duplicate");
    const rows = await deliveriesFor(bidPackageId);
    expect(rows.filter((row) => row.providerRef === "re_replayed")).toHaveLength(1);
  });

  it("records a provider refusal as a `failed` row AND notifies the person who sent it — surfaced, not swallowed (FR-029e)", async () => {
    const { bidPackageId, bidDeliveryId } = await submittedByEmail("Bounced bid");

    const result = await runBidPackageDeliver(
      { companyId: fx.companyId, bidPackageId, bidDeliveryId },
      fx.testDb.db,
      {
        send: async () => {
          throw new Error("550 mailbox unavailable");
        },
      },
    );

    expect(result.status).toBe("failed");
    const rows = await deliveriesFor(bidPackageId);
    const failed = rows.find((row) => row.deliveryStatus === "failed")!;
    expect(failed.failureReason).toContain("550 mailbox unavailable");
    expect(failed.providerRef).toBeNull();
    // The attempt row still says what was believed — the pair FR-029e
    // requires stays distinguishable.
    expect(rows.find((row) => row.id === bidDeliveryId)!.deliveryStatus).toBe("sent");

    const notices = await withCompany(
      fx.companyId,
      (tx) => tx.select().from(notification).where(eq(notification.kind, "bid_delivery_failed")),
      fx.testDb.db,
    );
    expect(notices.length).toBeGreaterThan(0);
    const notice = notices.find((row) => row.href === `/bids/${bidPackageId}`)!;
    expect(notice.userId).toBe(fx.ownerId);
    expect(notice.body).toContain("550 mailbox unavailable");
  });

  it("refuses to send a document that no longer matches the submitted one, and records WHY", async () => {
    const { bidPackageId, bidDeliveryId } = await submittedByEmail("Changed after submission");
    // FR-028a: a late addendum is recorded, not an error — but acknowledging
    // it changes the document's content, so the job must not mail the NEW
    // content under the OLD record.
    const { addendumId } = await recordAddendum(
      fx.owner,
      { bidPackageId, number: "9", summary: "Issued after bids were in" },
      fx.testDb.db,
    );
    await acknowledgeAddendum(fx.owner, { addendumId }, fx.testDb.db);

    let sends = 0;
    const result = await runBidPackageDeliver(
      { companyId: fx.companyId, bidPackageId, bidDeliveryId },
      fx.testDb.db,
      {
        send: async () => {
          sends += 1;
          return { providerId: "re_never" };
        },
      },
    );

    expect(result.status).toBe("failed");
    expect(sends).toBe(0);
    const rows = await deliveriesFor(bidPackageId);
    const failed = rows.find((row) => row.deliveryStatus === "failed")!;
    expect(failed.failureReason).toContain("has changed since this delivery was recorded");
  });

  it("skips an attempt that is not an email, and a delivery id that does not exist", async () => {
    const bidPackageId = await pricedPackage("Download only");
    const { documentHash } = await renderBidDocument(fx.owner, bidPackageId, fx.testDb.db);
    const { bidDeliveryId } = await submitBid(
      fx.owner,
      { bidPackageId, method: "download", documentHash },
      fx.testDb.db,
      { complianceGate: cleanCompliance, now: SUBMIT_AT },
    );

    const download = await runBidPackageDeliver(
      { companyId: fx.companyId, bidPackageId, bidDeliveryId },
      fx.testDb.db,
      { send: async () => ({ providerId: "re_no" }) },
    );
    expect(download.status).toBe("skipped");

    const missing = await runBidPackageDeliver(
      { companyId: fx.companyId, bidPackageId, bidDeliveryId: "00000000-0000-4000-8000-00000000dead" },
      fx.testDb.db,
      { send: async () => ({ providerId: "re_no" }) },
    );
    expect(missing.status).toBe("skipped");
    // Neither skip wrote an outcome row.
    expect(await deliveriesFor(bidPackageId)).toHaveLength(1);
  });
});

describe("recordSystemBidDeliveryOutcome — the system writer holds the same lines the human one does", () => {
  it("refuses an outcome claiming a DIFFERENT document from the submitted one — the job checks first, but the module must hold without it", async () => {
    const { recordSystemBidDeliveryOutcome } = await import("@/modules/bidding");
    const { bidPackageId } = await submittedByEmail("System writer refuses a substitute");

    const error = await refusal(() =>
      recordSystemBidDeliveryOutcome(
        fx.companyId,
        {
          bidPackageId,
          recipient: "estimating@gc.example",
          documentHash: "sha256:not-what-was-submitted",
          deliveryStatus: "sent",
          providerRef: "re_substitute",
        },
        fx.testDb.db,
      ),
    );
    expect(error.code).toBe("invalid_input");
    expect(error.message).toContain("the document that was submitted");
  });

  it("refuses an outcome on a package nobody submitted, and an unexplained failure", async () => {
    const { recordSystemBidDeliveryOutcome } = await import("@/modules/bidding");
    const bidPackageId = await pricedPackage("System writer refuses the unsubmitted");

    const unsubmitted = await refusal(() =>
      recordSystemBidDeliveryOutcome(
        fx.companyId,
        { bidPackageId, recipient: "a@b.c", documentHash: "sha256:x", deliveryStatus: "sent" },
        fx.testDb.db,
      ),
    );
    expect(unsubmitted.code).toBe("wrong_status");

    const unexplained = await refusal(() =>
      recordSystemBidDeliveryOutcome(
        fx.companyId,
        { bidPackageId, recipient: "a@b.c", documentHash: "sha256:x", deliveryStatus: "failed" },
        fx.testDb.db,
      ),
    );
    expect(unexplained.code).toBe("invalid_input");
    expect(unexplained.message).toContain("names its reason");
  });
});

describe("bid/package.deadline-passed — the sweep, across companies", () => {
  it("sweeps every company's overdue packages, including a deadline expiring exactly at `now`", async () => {
    const overdueId = await pricedPackage("Overdue here", new Date("2026-09-01T14:00:00.000Z"));
    const exactId = await pricedPackage("Due exactly now", new Date("2026-09-02T14:00:00.000Z"));

    // A SECOND company in the same database, written raw — the sweep must
    // route per company, and a scan that only ever saw one tenant would pass
    // with the loop deleted.
    const otherCompanyId = await withoutTenant(async (tx) => {
      const [row] = await tx
        .insert(company)
        .values({ name: "Other Sub Co", slug: "other-sub-co" })
        .returning({ id: company.id });
      return row!.id;
    }, fx.testDb.db);
    const otherPackageId = await withCompany(
      otherCompanyId,
      async (tx) => {
        const [user] = await tx
          .insert(appUser)
          .values({ companyId: otherCompanyId, email: "owner@other-sub.co", name: "Other Owner", role: "owner_office" })
          .returning({ id: appUser.id });
        const [cust] = await tx.insert(customer).values({ companyId: otherCompanyId, primaryName: "GC" }).returning({ id: customer.id });
        await tx.insert(property).values({ companyId: otherCompanyId, customerId: cust!.id, addressLine1: "2 Bid Ln", city: "Testville", state: "TX", zip: "78700" });
        const [pkg] = await tx
          .insert(bidPackage)
          .values({
            companyId: otherCompanyId,
            generalContractorName: "Turner",
            projectName: "Other company overdue",
            dueAt: new Date("2026-09-01T00:00:00.000Z"),
            status: "invited",
            createdBy: user!.id,
          })
          .returning({ id: bidPackage.id });
        return pkg!.id;
      },
      fx.testDb.db,
    );

    const { sweptBidPackageIds } = await runBidDeadlineSweep(fx.testDb.db, () => new Date("2026-09-02T14:00:00.000Z"));

    expect(sweptBidPackageIds).toContain(overdueId);
    expect(sweptBidPackageIds).toContain(exactId);
    expect(sweptBidPackageIds).toContain(otherPackageId);

    const [otherRow] = await withCompany(
      otherCompanyId,
      (tx) => tx.select({ status: bidPackage.status }).from(bidPackage).where(eq(bidPackage.id, otherPackageId)),
      fx.testDb.db,
    );
    expect(otherRow!.status).toBe("missed");
  });

  it("leaves a submitted package alone, whatever its deadline says", async () => {
    const { bidPackageId } = await submittedByEmail("Submitted before the deadline");
    const { sweptBidPackageIds } = await runBidDeadlineSweep(fx.testDb.db, () => new Date("2027-01-01T00:00:00.000Z"));
    expect(sweptBidPackageIds).not.toContain(bidPackageId);
    const [row] = await withCompany(
      fx.companyId,
      (tx) => tx.select({ status: bidPackage.status }).from(bidPackage).where(eq(bidPackage.id, bidPackageId)),
      fx.testDb.db,
    );
    expect(row!.status).toBe("submitted");
  });
});

describe("reopenMissedBidPackage — the four things T075 owes `due_at`", () => {
  async function sweptPackage(projectName: string, from: "invited" | "priced"): Promise<string> {
    let bidPackageId: string;
    if (from === "priced") {
      bidPackageId = await pricedPackage(projectName, new Date("2026-08-01T14:00:00.000Z"));
    } else {
      ({ bidPackageId } = await createBidPackage(
        fx.owner,
        { generalContractorName: "Skanska", projectName, dueAt: new Date("2026-08-01T14:00:00.000Z") },
        fx.testDb.db,
      ));
    }
    const swept = await runBidDeadlineSweep(fx.testDb.db, () => new Date("2026-08-02T00:00:00.000Z"));
    expect(swept.sweptBidPackageIds).toContain(bidPackageId);
    return bidPackageId;
  }

  it("restores the status the package was swept FROM — priced back to priced, invited back to invited", async () => {
    const pricedId = await sweptPackage("Reopen a priced package", "priced");
    const invitedId = await sweptPackage("Reopen an invited package", "invited");
    const newDueAt = new Date("2026-08-20T14:00:00.000Z");
    const now = new Date("2026-08-10T00:00:00.000Z");

    const priced = await reopenMissedBidPackage(
      fx.owner,
      { bidPackageId: pricedId, dueAt: newDueAt, reason: "GC extended the bid date" },
      fx.testDb.db,
      { now },
    );
    const invited = await reopenMissedBidPackage(
      fx.owner,
      { bidPackageId: invitedId, dueAt: newDueAt, reason: "GC extended the bid date" },
      fx.testDb.db,
      { now },
    );

    // The sweep recorded what each was, and the reopen restored THAT — a
    // fixed status would claim a pricing that never happened.
    expect(priced.restoredStatus).toBe("priced");
    expect(invited.restoredStatus).toBe("invited");

    const [row] = await withCompany(
      fx.companyId,
      (tx) => tx.select().from(bidPackage).where(eq(bidPackage.id, pricedId)),
      fx.testDb.db,
    );
    expect(row!.status).toBe("priced");
    // `due_at` moved in the same UPDATE — the next sweep pass at the old
    // deadline finds nothing to take.
    expect(row!.dueAt.toISOString()).toBe("2026-08-20T14:00:00.000Z");
    const resweep = await runBidDeadlineSweep(fx.testDb.db, () => new Date("2026-08-10T00:00:00.000Z"));
    expect(resweep.sweptBidPackageIds).not.toContain(pricedId);

    // ...and once the NEW deadline passes unsubmitted, it is honestly missed
    // again.
    const later = await runBidDeadlineSweep(fx.testDb.db, () => new Date("2026-08-21T00:00:00.000Z"));
    expect(later.sweptBidPackageIds).toContain(pricedId);
  });

  it("requires owner/office, a reason, a future deadline, and a package that is actually missed", async () => {
    const bidPackageId = await sweptPackage("Reopen refusals", "priced");
    const now = new Date("2026-08-10T00:00:00.000Z");
    const future = new Date("2026-08-20T14:00:00.000Z");

    const role = await refusal(() =>
      reopenMissedBidPackage(fx.estimator, { bidPackageId, dueAt: future, reason: "x" }, fx.testDb.db, { now }),
    );
    expect(role.code).toBe("forbidden");
    expect(role.message).toContain("owner/office");

    const noReason = await refusal(() =>
      reopenMissedBidPackage(fx.owner, { bidPackageId, dueAt: future, reason: "  " }, fx.testDb.db, { now }),
    );
    expect(noReason.code).toBe("invalid_input");

    const pastDue = await refusal(() =>
      reopenMissedBidPackage(
        fx.owner,
        { bidPackageId, dueAt: new Date("2026-08-01T00:00:00.000Z"), reason: "GC extended" },
        fx.testDb.db,
        { now },
      ),
    );
    expect(pastDue.code).toBe("invalid_input");
    expect(pastDue.message).toContain("after now");

    // Still missed after all three refusals — nothing half-happened.
    const [row] = await withCompany(
      fx.companyId,
      (tx) => tx.select({ status: bidPackage.status }).from(bidPackage).where(eq(bidPackage.id, bidPackageId)),
      fx.testDb.db,
    );
    expect(row!.status).toBe("missed");

    // And a package that was never swept cannot be "reopened".
    const liveId = await pricedPackage("Never missed", new Date("2027-01-01T14:00:00.000Z"));
    const notMissed = await refusal(() =>
      reopenMissedBidPackage(fx.owner, { bidPackageId: liveId, dueAt: future, reason: "x" }, fx.testDb.db, { now }),
    );
    expect(notMissed.code).toBe("wrong_status");
  });
});
