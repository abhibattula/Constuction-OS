CREATE TABLE "ai_event" (
	"company_id" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"kind" text NOT NULL,
	"model" text NOT NULL,
	"input_hash" text NOT NULL,
	"input_refs" jsonb,
	"output" jsonb,
	"confidence_summary" text,
	"sources" jsonb,
	"disposition" text DEFAULT 'pending' NOT NULL,
	"disposition_by" uuid,
	"latency_ms" integer,
	"token_usage" jsonb,
	CONSTRAINT "ai_event_kind_check" CHECK ("ai_event"."kind" in ('estimate_draft', 'line_suggest', 'message_draft', 'photo_classify', 'import_mapping')),
	CONSTRAINT "ai_event_disposition_check" CHECK ("ai_event"."disposition" in ('pending', 'accepted', 'edited', 'rejected'))
);
--> statement-breakpoint
ALTER TABLE "ai_event" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "job_actuals" (
	"company_id" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"estimate_id" uuid,
	"estimate_line_id" uuid,
	"actual_cost_cents" integer NOT NULL,
	"source" text NOT NULL,
	"period" text NOT NULL,
	CONSTRAINT "job_actuals_source_check" CHECK ("job_actuals"."source" in ('qbo', 'manual'))
);
--> statement-breakpoint
ALTER TABLE "job_actuals" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "ai_event" ADD CONSTRAINT "ai_event_company_id_company_id_fk" FOREIGN KEY ("company_id") REFERENCES "public"."company"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "ai_event" ADD CONSTRAINT "ai_event_disposition_by_app_user_id_fk" FOREIGN KEY ("disposition_by") REFERENCES "public"."app_user"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "job_actuals" ADD CONSTRAINT "job_actuals_company_id_company_id_fk" FOREIGN KEY ("company_id") REFERENCES "public"."company"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE POLICY "ai_event_tenant_isolation" ON "ai_event" AS PERMISSIVE FOR ALL TO "app_user" USING (company_id = nullif(current_setting('app.company_id', true), '')::uuid) WITH CHECK (company_id = nullif(current_setting('app.company_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "job_actuals_tenant_isolation" ON "job_actuals" AS PERMISSIVE FOR ALL TO "app_user" USING (company_id = nullif(current_setting('app.company_id', true), '')::uuid) WITH CHECK (company_id = nullif(current_setting('app.company_id', true), '')::uuid);