/**
 * T071 — the bid package detail page, RENDERED. What this page is FOR is
 * surfacing the states the domain refuses on: the readiness blockers
 * (including the deliberate compliance refusal that stands until group I),
 * the delivery history's believed-sent/failed pair (FR-029e), FR-028a's
 * post-submission prompt, and the reopen path for a missed deadline.
 */
import type { ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { BidPackageDetail, BidSubmissionReadiness } from "@/modules/bidding";

const h = vi.hoisted(() => ({
  requireSession: vi.fn(),
  getBidPackageDetail: vi.fn(),
  getBidSubmissionReadiness: vi.fn(),
  listEstimates: vi.fn(),
  notFound: vi.fn(() => {
    throw new Error("notFound()");
  }),
}));

vi.mock("next/navigation", () => ({ notFound: h.notFound }));
vi.mock("next/link", () => ({
  default: ({ href, children }: { href: string; children: ReactNode }) => <a href={String(href)}>{children}</a>,
}));
vi.mock("@/lib/auth", () => ({
  AuthError: class AuthError extends Error {},
  requireSession: h.requireSession,
}));
vi.mock("@/lib/env", () => ({ hasIntegration: () => true }));
vi.mock("@/modules/bidding", async () => {
  const actual = await vi.importActual<typeof import("@/modules/bidding")>("@/modules/bidding");
  return {
    ...actual,
    getBidPackageDetail: h.getBidPackageDetail,
    getBidSubmissionReadiness: h.getBidSubmissionReadiness,
  };
});
vi.mock("@/modules/estimate", async () => {
  const actual = await vi.importActual<typeof import("@/modules/estimate")>("@/modules/estimate");
  return { ...actual, listEstimates: h.listEstimates };
});
vi.mock("./actions", () => ({
  acknowledgeAddendumAction: async () => {},
  addScopeStatementAction: async () => {},
  attachEstimateAction: async () => {},
  beginBiddingAction: async () => {},
  moveScopeStatementAction: async () => {},
  recordAddendumAction: async () => {},
  recordBidNoBidAction: async () => {},
  recordOutcomeAction: async () => {},
  recordSubcontractAction: async () => {},
  removeScopeStatementAction: async () => {},
  reopenMissedBidPackageAction: async () => {},
  resendBidEmailAction: async () => {},
  submitBidAction: async () => {},
  updateScopeStatementAction: async () => {},
}));

const { default: BidPackagePage } = await import("./page");
const { BidDomainError } = await import("@/modules/bidding");

const PACKAGE_ID = "11111111-1111-4111-8111-111111111111";

function detailFixture(overrides: {
  status?: BidPackageDetail["package"]["status"];
  addenda?: BidPackageDetail["addenda"];
  deliveries?: BidPackageDetail["deliveries"];
  submittedAt?: Date | null;
  complianceWarnings?: BidPackageDetail["complianceWarnings"];
} = {}): BidPackageDetail {
  const status = overrides.status ?? "priced";
  return {
    package: {
      id: PACKAGE_ID,
      companyId: "company-1",
      createdAt: new Date("2026-08-01T00:00:00Z"),
      updatedAt: new Date("2026-08-01T00:00:00Z"),
      estimateId: "estimate-1",
      leadId: null,
    opportunityId: null,
      generalContractorName: "Turner Construction",
      projectName: "Riverside parking structure",
      officialUrl: null,
      dueAt: new Date("2026-10-01T14:00:00.000Z"),
      status,
      bidNoBidReason: null,
      submittedAt: overrides.submittedAt ?? null,
      submittedBy: overrides.submittedAt ? "user-1" : null,
      outcome: null,
      outcomeRecordedAt: null,
      subcontractValueCents: null,
      subcontractExecutedOn: null,
      createdBy: "user-1",
    },
    estimate: {
      id: "estimate-1",
      revision: 2,
      status: "approved",
    } as never,
    scope: {
      inclusion: [],
      exclusion: [
        {
          id: "scope-1",
          companyId: "company-1",
          createdAt: new Date("2026-08-01T00:00:00Z"),
          updatedAt: new Date("2026-08-01T00:00:00Z"),
          bidPackageId: PACKAGE_ID,
          kind: "exclusion",
          position: 1,
          body: "Structural deck repair beyond 17 lf.",
        },
      ],
      clarification: [],
      assumption: [],
    },
    addenda: overrides.addenda ?? [],
    deliveries: overrides.deliveries ?? [],
    submittedByName: overrides.submittedAt ? "Dana Owner" : null,
    complianceWarnings: overrides.complianceWarnings ?? [],
  };
}

const DELIVERY_ROW = {
  companyId: "company-1",
  createdAt: new Date("2026-09-20T15:00:00Z"),
  updatedAt: new Date("2026-09-20T15:00:00Z"),
  bidPackageId: PACKAGE_ID,
  recipient: "bids@turner.example" as string | null,
  sentAt: new Date("2026-09-20T15:00:00Z"),
  documentHash: "sha256:doc",
  failureReason: null as string | null,
  providerRef: null as string | null,
};

/** The attempt row `submitBid` writes: a PERSON recorded it, the system will send it, no provider outcome yet. */
const DELIVERY_QUEUED = {
  ...DELIVERY_ROW,
  id: "delivery-1",
  method: "email" as const,
  deliveryStatus: "sent" as const,
  sentBy: "user-1" as string | null,
};

/** A download row: a person genuinely took a copy by hand — no provider is ever involved. */
const DELIVERY_DOWNLOAD = {
  ...DELIVERY_ROW,
  id: "delivery-3",
  method: "download" as const,
  recipient: null,
  deliveryStatus: "recorded" as const,
  sentBy: "user-1" as string | null,
};

/** The shipped default until T093: no compliance store to consult, and the gate says so rather than passing. */
const UNVERIFIABLE: BidSubmissionReadiness = {
  ready: false,
  blockers: [
    {
      reason: "compliance_unverifiable",
      subject: "insurance_certificate, additional_insured_endorsement, w9, license",
      detail:
        "This company requires certificate of insurance, additional-insured endorsement, tax identification (W-9), contractor licence to submit a bid, and the compliance document store could not be read to check them. Refusing rather than recording a submission that claims a check nobody performed.",
    },
  ],
};

function visibleText(html: string): string {
  return html
    .replace(/<[^>]*>/g, " ")
    .replace(/&#x27;|&apos;|&#39;/g, "'")
    .replace(/&amp;/g, "&")
    .replace(/\s+/g, " ")
    .trim();
}

beforeEach(() => {
  vi.clearAllMocks();
  h.requireSession.mockResolvedValue({ userId: "user-1", companyId: "company-1", role: "owner_office" });
  h.getBidPackageDetail.mockResolvedValue(detailFixture());
  h.getBidSubmissionReadiness.mockResolvedValue({ ready: true, blockers: [] });
  h.listEstimates.mockResolvedValue([]);
});

async function render(searchParams: Record<string, string> = {}): Promise<string> {
  const element = await BidPackagePage({
    params: Promise.resolve({ id: PACKAGE_ID }),
    searchParams: Promise.resolve(searchParams),
  });
  return renderToStaticMarkup(element as never);
}

describe("the bid package detail page", () => {
  it("surfaces the compliance refusal VERBATIM — the honest reason the submit button refuses when the vault cannot be read", async () => {
    h.getBidSubmissionReadiness.mockResolvedValue(UNVERIFIABLE);

    const text = visibleText(await render());

    expect(text).toContain("Cannot be submitted yet");
    expect(text).toContain("the compliance document store could not be read to check them");
    expect(text).toContain("Refusing rather than recording a submission that claims a check nobody performed");
    // The submit form is still drawn for the owner — the refusal belongs to
    // the domain, and weakening the gate to make the button work is the one
    // move this feature forbids.
    expect(text).toContain("Submit bid");
  });

  it("draws the owner's submit form on a priced package, and only a hand-over notice for the estimator", async () => {
    const owner = visibleText(await render());
    expect(owner).toContain("Submit bid");

    h.requireSession.mockResolvedValue({ userId: "user-2", companyId: "company-1", role: "estimator" });
    h.getBidPackageDetail.mockResolvedValue(detailFixture());
    h.getBidSubmissionReadiness.mockResolvedValue({ ready: true, blockers: [] });
    const estimator = visibleText(await render());
    expect(estimator).not.toContain("Submit bid");
    expect(estimator).toContain("takes the owner/office role");
  });

  it("prints the delivery history with the believed-sent / failed pair distinguishable, and the failure's own reason (FR-029e)", async () => {
    h.getBidPackageDetail.mockResolvedValue(
      detailFixture({
        status: "submitted",
        submittedAt: new Date("2026-09-20T15:00:00Z"),
        deliveries: [
          {
            ...DELIVERY_ROW,
            id: "delivery-2",
            createdAt: new Date("2026-09-20T15:00:10Z"),
            updatedAt: new Date("2026-09-20T15:00:10Z"),
            method: "email",
            sentAt: new Date("2026-09-20T15:00:10Z"),
            deliveryStatus: "failed",
            failureReason: "550 mailbox unavailable",
            sentBy: null,
          },
          DELIVERY_QUEUED,
          DELIVERY_DOWNLOAD,
        ],
      }),
    );

    const html = await render();
    const text = visibleText(html);

    expect(text).toContain("submitted");
    expect(text).toContain("Dana Owner");
    expect(text).toContain("bids@turner.example");
    expect(text).toContain("failed");
    expect(text).toContain("550 mailbox unavailable");
    // The Detail cell labels by what the row IS (G2 review, L6): an email
    // attempt a person recorded is QUEUED — the system is about to send it,
    // and "recorded by hand" would claim the send already happened by hand.
    // A download genuinely is a copy a person took.
    expect(text).toContain("queued for sending");
    expect(text).toContain("recorded by hand");
    // The route back FR-029e leaves open: the download link that records a
    // delivery, and the owner's re-send.
    expect(html).toContain(`/api/bids/${PACKAGE_ID}/document`);
    expect(text).toContain("Re-send by email");
  });

  it("draws no share link, signature request or payment affordance ON THE RENDERED PAGE — the FR-029a check as artifacts, not export names (G2 review, L1)", async () => {
    // The structural net (no-proposal-affordance.test.ts) reads EXPORTED
    // symbol names on the pages, by documented design — so a share link
    // rendered anonymously in the returned JSX passed every detector
    // (review mutation RV04) while the exported form died (RV13). These are
    // the print test's rendered-artifact assertions, on the page a sub
    // actually works from, across the two states with the most controls.
    const states = [
      detailFixture(),
      detailFixture({
        status: "submitted",
        submittedAt: new Date("2026-09-20T15:00:00Z"),
        deliveries: [DELIVERY_QUEUED],
      }),
    ];
    for (const state of states) {
      h.getBidPackageDetail.mockResolvedValue(state);
      const html = await render();
      const text = visibleText(html);
      expect(html).not.toMatch(/share[_-]?token|\/share\//i);
      expect(text).not.toMatch(/\b(deposit|payment|pay now|checkout)\b/i);
      expect(html).not.toContain("docusign");
    }
  });

  it("prompts the FR-028a decision when an addendum arrived after submission, and says honestly that a revised bid cannot be produced yet", async () => {
    h.getBidPackageDetail.mockResolvedValue(
      detailFixture({
        status: "submitted",
        submittedAt: new Date("2026-09-20T15:00:00Z"),
        addenda: [
          {
            id: "addendum-1",
            companyId: "company-1",
            createdAt: new Date("2026-09-21T00:00:00Z"),
            updatedAt: new Date("2026-09-21T00:00:00Z"),
            bidPackageId: PACKAGE_ID,
            number: "3",
            issuedOn: null,
            receivedAt: new Date("2026-09-21T00:00:00Z"),
            summary: "Issued after bids were opened",
            documentStorageKey: null,
            acknowledgedAt: null,
            acknowledgedBy: null,
            requiresReprice: true,
            recordedAfterSubmission: true,
          },
        ],
      }),
    );

    const text = visibleText(await render());

    expect(text).toContain("Addendum arrived after submission");
    expect(text).toContain("The submission stands");
    expect(text).toContain("decide whether to submit a revised bid");
    expect(text).toContain("cannot produce a revised bid yet");
    // The mid-flight machinery is on the same sheet: the unacknowledged
    // count and the re-price chip.
    expect(text).toContain("1 addendum unacknowledged");
    expect(text).toContain("Needs re-pricing");
    expect(text).toContain("Acknowledge");
  });

  it("offers the owner the reopen form on a missed package — new deadline and reason — and everyone else the reason it is owner-only", async () => {
    h.getBidPackageDetail.mockResolvedValue(detailFixture({ status: "missed" }));

    const html = await render();
    expect(visibleText(html)).toContain("Deadline missed");
    expect(html).toContain('name="dueAt"');
    expect(html).toContain('name="reason"');
    expect(visibleText(html)).toContain("Reopen");

    h.requireSession.mockResolvedValue({ userId: "user-2", companyId: "company-1", role: "estimator" });
    h.getBidPackageDetail.mockResolvedValue(detailFixture({ status: "missed" }));
    const estimator = await render();
    expect(estimator).not.toContain('name="dueAt"');
    expect(visibleText(estimator)).toContain("takes the owner/office role");
  });

  it("renders the scope editor with its ordered statements and per-row controls", async () => {
    const html = await render();
    const text = visibleText(html);

    expect(text).toContain("Exclusions");
    // The statement body is the edit blank's VALUE while the package is
    // still assembling, so it lives in the markup rather than the visible
    // text — like the accessible names on the row controls.
    expect(html).toContain('value="Structural deck repair beyond 17 lf."');
    expect(html).toContain('aria-label="Move Exclusions 1 up"');
    expect(html).toContain('aria-label="Remove Exclusions 1"');
    // The empty collections render as ruled blanks that say what belongs in
    // them rather than hiding (the exclusions blank carries its own warning
    // sentence, but this fixture HAS an exclusion, so the plain form shows).
    expect(text).toContain("No inclusions yet.");
    expect(text).toContain("No assumptions yet.");
  });

  /**
   * T098 / FR-032 — ASSEMBLY WARNS WHERE SUBMISSION REFUSES.
   *
   * The refusal lives further down the page, in the readiness block, and it
   * arrives at the deadline. This one is drawn high and carries the fix,
   * because the whole value of the warning is that there is still time to
   * call the agent.
   */
  it("warns high on the page when a required document has lapsed, naming it and linking to the vault", async () => {
    h.getBidPackageDetail.mockResolvedValue(
      detailFixture({
        complianceWarnings: [
          {
            reason: "compliance_expired",
            subject: "insurance_certificate",
            detail:
              'The certificate of insurance "General liability 2025-26" lapsed on 2026-06-30. File the renewal in Settings -> Compliance before this bid is submitted.',
          },
        ],
      }),
    );

    const html = await render();
    const text = visibleText(html);

    expect(text).toContain("A required document has lapsed");
    expect(text).toContain("General liability 2025-26");
    expect(text).toContain("2026-06-30");
    expect(html).toContain('href="/settings/compliance"');
  });

  /**
   * THE LINK GOES WHERE THE READER MAY ACTUALLY GO.
   *
   * An estimator is exactly who this warning is written for — the module's
   * read guard admits them by name because "a surface that names it and then
   * refuses to show it would be worse than useless" — and
   * `settings/layout.tsx` redirects every non-owner session to `/`. So the
   * page named the lapsed certificate, offered the fix, and bounced them to
   * the home page when they took it; the round after that drew them no link
   * at all, which closed the trap and left the capability unreachable.
   *
   * T127 built the read-only vault their capability row has always granted,
   * so each role now gets the vault it may open — and this case is what stops
   * the two destinations being swapped back into one.
   */
  it("sends an owner to the settings sheet and an estimator to the read-only vault", async () => {
    const lapsed = detailFixture({
      complianceWarnings: [
        {
          reason: "compliance_expired",
          subject: "insurance_certificate",
          detail: 'The certificate of insurance "General liability 2025-26" lapsed on 2026-06-30.',
        },
      ],
    });
    h.getBidPackageDetail.mockResolvedValue(lapsed);
    h.requireSession.mockResolvedValue({ userId: "user-2", companyId: "company-1", role: "estimator" });

    const html = await render();
    const text = visibleText(html);

    // The warning still reaches them, by name — that half is deliberate.
    expect(text).toContain("General liability 2025-26");
    // ...the door they cannot open is not offered...
    expect(html).not.toContain('href="/settings/compliance"');
    // ...and the one they can is.
    expect(html).toContain('href="/compliance"');
    expect(text).toContain("Open the compliance vault");
    expect(text).toContain("An owner or office user files the renewal");
  });

  /**
   * THE FOUR SCOPE COLLECTIONS ARE SECTIONS OF THIS PAGE, not subsections of
   * whatever precedes them (group K's heading sweep).
   *
   * They were drawn at `headingLevel={3}` while sitting in a grid at the
   * page's own level, so a screen reader's heading list filed Inclusions and
   * Exclusions under "Priced from" — the block that happens to come before
   * them. `t-label` is the same class at either level, so there is no way to
   * see this on the screen and the per-file rule in `a11y.test.ts` cannot see
   * it either: h1, h2, h3 is a contiguous run whatever it means. It takes a
   * render.
   */
  it("draws the scope collections at the page's own heading level", async () => {
    const html = await render();

    for (const label of ["Inclusions", "Exclusions", "Clarifications", "Assumptions"]) {
      expect(html, `${label} is not drawn as an h2`).toMatch(new RegExp(`<h2[^>]*>${label}</h2>`));
    }
    expect(html).not.toContain("<h3");
  });

  it("says nothing about compliance when nothing has lapsed — a warning nobody needs is one people learn to skip", async () => {
    const text = visibleText(await render());
    expect(text).not.toContain("A required document has lapsed");
  });

  /**
   * ...AND IT IS AN ASSEMBLY WARNING, so it stops once the package is no
   * longer being assembled. A submitted bid cannot be fixed by filing a
   * certificate, and telling somebody to is worse than saying nothing.
   */
  it("does not warn on a package that has already been submitted", async () => {
    h.getBidPackageDetail.mockResolvedValue(
      detailFixture({
        status: "submitted",
        submittedAt: new Date("2026-08-20T10:00:00Z"),
        complianceWarnings: [
          { reason: "compliance_missing", subject: "license", detail: "No contractor licence is on file." },
        ],
      }),
    );

    const text = visibleText(await render());
    expect(text).not.toContain("A required document has lapsed");
  });

  it("folds a domain refusal into notFound, so sales and a missing id read the same", async () => {
    h.getBidPackageDetail.mockRejectedValue(new BidDomainError("forbidden", "forbidden"));

    await expect(render()).rejects.toThrow("notFound()");
  });
});
