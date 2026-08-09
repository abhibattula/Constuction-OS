CREATE TABLE "otp_challenge" (
	"company_id" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"proposal_id" uuid NOT NULL,
	"code_hash" text NOT NULL,
	"mode" text NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"attempts" integer DEFAULT 0 NOT NULL,
	"consumed_at" timestamp with time zone,
	CONSTRAINT "otp_challenge_mode_check" CHECK ("otp_challenge"."mode" in ('otp_sms', 'otp_email'))
);
--> statement-breakpoint
ALTER TABLE "otp_challenge" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "proposal_event" DROP CONSTRAINT "proposal_event_type_check";--> statement-breakpoint
ALTER TABLE "contract" ADD COLUMN "pending_verification_mode" text;--> statement-breakpoint
ALTER TABLE "otp_challenge" ADD CONSTRAINT "otp_challenge_company_id_company_id_fk" FOREIGN KEY ("company_id") REFERENCES "public"."company"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "otp_challenge" ADD CONSTRAINT "otp_challenge_proposal_id_proposal_id_fk" FOREIGN KEY ("proposal_id") REFERENCES "public"."proposal"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "proposal_event" ADD CONSTRAINT "proposal_event_type_check" CHECK ("proposal_event"."type" in ('sent', 'viewed', 'option_selected', 'question_asked', 'otp_requested', 'otp_verified', 'signed', 'payment_started', 'payment_succeeded', 'payment_failed', 'expired', 'declined', 'refresh_requested'));--> statement-breakpoint
ALTER TABLE "contract" ADD CONSTRAINT "contract_pending_verification_mode_check" CHECK ("contract"."pending_verification_mode" is null or "contract"."pending_verification_mode" in ('stub', 'otp_sms', 'otp_email'));--> statement-breakpoint
CREATE POLICY "otp_challenge_tenant_isolation" ON "otp_challenge" AS PERMISSIVE FOR ALL TO "app_user" USING (company_id = nullif(current_setting('app.company_id', true), '')::uuid) WITH CHECK (company_id = nullif(current_setting('app.company_id', true), '')::uuid);