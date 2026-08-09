CREATE TABLE "sms_opt_out_registry" (
	"company_id" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"phone_fingerprint" text NOT NULL,
	"opted_out_at" timestamp with time zone DEFAULT now() NOT NULL,
	"source" text NOT NULL,
	CONSTRAINT "sms_opt_out_registry_source_check" CHECK ("sms_opt_out_registry"."source" in ('stop', 'manual'))
);
--> statement-breakpoint
ALTER TABLE "sms_opt_out_registry" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "company" ALTER COLUMN "quiet_hours_start" SET DEFAULT '21:00';--> statement-breakpoint
ALTER TABLE "company" ALTER COLUMN "quiet_hours_end" SET DEFAULT '08:00';--> statement-breakpoint
-- Hand-written backfill (code review fix round 1, IMPORTANT 5): flips any
-- row still holding the OLD literal default (08:00/21:00, which meant "the
-- ALLOWED send window" under the pre-fix semantics) to the new literal
-- default (21:00/08:00, "the QUIET/blocked window") under the NEW,
-- corrected semantics. Scoped tightly to an exact match on the old
-- defaults specifically so a company that already intentionally customized
-- these fields (any other value) is left untouched -- this cannot
-- distinguish "never touched" from "deliberately set back to the old
-- default values," but pre-launch there are no real companies yet, so this
-- is a safe, conservative correction rather than a guess.
UPDATE "company" SET "quiet_hours_start" = '21:00', "quiet_hours_end" = '08:00' WHERE "quiet_hours_start" = '08:00' AND "quiet_hours_end" = '21:00';--> statement-breakpoint
ALTER TABLE "lead" ADD COLUMN "created_by" uuid;--> statement-breakpoint
ALTER TABLE "message" ADD COLUMN "kind" text;--> statement-breakpoint
ALTER TABLE "sms_opt_out_registry" ADD CONSTRAINT "sms_opt_out_registry_company_id_company_id_fk" FOREIGN KEY ("company_id") REFERENCES "public"."company"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "sms_opt_out_registry_company_fingerprint_unique" ON "sms_opt_out_registry" USING btree ("company_id","phone_fingerprint");--> statement-breakpoint
ALTER TABLE "lead" ADD CONSTRAINT "lead_created_by_app_user_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."app_user"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE POLICY "sms_opt_out_registry_tenant_isolation" ON "sms_opt_out_registry" AS PERMISSIVE FOR ALL TO "app_user" USING (company_id = nullif(current_setting('app.company_id', true), '')::uuid) WITH CHECK (company_id = nullif(current_setting('app.company_id', true), '')::uuid);