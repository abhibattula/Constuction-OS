-- Custom migration (hand-written): DB-level append-only enforcement for
-- proposal_event (data-model.md: "proposal_event (append-only)"), the same
-- two-layer pattern as 0004_audit-log-append-only.sql. No drizzle-kit diff
-- produces this (REVOKE/triggers aren't part of the schema model — same
-- reason 0000/0002/0004 are hand-written), so this file's SQL was authored
-- directly; meta/0015_snapshot.json carries the schema state forward
-- unchanged from 0014 (no table/column shape changed).
--
--   1. REVOKE UPDATE, DELETE — the privilege layer. Migration 0002's
--      `ALTER DEFAULT PRIVILEGES` granted app_user UPDATE/DELETE on
--      proposal_event automatically at CREATE TABLE time (like every other
--      table); this migration takes it back. proposal_event's
--      tenant-isolation RLS policy (from tenantTable(...), see 0014) is
--      `FOR ALL` and does NOT itself block UPDATE/DELETE — RLS only filters
--      which ROWS a permitted command may touch, not which commands are
--      permitted. The REVOKE is what actually removes the permission.
--   2. A BEFORE UPDATE OR DELETE trigger that unconditionally raises.
--      Defense in depth: it still fires for roles the REVOKE doesn't reach
--      (the table owner / a superuser bypass RLS and are immune to
--      GRANTs/REVOKEs on objects they own outright), and it survives a
--      future migration that accidentally re-grants UPDATE/DELETE to
--      app_user.
REVOKE UPDATE, DELETE ON TABLE "proposal_event" FROM "app_user";--> statement-breakpoint
CREATE FUNCTION "proposal_event_append_only_guard"() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'proposal_event is append-only: % is not permitted', TG_OP;
END;
$$;--> statement-breakpoint
CREATE TRIGGER "proposal_event_append_only"
BEFORE UPDATE OR DELETE ON "proposal_event"
FOR EACH ROW EXECUTE FUNCTION "proposal_event_append_only_guard"();
