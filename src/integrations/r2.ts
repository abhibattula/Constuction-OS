// SERVER-ONLY MODULE: reads R2 credentials (secrets) via src/lib/env.ts.
// Under plain Vitest/Node the `server-only` specifier is aliased to an
// empty stub — see vitest.config.ts.
import "server-only";

import { PutObjectCommand, S3Client } from "@aws-sdk/client-s3";
import { getSignedUrl } from "@aws-sdk/s3-request-presigner";
import { env, hasIntegration } from "@/lib/env";

/** Presigned upload URLs expire in 15 minutes by default — long enough for a slow mobile upload, short enough to not linger as a live credential. */
const DEFAULT_EXPIRES_IN_SECONDS = 15 * 60;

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
  });
  return getSignedUrl(client, command, {
    expiresIn: params.expiresInSeconds ?? DEFAULT_EXPIRES_IN_SECONDS,
  });
}
