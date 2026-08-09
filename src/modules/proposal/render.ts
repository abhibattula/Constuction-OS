// SERVER-ONLY MODULE: reads the database via a caller-supplied transaction
// or withCompany. Under plain Vitest/Node the `server-only` specifier is
// aliased to an empty stub — see vitest.config.ts.
import "server-only";

import { and, eq, inArray } from "drizzle-orm";
import type { Database, DatabaseTransaction } from "@/db";
import { withCompany } from "@/db";
import { company } from "@/db/schema/company";
import { estimateLine } from "@/db/schema/estimate";
import { proposal, proposalOption, type ProposalOptionTier, type ProposalStatus } from "@/db/schema/proposal";
import type { Session } from "@/lib/auth";
import { ProposalDomainError, requireProposalWithEstimate } from "./index";

/**
 * Proposal document assembly (T042, binding decision 2: "render.ts:
 * server-rendered proposal document data — company branding, scope from
 * lines, options, price, payment schedule, terms_snapshot"). One shape
 * shared by BOTH consumers of a proposal's read-only rendering:
 *   - the office print view (src/app/(office)/proposals/[id]/print) via
 *     `renderProposalDocument`, session-scoped + access-checked;
 *   - the public homeowner share page (src/app/share/[token]) via
 *     src/modules/proposal/share.ts's `resolveShareToken`, token-scoped with
 *     no session at all.
 * `assembleProposalDocument` itself takes an already-loaded `proposal` row
 * and an open transaction — it performs NO access control of its own; each
 * caller is responsible for having already proven it may see this row
 * (`requireProposalWithEstimate` for the office path, an explicit
 * `share_token` + `company_id` lookup for the public path).
 */

export interface ProposalDocumentLine {
  id: string;
  description: string;
  quantity: number;
  unit: string;
}

export interface ProposalDocumentOption {
  id: string;
  tier: ProposalOptionTier;
  title: string;
  description: string | null;
  totalPriceCents: number;
  selected: boolean;
  includedLines: ProposalDocumentLine[];
  upgradeLines: ProposalDocumentLine[];
}

export interface ProposalDocumentCompany {
  name: string;
  /** The owning tenant — needed by renderers to presign `logoUrl` (a raw storage key) at render time; never displayed. */
  companyId: string;
  logoUrl: string | null;
  brandColor: string | null;
  /** T054: gates the Wisetack financing section on the share page — see src/app/share/[token]/financing-section.tsx. */
  financingEnabled: boolean;
}

export interface ProposalDocument {
  proposalId: string;
  status: ProposalStatus;
  version: number;
  company: ProposalDocumentCompany;
  options: ProposalDocumentOption[];
  paymentSchedule: unknown;
  termsSnapshot: string;
  expiresAt: Date | null;
  sentAt: Date | null;
}

const TIER_ORDER: Record<ProposalOptionTier, number> = { good: 0, better: 1, best: 2 };

function toDocumentLine(id: string, line: typeof estimateLine.$inferSelect | undefined): ProposalDocumentLine {
  // Defensive fallback (never expected on an approved/locked estimate, whose
  // lines cannot be deleted after the proposal referencing them exists) —
  // renders something legible rather than throwing if a line ever vanishes.
  return { id, description: line?.description ?? "(line removed)", quantity: line?.quantity ?? 0, unit: line?.unit ?? "" };
}

/**
 * Assemble the full document for an already-loaded `proposal` row. No
 * access control — see the module docstring. Company branding is looked up
 * by the row's OWN `company_id` (never the caller's session), which is what
 * makes this safe to reuse from the tenant-less public share path.
 */
export async function assembleProposalDocument(
  tx: DatabaseTransaction,
  proposalRow: typeof proposal.$inferSelect,
): Promise<ProposalDocument> {
  const [companyRow] = await tx
    .select({ name: company.name, logoUrl: company.logoUrl, brandColor: company.brandColor, financingEnabled: company.financingEnabled })
    .from(company)
    .where(eq(company.id, proposalRow.companyId))
    .limit(1);

  const optionRows = await tx.select().from(proposalOption).where(eq(proposalOption.proposalId, proposalRow.id));

  const allLineIds = [...new Set(optionRows.flatMap((o) => [...o.includedLineIds, ...o.upgradeLineIds]))];
  // Explicit company scoping (defense in depth — code review fix round 1,
  // Finding 1): this function runs on BOTH a session-scoped `tx`
  // (renderProposalDocument, already RLS-filtered to the caller's company)
  // AND the PRIVILEGED `withoutTenant` tx the public share path uses
  // (share.ts's `resolveShareToken`), where no RLS applies at all. On that
  // privileged path, `included_line_ids`/`upgrade_line_ids` are
  // company-scoped at WRITE time (validateOptionLines checks every id
  // against the estimate's own lines), but reading them back by id ALONE
  // would trust that invariant blindly — a defense-in-depth bug (data
  // corruption, a future write path that skips validation, ...) could
  // otherwise render another tenant's line description/quantity/unit into
  // this proposal's document. Scoping the read by `proposalRow.companyId`
  // (never anything caller-supplied) closes that gap: a smuggled
  // cross-tenant id simply resolves to no row, falling back to
  // `toDocumentLine`'s "(line removed)" placeholder instead of leaking data.
  const lineRows =
    allLineIds.length > 0
      ? await tx.select().from(estimateLine).where(and(inArray(estimateLine.id, allLineIds), eq(estimateLine.companyId, proposalRow.companyId)))
      : [];
  const lineById = new Map(lineRows.map((l) => [l.id, l]));

  const options: ProposalDocumentOption[] = optionRows
    .slice()
    .sort((a, b) => TIER_ORDER[a.tier] - TIER_ORDER[b.tier])
    .map((option) => ({
      id: option.id,
      tier: option.tier,
      title: option.title,
      description: option.description,
      totalPriceCents: option.totalPriceCents,
      selected: option.selected,
      includedLines: option.includedLineIds.map((id) => toDocumentLine(id, lineById.get(id))),
      upgradeLines: option.upgradeLineIds.map((id) => toDocumentLine(id, lineById.get(id))),
    }));

  return {
    proposalId: proposalRow.id,
    status: proposalRow.status,
    version: proposalRow.version,
    company: {
      name: companyRow?.name ?? "",
      companyId: proposalRow.companyId,
      logoUrl: companyRow?.logoUrl ?? null,
      brandColor: companyRow?.brandColor ?? null,
      financingEnabled: companyRow?.financingEnabled ?? false,
    },
    options,
    paymentSchedule: proposalRow.paymentSchedule,
    termsSnapshot: proposalRow.termsSnapshot,
    expiresAt: proposalRow.expiresAt,
    sentAt: proposalRow.sentAt,
  };
}

/**
 * Office-authenticated document render (the print view, T042). Returns
 * `null` (never throws) for a nonexistent/inaccessible proposal — same
 * "not found" shape every other per-id lookup in this domain uses.
 */
export async function renderProposalDocument(session: Session, proposalId: string, db?: Database): Promise<ProposalDocument | null> {
  return withCompany(
    session.companyId,
    async (tx) => {
      let proposalRow: typeof proposal.$inferSelect;
      try {
        ({ proposal: proposalRow } = await requireProposalWithEstimate(tx, session, proposalId));
      } catch (err) {
        if (err instanceof ProposalDomainError) return null;
        throw err;
      }
      return assembleProposalDocument(tx, proposalRow);
    },
    db,
  );
}
