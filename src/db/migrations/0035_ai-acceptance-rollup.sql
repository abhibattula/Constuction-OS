CREATE TABLE "ai_acceptance_rollup" (
	"company_id" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"period_start" timestamp with time zone NOT NULL,
	"period_end" timestamp with time zone NOT NULL,
	"metrics" jsonb NOT NULL,
	"computed_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "ai_acceptance_rollup" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "company" ADD COLUMN "ai_drafting_default_on" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "ai_acceptance_rollup" ADD CONSTRAINT "ai_acceptance_rollup_company_id_company_id_fk" FOREIGN KEY ("company_id") REFERENCES "public"."company"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "ai_acceptance_rollup_company_period_idx" ON "ai_acceptance_rollup" USING btree ("company_id","period_end" DESC NULLS LAST);--> statement-breakpoint
CREATE POLICY "ai_acceptance_rollup_tenant_isolation" ON "ai_acceptance_rollup" AS PERMISSIVE FOR ALL TO "app_user" USING (company_id = nullif(current_setting('app.company_id', true), '')::uuid) WITH CHECK (company_id = nullif(current_setting('app.company_id', true), '')::uuid);