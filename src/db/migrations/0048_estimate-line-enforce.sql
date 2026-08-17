-- 0048 — the estimate_line invariant stops being a promise and becomes a
-- constraint (T045a).
--
-- data-model.md has required `sum of components = unit_cost_cents` on
-- `estimate_line` since feature 002 was specified, and src/db/schema/estimate.ts
-- has carried a comment saying why it was not enforced yet: the columns
-- necessarily exist before the writers that populate them, so adding the CHECK
-- in 0038 would have rejected every INSERT the shipped `addLine` /
-- `insertAssembly` / AI-draft paths made. The writers were fixed (0039's
-- companion commit), the pricing path now sets `base_quantity` on every line
-- it writes, and this is the third step: enforce.
--
-- ============================================================
-- THE BACKFILL IS NOT OPTIONAL, AND IT COMES FIRST
-- ============================================================
--
-- An earlier draft of this migration was the constraint alone. It was PROVED
-- to abort on the project's own seed: after `pnpm db:migrate && pnpm db:seed`
-- against a 0038-era database, four demo lines violated the sum and carried a
-- NULL `base_quantity`, so `ADD CONSTRAINT ... NOT VALID` succeeded and
-- `VALIDATE` died with "is violated by some row" — which names no row, no
-- column and no count. An operator would have had nothing to work from.
--
-- So 0039's four repair statements are repeated here VERBATIM, before the
-- constraint. They are idempotent by construction — every one is guarded on
-- the broken shape — so on a healthy database this whole first half writes
-- nothing at all. On a database that was written to between 0038 and the
-- commit that fixed the writers, it repairs exactly what 0039 would have.
--
-- Copying rather than re-running 0039 is deliberate: a migration must be a
-- fixed artifact, and "re-run the previous file" is not something the migrator
-- can express. The cost is that the tenant-isolation clause in step 2 is now
-- its THIRD hand-copy (0038, 0039, here), and both earlier copies shipped with
-- zero coverage until a reviewer deleted one and nothing went red. This copy
-- has a cross-tenant fixture of its own in
-- src/db/migration-002-invariants.test.ts.
--
-- STEP 1 — the quantity split.
UPDATE "estimate_line" SET "base_quantity" = "quantity" WHERE "base_quantity" IS NULL;--> statement-breakpoint
-- STEP 2 — resolve through `source`, for rows that have no split at all.
--
-- `company_id` is joined explicitly, because a uuid sitting in a text column is
-- a claim and not a foreign key — without it this writes another company's
-- `price_book_item_id` into `estimate_line`, a stored cross-tenant reference
-- that RLS cannot retroactively undo. And the comparison is
-- `price_book_item.id::text = <captured substring>`, never
-- `<substring>::uuid`, because a uuid cast over arbitrary text errors on the
-- first malformed value and takes the whole migration down with it.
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
	WHERE line."material_cost_cents" + line."labor_cost_cents" + line."equipment_cost_cents"
		+ line."sub_cost_cents" + line."other_cost_cents" <> line."unit_cost_cents"
) AS m
WHERE el."id" = m.line_id;--> statement-breakpoint
-- STEP 3 — everything still not adding up is a total nobody took apart.
UPDATE "estimate_line"
SET "material_cost_cents" = 0,
	"labor_cost_cents" = 0,
	"equipment_cost_cents" = 0,
	"sub_cost_cents" = 0,
	"other_cost_cents" = "unit_cost_cents",
	"cost_unclassified" = true
WHERE "material_cost_cents" + "labor_cost_cents" + "equipment_cost_cents" + "sub_cost_cents" + "other_cost_cents"
	<> "unit_cost_cents";--> statement-breakpoint
-- STEP 4 — THE FLAG, NOT ONLY THE SUMS. `cost_unclassified = false` is an
-- ASSERTION that the split was attributed, and per-labour-hour overhead reads
-- it. A zero-cost line written before the writers were fixed satisfies step 3
-- (0 = 0) and would go on claiming an attribution nobody made, which is the
-- distortion FR-038d exists to prevent arriving from the writer side.
UPDATE "estimate_line"
SET "cost_unclassified" = true
WHERE "price_book_item_id" IS NULL
	AND "cost_unclassified" = false
	AND "material_cost_cents" = 0
	AND "labor_cost_cents" = 0
	AND "equipment_cost_cents" = 0
	AND "sub_cost_cents" = 0
	AND "other_cost_cents" = 0;--> statement-breakpoint
-- Asserted BEFORE the constraint, so a failure lands here with a count rather
-- than as `VALIDATE`'s "violated by some row", which names nothing.
DO $$
DECLARE
	violations bigint;
	null_base bigint;
BEGIN
	SELECT count(*) INTO violations
	FROM "estimate_line"
	WHERE "material_cost_cents" + "labor_cost_cents" + "equipment_cost_cents" + "sub_cost_cents" + "other_cost_cents"
		<> "unit_cost_cents";
	IF violations > 0 THEN
		RAISE EXCEPTION '0048: % estimate_line rows still do not sum to unit_cost_cents after the backfill — the CHECK would abort naming none of them', violations;
	END IF;

	SELECT count(*) INTO null_base FROM "estimate_line" WHERE "base_quantity" IS NULL;
	IF null_base > 0 THEN
		RAISE EXCEPTION '0048: % estimate_line rows still have a NULL base_quantity after the backfill', null_base;
	END IF;
END $$;--> statement-breakpoint
-- THE CONSTRAINT. `NOT VALID` first so the ADD takes no full-table lock beyond
-- the brief one it needs, then `VALIDATE` scans — the same two-step 0037 used
-- for the catalog's copy of this invariant.
ALTER TABLE "estimate_line" ADD CONSTRAINT "estimate_line_components_sum_check"
	CHECK ("material_cost_cents" + "labor_cost_cents" + "equipment_cost_cents" + "sub_cost_cents" + "other_cost_cents" = "unit_cost_cents") NOT VALID;--> statement-breakpoint
ALTER TABLE "estimate_line" VALIDATE CONSTRAINT "estimate_line_components_sum_check";--> statement-breakpoint
-- And the pre-waste quantity stops being nullable. It was nullable only
-- because 0038 added it before any writer set it (src/db/schema/estimate.ts);
-- every writer sets it now, and a line with no pre-waste figure is a line whose
-- billed quantity cannot be explained.
ALTER TABLE "estimate_line" ALTER COLUMN "base_quantity" SET NOT NULL;
