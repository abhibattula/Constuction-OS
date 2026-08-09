ALTER TABLE "company" ADD COLUMN "twilio_number" text;--> statement-breakpoint
ALTER TABLE "company" ADD COLUMN "quiet_hours_start" text DEFAULT '08:00' NOT NULL;--> statement-breakpoint
ALTER TABLE "company" ADD COLUMN "quiet_hours_end" text DEFAULT '21:00' NOT NULL;--> statement-breakpoint
ALTER TABLE "company" ADD COLUMN "default_assignee_user_id" uuid;--> statement-breakpoint
ALTER TABLE "company" ADD COLUMN "assignment_rotation_cursor" uuid;--> statement-breakpoint
ALTER TABLE "lead" ADD COLUMN "needs_first_touch_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "lead" ADD COLUMN "dedupe_suspected" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "message" ADD COLUMN "error_code" text;