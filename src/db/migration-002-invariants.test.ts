/**
 * WHAT THE MIGRATIONS PROMISED, TESTED ACROSS THE MIGRATION ITSELF
 * (T006b — FR-038c and FR-038d).
 *
 * Every other test in this repo boots a pglite with the WHOLE migration
 * folder already applied, so it can only ever see the end state. That is
 * fine for schema shape, and useless for a backfill: on an empty database a
 * backfill touches nothing, and asserting afterwards proves only that
 * `UPDATE ... WHERE false` ran without error.
 *
 * So this file migrates HALFWAY. It applies every migration through 0036 —
 * the last one before feature 002 — writes the fixtures a shipped
 * (feature 001) system would have written, including a proposal already
 * sent to a customer and a contract already signed, and only then applies
 * 0037 and 0038. What the backfills did to real rows is then observable,
 * and so is what they left alone.
 *
 * Two promises are under test:
 *
 *   FR-038c — "Documents already sent to a customer or a general contractor
 *   MUST NOT change as a result of any migration. What a recipient has seen
 *   is a fact, not a derived value." Asserted as byte-identity of every row
 *   the sent document is rendered from, captured before and compared after.
 *
 *   FR-038d — "Where a legacy line's cost cannot be attributed to a specific
 *   component, System MUST attribute it to the unclassified component and
 *   MUST identify it as unclassified, rather than guessing a category."
 *   Asserted per source form, including the one that is most tempting to
 *   guess at: a manual line whose description says "Tear-off labor" in plain
 *   English and which must STILL land in `other`, marked unclassified.
 *
 * Migration 0037's data-driven `waste_applies` backfill (T008) is checked
 * here for the same reason: it is a backfill, and only a half-migrated
 * database can show whether it read the formulas or the names.
 *
 * Everything below goes through raw SQL on the PGlite client rather than
 * Drizzle. That is not squeamishness: the Drizzle schema objects describe
 * the POST-migration shape, so `select()`-ing one against a 0036 database
 * would ask for columns that do not exist yet. Raw SQL with explicit column
 * lists is the only thing that can speak to both halves.
 */
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { PGlite } from "@electric-sql/pglite";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  BASELINE_ASSEMBLY_DESCRIPTION,
  BASELINE_ASSEMBLY_NAME,
  STEEP_SLOPE_LABOR_ADDER_FORMULA,
  STEEP_SLOPE_LABOR_ADDER_LEGACY_FORMULA,
  STEEP_SLOPE_LABOR_ADDER_NAME,
} from "@/modules/pricebook/baseline";

const migrationsFolder = fileURLToPath(new URL("./migrations", import.meta.url));

interface Journal {
  entries: { idx: number; tag: string }[];
}

function migrationTags(): string[] {
  const journal = JSON.parse(readFileSync(`${migrationsFolder}/meta/_journal.json`, "utf8")) as Journal;
  return [...journal.entries].sort((a, b) => a.idx - b.idx).map((entry) => entry.tag);
}

/** The last migration before feature 002 — everything at or below this is "what shipped". */
const LAST_FEATURE_001_TAG = "0036_governance-guard-refinements";
const FEATURE_002_TAGS = [
  "0037_pricebook-cost-components",
  "0038_estimate-line-components",
  "0039_estimate-line-cost-attribution",
  "0040_measurement-detail",
  "0041_assembly-structure",
  "0042_steep-slope-conditional",
  "0043_steep-slope-relabeled",
  "0044_assembly-item-position-unique",
  "0045_condition-modifiers",
  "0046_waste-out-of-the-formula",
  "0047_steep-slope-condition",
  "0048_estimate-line-enforce",
  "0049_drop-dead-cost-breakdown",
  "0050_estimate-overhead-profit",
  "0051_bidding",
  "0052_bid-delivery-provider-ref",
  "0053_opportunity",
  "0054_opportunity-source-retrieval-state",
  "0055_empty-array-checks",
  "0056_compliance",
  "0057_compliance-chain-and-key",
  "0058_ai-server-review",
];

function migrationStatements(tag: string): string[] {
  const text = readFileSync(`${migrationsFolder}/${tag}.sql`, "utf8");
  // The same split drizzle's migrator uses. Deliberately NOT a split on
  // `;`: several migrations carry dollar-quoted plpgsql bodies whose
  // semicolons are not statement terminators.
  return text
    .split("--> statement-breakpoint")
    .map((chunk) => chunk.trim())
    .filter((statement) => statement.length > 0);
}

async function applyMigrations(client: PGlite, tags: string[]): Promise<void> {
  for (const tag of tags) {
    for (const statement of migrationStatements(tag)) {
      await client.exec(statement);
    }
  }
}

/**
 * Re-run only a migration's DATA steps — every statement that is not DDL.
 *
 * `applyMigrations` cannot be used to test idempotence once a migration
 * carries a `CREATE TABLE`: the second run dies on "already exists" before
 * reaching the backfill, which says nothing about the backfill. This runs
 * the backfill and its assertions again, which is the claim actually worth
 * making — "a second run writes nothing" is a promise about data, not about
 * `CREATE TABLE IF NOT EXISTS`.
 */
async function reapplyDataStatements(client: PGlite, tag: string): Promise<number> {
  const dataStatements = migrationStatements(tag).filter(
    (statement) => !/^\s*(?:--[^\n]*\n\s*)*(?:CREATE|ALTER|DROP)\b/i.test(statement),
  );
  for (const statement of dataStatements) {
    await client.exec(statement);
  }
  return dataStatements.length;
}

// --- Deterministic fixture ids, so every assertion names a row by hand ------

const IDS = {
  company: "11111111-1111-4111-8111-111111111111",
  owner: "22222222-2222-4222-8222-222222222222",
  customer: "33333333-3333-4333-8333-333333333333",
  property: "44444444-4444-4444-8444-444444444444",
  itemShingle: "55555555-5555-4555-8555-555555555555",
  itemTearOffLabor: "66666666-6666-4666-8666-666666666666",
  itemDisposal: "77777777-7777-4777-8777-777777777777",
  itemRidgeCap: "88888888-8888-4888-8888-888888888888",
  assembly: "99999999-9999-4999-8999-999999999999",
  estimate: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
  proposal: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
  proposalOption: "cccccccc-cccc-4ccc-8ccc-cccccccccccc",
  contract: "dddddddd-dddd-4ddd-8ddd-dddddddddddd",
  signature: "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee",
  lineFromPriceBook: "f0000000-0000-4000-8000-000000000001",
  lineFromBaseline: "f0000000-0000-4000-8000-000000000002",
  lineFromAssembly: "f0000000-0000-4000-8000-000000000003",
  lineManualSoundsLikeLabor: "f0000000-0000-4000-8000-000000000004",
  lineFromDisposalItem: "f0000000-0000-4000-8000-000000000005",
  lineDanglingReference: "f0000000-0000-4000-8000-000000000006",
  lineCrossTenant: "f0000000-0000-4000-8000-000000000007",
  lineFromDeletedItem: "f0000000-0000-4000-8000-000000000008",
  // A second company, used only to prove the backfill's tenant-isolation
  // clause is doing something.
  otherCompany: "12121212-1212-4121-8121-121212121212",
  otherCompanyItem: "13131313-1313-4131-8131-131313131313",
  // Soft-deleted in company A's own catalog.
  itemDeletedEquipment: "14141414-1414-4141-8141-141414141414",
  // Its assembly formula contains `waste_bps` only as part of a LONGER
  // identifier — the case the whole-identifier regex exists for.
  itemWasteLookalike: "15151515-1515-4151-8151-151515151515",
  // 0040's pitch backfill, one report per shape of `predominant_pitch`.
  reportPitch6: "a0000000-0000-4000-8000-000000000001",
  reportPitch10: "a0000000-0000-4000-8000-000000000002",
  reportPitch12: "a0000000-0000-4000-8000-000000000003",
  reportPitchSpaced: "a0000000-0000-4000-8000-000000000004",
  reportPitchWords: "a0000000-0000-4000-8000-000000000005",
  reportPitchOddDenominator: "a0000000-0000-4000-8000-000000000006",
  reportPitchNull: "a0000000-0000-4000-8000-000000000007",
  reportPitchFractional: "a0000000-0000-4000-8000-000000000008",

  // --- 0042, the steep-slope fix ---------------------------------------
  // A third company, so the matrix below cannot disturb the counts the
  // 0037/0038 cases assert over company A.
  steepCompany: "b0000000-0000-4000-8000-0000000000c0",
  steepOwner: "b0000000-0000-4000-8000-0000000000c1",
  /** The seeded assembly, name AND full baseline description intact. */
  steepAssembly: "b0000000-0000-4000-8000-0000000000a1",
  /** Same name, description edited by the contractor — the assembly is theirs now. */
  steepAssemblyRedescribed: "b0000000-0000-4000-8000-0000000000a2",
  itemPristine: "b0000000-0000-4000-8000-0000000000e1",
  itemRelabeled: "b0000000-0000-4000-8000-0000000000e2",
  itemEditedFormula: "b0000000-0000-4000-8000-0000000000e3",
  itemManualOrigin: "b0000000-0000-4000-8000-0000000000e4",
  itemUnderRedescribed: "b0000000-0000-4000-8000-0000000000e5",
  aiPristine: "b0000000-0000-4000-8000-0000000000f1",
  aiRelabeled: "b0000000-0000-4000-8000-0000000000f2",
  aiEditedFormula: "b0000000-0000-4000-8000-0000000000f3",
  aiManualOrigin: "b0000000-0000-4000-8000-0000000000f4",
  aiUnderRedescribed: "b0000000-0000-4000-8000-0000000000f5",
  /** Same name as the seeded assembly's description but a different NAME — excluded by `a."name"` alone. */
  steepAssemblyRenamed: "b0000000-0000-4000-8000-0000000000a3",
  itemUnderRenamed: "b0000000-0000-4000-8000-0000000000e6",
  aiUnderRenamed: "b0000000-0000-4000-8000-0000000000f6",
  /** A DIFFERENT seeded item that legitimately bills per square — excluded by `pbi."name"` alone. */
  itemTearOffBaseline: "b0000000-0000-4000-8000-0000000000e7",
  aiTearOffOnPristine: "b0000000-0000-4000-8000-0000000000f7",
  /** A second tenant with its own perfectly pristine seed — the positive control for the join predicates. */
  otherSteepCompany: "b0000000-0000-4000-8000-0000000000d0",
  otherSteepOwner: "b0000000-0000-4000-8000-0000000000d1",
  otherSteepAssembly: "b0000000-0000-4000-8000-0000000000a4",
  otherSteepItem: "b0000000-0000-4000-8000-0000000000e8",
  aiOtherCompanyPristine: "b0000000-0000-4000-8000-0000000000f8",
  /** Company A's row pointing at company B's ITEM — excluded by `pbi."company_id" = ai."company_id"` alone. */
  aiCrossTenantItem: "b0000000-0000-4000-8000-0000000000f9",
  /** Company A's row pointing at company B's ASSEMBLY — excluded by `a."company_id" = ai."company_id"` alone. */
  aiCrossTenantAssembly: "b0000000-0000-4000-8000-0000000000fa",
} as const;

/** SQL literal escaping — the ONLY transformation applied to the real constants below. */
const sqlLiteral = (value: string): string => value.replace(/'/g, "''");

// The seeded shapes are IMPORTED, not retyped. 0042 matches an assembly on
// its full baseline description, and a hand-copied description that drifted
// by one character would make this whole file assert that the migration
// correctly declined to touch a row it should have fixed — green, and
// exactly backwards.
const BASELINE_ASSEMBLY_DESCRIPTION_SQL = sqlLiteral(BASELINE_ASSEMBLY_DESCRIPTION);
const STEEP_ADDER_NAME = STEEP_SLOPE_LABOR_ADDER_NAME;
const LEGACY_STEEP_FORMULA = STEEP_SLOPE_LABOR_ADDER_LEGACY_FORMULA;
const FIXED_STEEP_FORMULA = STEEP_SLOPE_LABOR_ADDER_FORMULA;

/**
 * 0042's decision matrix, written out per row. Exactly ONE row is the seeded
 * shape it is allowed to touch; the other four each break a different one of
 * its three conditions, and every one of them is a real thing a contractor
 * does.
 */
const STEEP_MATRIX: readonly (readonly [string, string, boolean, string])[] = [
  [IDS.aiPristine, LEGACY_STEEP_FORMULA, true, "the seeded row, untouched — the one this migration exists for"],
  [IDS.aiRelabeled, LEGACY_STEEP_FORMULA, false, "baseline_labeled cleared: the contractor typed their own price over ours"],
  [IDS.aiEditedFormula, "squares * 1.05", false, "the formula itself has been edited"],
  // EVERY ROW BELOW IS EXCLUDED BY EXACTLY ONE CLAUSE, deliberately. The
  // first version of this matrix had four rows each failing two conditions
  // at once, so four of 0042's eight clauses could be deleted with the
  // suite staying green — including `pbi."name"`, whose removal converts
  // Tear-Off, Install and Disposal into steep-only charges on every
  // provisioned company. A clause nothing tests is a clause a later edit
  // removes, and this project has now shipped that shape three times.
  [IDS.aiManualOrigin, LEGACY_STEEP_FORMULA, false, "origin='manual' is the only thing excluding it"],
  [IDS.aiUnderRedescribed, LEGACY_STEEP_FORMULA, false, "the assembly description is the only thing excluding it"],
  [IDS.aiUnderRenamed, LEGACY_STEEP_FORMULA, false, "the assembly NAME is the only thing excluding it"],
  [
    IDS.aiTearOffOnPristine,
    LEGACY_STEEP_FORMULA,
    false,
    "a different seeded item that legitimately bills per square — the ITEM NAME is the only thing excluding it, and without that clause tear-off, install and disposal all become steep-only",
  ],
  [IDS.aiCrossTenantItem, LEGACY_STEEP_FORMULA, false, "its price book item belongs to another tenant"],
  [IDS.aiCrossTenantAssembly, LEGACY_STEEP_FORMULA, false, "its assembly belongs to another tenant"],
];

/**
 * What 0040's backfill must make of each `predominant_pitch` shape. Written
 * out per row rather than derived, so the expectation cannot be computed by
 * the same rule the migration uses and agree with it vacuously.
 */
const EXPECTED_PITCH_RISE: readonly (readonly [string, string | null, number | null])[] = [
  [IDS.reportPitch6, "6/12", 6],
  [IDS.reportPitch10, "10/12", 10],
  [IDS.reportPitch12, "12/12", 12],
  // Whitespace a human or an importer can leave behind.
  [IDS.reportPitchSpaced, " 8 / 12 ", 8],
  // NOT READ, all four: guessing a rise from any of these would put a
  // number nobody measured into the identifier that decides whether a
  // steep-slope charge appears on a homeowner's estimate.
  [IDS.reportPitchWords, "steep", null],
  [IDS.reportPitchOddDenominator, "6/10", null],
  [IDS.reportPitchNull, null, null],
  // The column is an integer; truncating 7.5 to 7 is a silent move across
  // the steep threshold, so this is left to the app-side fallback parse.
  [IDS.reportPitchFractional, "7.5/12", null],
];

let client: PGlite;

/** Rows the SENT document is rendered from, in a stable order, as one JSON string. */
async function sentDocumentFingerprint(): Promise<string> {
  const parts: string[] = [];
  const queries: [string, string][] = [
    [
      "proposal",
      `select "id","estimate_id","version","status","share_token","expires_at","sent_at","approved_by","terms_snapshot","payment_schedule"
       from "proposal" order by "id"`,
    ],
    [
      "proposal_option",
      `select "id","proposal_id","tier","title","description","included_line_ids","upgrade_line_ids","total_price_cents","selected"
       from "proposal_option" order by "id"`,
    ],
    [
      "contract",
      `select "id","proposal_id","selected_option_tier","contract_price_cents","deposit_due_cents","pending_document_hash","pending_verification_mode"
       from "contract" order by "id"`,
    ],
    [
      "signature_record",
      `select "id","contract_id","signer_name","signer_contact","signed_at","verification_mode","document_hash"
       from "signature_record" order by "id"`,
    ],
    [
      // The line fields the document actually renders (description, quantity,
      // unit) AND the ones its price was computed from (unit cost, markup).
      // A backfill that moved any of these would change what the recipient is
      // owed without changing anything they were shown.
      "estimate_line",
      `select "id","description","quantity","unit","unit_cost_cents","markup_bps","review_state","source"
       from "estimate_line" order by "position"`,
    ],
  ];
  for (const [label, sql] of queries) {
    const result = await client.query(sql);
    parts.push(`${label}: ${JSON.stringify(result.rows)}`);
  }
  return parts.join("\n");
}

beforeAll(async () => {
  client = new PGlite();

  const tags = migrationTags();
  const cutoff = tags.indexOf(LAST_FEATURE_001_TAG);
  // Guards against this file silently testing nothing if the journal is ever
  // reordered or a tag renamed: both halves must actually exist.
  expect(cutoff, `${LAST_FEATURE_001_TAG} is in the migration journal`).toBeGreaterThan(0);
  expect(tags.slice(cutoff + 1), "feature 002's migrations follow it, in order").toEqual(FEATURE_002_TAGS);

  await applyMigrations(client, tags.slice(0, cutoff + 1));

  // --- The fixtures a shipped feature-001 system would have written -------
  await client.exec(`
    insert into "company" ("id","name","slug","terms_text","deposit_type","deposit_value","tax_rate_bps")
      values ('${IDS.company}','Halfway Roofing','halfway-roofing','Standard terms.','percent',1000,825);
    insert into "app_user" ("id","company_id","email","name","role")
      values ('${IDS.owner}','${IDS.company}','owner@halfway.test','Owner','owner_office');
    insert into "customer" ("id","company_id","primary_name")
      values ('${IDS.customer}','${IDS.company}','Sent Already');
    insert into "property" ("id","company_id","customer_id","address_line1","city","state","zip")
      values ('${IDS.property}','${IDS.company}','${IDS.customer}','1 Halfway Ln','Austin','TX','78745');

    insert into "price_book_item" ("id","company_id","kind","name","unit","unit_cost_cents","default_markup_bps","origin","baseline_labeled")
      values
        ('${IDS.itemShingle}','${IDS.company}','material','Architectural Shingles (bundle)','bundle',3500,3500,'manual',false),
        ('${IDS.itemTearOffLabor}','${IDS.company}','labor','Tear-Off Labor','sq',6000,2000,'baseline',true),
        ('${IDS.itemDisposal}','${IDS.company}','disposal','Tear-Off Disposal','sq',4000,1500,'manual',false),
        ('${IDS.itemRidgeCap}','${IDS.company}','material','Ridge Cap Shingles','lf',250,3000,'manual',false),
        ('${IDS.itemDeletedEquipment}','${IDS.company}','equipment','Retired Lift Rental','ea',12000,0,'manual',false),
        ('${IDS.itemWasteLookalike}','${IDS.company}','material','Field Shingle Lookalike','sq',1100,3000,'manual',false);
    -- Soft-deleted AFTER insert, the way a contractor retires a catalog row.
    update "price_book_item" set "deleted_at" = '2026-08-01T00:00:00Z' where "id" = '${IDS.itemDeletedEquipment}';

    -- A SECOND COMPANY, with its own labor item. Company A will carry a line
    -- whose source column names it — a cross-tenant claim the backfill must
    -- refuse (and must not record as a stored foreign-key reference).
    insert into "company" ("id","name","slug") values ('${IDS.otherCompany}','Other Roofing','other-roofing');
    insert into "price_book_item" ("id","company_id","kind","name","unit","unit_cost_cents","default_markup_bps","origin","baseline_labeled")
      values ('${IDS.otherCompanyItem}','${IDS.otherCompany}','labor','Other Co Install Labor','sq',7500,2000,'manual',false);

    insert into "assembly" ("id","company_id","name","job_type")
      values ('${IDS.assembly}','${IDS.company}','Standard Asphalt Replacement','replacement');
    insert into "assembly_item" ("company_id","assembly_id","price_book_item_id","quantity_formula")
      values
        -- Takes waste: the formula multiplies by (1 + waste_bps/10000).
        ('${IDS.company}','${IDS.assembly}','${IDS.itemShingle}','ceil(squares * (1 + waste_bps/10000) * 3)'),
        -- Does NOT take waste, despite being the most shingle-sounding name
        -- in the catalog after the one that does.
        ('${IDS.company}','${IDS.assembly}','${IDS.itemRidgeCap}','ridge_ft + hip_ft'),
        ('${IDS.company}','${IDS.assembly}','${IDS.itemTearOffLabor}','squares'),
        ('${IDS.company}','${IDS.assembly}','${IDS.itemDisposal}','squares'),
        -- waste_bps_override CONTAINS the characters waste_bps and is
        -- not that identifier. A LIKE '%waste_bps%' backfill sets the flag
        -- here and is wrong; the whole-identifier regex does not.
        ('${IDS.company}','${IDS.assembly}','${IDS.itemWasteLookalike}','squares * waste_bps_override / 10000');

    insert into "estimate" ("id","company_id","property_id","created_by","job_type","revision","status","tax_rate_bps")
      values ('${IDS.estimate}','${IDS.company}','${IDS.property}','${IDS.owner}','replacement',1,'approved',825);

    insert into "estimate_line"
      ("id","company_id","estimate_id","position","description","quantity","unit","unit_cost_cents","markup_bps","source","review_state","updated_by")
    values
      ('${IDS.lineFromPriceBook}','${IDS.company}','${IDS.estimate}',1,'Architectural Shingles (bundle)',70,'bundle',3500,3500,'price_book:${IDS.itemShingle}','accepted','${IDS.owner}'),
      ('${IDS.lineFromBaseline}','${IDS.company}','${IDS.estimate}',2,'Tear-Off Labor',22,'sq',6000,2000,'baseline:${IDS.itemTearOffLabor}','accepted','${IDS.owner}'),
      ('${IDS.lineFromAssembly}','${IDS.company}','${IDS.estimate}',3,'Ridge Cap Shingles',57,'lf',250,3000,'assembly:${IDS.assembly}','accepted','${IDS.owner}'),
      ('${IDS.lineManualSoundsLikeLabor}','${IDS.company}','${IDS.estimate}',4,'Tear-off labour and haul away, whole roof',1,'ea',420000,0,'manual','accepted','${IDS.owner}'),
      ('${IDS.lineFromDisposalItem}','${IDS.company}','${IDS.estimate}',5,'Tear-Off Disposal',22,'sq',4000,1500,'price_book:${IDS.itemDisposal}','accepted','${IDS.owner}'),
      ('${IDS.lineDanglingReference}','${IDS.company}','${IDS.estimate}',6,'Item since deleted from another company',3,'ea',999,0,'price_book:00000000-0000-4000-8000-0000000000ff','accepted','${IDS.owner}'),
      ('${IDS.lineCrossTenant}','${IDS.company}','${IDS.estimate}',7,'Priced from a rival company id',10,'sq',7500,2000,'price_book:${IDS.otherCompanyItem}','accepted','${IDS.owner}'),
      ('${IDS.lineFromDeletedItem}','${IDS.company}','${IDS.estimate}',8,'Retired Lift Rental',2,'ea',12000,0,'price_book:${IDS.itemDeletedEquipment}','accepted','${IDS.owner}');

    insert into "proposal" ("id","company_id","estimate_id","version","status","share_token","expires_at","sent_at","approved_by","terms_snapshot","payment_schedule")
      values ('${IDS.proposal}','${IDS.company}','${IDS.estimate}',1,'signed','halfway-share-token','2026-09-16T00:00:00Z','2026-08-16T00:00:00Z','${IDS.owner}','Standard terms.','[{"label":"Deposit","percentBps":3000},{"label":"Due on completion","percentBps":7000}]'::jsonb);
    insert into "proposal_option" ("id","company_id","proposal_id","tier","title","included_line_ids","upgrade_line_ids","total_price_cents","selected")
      values ('${IDS.proposalOption}','${IDS.company}','${IDS.proposal}','good','Good',
        array['${IDS.lineFromPriceBook}','${IDS.lineFromBaseline}','${IDS.lineFromAssembly}']::uuid[], array[]::uuid[], 552000, true);
    insert into "contract" ("id","company_id","proposal_id","selected_option_tier","contract_price_cents","deposit_due_cents","pending_document_hash","pending_verification_mode")
      values ('${IDS.contract}','${IDS.company}','${IDS.proposal}','good',552000,55200,'0000000000000000000000000000000000000000000000000000000000000abc','stub');
    insert into "signature_record" ("id","company_id","contract_id","signer_name","signer_contact","signed_at","verification_mode","document_hash")
      values ('${IDS.signature}','${IDS.company}','${IDS.contract}','Sent Already','sent@halfway.test','2026-08-16T12:00:00Z','stub','0000000000000000000000000000000000000000000000000000000000000abc');
  `);

  // 0042's matrix: a company whose steep-slope adder exists in five
  // different states of contractor ownership.
  await client.exec(`
    insert into "company" ("id","name","slug") values ('${IDS.steepCompany}','Steep Roofing','steep-roofing');
    insert into "app_user" ("id","company_id","email","name","role")
      values ('${IDS.steepOwner}','${IDS.steepCompany}','owner@steep.test','Owner','owner_office');

    insert into "assembly" ("id","company_id","name","job_type","description") values
      ('${IDS.steepAssembly}','${IDS.steepCompany}','${BASELINE_ASSEMBLY_NAME}','replacement','${BASELINE_ASSEMBLY_DESCRIPTION_SQL}'),
      ('${IDS.steepAssemblyRedescribed}','${IDS.steepCompany}','${BASELINE_ASSEMBLY_NAME}','replacement','Our own steep-slope package.');

    insert into "price_book_item" ("id","company_id","kind","name","unit","unit_cost_cents","default_markup_bps","origin","baseline_labeled") values
      ('${IDS.itemPristine}','${IDS.steepCompany}','labor','${STEEP_ADDER_NAME}','sq',2500,2000,'baseline',true),
      ('${IDS.itemRelabeled}','${IDS.steepCompany}','labor','${STEEP_ADDER_NAME}','sq',3100,2000,'baseline',false),
      ('${IDS.itemEditedFormula}','${IDS.steepCompany}','labor','${STEEP_ADDER_NAME}','sq',2500,2000,'baseline',true),
      ('${IDS.itemManualOrigin}','${IDS.steepCompany}','labor','${STEEP_ADDER_NAME}','sq',2800,2000,'manual',true),
      ('${IDS.itemUnderRedescribed}','${IDS.steepCompany}','labor','${STEEP_ADDER_NAME}','sq',2500,2000,'baseline',true);

    -- Same baseline description, different NAME.
    insert into "assembly" ("id","company_id","name","job_type","description") values
      ('${IDS.steepAssemblyRenamed}','${IDS.steepCompany}','Our Steep Package','replacement','${BASELINE_ASSEMBLY_DESCRIPTION_SQL}');

    insert into "price_book_item" ("id","company_id","kind","name","unit","unit_cost_cents","default_markup_bps","origin","baseline_labeled") values
      ('${IDS.itemUnderRenamed}','${IDS.steepCompany}','labor','${STEEP_ADDER_NAME}','sq',2500,2000,'baseline',true),
      -- A DIFFERENT seeded item, equally baseline and equally on squares.
      -- Tear-off, install and disposal all price per square unconditionally,
      -- and the item-name clause is the only thing between them and being
      -- rewritten into steep-only charges.
      ('${IDS.itemTearOffBaseline}','${IDS.steepCompany}','labor','Tear-Off Labor','sq',6000,2000,'baseline',true);

    -- A SECOND TENANT with its own perfectly pristine seed. Its own row is
    -- the positive control (the join predicates must not over-exclude), and
    -- company A borrows its item and its assembly below to give each join
    -- predicate a row it alone excludes.
    insert into "company" ("id","name","slug") values ('${IDS.otherSteepCompany}','Other Steep Roofing','other-steep-roofing');
    insert into "app_user" ("id","company_id","email","name","role")
      values ('${IDS.otherSteepOwner}','${IDS.otherSteepCompany}','owner@other-steep.test','Owner','owner_office');
    insert into "assembly" ("id","company_id","name","job_type","description")
      values ('${IDS.otherSteepAssembly}','${IDS.otherSteepCompany}','${BASELINE_ASSEMBLY_NAME}','replacement','${BASELINE_ASSEMBLY_DESCRIPTION_SQL}');
    insert into "price_book_item" ("id","company_id","kind","name","unit","unit_cost_cents","default_markup_bps","origin","baseline_labeled")
      values ('${IDS.otherSteepItem}','${IDS.otherSteepCompany}','labor','${STEEP_ADDER_NAME}','sq',2500,2000,'baseline',true);

    insert into "assembly_item" ("id","company_id","assembly_id","price_book_item_id","quantity_formula") values
      ('${IDS.aiPristine}','${IDS.steepCompany}','${IDS.steepAssembly}','${IDS.itemPristine}','${LEGACY_STEEP_FORMULA}'),
      ('${IDS.aiRelabeled}','${IDS.steepCompany}','${IDS.steepAssembly}','${IDS.itemRelabeled}','${LEGACY_STEEP_FORMULA}'),
      ('${IDS.aiEditedFormula}','${IDS.steepCompany}','${IDS.steepAssembly}','${IDS.itemEditedFormula}','squares * 1.05'),
      ('${IDS.aiManualOrigin}','${IDS.steepCompany}','${IDS.steepAssembly}','${IDS.itemManualOrigin}','${LEGACY_STEEP_FORMULA}'),
      ('${IDS.aiUnderRedescribed}','${IDS.steepCompany}','${IDS.steepAssemblyRedescribed}','${IDS.itemUnderRedescribed}','${LEGACY_STEEP_FORMULA}'),
      ('${IDS.aiUnderRenamed}','${IDS.steepCompany}','${IDS.steepAssemblyRenamed}','${IDS.itemUnderRenamed}','${LEGACY_STEEP_FORMULA}'),
      ('${IDS.aiTearOffOnPristine}','${IDS.steepCompany}','${IDS.steepAssembly}','${IDS.itemTearOffBaseline}','${LEGACY_STEEP_FORMULA}'),
      ('${IDS.aiOtherCompanyPristine}','${IDS.otherSteepCompany}','${IDS.otherSteepAssembly}','${IDS.otherSteepItem}','${LEGACY_STEEP_FORMULA}'),
      -- Company A's row, company B's ITEM. Everything else matches.
      ('${IDS.aiCrossTenantItem}','${IDS.steepCompany}','${IDS.steepAssembly}','${IDS.otherSteepItem}','${LEGACY_STEEP_FORMULA}'),
      -- Company A's row, company B's ASSEMBLY. Everything else matches.
      ('${IDS.aiCrossTenantAssembly}','${IDS.steepCompany}','${IDS.otherSteepAssembly}','${IDS.itemPristine}','${LEGACY_STEEP_FORMULA}');
  `);

  // One measurement report per `predominant_pitch` shape, for 0040's
  // backfill. Written here, against the 0036 schema, because a backfill is
  // only observable on rows that existed before it ran.
  await client.exec(
    EXPECTED_PITCH_RISE.map(
      ([id, pitch]) =>
        `insert into "measurement_report" ("id","company_id","property_id","provenance","status","total_area_sqft","squares","predominant_pitch","entered_by")
         values ('${id}','${IDS.company}','${IDS.property}','manual','complete',2000,20,${pitch === null ? "null" : `'${pitch}'`},'${IDS.owner}');`,
    ).join("\n"),
  );
});

afterAll(async () => {
  await client.close();
});

describe("feature 002's migrations, applied to a database that already has data", () => {
  let before: string;

  it("applies 0037 and 0038 cleanly onto a populated 0036 database", async () => {
    before = await sentDocumentFingerprint();
    expect(before).toContain("Architectural Shingles (bundle)"); // the fixture is really there

    // 0039 is applied later, in its own case, with rows written BETWEEN the
    // two — because that window is the whole point of it.
    await applyMigrations(client, FEATURE_002_TAGS.slice(0, 2));

    const columns = await client.query<{ column_name: string }>(
      `select column_name from information_schema.columns where table_name = 'estimate_line' and column_name like '%cost_cents'`,
    );
    expect(columns.rows.map((r) => r.column_name).sort()).toEqual([
      "equipment_cost_cents",
      "labor_cost_cents",
      "material_cost_cents",
      "other_cost_cents",
      "sub_cost_cents",
      "unit_cost_cents",
    ]);
  });

  it("FR-038c: every row the already-sent document is rendered from is byte-identical", async () => {
    expect(await sentDocumentFingerprint()).toBe(before);
  });

  it("FR-038c: the signed contract's document hash and price are untouched", async () => {
    const { rows } = await client.query<{ document_hash: string; contract_price_cents: number; deposit_due_cents: number }>(
      `select s."document_hash", c."contract_price_cents", c."deposit_due_cents"
       from "signature_record" s join "contract" c on c."id" = s."contract_id"`,
    );
    expect(rows).toEqual([
      {
        document_hash: "0000000000000000000000000000000000000000000000000000000000000abc",
        contract_price_cents: 552000,
        deposit_due_cents: 55200,
      },
    ]);
  });

  it("0038 backfill 1: base_quantity equals the billed quantity, and waste is zero, on every line", async () => {
    const { rows } = await client.query<{ id: string; quantity: string; base_quantity: string; waste_bps: number }>(
      `select "id","quantity","base_quantity","waste_bps" from "estimate_line" order by "position"`,
    );
    expect(rows).toHaveLength(8);
    for (const row of rows) {
      expect(row.base_quantity, `line ${row.id}`).toBe(row.quantity);
      expect(row.waste_bps, `line ${row.id}`).toBe(0);
    }
  });

  it("0038 backfill 2/3: each line's components sum to its unit cost, and the split follows the SOURCE, not the words", async () => {
    const { rows } = await client.query<{
      id: string;
      description: string;
      unit_cost_cents: number;
      material_cost_cents: number;
      labor_cost_cents: number;
      equipment_cost_cents: number;
      sub_cost_cents: number;
      other_cost_cents: number;
      cost_unclassified: boolean;
      price_book_item_id: string | null;
    }>(
      `select "id","description","unit_cost_cents","material_cost_cents","labor_cost_cents","equipment_cost_cents",
              "sub_cost_cents","other_cost_cents","cost_unclassified","price_book_item_id"
       from "estimate_line" order by "position"`,
    );
    const byId = new Map(rows.map((r) => [r.id, r]));

    for (const row of rows) {
      const sum =
        row.material_cost_cents +
        row.labor_cost_cents +
        row.equipment_cost_cents +
        row.sub_cost_cents +
        row.other_cost_cents;
      expect(sum, `${row.description}: components sum to unit_cost_cents`).toBe(row.unit_cost_cents);
    }

    // RESOLVABLE — `price_book:<id>` names a live item of this company.
    expect(byId.get(IDS.lineFromPriceBook)).toMatchObject({
      material_cost_cents: 3500,
      labor_cost_cents: 0,
      other_cost_cents: 0,
      cost_unclassified: false,
      price_book_item_id: IDS.itemShingle,
    });
    // RESOLVABLE — `baseline:<id>` names one too, and it is a labor item, so
    // the cost lands in labor. This is the ONLY way a cost gets to be labor:
    // because a catalog row said so.
    expect(byId.get(IDS.lineFromBaseline)).toMatchObject({
      labor_cost_cents: 6000,
      material_cost_cents: 0,
      cost_unclassified: false,
      price_book_item_id: IDS.itemTearOffLabor,
    });
    // RESOLVABLE, and `disposal` maps to `other` rather than `sub` or
    // `labor` — the catalog-side half of FR-038d's reasoning.
    expect(byId.get(IDS.lineFromDisposalItem)).toMatchObject({
      other_cost_cents: 4000,
      labor_cost_cents: 0,
      sub_cost_cents: 0,
      cost_unclassified: false,
      price_book_item_id: IDS.itemDisposal,
    });

    // FR-038d, THE CASE THAT MATTERS. `assembly:<id>` names an assembly, not
    // an item — which of its four items this line represents is recorded
    // nowhere — so it is unclassified even though the description matches a
    // catalog row exactly.
    expect(byId.get(IDS.lineFromAssembly)).toMatchObject({
      other_cost_cents: 250,
      material_cost_cents: 0,
      cost_unclassified: true,
      price_book_item_id: null,
    });
    // FR-038d, THE TEMPTING ONE. A manual line whose description says
    // "Tear-off labour" in plain English, for $4,200. A name-matching
    // backfill would put that in `labor` and thereby into the per-labor-hour
    // overhead basis, wrong by an amount nobody could trace. It lands in
    // `other`, marked unclassified.
    expect(byId.get(IDS.lineManualSoundsLikeLabor)).toMatchObject({
      other_cost_cents: 420_000,
      labor_cost_cents: 0,
      cost_unclassified: true,
      price_book_item_id: null,
    });
    // A source that NAMES an item id which does not exist resolves to
    // nothing — the uuid in a text column is a claim, not a foreign key —
    // and lands in the same honest bucket rather than taking the migration
    // down with a cast error.
    expect(byId.get(IDS.lineDanglingReference)).toMatchObject({
      other_cost_cents: 999,
      cost_unclassified: true,
      price_book_item_id: null,
    });
    // F3 — THE TENANT-ISOLATION CLAUSE, which had no coverage at all: the
    // dangling case above misses the join for the wrong reason (the id does
    // not exist anywhere). Here the id DOES exist, is a perfectly good
    // `labor` item, and belongs to another company. Dropping
    // `pbi.company_id = line.company_id` from the backfill does not merely
    // mis-classify this line — it writes another tenant's
    // `price_book_item_id` into `estimate_line`, a stored cross-tenant
    // reference that RLS cannot retroactively undo.
    expect(byId.get(IDS.lineCrossTenant)).toMatchObject({
      other_cost_cents: 7500,
      labor_cost_cents: 0,
      cost_unclassified: true,
      price_book_item_id: null,
    });
    // F4 — a SOFT-DELETED catalog row still resolves, deliberately. Its
    // `kind` is a fact a human recorded and it stays true after the row is
    // retired; the line snapshotted its price at insert time regardless.
    // Refusing to use it would push a perfectly attributable cost into
    // `other` and mark it unclassified — losing information to honour a
    // distinction that does not matter. 0038's own comment said "still
    // there", which was never what the SQL did; 0039 states the rule
    // correctly and this pins it either way.
    expect(byId.get(IDS.lineFromDeletedItem)).toMatchObject({
      equipment_cost_cents: 12_000,
      other_cost_cents: 0,
      cost_unclassified: false,
      price_book_item_id: IDS.itemDeletedEquipment,
    });
  });

  it("0037 backfill 1: each catalog row's components sum to its unit cost, split by kind", async () => {
    const { rows } = await client.query<{
      id: string;
      name: string;
      kind: string;
      unit_cost_cents: number;
      material_cost_cents: number;
      labor_cost_cents: number;
      equipment_cost_cents: number;
      sub_cost_cents: number;
      other_cost_cents: number;
    }>(
      `select "id","name","kind","unit_cost_cents","material_cost_cents","labor_cost_cents","equipment_cost_cents",
              "sub_cost_cents","other_cost_cents" from "price_book_item" where "company_id" = '${IDS.company}' order by "name"`,
    );
    // Company A's six items; the second company's row is excluded by the
    // WHERE below so this count does not silently absorb it.
    expect(rows).toHaveLength(6);
    for (const row of rows) {
      expect(
        row.material_cost_cents + row.labor_cost_cents + row.equipment_cost_cents + row.sub_cost_cents + row.other_cost_cents,
        `${row.name}: components sum to unit_cost_cents`,
      ).toBe(row.unit_cost_cents);
    }
    const byId = new Map(rows.map((r) => [r.id, r]));
    expect(byId.get(IDS.itemShingle)).toMatchObject({ material_cost_cents: 3500, labor_cost_cents: 0 });
    expect(byId.get(IDS.itemTearOffLabor)).toMatchObject({ labor_cost_cents: 6000, material_cost_cents: 0 });
    // `disposal` is not one of the five. It goes to `other` — not to `sub`,
    // which would assert a subcontract nobody recorded, and never to `labor`.
    expect(byId.get(IDS.itemDisposal)).toMatchObject({ other_cost_cents: 4000, sub_cost_cents: 0, labor_cost_cents: 0 });
  });

  it("0037 backfill 2 (T008): waste_applies follows the FORMULA, not the name", async () => {
    const { rows } = await client.query<{ id: string; name: string; waste_applies: boolean }>(
      `select "id","name","waste_applies" from "price_book_item" where "company_id" = '${IDS.company}' order by "name"`,
    );
    const byId = new Map(rows.map((r) => [r.id, r.waste_applies]));

    // Its assembly formula multiplies by (1 + waste_bps/10000).
    expect(byId.get(IDS.itemShingle), "shingles take waste — their formula says so").toBe(true);
    // "Ridge Cap Shingles" is the trap: a name-matching backfill on
    // "shingle" would set this, and it would be wrong. Ridge cap is a
    // measured length, not a field area with cut-off.
    expect(byId.get(IDS.itemRidgeCap), "ridge cap does NOT take waste — its formula is ridge_ft + hip_ft").toBe(false);
    expect(byId.get(IDS.itemTearOffLabor), "labor priced per square takes no waste").toBe(false);
    expect(byId.get(IDS.itemDisposal), "disposal priced per square takes no waste").toBe(false);
    // F7. `waste_bps_override` contains `waste_bps` and is not it. This is
    // the case the whole-identifier regex draws, and it is not reachable
    // through today's formula grammar (identifiers are whitelisted in
    // src/modules/pricebook/formula.ts) — but `assembly_item.quantity_formula`
    // is an unvalidated text column, and T023 is about to add fifteen new
    // identifiers to that whitelist. Kept and pinned rather than simplified
    // to a LIKE, because the cheap version is wrong the first time a
    // `waste_bps_*` identifier exists.
    expect(
      byId.get(IDS.itemWasteLookalike),
      "an identifier that merely CONTAINS waste_bps does not set the flag",
    ).toBe(false);
  });

  it("0037: the new catalog defaults are all neutral, so nothing prices differently", async () => {
    const { rows } = await client.query<{
      labor_basis: string;
      labor_cost_source: string;
      taxable: boolean;
      default_waste_bps: number | null;
      crew_id: string | null;
      effective_from: string | null;
    }>(
      `select "labor_basis","labor_cost_source","taxable","default_waste_bps","crew_id","effective_from" from "price_book_item"`,
    );
    for (const row of rows) {
      expect(row).toEqual({
        labor_basis: "none",
        labor_cost_source: "override",
        taxable: true,
        default_waste_bps: null,
        crew_id: null,
        effective_from: null,
      });
    }
  });

  it("0038: the new line defaults are all neutral too", async () => {
    const { rows } = await client.query<{ line_type: string; taxable: boolean; labor_hours: string }>(
      `select "line_type","taxable","labor_hours" from "estimate_line"`,
    );
    for (const row of rows) {
      expect(row).toEqual({ line_type: "standard", taxable: true, labor_hours: "0.00" });
    }
  });
  it("0039 repairs the rows written between 0038 and the writers learning to attribute cost", async () => {
    // THE WINDOW. 0038 added the columns; the shipped writers went on
    // writing a total and no split. Every line inserted in between carries
    // five zeros against a non-zero unit cost — a broken sum — AND
    // `cost_unclassified = false`, which is worse: it is an affirmative
    // claim that the split was attributed, and per-labour-hour overhead
    // reads it. Four such rows came out of the project's own quickstart.
    //
    // These three inserts reproduce that shape exactly (only the columns the
    // pre-fix writers named), on a database where 0038 has already run.
    await client.exec(`
      insert into "estimate_line"
        ("id","company_id","estimate_id","position","description","quantity","unit","unit_cost_cents","markup_bps","source","review_state","updated_by")
      values
        ('f0000000-0000-4000-8000-00000000000a','${IDS.company}','${IDS.estimate}',20,'Written after 0038, manual total',2,'ea',150000,0,'manual','accepted','${IDS.owner}'),
        ('f0000000-0000-4000-8000-00000000000b','${IDS.company}','${IDS.estimate}',21,'Written after 0038, from the catalog',22,'sq',6000,2000,'baseline:${IDS.itemTearOffLabor}','accepted','${IDS.owner}'),
        ('f0000000-0000-4000-8000-00000000000c','${IDS.company}','${IDS.estimate}',22,'Written after 0038, free of charge',1,'ea',0,0,'manual','accepted','${IDS.owner}'),
        ('f0000000-0000-4000-8000-00000000000d','${IDS.company}','${IDS.estimate}',23,'Written after 0038, naming a rival company id',10,'sq',7500,2000,'price_book:${IDS.otherCompanyItem}','accepted','${IDS.owner}');
    `);

    const broken = await client.query<{ n: string }>(
      `select count(*)::text as n from "estimate_line"
       where "base_quantity" is null
          or "material_cost_cents" + "labor_cost_cents" + "equipment_cost_cents" + "sub_cost_cents" + "other_cost_cents"
             <> "unit_cost_cents"`,
    );
    // Three of the four are genuinely broken (the free line's 0 = 0 already
    // adds up); all four have a NULL base_quantity. Asserted so this case
    // cannot pass by having reproduced nothing.
    expect(Number(broken.rows[0]!.n)).toBe(4);

    const beforeRepair = await sentDocumentFingerprint();
    await applyMigrations(client, [FEATURE_002_TAGS[2]!]);

    const { rows } = await client.query<{
      id: string;
      quantity: string;
      base_quantity: string;
      unit_cost_cents: number;
      labor_cost_cents: number;
      other_cost_cents: number;
      cost_unclassified: boolean;
      price_book_item_id: string | null;
    }>(
      `select "id","quantity","base_quantity","unit_cost_cents","labor_cost_cents","other_cost_cents",
              "cost_unclassified","price_book_item_id"
       from "estimate_line" where "position" >= 20 order by "position"`,
    );
    const [manual, fromCatalog, free, crossTenant] = rows;

    // A typed total: `other`, and it says so.
    expect(manual).toMatchObject({
      base_quantity: "2.000",
      other_cost_cents: 150_000,
      cost_unclassified: true,
      price_book_item_id: null,
    });
    // A line whose source still names a live catalog row is RESOLVED rather
    // than swept into `other` — 0039 re-runs the resolve step first.
    expect(fromCatalog).toMatchObject({
      base_quantity: "22.000",
      labor_cost_cents: 6000,
      other_cost_cents: 0,
      cost_unclassified: false,
      price_book_item_id: IDS.itemTearOffLabor,
    });
    // The one whose sum was never broken. Nothing to re-split, but the FLAG
    // was still lying: nobody attributed a zero-cost total either.
    expect(free).toMatchObject({ base_quantity: "1.000", other_cost_cents: 0, cost_unclassified: true });
    // REVIEW N2 — 0039 carries its OWN copy of the tenant-isolation clause,
    // and it had no coverage: removing it turned nothing red, the same gap
    // as F3 one migration later. This line's source names a real, live
    // `labor` item belonging to ANOTHER company. Without the clause 0039
    // resolves it, writes that company's `price_book_item_id` into this
    // company's `estimate_line`, and calls the cost classified labour — a
    // stored cross-tenant reference RLS cannot retroactively undo, and a
    // labour figure in the per-labour-hour overhead basis that no human
    // ever asserted.
    expect(crossTenant).toMatchObject({
      base_quantity: "10.000",
      labor_cost_cents: 0,
      other_cost_cents: 7500,
      cost_unclassified: true,
      price_book_item_id: null,
    });

    const stillBroken = await client.query<{ n: string }>(
      `select count(*)::text as n from "estimate_line"
       where "base_quantity" is null
          or "material_cost_cents" + "labor_cost_cents" + "equipment_cost_cents" + "sub_cost_cents" + "other_cost_cents"
             <> "unit_cost_cents"`,
    );
    expect(Number(stillBroken.rows[0]!.n)).toBe(0);

    // FR-038c again, across 0039 this time: repairing the new rows moved
    // nothing about the document already signed.
    expect(await sentDocumentFingerprint()).toBe(beforeRepair);
  });

  it("0039 is idempotent — a second run writes nothing", async () => {
    const fingerprint = await sentDocumentFingerprint();
    const snapshot = await client.query(
      `select "id","material_cost_cents","labor_cost_cents","equipment_cost_cents","sub_cost_cents",
              "other_cost_cents","cost_unclassified","base_quantity"
       from "estimate_line" order by "position"`,
    );
    await applyMigrations(client, [FEATURE_002_TAGS[2]!]);
    const after = await client.query(
      `select "id","material_cost_cents","labor_cost_cents","equipment_cost_cents","sub_cost_cents",
              "other_cost_cents","cost_unclassified","base_quantity"
       from "estimate_line" order by "position"`,
    );
    expect(after.rows).toEqual(snapshot.rows);
    expect(await sentDocumentFingerprint()).toBe(fingerprint);
  });

  // --- 0040, the measurement detail ------------------------------------
  //
  // Same reason this whole file exists: on a fresh database 0040's backfill
  // touches nothing, so asserting afterwards would prove only that
  // `UPDATE ... WHERE false` ran without error. These reports were written
  // against the 0036 schema above.

  it("0040 T024: pitch_rise is READ out of predominant_pitch, and only where it genuinely parses", async () => {
    const before0040 = await sentDocumentFingerprint();

    await applyMigrations(client, [FEATURE_002_TAGS[3]!]);

    const { rows } = await client.query<{ id: string; predominant_pitch: string | null; pitch_rise: number | null }>(
      `select "id","predominant_pitch","pitch_rise" from "measurement_report" order by "id"`,
    );
    const byId = new Map(rows.map((r) => [r.id, r]));
    expect(rows, "every fixture report is present").toHaveLength(EXPECTED_PITCH_RISE.length);

    for (const [id, pitch, expected] of EXPECTED_PITCH_RISE) {
      const row = byId.get(id);
      expect(row, `report ${id}`).toBeDefined();
      expect(row!.pitch_rise, `predominant_pitch ${JSON.stringify(pitch)} -> pitch_rise`).toBe(expected);
      // The source column is EVIDENCE and is not rewritten. A backfill that
      // normalised it would destroy what the estimator actually typed.
      expect(row!.predominant_pitch, `predominant_pitch ${JSON.stringify(pitch)} is untouched`).toBe(pitch);
    }

    // Every other new column stays NULL — "nobody measured this" is a fact,
    // and a default would have made eight reports assert a single-storey,
    // single-layer, entirely-standard-slope roof nobody looked at.
    const untouched = await client.query<{ n: string }>(
      `select count(*)::text as n from "measurement_report"
       where "stories" is not null or "layer_count" is not null or "steep_sqft" is not null
          or "low_slope_sqft" is not null or "access_rating" is not null or "decking_condition" is not null
          or "skylight_count" is not null or "chimney_count" is not null`,
    );
    expect(Number(untouched.rows[0]!.n)).toBe(0);

    // FR-038c, across 0040 as well.
    expect(await sentDocumentFingerprint()).toBe(before0040);
  });

  it("0040 is idempotent — a second run overwrites no rise", async () => {
    // And specifically: it cannot clobber a rise a human typed after the
    // first run, which is what the `pitch_rise IS NULL` guard buys.
    await client.exec(
      `update "measurement_report" set "pitch_rise" = 9 where "id" = '${IDS.reportPitch6}';
       update "measurement_report" set "pitch_rise" = 4 where "id" = '${IDS.reportPitchWords}';`,
    );
    const rerun = await reapplyDataStatements(client, FEATURE_002_TAGS[3]!);
    // Guard against a filter that matched nothing: re-running zero
    // statements is idempotent for reasons that have nothing to do with
    // the migration.
    expect(rerun, "0040 carries data statements to re-run").toBeGreaterThanOrEqual(2);
    const { rows } = await client.query<{ id: string; pitch_rise: number | null }>(
      `select "id","pitch_rise" from "measurement_report" where "id" in ('${IDS.reportPitch6}','${IDS.reportPitchWords}','${IDS.reportPitch10}')`,
    );
    const byId = new Map(rows.map((r) => [r.id, r.pitch_rise]));
    expect(byId.get(IDS.reportPitch6), "a hand-typed 9 survives a re-run over a '6/12' report").toBe(9);
    expect(byId.get(IDS.reportPitchWords), "and so does one on a report whose pitch string never parsed").toBe(4);
    expect(byId.get(IDS.reportPitch10)).toBe(10);
  });

  it("0040 creates measurement_facet as a real tenant table, not a bare one", async () => {
    const { rows } = await client.query<{ relrowsecurity: boolean; has_policy: boolean }>(
      `select cls.relrowsecurity,
              exists (select 1 from pg_policy p where p.polrelid = cls.oid and p.polname = 'measurement_facet_tenant_isolation') as has_policy
       from pg_class cls join pg_namespace ns on ns.oid = cls.relnamespace
       where cls.relname = 'measurement_facet' and ns.nspname = 'public'`,
    );
    expect(rows).toEqual([{ relrowsecurity: true, has_policy: true }]);
  });

  // --- 0041, the assembly structure -------------------------------------

  it("0041 T027: assembly item positions become a dense 1..n, and every other new column stays neutral", async () => {
    const before0041 = await sentDocumentFingerprint();

    await applyMigrations(client, [FEATURE_002_TAGS[4]!]);

    const { rows } = await client.query<{
      position: number;
      optional: boolean;
      condition: unknown;
      waste_bps: number | null;
      line_type: string;
    }>(
      `select "position","optional","condition","waste_bps","line_type"
       from "assembly_item" where "assembly_id" = '${IDS.assembly}' order by "position"`,
    );
    // The fixture assembly's five items were written by ONE multi-row
    // INSERT, so they share a `created_at` and the backfill has to break the
    // tie on `id`. Dense 1..5 either way — which is the property that
    // matters, since there was no order at all before this migration.
    expect(rows.map((r) => r.position)).toEqual([1, 2, 3, 4, 5]);

    for (const row of rows) {
      expect(row.optional, "an existing item is not suddenly optional").toBe(false);
      expect(row.condition, "an existing item is unconditional").toBeNull();
      expect(row.waste_bps, "an existing item asserts no waste of its own").toBeNull();
      expect(row.line_type, "an existing item still produces a standard line").toBe("standard");
    }

    expect(await sentDocumentFingerprint()).toBe(before0041);
  });

  it("0041 is idempotent, and will not renumber an order a human has arranged", async () => {
    // Reverse the fixture assembly's order by hand, the way a contractor
    // dragging items in an editor would.
    await client.exec(
      `update "assembly_item" set "position" = 6 - "position" where "assembly_id" = '${IDS.assembly}';`,
    );
    const arranged = await client.query<{ id: string; position: number }>(
      `select "id","position" from "assembly_item" where "assembly_id" = '${IDS.assembly}' order by "id"`,
    );

    const rerun = await reapplyDataStatements(client, FEATURE_002_TAGS[4]!);
    expect(rerun, "0041 carries data statements to re-run").toBeGreaterThanOrEqual(2);

    const after = await client.query<{ id: string; position: number }>(
      `select "id","position" from "assembly_item" where "assembly_id" = '${IDS.assembly}' order by "id"`,
    );
    // The backfill is guarded on the UN-BACKFILLED shape (every item at 1),
    // not merely on "this row is at 1" — the narrower guard would have
    // renumbered whichever row now sits at position 1 back into someone
    // else's slot and tripped the migration's own density assertion.
    expect(after.rows).toEqual(arranged.rows);
  });

  it("0041 creates assembly_variable as a real tenant table, and refuses a name no formula could spell", async () => {
    const { rows } = await client.query<{ relrowsecurity: boolean; has_policy: boolean }>(
      `select cls.relrowsecurity,
              exists (select 1 from pg_policy p where p.polrelid = cls.oid and p.polname = 'assembly_variable_tenant_isolation') as has_policy
       from pg_class cls join pg_namespace ns on ns.oid = cls.relnamespace
       where cls.relname = 'assembly_variable' and ns.nspname = 'public'`,
    );
    expect(rows).toEqual([{ relrowsecurity: true, has_policy: true }]);

    // `quantity_formula` is an unvalidated text column, so the name rule is
    // in the DATABASE and not only in the domain layer: a variable called
    // "2 squares" is a row nothing could ever reference.
    await expect(
      client.exec(
        `insert into "assembly_variable" ("company_id","assembly_id","name","expression","position")
         values ('${IDS.company}','${IDS.assembly}','2 squares','squares * 2',1);`,
      ),
    ).rejects.toThrow();

    await client.exec(
      `insert into "assembly_variable" ("company_id","assembly_id","name","expression","position")
       values ('${IDS.company}','${IDS.assembly}','steep_squares','squares * 2',1);`,
    );
    // And one name per assembly.
    await expect(
      client.exec(
        `insert into "assembly_variable" ("company_id","assembly_id","name","expression","position")
         values ('${IDS.company}','${IDS.assembly}','steep_squares','squares * 3',2);`,
      ),
    ).rejects.toThrow();
  });

  // --- 0042, THE STEEP-SLOPE FIX ----------------------------------------
  //
  // The migration that changes what a contractor's assembly charges. Its
  // whole value is in what it does NOT touch, and that is only observable
  // against rows written before it ran — which is why the matrix above sits
  // in the 0036 fixture.

  it("0042 T029: fixes the seeded steep-slope formula and leaves every contractor-edited one alone", async () => {
    const before0042 = await sentDocumentFingerprint();

    await applyMigrations(client, [FEATURE_002_TAGS[5]!]);

    const { rows } = await client.query<{ id: string; quantity_formula: string }>(
      `select "id","quantity_formula" from "assembly_item" where "company_id" = '${IDS.steepCompany}' order by "id"`,
    );
    const formulaById = new Map(rows.map((r) => [r.id, r.quantity_formula]));
    expect(rows, "the whole matrix is present").toHaveLength(STEEP_MATRIX.length);

    for (const [id, originalFormula, shouldChange, why] of STEEP_MATRIX) {
      expect(formulaById.get(id), why).toBe(shouldChange ? FIXED_STEEP_FORMULA : originalFormula);
    }

    // The POSITIVE control for the two tenant-join predicates: a second
    // company's own pristine row is fixed. Without it, dropping both joins
    // would look identical to keeping them.
    const { rows: otherTenant } = await client.query<{ quantity_formula: string }>(
      `select "quantity_formula" from "assembly_item" where "id" = '${IDS.aiOtherCompanyPristine}'`,
    );
    expect(otherTenant[0]!.quantity_formula, "another tenant's own pristine row is fixed too").toBe(FIXED_STEEP_FORMULA);

    // And nothing outside these companies moved: company A's `Tear-Off Labor`
    // assembly item is also on the bare `squares` formula, and it is not a
    // steep-slope adder.
    const { rows: elsewhere } = await client.query<{ n: string }>(
      `select count(*)::text as n from "assembly_item" where "company_id" = '${IDS.company}' and "quantity_formula" = '${LEGACY_STEEP_FORMULA}'`,
    );
    expect(Number(elsewhere[0]!.n), "the fixture's own tear-off and disposal formulas are untouched").toBe(2);

    expect(await sentDocumentFingerprint()).toBe(before0042);
  });

  it("0042 leaves an audit trail for the one row it changed, and none for the four it did not", async () => {
    // Constitution VII: this migration moves money on every future
    // estimate. A data migration is not an exception to "who, what, when,
    // previous value".
    const { rows } = await client.query<{
      entity_id: string;
      entity_type: string;
      actor: string;
      previous_value: { quantityFormula?: string };
      new_value: { quantityFormula?: string };
    }>(
      `select "entity_id","entity_type","actor","previous_value","new_value"
       from "audit_log" where "action" = 'steep_slope_formula_corrected' and "company_id" = '${IDS.steepCompany}'`,
    );
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      entity_id: IDS.aiPristine,
      entity_type: "assembly_item",
      actor: "system",
    });
    expect(rows[0]!.previous_value.quantityFormula).toBe(LEGACY_STEEP_FORMULA);
    expect(rows[0]!.new_value.quantityFormula).toBe(FIXED_STEEP_FORMULA);
  });

  it("0042 is idempotent — a second run changes nothing and writes no second audit row", async () => {
    const rerun = await reapplyDataStatements(client, FEATURE_002_TAGS[5]!);
    expect(rerun, "0042 is entirely a data statement").toBeGreaterThanOrEqual(1);

    const { rows } = await client.query<{ id: string; quantity_formula: string }>(
      `select "id","quantity_formula" from "assembly_item" where "company_id" = '${IDS.steepCompany}' order by "id"`,
    );
    const formulaById = new Map(rows.map((r) => [r.id, r.quantity_formula]));
    for (const [id, originalFormula, shouldChange] of STEEP_MATRIX) {
      expect(formulaById.get(id)).toBe(shouldChange ? FIXED_STEEP_FORMULA : originalFormula);
    }

    // Two rows were fixed across the whole database — company A's pristine
    // one and company B's — so two audit rows, and still two after a
    // re-run. Counted globally on purpose: a per-company count would not
    // notice a second run writing a duplicate under a different tenant.
    const { rows: audits } = await client.query<{ company_id: string; n: string }>(
      `select "company_id", count(*)::text as n from "audit_log"
       where "action" = 'steep_slope_formula_corrected' group by "company_id" order by "company_id"`,
    );
    expect(audits.map((r) => [r.company_id, Number(r.n)])).toEqual(
      [
        [IDS.steepCompany, 1],
        [IDS.otherSteepCompany, 1],
      ].sort((a, b) => String(a[0]).localeCompare(String(b[0]))),
    );
  });

  // --- 0043, the two corrections the review asked for -------------------

  it("0043 finding 2: reaches the contractor who followed onboarding and repriced", async () => {
    // `baseline_labeled` means "this PRICE came from us" and
    // `updatePriceBookItem` clears it on any reprice — which onboarding
    // instructs. 0042's guard therefore excluded exactly the active users,
    // who are still on the unconditional formula because repricing does not
    // touch it. `aiRelabeled` is that contractor.
    const before = await client.query<{ quantity_formula: string }>(
      `select "quantity_formula" from "assembly_item" where "id" = '${IDS.aiRelabeled}'`,
    );
    expect(before.rows[0]!.quantity_formula, "0042 left it alone").toBe(LEGACY_STEEP_FORMULA);

    const before0043 = await sentDocumentFingerprint();
    await applyMigrations(client, [FEATURE_002_TAGS[6]!]);

    const { rows } = await client.query<{ id: string; quantity_formula: string }>(
      `select "id","quantity_formula" from "assembly_item" where "company_id" = '${IDS.steepCompany}' order by "id"`,
    );
    const formulaById = new Map(rows.map((r) => [r.id, r.quantity_formula]));
    expect(formulaById.get(IDS.aiRelabeled), "0043 fixes it").toBe(FIXED_STEEP_FORMULA);

    // AND NOTHING ELSE MOVED. Every other exclusion 0042 made is still made
    // here — only the `baseline_labeled` clause was dropped.
    for (const [id, originalFormula, fixedBy0042] of STEEP_MATRIX) {
      if (id === IDS.aiRelabeled) continue;
      expect(formulaById.get(id), `${id} is unchanged by 0043`).toBe(
        fixedBy0042 ? FIXED_STEEP_FORMULA : originalFormula,
      );
    }

    expect(await sentDocumentFingerprint()).toBe(before0043);
  });

  it("0043 finding 3: the skipped rows are recorded as audit rows, renames included", async () => {
    // 0042 reported them with RAISE NOTICE and src/db/migrate.ts discarded
    // every one. A durable, per-company, RLS-scoped row is the contract now.
    const { rows } = await client.query<{
      entity_id: string;
      company_id: string;
      actor: string;
      new_value: { itemName?: string; assemblyName?: string; quantityFormula?: string; why?: string };
    }>(
      `select "entity_id","company_id","actor","new_value" from "audit_log"
       where "action" = 'steep_slope_formula_review_required' order by "entity_id"`,
    );

    // Exactly the rows still billing every square that 0043 declined to
    // rewrite, and no others.
    expect(rows.map((r) => r.entity_id).sort()).toEqual(
      [
        IDS.aiManualOrigin, // the contractor's own same-named item
        IDS.aiUnderRedescribed, // assembly re-described
        IDS.aiUnderRenamed, // assembly renamed
        IDS.aiCrossTenantAssembly, // its assembly belongs to another tenant
      ].sort(),
    );

    for (const row of rows) {
      expect(row.actor).toBe("system");
      expect(row.company_id).toBe(IDS.steepCompany);
      expect(row.new_value.quantityFormula).toBe(LEGACY_STEEP_FORMULA);
      expect(row.new_value.why).toContain("every roof");
    }

    // `Tear-Off Labor` is baseline, is on `squares`, and is NOT reported —
    // it legitimately bills per square, and a report that cried wolf about
    // it would be ignored.
    expect(rows.map((r) => r.entity_id)).not.toContain(IDS.aiTearOffOnPristine);
  });

  it("0043 catches a RENAMED adder, which 0042's own report could not see", async () => {
    // `updatePriceBookItem` permits a rename without clearing anything, so
    // an adder called something else is neither fixed nor — under 0042 —
    // counted. The report keys on "a baseline item still on `squares` that
    // is not one of the three seeded per-square items" precisely to see it.
    const renamedItem = "b0000000-0000-4000-8000-0000000000eb";
    const renamedAi = "b0000000-0000-4000-8000-0000000000fb";
    await client.exec(`
      insert into "price_book_item" ("id","company_id","kind","name","unit","unit_cost_cents","default_markup_bps","origin","baseline_labeled","labor_cost_cents")
        values ('${renamedItem}','${IDS.steepCompany}','labor','Steep Charge (ours)','sq',2500,2000,'baseline',true,2500);
      insert into "assembly_item" ("id","company_id","assembly_id","price_book_item_id","quantity_formula","position")
        values ('${renamedAi}','${IDS.steepCompany}','${IDS.steepAssembly}','${renamedItem}','${LEGACY_STEEP_FORMULA}',7);
    `);

    await reapplyDataStatements(client, FEATURE_002_TAGS[6]!);

    const { rows } = await client.query<{ new_value: { itemName?: string } }>(
      `select "new_value" from "audit_log" where "action" = 'steep_slope_formula_review_required' and "entity_id" = '${renamedAi}'`,
    );
    expect(rows).toHaveLength(1);
    expect(rows[0]!.new_value.itemName).toBe("Steep Charge (ours)");

    // Reported, NOT rewritten: a renamed row is one the contractor has made
    // their own, and guessing which of our items it used to be is not this
    // migration's business.
    const { rows: formula } = await client.query<{ quantity_formula: string }>(
      `select "quantity_formula" from "assembly_item" where "id" = '${renamedAi}'`,
    );
    expect(formula[0]!.quantity_formula).toBe(LEGACY_STEEP_FORMULA);
  });

  it("0043 is idempotent — no second fix, and no duplicate review row", async () => {
    const beforeFormulas = await client.query(
      `select "id","quantity_formula" from "assembly_item" order by "id"`,
    );
    const beforeAudits = await client.query<{ n: string }>(
      `select count(*)::text as n from "audit_log" where "action" in ('steep_slope_formula_corrected','steep_slope_formula_review_required')`,
    );

    const rerun = await reapplyDataStatements(client, FEATURE_002_TAGS[6]!);
    expect(rerun, "0043 is entirely a data statement").toBeGreaterThanOrEqual(1);

    const afterFormulas = await client.query(
      `select "id","quantity_formula" from "assembly_item" order by "id"`,
    );
    const afterAudits = await client.query<{ n: string }>(
      `select count(*)::text as n from "audit_log" where "action" in ('steep_slope_formula_corrected','steep_slope_formula_review_required')`,
    );
    expect(afterFormulas.rows).toEqual(beforeFormulas.rows);
    expect(Number(afterAudits.rows[0]!.n)).toBe(Number(beforeAudits.rows[0]!.n));
  });

  // --- 0044, the structural guard ---------------------------------------

  it("0044 repairs the duplicate positions the writer window produced, THEN enforces uniqueness", async () => {
    // The window is real: every row written between 0041 and the commit that
    // taught the writers to set `position` sits at the column default of 1.
    // Simulated here rather than assumed, because a repair that runs against
    // nothing proves only that `UPDATE ... WHERE false` executes — which is
    // the whole reason this file migrates halfway.
    const windowA = "c0000000-0000-4000-8000-00000000001a";
    const windowB = "c0000000-0000-4000-8000-00000000001b";
    await client.exec(`
      insert into "assembly_item" ("id","company_id","assembly_id","price_book_item_id","quantity_formula")
        values
          ('${windowA}','${IDS.company}','${IDS.assembly}','${IDS.itemShingle}','1'),
          ('${windowB}','${IDS.company}','${IDS.assembly}','${IDS.itemRidgeCap}','1');
    `);

    const before = await client.query<{ id: string; position: number }>(
      `select "id","position" from "assembly_item" where "assembly_id" = '${IDS.assembly}' order by "position", "created_at", "id"`,
    );
    expect(before.rows.filter((r) => r.position === 1).length, "three rows now claim position 1").toBe(3);
    const arrangedOrder = before.rows.filter((r) => r.id !== windowA && r.id !== windowB).map((r) => r.id);

    await applyMigrations(client, [FEATURE_002_TAGS[7]!]);

    const { rows } = await client.query<{ id: string; position: number }>(
      `select "id","position" from "assembly_item" where "assembly_id" = '${IDS.assembly}' order by "position"`,
    );
    expect(rows.map((r) => r.position), "renumbered to a dense 1..n").toEqual(
      Array.from({ length: rows.length }, (_, index) => index + 1),
    );

    // THE ARRANGED ORDER SURVIVES. The numbers move — they have to, because
    // two more rows are being fitted between them — but the sequence a human
    // arranged is unchanged, which is the property that actually matters.
    // The window rows land immediately after the row they tied with, since
    // the repair breaks a tie on `created_at` and they arrived later.
    expect(rows.filter((r) => !(r.id === windowA || r.id === windowB)).map((r) => r.id)).toEqual(arrangedOrder);
    const first = rows.find((r) => r.position === 1)!;
    expect(first.id, "the genuine first item keeps position 1").toBe(arrangedOrder[0]);

    // And nothing about the document already signed moved.
    expect(await sentDocumentFingerprint()).toContain("Architectural Shingles (bundle)");
  });

  it("0044's index refuses a duplicate from ANY writer, including one that does not exist yet", async () => {
    // This is the point of the index over another enumerated test: it does
    // not need to know who is inserting.
    await expect(
      client.exec(
        `insert into "assembly_item" ("company_id","assembly_id","price_book_item_id","quantity_formula","position")
         values ('${IDS.company}','${IDS.assembly}','${IDS.itemShingle}','1',1);`,
      ),
    ).rejects.toThrow(/assembly_item_assembly_position_unique/);

    // A position no sibling holds is still fine, and so is position 1 on a
    // DIFFERENT assembly — the index is scoped, or it would reject every
    // second assembly in the company.
    await client.exec(
      `insert into "assembly_item" ("company_id","assembly_id","price_book_item_id","quantity_formula","position")
       values ('${IDS.company}','${IDS.assembly}','${IDS.itemShingle}','1',99);`,
    );
    const { rows } = await client.query<{ n: string }>(
      `select count(*)::text as n from "assembly_item" where "position" = 1`,
    );
    expect(Number(rows[0]!.n), "several assemblies each still hold a position 1").toBeGreaterThan(1);
  });

  it("0044's repair is idempotent — a second run renumbers nothing", async () => {
    const before = await client.query(`select "id","position" from "assembly_item" order by "id"`);
    const rerun = await reapplyDataStatements(client, FEATURE_002_TAGS[7]!);
    expect(rerun, "0044 carries a data statement to re-run").toBeGreaterThanOrEqual(1);
    const after = await client.query(`select "id","position" from "assembly_item" order by "id"`);
    expect(after.rows).toEqual(before.rows);
  });

  // --- 0048, the enforce step -------------------------------------------
  //
  // T045a. The half-migrated database is the only place this can be tested
  // honestly: on a fresh one the backfill touches nothing, and the whole
  // question is whether the constraint can be added to a database that was
  // WRITTEN TO between 0038 and the commit that fixed the writers. An earlier
  // draft of this migration was the constraint alone and was proved to abort
  // on the project's own seed, with `VALIDATE` naming no row.

  it("0048 re-runs the repair BEFORE the constraint, so VALIDATE has nothing to trip over", async () => {
    // 0045-0047 first, in journal order — none of them touch `estimate_line`,
    // but skipping them would leave this file testing a sequence the
    // migrator never applies.
    await applyMigrations(client, FEATURE_002_TAGS.slice(8, 11));

    // THE WINDOW, REPRODUCED AGAIN. These four rows are written in exactly
    // the pre-fix shape — a total, no split, no `base_quantity` — on a
    // database where 0039 has already run and repaired everything before
    // them. Without them this case would add a constraint to a clean table
    // and prove only that `ALTER TABLE` executes.
    await client.exec(`
      insert into "estimate_line"
        ("id","company_id","estimate_id","position","description","quantity","unit","unit_cost_cents","markup_bps","source","review_state","updated_by")
      values
        ('e0000000-0000-4000-8000-00000000001a','${IDS.company}','${IDS.estimate}',30,'Written after 0039, manual total',3,'ea',90000,0,'manual','accepted','${IDS.owner}'),
        ('e0000000-0000-4000-8000-00000000001b','${IDS.company}','${IDS.estimate}',31,'Written after 0039, from the catalog',12,'sq',6000,2000,'baseline:${IDS.itemTearOffLabor}','accepted','${IDS.owner}'),
        ('e0000000-0000-4000-8000-00000000001c','${IDS.company}','${IDS.estimate}',32,'Written after 0039, free of charge',1,'ea',0,0,'manual','accepted','${IDS.owner}'),
        ('e0000000-0000-4000-8000-00000000001d','${IDS.company}','${IDS.estimate}',33,'Written after 0039, naming a rival company id',10,'sq',7500,2000,'price_book:${IDS.otherCompanyItem}','accepted','${IDS.owner}');
    `);

    const broken = await client.query<{ n: string }>(
      `select count(*)::text as n from "estimate_line"
       where "base_quantity" is null
          or "material_cost_cents" + "labor_cost_cents" + "equipment_cost_cents" + "sub_cost_cents" + "other_cost_cents"
             <> "unit_cost_cents"`,
    );
    expect(Number(broken.rows[0]!.n), "four rows reproduce the pre-fix shape").toBe(4);

    const beforeEnforce = await sentDocumentFingerprint();
    await applyMigrations(client, [FEATURE_002_TAGS[11]!]);

    const { rows } = await client.query<{
      id: string;
      base_quantity: string;
      unit_cost_cents: number;
      labor_cost_cents: number;
      other_cost_cents: number;
      cost_unclassified: boolean;
      price_book_item_id: string | null;
    }>(
      `select "id","base_quantity","unit_cost_cents","labor_cost_cents","other_cost_cents",
              "cost_unclassified","price_book_item_id"
       from "estimate_line" where "position" between 30 and 33 order by "position"`,
    );
    const [manual, fromCatalog, free, crossTenant] = rows;

    expect(manual).toMatchObject({ base_quantity: "3.000", other_cost_cents: 90_000, cost_unclassified: true });
    expect(fromCatalog).toMatchObject({
      base_quantity: "12.000",
      labor_cost_cents: 6000,
      cost_unclassified: false,
      price_book_item_id: IDS.itemTearOffLabor,
    });
    // Step 4's subject: 0 = 0 already satisfies the sum, so nothing above
    // touches this row, and it would go on claiming an attribution nobody
    // made. `cost_unclassified` is what per-labour-hour overhead reads.
    expect(free).toMatchObject({ base_quantity: "1.000", cost_unclassified: true });
    // THE THIRD HAND-COPY OF THE TENANT CLAUSE (0038, 0039, 0048), and the
    // first two shipped with zero coverage until a reviewer deleted one and
    // nothing went red. This line's `source` names a real, live `labor` item
    // belonging to ANOTHER company. Without `pbi.company_id = line.company_id`
    // the migration resolves it, writes that company's `price_book_item_id`
    // into this company's `estimate_line` — a stored cross-tenant reference
    // RLS cannot retroactively undo — and books the cost as attributed labour
    // that no human ever asserted.
    expect(crossTenant).toMatchObject({
      base_quantity: "10.000",
      labor_cost_cents: 0,
      other_cost_cents: 7500,
      cost_unclassified: true,
      price_book_item_id: null,
    });

    // FR-038c, across the enforce step too.
    expect(await sentDocumentFingerprint()).toBe(beforeEnforce);
  });

  it("0048's constraint refuses a split that does not add up, from ANY writer", async () => {
    // The half the backfill can never give: a promise about rows written
    // NEXT. `estimate_line` is now under the same rule `price_book_item` has
    // had since 0037.
    await expect(
      client.exec(
        `insert into "estimate_line"
           ("company_id","estimate_id","position","description","quantity","base_quantity","unit","unit_cost_cents","material_cost_cents","markup_bps","source","review_state","updated_by")
         values ('${IDS.company}','${IDS.estimate}',40,'One cent short',1,1,'ea',1000,999,0,'manual','accepted','${IDS.owner}');`,
      ),
    ).rejects.toThrow(/estimate_line_components_sum_check/);

    // And the direction a careless "just fix the price" UPDATE would take.
    await expect(
      client.exec(`update "estimate_line" set "unit_cost_cents" = 12345 where "position" = 30;`),
    ).rejects.toThrow(/estimate_line_components_sum_check/);
  });

  it("0048 makes base_quantity NOT NULL — a billed quantity with no pre-waste figure cannot be explained", async () => {
    await expect(
      client.exec(
        `insert into "estimate_line"
           ("company_id","estimate_id","position","description","quantity","unit","unit_cost_cents","other_cost_cents","cost_unclassified","markup_bps","source","review_state","updated_by")
         values ('${IDS.company}','${IDS.estimate}',41,'No pre-waste figure',1,'ea',1000,1000,true,0,'manual','accepted','${IDS.owner}');`,
      ),
    ).rejects.toThrow(/base_quantity/);
  });

  it("0048's backfill is idempotent — a second run writes nothing", async () => {
    const fingerprint = await sentDocumentFingerprint();
    const snapshot = await client.query(
      `select "id","material_cost_cents","labor_cost_cents","equipment_cost_cents","sub_cost_cents",
              "other_cost_cents","cost_unclassified","base_quantity","price_book_item_id"
       from "estimate_line" order by "position"`,
    );
    const rerun = await reapplyDataStatements(client, FEATURE_002_TAGS[11]!);
    expect(rerun, "0048 carries data statements to re-run").toBeGreaterThanOrEqual(4);
    const after = await client.query(
      `select "id","material_cost_cents","labor_cost_cents","equipment_cost_cents","sub_cost_cents",
              "other_cost_cents","cost_unclassified","base_quantity","price_book_item_id"
       from "estimate_line" order by "position"`,
    );
    expect(after.rows).toEqual(snapshot.rows);
    expect(await sentDocumentFingerprint()).toBe(fingerprint);
  });

  // --- 0049, the drop --------------------------------------------------

  it("0049 refuses to drop a cost_breakdown anyone has written to", async () => {
    // The assertion in front of the DROP is the whole point of giving it its
    // own migration: a column drop is irreversible in the sense that matters.
    // Exercised by ARMING it, so the guard is proved to fire rather than
    // assumed to.
    await client.exec(
      `update "estimate_line" set "cost_breakdown" = '{"materialCents": 500}'::jsonb where "position" = 30;`,
    );
    await expect(applyMigrations(client, [FEATURE_002_TAGS[12]!])).rejects.toThrow(/cost_breakdown/);

    // The column is still there — the migration stopped before the DROP.
    const { rows } = await client.query<{ n: string }>(
      `select count(*)::text as n from information_schema.columns
       where table_name = 'estimate_line' and column_name = 'cost_breakdown'`,
    );
    expect(Number(rows[0]!.n)).toBe(1);
  });

  it("0049 drops the dead column once nothing is carrying a value", async () => {
    await client.exec(`update "estimate_line" set "cost_breakdown" = null where "position" = 30;`);

    const beforeDrop = await sentDocumentFingerprint();
    await applyMigrations(client, [FEATURE_002_TAGS[12]!]);

    const { rows } = await client.query<{ n: string }>(
      `select count(*)::text as n from information_schema.columns
       where table_name = 'estimate_line' and column_name = 'cost_breakdown'`,
    );
    expect(Number(rows[0]!.n), "cost_breakdown is gone").toBe(0);

    // Every other component column survives — a DROP that took a neighbour
    // with it is exactly what an assertion-free drop risks.
    const { rows: kept } = await client.query<{ column_name: string }>(
      `select "column_name" from information_schema.columns
       where table_name = 'estimate_line'
         and column_name in ('material_cost_cents','labor_cost_cents','equipment_cost_cents','sub_cost_cents','other_cost_cents')
       order by "column_name"`,
    );
    expect(kept.map((r) => r.column_name)).toEqual([
      "equipment_cost_cents",
      "labor_cost_cents",
      "material_cost_cents",
      "other_cost_cents",
      "sub_cost_cents",
    ]);

    expect(await sentDocumentFingerprint()).toBe(beforeDrop);
  });

  // --- 0050 onwards, the purely additive tail ---------------------------

  it("0050 to 0054 apply onto the populated database, change nothing anyone has been sent, and land as real tenant tables", async () => {
    const beforeAdditive = await sentDocumentFingerprint();
    await applyMigrations(client, FEATURE_002_TAGS.slice(13));
    // FR-038c/FR-029c on the two migrations that carry no backfill at all:
    // "purely additive" is a claim about rows, and this is where it is one.
    expect(await sentDocumentFingerprint()).toBe(beforeAdditive);

    const { rows } = await client.query<{ relname: string; relrowsecurity: boolean; has_policy: boolean }>(
      `select cls.relname, cls.relrowsecurity,
              exists (select 1 from pg_policy pol
                      where pol.polrelid = cls.oid and pol.polname = cls.relname || '_tenant_isolation') as has_policy
       from pg_class cls join pg_namespace ns on ns.oid = cls.relnamespace
       where ns.nspname = 'public' and cls.relkind = 'r'
         and cls.relname in ('bid_package','scope_statement','bid_addendum','bid_delivery',
                             'opportunity','opportunity_source','opportunity_decision')
       order by cls.relname`,
    );
    expect(rows.map((r) => r.relname)).toEqual([
      "bid_addendum",
      "bid_delivery",
      "bid_package",
      "opportunity",
      "opportunity_decision",
      "opportunity_source",
      "scope_statement",
    ]);
    for (const row of rows) {
      expect(row.relrowsecurity, `${row.relname} has RLS enabled`).toBe(true);
      expect(row.has_policy, `${row.relname} has its tenant-isolation policy`).toBe(true);
    }

    // 0051 also drops and re-adds `app_user_role_check` on a table that
    // already holds rows. Widening two values to three cannot reject a row
    // that already satisfied it, and the new value is now accepted.
    await client.exec(
      `insert into "app_user" ("id","company_id","email","name","role")
       values ('b0000000-0000-4000-8000-0000000000ee','${IDS.company}','estimator@halfway.test','Estimator','estimator');`,
    );
    const { rows: roles } = await client.query<{ role: string }>(
      `select distinct "role" from "app_user" where "company_id" = '${IDS.company}' order by "role"`,
    );
    expect(roles.map((r) => r.role)).toEqual(["estimator", "owner_office"]);
  });
});
