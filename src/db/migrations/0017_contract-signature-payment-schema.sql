CREATE TABLE "contract" (
	"company_id" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"proposal_id" uuid NOT NULL,
	"selected_option_tier" text NOT NULL,
	"contract_price_cents" integer NOT NULL,
	"deposit_due_cents" integer NOT NULL,
	"document_url" text,
	"sign_provider_ref" text,
	CONSTRAINT "contract_proposal_id_unique" UNIQUE("proposal_id"),
	CONSTRAINT "contract_selected_option_tier_check" CHECK ("contract"."selected_option_tier" in ('good', 'better', 'best'))
);
--> statement-breakpoint
ALTER TABLE "contract" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "signature_record" (
	"company_id" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"contract_id" uuid NOT NULL,
	"signer_name" text NOT NULL,
	"signer_contact" text NOT NULL,
	"signed_at" timestamp with time zone NOT NULL,
	"verification_mode" text NOT NULL,
	"provider_audit_ref" text,
	"document_hash" text NOT NULL,
	CONSTRAINT "signature_record_contract_id_unique" UNIQUE("contract_id"),
	CONSTRAINT "signature_record_verification_mode_check" CHECK ("signature_record"."verification_mode" in ('stub', 'otp_sms', 'otp_email'))
);
--> statement-breakpoint
ALTER TABLE "signature_record" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "payment" (
	"company_id" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"contract_id" uuid NOT NULL,
	"kind" text NOT NULL,
	"method" text NOT NULL,
	"amount_cents" integer NOT NULL,
	"status" text DEFAULT 'requires_payment' NOT NULL,
	"stripe_payment_intent" text,
	"receipt_url" text,
	"failure_code" text,
	CONSTRAINT "payment_stripe_payment_intent_unique" UNIQUE("stripe_payment_intent"),
	CONSTRAINT "payment_kind_check" CHECK ("payment"."kind" in ('deposit')),
	CONSTRAINT "payment_method_check" CHECK ("payment"."method" in ('card', 'ach')),
	CONSTRAINT "payment_status_check" CHECK ("payment"."status" in ('requires_payment', 'processing', 'succeeded', 'failed', 'refunded'))
);
--> statement-breakpoint
ALTER TABLE "payment" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "contract" ADD CONSTRAINT "contract_company_id_company_id_fk" FOREIGN KEY ("company_id") REFERENCES "public"."company"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "contract" ADD CONSTRAINT "contract_proposal_id_proposal_id_fk" FOREIGN KEY ("proposal_id") REFERENCES "public"."proposal"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "signature_record" ADD CONSTRAINT "signature_record_company_id_company_id_fk" FOREIGN KEY ("company_id") REFERENCES "public"."company"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "signature_record" ADD CONSTRAINT "signature_record_contract_id_contract_id_fk" FOREIGN KEY ("contract_id") REFERENCES "public"."contract"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "payment" ADD CONSTRAINT "payment_company_id_company_id_fk" FOREIGN KEY ("company_id") REFERENCES "public"."company"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "payment" ADD CONSTRAINT "payment_contract_id_contract_id_fk" FOREIGN KEY ("contract_id") REFERENCES "public"."contract"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE POLICY "contract_tenant_isolation" ON "contract" AS PERMISSIVE FOR ALL TO "app_user" USING (company_id = nullif(current_setting('app.company_id', true), '')::uuid) WITH CHECK (company_id = nullif(current_setting('app.company_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "signature_record_tenant_isolation" ON "signature_record" AS PERMISSIVE FOR ALL TO "app_user" USING (company_id = nullif(current_setting('app.company_id', true), '')::uuid) WITH CHECK (company_id = nullif(current_setting('app.company_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "payment_tenant_isolation" ON "payment" AS PERMISSIVE FOR ALL TO "app_user" USING (company_id = nullif(current_setting('app.company_id', true), '')::uuid) WITH CHECK (company_id = nullif(current_setting('app.company_id', true), '')::uuid);