/**
 * R2 storage-key tenant boundary (polish audit C2). The shared R2 bucket
 * has NO row-level security — the `${companyId}/${purpose}/${uuid}-name`
 * prefix minted by POST /api/uploads (src/app/api/uploads/route.ts) is the
 * ONLY tenant isolation objects get. Any server code that persists or
 * dereferences a CLIENT-SUPPLIED key must therefore verify the key sits
 * under the calling tenant's own prefix, or a stolen/enumerated key (they
 * are published verbatim in the export bundle's media manifest and in
 * audit_log rows — keys are NOT secrets) becomes a cross-tenant read of
 * another company's CSVs, photos, or signed contract documents.
 *
 * Pure module — no env, no DB — so the guard is trivially unit-testable
 * and importable from any layer.
 */

/** The upload purposes POST /api/uploads mints (plus `export`, minted server-side by the export builder). */
export const STORAGE_KEY_PURPOSES = ["photo", "import", "logo", "document", "export"] as const;
export type StorageKeyPurpose = (typeof STORAGE_KEY_PURPOSES)[number];

export class StorageKeyError extends Error {
  readonly code = "foreign_storage_key";
  constructor(message = "This file reference does not belong to your company.") {
    super(message);
    this.name = "StorageKeyError";
  }
}

/**
 * Throws `StorageKeyError` unless `key` matches
 * `^${companyId}/(<allowed purpose>)/<non-empty rest>`. Call this BEFORE
 * persisting any client-supplied storage key (import batches, property
 * photos, logos) and again at the R2 boundary itself (src/integrations/
 * r2.ts) as belt-and-suspenders — a future call site that forgets the
 * domain-layer check still cannot cross the tenant prefix.
 */
export function assertOwnedStorageKey(
  companyId: string,
  key: string,
  allowedPurposes: readonly StorageKeyPurpose[] = STORAGE_KEY_PURPOSES,
): void {
  if (!companyId || !key) {
    throw new StorageKeyError();
  }
  const segments = key.split("/");
  // [companyId, purpose, ...rest] — rest must be non-empty and the key must
  // not smuggle traversal segments past a prefix check.
  if (segments.length < 3) {
    throw new StorageKeyError();
  }
  if (segments[0] !== companyId) {
    throw new StorageKeyError();
  }
  if (!(allowedPurposes as readonly string[]).includes(segments[1]!)) {
    throw new StorageKeyError();
  }
  if (segments.slice(2).join("/").length === 0 || segments.includes("..") || segments.includes(".")) {
    throw new StorageKeyError();
  }
}
