-- 0050 -- estimate-level overhead, profit, contingency, tax basis and pricing
-- mode, on `estimate` and on `company` (T058, FR-017 / FR-021 / FR-021a /
-- FR-022 / FR-038b).
--
-- SIXTEEN COLUMNS, EVERY ONE NEUTRAL-DEFAULTED, AND THAT IS THE WHOLE POINT.
-- `pricing_mode = 'line_markup'` + `overhead_method = 'none'` + zero
-- contingency + zero profit + `tax_basis = 'full_subtotal'` reproduces the
-- shipped computation exactly, so every estimate that already exists -- in any
-- state, including drafted but never sent -- keeps the totals it had. FR-038b
-- is not a promise made in a comment: src/modules/estimate/
-- totals.regression.test.ts holds a byte-for-byte snapshot of the demo tenant
-- and a legacy corpus, both hand-derived, and it is what goes red if one of
-- these defaults turns out not to be neutral.
--
-- NO BACKFILL, AND NOTHING TO ENFORCE LATER. Unlike 0038/0048, these columns
-- carry no invariant about pre-existing data: their defaults ARE the correct
-- historical value, so the additive step is also the last step. The two-stage
-- dance (additive -> backfill -> enforce, research.md D16) exists for columns
-- whose correct value has to be computed from rows that already exist; nothing
-- here does.
--
-- WHY THE COMPANY ROW CARRIES THE SAME SIXTEEN. It seeds a new estimate and
-- does nothing else. `createEstimate` and `newRevision` copy these onto the
-- estimate, the pattern `tax_rate_bps` has always followed, and the estimate
-- is read from then on. FR-021a's "existing estimates MUST retain the pricing
-- mode they were created under" is that snapshot: reading the company at
-- compute time would let a settings change silently reprice approved work.
--
-- THE MARGIN BOUND IS NOT COSMETIC. Step 17 of contracts/api.md's computation
-- order takes a profit MARGIN as `burdened * profit_bps / (10000 -
-- profit_bps)`, so `profit_bps = 10000` divides by zero and anything above it
-- produces a negative price, quietly. The markup arm has no such bound (a 150%
-- markup is an ordinary thing to type), which is why the constraint is on the
-- PAIR rather than a range on the column.

ALTER TABLE "company" ADD COLUMN "pricing_mode" text DEFAULT 'line_markup' NOT NULL;--> statement-breakpoint
ALTER TABLE "company" ADD COLUMN "overhead_method" text DEFAULT 'none' NOT NULL;--> statement-breakpoint
ALTER TABLE "company" ADD COLUMN "overhead_rate_cents_per_hour" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "company" ADD COLUMN "overhead_bps" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "company" ADD COLUMN "profit_method" text DEFAULT 'markup' NOT NULL;--> statement-breakpoint
ALTER TABLE "company" ADD COLUMN "profit_bps" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "company" ADD COLUMN "contingency_bps" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "company" ADD COLUMN "tax_basis" text DEFAULT 'full_subtotal' NOT NULL;--> statement-breakpoint
ALTER TABLE "estimate" ADD COLUMN "pricing_mode" text DEFAULT 'line_markup' NOT NULL;--> statement-breakpoint
ALTER TABLE "estimate" ADD COLUMN "overhead_method" text DEFAULT 'none' NOT NULL;--> statement-breakpoint
ALTER TABLE "estimate" ADD COLUMN "overhead_rate_cents_per_hour" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "estimate" ADD COLUMN "overhead_bps" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "estimate" ADD COLUMN "profit_method" text DEFAULT 'markup' NOT NULL;--> statement-breakpoint
ALTER TABLE "estimate" ADD COLUMN "profit_bps" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "estimate" ADD COLUMN "contingency_bps" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "estimate" ADD COLUMN "tax_basis" text DEFAULT 'full_subtotal' NOT NULL;--> statement-breakpoint
ALTER TABLE "company" ADD CONSTRAINT "company_pricing_mode_check" CHECK ("company"."pricing_mode" in ('line_markup', 'cost_plus'));--> statement-breakpoint
ALTER TABLE "company" ADD CONSTRAINT "company_overhead_method_check" CHECK ("company"."overhead_method" in ('none', 'per_labor_hour', 'percent_of_cost'));--> statement-breakpoint
ALTER TABLE "company" ADD CONSTRAINT "company_profit_method_check" CHECK ("company"."profit_method" in ('markup', 'margin'));--> statement-breakpoint
ALTER TABLE "company" ADD CONSTRAINT "company_tax_basis_check" CHECK ("company"."tax_basis" in ('full_subtotal', 'material_only', 'none'));--> statement-breakpoint
ALTER TABLE "company" ADD CONSTRAINT "company_pricing_rates_check" CHECK ("company"."overhead_rate_cents_per_hour" >= 0 and "company"."overhead_bps" >= 0 and "company"."profit_bps" >= 0 and "company"."contingency_bps" >= 0);--> statement-breakpoint
ALTER TABLE "company" ADD CONSTRAINT "company_margin_bound_check" CHECK ("company"."profit_method" <> 'margin' or "company"."profit_bps" < 10000);--> statement-breakpoint
ALTER TABLE "estimate" ADD CONSTRAINT "estimate_pricing_mode_check" CHECK ("estimate"."pricing_mode" in ('line_markup', 'cost_plus'));--> statement-breakpoint
ALTER TABLE "estimate" ADD CONSTRAINT "estimate_overhead_method_check" CHECK ("estimate"."overhead_method" in ('none', 'per_labor_hour', 'percent_of_cost'));--> statement-breakpoint
ALTER TABLE "estimate" ADD CONSTRAINT "estimate_profit_method_check" CHECK ("estimate"."profit_method" in ('markup', 'margin'));--> statement-breakpoint
ALTER TABLE "estimate" ADD CONSTRAINT "estimate_tax_basis_check" CHECK ("estimate"."tax_basis" in ('full_subtotal', 'material_only', 'none'));--> statement-breakpoint
ALTER TABLE "estimate" ADD CONSTRAINT "estimate_pricing_rates_check" CHECK ("estimate"."overhead_rate_cents_per_hour" >= 0 and "estimate"."overhead_bps" >= 0 and "estimate"."profit_bps" >= 0 and "estimate"."contingency_bps" >= 0);--> statement-breakpoint
ALTER TABLE "estimate" ADD CONSTRAINT "estimate_margin_bound_check" CHECK ("estimate"."profit_method" <> 'margin' or "estimate"."profit_bps" < 10000);