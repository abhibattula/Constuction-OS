-- 0055 -- four CHECK constraints that accepted the exact value they were
-- written to refuse.
--
-- `array_length(x, 1)` IS NULL FOR AN EMPTY ARRAY, not 0. `NULL > 0` is NULL,
-- and a CHECK constraint PASSES when its expression is NULL. So
--
--     x is null or array_length(x, 1) > 0
--
-- accepts `{}`. All four constraints below shipped with that predicate --
-- `condition_modifier_applies_to_kinds_check` from 0045, and the three company
-- service-area/trade columns from 0053, which copied the shape from it -- and
-- all four were inert.
--
-- The value they exist to refuse is not a rounding error. NULL means NOT
-- CONFIGURED and `{}` means a list somebody emptied, and the product reads the
-- first as "tell the contractor what to set" (FR-033d) and would read the
-- second as "matches nothing, and no explanation". On `applies_to_kinds` the
-- ambiguity is worse: NULL means EVERY price-book kind, so a list that shrank
-- to `{}` sits between "all kinds" and "no kinds" with nothing to say which.
--
-- FOUND ON A REAL SERVER, which is the only reason it was found at all. The
-- suite drives these tables on pglite and never inserted an empty array; the
-- migration was applied to a scratch PostgreSQL cluster and the constraints
-- were DRIVEN with the values they name, and this one came back ACCEPTED.
--
-- `cardinality('{}')` is 0 and `0 > 0` is false, so the corrected predicate
-- refuses what the original meant to.
--
-- ADDITIVE -> BACKFILL -> ENFORCE, in that order and in one file because the
-- backfill is what makes the enforce safe. Any row that already holds `{}` is
-- normalised to NULL first: for all four columns that is the honest reading of
-- an emptied list -- "not configured" for the company's three, "not
-- restricted" for `applies_to_kinds`, which is what NULL has always meant
-- there. Without it the ADD CONSTRAINT would fail on a populated database, and
-- FR-038a says a failure partway through must not leave the system unable to
-- price. No estimate total moves: `applies_to_kinds` restricts which catalog
-- kinds a modifier may attach to, and a modifier that was restricted to NO
-- kinds could never have attached to anything.

UPDATE "company" SET "service_area_states" = NULL WHERE "service_area_states" = '{}';--> statement-breakpoint
UPDATE "company" SET "service_area_counties" = NULL WHERE "service_area_counties" = '{}';--> statement-breakpoint
UPDATE "company" SET "trade_classification_codes" = NULL WHERE "trade_classification_codes" = '{}';--> statement-breakpoint
UPDATE "condition_modifier" SET "applies_to_kinds" = NULL WHERE "applies_to_kinds" = '{}';--> statement-breakpoint
ALTER TABLE "company" DROP CONSTRAINT "company_service_area_states_check";--> statement-breakpoint
ALTER TABLE "company" DROP CONSTRAINT "company_service_area_counties_check";--> statement-breakpoint
ALTER TABLE "company" DROP CONSTRAINT "company_trade_classification_codes_check";--> statement-breakpoint
ALTER TABLE "condition_modifier" DROP CONSTRAINT "condition_modifier_applies_to_kinds_check";--> statement-breakpoint
ALTER TABLE "company" ADD CONSTRAINT "company_service_area_states_check" CHECK ("company"."service_area_states" is null or cardinality("company"."service_area_states") > 0);--> statement-breakpoint
ALTER TABLE "company" ADD CONSTRAINT "company_service_area_counties_check" CHECK ("company"."service_area_counties" is null or cardinality("company"."service_area_counties") > 0);--> statement-breakpoint
ALTER TABLE "company" ADD CONSTRAINT "company_trade_classification_codes_check" CHECK ("company"."trade_classification_codes" is null or cardinality("company"."trade_classification_codes") > 0);--> statement-breakpoint
ALTER TABLE "condition_modifier" ADD CONSTRAINT "condition_modifier_applies_to_kinds_check" CHECK ("condition_modifier"."applies_to_kinds" is null or cardinality("condition_modifier"."applies_to_kinds") > 0);
