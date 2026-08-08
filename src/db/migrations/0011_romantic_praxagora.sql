CREATE TABLE "measurement_report" (
	"company_id" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"property_id" uuid NOT NULL,
	"provenance" text NOT NULL,
	"provider_name" text,
	"provider_order_id" text,
	"status" text DEFAULT 'draft' NOT NULL,
	"report_document_url" text,
	"total_area_sqft" numeric(10, 2),
	"squares" numeric(10, 2),
	"predominant_pitch" text,
	"ridge_ft" numeric(8, 2),
	"hip_ft" numeric(8, 2),
	"valley_ft" numeric(8, 2),
	"eave_ft" numeric(8, 2),
	"rake_ft" numeric(8, 2),
	"penetrations_count" integer,
	"waste_suggested_bps" integer DEFAULT 0 NOT NULL,
	"facets" jsonb,
	"entered_by" uuid NOT NULL,
	"verified_by" uuid,
	CONSTRAINT "measurement_report_provenance_check" CHECK ("measurement_report"."provenance" in ('manual', 'photo_assisted', 'provider')),
	CONSTRAINT "measurement_report_status_check" CHECK ("measurement_report"."status" in ('draft', 'ordered', 'processing', 'complete', 'failed'))
);
--> statement-breakpoint
ALTER TABLE "measurement_report" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "assembly" (
	"company_id" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"name" text NOT NULL,
	"job_type" text NOT NULL,
	"description" text,
	CONSTRAINT "assembly_job_type_check" CHECK ("assembly"."job_type" in ('replacement', 'repair'))
);
--> statement-breakpoint
ALTER TABLE "assembly" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "assembly_item" (
	"company_id" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"assembly_id" uuid NOT NULL,
	"price_book_item_id" uuid NOT NULL,
	"quantity_formula" text NOT NULL,
	"note" text
);
--> statement-breakpoint
ALTER TABLE "assembly_item" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "price_book_item" (
	"company_id" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"kind" text NOT NULL,
	"name" text NOT NULL,
	"unit" text NOT NULL,
	"unit_cost_cents" integer NOT NULL,
	"default_markup_bps" integer,
	"sku" text,
	"origin" text NOT NULL,
	"baseline_labeled" boolean DEFAULT false NOT NULL,
	"deleted_at" timestamp with time zone,
	CONSTRAINT "price_book_item_kind_check" CHECK ("price_book_item"."kind" in ('material', 'labor', 'equipment', 'disposal', 'other')),
	CONSTRAINT "price_book_item_unit_check" CHECK ("price_book_item"."unit" in ('sq', 'sqft', 'lf', 'ea', 'hr', 'bundle', 'roll', 'other')),
	CONSTRAINT "price_book_item_origin_check" CHECK ("price_book_item"."origin" in ('imported', 'manual', 'baseline'))
);
--> statement-breakpoint
ALTER TABLE "price_book_item" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "estimate" (
	"company_id" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"property_id" uuid NOT NULL,
	"lead_id" uuid,
	"created_by" uuid NOT NULL,
	"job_type" text NOT NULL,
	"measurement_report_id" uuid,
	"revision" integer DEFAULT 1 NOT NULL,
	"status" text DEFAULT 'draft' NOT NULL,
	"tax_rate_bps" integer DEFAULT 0 NOT NULL,
	"deleted_at" timestamp with time zone,
	CONSTRAINT "estimate_job_type_check" CHECK ("estimate"."job_type" in ('replacement', 'repair')),
	CONSTRAINT "estimate_status_check" CHECK ("estimate"."status" in ('draft', 'review', 'approved'))
);
--> statement-breakpoint
ALTER TABLE "estimate" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "estimate_line" (
	"company_id" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"estimate_id" uuid NOT NULL,
	"position" integer NOT NULL,
	"description" text NOT NULL,
	"quantity" numeric(12, 3) NOT NULL,
	"unit" text NOT NULL,
	"unit_cost_cents" integer NOT NULL,
	"markup_bps" integer DEFAULT 0 NOT NULL,
	"cost_breakdown" jsonb,
	"confidence" text,
	"source" text NOT NULL,
	"review_state" text DEFAULT 'accepted' NOT NULL,
	"ai_event_id" uuid,
	"updated_by" uuid NOT NULL,
	CONSTRAINT "estimate_line_confidence_check" CHECK ("estimate_line"."confidence" is null or "estimate_line"."confidence" in ('high', 'medium', 'low')),
	CONSTRAINT "estimate_line_review_state_check" CHECK ("estimate_line"."review_state" in ('unreviewed', 'accepted', 'edited', 'rejected')),
	CONSTRAINT "estimate_line_source_check" CHECK ("estimate_line"."source" ~ '^(measurement:.+|price_book:.+|assembly:.+|baseline:.+|ai_inference|manual)$')
);
--> statement-breakpoint
ALTER TABLE "estimate_line" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "measurement_report" ADD CONSTRAINT "measurement_report_company_id_company_id_fk" FOREIGN KEY ("company_id") REFERENCES "public"."company"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "measurement_report" ADD CONSTRAINT "measurement_report_property_id_property_id_fk" FOREIGN KEY ("property_id") REFERENCES "public"."property"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "measurement_report" ADD CONSTRAINT "measurement_report_entered_by_app_user_id_fk" FOREIGN KEY ("entered_by") REFERENCES "public"."app_user"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "measurement_report" ADD CONSTRAINT "measurement_report_verified_by_app_user_id_fk" FOREIGN KEY ("verified_by") REFERENCES "public"."app_user"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "assembly" ADD CONSTRAINT "assembly_company_id_company_id_fk" FOREIGN KEY ("company_id") REFERENCES "public"."company"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "assembly_item" ADD CONSTRAINT "assembly_item_company_id_company_id_fk" FOREIGN KEY ("company_id") REFERENCES "public"."company"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "assembly_item" ADD CONSTRAINT "assembly_item_assembly_id_assembly_id_fk" FOREIGN KEY ("assembly_id") REFERENCES "public"."assembly"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "assembly_item" ADD CONSTRAINT "assembly_item_price_book_item_id_price_book_item_id_fk" FOREIGN KEY ("price_book_item_id") REFERENCES "public"."price_book_item"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "price_book_item" ADD CONSTRAINT "price_book_item_company_id_company_id_fk" FOREIGN KEY ("company_id") REFERENCES "public"."company"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "estimate" ADD CONSTRAINT "estimate_company_id_company_id_fk" FOREIGN KEY ("company_id") REFERENCES "public"."company"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "estimate" ADD CONSTRAINT "estimate_property_id_property_id_fk" FOREIGN KEY ("property_id") REFERENCES "public"."property"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "estimate" ADD CONSTRAINT "estimate_lead_id_lead_id_fk" FOREIGN KEY ("lead_id") REFERENCES "public"."lead"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "estimate" ADD CONSTRAINT "estimate_created_by_app_user_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."app_user"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "estimate" ADD CONSTRAINT "estimate_measurement_report_id_measurement_report_id_fk" FOREIGN KEY ("measurement_report_id") REFERENCES "public"."measurement_report"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "estimate_line" ADD CONSTRAINT "estimate_line_company_id_company_id_fk" FOREIGN KEY ("company_id") REFERENCES "public"."company"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "estimate_line" ADD CONSTRAINT "estimate_line_estimate_id_estimate_id_fk" FOREIGN KEY ("estimate_id") REFERENCES "public"."estimate"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "estimate_line" ADD CONSTRAINT "estimate_line_ai_event_id_ai_event_id_fk" FOREIGN KEY ("ai_event_id") REFERENCES "public"."ai_event"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "estimate_line" ADD CONSTRAINT "estimate_line_updated_by_app_user_id_fk" FOREIGN KEY ("updated_by") REFERENCES "public"."app_user"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "job_actuals" ADD CONSTRAINT "job_actuals_estimate_id_estimate_id_fk" FOREIGN KEY ("estimate_id") REFERENCES "public"."estimate"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "job_actuals" ADD CONSTRAINT "job_actuals_estimate_line_id_estimate_line_id_fk" FOREIGN KEY ("estimate_line_id") REFERENCES "public"."estimate_line"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE POLICY "measurement_report_tenant_isolation" ON "measurement_report" AS PERMISSIVE FOR ALL TO "app_user" USING (company_id = nullif(current_setting('app.company_id', true), '')::uuid) WITH CHECK (company_id = nullif(current_setting('app.company_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "assembly_tenant_isolation" ON "assembly" AS PERMISSIVE FOR ALL TO "app_user" USING (company_id = nullif(current_setting('app.company_id', true), '')::uuid) WITH CHECK (company_id = nullif(current_setting('app.company_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "assembly_item_tenant_isolation" ON "assembly_item" AS PERMISSIVE FOR ALL TO "app_user" USING (company_id = nullif(current_setting('app.company_id', true), '')::uuid) WITH CHECK (company_id = nullif(current_setting('app.company_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "price_book_item_tenant_isolation" ON "price_book_item" AS PERMISSIVE FOR ALL TO "app_user" USING (company_id = nullif(current_setting('app.company_id', true), '')::uuid) WITH CHECK (company_id = nullif(current_setting('app.company_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "estimate_tenant_isolation" ON "estimate" AS PERMISSIVE FOR ALL TO "app_user" USING (company_id = nullif(current_setting('app.company_id', true), '')::uuid) WITH CHECK (company_id = nullif(current_setting('app.company_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "estimate_line_tenant_isolation" ON "estimate_line" AS PERMISSIVE FOR ALL TO "app_user" USING (company_id = nullif(current_setting('app.company_id', true), '')::uuid) WITH CHECK (company_id = nullif(current_setting('app.company_id', true), '')::uuid);