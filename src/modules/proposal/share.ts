/**
 * Share-token resolution (T021 stub). Always returns `null` for now — there
 * is no `proposal` schema yet (`share_token` lives on it, per
 * data-model.md "proposal ... share_token (unguessable, unique)").
 * src/app/share/[token] calls this so the real lookup can be plugged in
 * later without touching the page/layout shell.
 *
 * TODO(T040): once src/db/schema/proposal.ts exists, look up the proposal
 * by `share_token` (via `withoutTenant` — there is no resolved tenant
 * context yet at this point, exactly like the webhook/Clerk-login
 * bootstrap paths documented in src/db/tenancy.ts), and return only what
 * the homeowner-facing share UI needs (proposal state, options, company
 * display info). Never include raw internal ids (companyId, leadId, ...) in
 * the resolved shape beyond what the UI must render — the share layout
 * must never leak other-company identifiers.
 */
export interface ResolvedShareToken {
  // Placeholder — shape finalized with T040.
  proposalId: string;
}

export async function resolveShareToken(token: string): Promise<ResolvedShareToken | null> {
  void token; // unused until T040 wires the real proposal.share_token lookup
  return null;
}
