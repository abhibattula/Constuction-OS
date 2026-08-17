-- 0046 — take waste out of the formula, now that the line applies it.
--
-- ============================================================
-- THE DEFECT THIS PREVENTS
-- ============================================================
--
-- Before feature 002 the only place a waste factor could live was inside the
-- quantity formula, so the seeded shingle row said
-- `ceil(squares * (1 + waste_bps/10000) * 3)`, and migration 0037 set
-- `waste_applies = true` on exactly the items whose formulas did that. Both
-- halves were correct, which is why the combination survived review.
--
-- T038 gives waste a home on the LINE: `base_quantity` is the pre-waste
-- figure and `quantity = round(base_quantity * (1 + waste_bps/10000), 3)`
-- (contracts/api.md §1 steps 2-3). The moment that lands, a row carrying BOTH
-- the flag and the formula term applies waste TWICE. At 20 squares and 1000
-- bps: 66 bundles becomes 73. Roughly 10% over on the largest material line
-- on the estimate, on a number no contractor would ever think to query.
--
-- ============================================================
-- WHY THIS MIGRATION IS NOT THE ONLY DEFENCE, AND NOT THE MAIN ONE
-- ============================================================
--
-- `src/modules/estimate/line-pricing.ts` forces a line's waste to ZERO
-- whenever the formula it came from references `waste_bps` — computed from
-- the formula in hand, at pricing time, for every line. That guard needs no
-- list of the rows or writers it protects, so it also covers a contractor who
-- wrote their own waste-bearing formula and any row this migration
-- deliberately declines to rewrite. It is the class guard; this is the
-- cleanup.
--
-- It also makes this migration's effect NEUTRAL rather than risky. For a row
-- left un-rewritten, the guard yields `quantity = base_quantity` = exactly
-- what the waste-bearing formula already produced — the number that company
-- is being charged today. For a row rewritten here, `base_quantity` becomes
-- the pre-waste figure and the line multiplies waste back in: at 20 squares
-- and 1000 bps, `ceil(20*3) = 60`, then `60 * 1.1 = 66`. The same 66.
--
-- ============================================================
-- WHAT IT REWRITES, AND WHY THE GUARD IS WIDER THAN 0043'S
-- ============================================================
--
-- Migration 0043 required the assembly's name AND full description to match,
-- because it was fixing a formula that was ALREADY wrong and a false positive
-- would have rewritten a contractor's own work. Here the calculus is
-- different in one direction that matters: a row left alone keeps working
-- exactly as it does today (see above), and a row rewritten wrongly would
-- change a quantity. So the guard is the strongest evidence available and no
-- weaker: the formula must be BYTE-IDENTICAL to one of the two we seeded, on
-- an item whose `origin` is `baseline`, joined on `company_id` in both
-- directions. `baseline_labeled` is deliberately NOT required — 0043's
-- lesson: onboarding tells contractors to type their own costs, which clears
-- that flag while leaving the formula untouched, so requiring it excludes
-- precisely the active users.
--
-- IT ALSO SETS `waste_applies`, and that is not optional. A company
-- provisioned between 0037 and the commit that taught `applyBaselineCatalog`
-- to set the flag carries `false` on these very rows. Strip the formula term
-- from one of those without setting the flag and the shingle line loses its
-- waste entirely — 60 bundles where there were 66, which is an
-- under-quote and the worse direction of the two.
--
-- IDEMPOTENT BY CONSTRUCTION: the formulas it matches no longer exist after
-- it runs, and the report will not write a second row for an item that
-- already has one.
DO $$
DECLARE
	shingle_legacy CONSTANT text := 'ceil(squares * (1 + waste_bps/10000) * 3)';
	shingle_fixed CONSTANT text := 'ceil(squares * 3)';
	underlayment_legacy CONSTANT text := 'ceil(squares * (1 + waste_bps/10000) / 4)';
	underlayment_fixed CONSTANT text := 'ceil(squares / 4)';
	rewritten bigint;
	reported bigint;
BEGIN
	-- STEP 1 — rewrite the two seeded formulas, and make sure the flag they
	-- hand their waste to is actually set.
	WITH target AS (
		SELECT
			ai."id",
			ai."company_id",
			ai."price_book_item_id",
			ai."quantity_formula" AS old_formula,
			CASE ai."quantity_formula"
				WHEN shingle_legacy THEN shingle_fixed
				WHEN underlayment_legacy THEN underlayment_fixed
			END AS new_formula
		FROM "assembly_item" AS ai
		JOIN "price_book_item" AS pbi
			ON pbi."id" = ai."price_book_item_id"
			AND pbi."company_id" = ai."company_id"
		WHERE ai."quantity_formula" IN (shingle_legacy, underlayment_legacy)
			AND pbi."origin" = 'baseline'
	), updated_items AS (
		UPDATE "assembly_item" AS ai
		SET "quantity_formula" = target.new_formula
		FROM target
		WHERE ai."id" = target."id"
		RETURNING ai."id", ai."company_id", ai."price_book_item_id", target.old_formula, target.new_formula
	), flagged AS (
		UPDATE "price_book_item" AS pbi
		SET "waste_applies" = true
		FROM updated_items
		WHERE pbi."id" = updated_items."price_book_item_id"
			AND pbi."company_id" = updated_items."company_id"
			AND pbi."waste_applies" = false
		RETURNING pbi."id"
	), audited AS (
		INSERT INTO "audit_log" ("company_id","entity_type","entity_id","action","actor","previous_value","new_value")
		SELECT
			updated_items."company_id",
			'assembly_item',
			updated_items."id",
			'waste_moved_to_line',
			'system',
			jsonb_build_object('quantityFormula', updated_items.old_formula),
			jsonb_build_object(
				'quantityFormula', updated_items.new_formula,
				'why', 'waste is applied to the line now (base_quantity x (1 + waste_bps/10000)); leaving it in the formula would apply it twice'
			)
		FROM updated_items
		RETURNING 1
	)
	-- `flagged` is never read by the outer SELECT, and does not need to be:
	-- Postgres executes every data-modifying CTE in a statement exactly once
	-- and to completion, whether or not the primary query reads its output.
	SELECT count(*) INTO rewritten FROM audited;

	-- STEP 2 — report every remaining baseline row whose formula still
	-- applies waste itself. The runtime guard keeps them correct, at the cost
	-- of ignoring the waste column on that item, so an operator should look.
	WITH candidate AS (
		SELECT ai."id", ai."company_id", pbi."name" AS item_name, ai."quantity_formula"
		FROM "assembly_item" AS ai
		JOIN "price_book_item" AS pbi
			ON pbi."id" = ai."price_book_item_id"
			AND pbi."company_id" = ai."company_id"
		WHERE pbi."origin" = 'baseline'
			AND ai."quantity_formula" ~ '(^|[^A-Za-z0-9_])waste_bps([^A-Za-z0-9_]|$)'
			AND NOT EXISTS (
				SELECT 1 FROM "audit_log" AS al
				WHERE al."entity_id" = ai."id"
					AND al."action" = 'waste_formula_review_required'
			)
	), reported_rows AS (
		INSERT INTO "audit_log" ("company_id","entity_type","entity_id","action","actor","new_value")
		SELECT
			candidate."company_id",
			'assembly_item',
			candidate."id",
			'waste_formula_review_required',
			'system',
			jsonb_build_object(
				'itemName', candidate.item_name,
				'quantityFormula', candidate."quantity_formula",
				'why', 'this formula applies waste itself, so the line will not apply it again; the item''s waste settings are ignored until the (1 + waste_bps/10000) term is removed'
			)
		FROM candidate
		RETURNING 1
	)
	SELECT count(*) INTO reported FROM reported_rows;

	RAISE NOTICE '0046: moved waste out of % seeded formula(s); flagged % row(s) that still apply it themselves', rewritten, reported;
END $$;
