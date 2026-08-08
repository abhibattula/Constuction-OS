ALTER TABLE "estimate" ADD COLUMN "draft_status" text DEFAULT 'none' NOT NULL;--> statement-breakpoint
ALTER TABLE "estimate" ADD COLUMN "draft_error" text;--> statement-breakpoint
ALTER TABLE "estimate" ADD CONSTRAINT "estimate_draft_status_check" CHECK ("estimate"."draft_status" in ('none', 'queued', 'drafting', 'ready', 'failed'));