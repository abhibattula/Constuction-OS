-- Custom migration (hand-written): the non-privileged application role.
--
-- `app_user` is the role every tenant-scoped query runs as. The RLS
-- policies generated for tenant tables (see 0001_*) are attached TO this
-- role, and src/db/tenancy.ts#withCompany executes `SET LOCAL ROLE
-- app_user` inside every tenant transaction so queries never run with
-- table-owner privileges (table owners bypass non-forced RLS).
--
--   - NOLOGIN: assumed via SET ROLE, not used as a connection user by
--     default. (A production topology that connects directly as a non-owner
--     role can `ALTER ROLE app_user LOGIN` / create a login member of it —
--     RLS applies to it either way.)
--   - NOBYPASSRLS: explicit, though it is the default — this role must
--     never be able to skip row-level security.
--   - It owns no objects, so non-forced RLS always applies to it.
--
-- The GRANT makes the migration-running user (the table owner in the
-- default topology: Neon owner in production, `postgres` in pglite tests) a
-- member of app_user, which is what authorizes `SET ROLE app_user` on the
-- application's connection.
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'app_user') THEN
    CREATE ROLE app_user WITH NOLOGIN NOBYPASSRLS;
  END IF;
  IF current_user <> 'app_user' THEN
    EXECUTE format('GRANT app_user TO %I', current_user);
  END IF;
END
$$;
