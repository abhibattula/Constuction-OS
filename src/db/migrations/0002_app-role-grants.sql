-- Custom migration (hand-written): DML privileges for the app_user role.
--
-- GRANTs are NOT the tenant-isolation mechanism — row-level security is
-- (see 0001_* policies). app_user gets ordinary DML on application tables;
-- RLS then filters every one of those commands per tenant.
--
-- ALTER DEFAULT PRIVILEGES covers tables created by FUTURE migrations, as
-- long as they run as the same user this migration ran as (the migration
-- runner / table owner) — so new tenant tables are automatically queryable
-- by app_user without a per-table GRANT. (The RLS policy itself comes from
-- defining the table with tenantTable(...) in src/db/schema/tenant.ts.)
GRANT USAGE ON SCHEMA public TO app_user;--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO app_user;--> statement-breakpoint
GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO app_user;--> statement-breakpoint
ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO app_user;--> statement-breakpoint
ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT USAGE, SELECT ON SEQUENCES TO app_user;
