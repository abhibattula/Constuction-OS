/**
 * Shared fixtures for the public-opportunity domain's tests (group H).
 *
 * Lives under src/test/ for the same two reasons src/test/bidding-fixtures.ts
 * does: it is not matched by vitest.config.ts's `src/**\/*.test.ts` include,
 * so it can never "pass" as a suite of its own, and no application code may
 * import it.
 *
 * `federalExtract` builds a document in the federal bulk extract's real shape
 * — the published header, RFC 4180 quoting, CRLF line endings — from a short
 * spec per notice. That matters more than it looks: the tests that need to
 * drive absence (FR-036) need two DIFFERENT passes over the same source, and
 * a fixture file on disk can only be one of them. Everything still goes
 * through the real adapter and the real parser; only the bytes are authored
 * here, and `src/integrations/opportunity-sources/federal.test.ts` holds the
 * checked-in file that proves those bytes are the right shape.
 */
import { eq } from "drizzle-orm";
import { company } from "@/db/schema/company";
import { withCompany } from "@/db/tenancy";
import { FEDERAL_SOURCE_KEY, ROOFING_NAICS_CODE, type OpportunityFetch } from "@/integrations/opportunity-sources";
import { createBiddingFixture, type BiddingFixture } from "@/test/bidding-fixtures";

export type OpportunityFixture = BiddingFixture;

/** The extract's published column order, as `src/integrations/opportunity-sources/fixtures/federal-bulk-extract.csv` carries it. */
const HEADER = [
  "NoticeId",
  "Title",
  "Sol#",
  "Department/Ind.Agency",
  "Sub-Tier",
  "Office",
  "PostedDate",
  "Type",
  "ArchiveDate",
  "ResponseDeadLine",
  "NaicsCode",
  "PopCity",
  "PopState",
  "Active",
  "AdditionalInfoLink",
  "Link",
  "Description",
] as const;

export interface NoticeSpec {
  noticeId: string;
  title?: string;
  agency?: string;
  subTier?: string;
  office?: string;
  naics?: string;
  city?: string;
  state?: string;
  posted?: string;
  /** ISO instant, or null for a notice published with no response deadline. */
  deadline?: string | null;
  active?: "Yes" | "No";
  type?: string;
  /** null for a notice with no official link — the SC-007 case. */
  link?: string | null;
  description?: string;
}

function encodeField(value: string): string {
  return /[",\r\n]/.test(value) ? `"${value.replaceAll('"', '""')}"` : value;
}

/** One federal-shaped bulk extract carrying exactly these notices. */
export function federalExtract(notices: NoticeSpec[]): string {
  const lines = [HEADER.map(encodeField).join(",")];
  for (const notice of notices) {
    const values: Record<(typeof HEADER)[number], string> = {
      NoticeId: notice.noticeId,
      Title: notice.title ?? `Roof replacement ${notice.noticeId}`,
      "Sol#": "",
      "Department/Ind.Agency": notice.agency ?? "DEPT OF DEFENSE",
      "Sub-Tier": notice.subTier ?? "",
      Office: notice.office ?? "",
      PostedDate: notice.posted ?? "2026-08-01",
      Type: notice.type ?? "Solicitation",
      ArchiveDate: "",
      ResponseDeadLine: notice.deadline === null ? "" : (notice.deadline ?? "2026-09-15T14:00:00-05:00"),
      NaicsCode: notice.naics ?? ROOFING_NAICS_CODE,
      PopCity: notice.city ?? "Killeen",
      PopState: notice.state ?? "TX",
      Active: notice.active ?? "Yes",
      AdditionalInfoLink: "",
      Link: notice.link === null ? "" : (notice.link ?? `https://sam.gov/opp/${notice.noticeId}/view`),
      Description: notice.description ?? "Tear off and replace.",
    };
    lines.push(HEADER.map((name) => encodeField(values[name])).join(","));
  }
  return `${lines.join("\r\n")}\r\n`;
}

/** A fetch seam that answers every URL with this body. No network, ever (T086). */
export function fetchReturning(body: string, status = 200): OpportunityFetch {
  return async () => ({ status, body });
}

/** A fetch seam that fails the way a source being down actually fails. */
export function fetchFailing(message: string): OpportunityFetch {
  return async () => {
    throw new Error(message);
  };
}

/**
 * A company with one seat per role, and a configured trade classification and
 * service area — which `refreshOpportunities` requires before it will retrieve
 * anything at all (FR-033d).
 */
export async function createOpportunityFixture(
  slug: string,
  configuration: {
    tradeClassificationCodes?: string[] | null;
    serviceAreaStates?: string[] | null;
    serviceAreaCounties?: string[] | null;
  } = {},
): Promise<OpportunityFixture> {
  const fixture = await createBiddingFixture(slug);
  await setOpportunityConfiguration(fixture, {
    tradeClassificationCodes: [ROOFING_NAICS_CODE],
    serviceAreaStates: ["TX"],
    serviceAreaCounties: null,
    ...configuration,
  });
  return fixture;
}

/** Write the company's matching configuration directly, so a test's premise is what it says rather than what a settings action did. */
export async function setOpportunityConfiguration(
  fixture: OpportunityFixture,
  configuration: {
    tradeClassificationCodes?: string[] | null;
    serviceAreaStates?: string[] | null;
    serviceAreaCounties?: string[] | null;
  },
): Promise<void> {
  await withCompany(
    fixture.companyId,
    (tx) =>
      tx
        .update(company)
        .set({
          ...(configuration.tradeClassificationCodes !== undefined
            ? { tradeClassificationCodes: configuration.tradeClassificationCodes }
            : {}),
          ...(configuration.serviceAreaStates !== undefined
            ? { serviceAreaStates: configuration.serviceAreaStates }
            : {}),
          ...(configuration.serviceAreaCounties !== undefined
            ? { serviceAreaCounties: configuration.serviceAreaCounties }
            : {}),
        })
        .where(eq(company.id, fixture.companyId)),
    fixture.testDb.db,
  );
}

export { FEDERAL_SOURCE_KEY, ROOFING_NAICS_CODE };
