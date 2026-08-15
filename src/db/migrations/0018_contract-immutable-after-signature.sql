-- Custom migration (hand-written): DB-level immutability enforcement for
-- `contract` and `signature_record` (data-model.md: "contract /
-- signature_record (immutable once signed)"; group-J-brief.md binding
-- decision 3). No drizzle-kit diff produces this (REVOKE/triggers aren't
-- part of the schema model — same reason 0000/0002/0004/0015 are
-- hand-written), so this file's SQL was authored directly; meta/0018_
-- snapshot.json carries the schema state forward unchanged from 0017 (no
-- table/column shape changed).
--
-- Two DIFFERENT rules, one per table:
--
--   1. `signature_record` is unconditionally APPEND-ONLY — the same
--      two-layer pattern as `audit_log`/`proposal_event` (REVOKE UPDATE,
--      DELETE + a BEFORE UPDATE OR DELETE trigger that always raises). A
--      signature, once recorded, is never edited or removed, full stop.
--
--   2. `contract` is CONDITIONALLY immutable: ordinary UPDATEs are allowed
--      right up until a `signature_record` row exists for it (e.g.
--      `document_url`/`sign_provider_ref` filling in as the T049 e-sign flow
--      progresses) — the moment one does, the contract is signed and any
--      further UPDATE must be refused (data-model.md: "post-signature edits
--      require a new proposal version, never mutation"). DELETE is
--      unconditionally revoked/blocked regardless of signature state — a
--      contract, signed or not, is never deleted. Because the condition
--      depends on `signature_record`, this migration must run AFTER 0017
--      creates both tables.
REVOKE UPDATE, DELETE ON TABLE "signature_record" FROM "app_user";--> statement-breakpoint
CREATE FUNCTION "signature_record_append_only_guard"() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'signature_record is append-only: % is not permitted', TG_OP;
END;
$$;--> statement-breakpoint
CREATE TRIGGER "signature_record_append_only"
BEFORE UPDATE OR DELETE ON "signature_record"
FOR EACH ROW EXECUTE FUNCTION "signature_record_append_only_guard"();--> statement-breakpoint
REVOKE DELETE ON TABLE "contract" FROM "app_user";--> statement-breakpoint
CREATE FUNCTION "contract_immutable_after_signature_guard"() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'contract rows cannot be deleted';
  END IF;
  IF EXISTS (SELECT 1 FROM "signature_record" WHERE "contract_id" = OLD."id") THEN
    RAISE EXCEPTION 'contract % is immutable once signed (a signature_record exists)', OLD."id";
  END IF;
  RETURN NEW;
END;
$$;--> statement-breakpoint
CREATE TRIGGER "contract_immutable_after_signature"
BEFORE UPDATE OR DELETE ON "contract"
FOR EACH ROW EXECUTE FUNCTION "contract_immutable_after_signature_guard"();
