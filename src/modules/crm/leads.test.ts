/**
 * CRM lead domain module (T058/T059/T062), on real Postgres (pglite, zero
 * env vars): createLead (always-fresh customer/property, never silent
 * merge), the form rate limiter, auto-advance (forward-only, terminal-safe),
 * manual stage moves (either direction), and FR-021 visibility scoping.
 */
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { company } from "@/db/schema/company";
import { customer } from "@/db/schema/customer";
import { lead } from "@/db/schema/lead";
import { appUser } from "@/db/schema/user";
import { withCompany, withoutTenant } from "@/db";
import type { Session } from "@/lib/auth";
import { createTestDb, type TestDb } from "@/test/db";
import { recordPhoneOptOut } from "./optout";
import { assertFormNotRateLimited, autoAdvanceLeadStage, createLead, getLeadDetail, LeadDomainError, listLeads, listLeadsBoard, recordVerbalConsent, updateLeadStage } from "./leads";

let testDb: TestDb;

beforeAll(async () => {
  testDb = await createTestDb();
});

afterAll(async () => {
  await testDb.close();
});

async function makeCompany(): Promise<string> {
  return withoutTenant(async (tx) => {
    const [row] = await tx
      .insert(company)
      .values({ name: "Leads Test Co", slug: `leads-test-${Math.random().toString(36).slice(2)}` })
      .returning({ id: company.id });
    return row!.id;
  }, testDb.db);
}

async function makeUser(
  companyId: string,
  role: "owner_office" | "sales" | "estimator" = "sales",
): Promise<string> {
  return withCompany(
    companyId,
    async (tx) => {
      const [row] = await tx
        .insert(appUser)
        .values({ companyId, email: `${role}-${Math.random().toString(36).slice(2)}@test.local`, name: "Test User", role })
        .returning({ id: appUser.id });
      return row!.id;
    },
    testDb.db,
  );
}

const VALID_PROPERTY = { addressLine1: "1 Main St", city: "Austin", state: "TX", zip: "78701" };

describe("createLead", () => {
  it("creates a fresh customer + property + lead(stage=new), audited, even when a matching customer already exists (never silent-merge)", async () => {
    const companyId = await makeCompany();
    const first = await createLead(
      companyId,
      { source: "web_form", customer: { primaryName: "Robert Carter", phone: "+15125550142", smsConsentBasis: "web_form" }, property: VALID_PROPERTY },
      {},
      testDb.db,
    );
    const second = await createLead(
      companyId,
      { source: "web_form", customer: { primaryName: "Bob Carter", phone: "+15125550142", smsConsentBasis: "web_form" }, property: VALID_PROPERTY },
      {},
      testDb.db,
    );

    expect(second.customerId).not.toBe(first.customerId);
    expect(second.propertyId).not.toBe(first.propertyId);
    expect(second.leadId).not.toBe(first.leadId);

    const [leadRow] = await withCompany(companyId, (tx) => tx.select().from(lead).where(eq(lead.id, second.leadId)), testDb.db);
    expect(leadRow?.stage).toBe("new");
    expect(leadRow?.dedupeSuspected).toBe(false); // dedupe flagging is the PIPELINE job's job, not createLead's

    const [customerRow] = await withCompany(companyId, (tx) => tx.select().from(customer).where(eq(customer.id, second.customerId)), testDb.db);
    expect(customerRow?.dedupeFingerprint).toBe("phone:5125550142");
  });

  it("records the manual verbal-consent basis only when explicitly provided, else none", async () => {
    const companyId = await makeCompany();
    const verbal = await createLead(companyId, { source: "manual", customer: { primaryName: "Verbal Consent", smsConsentBasis: "verbal" }, property: VALID_PROPERTY }, {}, testDb.db);
    const none = await createLead(companyId, { source: "manual", customer: { primaryName: "No Consent", smsConsentBasis: "none" }, property: VALID_PROPERTY }, {}, testDb.db);

    const [verbalCustomer] = await withCompany(companyId, (tx) => tx.select({ basis: customer.smsConsentBasis }).from(customer).where(eq(customer.id, verbal.customerId)), testDb.db);
    const [noneCustomer] = await withCompany(companyId, (tx) => tx.select({ basis: customer.smsConsentBasis }).from(customer).where(eq(customer.id, none.customerId)), testDb.db);
    expect(verbalCustomer?.basis).toBe("verbal");
    expect(noneCustomer?.basis).toBe("none");
  });
});

describe("assertFormNotRateLimited", () => {
  it("allows submissions under the cap and blocks once the per-IP hourly cap is reached", async () => {
    const companyId = await makeCompany();
    const ip = "203.0.113.9";
    for (let i = 0; i < 5; i++) {
      await assertFormNotRateLimited(companyId, ip, {}, testDb.db);
      await createLead(companyId, { source: "web_form", customer: { primaryName: `Lead ${i}`, smsConsentBasis: "none" }, property: VALID_PROPERTY }, { clientIp: ip }, testDb.db);
    }
    await expect(assertFormNotRateLimited(companyId, ip, {}, testDb.db)).rejects.toMatchObject({ code: "rate_limited" });
  });

  it("caps per-CONTACT submissions even when the IP rotates (polish audit M4)", async () => {
    const companyId = await makeCompany();
    const fingerprint = "phone:5125550777";
    for (let i = 0; i < 5; i++) {
      await createLead(
        companyId,
        { source: "web_form", customer: { primaryName: `Rotating ${i}`, phone: "+15125550777", smsConsentBasis: "web_form" }, property: VALID_PROPERTY },
        { clientIp: `198.51.100.${i}` }, // a fresh IP every time
        testDb.db,
      );
    }
    // A sixth submission from yet another IP, same contact -> blocked.
    await expect(assertFormNotRateLimited(companyId, "198.51.100.99", { contactFingerprint: fingerprint }, testDb.db)).rejects.toMatchObject({ code: "rate_limited" });
    // A different contact from that IP is fine.
    await expect(assertFormNotRateLimited(companyId, "198.51.100.99", { contactFingerprint: "phone:5125550778" }, testDb.db)).resolves.toBeUndefined();
  });

  it("does not rate-limit a different IP", async () => {
    const companyId = await makeCompany();
    for (let i = 0; i < 5; i++) {
      await createLead(companyId, { source: "web_form", customer: { primaryName: `Lead ${i}`, smsConsentBasis: "none" }, property: VALID_PROPERTY }, { clientIp: "203.0.113.1" }, testDb.db);
    }
    await expect(assertFormNotRateLimited(companyId, "203.0.113.2", {}, testDb.db)).resolves.toBeUndefined();
  });
});

describe("autoAdvanceLeadStage", () => {
  async function makeLead(companyId: string, stage: (typeof lead.$inferSelect)["stage"] = "new") {
    const result = await createLead(companyId, { source: "manual", customer: { primaryName: "Auto Advance", smsConsentBasis: "none" }, property: VALID_PROPERTY }, {}, testDb.db);
    if (stage !== "new") {
      await withCompany(companyId, (tx) => tx.update(lead).set({ stage }).where(eq(lead.id, result.leadId)), testDb.db);
    }
    return result.leadId;
  }

  it("advances forward and writes an audit row", async () => {
    const companyId = await makeCompany();
    const leadId = await makeLead(companyId, "contacted");
    const advanced = await withCompany(companyId, (tx) => autoAdvanceLeadStage(tx, companyId, leadId, "proposal_sent"), testDb.db);
    expect(advanced).toBe(true);
    const [row] = await withCompany(companyId, (tx) => tx.select({ stage: lead.stage }).from(lead).where(eq(lead.id, leadId)), testDb.db);
    expect(row?.stage).toBe("proposal_sent");
  });

  it("never regresses a lead that is already further along", async () => {
    const companyId = await makeCompany();
    const leadId = await makeLead(companyId, "negotiation");
    const advanced = await withCompany(companyId, (tx) => autoAdvanceLeadStage(tx, companyId, leadId, "proposal_sent"), testDb.db);
    expect(advanced).toBe(false);
    const [row] = await withCompany(companyId, (tx) => tx.select({ stage: lead.stage }).from(lead).where(eq(lead.id, leadId)), testDb.db);
    expect(row?.stage).toBe("negotiation");
  });

  it("never touches a terminal (won/lost) lead", async () => {
    const companyId = await makeCompany();
    const wonLeadId = await makeLead(companyId, "won");
    const lostLeadId = await makeLead(companyId, "lost");
    expect(await withCompany(companyId, (tx) => autoAdvanceLeadStage(tx, companyId, wonLeadId, "negotiation"), testDb.db)).toBe(false);
    expect(await withCompany(companyId, (tx) => autoAdvanceLeadStage(tx, companyId, lostLeadId, "negotiation"), testDb.db)).toBe(false);
  });
});

describe("updateLeadStage (manual)", () => {
  it("allows moving backward, unlike auto-advance", async () => {
    const companyId = await makeCompany();
    const ownerId = await makeUser(companyId, "owner_office");
    const result = await createLead(companyId, { source: "manual", customer: { primaryName: "Manual Move", smsConsentBasis: "none" }, property: VALID_PROPERTY }, {}, testDb.db);
    await withCompany(companyId, (tx) => tx.update(lead).set({ stage: "negotiation" }).where(eq(lead.id, result.leadId)), testDb.db);

    const session: Session = { userId: ownerId, companyId, role: "owner_office" };
    await updateLeadStage(session, result.leadId, "contacted", null, testDb.db);

    const [row] = await withCompany(companyId, (tx) => tx.select({ stage: lead.stage }).from(lead).where(eq(lead.id, result.leadId)), testDb.db);
    expect(row?.stage).toBe("contacted");
  });

  it("records lostReason only when moving to lost", async () => {
    const companyId = await makeCompany();
    const ownerId = await makeUser(companyId, "owner_office");
    const result = await createLead(companyId, { source: "manual", customer: { primaryName: "Lost Lead", smsConsentBasis: "none" }, property: VALID_PROPERTY }, {}, testDb.db);
    const session: Session = { userId: ownerId, companyId, role: "owner_office" };
    await updateLeadStage(session, result.leadId, "lost", "Went with a competitor", testDb.db);

    const [row] = await withCompany(companyId, (tx) => tx.select({ stage: lead.stage, lostReason: lead.lostReason }).from(lead).where(eq(lead.id, result.leadId)), testDb.db);
    expect(row).toEqual({ stage: "lost", lostReason: "Went with a competitor" });
  });

  it("throws LeadDomainError(not_found) for a lead outside a sales session's assignment scope", async () => {
    const companyId = await makeCompany();
    const salesId = await makeUser(companyId, "sales");
    const otherSalesId = await makeUser(companyId, "sales");
    const result = await createLead(companyId, { source: "manual", customer: { primaryName: "Unassigned", smsConsentBasis: "none" }, property: VALID_PROPERTY }, {}, testDb.db);
    await withCompany(companyId, (tx) => tx.update(lead).set({ assignedUserId: otherSalesId }).where(eq(lead.id, result.leadId)), testDb.db);

    const session: Session = { userId: salesId, companyId, role: "sales" };
    await expect(updateLeadStage(session, result.leadId, "contacted", null, testDb.db)).rejects.toThrow(LeadDomainError);
  });
});

describe("listLeads / getLeadDetail (FR-021 scoping)", () => {
  it("owner sees every lead; sales sees only assigned leads", async () => {
    const companyId = await makeCompany();
    const salesId = await makeUser(companyId, "sales");
    const otherSalesId = await makeUser(companyId, "sales");

    const mine = await createLead(companyId, { source: "manual", customer: { primaryName: "Mine", smsConsentBasis: "none" }, property: VALID_PROPERTY }, {}, testDb.db);
    await withCompany(companyId, (tx) => tx.update(lead).set({ assignedUserId: salesId }).where(eq(lead.id, mine.leadId)), testDb.db);

    const theirs = await createLead(companyId, { source: "manual", customer: { primaryName: "Theirs", smsConsentBasis: "none" }, property: VALID_PROPERTY }, {}, testDb.db);
    await withCompany(companyId, (tx) => tx.update(lead).set({ assignedUserId: otherSalesId }).where(eq(lead.id, theirs.leadId)), testDb.db);

    const ownerSession: Session = { userId: "owner", companyId, role: "owner_office" };
    const salesSession: Session = { userId: salesId, companyId, role: "sales" };

    const ownerList = await listLeads(ownerSession, testDb.db);
    expect(ownerList.map((l) => l.id).sort()).toEqual([mine.leadId, theirs.leadId].sort());

    const salesList = await listLeads(salesSession, testDb.db);
    expect(salesList.map((l) => l.id)).toEqual([mine.leadId]);

    expect(await getLeadDetail(salesSession, theirs.leadId, testDb.db)).toBeNull();
    expect(await getLeadDetail(salesSession, mine.leadId, testDb.db)).not.toBeNull();
  });

  it("IMPORTANT 6 (code review fix round 1): a sales rep who CREATED a lead keeps access after it is assigned to a DIFFERENT colleague", async () => {
    const companyId = await makeCompany();
    const creatorId = await makeUser(companyId, "sales");
    const colleagueId = await makeUser(companyId, "sales");
    const unrelatedId = await makeUser(companyId, "sales");

    const created = await createLead(
      companyId,
      { source: "manual", customer: { primaryName: "Created By Rep", smsConsentBasis: "none" }, property: VALID_PROPERTY },
      { actorUserId: creatorId },
      testDb.db,
    );
    const [row] = await withCompany(companyId, (tx) => tx.select({ createdBy: lead.createdBy }).from(lead).where(eq(lead.id, created.leadId)), testDb.db);
    expect(row?.createdBy).toBe(creatorId);

    // Round-robin (or a manual reassignment) hands it to a DIFFERENT rep.
    await withCompany(companyId, (tx) => tx.update(lead).set({ assignedUserId: colleagueId }).where(eq(lead.id, created.leadId)), testDb.db);

    const creatorSession: Session = { userId: creatorId, companyId, role: "sales" };
    const colleagueSession: Session = { userId: colleagueId, companyId, role: "sales" };
    const unrelatedSession: Session = { userId: unrelatedId, companyId, role: "sales" };

    expect(await getLeadDetail(creatorSession, created.leadId, testDb.db)).not.toBeNull();
    expect(await getLeadDetail(colleagueSession, created.leadId, testDb.db)).not.toBeNull();
    expect(await getLeadDetail(unrelatedSession, created.leadId, testDb.db)).toBeNull();

    const creatorList = await listLeads(creatorSession, testDb.db);
    expect(creatorList.map((l) => l.id)).toContain(created.leadId);
    const unrelatedList = await listLeads(unrelatedSession, testDb.db);
    expect(unrelatedList.map((l) => l.id)).not.toContain(created.leadId);
  });

  it("a system-created lead (public form / inbound SMS, no actorUserId) has createdBy null and is visible only via assignment", async () => {
    const companyId = await makeCompany();
    const salesId = await makeUser(companyId, "sales");
    const created = await createLead(companyId, { source: "web_form", customer: { primaryName: "System Created", smsConsentBasis: "none" }, property: VALID_PROPERTY }, {}, testDb.db);

    const [row] = await withCompany(companyId, (tx) => tx.select({ createdBy: lead.createdBy }).from(lead).where(eq(lead.id, created.leadId)), testDb.db);
    expect(row?.createdBy).toBeNull();

    const session: Session = { userId: salesId, companyId, role: "sales" };
    expect(await getLeadDetail(session, created.leadId, testDb.db)).toBeNull(); // not assigned, no creator match

    await withCompany(companyId, (tx) => tx.update(lead).set({ assignedUserId: salesId }).where(eq(lead.id, created.leadId)), testDb.db);
    expect(await getLeadDetail(session, created.leadId, testDb.db)).not.toBeNull();
  });
});

describe("recordVerbalConsent (IMPORTANT 8, code review fix round 1)", () => {
  it("requires the attestation to be explicitly true, records verbal consent, and audits it", async () => {
    const companyId = await makeCompany();
    const ownerId = await makeUser(companyId, "owner_office");
    const created = await createLead(companyId, { source: "sms", customer: { primaryName: "SMS Origin", phone: "+15125550142", smsConsentBasis: "none" }, property: VALID_PROPERTY }, {}, testDb.db);

    const session: Session = { userId: ownerId, companyId, role: "owner_office" };
    await expect(recordVerbalConsent(session, created.leadId, false, testDb.db)).rejects.toMatchObject({ code: "invalid" });

    await recordVerbalConsent(session, created.leadId, true, testDb.db);

    const [row] = await withCompany(companyId, (tx) => tx.select({ basis: customer.smsConsentBasis }).from(customer).where(eq(customer.id, created.customerId)), testDb.db);
    expect(row?.basis).toBe("verbal");
  });

  it("refuses to record consent over an existing opt-out", async () => {
    const companyId = await makeCompany();
    const ownerId = await makeUser(companyId, "owner_office");
    const created = await createLead(companyId, { source: "sms", customer: { primaryName: "Opted Out", phone: "+15125550142", smsConsentBasis: "none" }, property: VALID_PROPERTY }, {}, testDb.db);
    await withCompany(companyId, (tx) => tx.update(customer).set({ smsOptOut: true }).where(eq(customer.id, created.customerId)), testDb.db);

    const session: Session = { userId: ownerId, companyId, role: "owner_office" };
    await expect(recordVerbalConsent(session, created.leadId, true, testDb.db)).rejects.toMatchObject({ code: "invalid" });
  });

  /**
   * The check above reads `customer.sms_opt_out`, which is a MIRROR of
   * `sms_opt_out_registry` and can be missing: `createLead` never reuses a
   * customer row, and rows written by paths that predate the registry check
   * carry `sms_opt_out = false` regardless of what the number did. Nothing
   * was ever actually TEXTED over that gap — `queueOutboundMessageTx`
   * re-checks the registry at send time — but the ATTESTATION could still be
   * written, producing an audit row saying a human swore an opted-out number
   * consented. That row is what a TCPA complaint gets answered with.
   */
  it("refuses to record consent over a registry opt-out the customer row does not mirror", async () => {
    const companyId = await makeCompany();
    const ownerId = await makeUser(companyId, "owner_office");
    const created = await createLead(companyId, { source: "sms", customer: { primaryName: "Registry Opt Out", phone: "+15125550142", smsConsentBasis: "none" }, property: VALID_PROPERTY }, {}, testDb.db);

    // Register the opt-out, then clear the per-row mirror so ONLY the durable
    // registry knows — the exact shape a customer row created by another path
    // would have.
    await withCompany(companyId, (tx) => recordPhoneOptOut(tx, companyId, "5125550142", "stop"), testDb.db);
    await withCompany(companyId, (tx) => tx.update(customer).set({ smsOptOut: false }).where(eq(customer.id, created.customerId)), testDb.db);

    const session: Session = { userId: ownerId, companyId, role: "owner_office" };
    await expect(recordVerbalConsent(session, created.leadId, true, testDb.db)).rejects.toMatchObject({ code: "invalid" });

    const [row] = await withCompany(companyId, (tx) => tx.select({ basis: customer.smsConsentBasis }).from(customer).where(eq(customer.id, created.customerId)), testDb.db);
    expect(row?.basis).toBe("none");
  });

  it("refuses to record consent against a phone number it cannot check against the registry", async () => {
    const companyId = await makeCompany();
    const ownerId = await makeUser(companyId, "owner_office");
    const created = await createLead(companyId, { source: "manual", customer: { primaryName: "Fine Number", phone: "+15125550143", smsConsentBasis: "none" }, property: VALID_PROPERTY }, {}, testDb.db);
    // Written straight onto the row, the way an import can: seven characters,
    // five digits, normalizes to null.
    await withCompany(companyId, (tx) => tx.update(customer).set({ phone: "12-34-5" }).where(eq(customer.id, created.customerId)), testDb.db);

    const session: Session = { userId: ownerId, companyId, role: "owner_office" };
    await expect(recordVerbalConsent(session, created.leadId, true, testDb.db)).rejects.toMatchObject({ code: "invalid" });
  });
});

/**
 * `min(7)` counts CHARACTERS. `"12-34-5"` is seven of them and five digits:
 * it passed every intake validator, normalized to `null`, and both the
 * creation gate here and the send gate in src/jobs/sms.ts skipped their
 * `sms_opt_out_registry` lookup entirely for it — treating "cannot check"
 * as "is not opted out."
 */
describe("createLead — a phone number that cannot be checked against the opt-out registry", () => {
  it("refuses a number with fewer than seven digits, however many characters it has", async () => {
    const companyId = await makeCompany();

    await expect(
      createLead(companyId, { source: "web_form", customer: { primaryName: "Digit Poor", phone: "12-34-5", smsConsentBasis: "web_form" }, property: VALID_PROPERTY }, {}, testDb.db),
    ).rejects.toThrow();
  });

  it("still accepts a normally-punctuated number", async () => {
    const companyId = await makeCompany();

    const created = await createLead(companyId, { source: "web_form", customer: { primaryName: "Digit Rich", phone: "(512) 555-0142", smsConsentBasis: "web_form" }, property: VALID_PROPERTY }, {}, testDb.db);

    expect(created.leadId).toBeTruthy();
  });

  it("mirrors a registry opt-out onto the new row, which is what the un-normalizable case was skipping", async () => {
    const companyId = await makeCompany();
    await withCompany(companyId, (tx) => recordPhoneOptOut(tx, companyId, "5125550199", "stop"), testDb.db);

    const created = await createLead(companyId, { source: "web_form", customer: { primaryName: "Already Stopped", phone: "(512) 555-0199", smsConsentBasis: "web_form" }, property: VALID_PROPERTY }, {}, testDb.db);

    const [row] = await withCompany(companyId, (tx) => tx.select({ optOut: customer.smsOptOut, basis: customer.smsConsentBasis }).from(customer).where(eq(customer.id, created.customerId)), testDb.db);
    expect(row).toEqual({ optOut: true, basis: "none" });
  });
});

describe("listLeadsBoard (polish audit C7 — stage filter + LIMIT pushed into the query)", () => {
  it("returns per-stage columns with honest totals and a hasMore flag when capped", async () => {
    const companyId = await makeCompany();
    const ownerId = await makeUser(companyId, "owner_office");
    const session: Session = { userId: ownerId, companyId, role: "owner_office" };

    for (let i = 0; i < 4; i++) {
      await createLead(
        companyId,
        { source: "manual", customer: { primaryName: `Board Lead ${i}`, phone: `+1512555100${i}`, smsConsentBasis: "none" }, property: VALID_PROPERTY },
        { actorUserId: ownerId },
        testDb.db,
      );
    }

    const columns = await listLeadsBoard(session, { new: 2 }, testDb.db);
    const newColumn = columns.find((c) => c.stage === "new")!;
    expect(newColumn.totalCount).toBe(4);
    expect(newColumn.leads).toHaveLength(2);
    expect(newColumn.hasMore).toBe(true);
    // Newest first within the column.
    expect(newColumn.leads[0]!.createdAt.getTime()).toBeGreaterThanOrEqual(newColumn.leads[1]!.createdAt.getTime());

    // Empty stages come back as empty columns, not missing entries.
    const wonColumn = columns.find((c) => c.stage === "won")!;
    expect(wonColumn).toMatchObject({ totalCount: 0, hasMore: false });
    expect(wonColumn.leads).toEqual([]);
  });

  it("applies FR-021 scoping to both rows and counts (sales sees only assigned/created leads)", async () => {
    const companyId = await makeCompany();
    const ownerId = await makeUser(companyId, "owner_office");
    const salesId = await makeUser(companyId, "sales");
    const ownerSession: Session = { userId: ownerId, companyId, role: "owner_office" };
    const salesSession: Session = { userId: salesId, companyId, role: "sales" };

    await createLead(
      companyId,
      { source: "manual", customer: { primaryName: "Owner Only", smsConsentBasis: "none" }, property: VALID_PROPERTY },
      { actorUserId: ownerId },
      testDb.db,
    );
    await createLead(
      companyId,
      { source: "manual", customer: { primaryName: "Sales Created", smsConsentBasis: "none" }, property: VALID_PROPERTY },
      { actorUserId: salesId },
      testDb.db,
    );

    const ownerNew = (await listLeadsBoard(ownerSession, {}, testDb.db)).find((c) => c.stage === "new")!;
    expect(ownerNew.totalCount).toBe(2);

    const salesNew = (await listLeadsBoard(salesSession, {}, testDb.db)).find((c) => c.stage === "new")!;
    expect(salesNew.totalCount).toBe(1);
    expect(salesNew.leads.map((l) => l.customerName)).toEqual(["Sales Created"]);
  });
});

describe("the estimator role SEES the company's leads and cannot ACT on the ones that are not theirs (G1 review, M7)", () => {
  /**
   * T068 widened `isLeadAccessible` to `seesWholeCompany` so the board and the
   * detail page would agree — without it an estimator got a board listing
   * every lead and a detail page refusing each of them. But
   * `isLeadAccessible` was also the gate inside `requireLead`, which
   * `updateLeadStage` and `recordVerbalConsent` both pass through, so the same
   * widening quietly handed an estimator the power to move any lead's stage
   * and to ATTEST VERBAL SMS CONSENT for any contact in the company.
   *
   * `recordVerbalConsent`'s own comment names the stake: "an audit row saying
   * a human swore this opted-out number consented. That is the row a TCPA
   * complaint would be answered with." TCPA/A2P 10DLC compliance is a named
   * release blocker in the constitution's legal guardrails, and
   * data-model.md section 8's capability table grants an estimator estimates
   * and bid packages and is SILENT on leads — so this was a permission
   * inherited from a predicate rather than one anybody chose.
   */
  it("reads someone else's lead, and is refused when it tries to move its stage or attest consent", async () => {
    const companyId = await makeCompany();
    const salesId = await makeUser(companyId, "sales");
    const estimatorId = await makeUser(companyId, "estimator");
    const estimator: Session = { userId: estimatorId, companyId, role: "estimator" };

    const someoneElses = await createLead(
      companyId,
      {
        source: "manual",
        customer: { primaryName: "Not The Estimator's", phone: "+15125550188", smsConsentBasis: "none" },
        property: VALID_PROPERTY,
      },
      { actorUserId: salesId },
      testDb.db,
    );

    // READ: still the whole company, which is what the board needs.
    const detail = await getLeadDetail(estimator, someoneElses.leadId, testDb.db);
    expect(detail?.id).toBe(someoneElses.leadId);
    expect((await listLeads(estimator, testDb.db)).map((row) => row.id)).toContain(someoneElses.leadId);

    // WRITE: refused, on both paths that go through `requireLead`.
    await expect(
      updateLeadStage(estimator, someoneElses.leadId, "contacted", null, testDb.db),
    ).rejects.toMatchObject({ code: "not_found" });
    await expect(recordVerbalConsent(estimator, someoneElses.leadId, true, testDb.db)).rejects.toMatchObject({
      code: "not_found",
    });

    // Nothing moved, and no consent basis was written.
    const [row] = await withCompany(
      companyId,
      (tx) => tx.select().from(lead).where(eq(lead.id, someoneElses.leadId)),
      testDb.db,
    );
    expect(row!.stage).toBe("new");
    const [contact] = await withCompany(
      companyId,
      (tx) => tx.select().from(customer).where(eq(customer.id, someoneElses.customerId)),
      testDb.db,
    );
    expect(contact!.smsConsentBasis).toBe("none");
  });

  it("acts freely on a lead it created — the rule is ownership, not a blanket refusal", async () => {
    const companyId = await makeCompany();
    const estimatorId = await makeUser(companyId, "estimator");
    const estimator: Session = { userId: estimatorId, companyId, role: "estimator" };

    const theirs = await createLead(
      companyId,
      {
        source: "manual",
        customer: { primaryName: "The Estimator's Own", phone: "+15125550199", smsConsentBasis: "none" },
        property: VALID_PROPERTY,
      },
      { actorUserId: estimatorId },
      testDb.db,
    );

    await updateLeadStage(estimator, theirs.leadId, "contacted", null, testDb.db);
    await recordVerbalConsent(estimator, theirs.leadId, true, testDb.db);

    const [contact] = await withCompany(
      companyId,
      (tx) => tx.select().from(customer).where(eq(customer.id, theirs.customerId)),
      testDb.db,
    );
    expect(contact!.smsConsentBasis).toBe("verbal");
  });

  it("owner/office is unchanged: it still moves and attests on anyone's lead", async () => {
    const companyId = await makeCompany();
    const ownerId = await makeUser(companyId, "owner_office");
    const salesId = await makeUser(companyId, "sales");
    const owner: Session = { userId: ownerId, companyId, role: "owner_office" };

    const salesLead = await createLead(
      companyId,
      {
        source: "manual",
        customer: { primaryName: "Sales Rep's Lead", phone: "+15125550177", smsConsentBasis: "none" },
        property: VALID_PROPERTY,
      },
      { actorUserId: salesId },
      testDb.db,
    );

    await updateLeadStage(owner, salesLead.leadId, "contacted", null, testDb.db);
    await recordVerbalConsent(owner, salesLead.leadId, true, testDb.db);

    const [contact] = await withCompany(
      companyId,
      (tx) => tx.select().from(customer).where(eq(customer.id, salesLead.customerId)),
      testDb.db,
    );
    expect(contact!.smsConsentBasis).toBe("verbal");
  });

  it("sales is unchanged in BOTH directions: it neither sees nor moves another rep's lead (FR-029h)", async () => {
    const companyId = await makeCompany();
    const ownerId = await makeUser(companyId, "owner_office");
    const salesId = await makeUser(companyId, "sales");
    const sales: Session = { userId: salesId, companyId, role: "sales" };

    const ownersLead = await createLead(
      companyId,
      {
        source: "manual",
        customer: { primaryName: "Owner's Lead", phone: "+15125550166", smsConsentBasis: "none" },
        property: VALID_PROPERTY,
      },
      { actorUserId: ownerId },
      testDb.db,
    );

    expect(await getLeadDetail(sales, ownersLead.leadId, testDb.db)).toBeNull();
    await expect(updateLeadStage(sales, ownersLead.leadId, "contacted", null, testDb.db)).rejects.toMatchObject({
      code: "not_found",
    });
    await expect(recordVerbalConsent(sales, ownersLead.leadId, true, testDb.db)).rejects.toMatchObject({
      code: "not_found",
    });
  });
});
