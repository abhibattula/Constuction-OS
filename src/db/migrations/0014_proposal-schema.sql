CREATE TABLE "proposal" (
	"company_id" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"estimate_id" uuid NOT NULL,
	"lead_id" uuid,
	"version" integer DEFAULT 1 NOT NULL,
	"superseded_by" uuid,
	"status" text DEFAULT 'draft' NOT NULL,
	"share_token" text NOT NULL,
	"expires_at" timestamp with time zone,
	"sent_at" timestamp with time zone,
	"approved_by" uuid,
	"terms_snapshot" text NOT NULL,
	"payment_schedule" jsonb NOT NULL,
	CONSTRAINT "proposal_share_token_unique" UNIQUE("share_token"),
	CONSTRAINT "proposal_status_check" CHECK ("proposal"."status" in ('draft', 'sent', 'viewed', 'option_selected', 'signed', 'deposit_paid', 'expired', 'declined', 'superseded'))
);
--> statement-breakpoint
ALTER TABLE "proposal" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "proposal_event" (
	"company_id" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"proposal_id" uuid NOT NULL,
	"type" text NOT NULL,
	"actor" text NOT NULL,
	"metadata" jsonb,
	CONSTRAINT "proposal_event_type_check" CHECK ("proposal_event"."type" in ('sent', 'viewed', 'option_selected', 'question_asked', 'otp_requested', 'otp_verified', 'signed', 'payment_started', 'payment_succeeded', 'payment_failed', 'expired', 'declined')),
	CONSTRAINT "proposal_event_actor_check" CHECK ("proposal_event"."actor" ~ '^(homeowner|system|user:.+)$')
);
--> statement-breakpoint
ALTER TABLE "proposal_event" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "proposal_option" (
	"company_id" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"proposal_id" uuid NOT NULL,
	"tier" text NOT NULL,
	"title" text NOT NULL,
	"description" text,
	"included_line_ids" uuid[] DEFAULT '{}' NOT NULL,
	"upgrade_line_ids" uuid[] DEFAULT '{}' NOT NULL,
	"total_price_cents" integer NOT NULL,
	"selected" boolean DEFAULT false NOT NULL,
	CONSTRAINT "proposal_option_tier_check" CHECK ("proposal_option"."tier" in ('good', 'better', 'best'))
);
--> statement-breakpoint
ALTER TABLE "proposal_option" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "proposal" ADD CONSTRAINT "proposal_company_id_company_id_fk" FOREIGN KEY ("company_id") REFERENCES "public"."company"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "proposal" ADD CONSTRAINT "proposal_estimate_id_estimate_id_fk" FOREIGN KEY ("estimate_id") REFERENCES "public"."estimate"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "proposal" ADD CONSTRAINT "proposal_lead_id_lead_id_fk" FOREIGN KEY ("lead_id") REFERENCES "public"."lead"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "proposal" ADD CONSTRAINT "proposal_superseded_by_proposal_id_fk" FOREIGN KEY ("superseded_by") REFERENCES "public"."proposal"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "proposal" ADD CONSTRAINT "proposal_approved_by_app_user_id_fk" FOREIGN KEY ("approved_by") REFERENCES "public"."app_user"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "proposal_event" ADD CONSTRAINT "proposal_event_company_id_company_id_fk" FOREIGN KEY ("company_id") REFERENCES "public"."company"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "proposal_event" ADD CONSTRAINT "proposal_event_proposal_id_proposal_id_fk" FOREIGN KEY ("proposal_id") REFERENCES "public"."proposal"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "proposal_option" ADD CONSTRAINT "proposal_option_company_id_company_id_fk" FOREIGN KEY ("company_id") REFERENCES "public"."company"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "proposal_option" ADD CONSTRAINT "proposal_option_proposal_id_proposal_id_fk" FOREIGN KEY ("proposal_id") REFERENCES "public"."proposal"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE POLICY "proposal_tenant_isolation" ON "proposal" AS PERMISSIVE FOR ALL TO "app_user" USING (company_id = nullif(current_setting('app.company_id', true), '')::uuid) WITH CHECK (company_id = nullif(current_setting('app.company_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "proposal_event_tenant_isolation" ON "proposal_event" AS PERMISSIVE FOR ALL TO "app_user" USING (company_id = nullif(current_setting('app.company_id', true), '')::uuid) WITH CHECK (company_id = nullif(current_setting('app.company_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "proposal_option_tenant_isolation" ON "proposal_option" AS PERMISSIVE FOR ALL TO "app_user" USING (company_id = nullif(current_setting('app.company_id', true), '')::uuid) WITH CHECK (company_id = nullif(current_setting('app.company_id', true), '')::uuid);