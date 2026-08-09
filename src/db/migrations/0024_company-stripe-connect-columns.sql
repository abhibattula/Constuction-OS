ALTER TABLE "company" ADD COLUMN "stripe_account_id" text;--> statement-breakpoint
ALTER TABLE "company" ADD COLUMN "stripe_charges_enabled" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "company" ADD COLUMN "stripe_details_submitted" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "company" ADD COLUMN "stripe_status_refreshed_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "company" ADD COLUMN "application_fee_bps" integer DEFAULT 0 NOT NULL;