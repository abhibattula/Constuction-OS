-- Custom migration (hand-written): DB-level DELETE protection for the two
-- constitution-VI "construction memory" tables (polish audit I7), plus the
-- missing immutability trigger on webhook_events (polish audit M9). No
-- drizzle-kit diff produces this (REVOKE/triggers aren't part of the schema
-- model — same reason 0000/0002/0004/0008/0015/0018 are hand-written);
-- meta/0034_snapshot.json carries the schema state forward unchanged from
-- 0033 (no table/column shape changed).
--
-- 1. ai_event: UPDATE stays PERMITTED — the schema docstring
--    (src/db/schema/ai.ts) is right that the legitimate two-phase flow
--    (createPendingAiEvent -> completeAiEvent -> recordDispositionInTx)
--    needs it — but that justifies allowing UPDATE, not DELETE. A single
--    stray `tx.delete(aiEvent)` would erase the entire constitution-VI
--    governance record for an estimate with nothing to stop it. Same
--    two-layer pattern as 0004/0015/0018: REVOKE (the privilege layer,
--    reclaiming 0002's blanket ALTER DEFAULT PRIVILEGES grant) plus a
--    BEFORE DELETE trigger that raises (catches the table owner /
--    superuser, whom the REVOKE can't reach).
--
-- 2. job_actuals: confirmed schema-only today (zero writers/readers in
--    src/), which makes this the cheapest possible moment to lock it down
--    — full REVOKE UPDATE, DELETE + BEFORE UPDATE OR DELETE trigger,
--    before the Money slice adds its first writer. When legitimate update
--    flows arrive, a follow-up migration relaxes this DELIBERATELY.
--
-- 3. webhook_events (M9): 0008's REVOKE ALL only binds app_user, but every
--    application write to this table runs through `withoutTenant` as the
--    CONNECTION'S OWN (typically owner) role, which the REVOKE never
--    touches — the reconciliation evidence every money transition is
--    derived from remained UPDATE/DELETE-able. The trigger raises on
--    DELETE unconditionally and on UPDATE unless the ONLY changed column
--    is `enqueued_at` (preserving markWebhookEventEnqueued's flow) —
--    compared via to_jsonb minus that key, so a future column addition is
--    protected automatically instead of silently exempted.
REVOKE DELETE ON TABLE "ai_event" FROM "app_user";--> statement-breakpoint
CREATE FUNCTION "ai_event_no_delete_guard"() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'ai_event rows cannot be deleted (constitution VI governance record); UPDATE is the sanctioned completion/disposition path';
END;
$$;--> statement-breakpoint
CREATE TRIGGER "ai_event_no_delete"
BEFORE DELETE ON "ai_event"
FOR EACH ROW EXECUTE FUNCTION "ai_event_no_delete_guard"();--> statement-breakpoint
REVOKE UPDATE, DELETE ON TABLE "job_actuals" FROM "app_user";--> statement-breakpoint
CREATE FUNCTION "job_actuals_append_only_guard"() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'job_actuals is append-only: % is not permitted', TG_OP;
END;
$$;--> statement-breakpoint
CREATE TRIGGER "job_actuals_append_only"
BEFORE UPDATE OR DELETE ON "job_actuals"
FOR EACH ROW EXECUTE FUNCTION "job_actuals_append_only_guard"();--> statement-breakpoint
CREATE FUNCTION "webhook_events_immutable_guard"() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'webhook_events rows cannot be deleted (durable intake/reconciliation evidence)';
  END IF;
  IF (to_jsonb(OLD) - 'enqueued_at') IS DISTINCT FROM (to_jsonb(NEW) - 'enqueued_at') THEN
    RAISE EXCEPTION 'webhook_events is immutable apart from enqueued_at (markWebhookEventEnqueued)';
  END IF;
  RETURN NEW;
END;
$$;--> statement-breakpoint
CREATE TRIGGER "webhook_events_immutable"
BEFORE UPDATE OR DELETE ON "webhook_events"
FOR EACH ROW EXECUTE FUNCTION "webhook_events_immutable_guard"();
