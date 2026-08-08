import { resolveShareToken } from "@/modules/proposal/share";

interface SharePageProps {
  params: Promise<{ token: string }>;
}

/**
 * Homeowner share-link landing (T021 stub). `resolveShareToken` always
 * returns null until T040 (proposal schema + `share_token`) lands, so every
 * token renders the same generic "not available" state right now —
 * deliberately indistinguishable between "token never existed" and "token
 * exists but the proposal schema isn't wired yet", so nothing about
 * tenant/proposal existence leaks through the response.
 */
export default async function SharePage({ params }: SharePageProps) {
  const { token } = await params;
  const resolved = await resolveShareToken(token);

  if (!resolved) {
    return (
      <main className="flex flex-1 flex-col items-center justify-center gap-2 text-center">
        <h1 className="text-lg font-semibold">This link is not available</h1>
        <p className="text-sm text-foreground/70">
          It may have expired, been superseded, or the address may have been mistyped. Contact your
          contractor for a fresh link.
        </p>
      </main>
    );
  }

  // Unreachable until T040 wires resolveShareToken to real data.
  return null;
}
