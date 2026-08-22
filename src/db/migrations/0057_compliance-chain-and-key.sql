-- 0057 -- the supersession chain gets the foreign key data-model.md always
-- said it had, and two CHECKs stop claiming more than they enforce.
--
-- THE CHAIN. data-model.md section 5 specifies `superseded_by` as a
-- "(nullable self reference)" and 0056 shipped it as a bare uuid with an
-- index and three CHECKs around it and no FK. Verified on PostgreSQL 18.4:
-- the only foreign keys on the table were `company_id` and `created_by`, and
--
--     insert into compliance_document (..., superseded_by, superseded_at, ...)
--     values (..., '11111111-1111-1111-1111-111111111111', now(), ...);
--
-- was accepted. The row that carries a dangling pointer then disappears from
-- everything: the submit gate, the expiry sweep and the vault list all read
-- `superseded_by is null`. So the failure mode is a WRONGFUL REFUSAL -- a
-- designated kind reported missing because its only live document was retired
-- in favour of a document that does not exist -- which is the failure
-- direction this whole feature is least able to afford, on the one invariant
-- on the table with nothing but application code behind it.
--
-- BACKFILL FIRST, because the ADD CONSTRAINT would otherwise fail on a
-- populated database (0055's lesson). A pointer at a row that does not exist
-- is not a supersession and clearing it destroys no record: both halves go,
-- because `compliance_document_superseded_check` says the pair is set
-- together or not at all.
--
-- THE STORAGE KEY. `like company_id::text || '/document/%'` accepted
-- `<company>/document/` (an empty object name) and
-- `<company>/document/../../<other company>/document/x`, both driven on
-- PostgreSQL 18.4 -- a key that satisfies the prefix and resolves outside it.
-- `assertOwnedStorageKey` (src/lib/storage-keys.ts) refuses both, and it
-- guards all three write paths, so nothing reachable through the product
-- could store either. What was wrong is the claim: 0056's header says this
-- CHECK "covers every writer nobody has written yet", and for a writer that
-- forgot the domain guard it did not cover traversal. `_%` requires at least
-- one character after the prefix; the four `not like` arms refuse a `..` or
-- `.` segment anywhere in the remainder.
--
-- THE LABEL. `btrim(x)` strips SPACES ONLY, so `length(btrim(label)) > 0`
-- accepted a label of tab-newline (driven, accepted). The domain's
-- `z.string().trim().min(1)` refuses it. Restated as a POSIX class, which
-- says what was meant and leaves this file pure ASCII
-- (src/db/migrations-encoding.test.ts).
--
-- NO SILENT REPAIR ON THE TWO CHECKS, deliberately. Both are stricter than
-- what they replace, and any existing row that fails one is a row no writer
-- in this product could have produced. Nulling such a `storage_key` to make
-- the migration pass would discard the only pointer to somebody's insurance
-- PDF; failing loudly, inside the migration's own transaction, leaves the
-- database exactly as it was and names the row worth looking at.

UPDATE "compliance_document" SET "superseded_by" = NULL, "superseded_at" = NULL
  WHERE "superseded_by" IS NOT NULL
    AND NOT EXISTS (SELECT 1 FROM "compliance_document" AS "target" WHERE "target"."id" = "compliance_document"."superseded_by");--> statement-breakpoint
ALTER TABLE "compliance_document" DROP CONSTRAINT "compliance_document_label_check";--> statement-breakpoint
ALTER TABLE "compliance_document" DROP CONSTRAINT "compliance_document_storage_key_check";--> statement-breakpoint
ALTER TABLE "compliance_document" ADD CONSTRAINT "compliance_document_superseded_by_compliance_document_id_fk" FOREIGN KEY ("superseded_by") REFERENCES "public"."compliance_document"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "compliance_document" ADD CONSTRAINT "compliance_document_label_check" CHECK ("compliance_document"."label" !~ '^[[:space:]]*$');--> statement-breakpoint
ALTER TABLE "compliance_document" ADD CONSTRAINT "compliance_document_storage_key_check" CHECK ("compliance_document"."storage_key" is null or ("compliance_document"."storage_key" like "compliance_document"."company_id"::text || '/document/_%' and "compliance_document"."storage_key" not like '%/../%' and "compliance_document"."storage_key" not like '%/..' and "compliance_document"."storage_key" not like '%/./%' and "compliance_document"."storage_key" not like '%/.'));