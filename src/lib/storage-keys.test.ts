/**
 * R2 storage-key tenant boundary (polish audit C2) — pure guard, no DB.
 * The shared bucket has no RLS; `assertOwnedStorageKey` is the ONLY thing
 * standing between a client-supplied key (keys are published verbatim in
 * export bundles and audit rows — they are not secrets) and a cross-tenant
 * object read.
 */
import { describe, expect, it } from "vitest";
import { assertOwnedStorageKey, StorageKeyError } from "./storage-keys";

const COMPANY = "11111111-1111-4111-8111-111111111111";
const OTHER = "22222222-2222-4222-8222-222222222222";

describe("assertOwnedStorageKey", () => {
  it("accepts a well-formed key under the tenant's own prefix", () => {
    expect(() => assertOwnedStorageKey(COMPANY, `${COMPANY}/photo/abc-roof.jpg`)).not.toThrow();
    expect(() => assertOwnedStorageKey(COMPANY, `${COMPANY}/import/abc-book.csv`, ["import"])).not.toThrow();
  });

  it("rejects another tenant's key", () => {
    expect(() => assertOwnedStorageKey(COMPANY, `${OTHER}/photo/abc.jpg`)).toThrow(StorageKeyError);
  });

  it("rejects a purpose outside the allowed set", () => {
    expect(() => assertOwnedStorageKey(COMPANY, `${COMPANY}/photo/abc.jpg`, ["import"])).toThrow(StorageKeyError);
    expect(() => assertOwnedStorageKey(COMPANY, `${COMPANY}/not-a-purpose/abc.jpg`)).toThrow(StorageKeyError);
  });

  it("rejects malformed / traversal-shaped keys", () => {
    expect(() => assertOwnedStorageKey(COMPANY, "")).toThrow(StorageKeyError);
    expect(() => assertOwnedStorageKey(COMPANY, COMPANY)).toThrow(StorageKeyError);
    expect(() => assertOwnedStorageKey(COMPANY, `${COMPANY}/photo/`)).toThrow(StorageKeyError);
    expect(() => assertOwnedStorageKey(COMPANY, `${COMPANY}/photo/../${OTHER}/photo/x.jpg`)).toThrow(StorageKeyError);
    // A prefix that merely STARTS with the company id but is a different id.
    expect(() => assertOwnedStorageKey(COMPANY, `${COMPANY}extra/photo/x.jpg`)).toThrow(StorageKeyError);
  });

  it("rejects an empty companyId outright (never a wildcard)", () => {
    expect(() => assertOwnedStorageKey("", `${COMPANY}/photo/x.jpg`)).toThrow(StorageKeyError);
  });
});
