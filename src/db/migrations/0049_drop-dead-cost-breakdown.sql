-- 0049 — drop `estimate_line.cost_breakdown` (T046).
--
-- The column has been dead since feature 002 began: research.md D1 replaced it
-- with the five real component columns, and two representations of the same
-- money is exactly how they come to disagree. Nothing reads it — not totals,
-- not the proposal renderer, not the export, not the AI pipeline — and the one
-- writer that could set it (`addLine`'s optional `costBreakdown` input) is
-- removed in the same commit as this file, so nothing can put a value in it
-- between deploy and migrate.
--
-- ITS OWN MIGRATION, never a half of one authored in a later phase. A DROP
-- COLUMN is irreversible in the sense that matters — the data is gone — so it
-- gets a file whose whole subject is the drop, and an assertion in front of it.
--
-- ASSERT, THEN DROP. If any row anywhere is carrying a value, this stops with a
-- count instead of silently deleting whatever it was. On every database this
-- product has produced the count is zero: no shipped surface has ever passed
-- `costBreakdown`, and the demo seed does not.
DO $$
DECLARE
	populated bigint;
BEGIN
	SELECT count(*) INTO populated FROM "estimate_line" WHERE "cost_breakdown" IS NOT NULL;
	IF populated > 0 THEN
		RAISE EXCEPTION '0049: % estimate_line rows carry a cost_breakdown value — dropping the column would destroy it. Attribute those rows to the five component columns first.', populated;
	END IF;
END $$;--> statement-breakpoint
ALTER TABLE "estimate_line" DROP COLUMN "cost_breakdown";
