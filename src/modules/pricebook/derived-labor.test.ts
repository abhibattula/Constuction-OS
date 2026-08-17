/**
 * T035 — derived labour on the catalog row: materialised, staleness-flagged,
 * and repriced only when somebody asks. On real Postgres (pglite, zero env
 * vars).
 *
 * THE PROPERTY THIS FILE EXISTS TO PIN is the one research.md D2 chose the
 * whole design for: editing a crew's wage must NOT reprice anything. Deriving
 * on read would silently move money on every drafted estimate — no audit row,
 * no act by anybody, and in defiance of the approved-lock. So the wage rise
 * lands on the crew, the dependent catalog rows go visibly stale, and a human
 * with the authority to move the company's costs runs the recompute.
 *
 * Every expected cent is hand-derived from the crew fixture and written out
 * beside it, the same discipline labor.test.ts uses. The crew is 4 people at
 * $32.00/hr with a 42% burden over an 8-hour day: 18176 cents a crew-hour,
 * 145408 a crew-day, both exact.
 */
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { withCompany, withoutTenant } from "@/db";
import { auditLog } from "@/db/schema/audit";
import { company } from "@/db/schema/company";
import { crew, priceBookItem } from "@/db/schema/pricebook";
import { appUser } from "@/db/schema/user";
import type { Session } from "@/lib/auth";
import { createTestDb, type TestDb } from "@/test/db";
import {
  createCrew,
  createPriceBookItem,
  itemCrewHoursPerUnit,
  listCrews,
  listStaleDerivedLaborItems,
  PriceBookDomainError,
  recomputeDerivedLabor,
  setDerivedLabor,
  updateCrew,
  updatePriceBookItem,
} from "./index";

let testDb: TestDb;
let session: Session;

const CREW = { name: "Crew A", size: 4, baseHourlyCents: 3200, burdenBps: 4200, hoursPerDay: 8 };
const LOADED_DAILY_CENTS = 145_408;

beforeAll(async () => {
  testDb = await createTestDb();

  const companyId = await withoutTenant(async (tx) => {
    const [row] = await tx
      .insert(company)
      .values({ name: "Lima Roofing", slug: "lima-roofing-derived-labor" })
      .returning({ id: company.id });
    return row!.id;
  }, testDb.db);

  const userId = await withCompany(
    companyId,
    async (tx) => {
      const [user] = await tx
        .insert(appUser)
        .values({ companyId, email: "owner@lima-roofing.test", name: "Owner", role: "owner_office" })
        .returning({ id: appUser.id });
      return user!.id;
    },
    testDb.db,
  );

  session = { userId, companyId, role: "owner_office" };
});

afterAll(async () => {
  await testDb.close();
});

async function readItem(id: string) {
  const [row] = await withCompany(
    session.companyId,
    (tx) => tx.select().from(priceBookItem).where(eq(priceBookItem.id, id)).limit(1),
    testDb.db,
  );
  return row!;
}

async function makeItem(name: string, kind: "labor" | "material", unitCostCents: number, baselineLabeled = false) {
  const { id } = await createPriceBookItem(
    session,
    { kind, name, unit: "sq", unitCostCents, origin: baselineLabeled ? "baseline" : "manual", baselineLabeled },
    testDb.db,
  );
  return id;
}

describe("crews", () => {
  it("stores what it was given and lists it", async () => {
    const { id } = await createCrew(session, { ...CREW, name: "Listed Crew" }, testDb.db);
    const crews = await listCrews(session, testDb.db);
    const row = crews.find((c) => c.id === id);
    expect(row).toMatchObject({ name: "Listed Crew", size: 4, baseHourlyCents: 3200, burdenBps: 4200, hoursPerDay: 8 });
  });

  it("refuses a crew of nobody before the CHECK has to", async () => {
    await expect(createCrew(session, { ...CREW, name: "Nobody", size: 0 }, testDb.db)).rejects.toThrow(PriceBookDomainError);
    await expect(createCrew(session, { ...CREW, name: "Nobody", size: 0 }, testDb.db)).rejects.toThrow(/size/i);
  });

  it("refuses an edit that would leave the crew unable to cost anything", async () => {
    const { id: crewId } = await createCrew(session, { ...CREW, name: "Shrinking Crew" }, testDb.db);
    // Validated against the RESULT, not the patch: a zero arriving on its
    // own is as fatal as one arriving with a wage.
    await expect(updateCrew(session, { crewId, hoursPerDay: 0 }, testDb.db)).rejects.toThrow(/hours per day/i);
    const [row] = await withCompany(session.companyId, (tx) => tx.select().from(crew).where(eq(crew.id, crewId)).limit(1), testDb.db);
    expect(row?.hoursPerDay).toBe(8);
  });

  it("writes nothing at all for a patch that changes nothing", async () => {
    const { id: crewId } = await createCrew(session, { ...CREW, name: "Idle Crew" }, testDb.db);
    const auditsBefore = await withCompany(
      session.companyId,
      (tx) => tx.select().from(auditLog).where(eq(auditLog.entityId, crewId)),
      testDb.db,
    );
    await updateCrew(session, { crewId, name: "Idle Crew", size: 4, baseHourlyCents: 3200 }, testDb.db);
    const auditsAfter = await withCompany(
      session.companyId,
      (tx) => tx.select().from(auditLog).where(eq(auditLog.entityId, crewId)),
      testDb.db,
    );
    expect(auditsAfter).toHaveLength(auditsBefore.length);
  });
});

describe("materialising a derived labour cost", () => {
  it("puts the derived cost on the item and moves the unit cost with it", async () => {
    const { id: crewId } = await createCrew(session, { ...CREW, name: "Install Crew" }, testDb.db);
    const id = await makeItem("Derived Install Labor", "labor", 7500);

    // 145408 / 8 = 18176 exactly.
    const result = await setDerivedLabor(session, { priceBookItemId: id, crewId, basis: "crew_production", productionRate: 8 }, testDb.db);
    expect(result).toEqual({ laborCostCents: 18_176, unitCostCents: 18_176 });

    const row = await readItem(id);
    expect(row.laborCostCents).toBe(18_176);
    expect(row.unitCostCents).toBe(18_176);
    expect(row.laborCostSource).toBe("derived");
    expect(row.laborBasis).toBe("crew_production");
    expect(row.crewId).toBe(crewId);
    expect(row.productionRate).toBe(8);
    expect(row.crewHoursPerUnit).toBeNull();
    expect(row.laborCostRecomputedAt).not.toBeNull();
  });

  it("keeps the other four components and adds the derived labour to them", async () => {
    const { id: crewId } = await createCrew(session, { ...CREW, name: "Supply Crew" }, testDb.db);
    const id = await makeItem("Supply And Fit", "material", 5000);

    // material stays 5000; labour becomes 145408/16 = 9088; total 14088. If
    // the total had not moved with the component,
    // `price_book_item_components_sum_check` would have rejected the write.
    const result = await setDerivedLabor(session, { priceBookItemId: id, crewId, basis: "crew_production", productionRate: 16 }, testDb.db);
    expect(result).toEqual({ laborCostCents: 9088, unitCostCents: 14_088 });

    const row = await readItem(id);
    expect(row.materialCostCents).toBe(5000);
    expect(row.laborCostCents).toBe(9088);
    expect(row.unitCostCents).toBe(14_088);
  });

  it("clears the baseline label, because the crew and its wage are the contractor's own", async () => {
    const { id: crewId } = await createCrew(session, { ...CREW, name: "Own Crew" }, testDb.db);
    const id = await makeItem("Baseline Tear-Off", "labor", 6000, true);

    await setDerivedLabor(session, { priceBookItemId: id, crewId, basis: "crew_hours", crewHoursPerUnit: 1 }, testDb.db);

    const row = await readItem(id);
    // FR-008 blocks a proposal on a baseline-labelled row. A labour cost
    // derived from this company's own crew is no longer our number, so
    // leaving the flag would block proposals on exactly the rows the
    // contractor has just made theirs.
    expect(row.baselineLabeled).toBe(false);
    // `origin` records how the row entered the catalog — a historical fact
    // a later edit does not change.
    expect(row.origin).toBe("baseline");
    expect(row.laborCostCents).toBe(18_176);
  });

  it("refuses a rate that cannot produce a cost, and writes nothing", async () => {
    const { id: crewId } = await createCrew(session, { ...CREW, name: "Refusing Crew" }, testDb.db);
    const id = await makeItem("Refused Labor", "labor", 100);

    await expect(
      setDerivedLabor(session, { priceBookItemId: id, crewId, basis: "crew_production", productionRate: 0 }, testDb.db),
    ).rejects.toThrow(/production rate/i);
    await expect(
      setDerivedLabor(session, { priceBookItemId: id, crewId, basis: "crew_hours", crewHoursPerUnit: -1 }, testDb.db),
    ).rejects.toMatchObject({ code: "invalid_labor_basis" });

    const row = await readItem(id);
    expect(row.laborCostSource).toBe("override");
    expect(row.unitCostCents).toBe(100);
  });

  it("answers crew-hours per unit on the production basis, so overhead has a basis", async () => {
    const { id: crewId } = await createCrew(session, { ...CREW, name: "Hours Crew" }, testDb.db);
    const id = await makeItem("Production Basis Labor", "labor", 100);
    await setDerivedLabor(session, { priceBookItemId: id, crewId, basis: "crew_production", productionRate: 16 }, testDb.db);

    const row = await readItem(id);
    const [crewRow] = await withCompany(
      session.companyId,
      (tx) => tx.select().from(crew).where(eq(crew.id, crewId)).limit(1),
      testDb.db,
    );
    // 8 hours / 16 units = 0.5 crew-hours per unit. The COLUMN is null on
    // this basis, so anything reading it directly would report zero hours
    // and per-labour-hour overhead would recover nothing here.
    expect(row.crewHoursPerUnit).toBeNull();
    expect(itemCrewHoursPerUnit(row, crewRow!)).toBe(0.5);
  });

  it("reports zero crew-hours for an item that derives no labour", async () => {
    const id = await makeItem("Plain Material", "material", 3500);
    const row = await readItem(id);
    expect(itemCrewHoursPerUnit(row, null)).toBe(0);
  });
});

describe("staleness (FR-003) and the explicit recompute (FR-004)", () => {
  async function derivedItem(crewName: string, itemName: string) {
    const { id: crewId } = await createCrew(session, { ...CREW, name: crewName }, testDb.db);
    const id = await makeItem(itemName, "labor", 100);
    await setDerivedLabor(session, { priceBookItemId: id, crewId, basis: "crew_production", productionRate: 8 }, testDb.db);
    return { crewId, id };
  }

  it("is not stale before its crew moves", async () => {
    const { id } = await derivedItem("Fresh Crew", "Fresh Item");
    const stale = await listStaleDerivedLaborItems(session, testDb.db);
    expect(stale.map((s) => s.priceBookItemId)).not.toContain(id);
  });

  it("goes stale on a wage rise, and the wage rise moves NO catalog cost", async () => {
    const { crewId, id } = await derivedItem("Raise Crew", "Raise Item");
    expect((await readItem(id)).laborCostCents).toBe(LOADED_DAILY_CENTS / 8);

    // A dollar an hour: 4 x 3300 x 1.42 = 18744 a crew-hour, 149952 a day.
    await updateCrew(session, { crewId, baseHourlyCents: 3300 }, testDb.db);

    // FR-004, and the whole argument for materialising rather than joining:
    // the catalog row has not moved, so nothing downstream of it has either.
    const after = await readItem(id);
    expect(after.laborCostCents).toBe(18_176);
    expect(after.unitCostCents).toBe(18_176);

    const stale = await listStaleDerivedLaborItems(session, testDb.db);
    expect(stale.map((s) => s.priceBookItemId)).toContain(id);
    expect(stale.find((s) => s.priceBookItemId === id)?.crewName).toBe("Raise Crew");
  });

  it("recomputes when asked, writing a true pre-image", async () => {
    const { crewId, id } = await derivedItem("Recompute Crew", "Recompute Item");
    await updateCrew(session, { crewId, baseHourlyCents: 3300 }, testDb.db);

    // 4 x 8 x 3300 x 1.42 = 149952; / 8 = 18744.
    const result = await recomputeDerivedLabor(session, { priceBookItemIds: [id] }, testDb.db);
    expect(result.recomputed).toEqual([
      {
        priceBookItemId: id,
        name: "Recompute Item",
        previousLaborCostCents: 18_176,
        laborCostCents: 18_744,
        previousUnitCostCents: 18_176,
        unitCostCents: 18_744,
      },
    ]);

    const row = await readItem(id);
    expect(row.laborCostCents).toBe(18_744);
    expect(row.unitCostCents).toBe(18_744);

    const audits = await withCompany(
      session.companyId,
      (tx) => tx.select().from(auditLog).where(eq(auditLog.entityId, id)),
      testDb.db,
    );
    const recomputeAudit = audits.find((a) => a.action === "labor_recomputed");
    expect(recomputeAudit).toBeDefined();
    // The whole row as it stood, not a summary: "the labour went from
    // $181.76 to $187.44 because the crew's wage moved" has to be
    // answerable a year later.
    expect((recomputeAudit?.previousValue as { laborCostCents?: number })?.laborCostCents).toBe(18_176);
    expect((recomputeAudit?.previousValue as { unitCostCents?: number })?.unitCostCents).toBe(18_176);

    expect((await listStaleDerivedLaborItems(session, testDb.db)).map((s) => s.priceBookItemId)).not.toContain(id);
  });

  it("clears staleness without an audit row when the recomputed cost has not moved", async () => {
    const { crewId, id } = await derivedItem("Rename Crew", "Rename Item");
    // A rename bumps `updated_at` — so the item goes stale — without
    // changing a single input to the arithmetic.
    await updateCrew(session, { crewId, name: "Renamed Crew" }, testDb.db);
    expect((await listStaleDerivedLaborItems(session, testDb.db)).map((s) => s.priceBookItemId)).toContain(id);

    const result = await recomputeDerivedLabor(session, { priceBookItemIds: [id] }, testDb.db);
    expect(result.recomputed).toEqual([]);
    expect(result.unchangedItemIds).toEqual([id]);

    const audits = await withCompany(
      session.companyId,
      (tx) => tx.select().from(auditLog).where(eq(auditLog.entityId, id)),
      testDb.db,
    );
    expect(audits.filter((a) => a.action === "labor_recomputed")).toHaveLength(0);
    // The timestamp still moved, or the row would sit in the staleness list
    // for ever with nothing a recompute could do about it.
    expect((await listStaleDerivedLaborItems(session, testDb.db)).map((s) => s.priceBookItemId)).not.toContain(id);
  });

  it("refuses a session that is not owner/office, naming the role required", async () => {
    const salesSession: Session = { ...session, role: "sales" };
    await expect(recomputeDerivedLabor(salesSession, {}, testDb.db)).rejects.toThrow(/owner\/office/i);
    await expect(recomputeDerivedLabor(salesSession, {}, testDb.db)).rejects.toMatchObject({ code: "forbidden" });
  });

  it("stops being derived when a human types a cost over it (FR-002's override)", async () => {
    const { id } = await derivedItem("Override Crew", "Override Item");

    await updatePriceBookItem(session, { priceBookItemId: id, unitCostCents: 20_000 }, testDb.db);

    const row = await readItem(id);
    expect(row.laborCostSource).toBe("override");
    expect(row.laborCostRecomputedAt).toBeNull();
    expect(row.unitCostCents).toBe(20_000);
    expect(row.laborCostCents).toBe(20_000);
    // The provenance stays: the row records what it was once derived from.
    expect(row.crewId).not.toBeNull();
    // And it leaves the staleness list — an overridden cost cannot be out
    // of date against a crew it no longer follows.
    expect((await listStaleDerivedLaborItems(session, testDb.db)).map((s) => s.priceBookItemId)).not.toContain(id);
  });

  it("sweeps every stale item when no ids are named, and leaves fresh ones alone", async () => {
    const stale = await derivedItem("Sweep Crew A", "Sweep Item A");
    const fresh = await derivedItem("Sweep Crew B", "Sweep Item B");
    await updateCrew(session, { crewId: stale.crewId, baseHourlyCents: 3300 }, testDb.db);

    const result = await recomputeDerivedLabor(session, {}, testDb.db);
    const touched = [...result.recomputed.map((r) => r.priceBookItemId), ...result.unchangedItemIds];
    expect(touched).toContain(stale.id);
    expect(touched).not.toContain(fresh.id);
  });
});
