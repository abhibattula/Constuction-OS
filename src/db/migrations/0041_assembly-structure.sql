-- 0041 — an assembly gets structure: order, optionality, a condition, its
-- own waste, a line type, and named variables.
--
-- ADDITIVE, THEN BACKFILL (research.md D16). Every new column defaults to
-- the behaviour that already existed — `optional = false`, `condition =
-- NULL` (meaning "always"), `waste_bps = NULL` (fall through to the catalog
-- item, as today), `line_type = 'standard'` — so an assembly nobody has
-- touched inserts exactly the lines it inserted yesterday.
--
-- THE ONE BEHAVIOUR THIS CHANGES, and it is a fix: `position`. The assembly
-- insert iterated an UNORDERED query, so the same assembly could produce
-- its estimate lines in a different order on two runs against the same
-- database, and nothing recorded what the author intended. The backfill
-- below assigns a dense order from `created_at, id` — stable, and as close
-- to authoring order as the existing rows can tell us — and the insert now
-- reads it.
--
-- `assembly_variable` is research.md D5's alternative to cross-line
-- references, which were rejected outright: a strictly-ordered list of
-- named expressions, each able to read the ones before it, covers every
-- motivating case without putting cycle detection into a module that is
-- currently pure and total. The name CHECK is in the database and not only
-- in the domain layer because `quantity_formula` is an unvalidated text
-- column — a variable called `2x` is one nothing could ever reference, and
-- a row that is silently useless is worse than one that is loudly refused.
--> statement-breakpoint
CREATE TABLE "assembly_variable" (
	"company_id" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"assembly_id" uuid NOT NULL,
	"name" text NOT NULL,
	"expression" text NOT NULL,
	"position" integer NOT NULL,
	"note" text,
	CONSTRAINT "assembly_variable_position_check" CHECK ("assembly_variable"."position" > 0),
	CONSTRAINT "assembly_variable_name_check" CHECK ("assembly_variable"."name" ~ '^[a-zA-Z_][a-zA-Z0-9_]*$')
);
--> statement-breakpoint
ALTER TABLE "assembly_variable" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "assembly_item" ADD COLUMN "position" integer DEFAULT 1 NOT NULL;--> statement-breakpoint
ALTER TABLE "assembly_item" ADD COLUMN "optional" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "assembly_item" ADD COLUMN "condition" jsonb;--> statement-breakpoint
ALTER TABLE "assembly_item" ADD COLUMN "waste_bps" integer;--> statement-breakpoint
ALTER TABLE "assembly_item" ADD COLUMN "line_type" text DEFAULT 'standard' NOT NULL;--> statement-breakpoint
ALTER TABLE "assembly_variable" ADD CONSTRAINT "assembly_variable_company_id_company_id_fk" FOREIGN KEY ("company_id") REFERENCES "public"."company"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "assembly_variable" ADD CONSTRAINT "assembly_variable_assembly_id_assembly_id_fk" FOREIGN KEY ("assembly_id") REFERENCES "public"."assembly"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "assembly_variable_company_id_idx" ON "assembly_variable" USING btree ("company_id");--> statement-breakpoint
CREATE INDEX "assembly_variable_assembly_id_idx" ON "assembly_variable" USING btree ("assembly_id");--> statement-breakpoint
CREATE UNIQUE INDEX "assembly_variable_assembly_name_unique" ON "assembly_variable" USING btree ("assembly_id","name");--> statement-breakpoint
ALTER TABLE "assembly_item" ADD CONSTRAINT "assembly_item_position_check" CHECK ("assembly_item"."position" > 0);--> statement-breakpoint
ALTER TABLE "assembly_item" ADD CONSTRAINT "assembly_item_waste_bps_check" CHECK ("assembly_item"."waste_bps" is null or "assembly_item"."waste_bps" >= 0);--> statement-breakpoint
ALTER TABLE "assembly_item" ADD CONSTRAINT "assembly_item_line_type_check" CHECK ("assembly_item"."line_type" in ('standard', 'unit_price', 'allowance', 'alternate', 'optional', 'note'));--> statement-breakpoint
CREATE POLICY "assembly_variable_tenant_isolation" ON "assembly_variable" AS PERMISSIVE FOR ALL TO "app_user" USING (company_id = nullif(current_setting('app.company_id', true), '')::uuid) WITH CHECK (company_id = nullif(current_setting('app.company_id', true), '')::uuid);--> statement-breakpoint
-- BACKFILL — a deterministic `position` per assembly.
--
-- `created_at, id`: the timestamp is what an author's sequence of additions
-- looks like, and `id` breaks the ties a single multi-row INSERT produces
-- (every row in `applyBaselineCatalog`'s one statement shares a timestamp).
-- Arbitrary within such a batch, and that is honest — there was NO order
-- before this migration, so nothing is being lost. What matters is that the
-- order is now recorded, dense from 1, and stable from here.
--
-- GUARDED ON THE UN-BACKFILLED SHAPE, not merely on the default value: only
-- an assembly whose items are ALL still at position 1 is renumbered. That
-- is the state this migration finds and the only one it has anything to say
-- about. The narrower "row is at 1" test would have been wrong on a re-run
-- against an order a human had since rearranged — it would renumber the one
-- row still at 1 back into someone else's slot and trip the assertion
-- below.
UPDATE "assembly_item" AS ai
SET "position" = ranked.rn
FROM (
	SELECT "id", row_number() OVER (PARTITION BY "assembly_id" ORDER BY "created_at", "id") AS rn
	FROM "assembly_item"
) AS ranked
WHERE ai."id" = ranked."id"
	AND ai."position" <> ranked.rn
	AND ai."assembly_id" IN (
		SELECT "assembly_id" FROM "assembly_item"
		GROUP BY "assembly_id"
		HAVING min("position") = 1 AND max("position") = 1
	);--> statement-breakpoint
-- Asserted rather than assumed: after the backfill every assembly's item
-- positions must be exactly 1..n with no gap and no duplicate. A partial
-- backfill would leave two items sharing position 1, which reads as a tie
-- the insert would break arbitrarily — the very thing this column exists to
-- stop.
DO $$
DECLARE
	bad bigint;
BEGIN
	SELECT count(*) INTO bad FROM (
		SELECT "assembly_id"
		FROM "assembly_item"
		GROUP BY "assembly_id"
		HAVING count(DISTINCT "position") <> count(*)
			OR min("position") <> 1
			OR max("position") <> count(*)
	) AS broken;
	IF bad > 0 THEN
		RAISE EXCEPTION '0041 left % assemblies whose item positions are not a dense 1..n sequence', bad;
	END IF;
END $$;
