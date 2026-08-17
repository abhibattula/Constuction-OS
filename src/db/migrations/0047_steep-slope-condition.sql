-- 0047 — give the seeded steep-slope adder the condition T036 taught the
-- pricing path to read.
--
-- ============================================================
-- WHY THIS EXISTS
-- ============================================================
--
-- T036 wired `insertAssembly` to read `assembly_item.condition`: an item
-- whose predicate does not hold is not inserted at all, rather than inserted
-- at quantity zero. The reader shipped and NOTHING COULD WRITE THE COLUMN —
-- not `applyBaselineCatalog`, not `addAssemblyItem`, and no migration. So
-- `docs/known-limitations.md` 1.13 was marked Resolved on a mechanism no
-- tenant could reach, and every existing company's 6/12 estimate still
-- carries a "Steep-Slope Labor Adder" line at 0.000.
--
-- The seed and `addAssemblyItem` can both author it now. This is the other
-- half: the companies that already exist.
--
-- ============================================================
-- WHAT IT TOUCHES, AND THE GUARD
-- ============================================================
--
-- Migration 0043's discipline, and its correction to 0042's: the item must be
-- `origin = 'baseline'` and named as we named it, the formula must be
-- byte-identical to the conditional one 0042/0043 installed, the condition
-- must still be NULL, and both joins are on `company_id` in both directions.
--
-- `baseline_labeled` is deliberately NOT required — 0043's lesson. Onboarding
-- instructs contractors to type their own costs, which clears that flag while
-- leaving the formula untouched, so requiring it would exclude precisely the
-- contractors who followed onboarding.
--
-- THE FORMULA CLAUSE IS THE STRONG EVIDENCE. `if(pitch_rise >= 8, squares, 0)`
-- is a string this product wrote; a contractor cannot have typed it (nothing
-- in `src/app` reaches `addAssemblyItem`), and if they had edited it we would
-- not match it. Combined with the threshold in the predicate being the same 8
-- the formula already tests, this migration cannot change WHICH roofs are
-- charged — only whether a roof that is charged nothing gets a zero line
-- printed on its estimate.
--
-- ============================================================
-- WHAT IT DOES NOT CHANGE
-- ============================================================
--
-- No money. On a roof at or above 8/12 the predicate holds and the item is
-- inserted exactly as before. On a shallower roof the formula already
-- returned 0, so the line cost was already zero — it now simply does not
-- appear. Estimates ALREADY PRICED are untouched: this writes only
-- `assembly_item`, and a line snapshots its quantity at insert time.
--
-- One behaviour genuinely improves, for a report with NO pitch recorded
-- (`known-limitations.md` 1.14). The formula alone made the whole assembly
-- refuse with `invalid_formula`. With a condition to read first the predicate
-- is UNKNOWN rather than false, so the steep item is skipped and RECORDED —
-- "this report records no pitch rise", returned to the caller and written
-- into the `assembly_inserted` audit row — and the other fourteen lines are
-- priced.
--
-- IDEMPOTENT BY CONSTRUCTION: the `condition IS NULL` clause is false on a
-- second run, and the review report will not write a second row for an item
-- that already has one.
DO $$
DECLARE
	adder_name CONSTANT text := 'Steep-Slope Labor Adder';
	conditional_formula CONSTANT text := 'if(pitch_rise >= 8, squares, 0)';
	steep_condition CONSTANT jsonb := jsonb_build_object('kind', 'compare', 'var', 'pitch_rise', 'op', 'gte', 'value', 8);
	changed bigint;
	reported bigint;
BEGIN
	WITH target AS (
		SELECT ai."id", ai."company_id"
		FROM "assembly_item" AS ai
		JOIN "price_book_item" AS pbi
			ON pbi."id" = ai."price_book_item_id"
			AND pbi."company_id" = ai."company_id"
		WHERE ai."condition" IS NULL
			AND ai."quantity_formula" = conditional_formula
			AND pbi."name" = adder_name
			AND pbi."origin" = 'baseline'
	), updated AS (
		UPDATE "assembly_item" AS ai
		SET "condition" = steep_condition
		FROM target
		WHERE ai."id" = target."id"
		RETURNING ai."id", ai."company_id"
	), audited AS (
		INSERT INTO "audit_log" ("company_id","entity_type","entity_id","action","actor","previous_value","new_value")
		SELECT
			updated."company_id",
			'assembly_item',
			updated."id",
			'steep_slope_condition_added',
			'system',
			jsonb_build_object('condition', NULL),
			jsonb_build_object(
				'condition', steep_condition,
				'why', 'a shallow roof now gets no steep-slope line at all, rather than one at quantity zero; no money changes, because the formula already returned zero below the threshold'
			)
		FROM updated
		RETURNING 1
	)
	SELECT count(*) INTO changed FROM audited;

	-- Report the adders this did not reach: an item still on the LEGACY
	-- unconditional `squares` formula (0042/0043 declined to rewrite it, and
	-- said so), or one whose formula a contractor has since edited. Those
	-- rows keep working exactly as they do today; an operator should know
	-- they exist.
	WITH candidate AS (
		SELECT ai."id", ai."company_id", ai."quantity_formula"
		FROM "assembly_item" AS ai
		JOIN "price_book_item" AS pbi
			ON pbi."id" = ai."price_book_item_id"
			AND pbi."company_id" = ai."company_id"
		WHERE ai."condition" IS NULL
			AND pbi."name" = adder_name
			AND ai."quantity_formula" <> conditional_formula
			AND NOT EXISTS (
				SELECT 1 FROM "audit_log" AS al
				WHERE al."entity_id" = ai."id"
					AND al."action" = 'steep_slope_condition_review_required'
			)
	), reported_rows AS (
		INSERT INTO "audit_log" ("company_id","entity_type","entity_id","action","actor","new_value")
		SELECT
			candidate."company_id",
			'assembly_item',
			candidate."id",
			'steep_slope_condition_review_required',
			'system',
			jsonb_build_object(
				'quantityFormula', candidate."quantity_formula",
				'why', 'this steep-slope adder does not carry the formula this product seeds, so no condition was added; it will keep producing a line on every roof its formula allows'
			)
		FROM candidate
		RETURNING 1
	)
	SELECT count(*) INTO reported FROM reported_rows;

	RAISE NOTICE '0047: gave % steep-slope adder(s) their condition; flagged % for review', changed, reported;
END $$;
