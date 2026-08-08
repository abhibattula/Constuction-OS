"use client";

import { useRef, useState, type ChangeEvent } from "react";
import { useRouter } from "next/navigation";
import { addPhotoAction } from "./actions";

interface PhotoUploaderProps {
  propertyId: string;
}

interface PresignResponse {
  uploadUrl: string;
  storageKey: string;
}

/**
 * Client uploader for property photos (T030: "photo upload uses the
 * existing /api/uploads presign flow — a simple client uploader component
 * is in scope"). Three steps, no bytes ever pass through our own server:
 *   1. POST /api/uploads -> { uploadUrl, storageKey } (presigned R2 PUT)
 *   2. PUT the file straight to `uploadUrl`
 *   3. call the `addPhotoAction` server action to persist `storageKey`
 * This is inherently a client-only affordance (progressive enhancement
 * doesn't apply to direct-to-storage uploads) — the rest of the page works
 * without JS; only "add a photo" requires it.
 */
export function PhotoUploader({ propertyId }: PhotoUploaderProps) {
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
        body: JSON.stringify({
          filename: file.name,
          contentType: file.type,
          sizeBytes: file.size,
          purpose: "photo",
        }),
      });
      if (!presignResponse.ok) {
        const body: { error?: string } = await presignResponse.json().catch(() => ({}));
        throw new Error(body.error ?? "Could not get an upload URL.");
      }
      const { uploadUrl, storageKey } = (await presignResponse.json()) as PresignResponse;

      const putResponse = await fetch(uploadUrl, {
        method: "PUT",
        headers: { "Content-Type": file.type },
        body: file,
      });
      if (!putResponse.ok) {
        throw new Error("Upload to storage failed.");
      }

      await addPhotoAction(propertyId, storageKey);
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
        Add a photo
        <input
          ref={inputRef}
          type="file"
          accept="image/*"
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
