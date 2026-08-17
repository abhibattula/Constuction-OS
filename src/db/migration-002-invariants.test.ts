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
const FEATURE_002_TAGS = ["0037_pricebook-cost-components", "0038_estimate-line-components"];

async function applyMigrations(client: PGlite, tags: string[]): Promise<void> {
  for (const tag of tags) {
    const text = readFileSync(`${migrationsFolder}/${tag}.sql`, "utf8");
    // The same split drizzle's migrator uses. Deliberately NOT a split on
    // `;`: several migrations carry dollar-quoted plpgsql bodies whose
    // semicolons are not statement terminators.
    for (const chunk of text.split("--> statement-breakpoint")) {
      const statement = chunk.trim();
      if (statement.length === 0) continue;
      await client.exec(statement);
    }
  }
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
} as const;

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
        ('${IDS.itemRidgeCap}','${IDS.company}','material','Ridge Cap Shingles','lf',250,3000,'manual',false);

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
        ('${IDS.company}','${IDS.assembly}','${IDS.itemDisposal}','squares');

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
      ('${IDS.lineDanglingReference}','${IDS.company}','${IDS.estimate}',6,'Item since deleted from another company',3,'ea',999,0,'price_book:00000000-0000-4000-8000-0000000000ff','accepted','${IDS.owner}');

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
});

afterAll(async () => {
  await client.close();
});

describe("feature 002's migrations, applied to a database that already has data", () => {
  let before: string;

  it("applies 0037 and 0038 cleanly onto a populated 0036 database", async () => {
    before = await sentDocumentFingerprint();
    expect(before).toContain("Architectural Shingles (bundle)"); // the fixture is really there

    await applyMigrations(client, FEATURE_002_TAGS);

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
    expect(rows).toHaveLength(6);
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
              "sub_cost_cents","other_cost_cents" from "price_book_item" order by "name"`,
    );
    expect(rows).toHaveLength(4);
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
      `select "id","name","waste_applies" from "price_book_item" order by "name"`,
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
});
