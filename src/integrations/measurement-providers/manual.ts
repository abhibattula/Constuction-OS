// SERVER-ONLY MODULE (transitively, via @/modules/measurement's `createMeasurementReport`,
// which writes to the database via withCompany). Under plain Vitest/Node the
// `server-only` specifier is aliased to an empty stub — see vitest.config.ts.
import "server-only";

import { createMeasurementReport } from "@/modules/measurement";
import type { CreateReportInput, MeasurementProvider, MeasurementProviderKey } from "./types";

/**
 * The manual/photo-assisted measurement provider (T029 binding decision 1):
 * creates a measurement_report directly from quantities a human typed in —
 * no ordering round trip, `capabilities.ordering: false`. This is
 * deliberately the SAME adapter for both the "manual" and "photo-assisted"
 * UI entry modes (T030): both are human-keyed quantities, just with (for
 * photo-assisted) property photos displayed alongside as an aid. The only
 * difference reaching the domain layer is `provenance` — callers pass
 * `provenance: "photo_assisted"` explicitly for that mode; it defaults to
 * `"manual"` (status `"complete"`) otherwise, per the brief.
 *
 * Any future AI-assisted extraction from photos is explicitly OUT of scope
 * here (group-G-brief.md): that would need to route through the T016 AI
 * gateway with confidence/source recorded on every quantity, which this
 * slice's photo-assisted mode does not do — it is human-keyed, full stop.
 */
export const manualMeasurementProvider: MeasurementProvider = {
  key: "manual",
  capabilities: { ordering: false },
  async createReport(session, propertyId, input: CreateReportInput, db) {
    const provenance = input.provenance ?? "manual";
    if (provenance === "provider") {
      throw new Error(
        'manualMeasurementProvider.createReport: provenance "provider" is not supported by the manual adapter — ' +
          "use an ordering-capable provider (T087) instead.",
      );
    }
    return createMeasurementReport(
      session,
      {
        propertyId,
        provenance,
        status: input.status ?? "complete",
        quantities: input.quantities,
        reportDocumentUrl: input.reportDocumentUrl ?? null,
      },
      db,
    );
  },
};

const REGISTRY: Partial<Record<MeasurementProviderKey, MeasurementProvider>> = {
  manual: manualMeasurementProvider,
};

/**
 * Resolve a measurement provider by key. Fails closed: an unknown key
 * (including `"photo"` — a UI *mode*, not a distinct registry entry; see
 * `manualMeasurementProvider`'s docstring) throws rather than silently
 * returning `undefined` for a caller to null-deref.
 */
export function getProvider(key: MeasurementProviderKey): MeasurementProvider {
  const provider = REGISTRY[key];
  if (!provider) {
    throw new Error(`getProvider: no measurement provider registered for key "${String(key)}"`);
  }
  return provider;
}
