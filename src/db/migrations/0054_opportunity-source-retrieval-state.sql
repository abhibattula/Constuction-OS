-- 0054 -- when each approved source was last read, and what went wrong if it
-- did not (T087, FR-033b and the per-source failure reporting T082 asks for).
--
-- PURELY ADDITIVE: three nullable columns and one CHECK on a table created two
-- migrations ago and empty in every environment. No backfill, nothing else
-- touched.
--
-- WHY THESE COLUMNS EXIST RATHER THAN A max(retrieved_at). FR-033b: the view
-- must show when the list was last retrieved, "so a contractor is never misled
-- about how current it is". Deriving that from the opportunities themselves
-- lies in exactly the case that matters -- a refresh that ran and matched
-- nothing leaves no row to carry a timestamp, so the surface would say "never
-- retrieved" about a list it had just refreshed, and the contractor would
-- refresh again and be told the same thing.
--
-- The same three columns make a per-source failure DURABLE rather than
-- something only the request that failed could see. One source being down must
-- not blank the list, and it must also not silently shorten it: the next page
-- load says which source failed and since when, from these columns.
--
-- `last_error` describes the LAST attempt and is cleared by the next success.
-- The history of failures is not kept here on purpose -- an append-only trail
-- of every transient 503 against a public extract is noise, and the fact that
-- matters to a contractor deciding whether to trust today's list is whether it
-- is working NOW.
ALTER TABLE "opportunity_source" ADD COLUMN "last_attempted_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "opportunity_source" ADD COLUMN "last_succeeded_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "opportunity_source" ADD COLUMN "last_error" text;--> statement-breakpoint
ALTER TABLE "opportunity_source" ADD CONSTRAINT "opportunity_source_attempt_check" CHECK (("opportunity_source"."last_error" is null or "opportunity_source"."last_attempted_at" is not null)
          and ("opportunity_source"."last_succeeded_at" is null or "opportunity_source"."last_attempted_at" is not null));
