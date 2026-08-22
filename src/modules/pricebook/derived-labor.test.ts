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
import { conditionModifier } from "@/db/schema/conditions";
import { assemblyItem, crew, priceBookItem } from "@/db/schema/pricebook";
import { appUser } from "@/db/schema/user";
import type { Session } from "@/lib/auth";
import { createTestDb, type TestDb } from "@/test/db";
import {
  addAssemblyItem,
  createAssembly,
  createConditionModifier,
  createCrew,
  createPriceBookItem,
  listConditionModifiers,
  itemCrewHoursPerUnit,
  listCrews,
  listStaleDerivedLaborItems,
  PriceBookDomainError,
  recomputeDerivedLabor,
  setDerivedLabor,
  updateConditionModifier,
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

/**
 * The condition-band catalog surface T042's settings page is about to be
 * built on (review M-9). `createConditionModifier` and
 * `listConditionModifiers` shipped with no test and no caller — the seed
 * writes its bands with a raw insert — so the `invalid_condition` refusal,
 * the rule that a band whose predicate cannot be parsed can never fire and
 * must be rejected loudly, was unexercised on BOTH create and update.
 */
describe("condition bands in the catalog", () => {
  it("creates a band and lists it in application order", async () => {
    await createConditionModifier(
      session,
      {
        code: "LATE_SHIFT",
        name: "Night work",
        category: "shift",
        target: "labor",
        factorBps: 3000,
        applyOrder: 40,
        condition: { kind: "always" },
        appliesToKinds: ["labor"],
      },
      testDb.db,
    );
    await createConditionModifier(
      session,
      { code: "EARLY", name: "Early start", category: "shift", target: "labor", factorBps: 500, applyOrder: 5 },
      testDb.db,
    );

    const bands = await listConditionModifiers(session, testDb.db);
    const codes = bands.map((b) => b.code);
    expect(codes.indexOf("EARLY")).toBeLessThan(codes.indexOf("LATE_SHIFT"));
    const late = bands.find((b) => b.code === "LATE_SHIFT")!;
    expect(late).toMatchObject({ factorBps: 3000, applyOrder: 40, target: "labor", active: true, origin: "manual" });
    expect(late.appliesToKinds).toEqual(["labor"]);
    // A band with no predicate is MANUAL ONLY, deliberately distinct from
    // "always" — a factor that silently applied to every job because its
    // author left the form blank is what that nullability prevents.
    expect(bands.find((b) => b.code === "EARLY")!.condition).toBeNull();
  });

  it("refuses a predicate it cannot read, on create", async () => {
    await expect(
      createConditionModifier(
        session,
        { code: "BROKEN", name: "Broken", category: "other", target: "labor", factorBps: 100, condition: { kind: "compare", var: "pitch_rise" } },
        testDb.db,
      ),
    ).rejects.toMatchObject({ code: "invalid_condition" });

    // An inverted band matches nothing, ever — refused rather than left to
    // puzzle over for a month.
    await expect(
      createConditionModifier(
        session,
        {
          code: "INVERTED",
          name: "Inverted band",
          category: "pitch",
          target: "labor",
          factorBps: 100,
          condition: { kind: "between", var: "pitch_rise", lower: 9, upper: 7 },
        },
        testDb.db,
      ),
    ).rejects.toMatchObject({ code: "invalid_condition" });

    expect((await listConditionModifiers(session, testDb.db)).map((b) => b.code)).not.toContain("BROKEN");
  });

  it("refuses an EMPTY list of line kinds by name, rather than letting the database answer", async () => {
    // Before migration `0055`, `appliesToKinds: []` stored `'{}'` and quietly
    // meant "every kind" — the CHECK that was supposed to refuse it used
    // `array_length`, which returns NULL on an empty array. `0055` fixed the
    // predicate, which turned the same argument into a raw
    // `condition_modifier_applies_to_kinds_check` violation with no sentence a
    // caller could act on. No shipped caller passes `[]` today, so this is
    // prophylactic — and a module that lets the database answer a domain
    // question hands its caller a stack trace.
    const refusal = await createConditionModifier(
      session,
      { code: "EMPTY_KINDS", name: "Empty kinds", category: "other", target: "labor", factorBps: 100, appliesToKinds: [] },
      testDb.db,
    ).catch((error: unknown) => error);

    expect(refusal).toMatchObject({ code: "invalid_condition" });
    expect((refusal as Error).message).toContain("EMPTY_KINDS");
    expect((refusal as Error).message).toContain("every");
    expect((await listConditionModifiers(session, testDb.db)).map((b) => b.code)).not.toContain("EMPTY_KINDS");

    // ...and `null` still means every kind, which is the distinction that
    // makes the refusal worth having.
    const { id } = await createConditionModifier(
      session,
      { code: "NULL_KINDS", name: "Null kinds", category: "other", target: "labor", factorBps: 100, appliesToKinds: null },
      testDb.db,
    );
    expect(id).toBeTruthy();
  });

  it("refuses a predicate it cannot read, on update", async () => {
    const { id } = await createConditionModifier(
      session,
      {
        code: "EDITABLE",
        name: "Editable",
        category: "other",
        target: "labor",
        factorBps: 100,
        condition: { kind: "compare", var: "stories", op: "gte", value: 2 },
      },
      testDb.db,
    );

    await expect(
      updateConditionModifier(session, { conditionModifierId: id, condition: { kind: "nonsense" } }, testDb.db),
    ).rejects.toMatchObject({ code: "invalid_condition" });

    const [row] = await withCompany(
      session.companyId,
      (tx) => tx.select().from(conditionModifier).where(eq(conditionModifier.id, id)).limit(1),
      testDb.db,
    );
    expect(row!.condition).toEqual({ kind: "compare", var: "stories", op: "gte", value: 2 });
  });

  it("writes nothing at all for an edit that changes nothing", async () => {
    const { id } = await createConditionModifier(
      session,
      { code: "IDLE_BAND", name: "Idle", category: "other", target: "labor", factorBps: 100, applyOrder: 100 },
      testDb.db,
    );
    const before = await withCompany(
      session.companyId,
      (tx) => tx.select().from(auditLog).where(eq(auditLog.entityId, id)),
      testDb.db,
    );
    await updateConditionModifier(session, { conditionModifierId: id, name: "Idle", factorBps: 100, applyOrder: 100 }, testDb.db);
    const after = await withCompany(
      session.companyId,
      (tx) => tx.select().from(auditLog).where(eq(auditLog.entityId, id)),
      testDb.db,
    );
    expect(after).toHaveLength(before.length);
  });

  it("refuses an assembly item whose condition cannot be read", async () => {
    // Review I-4 gave `addAssemblyItem` the ability to author a condition at
    // last; this is the refusal that stops it writing one nothing can
    // evaluate. A row that is silently useless is worse than a loud one.
    const { id: assemblyId } = await createAssembly(session, { name: "Condition Refusal", jobType: "replacement" }, testDb.db);
    const itemId = await makeItem("Conditioned Item", "labor", 1000);

    await expect(
      addAssemblyItem(
        session,
        { assemblyId, priceBookItemId: itemId, quantityFormula: "squares", condition: { kind: "between", var: "pitch_rise", lower: 12, upper: 4 } },
        testDb.db,
      ),
    ).rejects.toMatchObject({ code: "invalid_condition" });

    const { id } = await addAssemblyItem(
      session,
      {
        assemblyId,
        priceBookItemId: itemId,
        quantityFormula: "squares",
        condition: { kind: "compare", var: "pitch_rise", op: "gte", value: 8 },
      },
      testDb.db,
    );
    const [row] = await withCompany(
      session.companyId,
      (tx) => tx.select().from(assemblyItem).where(eq(assemblyItem.id, id)).limit(1),
      testDb.db,
    );
    expect(row!.condition).toEqual({ kind: "compare", var: "pitch_rise", op: "gte", value: 8 });
  });
});
