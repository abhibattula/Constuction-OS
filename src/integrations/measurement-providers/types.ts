/**
 * Measurement provider adapter interface (T029; FR-004: "The system MUST
 * attach roof measurements to a property through a provider-agnostic
 * measurement interface... enabling [provider ordering] MUST NOT require
 * schema or workflow changes.").
 *
 * This is the seam every measurement source implements: the manual/
 * photo-assisted path this slice ships (`manual.ts`), and — once a
 * measurement-provider partnership concludes (BD-gated, task T087) — real
 * ordering providers (EagleView-style: order a report, poll/receive status,
 * ingest the completed report). Declaring `order`/`status`/`ingest` as
 * OPTIONAL members now means a future provider adds them without touching
 * this interface or any call site that only uses `createReport`.
 *
 * Deliberately thin: no DB dependency, no `server-only` import (implementers
 * carry that themselves — see manual.ts). `key` is intentionally not a
 * closed union: `"manual" | "photo"` are the two keys this slice defines,
 * but future provider ids (`"eagleview"`, ...) are just more strings.
 */
import type { Database } from "@/db";
import type {
  MeasurementProvenance,
  MeasurementReportStatus,
} from "@/db/schema/measurement";
import type { Session } from "@/lib/auth";
import type {
  MeasurementQuantities,
  MeasurementReportResult,
} from "@/modules/measurement";

/** The two self-serve keys this slice defines, open-ended for future provider ids. */
export type MeasurementProviderKey = "manual" | "photo" | (string & {});

/** What a provider can do beyond creating a report from human-supplied quantities. */
export interface MeasurementProviderCapabilities {
  /** True for providers that support placing an order and receiving an async report (BD-gated, T087). Always false for the manual adapter. */
  ordering: boolean;
}

/** Input to `createReport` — a human (or human-reviewing-a-photo) supplying quantities directly, no provider round trip. */
export interface CreateReportInput {
  /** Defaults to the provider's own key-implied provenance when omitted (see manual.ts). */
  provenance?: MeasurementProvenance;
  status?: MeasurementReportStatus;
  quantities?: MeasurementQuantities;
  reportDocumentUrl?: string | null;
}

/** Input to `order` — placing a measurement order with an ordering-capable provider. Shape is provider-specific; declared as `unknown` here and narrowed by each implementer. */
export type OrderInput = unknown;

export interface OrderResult {
  providerOrderId: string;
}

/** Input to `ingest` — a completed provider report payload (e.g. from a webhook). Provider-specific; narrowed by each implementer. */
export type IngestInput = unknown;

/**
 * A single measurement source. Every provider implements `key`,
 * `capabilities`, and `createReport`. Ordering-capable providers (future,
 * BD-gated) additionally implement `order`/`status`/`ingest`; the manual
 * adapter implements creation only and leaves those undefined.
 */
export interface MeasurementProvider {
  key: MeasurementProviderKey;
  capabilities: MeasurementProviderCapabilities;

  /** Create a measurement_report directly from human-supplied quantities (no ordering round trip). */
  createReport(
    session: Session,
    propertyId: string,
    input: CreateReportInput,
    db?: Database,
  ): Promise<MeasurementReportResult>;

  /** Ordering-capable providers only (T087): place an order, returns the provider's order id. */
  order?(session: Session, propertyId: string, input: OrderInput, db?: Database): Promise<OrderResult>;

  /** Ordering-capable providers only (T087): poll the current status of a placed order. */
  status?(session: Session, providerOrderId: string, db?: Database): Promise<MeasurementReportStatus>;

  /** Ordering-capable providers only (T087): ingest a completed provider report (never overwrites human-verified values — see measurement/index.ts). */
  ingest?(session: Session, payload: IngestInput, db?: Database): Promise<MeasurementReportResult>;
}
