-- 0044 — make a forgetful writer fail at the database, not at a test that
-- has to know it exists.
--
-- WHY THIS EXISTS. Migration 0041 derived `assembly_item.position` for every
-- existing row and then ASSERTED the result was a dense 1..n — while both
-- writers went on inserting at the column default of 1. The first fix round
-- taught those two writers to set it and added a provisioning-invariant test
-- to catch the next one.
--
-- That test does not catch the next one, and the reason is worth writing
-- down: it derives its EXPECTATIONS but enumerates its SUBJECTS. It knows
-- three call sites by name. `rls-coverage.test.ts` and the export
-- completeness invariant derive their subjects from `pg_catalog`, which is
-- exactly why they catch a table nobody told them about. A fourth writer —
-- a "duplicate this assembly" action, say — inserts three rows at position 1
-- and the test stays green, because nobody added it to the list.
--
-- A UNIQUE INDEX has no list. The second row a forgetful writer inserts
-- fails, whoever wrote it and whenever it was added.
--
-- `DEFAULT 1` IS KEPT, deliberately. With uniqueness enforced, the default
-- is only ever reachable for an assembly's FIRST item, where 1 is the
-- correct answer — there is nothing to catch there. Dropping it would reject
-- a one-item assembly that is perfectly well formed, and would break raw
-- fixture inserts that are not wrong about anything.
--
-- WHAT IT DOES NOT ENFORCE: density. Positions 1, 2, 4 satisfy this index
-- and order deterministically, which is all ordering needs; 0041's dense
-- assertion was about the state its own backfill produced, not about a
-- standing invariant. Nothing deletes an `assembly_item` today, so a gap is
-- currently unreachable anyway.
--
-- THE REPAIR COMES FIRST. Any database written to between 0041 and the
-- commit that fixed the writers carries assemblies whose items all sit at 1;
-- the index would simply fail on them. This renumbers exactly those,
-- ordering by the position they already claim, then `created_at`, then `id`
-- — so an order a human has arranged survives and only the ties move.
UPDATE "assembly_item" AS ai
SET "position" = ranked.rn
FROM (
	SELECT "id", row_number() OVER (PARTITION BY "assembly_id" ORDER BY "position", "created_at", "id") AS rn
	FROM "assembly_item"
	WHERE "assembly_id" IN (
		SELECT "assembly_id" FROM "assembly_item"
		GROUP BY "assembly_id"
		HAVING count(DISTINCT "position") <> count(*)
	)
) AS ranked
WHERE ai."id" = ranked."id"
	AND ai."position" <> ranked.rn;--> statement-breakpoint
CREATE UNIQUE INDEX "assembly_item_assembly_position_unique" ON "assembly_item" USING btree ("assembly_id","position");