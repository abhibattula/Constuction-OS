-- Custom migration (hand-written): DB-level append-only enforcement for
-- audit_log (constitution VII — immutable audit trail). No drizzle-kit
-- diff produces this (REVOKE/triggers aren't part of the schema model —
-- same reason 0000/0002 are hand-written), so this file's SQL was authored
-- directly; meta/0004_snapshot.json carries the schema state forward
-- unchanged from 0003 (no table/column shape changed).
--
-- Two independent layers, deliberately redundant:
--
--   1. REVOKE UPDATE, DELETE — the privilege layer. Migration 0002's
--      `ALTER DEFAULT PRIVILEGES` granted app_user UPDATE/DELETE on
--      audit_log automatically at CREATE TABLE time (like every other
--      table); this migration takes it back. The tenant-isolation RLS
--      policy on audit_log (from tenantTable(...), see 0003) is `FOR ALL`
--      and does NOT itself block UPDATE/DELETE — RLS only filters which
--      ROWS a permitted command may touch, not which commands are
--      permitted. The REVOKE is what actually removes the permission.
--   2. A BEFORE UPDATE OR DELETE trigger that unconditionally raises.
--      Defense in depth: it still fires for roles the REVOKE doesn't
--      reach (the table owner / a superuser bypass RLS and are immune to
--      GRANTs/REVOKEs on objects they own outright — the trigger has no
--      such blind spot), and it survives a future migration that
--      accidentally re-grants UPDATE/DELETE to app_user.
REVOKE UPDATE, DELETE ON TABLE "audit_log" FROM "app_user";--> statement-breakpoint
CREATE FUNCTION "audit_log_append_only_guard"() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'audit_log is append-only: % is not permitted', TG_OP;
END;
$$;--> statement-breakpoint
CREATE TRIGGER "audit_log_append_only"
BEFORE UPDATE OR DELETE ON "audit_log"
FOR EACH ROW EXECUTE FUNCTION "audit_log_append_only_guard"();
