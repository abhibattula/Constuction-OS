-- 0038 — the same five components on the priced line, plus the quantity
-- split that waste needs and the traceability an assembly-sourced line
-- never had.
--
-- ADDITIVE, THEN BACKFILL. NOT YET ENFORCE — see the note before the last
-- backfill statement. `cost_breakdown` is RETAINED here and dropped by
-- migration 0042 (T046) in its own file, after an assertion query proves it
-- is entirely NULL; adding and dropping in one migration is the shape that
-- cost this project a silently missing table once already.
--
-- EVERY DEFAULT IS NEUTRAL: `waste_bps = 0` (so `quantity` still equals the
-- pre-waste quantity), `labor_hours = 0`, `line_type = 'standard'`,
-- `taxable = true`, `cost_unclassified = false`. Nothing about a migrated
-- estimate's totals moves, which is what
-- src/modules/estimate/totals.regression.test.ts exists to prove.
ALTER TABLE "estimate_line" ADD COLUMN "material_cost_cents" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "estimate_line" ADD COLUMN "labor_cost_cents" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "estimate_line" ADD COLUMN "equipment_cost_cents" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "estimate_line" ADD COLUMN "sub_cost_cents" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "estimate_line" ADD COLUMN "other_cost_cents" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "estimate_line" ADD COLUMN "cost_unclassified" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "estimate_line" ADD COLUMN "base_quantity" numeric(12, 3);--> statement-breakpoint
ALTER TABLE "estimate_line" ADD COLUMN "waste_bps" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "estimate_line" ADD COLUMN "labor_hours" numeric(10, 2) DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "estimate_line" ADD COLUMN "line_type" text DEFAULT 'standard' NOT NULL;--> statement-breakpoint
ALTER TABLE "estimate_line" ADD COLUMN "taxable" boolean DEFAULT true NOT NULL;--> statement-breakpoint
ALTER TABLE "estimate_line" ADD COLUMN "price_book_item_id" uuid;--> statement-breakpoint
ALTER TABLE "estimate_line" ADD CONSTRAINT "estimate_line_price_book_item_id_price_book_item_id_fk" FOREIGN KEY ("price_book_item_id") REFERENCES "public"."price_book_item"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "estimate_line_price_book_item_id_idx" ON "estimate_line" USING btree ("price_book_item_id");--> statement-breakpoint
ALTER TABLE "estimate_line" ADD CONSTRAINT "estimate_line_line_type_check" CHECK ("estimate_line"."line_type" in ('standard', 'unit_price', 'allowance', 'alternate', 'optional', 'note'));--> statement-breakpoint
ALTER TABLE "estimate_line" ADD CONSTRAINT "estimate_line_waste_bps_check" CHECK ("estimate_line"."waste_bps" >= 0);--> statement-breakpoint
ALTER TABLE "estimate_line" ADD CONSTRAINT "estimate_line_labor_hours_check" CHECK ("estimate_line"."labor_hours" >= 0);--> statement-breakpoint
ALTER TABLE "estimate_line" ADD CONSTRAINT "estimate_line_base_quantity_check" CHECK ("estimate_line"."base_quantity" is null or "estimate_line"."base_quantity" >= 0);--> statement-breakpoint
-- BACKFILL 1 of 3 — the quantity split.
--
-- Every existing quantity is, by definition, the number that was billed, and
-- no waste factor was ever recorded separately. So `base_quantity =
-- quantity` and `waste_bps = 0` (already the column default) is the exact,
-- lossless restatement: `quantity = round(base_quantity x (1 + 0), 3)` holds
-- for every migrated row, and no billed quantity moves by a thousandth.
UPDATE "estimate_line" SET "base_quantity" = "quantity" WHERE "base_quantity" IS NULL;--> statement-breakpoint
-- BACKFILL 2 of 3 — components, for lines whose `source` NAMES a catalog item.
--
-- `estimate_line.source` records where a line's numbers came from:
--   price_book:<uuid> | baseline:<uuid>   -> the uuid IS a price_book_item
--   assembly:<uuid>                       -> the uuid is an ASSEMBLY; which
--                                            of its items this line came
--                                            from is not recorded anywhere
--   measurement:<key> | ai_inference | manual -> no catalog row at all
--
-- Only the first form is resolvable, and only when the referenced row is
-- still there AND belongs to the same company (a uuid in a text column is
-- not a foreign key; it is a claim). The join therefore carries
-- `company_id` explicitly — never trusting the id alone — and the component
-- is taken from that item's `kind`, the same mapping 0037 used on the
-- catalog side.
--
-- The line's OWN `unit_cost_cents` is what lands in the component, not the
-- catalog row's: an estimate line snapshots its price at insert time and may
-- have been edited since. The category comes from the catalog; the money
-- comes from the line.
--
-- `price_book_item_id` is populated in the same statement, closing the
-- traceability gap for these lines.
--
-- The match is `price_book_item.id::text = <the captured substring>`, never
-- `<substring>::uuid`. A uuid cast on arbitrary text ERRORS on the first
-- malformed value and takes the whole migration down with it, and WHERE
-- clauses have no guaranteed evaluation order, so a regex guard beside the
-- cast would not reliably protect it. Comparing in the other direction
-- simply fails to match: a `source` that is not a well-formed reference
-- yields NULL or a non-equal string, the row joins to nothing, and backfill
-- 3 catches it as unclassified — which is exactly the right answer for it.
UPDATE "estimate_line" AS el
SET "price_book_item_id" = m.item_id,
	"material_cost_cents" = CASE WHEN m.item_kind = 'material' THEN el."unit_cost_cents" ELSE 0 END,
	"labor_cost_cents" = CASE WHEN m.item_kind = 'labor' THEN el."unit_cost_cents" ELSE 0 END,
	"equipment_cost_cents" = CASE WHEN m.item_kind = 'equipment' THEN el."unit_cost_cents" ELSE 0 END,
	"sub_cost_cents" = 0,
	"other_cost_cents" = CASE WHEN m.item_kind IN ('disposal', 'other') THEN el."unit_cost_cents" ELSE 0 END,
	"cost_unclassified" = false
FROM (
	SELECT line."id" AS line_id, pbi."id" AS item_id, pbi."kind" AS item_kind
	FROM "estimate_line" AS line
	JOIN "price_book_item" AS pbi
		ON pbi."company_id" = line."company_id"
		AND pbi."id"::text = substring(line."source" from '^(?:price_book|baseline):(.+)$')
) AS m
WHERE el."id" = m.line_id;--> statement-breakpoint
-- BACKFILL 3 of 3 — FR-038d. EVERYTHING ELSE LANDS IN `other`, AND IS
-- MARKED UNCLASSIFIED.
--
-- This is the honest residual of the whole migration (research.md D16), and
-- the marking is the point. A manual line reading "Tear-off and haul away —
-- $4,200" cannot have its cost attributed, and inferring `labor` from the
-- word "tear-off" would put a number into the per-labor-hour overhead basis
-- that no human ever asserted. Overhead would then be wrong, by an amount
-- nobody could trace, in a direction nobody chose. `cost_unclassified` says
-- "this is a total we could not take apart" rather than pretending we did;
-- the builder surfaces these rows for a one-click split (T043), and
-- per-labor-hour overhead can honestly report that it sees no labor on them.
--
-- An `assembly:<id>` line is in this bucket too: the source form names the
-- assembly, not the item, and a mixed assembly cannot say which of its items
-- a given line represents. Over-marking (a human confirms a line that turns
-- out to be plainly material) is the correct failure direction; guessing is
-- not.
UPDATE "estimate_line"
SET "other_cost_cents" = "unit_cost_cents",
	"cost_unclassified" = true
WHERE "price_book_item_id" IS NULL;--> statement-breakpoint
-- ENFORCE IS DELIBERATELY NOT HERE.
--
-- data-model.md requires `estimate_line`'s five components to be CHECK-
-- enforced equal to `unit_cost_cents`, exactly as 0037 enforces it on
-- `price_book_item`. That CHECK belongs in its own ENFORCE migration, after
-- T036/T036a/T038 make the line writers (`addLine`, `updateLine`,
-- `insertAssembly`, `newRevision`, the AI-draft pipeline) set components.
-- Adding it in THIS file would reject every INSERT the shipped product
-- makes — enforcing an invariant about data the product cannot yet produce,
-- which is a broken product rather than a safe migration (FR-038a: a
-- partially applied change must still price existing estimates correctly).
--
-- The invariant nevertheless HOLDS from this statement onward for every row
-- that exists: backfills 2 and 3 partition `estimate_line` exactly — either
-- `price_book_item_id` resolved and one kind-named component carries the
-- whole unit cost, or it did not and `other` carries it. This assertion
-- fails the migration outright rather than leaving a silently wrong split.
DO $$
DECLARE
	violations bigint;
BEGIN
	SELECT count(*) INTO violations
	FROM "estimate_line"
	WHERE "material_cost_cents" + "labor_cost_cents" + "equipment_cost_cents" + "sub_cost_cents" + "other_cost_cents"
		<> "unit_cost_cents";
	IF violations > 0 THEN
		RAISE EXCEPTION '0038 backfill left % estimate_line rows whose components do not sum to unit_cost_cents', violations;
	END IF;
END $$;
