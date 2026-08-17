-- 0040 — the measurement detail a condition can actually read.
--
-- ADDITIVE, THEN BACKFILL (research.md D16). Fourteen nullable columns on
-- `measurement_report`, one child table for per-facet data, and one
-- backfill. No existing value moves and no existing report becomes invalid,
-- so src/modules/estimate/totals.regression.test.ts stays byte-identical.
--
-- WHY EVERY NEW COLUMN IS NULLABLE, and why that is the point rather than
-- the easy option. data-model.md §7: "a NULL field means the condition does
-- not apply AND records that it could not be evaluated." NULL and 0 are
-- different facts here. Defaulting `layer_count` to 1, `stories` to 1 or
-- `steep_sqft` to 0 would make every report that predates this migration
-- assert a single-storey, single-layer, entirely-standard-slope roof —
-- fifteen claims nobody made, on the inputs that decide a labor multiplier.
-- An absent value has to stay absent so the estimator is told the condition
-- could not be evaluated instead of being shown a price computed from a
-- default.
--
-- THE BACKFILL, at the end of this file, is the one exception, and it is a
-- READ of recorded data rather than a guess: `predominant_pitch` has held
-- "6/12" since feature 001, and the rise is sitting in that string. Only
-- the `n/12` form the measurement page's own dropdown produces is read;
-- anything else is left NULL, because inferring a rise from "steep" or from
-- a denominator this product never writes would be a guess on the value
-- T029's steep-slope fix keys off.
--> statement-breakpoint
CREATE TABLE "measurement_facet" (
	"company_id" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"measurement_report_id" uuid NOT NULL,
	"position" integer DEFAULT 1 NOT NULL,
	"label" text NOT NULL,
	"area_sqft" numeric(10, 2),
	"pitch_rise" integer,
	"ridge_ft" numeric(8, 2),
	"hip_ft" numeric(8, 2),
	"valley_ft" numeric(8, 2),
	"eave_ft" numeric(8, 2),
	"rake_ft" numeric(8, 2),
	CONSTRAINT "measurement_facet_position_check" CHECK ("measurement_facet"."position" > 0),
	CONSTRAINT "measurement_facet_area_sqft_check" CHECK ("measurement_facet"."area_sqft" >= 0),
	CONSTRAINT "measurement_facet_pitch_rise_check" CHECK ("measurement_facet"."pitch_rise" >= 0)
);
--> statement-breakpoint
ALTER TABLE "measurement_facet" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "measurement_report" ADD COLUMN "pitch_rise" integer;--> statement-breakpoint
ALTER TABLE "measurement_report" ADD COLUMN "stories" integer;--> statement-breakpoint
ALTER TABLE "measurement_report" ADD COLUMN "layer_count" integer;--> statement-breakpoint
ALTER TABLE "measurement_report" ADD COLUMN "decking_condition" text;--> statement-breakpoint
ALTER TABLE "measurement_report" ADD COLUMN "decking_sqft" numeric(10, 2);--> statement-breakpoint
ALTER TABLE "measurement_report" ADD COLUMN "steep_sqft" numeric(10, 2);--> statement-breakpoint
ALTER TABLE "measurement_report" ADD COLUMN "low_slope_sqft" numeric(10, 2);--> statement-breakpoint
ALTER TABLE "measurement_report" ADD COLUMN "access_rating" integer;--> statement-breakpoint
ALTER TABLE "measurement_report" ADD COLUMN "flashing_ft" numeric(8, 2);--> statement-breakpoint
ALTER TABLE "measurement_report" ADD COLUMN "step_flashing_ft" numeric(8, 2);--> statement-breakpoint
ALTER TABLE "measurement_report" ADD COLUMN "gutter_ft" numeric(8, 2);--> statement-breakpoint
ALTER TABLE "measurement_report" ADD COLUMN "downspout_ft" numeric(8, 2);--> statement-breakpoint
ALTER TABLE "measurement_report" ADD COLUMN "skylight_count" integer;--> statement-breakpoint
ALTER TABLE "measurement_report" ADD COLUMN "chimney_count" integer;--> statement-breakpoint
ALTER TABLE "measurement_facet" ADD CONSTRAINT "measurement_facet_company_id_company_id_fk" FOREIGN KEY ("company_id") REFERENCES "public"."company"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "measurement_facet" ADD CONSTRAINT "measurement_facet_measurement_report_id_measurement_report_id_fk" FOREIGN KEY ("measurement_report_id") REFERENCES "public"."measurement_report"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "measurement_facet_company_id_idx" ON "measurement_facet" USING btree ("company_id");--> statement-breakpoint
CREATE INDEX "measurement_facet_measurement_report_id_idx" ON "measurement_facet" USING btree ("measurement_report_id");--> statement-breakpoint
ALTER TABLE "measurement_report" ADD CONSTRAINT "measurement_report_decking_condition_check" CHECK ("measurement_report"."decking_condition" in ('good', 'fair', 'poor'));--> statement-breakpoint
ALTER TABLE "measurement_report" ADD CONSTRAINT "measurement_report_access_rating_check" CHECK ("measurement_report"."access_rating" between 1 and 5);--> statement-breakpoint
ALTER TABLE "measurement_report" ADD CONSTRAINT "measurement_report_pitch_rise_check" CHECK ("measurement_report"."pitch_rise" >= 0);--> statement-breakpoint
ALTER TABLE "measurement_report" ADD CONSTRAINT "measurement_report_stories_check" CHECK ("measurement_report"."stories" > 0);--> statement-breakpoint
ALTER TABLE "measurement_report" ADD CONSTRAINT "measurement_report_layer_count_check" CHECK ("measurement_report"."layer_count" >= 0);--> statement-breakpoint
CREATE POLICY "measurement_facet_tenant_isolation" ON "measurement_facet" AS PERMISSIVE FOR ALL TO "app_user" USING (company_id = nullif(current_setting('app.company_id', true), '')::uuid) WITH CHECK (company_id = nullif(current_setting('app.company_id', true), '')::uuid);--> statement-breakpoint
-- BACKFILL — `pitch_rise` from `predominant_pitch`, where it parses.
--
-- src/modules/pricebook/formula.ts's `parsePitchRise` applies the same rule
-- in TypeScript and is the fallback for anything this leaves NULL, so a
-- report the database filled in and a report read through the value builder
-- resolve to the same rise. (The one deliberate difference: this column is
-- an integer, so a fractional "7.5/12" is left to the fallback parse rather
-- than truncated here. Truncating 7.5 to 7 would move a roof across the
-- steep threshold silently, which is exactly the class of error this
-- migration exists to end.)
--
-- Guarded on `pitch_rise IS NULL`, so it is idempotent and can never
-- overwrite a rise a human has since typed.
UPDATE "measurement_report"
SET "pitch_rise" = substring("predominant_pitch" from '^\s*(\d+)\s*/\s*12\s*$')::integer
WHERE "pitch_rise" IS NULL
	AND substring("predominant_pitch" from '^\s*(\d+)\s*/\s*12\s*$') IS NOT NULL;--> statement-breakpoint
-- Asserted rather than assumed. The WHERE clause and the SET expression
-- carry the same regex twice; if they ever stop agreeing, a report whose
-- pitch is perfectly readable would silently keep a NULL rise and price as
-- though its pitch were unknown. This fails the migration with a count
-- instead.
DO $$
DECLARE
	missed bigint;
BEGIN
	SELECT count(*) INTO missed
	FROM "measurement_report"
	WHERE "pitch_rise" IS NULL
		AND "predominant_pitch" ~ '^\s*\d+\s*/\s*12\s*$';
	IF missed > 0 THEN
		RAISE EXCEPTION '0040 left % measurement_report rows with a readable predominant_pitch and no pitch_rise', missed;
	END IF;
END $$;
