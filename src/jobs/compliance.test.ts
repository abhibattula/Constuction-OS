/**
 * T091 — the 60/30/7-day expiry thresholds, and the property that makes them
 * usable: A RE-RUN DOES NOT RE-NOTIFY FOR THE SAME THRESHOLD.
 *
 * On real Postgres (pglite, zero env vars), because the idempotence is a
 * unique index and a mocked database cannot enforce one. That is the whole
 * point of the design: `compliance_document_notice_document_threshold_unique`
 * is what makes a second run silent, not a flag this job remembers to read,
 * so a test against a mock would be testing the flag it was written to
 * replace.
 *
 * The clock is injected everywhere. Not one case here sleeps, and every
 * boundary is driven from BOTH sides — the day a document enters a threshold
 * and the day before it — because a threshold asserted only from the inside
 * is a threshold that would still pass if it fired a week early.
 */
import { and, eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { complianceDocument, complianceDocumentNotice, COMPLIANCE_EXPIRY_THRESHOLD_DAYS } from "@/db/schema/compliance";
import { notification } from "@/db/schema/notification";
import { appUser } from "@/db/schema/user";
import { withCompany } from "@/db/tenancy";
import { createBiddingFixture, type BiddingFixture } from "@/test/bidding-fixtures";
import { applicableThreshold, runNotifyExpiringComplianceDocuments } from "./compliance";

/** A Postgres constraint name arrives on the CAUSE of drizzle's "Failed query" wrapper, never in its message. */
function errorChain(error: unknown): string {
  const parts: string[] = [];
  let current: unknown = error;
  while (current instanceof Error) {
    parts.push(current.message);
    current = current.cause;
  }
  return parts.join(" | ");
}

let fx: BiddingFixture;

beforeAll(async () => {
  fx = await createBiddingFixture("expiry-job");
});

afterAll(async () => {
  await fx.close();
});

beforeEach(async () => {
  await withCompany(
    fx.companyId,
    async (tx) => {
      await tx.delete(complianceDocumentNotice);
      await tx.delete(notification);
      await tx.delete(complianceDocument);
    },
    fx.testDb.db,
  );
});

/**
 * An instant, so every case reads as a date rather than as an offset from an
 * unstated today.
 *
 * 13:20 UTC IS THE CRON'S OWN HOUR (`20 13 * * *`), and it is the hour on
 * purpose. `complianceDay` judges the day ten hours behind UTC so that no US
 * contractor is ever refused with cover in hand — see
 * COMPLIANCE_DAY_OFFSET_HOURS — which means an instant before 10:00 UTC
 * belongs to the previous compliance day. A fixture that ran the sweep at
 * 09:00 would be asking about yesterday, and would say so nowhere.
 */
const at = (day: string): (() => Date) => () => new Date(`${day}T13:20:00.000Z`);

/** The instant `at(day)` produces — what a run that CLAIMED a pair stamped its notice row with. */
const instantOf = (day: string): Date => at(day)();

/** A live document expiring on `expiresOn`. Raw row: a fixture built by calling the code under test cannot fail on that code being wrong. */
async function fileDocument(expiresOn: string | null, label = "General liability 2026-27"): Promise<string> {
  return withCompany(
    fx.companyId,
    async (tx) => {
      const [row] = await tx
        .insert(complianceDocument)
        .values({
          companyId: fx.companyId,
          kind: "insurance_certificate",
          label,
          expiresOn,
          createdBy: fx.ownerId,
        })
        .returning({ id: complianceDocument.id });
      return row!.id;
    },
    fx.testDb.db,
  );
}

async function noticesFor(complianceDocumentId: string): Promise<{ thresholdDays: number; expiresOn: string }[]> {
  return withCompany(
    fx.companyId,
    (tx) =>
      tx
        .select({
          thresholdDays: complianceDocumentNotice.thresholdDays,
          expiresOn: complianceDocumentNotice.expiresOn,
        })
        .from(complianceDocumentNotice)
        .where(eq(complianceDocumentNotice.complianceDocumentId, complianceDocumentId)),
    fx.testDb.db,
  );
}

/** What the owner reads, in order — the title is where `daysRemaining` becomes a sentence. */
async function notificationTitles(): Promise<string[]> {
  const rows = await withCompany(
    fx.companyId,
    (tx) =>
      tx
        .select({ title: notification.title })
        .from(notification)
        .where(eq(notification.kind, "compliance_document_expiring")),
    fx.testDb.db,
  );
  return rows.map((row) => row.title);
}

async function notificationCount(): Promise<number> {
  const rows = await withCompany(
    fx.companyId,
    (tx) =>
      tx
        .select({ id: notification.id })
        .from(notification)
        .where(eq(notification.kind, "compliance_document_expiring")),
    fx.testDb.db,
  );
  return rows.length;
}

describe("T091 / FR-032 — the applicable threshold is the narrowest window a document has entered", () => {
  it("is derived from the three thresholds, and reports the narrowest one entered", () => {
    expect(COMPLIANCE_EXPIRY_THRESHOLD_DAYS).toEqual([60, 30, 7]);
    expect(applicableThreshold(61)).toBeNull();
    expect(applicableThreshold(60)).toBe(60);
    expect(applicableThreshold(31)).toBe(60);
    expect(applicableThreshold(30)).toBe(30);
    expect(applicableThreshold(8)).toBe(30);
    expect(applicableThreshold(7)).toBe(7);
    expect(applicableThreshold(0)).toBe(7);
  });

  it("warns at 60 on the day the window opens, and NOT the day before", async () => {
    const id = await fileDocument("2026-10-31");

    // 61 days out: outside every window.
    await runNotifyExpiringComplianceDocuments(fx.testDb.db, at("2026-08-31"));
    expect(await noticesFor(id)).toEqual([]);
    expect(await notificationCount()).toBe(0);

    // 60 days out: the window opens.
    const result = await runNotifyExpiringComplianceDocuments(fx.testDb.db, at("2026-09-01"));
    expect(result.notices).toEqual([
      expect.objectContaining({ complianceDocumentId: id, thresholdDays: 60, daysRemaining: 60 }),
    ]);
    expect(await noticesFor(id)).toEqual([{ thresholdDays: 60, expiresOn: "2026-10-31" }]);
  });

  it("measures the window to the DAY from inside a month, not to the month", async () => {
    // 2026-12-14 is 60 days after 2026-10-15 and 61 days after 2026-10-14 --
    // both inside the same month, so a day helper that truncated to `YYYY-MM`
    // would give the two the same answer.
    const id = await fileDocument("2026-12-14");

    await runNotifyExpiringComplianceDocuments(fx.testDb.db, at("2026-10-14"));
    expect(await noticesFor(id)).toEqual([]);

    const result = await runNotifyExpiringComplianceDocuments(fx.testDb.db, at("2026-10-15"));
    expect(result.notices.map((notice) => notice.daysRemaining)).toEqual([60]);
  });

  it("warns again at 30 and again at 7, and at nothing in between", async () => {
    const id = await fileDocument("2026-10-31");

    await runNotifyExpiringComplianceDocuments(fx.testDb.db, at("2026-09-01")); // 60
    await runNotifyExpiringComplianceDocuments(fx.testDb.db, at("2026-09-15")); // 46 — still the 60 window
    await runNotifyExpiringComplianceDocuments(fx.testDb.db, at("2026-10-02")); // 29 — the 30 window
    await runNotifyExpiringComplianceDocuments(fx.testDb.db, at("2026-10-20")); // 11 — still the 30 window
    await runNotifyExpiringComplianceDocuments(fx.testDb.db, at("2026-10-25")); // 6 — the 7 window

    const notices = (await noticesFor(id)).map((notice) => notice.thresholdDays).sort((a, b) => b - a);
    expect(notices).toEqual([60, 30, 7]);
    // Three notices, three notifications: one owner/office seat on this
    // fixture, told once per threshold and never for the days in between.
    expect(await notificationCount()).toBe(3);
  });

  it("warns ONCE when a missed run means a document crosses several thresholds unseen — the thresholds are urgency, not a backlog of announcements owed", async () => {
    const id = await fileDocument("2026-10-31");

    // The cron was down all of September and October. First sight: 5 days out.
    const result = await runNotifyExpiringComplianceDocuments(fx.testDb.db, at("2026-10-26"));

    expect(result.notices.map((notice) => notice.thresholdDays)).toEqual([7]);
    expect((await noticesFor(id)).map((notice) => notice.thresholdDays)).toEqual([7]);
    expect(await notificationCount()).toBe(1);
  });
});

describe("T091 — a re-run does not re-notify for the same threshold", () => {
  it("is silent on the second run of the same day, and on the tenth", async () => {
    const id = await fileDocument("2026-10-31");

    const first = await runNotifyExpiringComplianceDocuments(fx.testDb.db, at("2026-09-01"));
    expect(first.notices).toHaveLength(1);
    expect(first.skipped).toEqual([]);
    expect(first.failed).toEqual([]);
    expect(await notificationCount()).toBe(1);

    for (let run = 0; run < 9; run += 1) {
      const again = await runNotifyExpiringComplianceDocuments(fx.testDb.db, at("2026-09-01"));
      expect(again.notices).toEqual([]);
      // ...and it says it SAW the pair, skipped it, and READ BACK THE INSTANT
      // THE OWNING RUN STAMPED. Without the first half, an insert that threw
      // and was swallowed reads identically; without the second, a mutation
      // that removes the on-conflict clause and pushes the caught error onto
      // `skipped` reads identically too — and that one survived this file
      // once. A transaction whose insert threw cannot read anything at all.
      expect(again.skipped).toEqual([
        { complianceDocumentId: id, thresholdDays: 60, notifiedAt: instantOf("2026-09-01") },
      ]);
      // NOTHING ERRORED, said out loud. `skipped` is a field the sweep
      // computes about itself; this is the arm that says the catch below it
      // never ran.
      expect(again.failed).toEqual([]);
    }

    expect(await noticesFor(id)).toHaveLength(1);
    expect(await notificationCount()).toBe(1);
  });

  it("is silent on every LATER day inside the same threshold, which is the case a per-day dedupe would get wrong", async () => {
    const id = await fileDocument("2026-10-31");

    await runNotifyExpiringComplianceDocuments(fx.testDb.db, at("2026-09-01")); // 60 days out exactly
    // 2026-09-30 is 31 days out: the LAST day inside the 60 window. Every one
    // of these runs must be silent, and it is the boundary at the end of the
    // list that makes the case worth writing.
    for (const day of ["2026-09-02", "2026-09-10", "2026-09-20", "2026-09-30"]) {
      const result = await runNotifyExpiringComplianceDocuments(fx.testDb.db, at(day));
      expect(result.notices, `${day} re-notified inside the 60-day window`).toEqual([]);
      expect(result.skipped, `${day} did not recognise the pair it was skipping`).toEqual([
        { complianceDocumentId: id, thresholdDays: 60, notifiedAt: instantOf("2026-09-01") },
      ]);
      expect(result.failed, `${day} errored on a pair it should have skipped`).toEqual([]);
    }
    expect(await noticesFor(id)).toEqual([{ thresholdDays: 60, expiresOn: "2026-10-31" }]);
    expect(await notificationCount()).toBe(1);

    // ...and the very next day is 30 days out, which IS a new threshold. The
    // silence above is about the threshold, not about the document.
    const crossed = await runNotifyExpiringComplianceDocuments(fx.testDb.db, at("2026-10-01"));
    expect(crossed.notices.map((notice) => notice.thresholdDays)).toEqual([30]);
    expect(await notificationCount()).toBe(2);
  });

  /**
   * THE DEDUPE IS THE INDEX, NOT THE SWEEP — driven directly.
   *
   * Every case above would also pass against a sweep that remembered a flag.
   * This one would not: it writes the notice row by hand, exactly as a
   * concurrent delivery of the same cron would have, and then runs the sweep.
   * A flag-based dedupe reads its flag, finds it unset, and notifies twice.
   */
  it("sends nothing when another run has already claimed this (document, threshold) pair", async () => {
    const id = await fileDocument("2026-10-31");

    const claimedAt = new Date("2026-09-01T13:19:00.000Z");
    await withCompany(
      fx.companyId,
      (tx) =>
        tx.insert(complianceDocumentNotice).values({
          companyId: fx.companyId,
          complianceDocumentId: id,
          thresholdDays: 60,
          expiresOn: "2026-10-31",
          notifiedAt: claimedAt,
        }),
      fx.testDb.db,
    );

    const result = await runNotifyExpiringComplianceDocuments(fx.testDb.db, at("2026-09-01"));

    expect(result.notices).toEqual([]);
    // The pair was recognised as already claimed rather than errored past —
    // and the instant it reports is the hand-written row's own, read back
    // inside the transaction the conflicting insert left healthy.
    expect(result.skipped).toEqual([
      { complianceDocumentId: id, thresholdDays: 60, notifiedAt: claimedAt },
    ]);
    expect(result.failed).toEqual([]);
    expect(await noticesFor(id)).toHaveLength(1);
    expect(await notificationCount()).toBe(0);
  });

  it("refuses a threshold that is not one of the three, at the database", async () => {
    const id = await fileDocument("2026-10-31");

    let thrown: unknown;
    try {
      await withCompany(
        fx.companyId,
        (tx) =>
          tx.insert(complianceDocumentNotice).values({
            companyId: fx.companyId,
            complianceDocumentId: id,
            thresholdDays: 45,
            expiresOn: "2026-10-31",
          }),
        fx.testDb.db,
      );
    } catch (error) {
      thrown = error;
    }

    // Named by the CONSTRAINT, not by drizzle's wrapper: the wrapper's message
    // is the failed SQL and would match a rejection for any reason at all.
    expect(errorChain(thrown)).toMatch(/compliance_document_notice_threshold_check/);
  });
});

describe("T091 — what the sweep leaves alone", () => {
  it("says nothing about a document with no expiry date at all — a W-9 does not lapse", async () => {
    const id = await fileDocument(null, "W-9 on file");
    await runNotifyExpiringComplianceDocuments(fx.testDb.db, at("2026-09-01"));
    expect(await noticesFor(id)).toEqual([]);
  });

  it("says nothing about a document that has ALREADY lapsed — that is the assembly warning's job and the submit gate's, not a daily nag", async () => {
    const id = await fileDocument("2026-08-31");
    const result = await runNotifyExpiringComplianceDocuments(fx.testDb.db, at("2026-09-01"));
    expect(result.notices).toEqual([]);
    expect(await noticesFor(id)).toEqual([]);
  });

  it("warns on the LAST day a document is in force, because it is in force on its expiry date", async () => {
    const id = await fileDocument("2026-09-01");
    const result = await runNotifyExpiringComplianceDocuments(fx.testDb.db, at("2026-09-01"));
    expect(result.notices).toEqual([
      expect.objectContaining({ complianceDocumentId: id, thresholdDays: 7, daysRemaining: 0 }),
    ]);
  });

  it("says nothing about a SUPERSEDED document — telling a contractor to renew what they already renewed", async () => {
    const oldId = await fileDocument("2026-10-31", "General liability 2025-26");
    const newId = await fileDocument("2027-10-31", "General liability 2026-27");
    await withCompany(
      fx.companyId,
      (tx) =>
        tx
          .update(complianceDocument)
          .set({ supersededBy: newId, supersededAt: new Date("2026-08-20T00:00:00.000Z") })
          .where(eq(complianceDocument.id, oldId)),
      fx.testDb.db,
    );

    const result = await runNotifyExpiringComplianceDocuments(fx.testDb.db, at("2026-09-01"));

    expect(result.notices).toEqual([]);
    expect(await noticesFor(oldId)).toEqual([]);
  });

  it("tells every owner/office seat and no estimator or sales seat — only owner/office can file the renewal (FR-029g)", async () => {
    const secondOwnerId = await withCompany(
      fx.companyId,
      async (tx) => {
        const [row] = await tx
          .insert(appUser)
          .values({
            companyId: fx.companyId,
            email: "second-owner@expiry-job.test",
            name: "Robin Owner",
            role: "owner_office",
          })
          .returning({ id: appUser.id });
        return row!.id;
      },
      fx.testDb.db,
    );

    await fileDocument("2026-10-31");
    const result = await runNotifyExpiringComplianceDocuments(fx.testDb.db, at("2026-09-01"));
    expect(result.notices[0]?.notifiedUserCount).toBe(2);

    const recipients = await withCompany(
      fx.companyId,
      (tx) =>
        tx
          .select({ userId: notification.userId })
          .from(notification)
          .where(eq(notification.kind, "compliance_document_expiring")),
      fx.testDb.db,
    );
    expect(recipients.map((row) => row.userId).sort()).toEqual([fx.ownerId, secondOwnerId].sort());
    expect(recipients.map((row) => row.userId)).not.toContain(fx.estimatorId);
    expect(recipients.map((row) => row.userId)).not.toContain(fx.salesId);
  });

  /**
   * THE SENTENCE THE CONTRACTOR ACTUALLY READS.
   *
   * `daysRemaining` is asserted all over this file on the structure the sweep
   * RETURNS, and until this case nothing read the notification itself — so
   * `expires in ${daysRemaining + 1} days` in the title passed 28 green
   * tests. The number in the title is the whole content of the warning: "your
   * certificate expires in 7 days" is an errand, "in 6 days" is a different
   * errand, and the plural is what makes "1 day" read as English.
   */
  it("puts the right number of days, and the right plural, in the words that reach the owner", async () => {
    await fileDocument("2026-10-31", "General liability 2025-26");
    await runNotifyExpiringComplianceDocuments(fx.testDb.db, at("2026-10-25"));
    // Deduplicated: this fixture has picked up a second owner/office seat by
    // now, and both are told the same sentence.
    expect([...new Set(await notificationTitles())]).toEqual(["certificate of insurance expires in 6 days"]);

    // ...and the day before it lapses, in the singular.
    await withCompany(fx.companyId, (tx) => tx.delete(notification), fx.testDb.db);
    await fileDocument("2026-10-26", "Auto liability 2025-26");
    await runNotifyExpiringComplianceDocuments(fx.testDb.db, at("2026-10-25"));
    expect([...new Set(await notificationTitles())]).toEqual(["certificate of insurance expires in 1 day"]);
  });

  it("carries the expiry date it warned about onto the notice row, so the record says what the warning said", async () => {
    const id = await fileDocument("2026-10-31");
    await runNotifyExpiringComplianceDocuments(fx.testDb.db, at("2026-09-01"));

    const [notice] = await withCompany(
      fx.companyId,
      (tx) =>
        tx
          .select()
          .from(complianceDocumentNotice)
          .where(
            and(
              eq(complianceDocumentNotice.complianceDocumentId, id),
              eq(complianceDocumentNotice.thresholdDays, 60),
            ),
          ),
      fx.testDb.db,
    );
    expect(notice?.expiresOn).toBe("2026-10-31");
    expect(notice?.notifiedAt).toEqual(instantOf("2026-09-01"));
  });
});
