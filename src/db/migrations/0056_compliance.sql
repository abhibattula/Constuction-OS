-- 0056 -- the compliance vault: the documents a general contractor demands
-- before they will take a bid, the record of which warnings have already been
-- sent about each one, and the company setting that designates which kinds
-- block a submission (T093, FR-030 to FR-032a).
--
-- PURELY ADDITIVE. Two new tables and one new column with a default. No
-- existing row changes, no backfill, no total moves, nothing residential is
-- touched. The two tables are empty until a contractor files their first
-- certificate.
--
-- WHAT THIS MIGRATION CHANGES ABOUT THE PRODUCT, said plainly because it is
-- not obvious from the DDL: until today `submitBid` REFUSED ON EVERY COMPANY.
-- Group G1 shipped the submission gate with a compliance seam whose default
-- reported "there is no store to consult", and the gate turns that into a
-- refusal naming the designated kinds rather than into a pass -- because a
-- `submitted` row asserting a check nobody performed is the one outcome worse
-- than a refusal a person can read. This file is the store. From here a
-- company that has designated kinds gets a REAL verdict for the first time,
-- and Settings -> Compliance is where it says what is designated and what is
-- on file, so nobody has to discover the change through a submit button.
--
-- WHY `additional_insured_endorsement` IS ITS OWN KIND AND NOT A FLAG ON THE
-- CERTIFICATE (FR-031). A certificate of insurance does not confer
-- additional-insured status; an endorsement on the underlying policy does --
-- CG 20 10 for ongoing operations, CG 20 37 for completed operations -- and a
-- general contractor's subcontract asks for those forms by number. An ACORD
-- 25 that merely NAMES the GC in its description box is the single most
-- common reason a subcontractor is bounced off a bidder list. A boolean on
-- the certificate row could not say whose endorsement it is, when it expires,
-- or where the PDF went, and it would let a contractor believe they were
-- covered when they were not.
--
-- WHY THERE IS NO UPDATE-IN-PLACE PATH FOR A LAPSED DOCUMENT. Replacing a
-- certificate writes a NEW row and points the old one at it
-- (`superseded_by`/`superseded_at`, set together by CHECK, never cleared).
-- The expired certificate is not stale data waiting to be tidied: it is the
-- record of what cover was in force between its issue and expiry dates, and
-- that is precisely the question a general contractor's audit asks after a
-- claim. An UPDATE would answer it with this year's policy.
--
-- WHY `compliance_document.storage_key` CARRIES A CHECK AND NOT JUST A
-- DOMAIN GUARD. The shared R2 bucket has no row-level security; the
-- company-id/document/... prefix is the only isolation an object gets
-- (src/lib/storage-keys.ts), and storage keys are not secrets -- they are
-- published verbatim in the export bundle's media manifest. A compliance
-- document is the worst thing in this product to leak sideways: a
-- competitor's carrier, limits, policy number and licence. The domain layer
-- calls `assertOwnedStorageKey` on every write; this CHECK covers every
-- writer nobody has written yet.
--
-- WHY `compliance_document_notice` IS A TABLE AND NOT A COLUMN (T096,
-- contracts/events.md: `compliance/document.expiring` is "idempotent per
-- document per threshold -- a re-run must not re-notify"). The tidier-looking
-- alternative is one column on the document holding the narrowest threshold
-- already warned about. It reads the same and is not the same thing: two
-- overlapping deliveries of the daily cron both read that column, both find
-- it unset, and both notify. `insert ... on conflict do nothing` against
-- `compliance_document_notice_document_threshold_unique` has exactly one
-- winner however many runs are in flight, so the idempotence is a property of
-- the schema rather than of a sweep remembering to check a flag.
--
-- WHY `company.bid_required_document_kinds` MAY BE EMPTY, when migration 0055
-- spent a whole file refusing exactly that on four other array columns. Read
-- the difference as the meaning of the column. For a service area, `{}` sits
-- between "everywhere" and "nowhere" with nothing to say which, so it is
-- refused and NULL carries "not configured". Here `{}` has one reading only
-- -- this company designates NO document as blocking, so compliance stops no
-- submission -- and it is a reading a contractor is entitled to choose
-- (FR-032a: "only designated kinds block a submission"). A roofer who bids the
-- occasional commercial job through a GC who asks for nothing is not
-- misconfigured. The column is NOT NULL with FR-032a's own default for the
-- same reason: the requirement names a default, so "not configured" and
-- "configured to the default" are the same fact, and there is no third state
-- for a nullable column to hold. `<@` accepts the empty array and refuses a
-- misspelled kind, which is the pair of answers this column needs -- a kind
-- nobody can spell would designate a requirement no document could satisfy,
-- and every submission would refuse naming a document that cannot exist.
--
-- ADDING THE COLUMN BACKFILLS EVERY EXISTING COMPANY with the four default
-- kinds, and that is deliberate rather than incidental: FR-032a's default is
-- what a general contractor asks for, and a company that wants a shorter list
-- says so on the settings page. What it must not be is a SURPRISE, which is
-- why T097 ships in the same group and shows the designation beside what is
-- actually on file.
CREATE TABLE "compliance_document" (
	"company_id" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"kind" text NOT NULL,
	"label" text NOT NULL,
	"issuer" text,
	"reference" text,
	"issued_on" date,
	"expires_on" date,
	"storage_key" text,
	"notes" text,
	"superseded_by" uuid,
	"superseded_at" timestamp with time zone,
	"created_by" uuid NOT NULL,
	CONSTRAINT "compliance_document_kind_check" CHECK ("compliance_document"."kind" in ('insurance_certificate', 'additional_insured_endorsement', 'w9', 'license', 'safety_rating', 'bonding_capacity', 'other')),
	CONSTRAINT "compliance_document_label_check" CHECK (length(btrim("compliance_document"."label")) > 0),
	CONSTRAINT "compliance_document_dates_check" CHECK ("compliance_document"."expires_on" is null or "compliance_document"."issued_on" is null or "compliance_document"."expires_on" >= "compliance_document"."issued_on"),
	CONSTRAINT "compliance_document_superseded_check" CHECK (("compliance_document"."superseded_by" is null) = ("compliance_document"."superseded_at" is null)),
	CONSTRAINT "compliance_document_self_supersede_check" CHECK ("compliance_document"."superseded_by" is null or "compliance_document"."superseded_by" <> "compliance_document"."id"),
	CONSTRAINT "compliance_document_storage_key_check" CHECK ("compliance_document"."storage_key" is null or "compliance_document"."storage_key" like "compliance_document"."company_id"::text || '/document/%')
);
--> statement-breakpoint
ALTER TABLE "compliance_document" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "compliance_document_notice" (
	"company_id" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"compliance_document_id" uuid NOT NULL,
	"threshold_days" integer NOT NULL,
	"expires_on" date NOT NULL,
	"notified_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "compliance_document_notice_threshold_check" CHECK ("compliance_document_notice"."threshold_days" in (60, 30, 7))
);
--> statement-breakpoint
ALTER TABLE "compliance_document_notice" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "company" ADD COLUMN "bid_required_document_kinds" text[] DEFAULT '{"insurance_certificate","additional_insured_endorsement","w9","license"}' NOT NULL;--> statement-breakpoint
ALTER TABLE "compliance_document" ADD CONSTRAINT "compliance_document_company_id_company_id_fk" FOREIGN KEY ("company_id") REFERENCES "public"."company"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "compliance_document" ADD CONSTRAINT "compliance_document_created_by_app_user_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."app_user"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "compliance_document_notice" ADD CONSTRAINT "compliance_document_notice_company_id_company_id_fk" FOREIGN KEY ("company_id") REFERENCES "public"."company"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "compliance_document_notice" ADD CONSTRAINT "compliance_document_notice_compliance_document_id_compliance_document_id_fk" FOREIGN KEY ("compliance_document_id") REFERENCES "public"."compliance_document"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "compliance_document_company_id_idx" ON "compliance_document" USING btree ("company_id");--> statement-breakpoint
CREATE INDEX "compliance_document_company_kind_idx" ON "compliance_document" USING btree ("company_id","kind");--> statement-breakpoint
CREATE INDEX "compliance_document_expires_on_idx" ON "compliance_document" USING btree ("expires_on");--> statement-breakpoint
CREATE INDEX "compliance_document_created_by_idx" ON "compliance_document" USING btree ("created_by");--> statement-breakpoint
CREATE INDEX "compliance_document_superseded_by_idx" ON "compliance_document" USING btree ("superseded_by");--> statement-breakpoint
CREATE INDEX "compliance_document_notice_company_id_idx" ON "compliance_document_notice" USING btree ("company_id");--> statement-breakpoint
CREATE UNIQUE INDEX "compliance_document_notice_document_threshold_unique" ON "compliance_document_notice" USING btree ("compliance_document_id","threshold_days");--> statement-breakpoint
ALTER TABLE "company" ADD CONSTRAINT "company_bid_required_document_kinds_check" CHECK ("company"."bid_required_document_kinds" <@ array['insurance_certificate', 'additional_insured_endorsement', 'w9', 'license', 'safety_rating', 'bonding_capacity', 'other']::text[]);--> statement-breakpoint
CREATE POLICY "compliance_document_tenant_isolation" ON "compliance_document" AS PERMISSIVE FOR ALL TO "app_user" USING (company_id = nullif(current_setting('app.company_id', true), '')::uuid) WITH CHECK (company_id = nullif(current_setting('app.company_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "compliance_document_notice_tenant_isolation" ON "compliance_document_notice" AS PERMISSIVE FOR ALL TO "app_user" USING (company_id = nullif(current_setting('app.company_id', true), '')::uuid) WITH CHECK (company_id = nullif(current_setting('app.company_id', true), '')::uuid);