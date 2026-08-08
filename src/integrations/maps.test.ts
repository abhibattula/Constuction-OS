/**
 * Maps integration (T023): Google Geocoding REST parsing + the unavailable
 * path, entirely mocked — no network, no live API key. `fetch` and
 * `@/lib/env` are both mocked so this proves `geocodeAddress`'s own
 * control flow (result parsing, ZERO_RESULTS, non-OK statuses, the
 * not-configured guard, the 5s abort signal) without a live Google Maps key.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const { mockEnv, mockHasIntegration, fetchMock } = vi.hoisted(() => {
  const env = { GOOGLE_MAPS_KEY: undefined as string | undefined };
  const hasIntegration = vi.fn((name: string) => name === "googleMaps" && Boolean(env.GOOGLE_MAPS_KEY));
  return { mockEnv: env, mockHasIntegration: hasIntegration, fetchMock: vi.fn() };
});

vi.mock("@/lib/env", () => ({ env: mockEnv, hasIntegration: mockHasIntegration }));
vi.stubGlobal("fetch", fetchMock);

import { GeocodeUnavailableError, geocodeAddress } from "./maps";

const ADDRESS = { line1: "1 Main St", city: "Springfield", state: "IL", zip: "62704" };

beforeEach(() => {
  vi.clearAllMocks();
  mockEnv.GOOGLE_MAPS_KEY = undefined;
});

describe("geocodeAddress — unavailable path", () => {
  it("throws GeocodeUnavailableError when GOOGLE_MAPS_KEY is absent, without calling fetch", async () => {
    await expect(geocodeAddress(ADDRESS)).rejects.toBeInstanceOf(GeocodeUnavailableError);
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe("geocodeAddress — parsing", () => {
  beforeEach(() => {
    mockEnv.GOOGLE_MAPS_KEY = "test-key";
  });

  it("parses a successful response into lat/lng/confidence", async () => {
    fetchMock.mockResolvedValue({
      ok: true,
      json: async () => ({
        status: "OK",
        results: [{ geometry: { location: { lat: 39.799, lng: -89.644 }, location_type: "ROOFTOP" } }],
      }),
    });
    const result = await geocodeAddress(ADDRESS);
    expect(result).toEqual({ lat: 39.799, lng: -89.644, confidence: "ROOFTOP" });
  });

  it("returns null on ZERO_RESULTS", async () => {
    fetchMock.mockResolvedValue({ ok: true, json: async () => ({ status: "ZERO_RESULTS" }) });
    await expect(geocodeAddress(ADDRESS)).resolves.toBeNull();
  });

  it("throws on a non-OK HTTP response", async () => {
    fetchMock.mockResolvedValue({ ok: false, status: 500, json: async () => ({}) });
    await expect(geocodeAddress(ADDRESS)).rejects.toThrow(/500/);
  });

  it("throws on a non-OK Google API status", async () => {
    fetchMock.mockResolvedValue({ ok: true, json: async () => ({ status: "REQUEST_DENIED" }) });
    await expect(geocodeAddress(ADDRESS)).rejects.toThrow(/REQUEST_DENIED/);
  });

  it("builds the request URL from the address parts and the configured key", async () => {
    fetchMock.mockResolvedValue({ ok: true, json: async () => ({ status: "ZERO_RESULTS" }) });
    await geocodeAddress(ADDRESS);
    const [calledUrl] = fetchMock.mock.calls[0] as [string, RequestInit];
    const url = new URL(calledUrl);
    expect(url.origin + url.pathname).toBe("https://maps.googleapis.com/maps/api/geocode/json");
    expect(url.searchParams.get("key")).toBe("test-key");
    expect(url.searchParams.get("address")).toBe("1 Main St, Springfield, IL, 62704");
  });

  it("passes a timeout abort signal", async () => {
    fetchMock.mockResolvedValue({ ok: true, json: async () => ({ status: "ZERO_RESULTS" }) });
    await geocodeAddress(ADDRESS);
    const [, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(init.signal).toBeInstanceOf(AbortSignal);
  });
});
