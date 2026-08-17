-- 0039 — repair the lines written between 0038 and the writers learning to
-- attribute cost.
--
-- WHY THIS FILE EXISTS. 0038 added the five component columns and backfilled
-- every row that existed. It could not add the sum CHECK, because the line
-- writers still wrote a total and no split — that sequencing was correct.
-- What it left behind was a window: any line inserted after 0038 and before
-- this migration's companion commit carries five zeros against a non-zero
-- `unit_cost_cents`, AND `cost_unclassified = false`.
--
-- The zeros are a broken sum. The flag is worse: `false` is an ASSERTION
-- that the split was attributed, which per-labour-hour overhead and the
-- builder's uncategorised-cost panel both read. A row in that state does not
-- merely lack information, it states the opposite of the truth — the same
-- distortion FR-038d exists to prevent, arriving from the writer side. Four
-- such rows were produced by nothing more exotic than the project's own
-- quickstart: `pnpm db:migrate && pnpm db:seed`.
--
-- The durable fix is in the writers (`addLine`, `updateLine`,
-- `insertAssembly`, `newRevision`, the AI-draft pipeline and `seedInto` all
-- now go through `unclassifiedLineCost`/`lineCostFromCatalogItem` in
-- src/db/schema/estimate.ts, so neither state can be written again). This
-- file repairs what was already written, so that the enforce migration is a
-- constraint and nothing else.
--
-- IDEMPOTENT BY CONSTRUCTION: every statement is guarded on the broken
-- shape, so a database with nothing wrong takes no writes at all, and a
-- second run is a no-op.
--
-- ON SOFT-DELETED CATALOG ROWS — correcting 0038's own comment, which said
-- the resolve step matches only a row that is "still there". It does not
-- filter `deleted_at`, and that is DELIBERATE and right: the item's `kind`
-- is a fact a human recorded, and it stays true after the row is soft
-- deleted. Refusing to use it would push a perfectly attributable cost into
-- `other` and mark it unclassified — losing information to honour a
-- distinction that does not matter here. An estimate line snapshots its
-- price at insert time anyway; deleting the catalog row afterwards changes
-- nothing about what the line cost. This file keeps that behaviour and
-- src/db/migration-002-invariants.test.ts now pins it.
--
-- STEP 1 — the quantity split, for rows inserted after 0038 ran.
UPDATE "estimate_line" SET "base_quantity" = "quantity" WHERE "base_quantity" IS NULL;--> statement-breakpoint
-- STEP 2 — resolve through `source`, exactly as 0038 backfill 2 did, but
-- only for rows that have no split at all. A row someone has since split by
-- hand is left alone; a row that already resolved is left alone.
--
-- Same two safety properties as 0038's version, for the same reasons:
-- `company_id` is joined explicitly, because a uuid sitting in a text column
-- is a claim and not a foreign key — without it this writes another
-- company's `price_book_item_id` into `estimate_line`, a stored cross-tenant
-- reference that RLS cannot retroactively undo. And the comparison is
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
-- `other`, and SAID SO. Guarded on the sum rather than on
-- `price_book_item_id IS NULL`, so a line that legitimately resolved in
-- 0038 and has since been repriced by hand is caught here too.
UPDATE "estimate_line"
SET "material_cost_cents" = 0,
	"labor_cost_cents" = 0,
	"equipment_cost_cents" = 0,
	"sub_cost_cents" = 0,
	"other_cost_cents" = "unit_cost_cents",
	"cost_unclassified" = true
WHERE "material_cost_cents" + "labor_cost_cents" + "equipment_cost_cents" + "sub_cost_cents" + "other_cost_cents"
	<> "unit_cost_cents";--> statement-breakpoint
-- STEP 4 — the flag, for rows that happen to add up while still asserting a
-- classification nobody made. The only shape that reaches here is a
-- zero-cost line written before the writers were fixed: 0 = 0 satisfies
-- step 3, so nothing above touches it, and it would go on claiming an
-- attribution it does not have. `price_book_item_id IS NULL` is what
-- separates it from a genuinely resolved line.
UPDATE "estimate_line"
SET "cost_unclassified" = true
WHERE "price_book_item_id" IS NULL
	AND "cost_unclassified" = false
	AND "material_cost_cents" = 0
	AND "labor_cost_cents" = 0
	AND "equipment_cost_cents" = 0
	AND "sub_cost_cents" = 0
	AND "other_cost_cents" = 0;--> statement-breakpoint
-- STILL NOT THE ENFORCE STEP. The sum CHECK and `base_quantity NOT NULL`
-- belong in their own migration once US1's line work has landed (tasks.md
-- T045a), and that task must re-run these same statements defensively
-- before adding the constraint. What this file changes is that the enforce
-- migration now has nothing left to trip over: every row that exists adds
-- up, and every writer produces rows that add up.
--
-- Asserted rather than assumed, so a failure lands here with a count rather
-- than in a later migration as "violated by some row", which names nothing.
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
		RAISE EXCEPTION '0039 left % estimate_line rows whose components do not sum to unit_cost_cents', violations;
	END IF;

	SELECT count(*) INTO null_base FROM "estimate_line" WHERE "base_quantity" IS NULL;
	IF null_base > 0 THEN
		RAISE EXCEPTION '0039 left % estimate_line rows with a NULL base_quantity', null_base;
	END IF;
END $$;
