-- Durable operator record for the pre-flight dedupe below (fix round 2,
-- review finding 10 caveat). Deliberately NOT a tenant table: a contested
-- claim spans two companies, so there is no single company_id it belongs to
-- and no tenant may see it (both sides of the conflict are suspects). It
-- follows webhook_events' precedent instead — no RLS policy, and app_user
-- locked out entirely at the GRANT layer (0002's ALTER DEFAULT PRIVILEGES
-- would otherwise hand it full DML). `claimant_company_id` carries no FK on
-- purpose: this record must outlive the company row it names.
CREATE TABLE "contested_twilio_number_claim" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"twilio_number" text NOT NULL,
	"claimant_company_id" uuid NOT NULL,
	"detected_at" timestamp with time zone DEFAULT now() NOT NULL,
	"resolved_at" timestamp with time zone,
	"resolution_note" text
);--> statement-breakpoint
REVOKE ALL ON TABLE "contested_twilio_number_claim" FROM "app_user";--> statement-breakpoint
-- Pre-flight dedupe (fix round 1, review finding 10): this UNIQUE index is
-- the C1 security fix, and the one database state it would FAIL on is
-- exactly the state C1's attack produces (two companies claiming one
-- number) — the remediation must not be blocked by the disease.
--
-- Policy (fix round 2, review finding 10 caveat): NULL **every** claimant of
-- a contested number and record all of them in the table above, so ownership
-- is re-established deliberately in Settings > Messaging (which now verifies
-- the claim against the platform Twilio account) rather than awarded by the
-- migration. The first cut kept the "earliest claimant" by
-- `ORDER BY company.updated_at` — but any settings save bumps `updated_at`,
-- so a legitimate owner who edited any setting after a squatter's claim had
-- the NEWER timestamp and was the one cleared: the tie-break handed the
-- number to the attacker in precisely the case it existed for. There is no
-- ownership evidence in this database at all, so the migration takes a side
-- for nobody. A cleared number costs its owner one re-verification; an
-- awarded number is inbound STOP/consent routing (TCPA) pointed at the wrong
-- tenant. RAISE WARNING is kept as a deploy-log signal, but the durable row
-- — with its unresolved `resolved_at` — is what an operator must act on.
DO $$
DECLARE dup record;
BEGIN
  FOR dup IN
    SELECT twilio_number FROM company WHERE twilio_number IS NOT NULL GROUP BY twilio_number HAVING count(*) > 1
  LOOP
    RAISE WARNING 'company.twilio_number % was claimed by multiple companies; ALL claims cleared — see contested_twilio_number_claim and re-verify ownership in Settings > Messaging', dup.twilio_number;
    INSERT INTO contested_twilio_number_claim (twilio_number, claimant_company_id)
    SELECT c.twilio_number, c.id FROM company c WHERE c.twilio_number = dup.twilio_number;
    UPDATE company c SET twilio_number = NULL WHERE c.twilio_number = dup.twilio_number;
  END LOOP;
END $$;--> statement-breakpoint
CREATE UNIQUE INDEX "company_twilio_number_unique" ON "company" USING btree ("twilio_number") WHERE "company"."twilio_number" is not null;
