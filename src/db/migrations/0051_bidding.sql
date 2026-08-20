-- 0051 — commercial bidding: the four tables that make this product
-- submittable to a general contractor, plus the `estimator` role that assembles
-- one (T062/T063/T068, FR-025 to FR-032a, FR-029f).
--
-- PURELY ADDITIVE. Four new tables and one widened CHECK; no existing row
-- changes, no existing total moves, and nothing residential is touched
-- (FR-029c). The tables are empty until a contractor records their first
-- invitation to bid.
--
-- THE ROLE CHANGE RIDES WITH THE TABLES, and belongs to them: `estimator`
-- exists because bidding does. Widening `app_user_role_check` from two values
-- to three cannot reject a row that already satisfies it, so the DROP/ADD pair
-- below is safe on a populated table. It does NOT widen `sales`: every guard in
-- the codebase is either an exact `requireRole('owner_office')` match, whose
-- answer a third value cannot change, or the assignment scope in
-- src/lib/auth.ts, whose `sales` branch is untouched (FR-029h, asserted from the
-- code in src/lib/auth.roles.test.ts).
--
-- WHY `bid_delivery` GETS A TRIGGER. data-model.md calls it append-only, and a
-- row on it is an ATTEMPT rather than a mutable state: an email that leaves and
-- later bounces is two rows, not one row edited. FR-029e turns on that
-- distinction — "a bid believed sent and never received is indistinguishable
-- from a missed deadline" — and only a record that still holds what was
-- believed at the time can tell the two apart afterwards. Same two-layer shape
-- as `audit_log` (0004), `proposal_event` (0015) and `job_actuals` (0034):
-- REVOKE for `app_user`, plus a trigger that also catches the table owner, whom
-- a REVOKE cannot reach.
--
-- WHY `bid_package` GETS A CONDITIONAL DELETE GUARD RATHER THAN A REVOKE.
-- FR-029 makes a SUBMITTED package a permanent record; it says nothing about an
-- invitation somebody opened by mistake and wants gone. So the trigger refuses
-- exactly the deletes FR-029 forbids and leaves the rest to a future group,
-- rather than a blanket REVOKE that would have to be undone.
--
-- WHAT IS NOT HERE. `bid_package.opportunity_id` (data-model.md) waits for
-- migration 0052, which creates `opportunity` and can therefore declare the
-- column AND its foreign key together; a uuid pointing at a table that does not
-- exist is not a reference. The company setting designating which compliance
-- document kinds block a submission (FR-032a) waits for 0053 alongside
-- `compliance_document` itself — until then the submit gate reads the default
-- set from code and REFUSES rather than passing a check it cannot perform.
CREATE TABLE "bid_addendum" (
	"company_id" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"bid_package_id" uuid NOT NULL,
	"number" text NOT NULL,
	"issued_on" date,
	"received_at" timestamp with time zone DEFAULT now() NOT NULL,
	"summary" text NOT NULL,
	"document_storage_key" text,
	"acknowledged_at" timestamp with time zone,
	"acknowledged_by" uuid,
	"requires_reprice" boolean DEFAULT false NOT NULL,
	"recorded_after_submission" boolean DEFAULT false NOT NULL,
	CONSTRAINT "bid_addendum_number_check" CHECK (length(btrim("bid_addendum"."number")) > 0),
	CONSTRAINT "bid_addendum_summary_check" CHECK (length(btrim("bid_addendum"."summary")) > 0),
	CONSTRAINT "bid_addendum_acknowledged_check" CHECK (("bid_addendum"."acknowledged_at" is not null) = ("bid_addendum"."acknowledged_by" is not null))
);
--> statement-breakpoint
ALTER TABLE "bid_addendum" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "bid_delivery" (
	"company_id" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"bid_package_id" uuid NOT NULL,
	"method" text NOT NULL,
	"recipient" text,
	"sent_at" timestamp with time zone DEFAULT now() NOT NULL,
	"document_hash" text NOT NULL,
	"delivery_status" text NOT NULL,
	"failure_reason" text,
	"sent_by" uuid,
	CONSTRAINT "bid_delivery_method_check" CHECK ("bid_delivery"."method" in ('download', 'email')),
	CONSTRAINT "bid_delivery_status_check" CHECK ("bid_delivery"."delivery_status" in ('recorded', 'sent', 'failed')),
	CONSTRAINT "bid_delivery_recipient_check" CHECK ("bid_delivery"."method" <> 'email' or ("bid_delivery"."recipient" is not null and length(btrim("bid_delivery"."recipient")) > 0)),
	CONSTRAINT "bid_delivery_failure_reason_check" CHECK (("bid_delivery"."delivery_status" = 'failed') = ("bid_delivery"."failure_reason" is not null)),
	CONSTRAINT "bid_delivery_document_hash_check" CHECK (length(btrim("bid_delivery"."document_hash")) > 0)
);
--> statement-breakpoint
ALTER TABLE "bid_delivery" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "bid_package" (
	"company_id" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"estimate_id" uuid,
	"lead_id" uuid,
	"general_contractor_name" text NOT NULL,
	"project_name" text NOT NULL,
	"official_url" text,
	"due_at" timestamp with time zone NOT NULL,
	"status" text DEFAULT 'invited' NOT NULL,
	"bid_no_bid_reason" text,
	"submitted_at" timestamp with time zone,
	"submitted_by" uuid,
	"outcome" text,
	"outcome_recorded_at" timestamp with time zone,
	"subcontract_value_cents" bigint,
	"subcontract_executed_on" date,
	"created_by" uuid NOT NULL,
	CONSTRAINT "bid_package_status_check" CHECK ("bid_package"."status" in ('invited', 'bidding', 'priced', 'submitted', 'missed', 'no_bid', 'awarded', 'lost', 'no_decision')),
	CONSTRAINT "bid_package_gc_name_check" CHECK (length(btrim("bid_package"."general_contractor_name")) > 0),
	CONSTRAINT "bid_package_project_name_check" CHECK (length(btrim("bid_package"."project_name")) > 0),
	CONSTRAINT "bid_package_no_bid_reason_check" CHECK ("bid_package"."status" <> 'no_bid' or ("bid_package"."bid_no_bid_reason" is not null and length(btrim("bid_package"."bid_no_bid_reason")) > 0)),
	CONSTRAINT "bid_package_submission_check" CHECK (("bid_package"."status" in ('submitted', 'awarded', 'lost', 'no_decision')) = ("bid_package"."submitted_at" is not null)),
	CONSTRAINT "bid_package_submitted_by_check" CHECK (("bid_package"."submitted_at" is not null) = ("bid_package"."submitted_by" is not null)),
	CONSTRAINT "bid_package_outcome_check" CHECK (case when "bid_package"."status" in ('awarded', 'lost', 'no_decision')
            then "bid_package"."outcome" = "bid_package"."status" and "bid_package"."outcome_recorded_at" is not null
            else "bid_package"."outcome" is null and "bid_package"."outcome_recorded_at" is null end),
	CONSTRAINT "bid_package_subcontract_check" CHECK (("bid_package"."subcontract_value_cents" is null and "bid_package"."subcontract_executed_on" is null) or "bid_package"."status" = 'awarded'),
	CONSTRAINT "bid_package_subcontract_value_check" CHECK ("bid_package"."subcontract_value_cents" is null or "bid_package"."subcontract_value_cents" >= 0)
);
--> statement-breakpoint
ALTER TABLE "bid_package" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "scope_statement" (
	"company_id" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"bid_package_id" uuid NOT NULL,
	"kind" text NOT NULL,
	"position" integer NOT NULL,
	"body" text NOT NULL,
	CONSTRAINT "scope_statement_kind_check" CHECK ("scope_statement"."kind" in ('inclusion', 'exclusion', 'clarification', 'assumption')),
	CONSTRAINT "scope_statement_body_check" CHECK (length(btrim("scope_statement"."body")) > 0)
);
--> statement-breakpoint
ALTER TABLE "scope_statement" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "app_user" DROP CONSTRAINT "app_user_role_check";--> statement-breakpoint
ALTER TABLE "bid_addendum" ADD CONSTRAINT "bid_addendum_company_id_company_id_fk" FOREIGN KEY ("company_id") REFERENCES "public"."company"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "bid_addendum" ADD CONSTRAINT "bid_addendum_bid_package_id_bid_package_id_fk" FOREIGN KEY ("bid_package_id") REFERENCES "public"."bid_package"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "bid_addendum" ADD CONSTRAINT "bid_addendum_acknowledged_by_app_user_id_fk" FOREIGN KEY ("acknowledged_by") REFERENCES "public"."app_user"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "bid_delivery" ADD CONSTRAINT "bid_delivery_company_id_company_id_fk" FOREIGN KEY ("company_id") REFERENCES "public"."company"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "bid_delivery" ADD CONSTRAINT "bid_delivery_bid_package_id_bid_package_id_fk" FOREIGN KEY ("bid_package_id") REFERENCES "public"."bid_package"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "bid_delivery" ADD CONSTRAINT "bid_delivery_sent_by_app_user_id_fk" FOREIGN KEY ("sent_by") REFERENCES "public"."app_user"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "bid_package" ADD CONSTRAINT "bid_package_company_id_company_id_fk" FOREIGN KEY ("company_id") REFERENCES "public"."company"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "bid_package" ADD CONSTRAINT "bid_package_estimate_id_estimate_id_fk" FOREIGN KEY ("estimate_id") REFERENCES "public"."estimate"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "bid_package" ADD CONSTRAINT "bid_package_lead_id_lead_id_fk" FOREIGN KEY ("lead_id") REFERENCES "public"."lead"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "bid_package" ADD CONSTRAINT "bid_package_submitted_by_app_user_id_fk" FOREIGN KEY ("submitted_by") REFERENCES "public"."app_user"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "bid_package" ADD CONSTRAINT "bid_package_created_by_app_user_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."app_user"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "scope_statement" ADD CONSTRAINT "scope_statement_company_id_company_id_fk" FOREIGN KEY ("company_id") REFERENCES "public"."company"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "scope_statement" ADD CONSTRAINT "scope_statement_bid_package_id_bid_package_id_fk" FOREIGN KEY ("bid_package_id") REFERENCES "public"."bid_package"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "bid_addendum_company_id_idx" ON "bid_addendum" USING btree ("company_id");--> statement-breakpoint
CREATE INDEX "bid_addendum_bid_package_id_idx" ON "bid_addendum" USING btree ("bid_package_id");--> statement-breakpoint
CREATE INDEX "bid_addendum_acknowledged_by_idx" ON "bid_addendum" USING btree ("acknowledged_by");--> statement-breakpoint
CREATE UNIQUE INDEX "bid_addendum_package_number_unique" ON "bid_addendum" USING btree ("bid_package_id","number");--> statement-breakpoint
CREATE INDEX "bid_delivery_company_id_idx" ON "bid_delivery" USING btree ("company_id");--> statement-breakpoint
CREATE INDEX "bid_delivery_bid_package_id_idx" ON "bid_delivery" USING btree ("bid_package_id");--> statement-breakpoint
CREATE INDEX "bid_delivery_sent_by_idx" ON "bid_delivery" USING btree ("sent_by");--> statement-breakpoint
CREATE INDEX "bid_package_company_id_idx" ON "bid_package" USING btree ("company_id");--> statement-breakpoint
CREATE INDEX "bid_package_company_due_idx" ON "bid_package" USING btree ("company_id","due_at");--> statement-breakpoint
CREATE INDEX "bid_package_estimate_id_idx" ON "bid_package" USING btree ("estimate_id");--> statement-breakpoint
CREATE INDEX "bid_package_lead_id_idx" ON "bid_package" USING btree ("lead_id");--> statement-breakpoint
CREATE INDEX "bid_package_submitted_by_idx" ON "bid_package" USING btree ("submitted_by");--> statement-breakpoint
CREATE INDEX "bid_package_created_by_idx" ON "bid_package" USING btree ("created_by");--> statement-breakpoint
CREATE INDEX "scope_statement_company_id_idx" ON "scope_statement" USING btree ("company_id");--> statement-breakpoint
CREATE INDEX "scope_statement_bid_package_id_idx" ON "scope_statement" USING btree ("bid_package_id");--> statement-breakpoint
CREATE UNIQUE INDEX "scope_statement_package_kind_position_unique" ON "scope_statement" USING btree ("bid_package_id","kind","position");--> statement-breakpoint
ALTER TABLE "app_user" ADD CONSTRAINT "app_user_role_check" CHECK ("app_user"."role" in ('owner_office', 'sales', 'estimator'));--> statement-breakpoint
CREATE POLICY "bid_addendum_tenant_isolation" ON "bid_addendum" AS PERMISSIVE FOR ALL TO "app_user" USING (company_id = nullif(current_setting('app.company_id', true), '')::uuid) WITH CHECK (company_id = nullif(current_setting('app.company_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "bid_delivery_tenant_isolation" ON "bid_delivery" AS PERMISSIVE FOR ALL TO "app_user" USING (company_id = nullif(current_setting('app.company_id', true), '')::uuid) WITH CHECK (company_id = nullif(current_setting('app.company_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "bid_package_tenant_isolation" ON "bid_package" AS PERMISSIVE FOR ALL TO "app_user" USING (company_id = nullif(current_setting('app.company_id', true), '')::uuid) WITH CHECK (company_id = nullif(current_setting('app.company_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "scope_statement_tenant_isolation" ON "scope_statement" AS PERMISSIVE FOR ALL TO "app_user" USING (company_id = nullif(current_setting('app.company_id', true), '')::uuid) WITH CHECK (company_id = nullif(current_setting('app.company_id', true), '')::uuid);
--> statement-breakpoint
REVOKE UPDATE, DELETE ON TABLE "bid_delivery" FROM "app_user";--> statement-breakpoint
CREATE FUNCTION "bid_delivery_append_only_guard"() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'bid_delivery is append-only (a row records one delivery ATTEMPT, FR-029e): % is not permitted', TG_OP;
END;
$$;--> statement-breakpoint
CREATE TRIGGER "bid_delivery_append_only"
BEFORE UPDATE OR DELETE ON "bid_delivery"
FOR EACH ROW EXECUTE FUNCTION "bid_delivery_append_only_guard"();--> statement-breakpoint
CREATE FUNCTION "bid_package_submitted_permanent_guard"() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'bid_package % was submitted on % and is a permanent record (FR-029); it cannot be deleted', OLD."id", OLD."submitted_at";
END;
$$;--> statement-breakpoint
CREATE TRIGGER "bid_package_submitted_permanent"
BEFORE DELETE ON "bid_package"
FOR EACH ROW WHEN (OLD."submitted_at" IS NOT NULL)
EXECUTE FUNCTION "bid_package_submitted_permanent_guard"();
