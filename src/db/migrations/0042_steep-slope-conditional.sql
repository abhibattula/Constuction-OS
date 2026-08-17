-- 0042 — stop billing a steep-slope charge on roofs that are not steep.
--
-- THE BUG. `applyBaselineCatalog` (src/modules/pricebook/baseline.ts) seeds
-- a "Steep-Slope Labor Adder" at $25.00 per square whose quantity formula is
-- literally `squares`. Every company provisioned since that module existed
-- therefore charges the adder on EVERY square of EVERY roof — a 4/12 walk-on
-- roof and a 12/12 roped-off one identically. On a 22-square job that is
-- $550 of labor, plus markup, invented on a roof that never needed it.
--
-- It was not a coding slip. The formula grammar had no conditionals, so
-- `squares` was the only thing the column could express. Migration 0041's
-- companion commit added `if`, comparisons and the `pitch_rise` identifier;
-- this is the migration those exist for.
--
-- THE THRESHOLD IS THE PRODUCT'S OWN. evals/README.md has said since feature
-- 001 that the adder "is included only when `predominant_pitch >= 8/12`",
-- and the golden set scores against exactly that: cases 04 (10/12) and 06
-- (8/12, "at the steep threshold") carry it; the eight shallower cases do
-- not. The seeded formula now agrees with the rule it was already being
-- graded on.
--
-- WHAT THIS WILL AND WILL NOT TOUCH. Three conditions, all required:
--
--   1. the formula is STILL EXACTLY `squares` — the string this module
--      seeded. Anything else is a formula a human wrote, whatever it says;
--   2. the price book item is baseline in origin AND still carries
--      `baseline_labeled` — the flag `updatePriceBookItem` clears the moment
--      a contractor types their own price over ours. A cleared flag means
--      they have taken ownership of this row, and its formula with it;
--   3. the assembly is the seeded one, matched on BOTH its name and its
--      full baseline description. A contractor who renamed or re-described
--      it has made it theirs.
--
-- Anything failing any of those is LEFT ALONE and reported: the NOTICE below
-- names every company that has one, because a row this migration declined to
-- fix is a row still billing a steep charge on a shallow roof, and silence
-- about it would be worse than the bug.
--
-- IT WRITES AN AUDIT ROW PER CHANGED ITEM. This migration changes what a
-- contractor's assembly will charge on every future estimate. Constitution
-- VII covers exactly this ("all money records carry an immutable audit
-- trail: who, what, when, previous value"), and a data migration is not an
-- exception — `actor` is `system`, the pre-image is the formula it replaced.
-- Estimates ALREADY PRICED ARE UNTOUCHED: an `estimate_line` snapshots its
-- quantity at insert time and this file does not read that table at all.
--
-- IDEMPOTENT BY CONSTRUCTION: condition 1 is false on a second run, so the
-- UPDATE matches nothing and no second audit row is written.
DO $$
DECLARE
	-- ONE LINE, not a `||` concatenation, however long it runs.
	-- src/modules/pricebook/baseline.test.ts asserts this file contains
	-- BASELINE_ASSEMBLY_DESCRIPTION verbatim, and a wrapped literal cannot be
	-- compared to the constant it has to stay equal to.
	baseline_description CONSTANT text := 'Industry-baseline full tear-off + architectural shingle replacement. Quantities are formula-derived from the measurement report; the prices are Construction OS''s published industry baseline, NOT this company''s own costs — review and replace each one before sending a proposal.';
	legacy_formula CONSTANT text := 'squares';
	fixed_formula CONSTANT text := 'if(pitch_rise >= 8, squares, 0)';
	changed bigint;
	skipped bigint;
	skipped_companies text;
BEGIN
	WITH target AS (
		SELECT ai."id"
		FROM "assembly_item" AS ai
		JOIN "price_book_item" AS pbi
			ON pbi."id" = ai."price_book_item_id"
			AND pbi."company_id" = ai."company_id"
		JOIN "assembly" AS a
			ON a."id" = ai."assembly_id"
			AND a."company_id" = ai."company_id"
		WHERE ai."quantity_formula" = legacy_formula
			AND pbi."name" = 'Steep-Slope Labor Adder'
			AND pbi."origin" = 'baseline'
			AND pbi."baseline_labeled" = true
			AND a."name" = 'Standard Asphalt Replacement'
			AND a."description" = baseline_description
	), updated AS (
		UPDATE "assembly_item" AS ai
		SET "quantity_formula" = fixed_formula
		FROM target
		WHERE ai."id" = target."id"
		RETURNING ai."id", ai."company_id"
	), audited AS (
		INSERT INTO "audit_log" ("company_id","entity_type","entity_id","action","actor","previous_value","new_value")
		SELECT
			updated."company_id",
			'assembly_item',
			updated."id",
			'steep_slope_formula_corrected',
			'system',
			jsonb_build_object('quantityFormula', legacy_formula),
			jsonb_build_object('quantityFormula', fixed_formula)
		FROM updated
		RETURNING 1
	)
	SELECT count(*) INTO changed FROM audited;

	-- Every steep-slope adder still on the unconditional formula that this
	-- migration would not touch. A contractor edited something about it, so
	-- it is theirs — but they are still billing it on flat roofs and need to
	-- be told.
	SELECT count(*), string_agg(DISTINCT ai."company_id"::text, ', ')
	INTO skipped, skipped_companies
	FROM "assembly_item" AS ai
	JOIN "price_book_item" AS pbi
		ON pbi."id" = ai."price_book_item_id"
		AND pbi."company_id" = ai."company_id"
	WHERE ai."quantity_formula" = legacy_formula
		AND pbi."name" = 'Steep-Slope Labor Adder';

	RAISE NOTICE '0042: corrected % steep-slope adder formula(s)', changed;
	IF skipped > 0 THEN
		RAISE NOTICE '0042: LEFT ALONE % steep-slope adder(s) still billing every square, because the item or its assembly has been edited. Companies: %',
			skipped, skipped_companies;
	END IF;
END $$;
