"use client";

import { useId, useRef, useState, type ChangeEvent } from "react";
import { useRouter } from "next/navigation";
import { Announce, FieldError } from "@/app/_ui/live";
import { setLogoAction } from "./actions";

interface PresignResponse {
  uploadUrl: string;
  storageKey: string;
}

/**
 * Client uploader for the company logo (T088), same three-step direct-to-R2
 * flow as src/app/(office)/properties/[id]/measurement/photo-uploader.tsx,
 * with `purpose: "logo"` and `setLogoAction` as the persist step.
 */
export function LogoUploader() {
  const inputRef = useRef<HTMLInputElement>(null);
  const router = useRouter();
  const [status, setStatus] = useState<"idle" | "uploading">("idle");
  const [error, setError] = useState<string | null>(null);
  const errorId = useId();

  async function handleChange(event: ChangeEvent<HTMLInputElement>): Promise<void> {
    const file = event.target.files?.[0];
    if (!file) return;

    setStatus("uploading");
    setError(null);
    try {
      const presignResponse = await fetch("/api/uploads", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ filename: file.name, contentType: file.type, sizeBytes: file.size, purpose: "logo" }),
      });
      if (!presignResponse.ok) {
        const body: { error?: string } = await presignResponse.json().catch(() => ({}));
        throw new Error(body.error ?? "Could not get an upload URL.");
      }
      const { uploadUrl, storageKey } = (await presignResponse.json()) as PresignResponse;

      const putResponse = await fetch(uploadUrl, { method: "PUT", headers: { "Content-Type": file.type }, body: file });
      if (!putResponse.ok) {
        throw new Error("Upload to storage failed.");
      }

      await setLogoAction(storageKey);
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
      <label className="flex flex-col gap-1">
        <span className="t-label text-ink-soft">Logo</span>
        <input
          ref={inputRef}
          type="file"
          accept="image/*"
          onChange={handleChange}
          disabled={status === "uploading"}
          aria-describedby={error ? errorId : undefined}
          className="t-field t-tap py-2"
        />
      </label>
      <Announce>
        {status === "uploading" ? (
          <p className="t-data text-xs text-ink-soft">Uploading…</p>
        ) : error ? (
          <FieldError id={errorId}>{error}</FieldError>
        ) : null}
      </Announce>
    </div>
  );
}
