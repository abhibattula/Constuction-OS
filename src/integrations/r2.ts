// SERVER-ONLY MODULE: reads R2 credentials (secrets) via src/lib/env.ts.
// Under plain Vitest/Node the `server-only` specifier is aliased to an
// empty stub — see vitest.config.ts.
import "server-only";

import { GetObjectCommand, PutObjectCommand, S3Client } from "@aws-sdk/client-s3";
import { getSignedUrl } from "@aws-sdk/s3-request-presigner";
import { env, hasIntegration } from "@/lib/env";
import { captureError } from "@/lib/observability";
import { StorageKeyError } from "@/lib/storage-keys";

/**
 * THE BUCKET IS PRIVATE BY DESIGN (fix round 1, review finding 1 — do not
 * regress this). One shared bucket holds EVERY tenant's objects with the
 * `companyId/` key prefix as the only isolation, and storage keys are not
 * secrets (they appear in audit rows and, pre-redaction, appeared in export
 * bundles). R2's public-access feature is per BUCKET, so any public URL
 * base would turn every known key into an anonymous cross-tenant read of
 * photos, CSVs, signed contracts, and export bundles — C2's exact attack.
 * There is therefore no R2_PUBLIC_URL anywhere: every read path is either
 * a server-side SDK GET or a SHORT-LIVED presigned GET minted at render
 * time (`presignMediaUrl` below), both of which assert the tenant prefix.
 */

/**
 * Tenant boundary at the R2 edge (polish audit C2): every object
 * read/write/presign below requires the calling tenant's `companyId` and
 * refuses any key outside that tenant's own prefix. The shared bucket has
 * no RLS — the key prefix IS the isolation — so this belt-and-suspenders
 * check means a future call site that forgets the domain-layer
 * `assertOwnedStorageKey` still cannot dereference another tenant's
 * objects. (Purpose-segment validation stays at the domain layer, which
 * knows which purpose it expects; this edge check is prefix-only.)
 */
function assertKeyWithinTenantPrefix(companyId: string, key: string): void {
  if (!companyId || !key.startsWith(`${companyId}/`)) {
    throw new StorageKeyError(`r2: key does not belong to company ${companyId}`);
  }
}

/** Presigned upload URLs expire in 15 minutes by default — long enough for a slow mobile upload, short enough to not linger as a live credential. */
const DEFAULT_EXPIRES_IN_SECONDS = 15 * 60;

/** Presigned download URLs (export bundles, data-model.md export_job) default to a 7-day expiry (binding decision 5: "presigned GET (7-day expiry)") — long enough that an owner who requests an export doesn't have to grab it same-day, short enough that a leaked link doesn't stay live as a permanent credential. */
const DEFAULT_DOWNLOAD_EXPIRES_IN_SECONDS = 7 * 24 * 60 * 60;

/**
 * R2 is S3-compatible (research.md D12): the AWS SDK works unmodified
 * against R2's endpoint, just pointed at `<account>.r2.cloudflarestorage.com`
 * with `region: "auto"`. A fresh client is constructed per call rather than
 * memoized module-level — presigning is infrequent (one call per upload
 * grant), and this keeps the module trivially testable (no singleton state
 * to reset between tests, unlike src/db/client.ts's `getDb()`).
 */
function buildClient(): S3Client {
  if (!hasIntegration("r2")) {
    throw new Error('buildClient(): R2 is not configured — gate call sites with hasIntegration("r2").');
  }
  return new S3Client({
    region: "auto",
    endpoint: `https://${env.R2_ACCOUNT_ID}.r2.cloudflarestorage.com`,
    credentials: {
      accessKeyId: env.R2_ACCESS_KEY_ID as string,
      secretAccessKey: env.R2_SECRET_ACCESS_KEY as string,
    },
  });
}

export interface PresignUploadParams {
  /** Full object key within the bucket — callers are responsible for a company-prefixed, collision-resistant key (see src/app/api/uploads/route.ts). */
  key: string;
  contentType: string;
  /**
   * REQUIRED (polish audit I9): signed into the presigned PUT as
   * `Content-Length`, so the upload must match this size EXACTLY — S3/R2
   * reject a PUT whose body differs from the signed header. Previously the
   * route validated `sizeBytes` against its limit and then discarded it,
   * so the presigned URL imposed no size limit at all and any
   * authenticated user could PUT arbitrarily large objects on the
   * platform's storage bill.
   */
  sizeBytes: number;
  expiresInSeconds?: number;
}

/**
 * A presigned `PutObject` URL the client can upload directly to (no bytes
 * pass through this app's server). Throws if R2 is not configured — call
 * sites (src/app/api/uploads/route.ts) MUST gate on `hasIntegration("r2")`
 * first and respond 503 instead of calling this.
 */
export async function presignUpload(params: PresignUploadParams): Promise<string> {
  const client = buildClient();
  const command = new PutObjectCommand({
    Bucket: env.R2_BUCKET_NAME,
    Key: params.key,
    ContentType: params.contentType,
    ContentLength: params.sizeBytes,
  });
  return getSignedUrl(client, command, {
    expiresIn: params.expiresInSeconds ?? DEFAULT_EXPIRES_IN_SECONDS,
    // Fix round 1, review finding 3: setting ContentType on the command
    // alone does NOT sign it — the presigner emitted
    // `X-Amz-SignedHeaders=content-length;host`, leaving Content-Type
    // entirely unconstrained on the PUT (the route's allowlist was
    // advisory only). Forcing it into signableHeaders makes R2 reject any
    // upload whose Content-Type differs from what the route validated —
    // proven against the REAL presigner in r2.signed-headers.test.ts,
    // which asserts on the emitted X-Amz-SignedHeaders rather than on
    // what was handed to PutObjectCommand (the layer that turned out not
    // to matter).
    signableHeaders: new Set(["content-type", "content-length", "host"]),
  });
}

/**
 * Fetch a previously-uploaded object's body as UTF-8 text (T067/T068's
 * import pipeline: the client presigned-PUTs a CSV straight to R2 —
 * `import_batch.file_url` records only the storage key — and this is how
 * the server reads it back to parse). Throws (not configured, or the object
 * doesn't exist) rather than returning a sentinel — callers are already
 * inside a job/domain-error path that turns a thrown error into a `failed`
 * status, same discipline `presignUpload` follows.
 */
export async function getObjectText(key: string, companyId: string): Promise<string> {
  // Polish audit C2: the key must sit under the calling tenant's own prefix.
  assertKeyWithinTenantPrefix(companyId, key);
  const client = buildClient();
  const response = await client.send(new GetObjectCommand({ Bucket: env.R2_BUCKET_NAME, Key: key }));
  if (!response.Body) {
    throw new Error(`getObjectText: object ${key} has no body.`);
  }
  return response.Body.transformToString("utf-8");
}

export interface UploadObjectParams {
  key: string;
  body: Buffer | Uint8Array;
  contentType: string;
  /** The owning tenant — the key must sit under `${companyId}/` (polish audit C2). */
  companyId: string;
}

/**
 * Direct server-side upload (as opposed to `presignUpload`'s client-side
 * grant) — used by the export bundle builder (T071), which assembles the
 * ZIP entirely in memory server-side and has real bytes to hand R2 directly,
 * with no browser leg involved.
 */
export async function uploadObject(params: UploadObjectParams): Promise<void> {
  assertKeyWithinTenantPrefix(params.companyId, params.key);
  const client = buildClient();
  await client.send(
    new PutObjectCommand({
      Bucket: env.R2_BUCKET_NAME,
      Key: params.key,
      Body: params.body,
      ContentType: params.contentType,
    }),
  );
}

/** TTL for render-time media links (logos on the public share page / lead form, property photos). Short — a page's imgs load right after render; a leaked URL should die quickly. */
export const MEDIA_URL_TTL_SECONDS = 15 * 60;

/**
 * Render-time media URL for an R2 storage key (fix round 1, review finding
 * 1): a SHORT-LIVED presigned GET, minted server-side by the page that
 * renders the `<img>` — including the sessionless public surfaces (share
 * page, hosted lead form), which are server-rendered and know the owning
 * company from the row they already resolved. Returns `null` (render no
 * image) when:
 *   - the key is empty,
 *   - R2 is unconfigured (zero-env dev),
 *   - the value is a legacy absolute URL from the removed R2_PUBLIC_URL
 *     era (the bucket is private now, so those URLs are dead — re-upload
 *     the asset to fix; refusing to presign them keeps the tenant-prefix
 *     assertion meaningful), or
 *   - presigning fails (captured, never crashes a public page).
 */
export async function presignMediaUrl(companyId: string, key: string | null | undefined): Promise<string | null> {
  if (!key) return null;
  if (/^https?:\/\//i.test(key)) return null;
  if (!hasIntegration("r2")) return null;
  try {
    return await presignDownload({ key, companyId, expiresInSeconds: MEDIA_URL_TTL_SECONDS });
  } catch (error) {
    captureError(error, { stage: "presign-media-url", companyId });
    return null;
  }
}

export interface PresignDownloadParams {
  key: string;
  expiresInSeconds?: number;
  /** The owning tenant — the key must sit under `${companyId}/` (polish audit C2). */
  companyId: string;
}

/**
 * A presigned `GetObject` URL (export bundle delivery, T071/FR-018) —
 * defaults to a 7-day expiry (see `DEFAULT_DOWNLOAD_EXPIRES_IN_SECONDS`).
 */
export async function presignDownload(params: PresignDownloadParams): Promise<string> {
  assertKeyWithinTenantPrefix(params.companyId, params.key);
  const client = buildClient();
  const command = new GetObjectCommand({ Bucket: env.R2_BUCKET_NAME, Key: params.key });
  return getSignedUrl(client, command, {
    expiresIn: params.expiresInSeconds ?? DEFAULT_DOWNLOAD_EXPIRES_IN_SECONDS,
  });
}
