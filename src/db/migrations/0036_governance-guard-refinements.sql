-- Custom migration (hand-written): two refinements to the governance
-- guards (fix round 1, review findings 11 and 14). No drizzle-kit diff
-- produces this (trigger bodies / REVOKEs aren't part of the schema model);
-- meta/0036_snapshot.json carries the schema state forward unchanged from
-- 0035.
--
-- 1. webhook_events (finding 11): 0034's guard blocked EVERY update except
--    enqueued_at, but the schema explicitly reserves `processed_at` for the
--    downstream Inngest consumer to set once it finishes handling the
--    event (src/db/schema/webhook-events.ts). Nothing writes it yet, so
--    nothing was broken — but the first implementation of that documented
--    lifecycle stage would have hit a raised exception. The guard now
--    exempts BOTH bookkeeping columns, with processed_at additionally
--    WRITE-ONCE (NULL -> value; never changed or cleared afterwards).
--    Everything else (payload, signature_valid, event_id, source,
--    verified_secret, ...) stays immutable via the to_jsonb comparison, so
--    future columns are protected automatically.
--
-- 2. ai_acceptance_rollup (finding 14): the SC-002 gate's own evidence
--    table had ordinary app_user UPDATE/DELETE grants (0002's blanket
--    ALTER DEFAULT PRIVILEGES) and no trigger, unlike every other
--    governance table. Rollup history is append-only: same two-layer
--    REVOKE + raising-trigger treatment as audit_log/proposal_event
--    (INSERT via the weekly cron stays untouched).
CREATE OR REPLACE FUNCTION "webhook_events_immutable_guard"() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'webhook_events rows cannot be deleted (durable intake/reconciliation evidence)';
  END IF;
  IF (to_jsonb(OLD) - 'enqueued_at' - 'processed_at') IS DISTINCT FROM (to_jsonb(NEW) - 'enqueued_at' - 'processed_at') THEN
    RAISE EXCEPTION 'webhook_events is immutable apart from enqueued_at and processed_at (lifecycle bookkeeping)';
  END IF;
  IF OLD.processed_at IS NOT NULL AND NEW.processed_at IS DISTINCT FROM OLD.processed_at THEN
    RAISE EXCEPTION 'webhook_events.processed_at is write-once: it records when the consumer finished and is never revised';
  END IF;
  RETURN NEW;
END;
$$;--> statement-breakpoint
REVOKE UPDATE, DELETE ON TABLE "ai_acceptance_rollup" FROM "app_user";--> statement-breakpoint
CREATE FUNCTION "ai_acceptance_rollup_append_only_guard"() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'ai_acceptance_rollup is append-only (SC-002 gate evidence): % is not permitted', TG_OP;
END;
$$;--> statement-breakpoint
CREATE TRIGGER "ai_acceptance_rollup_append_only"
BEFORE UPDATE OR DELETE ON "ai_acceptance_rollup"
FOR EACH ROW EXECUTE FUNCTION "ai_acceptance_rollup_append_only_guard"();
