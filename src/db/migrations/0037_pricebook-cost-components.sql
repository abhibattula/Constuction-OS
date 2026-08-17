-- 0037 — the five cost components, and the crew they can be derived from.
--
-- ADDITIVE, THEN BACKFILL, THEN ENFORCE (research.md D16). Nothing is
-- dropped here: `unit_cost_cents` stays, and stays authoritative, because it
-- is what `computeLineAmounts` reads and what the assembly insert, the AI
-- pricing path, the CSV importer, the baseline seed and the export bundle
-- all still write. The five components are seeded from `kind` so every
-- existing row's sum is exactly the price it already had — no catalog row's
-- money moves (SC-010).
--
-- EVERY DEFAULT IS NEUTRAL. `labor_basis = 'none'`, `labor_cost_source =
-- 'override'`, `waste_applies = false`, `taxable = true`: a company that
-- opts into nothing prices exactly as it did yesterday, and
-- src/modules/estimate/totals.regression.test.ts is the standing proof.
--
-- Steps, in order:
--   1. `crew` (RLS + tenant-isolation policy, every FK indexed)
--   2. the new `price_book_item` columns, all defaulted
--   3. the FKs and indexes
--   4. THE BACKFILL — component from `kind`; `waste_applies` from whether an
--      item's own assembly formula references `waste_bps`
--   5. the sum CHECK, added NOT VALID and then VALIDATEd, so the exclusive
--      lock on the table lasts a statement rather than a full scan
--   6. the remaining CHECKs (each touches only just-added columns, whose
--      values are all NULL or the neutral default, so validation is trivial)
CREATE TABLE "crew" (
	"company_id" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"name" text NOT NULL,
	"size" integer NOT NULL,
	"base_hourly_cents" integer NOT NULL,
	"burden_bps" integer DEFAULT 0 NOT NULL,
	"hours_per_day" numeric(4, 2) DEFAULT 8 NOT NULL,
	"origin" text NOT NULL,
	"baseline_labeled" boolean DEFAULT false NOT NULL,
	"deleted_at" timestamp with time zone,
	CONSTRAINT "crew_size_check" CHECK ("crew"."size" > 0),
	CONSTRAINT "crew_base_hourly_cents_check" CHECK ("crew"."base_hourly_cents" >= 0),
	CONSTRAINT "crew_burden_bps_check" CHECK ("crew"."burden_bps" >= 0),
	CONSTRAINT "crew_hours_per_day_check" CHECK ("crew"."hours_per_day" > 0),
	CONSTRAINT "crew_origin_check" CHECK ("crew"."origin" in ('baseline', 'manual'))
);
--> statement-breakpoint
ALTER TABLE "crew" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "price_book_item" ADD COLUMN "material_cost_cents" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "price_book_item" ADD COLUMN "labor_cost_cents" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "price_book_item" ADD COLUMN "equipment_cost_cents" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "price_book_item" ADD COLUMN "sub_cost_cents" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "price_book_item" ADD COLUMN "other_cost_cents" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "price_book_item" ADD COLUMN "labor_basis" text DEFAULT 'none' NOT NULL;--> statement-breakpoint
ALTER TABLE "price_book_item" ADD COLUMN "crew_id" uuid;--> statement-breakpoint
ALTER TABLE "price_book_item" ADD COLUMN "production_rate" numeric(10, 3);--> statement-breakpoint
ALTER TABLE "price_book_item" ADD COLUMN "crew_hours_per_unit" numeric(10, 4);--> statement-breakpoint
ALTER TABLE "price_book_item" ADD COLUMN "labor_cost_source" text DEFAULT 'override' NOT NULL;--> statement-breakpoint
ALTER TABLE "price_book_item" ADD COLUMN "labor_cost_recomputed_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "price_book_item" ADD COLUMN "waste_applies" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "price_book_item" ADD COLUMN "default_waste_bps" integer;--> statement-breakpoint
ALTER TABLE "price_book_item" ADD COLUMN "taxable" boolean DEFAULT true NOT NULL;--> statement-breakpoint
ALTER TABLE "price_book_item" ADD COLUMN "vendor_name" text;--> statement-breakpoint
ALTER TABLE "price_book_item" ADD COLUMN "effective_from" date;--> statement-breakpoint
ALTER TABLE "price_book_item" ADD COLUMN "effective_to" date;--> statement-breakpoint
ALTER TABLE "crew" ADD CONSTRAINT "crew_company_id_company_id_fk" FOREIGN KEY ("company_id") REFERENCES "public"."company"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "crew_company_id_idx" ON "crew" USING btree ("company_id");--> statement-breakpoint
ALTER TABLE "price_book_item" ADD CONSTRAINT "price_book_item_crew_id_crew_id_fk" FOREIGN KEY ("crew_id") REFERENCES "public"."crew"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "price_book_item_crew_id_idx" ON "price_book_item" USING btree ("crew_id");--> statement-breakpoint
-- BACKFILL 1 of 2 — the component split, from `kind`.
--
-- `kind` is the only categorical fact the shipped schema has about a
-- catalog row, and the contractor chose it, so this is a read of recorded
-- data rather than a guess. The whole of `unit_cost_cents` lands in exactly
-- one component, which is what keeps the sum CHECK below satisfiable and
-- every price identical.
--
-- `disposal` -> `other`, NOT `sub` and emphatically not `labor`. A dumpster
-- haul is neither material, labor nor equipment; calling it `sub` would
-- assert a subcontract that may not exist, and putting it in `labor` would
-- silently inflate the per-labor-hour overhead basis two increments from
-- now, with nothing pointing back at this line. Same reasoning as FR-038d,
-- applied to the catalog side. Mirrored in TypeScript by
-- COST_COMPONENT_BY_KIND (src/db/schema/pricebook.ts), which the CSV
-- importer and the property test both read.
UPDATE "price_book_item" SET "material_cost_cents" = "unit_cost_cents" WHERE "kind" = 'material';--> statement-breakpoint
UPDATE "price_book_item" SET "labor_cost_cents" = "unit_cost_cents" WHERE "kind" = 'labor';--> statement-breakpoint
UPDATE "price_book_item" SET "equipment_cost_cents" = "unit_cost_cents" WHERE "kind" = 'equipment';--> statement-breakpoint
UPDATE "price_book_item" SET "other_cost_cents" = "unit_cost_cents" WHERE "kind" in ('disposal', 'other');--> statement-breakpoint
-- BACKFILL 2 of 2 — `waste_applies`, DATA-DRIVEN, NEVER NAME-MATCHED.
--
-- research.md D7: waste applies to field shingles. Starter course, ridge and
-- hip cap, drip edge and flashing are separate quantities — which is
-- precisely why they are the most commonly forgotten line items in the
-- trade. The one recorded fact about which items already take waste is
-- whether their own assembly formula multiplies by `(1 + waste_bps/10000)`,
-- so that is what this reads. Matching on an item's NAME would be wrong in
-- both directions: it would set the flag on a "Ridge Cap Shingles" row that
-- takes no waste, and miss a contractor's "Field Shingle - 30yr Arch" that
-- does.
--
-- The regex requires `waste_bps` to appear as a whole identifier, so a
-- formula mentioning some other token that merely contains those characters
-- does not trip it.
UPDATE "price_book_item" SET "waste_applies" = true
WHERE EXISTS (
	SELECT 1 FROM "assembly_item"
	WHERE "assembly_item"."price_book_item_id" = "price_book_item"."id"
		AND "assembly_item"."quantity_formula" ~ '(^|[^A-Za-z0-9_])waste_bps([^A-Za-z0-9_]|$)'
);--> statement-breakpoint
-- ENFORCE. NOT VALID first: the constraint applies to every subsequent
-- INSERT/UPDATE immediately while taking only a brief lock, and VALIDATE
-- then scans the existing rows under a weaker lock. Two statements rather
-- than one because the one-statement form holds ACCESS EXCLUSIVE for the
-- whole scan, which on a large catalog is a visible outage.
ALTER TABLE "price_book_item" ADD CONSTRAINT "price_book_item_components_sum_check" CHECK ("price_book_item"."material_cost_cents" + "price_book_item"."labor_cost_cents" + "price_book_item"."equipment_cost_cents" + "price_book_item"."sub_cost_cents" + "price_book_item"."other_cost_cents" = "price_book_item"."unit_cost_cents") NOT VALID;--> statement-breakpoint
ALTER TABLE "price_book_item" VALIDATE CONSTRAINT "price_book_item_components_sum_check";--> statement-breakpoint
ALTER TABLE "price_book_item" ADD CONSTRAINT "price_book_item_labor_basis_check" CHECK ("price_book_item"."labor_basis" in ('none', 'flat', 'crew_production', 'crew_hours'));--> statement-breakpoint
ALTER TABLE "price_book_item" ADD CONSTRAINT "price_book_item_labor_cost_source_check" CHECK ("price_book_item"."labor_cost_source" in ('override', 'derived'));--> statement-breakpoint
ALTER TABLE "price_book_item" ADD CONSTRAINT "price_book_item_crew_production_check" CHECK ("price_book_item"."labor_basis" <> 'crew_production' or ("price_book_item"."crew_id" is not null and "price_book_item"."production_rate" is not null and "price_book_item"."production_rate" > 0));--> statement-breakpoint
ALTER TABLE "price_book_item" ADD CONSTRAINT "price_book_item_crew_hours_check" CHECK ("price_book_item"."labor_basis" <> 'crew_hours' or ("price_book_item"."crew_id" is not null and "price_book_item"."crew_hours_per_unit" is not null and "price_book_item"."crew_hours_per_unit" > 0));--> statement-breakpoint
ALTER TABLE "price_book_item" ADD CONSTRAINT "price_book_item_effective_range_check" CHECK ("price_book_item"."effective_from" is null or "price_book_item"."effective_to" is null or "price_book_item"."effective_to" >= "price_book_item"."effective_from");--> statement-breakpoint
CREATE POLICY "crew_tenant_isolation" ON "crew" AS PERMISSIVE FOR ALL TO "app_user" USING (company_id = nullif(current_setting('app.company_id', true), '')::uuid) WITH CHECK (company_id = nullif(current_setting('app.company_id', true), '')::uuid);
