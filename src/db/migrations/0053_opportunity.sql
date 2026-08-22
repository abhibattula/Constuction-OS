-- 0053 -- public bid opportunities: the approved-source registry, the
-- solicitations retrieved through it, the bid/no-bid decision recorded against
-- each one, the company's service area and trade classification, and the
-- `bid_package.opportunity_id` that group G1 deliberately left out (T083,
-- FR-033 to FR-038).
--
-- PURELY ADDITIVE. Three new tables, four new columns, three new CHECKs on
-- `company` and one foreign key on `bid_package`. No existing row changes, no
-- backfill, no total moves, nothing residential is touched (FR-038b, FR-038c).
-- The three tables are empty until a contractor opens the opportunities view
-- and asks for a refresh, and the four columns are NULL -- which reads as NOT
-- CONFIGURED, not as "matches nothing", which is the distinction FR-033d turns
-- on.
--
-- WHY `opportunity_source` EXISTS AS A TABLE AT ALL. FR-037: "System MUST
-- ingest only from an explicit, recorded list of approved sources, where each
-- entry states the basis on which access is permitted; ingesting from a source
-- absent from that list MUST be impossible without adding it." This table IS
-- that list. `access_basis` is NOT NULL with a non-empty CHECK because a source
-- whose permission nobody wrote down is a source nobody checked, and `base_url`
-- must be https because it is the only URL the retrieval path will fetch. The
-- row is half of what a source needs; the other half is an adapter registered
-- in code under the same key, whose pinned origin the row's `base_url` must
-- match. Neither lock opens the other, and no column here holds a credential.
--
-- WHY `opportunity.official_url` IS NOT NULL AND MUST BE https. SC-007 says
-- "100% of presented opportunities carry a working link to their official
-- public source". A test asserts that of the rows it happens to create; a CHECK
-- asserts it of every row anything will ever write, including an adapter nobody
-- has written yet. A record of a public solicitation that cannot be traced back
-- to the public solicitation is a rumour.
--
-- WHY `bid_package.opportunity_id` LANDS HERE AND NOT IN 0051. It points at
-- `opportunity`, and until this file there was no such table -- a uuid column
-- referencing nothing is not a reference, it is a hope (G1 concern 5). The
-- column and its foreign key are declared together, in the migration that can
-- declare both.
--
-- WHY THERE IS NO DELETE GUARD AND NO APPEND-ONLY TRIGGER. FR-033a retains
-- opportunities and decisions indefinitely, and `opportunity_decision` carries
-- a unique index on `opportunity_id` so a decision cannot be quietly doubled;
-- but an opportunity is a copy of a public record rather than something this
-- company authored, and 0051's guards exist for documents a general contractor
-- was SENT. `opportunity.source_key` is likewise plain text and not a foreign
-- key: a company removing a source from its approved list must not thereby be
-- blocked, nor lose the bidding history it already recorded.
CREATE TABLE "opportunity" (
	"company_id" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"source_key" text NOT NULL,
	"external_id" text NOT NULL,
	"title" text NOT NULL,
	"agency" text NOT NULL,
	"naics_code" text,
	"place_of_performance" text,
	"place_of_performance_state" text,
	"place_of_performance_county" text,
	"posted_on" date,
	"due_at" timestamp with time zone,
	"official_url" text NOT NULL,
	"raw_payload" jsonb,
	"retrieved_at" timestamp with time zone DEFAULT now() NOT NULL,
	"withdrawn_at" timestamp with time zone,
	"withdrawn_observed_at" timestamp with time zone,
	CONSTRAINT "opportunity_source_key_present_check" CHECK (length(btrim("opportunity"."source_key")) > 0),
	CONSTRAINT "opportunity_external_id_check" CHECK (length(btrim("opportunity"."external_id")) > 0),
	CONSTRAINT "opportunity_title_check" CHECK (length(btrim("opportunity"."title")) > 0),
	CONSTRAINT "opportunity_agency_check" CHECK (length(btrim("opportunity"."agency")) > 0),
	CONSTRAINT "opportunity_official_url_check" CHECK ("opportunity"."official_url" like 'https://%'),
	CONSTRAINT "opportunity_withdrawn_check" CHECK (("opportunity"."withdrawn_at" is null) = ("opportunity"."withdrawn_observed_at" is null))
);
--> statement-breakpoint
ALTER TABLE "opportunity" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "opportunity_decision" (
	"company_id" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"opportunity_id" uuid NOT NULL,
	"decision" text NOT NULL,
	"reason" text,
	"decided_by" uuid NOT NULL,
	"decided_at" timestamp with time zone DEFAULT now() NOT NULL,
	"bid_package_id" uuid,
	CONSTRAINT "opportunity_decision_check" CHECK ("opportunity_decision"."decision" in ('pursue', 'no_bid')),
	CONSTRAINT "opportunity_decision_reason_check" CHECK ("opportunity_decision"."decision" <> 'no_bid' or ("opportunity_decision"."reason" is not null and length(btrim("opportunity_decision"."reason")) > 0)),
	CONSTRAINT "opportunity_decision_package_check" CHECK ("opportunity_decision"."bid_package_id" is null or "opportunity_decision"."decision" = 'pursue')
);
--> statement-breakpoint
ALTER TABLE "opportunity_decision" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "opportunity_source" (
	"company_id" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"key" text NOT NULL,
	"name" text NOT NULL,
	"access_basis" text NOT NULL,
	"base_url" text NOT NULL,
	"enabled" boolean DEFAULT true NOT NULL,
	CONSTRAINT "opportunity_source_key_check" CHECK (length(btrim("opportunity_source"."key")) > 0),
	CONSTRAINT "opportunity_source_name_check" CHECK (length(btrim("opportunity_source"."name")) > 0),
	CONSTRAINT "opportunity_source_access_basis_check" CHECK (length(btrim("opportunity_source"."access_basis")) > 0),
	CONSTRAINT "opportunity_source_base_url_check" CHECK ("opportunity_source"."base_url" like 'https://%')
);
--> statement-breakpoint
ALTER TABLE "opportunity_source" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "company" ADD COLUMN "service_area_states" text[];--> statement-breakpoint
ALTER TABLE "company" ADD COLUMN "service_area_counties" text[];--> statement-breakpoint
ALTER TABLE "company" ADD COLUMN "trade_classification_codes" text[];--> statement-breakpoint
ALTER TABLE "bid_package" ADD COLUMN "opportunity_id" uuid;--> statement-breakpoint
ALTER TABLE "opportunity" ADD CONSTRAINT "opportunity_company_id_company_id_fk" FOREIGN KEY ("company_id") REFERENCES "public"."company"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "opportunity_decision" ADD CONSTRAINT "opportunity_decision_company_id_company_id_fk" FOREIGN KEY ("company_id") REFERENCES "public"."company"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "opportunity_decision" ADD CONSTRAINT "opportunity_decision_opportunity_id_opportunity_id_fk" FOREIGN KEY ("opportunity_id") REFERENCES "public"."opportunity"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "opportunity_decision" ADD CONSTRAINT "opportunity_decision_decided_by_app_user_id_fk" FOREIGN KEY ("decided_by") REFERENCES "public"."app_user"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "opportunity_decision" ADD CONSTRAINT "opportunity_decision_bid_package_id_bid_package_id_fk" FOREIGN KEY ("bid_package_id") REFERENCES "public"."bid_package"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "opportunity_source" ADD CONSTRAINT "opportunity_source_company_id_company_id_fk" FOREIGN KEY ("company_id") REFERENCES "public"."company"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "opportunity_company_id_idx" ON "opportunity" USING btree ("company_id");--> statement-breakpoint
CREATE INDEX "opportunity_company_source_idx" ON "opportunity" USING btree ("company_id","source_key");--> statement-breakpoint
CREATE UNIQUE INDEX "opportunity_company_source_external_unique" ON "opportunity" USING btree ("company_id","source_key","external_id");--> statement-breakpoint
CREATE INDEX "opportunity_decision_company_id_idx" ON "opportunity_decision" USING btree ("company_id");--> statement-breakpoint
CREATE UNIQUE INDEX "opportunity_decision_opportunity_unique" ON "opportunity_decision" USING btree ("opportunity_id");--> statement-breakpoint
CREATE INDEX "opportunity_decision_decided_by_idx" ON "opportunity_decision" USING btree ("decided_by");--> statement-breakpoint
CREATE INDEX "opportunity_decision_bid_package_id_idx" ON "opportunity_decision" USING btree ("bid_package_id");--> statement-breakpoint
CREATE INDEX "opportunity_source_company_id_idx" ON "opportunity_source" USING btree ("company_id");--> statement-breakpoint
CREATE UNIQUE INDEX "opportunity_source_company_key_unique" ON "opportunity_source" USING btree ("company_id","key");--> statement-breakpoint
ALTER TABLE "bid_package" ADD CONSTRAINT "bid_package_opportunity_id_opportunity_id_fk" FOREIGN KEY ("opportunity_id") REFERENCES "public"."opportunity"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "bid_package_opportunity_id_idx" ON "bid_package" USING btree ("opportunity_id");--> statement-breakpoint
ALTER TABLE "company" ADD CONSTRAINT "company_service_area_states_check" CHECK ("company"."service_area_states" is null or array_length("company"."service_area_states", 1) > 0);--> statement-breakpoint
ALTER TABLE "company" ADD CONSTRAINT "company_service_area_counties_check" CHECK ("company"."service_area_counties" is null or array_length("company"."service_area_counties", 1) > 0);--> statement-breakpoint
ALTER TABLE "company" ADD CONSTRAINT "company_trade_classification_codes_check" CHECK ("company"."trade_classification_codes" is null or array_length("company"."trade_classification_codes", 1) > 0);--> statement-breakpoint
CREATE POLICY "opportunity_tenant_isolation" ON "opportunity" AS PERMISSIVE FOR ALL TO "app_user" USING (company_id = nullif(current_setting('app.company_id', true), '')::uuid) WITH CHECK (company_id = nullif(current_setting('app.company_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "opportunity_decision_tenant_isolation" ON "opportunity_decision" AS PERMISSIVE FOR ALL TO "app_user" USING (company_id = nullif(current_setting('app.company_id', true), '')::uuid) WITH CHECK (company_id = nullif(current_setting('app.company_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "opportunity_source_tenant_isolation" ON "opportunity_source" AS PERMISSIVE FOR ALL TO "app_user" USING (company_id = nullif(current_setting('app.company_id', true), '')::uuid) WITH CHECK (company_id = nullif(current_setting('app.company_id', true), '')::uuid);
