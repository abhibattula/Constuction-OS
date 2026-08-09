-- Pre-flight dedupe (fix round 1, review finding 10): this UNIQUE index is
-- the C1 security fix, and the one database state it would FAIL on is
-- exactly the state C1's attack produces (two companies claiming one
-- number) — the remediation must not be blocked by the disease. Policy:
-- keep the EARLIEST claimant (oldest updated_at, then id — under the C1
-- attack shape the attacker claims second) and NULL the later claims,
-- RAISING a WARNING per affected number so an operator re-assigns the
-- cleared companies deliberately via Settings > Messaging (which now
-- verifies ownership against the platform Twilio account). updated_at is a
-- heuristic, not proof of ownership — the WARNING is the human follow-up
-- signal.
DO $$
DECLARE dup record;
BEGIN
  FOR dup IN
    SELECT twilio_number FROM company WHERE twilio_number IS NOT NULL GROUP BY twilio_number HAVING count(*) > 1
  LOOP
    RAISE WARNING 'company.twilio_number % was claimed by multiple companies; keeping the earliest claim and clearing the rest — re-verify ownership in Settings > Messaging', dup.twilio_number;
    UPDATE company c
    SET twilio_number = NULL
    WHERE c.twilio_number = dup.twilio_number
      AND c.id <> (
        SELECT c2.id FROM company c2
        WHERE c2.twilio_number = dup.twilio_number
        ORDER BY c2.updated_at ASC, c2.id ASC
        LIMIT 1
      );
  END LOOP;
END $$;--> statement-breakpoint
CREATE UNIQUE INDEX "company_twilio_number_unique" ON "company" USING btree ("twilio_number") WHERE "company"."twilio_number" is not null;