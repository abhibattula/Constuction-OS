-- 0043 — finish what 0042 started: the contractors it skipped are the ones
-- most likely to still have the bug, and the ones it skips on purpose now
-- get a report that survives.
--
-- WHY THIS IS A SECOND FILE. 0042 is applied; this project does not edit an
-- applied migration, so a correction is a new one. Two corrections, both
-- from the Group C review.
--
-- ============================================================
-- STEP 1 — drop `baseline_labeled` from the guard.
-- ============================================================
--
-- 0042 required `price_book_item.baseline_labeled = true`. That flag means
-- "this PRICE came from us", and `updatePriceBookItem` clears it the moment
-- a human changes `unit_cost_cents` or `default_markup_bps`. Onboarding
-- INSTRUCTS contractors to do exactly that ("open Settings > Price book and
-- put your own costs in", docs/known-limitations.md 7.17).
--
-- So the clause excluded precisely the contractors who followed onboarding:
-- they typed their own $30/sq steep rate, the flag went false, and the
-- unconditional `squares` formula stayed — because repricing does not touch
-- the formula. Every one of them is still billing steep labor on flat
-- roofs, and 0042 would never have reached them.
--
-- The flag says nothing about the formula, and the formula's own identity
-- clause (`quantity_formula = 'squares'`, byte-identical to what we seeded)
-- already proves the formula is untouched. A contractor cannot have edited
-- it through the product at all: `addAssemblyItem` has no caller anywhere in
-- src/app. Combined with `origin = 'baseline'` and the assembly name and
-- description matching, `baseline_labeled` bought no additional safety — it
-- only narrowed the fix away from active users.
--
-- Everything else 0042 required is required here, unchanged: the formula is
-- still exactly `squares`, the item is baseline in origin and named as we
-- named it, the assembly is the seeded one by name AND full description, and
-- both tenant joins are explicit. This runs after 0042, so the rows 0042
-- already fixed no longer match condition 1.
--
-- ============================================================
-- STEP 2 — the report becomes durable, and stops undercounting.
-- ============================================================
--
-- 0042 reported its skipped rows with `RAISE NOTICE`, and
-- src/db/migrate.ts set `onnotice: () => {}` — the project's own runner
-- discarded every one of them. A migration that tells an operator nothing
-- while declining to fix their data is worse than one that fixes nothing,
-- because it looks thorough. (migrate.ts now prints notices; that is
-- defence in depth. THIS is the contract.)
--
-- It also undercounted: it keyed on the item being named exactly
-- "Steep-Slope Labor Adder", and `updatePriceBookItem` permits a rename
-- without clearing anything. A renamed adder was neither fixed nor reported.
--
-- So the report is now `audit_log` rows — durable, per-company, RLS-scoped,
-- queryable — under the action `steep_slope_formula_review_required`, and it
-- catches renames: a baseline-origin item still on the bare `squares`
-- formula whose name is NOT one of the three seeded items that legitimately
-- bill per square is either the adder or a rename of one of them, and either
-- way it wants an operator's eye.
--
-- KNOWN LIMIT, stated rather than hidden: a row whose `price_book_item_id`
-- points at ANOTHER tenant's catalog row is neither fixed nor reported. The
-- tenant join is not negotiable, and a cross-tenant reference is its own bug
-- to be found by its own means.
--
-- IDEMPOTENT BY CONSTRUCTION: step 1's condition 1 is false on a second run,
-- and step 2 will not write a second review row for an item that already has
-- one.
DO $$
DECLARE
	baseline_description CONSTANT text := 'Industry-baseline full tear-off + architectural shingle replacement. Quantities are formula-derived from the measurement report; the prices are Construction OS''s published industry baseline, NOT this company''s own costs — review and replace each one before sending a proposal.';
	legacy_formula CONSTANT text := 'squares';
	fixed_formula CONSTANT text := 'if(pitch_rise >= 8, squares, 0)';
	adder_name CONSTANT text := 'Steep-Slope Labor Adder';
	assembly_name CONSTANT text := 'Standard Asphalt Replacement';
	-- The seeded items that price per square and SHOULD stay unconditional.
	unconditional_per_square CONSTANT text[] := ARRAY['Tear-Off Labor', 'Install Labor', 'Tear-Off Disposal'];
	changed bigint;
	reported bigint;
BEGIN
	-- STEP 1 --------------------------------------------------------------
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
			AND pbi."name" = adder_name
			AND pbi."origin" = 'baseline'
			AND a."name" = assembly_name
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

	-- STEP 2 --------------------------------------------------------------
	WITH candidate AS (
		SELECT ai."id", ai."company_id", pbi."name" AS item_name, a."name" AS assembly_name, ai."quantity_formula"
		FROM "assembly_item" AS ai
		JOIN "price_book_item" AS pbi
			ON pbi."id" = ai."price_book_item_id"
			AND pbi."company_id" = ai."company_id"
		-- LEFT join, unlike step 1's. The assembly is read here only to name
		-- it in the payload, and a row whose assembly link points at another
		-- tenant is still a row billing every square — suppressing the report
		-- because we cannot name its assembly would hide it twice over.
		LEFT JOIN "assembly" AS a
			ON a."id" = ai."assembly_id"
			AND a."company_id" = ai."company_id"
		WHERE ai."quantity_formula" = legacy_formula
			AND (
				-- Named exactly as we named it, whatever its origin: a
				-- contractor's own copy of our item is still billing every
				-- square, even though we will not rewrite it for them.
				pbi."name" = adder_name
				-- Or a baseline row that is on `squares` and is not one of the
				-- three seeded items that legitimately are. That is either the
				-- adder under a new name or a rename of one of the three, and
				-- both want looking at.
				OR (pbi."origin" = 'baseline' AND NOT (pbi."name" = ANY(unconditional_per_square)))
			)
			AND NOT EXISTS (
				SELECT 1 FROM "audit_log" AS al
				WHERE al."entity_id" = ai."id"
					AND al."action" = 'steep_slope_formula_review_required'
			)
	), reported_rows AS (
		INSERT INTO "audit_log" ("company_id","entity_type","entity_id","action","actor","new_value")
		SELECT
			candidate."company_id",
			'assembly_item',
			candidate."id",
			'steep_slope_formula_review_required',
			'system',
			jsonb_build_object(
				'itemName', candidate.item_name,
				'assemblyName', candidate.assembly_name,
				'quantityFormula', candidate."quantity_formula",
				'why', 'still bills a per-square charge on every roof; this migration did not rewrite it because the item or its assembly has been edited'
			)
		FROM candidate
		RETURNING 1
	)
	SELECT count(*) INTO reported FROM reported_rows;

	RAISE NOTICE '0043: corrected % steep-slope adder formula(s) that 0042 skipped for baseline_labeled; flagged % row(s) for review', changed, reported;
END $$;
