-- 0052 -- `bid_delivery.provider_ref` and its partial unique index (T074).
--
-- WHY THIS LANDS WITH THE EMAIL JOB AND NOT AFTER IT. `bid_delivery` is
-- append-only at the database (0051's REVOKE and trigger), and the email
-- provider's outcomes arrive at least once: a replayed webhook or a retried
-- job would append a SECOND row for the SAME provider message, and the
-- delivery history would double-count an attempt (G1 review, concern 2's
-- ruling, recorded on tasks.md T074). There was no provider-message
-- identifier on the table and therefore nothing to dedupe against. This
-- column is that identifier, and the partial unique index is the dedupe:
-- an INSERT carrying an already-recorded (bid_package_id, provider_ref)
-- pair fails loudly instead of double-counting silently.
--
-- NULLABLE, because most rows have no provider to reference: a download has
-- no provider at all, a human-recorded email pre-dates the provider call,
-- and a provider call that FAILED returned no message id. The index is
-- partial (`WHERE provider_ref IS NOT NULL`) for exactly that reason --
-- NULLs must never collide with each other.
--
-- Purely additive: no backfill (no existing row has a provider reference to
-- recover), no NOT NULL, no CHECK. The enforce step IS the index.

ALTER TABLE "bid_delivery" ADD COLUMN "provider_ref" text;--> statement-breakpoint
CREATE UNIQUE INDEX "bid_delivery_package_provider_ref_unique" ON "bid_delivery" USING btree ("bid_package_id","provider_ref") WHERE "bid_delivery"."provider_ref" is not null;
