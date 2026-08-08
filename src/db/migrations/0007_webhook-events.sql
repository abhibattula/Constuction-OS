CREATE TABLE "webhook_events" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"source" text NOT NULL,
	"event_id" text,
	"payload" jsonb NOT NULL,
	"signature_valid" boolean NOT NULL,
	"processed_at" timestamp with time zone,
	"received_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "webhook_events_source_check" CHECK ("webhook_events"."source" in ('stripe', 'twilio', 'sign'))
);
--> statement-breakpoint
CREATE UNIQUE INDEX "webhook_events_source_event_id_unique" ON "webhook_events" USING btree ("source","event_id") WHERE "webhook_events"."event_id" is not null;