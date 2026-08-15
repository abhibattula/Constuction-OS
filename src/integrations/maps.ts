// SERVER-ONLY MODULE: reads GOOGLE_MAPS_KEY (a secret) via src/lib/env.ts.
// Under plain Vitest/Node the `server-only` specifier is aliased to an
// empty stub — see vitest.config.ts.
import "server-only";

import { env, hasIntegration } from "@/lib/env";

const GEOCODE_ENDPOINT = "https://maps.googleapis.com/maps/api/geocode/json";
const TIMEOUT_MS = 5000;

export interface GeocodeAddressInput {
  line1: string;
  line2?: string | null;
  city: string;
  state: string;
  zip: string;
}

export interface GeocodeResult {
  lat: number;
  lng: number;
  /** Google's `geometry.location_type` (e.g. `ROOFTOP`, `APPROXIMATE`) — a proxy for how much to trust the pin. */
  confidence: string;
}

/**
 * Thrown when `geocodeAddress` is called without `GOOGLE_MAPS_KEY`
 * configured. Callers (src/jobs/geocode.ts) treat this the same as any
 * other geocode failure — record `geocode_status = "failed"` — an
 * unconfigured integration is not a crash.
 */
export class GeocodeUnavailableError extends Error {
  constructor(message = "Geocoding is not configured (GOOGLE_MAPS_KEY absent).") {
    super(message);
    this.name = "GeocodeUnavailableError";
  }
}

function formatAddress(input: GeocodeAddressInput): string {
  return [input.line1, input.line2, input.city, input.state, input.zip].filter(Boolean).join(", ");
}

/**
 * Geocode a US address via the Google Geocoding REST API (fetch, no SDK).
 *
 * - Returns `null` for a well-formed request Google could not resolve
 *   (`ZERO_RESULTS`) — not every address geocodes, and that is not an
 *   error.
 * - Throws `GeocodeUnavailableError` when `GOOGLE_MAPS_KEY` is absent.
 * - Rethrows on any transport/HTTP/non-OK-status failure (timeout at 5s,
 *   included via `AbortSignal.timeout`) — retry policy belongs to the
 *   caller (Inngest step retries), not this function.
 */
export async function geocodeAddress(input: GeocodeAddressInput): Promise<GeocodeResult | null> {
  if (!hasIntegration("googleMaps")) {
    throw new GeocodeUnavailableError();
  }

  const url = new URL(GEOCODE_ENDPOINT);
  url.searchParams.set("address", formatAddress(input));
  url.searchParams.set("key", env.GOOGLE_MAPS_KEY as string);

  const response = await fetch(url.toString(), { signal: AbortSignal.timeout(TIMEOUT_MS) });
  if (!response.ok) {
    throw new Error(`geocodeAddress: Google Geocoding API responded ${response.status}`);
  }

  const payload = (await response.json()) as {
    status: string;
    results?: Array<{
      geometry?: { location?: { lat: number; lng: number }; location_type?: string };
    }>;
  };

  if (payload.status === "ZERO_RESULTS") {
    return null;
  }
  if (payload.status !== "OK") {
    throw new Error(`geocodeAddress: Google Geocoding API status ${payload.status}`);
  }

  const location = payload.results?.[0]?.geometry?.location;
  if (!location) {
    return null;
  }

  return {
    lat: location.lat,
    lng: location.lng,
    confidence: payload.results?.[0]?.geometry?.location_type ?? "UNKNOWN",
  };
}
