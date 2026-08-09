"use client";

import { useRef, useState, type ChangeEvent } from "react";
import { useRouter } from "next/navigation";
import { createPriceBookImportBatchAction } from "./actions";

interface PresignResponse {
  uploadUrl: string;
  storageKey: string;
}

/**
 * Client uploader for the price-book CSV import (T068), same three-step
 * shape as src/app/(office)/properties/[id]/measurement/photo-uploader.tsx:
 * presign (POST /api/uploads, purpose "import") -> PUT straight to R2 ->
 * a server action that records the storage key. Content type is always
 * sent as `text/csv` regardless of what the browser sniffs for the
 * selected file (Windows sometimes reports .csv as
 * `application/vnd.ms-excel`) — this uploader only ever offers CSV, so
 * there is nothing else it could legitimately be.
 */
export function CsvUploader() {
  const inputRef = useRef<HTMLInputElement>(null);
  const router = useRouter();
  const [status, setStatus] = useState<"idle" | "uploading">("idle");
  const [error, setError] = useState<string | null>(null);

  async function handleChange(event: ChangeEvent<HTMLInputElement>): Promise<void> {
    const file = event.target.files?.[0];
    if (!file) return;

    setStatus("uploading");
    setError(null);
    try {
      const presignResponse = await fetch("/api/uploads", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ filename: file.name, contentType: "text/csv", sizeBytes: file.size, purpose: "import" }),
      });
      if (!presignResponse.ok) {
        const body: { error?: string } = await presignResponse.json().catch(() => ({}));
        throw new Error(body.error ?? "Could not get an upload URL.");
      }
      const { uploadUrl, storageKey } = (await presignResponse.json()) as PresignResponse;

      const putResponse = await fetch(uploadUrl, {
        method: "PUT",
        headers: { "Content-Type": "text/csv" },
        body: file,
      });
      if (!putResponse.ok) {
        throw new Error("Upload to storage failed.");
      }

      const result = await createPriceBookImportBatchAction(storageKey);
      if ("error" in result) {
        throw new Error(result.error);
      }
      router.push(`/settings/price-book/import?batchId=${result.batchId}`);
      router.refresh();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Upload failed.");
    } finally {
      setStatus("idle");
      if (inputRef.current) {
        inputRef.current.value = "";
      }
    }
  }

  return (
    <div className="flex flex-col gap-2">
      <label className="flex flex-col gap-1 text-sm">
        Upload a price book CSV
        <input
          ref={inputRef}
          type="file"
          accept=".csv,text/csv"
          onChange={handleChange}
          disabled={status === "uploading"}
          className="text-sm"
        />
      </label>
      {status === "uploading" && <p className="text-xs text-foreground/60">Uploading…</p>}
      {error && (
        <p role="alert" className="text-xs text-red-700">
          {error}
        </p>
      )}
    </div>
  );
}
