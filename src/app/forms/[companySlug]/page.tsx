import { notFound } from "next/navigation";
import { eq } from "drizzle-orm";
import { withoutTenant } from "@/db";
import { presignMediaUrl } from "@/integrations/r2";
import { company } from "@/db/schema/company";
import { hasIntegration } from "@/lib/env";
import { LeadFormClient } from "./lead-form-client";

interface HostedLeadFormPageProps {
  params: Promise<{ companySlug: string }>;
}

/**
 * Hosted lead-capture page (T058, contracts/api.md `GET
 * /forms/{companySlug}`): public, company-branded, renders NOTHING
 * tenant-sensitive beyond name/logo — same "possession of the slug is the
 * capability, everything downstream is re-scoped to that row's own
 * company_id" pattern the share-link surface uses. Unknown slug -> 404
 * (indistinguishable from any other missing route; no hint about which
 * company slugs exist).
 */
export default async function HostedLeadFormPage({ params }: HostedLeadFormPageProps) {
  const { companySlug } = await params;

  if (!hasIntegration("database")) {
    notFound();
  }

  const [companyRow] = await withoutTenant((tx) =>
    tx.select({ id: company.id, name: company.name, logoUrl: company.logoUrl, slug: company.slug }).from(company).where(eq(company.slug, companySlug)).limit(1),
  );
  if (!companyRow) {
    notFound();
  }

  // Private bucket (review finding 1): the stored value is a raw storage
  // key — presign a short-lived GET at render time (sessionless is fine;
  // this page is server-rendered and the company is resolved from the slug).
  const logoSrc = await presignMediaUrl(companyRow.id, companyRow.logoUrl);

  return (
    <main className="mx-auto flex max-w-xl flex-col gap-6 p-6">
      <header className="flex flex-col items-center gap-3 text-center">
        {logoSrc && (
          // eslint-disable-next-line @next/next/no-img-element -- external R2-hosted logo, no next/image domain config for arbitrary tenant hosts
          <img src={logoSrc} alt={`${companyRow.name} logo`} className="h-14 w-auto object-contain" />
        )}
        <h1 className="text-2xl font-semibold">Request a roofing quote from {companyRow.name}</h1>
        <p className="text-sm text-foreground/70">Tell us about your property and we&apos;ll be in touch shortly.</p>
      </header>
      <LeadFormClient companySlug={companyRow.slug} companyName={companyRow.name} />
    </main>
  );
}
