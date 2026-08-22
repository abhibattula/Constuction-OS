// SERVER-ONLY MODULE: writes to the database via withCompany. Under plain
// Vitest/Node the `server-only` specifier is aliased to an empty stub —
// see vitest.config.ts.
import "server-only";

import { desc, eq, getTableColumns } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import type { Database } from "@/db";
import { withCompany } from "@/db";
import {
  measurementReport,
  type MeasurementDeckingCondition,
  type MeasurementProvenance,
  type MeasurementReportStatus,
} from "@/db/schema/measurement";
import { appUser } from "@/db/schema/user";
import type { Session } from "@/lib/auth";
import { isChanged } from "@/lib/patch";
import { assertOwnedStorageKey } from "@/lib/storage-keys";
import { writeAudit } from "@/modules/audit";
import { MEASUREMENT_FORMULA_KEYS, parsePitchRise, type MeasurementFormulaKey } from "@/modules/pricebook/formula";

/**
 * The quantity fields data-model.md groups under "Quantities" — a partial
 * update shape: callers supply only the keys they are actually changing.
 * `null` clears a field; `undefined`/omitted leaves it untouched.
 */
export interface MeasurementQuantities {
  totalAreaSqft?: number | null;
  squares?: number | null;
  predominantPitch?: string | null;
  ridgeFt?: number | null;
  hipFt?: number | null;
  valleyFt?: number | null;
  eaveFt?: number | null;
  rakeFt?: number | null;
  penetrationsCount?: number | null;
  wasteSuggestedBps?: number;
  facets?: unknown;
  // --- Measurement detail (feature 002, T025) --------------------------
  // Every one nullable, because NULL means "nobody measured this" and a
  // condition that cannot be evaluated has to say so rather than price
  // against a default (data-model.md §7).
  pitchRise?: number | null;
  stories?: number | null;
  layerCount?: number | null;
  deckingCondition?: MeasurementDeckingCondition | null;
  deckingSqft?: number | null;
  steepSqft?: number | null;
  lowSlopeSqft?: number | null;
  accessRating?: number | null;
  flashingFt?: number | null;
  stepFlashingFt?: number | null;
  gutterFt?: number | null;
  downspoutFt?: number | null;
  skylightCount?: number | null;
  chimneyCount?: number | null;
}

/**
 * The quantity keys, in the order the entry form groups them. ONE list, read
 * by `quantityColumns` below and by the no-op guard in
 * `updateMeasurementQuantities` — a field that is added here is guarded
 * automatically.
 *
 * That single list is the point. The guard used to be twenty-four
 * hand-written `isChanged(existing.x, patched.x)` lines, and T025 was about
 * to make it thirty-eight; a field missing from the guard does not fail
 * loudly, it silently DROPS a contractor's edit to a roof number and skips
 * its audit row, which is the no-op-write defect this codebase has already
 * shipped four times in the other direction.
 */
const QUANTITY_KEYS = [
  "totalAreaSqft",
  "squares",
  "predominantPitch",
  "ridgeFt",
  "hipFt",
  "valleyFt",
  "eaveFt",
  "rakeFt",
  "penetrationsCount",
  "facets",
  "pitchRise",
  "stories",
  "layerCount",
  "deckingCondition",
  "deckingSqft",
  "steepSqft",
  "lowSlopeSqft",
  "accessRating",
  "flashingFt",
  "stepFlashingFt",
  "gutterFt",
  "downspoutFt",
  "skylightCount",
  "chimneyCount",
] as const satisfies readonly (keyof MeasurementQuantities)[];

/**
 * THE MEASUREMENT FIELDS A HUMAN CAN ACTUALLY PUT A NUMBER INTO, named the way
 * a formula and a condition predicate name them (review J MEDIUM 3, LOW 6).
 *
 * `src/jobs/estimate-draft.ts` offers a model-observed measurement to an
 * estimator to CONFIRM, and holds every line whose conditions turn on that
 * field until they do. It drew the set of observable fields from
 * `MEASUREMENT_FORMULA_KEYS` — the FORMULA vocabulary — and three of those are
 * derived in `buildFormulaValues` rather than stored:
 *
 *   - `pitch_multiplier` and `field_squares` are computed from other columns.
 *     There is no key a human could pass to `updateMeasurementQuantities` to
 *     confirm one, so the estimator was being asked to confirm a value that
 *     has no field, on a line that was held until they did.
 *   - `waste_bps` is `measurement_report.waste_suggested_bps` under its formula
 *     name, and that column is NOT NULL with a default — so an observation of
 *     it was always `already_recorded` and always inert. Inert BY ACCIDENT of a
 *     column's nullability rather than by design, which is the sort of thing
 *     that stops being true when a column changes.
 *
 * So the set is the INTERSECTION of the two vocabularies, computed rather than
 * restated: a formula identifier that is also a quantity column a human edits.
 * A field added to `QUANTITY_KEYS` and to `MEASUREMENT_FORMULA_KEYS` joins it
 * automatically; a field added to only one of them does not, which is the safe
 * direction in both cases.
 */
const QUANTITY_KEY_FORMULA_NAMES: ReadonlySet<string> = new Set(
  QUANTITY_KEYS.map((key) => key.replace(/[A-Z]/g, (letter) => `_${letter.toLowerCase()}`)),
);

export const CONFIRMABLE_MEASUREMENT_FIELDS: readonly MeasurementFormulaKey[] = MEASUREMENT_FORMULA_KEYS.filter(
  (key) => QUANTITY_KEY_FORMULA_NAMES.has(key),
);

/**
 * Thrown when a patch asserts two contradictory facts about the same roof.
 * Typed, so a caller can tell it apart from a not-found or a bug.
 */
export class MeasurementDomainError extends Error {
  constructor(
    message: string,
    readonly code: "pitch_conflict",
  ) {
    super(message);
    this.name = "MeasurementDomainError";
  }
}

/**
 * THE PITCH IS ONE FACT, AND TWO COLUMNS HOLD IT (review finding 5).
 *
 * `predominant_pitch` is the free-text field feature 001 has always
 * collected ("6/12"); `pitch_rise` is the integer migration 0040 added,
 * and it is the one `buildFormulaValues` prefers and the steep-slope charge
 * keys off. Left unreconciled they drift, and the drift is worth money: a
 * report backfilled to `pitch_rise = 10` whose string is later corrected to
 * "4/12" bills $500 of steep-slope labor on a walk-on roof, while every
 * surface a human reads — the report page, the AI prompt — says 4/12.
 *
 * Enforced HERE rather than in the form, because the form is not the only
 * writer and "the UI does it right" is not an invariant:
 *
 *   - a patch that moves `predominant_pitch` and says nothing about the
 *     rise DERIVES the rise from it, clearing it when the new string cannot
 *     be read (a pitch we can no longer parse is a rise we no longer know,
 *     and keeping the old one is exactly the drift);
 *   - a patch that supplies a rise is REFUSED when it contradicts the pitch
 *     string this write leaves on the row — whether that string came from
 *     the patch itself or was already stored. A provider that reports a
 *     pitch this product cannot parse ("6/10") may still supply its own
 *     rise, because there is nothing to contradict.
 *
 * THE STORED STRING COUNTS (review N1). The first cut returned early unless
 * the patch NAMED the pitch string, so a rise-only patch was never compared
 * against anything: a report at `{4/12, rise 4}` plus `{ pitchRise: 10 }`
 * landed at `{4/12, rise 10}` and billed $500 on a walk-on roof, with
 * nothing downstream healing it. No shipped caller can construct that patch
 * today — the form has no rise field and the manual provider passes the
 * form's own shape — but it is precisely the case this function exists for,
 * and `existing` was already loaded one frame up.
 */
function reconcilePitch(
  quantities: MeasurementQuantities,
  columns: Record<string, unknown>,
  storedPredominantPitch?: string | null,
): void {
  const patchMovesPitch = "predominantPitch" in quantities;
  const patchSuppliesRise = "pitchRise" in quantities;
  if (!patchMovesPitch && !patchSuppliesRise) return;

  // The pitch string the row will be carrying once this write lands — the
  // patch's if it moved it, otherwise whatever is already there.
  const effectivePitch = patchMovesPitch ? (quantities.predominantPitch ?? null) : (storedPredominantPitch ?? null);
  const derived = parsePitchRise(effectivePitch);

  if (!patchSuppliesRise) {
    // Only reached when the patch moved the string: the rise follows it.
    columns.pitchRise = derived;
    return;
  }

  const supplied = quantities.pitchRise ?? null;
  if (derived !== null && supplied !== null && derived !== supplied) {
    throw new MeasurementDomainError(
      `Predominant pitch "${effectivePitch}" is a rise of ${derived}, but a pitch rise of ${supplied} was supplied against it — one roof, one pitch.`,
      "pitch_conflict",
    );
  }
}

function quantityColumns(
  quantities: MeasurementQuantities | undefined,
  /** The pitch string already on the row, when there is one. Absent on create — there is nothing stored to contradict. */
  storedPredominantPitch?: string | null,
): Partial<typeof measurementReport.$inferInsert> {
  if (!quantities) return {};
  const columns: Record<string, unknown> = {};
  for (const key of QUANTITY_KEYS) {
    // Key PRESENCE, not truthiness: an omitted key means "leave it alone",
    // an explicit `null` means "clear it". `facets` is the one column whose
    // value may legitimately be an object, so it passes through unchanged
    // rather than being `?? null`-ed.
    if (key in quantities) {
      columns[key] = key === "facets" ? quantities.facets : (quantities[key] ?? null);
    }
  }
  // `waste_suggested_bps` is NOT NULL with a default, so it is the one
  // quantity that cannot be cleared — only set.
  if (quantities.wasteSuggestedBps !== undefined) columns.wasteSuggestedBps = quantities.wasteSuggestedBps;
  reconcilePitch(quantities, columns, storedPredominantPitch);
  return columns as Partial<typeof measurementReport.$inferInsert>;
}

export interface CreateMeasurementReportParams {
  propertyId: string;
  provenance: MeasurementProvenance;
  providerName?: string | null;
  providerOrderId?: string | null;
  status?: MeasurementReportStatus;
  reportDocumentUrl?: string | null;
  quantities?: MeasurementQuantities;
}

export interface MeasurementReportResult {
  id: string;
}

/** Create a measurement_report; `entered_by` is always the creating session's user. */
export async function createMeasurementReport(
  session: Session,
  params: CreateMeasurementReportParams,
  db?: Database,
): Promise<MeasurementReportResult> {
  // Fix round 1, review finding 17: `reportDocumentUrl` is a storage key
  // that the export bundle publishes as a media reference — it is the
  // fourth member of the client-supplied-key class C2 enumerated, and gets
  // the same tenant-prefix guard as import files / photos / logos.
  if (params.reportDocumentUrl) {
    assertOwnedStorageKey(session.companyId, params.reportDocumentUrl, ["document"]);
  }
  return withCompany(
    session.companyId,
    async (tx) => {
      const [row] = await tx
        .insert(measurementReport)
        .values({
          companyId: session.companyId,
          propertyId: params.propertyId,
          provenance: params.provenance,
          providerName: params.providerName ?? null,
          providerOrderId: params.providerOrderId ?? null,
          status: params.status ?? "draft",
          reportDocumentUrl: params.reportDocumentUrl ?? null,
          enteredBy: session.userId,
          ...quantityColumns(params.quantities),
        })
        .returning({ id: measurementReport.id });
      if (!row) {
        throw new Error("createMeasurementReport: insert returned no row");
      }

      await writeAudit(tx, {
        companyId: session.companyId,
        entityType: "measurement_report",
        entityId: row.id,
        action: "created",
        actorUserId: session.userId,
        newValue: params,
      });

      return { id: row.id };
    },
    db,
  );
}

export async function getMeasurementReport(
  session: Session,
  measurementReportId: string,
  db?: Database,
): Promise<typeof measurementReport.$inferSelect | null> {
  return withCompany(
    session.companyId,
    async (tx) => {
      const [row] = await tx
        .select()
        .from(measurementReport)
        .where(eq(measurementReport.id, measurementReportId))
        .limit(1);
      return row ?? null;
    },
    db,
  );
}

export async function listMeasurementReportsForProperty(
  session: Session,
  propertyId: string,
  db?: Database,
): Promise<(typeof measurementReport.$inferSelect)[]> {
  return withCompany(
    session.companyId,
    (tx) => tx.select().from(measurementReport).where(eq(measurementReport.propertyId, propertyId)),
    db,
  );
}

export type MeasurementReportWithNames = typeof measurementReport.$inferSelect & {
  enteredByName: string | null;
  verifiedByName: string | null;
};

const enteredByUser = alias(appUser, "measurement_entered_by_user");
const verifiedByUser = alias(appUser, "measurement_verified_by_user");

/**
 * Same rows as `listMeasurementReportsForProperty`, joined with the
 * entered-by/verified-by users' names (T030: "shows existing reports
 * (provenance, status, entered_by/verified_by names, quantities)") — a UI
 * read convenience, kept here rather than duplicated in the page component.
 * Newest first.
 */
export async function listMeasurementReportsForPropertyWithNames(
  session: Session,
  propertyId: string,
  db?: Database,
): Promise<MeasurementReportWithNames[]> {
  return withCompany(
    session.companyId,
    (tx) =>
      tx
        .select({
          ...getTableColumns(measurementReport),
          enteredByName: enteredByUser.name,
          verifiedByName: verifiedByUser.name,
        })
        .from(measurementReport)
        .leftJoin(enteredByUser, eq(enteredByUser.id, measurementReport.enteredBy))
        .leftJoin(verifiedByUser, eq(verifiedByUser.id, measurementReport.verifiedBy))
        .where(eq(measurementReport.propertyId, propertyId))
        .orderBy(desc(measurementReport.createdAt)),
    db,
  );
}

export interface UpdateMeasurementQuantitiesParams {
  measurementReportId: string;
  quantities: MeasurementQuantities;
}

/**
 * Update a measurement_report's quantities. `entered_by` is reset to the
 * calling session's user on every update that genuinely changes a quantity
 * (data-model.md: "quantities editable with attribution"); a patch whose
 * values all equal the stored ones changes nothing at all — see the no-op
 * guard in the body.
 *
 * Verified-values rule (group-F-brief.md binding decision 5, data-model.md
 * "provider ingestion never overwrites human-verified values silently"): a
 * `verified_by` value is NEVER silently overwritten by this function — it
 * either stays as-is (report was never verified) or is explicitly CLEARED
 * (and audited) when quantities change on a report that WAS previously
 * verified, because leaving a stale verifier's name attached to numbers
 * nobody actually verified would misrepresent trust state. Only
 * `verifyMeasurementReport` below ever SETS `verified_by`.
 */
export async function updateMeasurementQuantities(
  session: Session,
  params: UpdateMeasurementQuantitiesParams,
  db?: Database,
): Promise<void> {
  // Empty-patch fast path (Group F deferred minor, in-scope for group-G): a
  // `quantities` patch with no keys means "nothing to change," and there is
  // nothing worth a database round-trip to compare. The general
  // value-comparison guard below covers this case too; this just skips the
  // transaction entirely.
  if (Object.keys(params.quantities).length === 0) {
    return;
  }
  await withCompany(
    session.companyId,
    async (tx) => {
      const [existing] = await tx
        .select()
        .from(measurementReport)
        .where(eq(measurementReport.id, params.measurementReportId))
        .limit(1);
      if (!existing) {
        throw new Error(`updateMeasurementQuantities: measurement report ${params.measurementReportId} not found`);
      }

      // No-op-write guard (the fourth instance of this class; the predicate
      // is shared — `isChanged` in @/lib/patch, review N9). A key-presence
      // test alone is not enough here: the measurement form posts ALL
      // quantity fields on every Save (updateQuantitiesAction), so a
      // contractor who opened a VERIFIED report and pressed Save without
      // touching a number used to reset `entered_by` to themselves, CLEAR
      // `verified_by` — destroying a human's sign-off on the roof numbers —
      // and append a `quantities_updated_verification_cleared` audit row
      // claiming a change that never happened. Clearing verification when
      // the numbers genuinely move is the rule documented above and stays;
      // it must simply not fire when they do not.
      //
      // `quantityColumns` first, so each candidate is the value that would
      // actually be written (its `null` normalisation included); then
      // `isChanged` against the stored row. Quantity columns are
      // `numeric(..., { mode: "number" })`/`integer` — plain JS numbers on
      // both sides, which is the only shape `isChanged` compares
      // numerically — and `facets` is `jsonb`, compared structurally.
      //
      // ITERATED, not hand-listed (T025): `quantityColumns` already produced
      // exactly the columns this write would set, so comparing its entries
      // is the same test the twenty-four hand-written lines performed — with
      // no way for the twenty-fifth field to be left out of it.
      const patched = quantityColumns(params.quantities, existing.predominantPitch);
      const changes: Partial<typeof measurementReport.$inferInsert> = {};
      for (const [column, value] of Object.entries(patched)) {
        if (isChanged((existing as Record<string, unknown>)[column], value)) {
          (changes as Record<string, unknown>)[column] = value;
        }
      }

      // Nothing genuinely moved: no UPDATE (so `updated_at`, `entered_by`
      // and `verified_by` all survive untouched) and no audit row (one whose
      // previous value equals its new value is noise in a trail that exists
      // to show what changed). A no-op save is not an error.
      if (Object.keys(changes).length === 0) {
        return;
      }

      const wasVerified = existing.verifiedBy !== null;

      await tx
        .update(measurementReport)
        .set({
          ...changes,
          enteredBy: session.userId,
          ...(wasVerified ? { verifiedBy: null } : {}),
        })
        .where(eq(measurementReport.id, params.measurementReportId));

      await writeAudit(tx, {
        companyId: session.companyId,
        entityType: "measurement_report",
        entityId: params.measurementReportId,
        action: wasVerified ? "quantities_updated_verification_cleared" : "quantities_updated",
        actorUserId: session.userId,
        previousValue: existing,
        newValue: params.quantities,
      });
    },
    db,
  );
}

/** Explicitly mark a measurement_report's current quantities as human-verified. */
export async function verifyMeasurementReport(
  session: Session,
  measurementReportId: string,
  db?: Database,
): Promise<void> {
  await withCompany(
    session.companyId,
    async (tx) => {
      // Polish audit M7: measurement verification is money-provenance
      // ("who verified these numbers, and did anyone verify them before?")
      // — record the previous verifier instead of silently replacing them.
      // FOR UPDATE (fix round 1, review finding 8): lock so the recorded
      // previous verifier is the one this write actually replaces.
      const [existing] = await tx
        .select({ verifiedBy: measurementReport.verifiedBy })
        .from(measurementReport)
        .where(eq(measurementReport.id, measurementReportId))
        .limit(1)
        .for("update");
      if (!existing) {
        throw new Error(`verifyMeasurementReport: measurement report ${measurementReportId} not found`);
      }

      const result = await tx
        .update(measurementReport)
        .set({ verifiedBy: session.userId })
        .where(eq(measurementReport.id, measurementReportId))
        .returning({ id: measurementReport.id });
      if (result.length === 0) {
        throw new Error(`verifyMeasurementReport: measurement report ${measurementReportId} not found`);
      }

      await writeAudit(tx, {
        companyId: session.companyId,
        entityType: "measurement_report",
        entityId: measurementReportId,
        action: "verified",
        actorUserId: session.userId,
        previousValue: { verifiedBy: existing.verifiedBy },
        newValue: { verifiedBy: session.userId },
      });
    },
    db,
  );
}
