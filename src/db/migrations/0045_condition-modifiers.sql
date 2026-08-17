-- 0045 — conditions: the named, banded adjustments that make a price reflect
-- the job, and the per-line record of what each one actually did.
--
-- PURELY ADDITIVE. Two new tables, nothing altered, nothing dropped: no
-- existing row changes and no existing total moves (SC-010). The tables are
-- empty until T039 seeds the industry bands and a contractor opts in, so this
-- migration is inert on its own, which is the property that makes rewriting
-- the money model safe to attempt one increment at a time (research.md D16).
--
-- WHY `estimate_line_modifier` COPIES EVERYTHING rather than pointing at the
-- catalog. `condition_modifier_id` is nullable and is provenance only. What
-- decided the money — the code, the name, the target, the factor, the order,
-- the basis it multiplied, what it added, and the sentence explaining why —
-- is snapshotted onto the line at pricing time. A contractor who retunes
-- their steep band next month must not thereby change an estimate they have
-- already approved and sent (FR-009, SC-009), and no care at read time can
-- give that guarantee if the factor lives only in the catalog.
--
-- TWO UNIQUE INDEXES, both structural guards rather than tidiness:
--
--   * `condition_modifier_company_code_unique` (partial, live rows only) —
--     a code is what a bid document prints and what the AI's
--     `modifier_codes_suggested` names, so it has to identify one thing.
--     Partial on `deleted_at is null` so a deleted band's code can be reused.
--
--   * `estimate_line_modifier_line_code_unique` — a code applied twice to one
--     line double-counts its own delta and breaks the closure invariant: the
--     "why is this number what it is" panel would show two rows summing to
--     more than the line actually moved. Re-pricing deletes and re-inserts
--     inside one transaction, so the honest path is unaffected; a writer that
--     forgets to clear the old rows fails here, on its second insert. A test
--     catches the writers it was told about; an index catches the one nobody
--     mentioned (the reasoning migration 0044 records).
--
-- `ON DELETE CASCADE` on `estimate_line_id`, and only there: `deleteLine`
-- hard-deletes a line that no AI event points at, and orphaned explanations
-- of a line that no longer exists are worse than no explanations. The
-- catalog reference deliberately does NOT cascade — deleting a band must not
-- silently erase the record of what it charged.
CREATE TABLE "condition_modifier" (
	"company_id" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"code" text NOT NULL,
	"name" text NOT NULL,
	"category" text NOT NULL,
	"target" text NOT NULL,
	"factor_bps" integer NOT NULL,
	"apply_order" integer DEFAULT 100 NOT NULL,
	"condition" jsonb,
	"applies_to_kinds" text[],
	"origin" text NOT NULL,
	"baseline_labeled" boolean DEFAULT false NOT NULL,
	"active" boolean DEFAULT true NOT NULL,
	"deleted_at" timestamp with time zone,
	CONSTRAINT "condition_modifier_code_check" CHECK (length(btrim("condition_modifier"."code")) > 0),
	CONSTRAINT "condition_modifier_category_check" CHECK ("condition_modifier"."category" in ('pitch', 'story', 'layers', 'access', 'shift', 'complexity', 'region', 'other')),
	CONSTRAINT "condition_modifier_target_check" CHECK ("condition_modifier"."target" in ('material', 'labor', 'equipment', 'sub', 'other', 'all')),
	CONSTRAINT "condition_modifier_factor_bps_check" CHECK ("condition_modifier"."factor_bps" > -10000),
	CONSTRAINT "condition_modifier_origin_check" CHECK ("condition_modifier"."origin" in ('baseline', 'manual')),
	CONSTRAINT "condition_modifier_applies_to_kinds_check" CHECK ("condition_modifier"."applies_to_kinds" is null or array_length("condition_modifier"."applies_to_kinds", 1) > 0)
);
--> statement-breakpoint
ALTER TABLE "condition_modifier" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "estimate_line_modifier" (
	"company_id" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"estimate_line_id" uuid NOT NULL,
	"condition_modifier_id" uuid,
	"code" text NOT NULL,
	"name" text NOT NULL,
	"target" text NOT NULL,
	"factor_bps" integer NOT NULL,
	"apply_order" integer NOT NULL,
	"basis_cents" integer NOT NULL,
	"delta_cents" integer NOT NULL,
	"line_delta_cents" integer NOT NULL,
	"reason" text NOT NULL,
	"source" text NOT NULL,
	"baseline_labeled" boolean DEFAULT false NOT NULL,
	CONSTRAINT "estimate_line_modifier_code_check" CHECK (length(btrim("estimate_line_modifier"."code")) > 0),
	CONSTRAINT "estimate_line_modifier_target_check" CHECK ("estimate_line_modifier"."target" in ('material', 'labor', 'equipment', 'sub', 'other', 'all')),
	CONSTRAINT "estimate_line_modifier_factor_bps_check" CHECK ("estimate_line_modifier"."factor_bps" > -10000),
	CONSTRAINT "estimate_line_modifier_basis_cents_check" CHECK ("estimate_line_modifier"."basis_cents" >= 0),
	CONSTRAINT "estimate_line_modifier_reason_check" CHECK (length(btrim("estimate_line_modifier"."reason")) > 0),
	CONSTRAINT "estimate_line_modifier_source_check" CHECK ("estimate_line_modifier"."source" in ('auto', 'manual', 'ai_suggested'))
);
--> statement-breakpoint
ALTER TABLE "estimate_line_modifier" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "condition_modifier" ADD CONSTRAINT "condition_modifier_company_id_company_id_fk" FOREIGN KEY ("company_id") REFERENCES "public"."company"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "estimate_line_modifier" ADD CONSTRAINT "estimate_line_modifier_company_id_company_id_fk" FOREIGN KEY ("company_id") REFERENCES "public"."company"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "estimate_line_modifier" ADD CONSTRAINT "estimate_line_modifier_estimate_line_id_estimate_line_id_fk" FOREIGN KEY ("estimate_line_id") REFERENCES "public"."estimate_line"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "estimate_line_modifier" ADD CONSTRAINT "estimate_line_modifier_condition_modifier_id_condition_modifier_id_fk" FOREIGN KEY ("condition_modifier_id") REFERENCES "public"."condition_modifier"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "condition_modifier_company_id_idx" ON "condition_modifier" USING btree ("company_id");--> statement-breakpoint
CREATE INDEX "condition_modifier_company_active_idx" ON "condition_modifier" USING btree ("company_id","apply_order","code") WHERE "condition_modifier"."deleted_at" is null and "condition_modifier"."active";--> statement-breakpoint
CREATE UNIQUE INDEX "condition_modifier_company_code_unique" ON "condition_modifier" USING btree ("company_id","code") WHERE "condition_modifier"."deleted_at" is null;--> statement-breakpoint
CREATE INDEX "estimate_line_modifier_company_id_idx" ON "estimate_line_modifier" USING btree ("company_id");--> statement-breakpoint
CREATE INDEX "estimate_line_modifier_estimate_line_id_idx" ON "estimate_line_modifier" USING btree ("estimate_line_id");--> statement-breakpoint
CREATE INDEX "estimate_line_modifier_condition_modifier_id_idx" ON "estimate_line_modifier" USING btree ("condition_modifier_id");--> statement-breakpoint
CREATE UNIQUE INDEX "estimate_line_modifier_line_code_unique" ON "estimate_line_modifier" USING btree ("estimate_line_id","code");--> statement-breakpoint
CREATE POLICY "condition_modifier_tenant_isolation" ON "condition_modifier" AS PERMISSIVE FOR ALL TO "app_user" USING (company_id = nullif(current_setting('app.company_id', true), '')::uuid) WITH CHECK (company_id = nullif(current_setting('app.company_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "estimate_line_modifier_tenant_isolation" ON "estimate_line_modifier" AS PERMISSIVE FOR ALL TO "app_user" USING (company_id = nullif(current_setting('app.company_id', true), '')::uuid) WITH CHECK (company_id = nullif(current_setting('app.company_id', true), '')::uuid);