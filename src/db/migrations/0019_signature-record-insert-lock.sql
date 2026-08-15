-- Custom migration (hand-written): closes a READ COMMITTED race in
-- 0018_contract-immutable-after-signature.sql (code review fix round 1,
-- Finding 2). No drizzle-kit diff produces this (triggers aren't part of
-- the schema model), so this file's SQL was authored directly; meta/0019_
-- snapshot.json carries the schema state forward unchanged from 0018 (no
-- table/column shape changed).
--
-- THE RACE (Finding 2): `contract`'s `BEFORE UPDATE` trigger
-- (`contract_immutable_after_signature_guard`, 0018) checks
-- `EXISTS (SELECT 1 FROM signature_record WHERE contract_id = OLD.id)` to
-- decide whether to allow the UPDATE. Under READ COMMITTED (Postgres's
-- default and this app's isolation level), that SELECT only sees COMMITTED
-- rows as of the start of ITS OWN statement — a concurrent, still-open
-- `signature_record` INSERT transaction is invisible to it. And the FK from
-- `signature_record.contract_id` to `contract.id` does not help: verifying
-- an FK on INSERT takes only a `FOR KEY SHARE` lock on the referenced
-- `contract` row (the weakest row lock — it only blocks the referenced key
-- from being DELETEd/changed), which does NOT conflict with the
-- `FOR NO KEY UPDATE` lock an ordinary `UPDATE contract SET document_url =
-- ...` takes (Postgres's row-lock conflict table: `FOR KEY SHARE` conflicts
-- with nothing but `FOR UPDATE`). So a `contract` UPDATE and the
-- `signature_record` INSERT that is signing that SAME contract can BOTH
-- commit — an update that should have been rejected as "already signed"
-- silently succeeds because it ran concurrently with, and committed before
-- it could see, the signing INSERT.
--
-- THE FIX: a `BEFORE INSERT` trigger on `signature_record` that explicitly
-- takes `SELECT ... FOR UPDATE` on the PARENT `contract` row before the
-- insert proceeds. `FOR UPDATE` conflicts with `FOR NO KEY UPDATE` (unlike
-- the FK's automatic `FOR KEY SHARE`), so this makes the two operations
-- mutually exclusive on the SAME contract row, in EITHER interleaving:
--   - contract UPDATE first: its `FOR NO KEY UPDATE` is held until COMMIT;
--     the signing INSERT's `FOR UPDATE` blocks until then, so by the time
--     the INSERT proceeds, the (non-conflicting) UPDATE has already
--     committed with no signature_record in existence yet — legal, as
--     intended.
--   - signing INSERT first: its `FOR UPDATE` is held until COMMIT; a
--     concurrent contract UPDATE's OWN row-lock acquisition (which happens
--     before its BEFORE-UPDATE trigger body runs — Postgres locks the
--     target row as part of locating it for UPDATE) now blocks until the
--     signing transaction commits. Once unblocked, the UPDATE's trigger
--     re-evaluates `EXISTS (SELECT 1 FROM signature_record ...)` against a
--     FRESH per-statement snapshot that now includes the committed
--     signature_record row, and correctly raises "immutable once signed".
--
-- LOCK-ORDERING CONTRACT (binding for Group K, which builds the real T049
-- signing flow on this schema): any code path that inserts a
-- `signature_record` row does NOT need to take this lock itself — the
-- trigger does it automatically, transparently, on every INSERT. The one
-- thing callers MUST still get right: insert `signature_record` and any
-- accompanying `contract` UPDATE (if one is ever needed at signing time) in
-- the SAME transaction, in the SAME order every code path uses, so this
-- lock can never participate in a lock-ordering deadlock with some other
-- transaction taking the two locks in the opposite order.
--
-- pglite (a single, non-concurrent connection) cannot exercise the actual
-- race described above — src/db/schema/contract.test.ts proves what IS
-- provable there: the trigger exists, a `signature_record` INSERT still
-- succeeds (the lock is acquired and released within the same statement,
-- uncontended), and the pre-existing post-signature UPDATE rejection still
-- holds. The concurrency reasoning above is the documentation of record for
-- why this closes Finding 2; verifying it against genuine concurrent
-- connections is real-Postgres/integration-environment scope, not unit-test
-- scope.
CREATE FUNCTION "signature_record_lock_contract_guard"() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  PERFORM 1 FROM "contract" WHERE "id" = NEW."contract_id" FOR UPDATE;
  RETURN NEW;
END;
$$;--> statement-breakpoint
CREATE TRIGGER "signature_record_lock_contract"
BEFORE INSERT ON "signature_record"
FOR EACH ROW EXECUTE FUNCTION "signature_record_lock_contract_guard"();
