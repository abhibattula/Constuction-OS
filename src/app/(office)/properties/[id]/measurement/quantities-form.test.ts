/**
 * The measurement form posts ONE pitch (review finding 5).
 *
 * This file exists to make a NEGATIVE claim testable. The form briefly
 * carried two controls for the same physical fact — "Predominant pitch"
 * (`predominantPitch`) and "Pitch rise" (`pitchRise`) — posted
 * independently, persisted independently, with nothing reconciling them and
 * `buildFormulaValues` preferring the numeric one. An estimator correcting
 * the pitch to 4/12 re-posted a backfilled rise of 10 alongside it and
 * billed $500 of steep-slope labor on a walk-on roof.
 *
 * A `"use server"` module can only export async functions, so the schema
 * was split out of `actions.ts` specifically so this could be asserted.
 *
 * Pure module, no env, no DB.
 */
import { describe, expect, it } from "vitest";
import { QUANTITY_FORM_FIELDS, quantitiesFormSchema, readQuantities } from "./quantities-form";

function formDataOf(entries: Record<string, string>): FormData {
  const data = new FormData();
  for (const [key, value] of Object.entries(entries)) data.append(key, value);
  return data;
}

describe("the measurement form offers exactly one pitch control", () => {
  it("does not declare a `pitchRise` field at all", () => {
    expect(QUANTITY_FORM_FIELDS).toContain("predominantPitch");
    expect(QUANTITY_FORM_FIELDS).not.toContain("pitchRise");
    expect(Object.keys(quantitiesFormSchema.shape)).not.toContain("pitchRise");
  });

  it("IGNORES a `pitchRise` posted by anything else on the page", () => {
    // Defence in depth against the exact regression: even a stale field, a
    // browser autofill or a hand-crafted POST cannot get a second pitch
    // into the patch, because the reader takes its field list from the
    // schema rather than from the request.
    const patch = readQuantities(formDataOf({ predominantPitch: "4/12", pitchRise: "10", squares: "20" }));
    expect(patch).not.toHaveProperty("pitchRise");
    expect(patch.predominantPitch).toBe("4/12");
    expect(patch.squares).toBe(20);
  });

  it("reads every other declared field, and turns a blank into null rather than zero", () => {
    const patch = readQuantities(formDataOf({ predominantPitch: "", squares: "", layerCount: "2", stories: "" }));
    expect(patch.predominantPitch).toBeNull();
    expect(patch.squares).toBeNull();
    expect(patch.stories).toBeNull();
    expect(patch.layerCount).toBe(2);
  });

  it("posts a patch key for EVERY declared field, so an untouched control still says what it holds", () => {
    const patch = readQuantities(formDataOf({}));
    for (const field of QUANTITY_FORM_FIELDS) {
      expect(Object.hasOwn(patch, field), `${field} is present in the patch`).toBe(true);
    }
  });

  it("bounds access_rating client-side so a CHECK violation never reaches a contractor as a 500", () => {
    expect(() => readQuantities(formDataOf({ accessRating: "9" }))).toThrow();
    expect(readQuantities(formDataOf({ accessRating: "5" })).accessRating).toBe(5);
  });
});
