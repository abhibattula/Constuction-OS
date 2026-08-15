/**
 * Version guard pure-function tests (T055). Integration coverage of the
 * guard actually wired into `createProposal` (the already_contracted block,
 * and that expired/declined stay freely supersedable) lives in
 * src/modules/proposal/index.test.ts, next to every other `createProposal`
 * behavior — this file is only the I/O-free classification logic.
 */
import { describe, expect, it } from "vitest";
import { CONTRACTED_PROPOSAL_STATUSES, contractedStatusPhrase, findContractedProposal, isContractedStatus } from "./versions";
import { PROPOSAL_STATUSES, type ProposalStatus } from "@/db/schema/proposal";

describe("contractedStatusPhrase", () => {
  it("never puts a raw column value in a sentence a human reads", () => {
    for (const status of CONTRACTED_PROPOSAL_STATUSES) {
      // `signed` happens to be an ordinary English word; `deposit_paid` is
      // the one that gave the game away. No snake_case reaches a reader.
      expect(contractedStatusPhrase(status)).not.toMatch(/_/);
    }
  });

  it("distinguishes a signed contract from one whose deposit has been paid", () => {
    expect(contractedStatusPhrase("signed")).toBe("a signed contract");
    expect(contractedStatusPhrase("deposit_paid")).toBe("a signed contract with its deposit paid");
  });
});

describe("isContractedStatus", () => {
  it("is true for signed and deposit_paid", () => {
    expect(isContractedStatus("signed")).toBe(true);
    expect(isContractedStatus("deposit_paid")).toBe(true);
  });

  it("is false for every other proposal status", () => {
    const nonContracted = PROPOSAL_STATUSES.filter(
      (s) => !(CONTRACTED_PROPOSAL_STATUSES as readonly ProposalStatus[]).includes(s),
    );
    expect(nonContracted).toEqual(
      expect.arrayContaining(["draft", "sent", "viewed", "option_selected", "expired", "declined", "superseded"]),
    );
    for (const status of nonContracted) {
      expect(isContractedStatus(status)).toBe(false);
    }
  });
});

describe("findContractedProposal", () => {
  it("returns undefined when no existing row is contracted", () => {
    const existing = [
      { id: "a", status: "draft" as const },
      { id: "b", status: "expired" as const },
      { id: "c", status: "declined" as const },
    ];
    expect(findContractedProposal(existing)).toBeUndefined();
  });

  it("finds a signed row", () => {
    const existing = [
      { id: "a", status: "draft" as const },
      { id: "b", status: "signed" as const },
    ];
    expect(findContractedProposal(existing)).toEqual({ id: "b", status: "signed" });
  });

  it("finds a deposit_paid row", () => {
    const existing = [{ id: "a", status: "deposit_paid" as const }];
    expect(findContractedProposal(existing)).toEqual({ id: "a", status: "deposit_paid" });
  });

  it("returns the FIRST contracted row when (implausibly) more than one exists", () => {
    const existing = [
      { id: "a", status: "signed" as const },
      { id: "b", status: "deposit_paid" as const },
    ];
    expect(findContractedProposal(existing)).toEqual({ id: "a", status: "signed" });
  });

  it("returns undefined for an empty list", () => {
    expect(findContractedProposal([])).toBeUndefined();
  });
});
