/**
 * WHAT THE MODEL IS ASKED FOR, AND WHAT IT IS SHOWN (T099, T100).
 *
 * The prompt module is pure, so this suite needs no database, no key and no
 * network — which is exactly why the two properties it pins had nothing
 * pinning them before. Both are properties of a STRING, and both had already
 * cost real money:
 *
 *   * the prompt asked for a POST-waste quantity while contracts/api.md §5
 *     specified a pre-waste `base_quantity`, and Group D implemented the
 *     contract against the prompt: waste applied twice, 73 bundles where 66
 *     is correct;
 *   * the catalog block carried `unit_cost_cents` per item as declared
 *     "context only", which is the one input that makes "the AI never returns
 *     a price" (constitution II, FR-039) hard to hold.
 *
 * THE CONTENT BLOCKS ARE PARSED, NOT SCANNED. Both are JSON, so every
 * assertion below reads the STRUCTURE the model will see rather than
 * searching the serialised text for a substring — a number that happens to
 * appear inside a name would defeat the second reading and not the first.
 */
import { describe, expect, it } from "vitest";
import {
  buildEstimateDraftPrompt,
  estimateDraftOutputSchema,
  ESTIMATE_DRAFT_SYSTEM_PROMPT,
  PRE_WASTE_RULE,
  type BuildEstimateDraftPromptParams,
  type EstimateDraftAssembly,
  type EstimateDraftCatalogItem,
} from "./estimate";

const CATALOG: EstimateDraftCatalogItem[] = [
  { id: "pb-shingle", name: "Architectural Shingles (bundle)", kind: "material", unit: "bundle" },
  { id: "pb-labor", name: "Install Labor", kind: "labor", unit: "sq" },
];

const ASSEMBLIES: EstimateDraftAssembly[] = [
  {
    id: "asm-1",
    name: "Standard Replacement",
    jobType: "replacement",
    items: [
      { priceBookItemId: "pb-shingle", quantityFormula: "ceil(squares * 3)", note: "three bundles a square" },
      { priceBookItemId: "pb-labor", quantityFormula: "squares", note: null },
    ],
  },
];

function promptFor(overrides: Partial<BuildEstimateDraftPromptParams> = {}) {
  const built = buildEstimateDraftPrompt({
    jobType: "replacement",
    measurement: { squares: 20, waste_suggested_bps: 1000 },
    catalog: CATALOG,
    assemblies: ASSEMBLIES,
    ...overrides,
  });
  return {
    ...built,
    catalogBlock: JSON.parse(built.contentBlocks[0]!.text) as {
      priceBook: Record<string, unknown>[];
      assemblies: { items: Record<string, unknown>[] }[];
    },
    instructionBlock: JSON.parse(built.contentBlocks[1]!.text) as Record<string, unknown>,
  };
}

describe("what the model is SHOWN (T100, contracts/api.md §5.1)", () => {
  it("gives each catalog row exactly four fields, and none of them is a cost", () => {
    const { catalogBlock } = promptFor();

    expect(catalogBlock.priceBook).toHaveLength(2);
    for (const item of catalogBlock.priceBook) {
      expect(Object.keys(item).sort()).toEqual(["id", "kind", "name", "unit"]);
    }
    // Non-vacuity: the block really does carry the catalog, so the absence
    // above is an absence of costs rather than an absence of everything.
    expect(catalogBlock.priceBook[0]).toEqual({
      id: "pb-shingle",
      name: "Architectural Shingles (bundle)",
      kind: "material",
      unit: "bundle",
    });
  });

  it("drops a cost a CALLER glued onto a catalog row — the projection is the guarantee, not the type", () => {
    // TypeScript's excess-property check does not survive a variable, so a
    // caller's `.map` carrying `unitCostCents` type-checks and would ship the
    // contractor's costs into the model's context. That is how the `cost`
    // field got there in the first place, and it is why
    // `buildEstimateDraftPrompt` rebuilds each row rather than passing it on.
    const smuggled = [
      { ...CATALOG[0]!, cost: 3500, unitCostCents: 3500, defaultMarkupBps: 3000 },
    ] as unknown as EstimateDraftCatalogItem[];

    const { catalogBlock, contentBlocks } = promptFor({ catalog: smuggled });

    expect(Object.keys(catalogBlock.priceBook[0]!).sort()).toEqual(["id", "kind", "name", "unit"]);
    // And nowhere in the serialised block either, in any spelling.
    expect(contentBlocks[0]!.text).not.toContain("3500");
    expect(contentBlocks[0]!.text).not.toContain("3000");
    // Non-vacuity: the row itself did survive.
    expect(catalogBlock.priceBook[0]!.id).toBe("pb-shingle");
  });

  it("drops a field a caller glued onto an assembly ITEM too", () => {
    const smuggled: EstimateDraftAssembly[] = [
      {
        ...ASSEMBLIES[0]!,
        items: [{ ...ASSEMBLIES[0]!.items[0]!, unitCostCents: 3500 } as unknown as EstimateDraftAssembly["items"][number]],
      },
    ];

    const { catalogBlock } = promptFor({ assemblies: smuggled });

    expect(Object.keys(catalogBlock.assemblies[0]!.items[0]!).sort()).toEqual([
      "note",
      "priceBookItemId",
      "quantityFormula",
    ]);
  });

  /**
   * REVIEW J MEDIUM 2 — THE THIRD SMUGGLING CASE, AND THE ONE WITH A NAMED
   * HAZARD BEHIND IT.
   *
   * The catalog and the assembly items were rebuilt field by field; the
   * measurement was handed to `JSON.stringify` exactly as it arrived. So the
   * guarantee this module states — "what the model sees is decided here and not
   * by whatever a caller's `.map` happened to include" — was true of two of the
   * prompt's three inputs. The loader's own comment names what is at stake:
   * `measurement_report` carries `report_document_url`, a private R2 storage
   * key. The loader projects today, so nothing was leaking; the guarantee was
   * simply not the module's to make.
   */
  it("drops a field a caller glued onto the MEASUREMENT — including a private storage key", () => {
    const smuggled = {
      squares: 20,
      waste_suggested_bps: 1000,
      report_document_url: "company-uuid/report/9f2c-EagleView.pdf",
      unit_cost_cents: 3500,
      entered_by: "user-uuid",
    } as unknown as BuildEstimateDraftPromptParams["measurement"];

    const { instructionBlock, contentBlocks } = promptFor({ measurement: smuggled });

    expect(Object.keys(instructionBlock.measurement as Record<string, unknown>).sort()).toEqual([
      "squares",
      "waste_suggested_bps",
    ]);
    // And nowhere in the serialised block either, in any spelling.
    expect(contentBlocks[1]!.text).not.toContain("EagleView");
    expect(contentBlocks[1]!.text).not.toContain("3500");
    expect(contentBlocks[1]!.text).not.toContain("user-uuid");
    // Non-vacuity: the roof itself did survive.
    expect((instructionBlock.measurement as Record<string, unknown>).squares).toBe(20);
  });

  it("keeps an absent measurement field ABSENT rather than turning it into an explicit null", () => {
    // "Nobody measured this" is a real state, and a missing key is how the
    // model reads it. A projection that filled every key with `undefined`
    // would serialise to nothing anyway; one that filled them with `null`
    // would tell the model a flat roof has no pitch.
    const { instructionBlock } = promptFor({ measurement: { squares: 20 } });
    expect(Object.keys(instructionBlock.measurement as Record<string, unknown>)).toEqual(["squares"]);
  });

  /**
   * REVIEW J LOW 2 — the governance record of "what we asked the AI" must be
   * what went over, not what came in. `aiCall` stores `input` as
   * `ai_event.input_refs`, and the prompt WITHHOLDS any assembly formula that
   * applies waste itself — so the record named a formula the model never saw,
   * on exactly the companies where that difference is the 10.6% overcharge.
   */
  it("returns what it actually sent, withheld formulas and all", () => {
    const wasteBearing: EstimateDraftAssembly[] = [
      {
        ...ASSEMBLIES[0]!,
        items: [{ priceBookItemId: "pb-shingle", quantityFormula: "ceil(squares * (1 + waste_bps/10000) * 3)", note: "old" }],
      },
    ];
    const smuggled = {
      squares: 20,
      report_document_url: "company-uuid/report/9f2c-EagleView.pdf",
    } as unknown as BuildEstimateDraftPromptParams["measurement"];

    const { sent, catalogBlock, instructionBlock } = promptFor({ assemblies: wasteBearing, measurement: smuggled });

    // The record and the model's copy are the same objects, so they cannot
    // come apart.
    expect(sent.assemblies[0]!.items[0]!.quantityFormula).toBeNull();
    expect(catalogBlock.assemblies[0]!.items[0]!.quantityFormula).toBeNull();
    expect(sent.measurement).toEqual(instructionBlock.measurement);
    expect(sent.measurement).not.toHaveProperty("report_document_url");
  });

  it("still marks the catalog block as the prompt-cache breakpoint, and the instruction block as not", () => {
    const { contentBlocks, instructionBlock } = promptFor();
    expect(contentBlocks).toHaveLength(2);
    expect(contentBlocks[0]!.cacheControl).toBe(true);
    expect(contentBlocks[1]!.cacheControl).toBeUndefined();
    expect(instructionBlock.jobType).toBe("replacement");
    expect(instructionBlock.measurement).toEqual({ squares: 20, waste_suggested_bps: 1000 });
  });
});

describe("the pre-waste instruction, and the formula that would contradict it (T099)", () => {
  it("shows a pre-waste formula verbatim, with the contractor's own note", () => {
    const { catalogBlock } = promptFor();
    expect(catalogBlock.assemblies[0]!.items[0]).toEqual({
      priceBookItemId: "pb-shingle",
      quantityFormula: "ceil(squares * 3)",
      note: "three bundles a square",
    });
  });

  it("WITHHOLDS a formula that applies waste itself, and says why in its place", () => {
    // The instruction "use these formulas as your primary guide" and the
    // instruction "return a pre-waste figure" contradict each other for this
    // formula, and a model resolving that the wrong way is the whole 10.6%
    // overcharge: the server would then apply waste to a figure that already
    // had it.
    const wasteBearing: EstimateDraftAssembly[] = [
      {
        ...ASSEMBLIES[0]!,
        items: [
          { priceBookItemId: "pb-shingle", quantityFormula: "ceil(squares * (1 + waste_bps/10000) * 3)", note: null },
          { priceBookItemId: "pb-labor", quantityFormula: "squares", note: null },
        ],
      },
    ];

    const { catalogBlock, contentBlocks } = promptFor({ assemblies: wasteBearing });

    const [shingle, labor] = catalogBlock.assemblies[0]!.items;
    expect(shingle!.quantityFormula).toBeNull();
    expect(String(shingle!.note)).toMatch(/pre-waste/i);
    // The waste term never reaches the model in any form.
    expect(contentBlocks[0]!.text).not.toContain("waste_bps");
    // Non-vacuity in the other direction: the innocent formula beside it is
    // untouched, so this is a withholding rather than a blanket removal.
    expect(labor!.quantityFormula).toBe("squares");
  });

  it("withholds a formula that cannot be parsed at all, rather than showing it", () => {
    const broken: EstimateDraftAssembly[] = [
      { ...ASSEMBLIES[0]!, items: [{ priceBookItemId: "pb-shingle", quantityFormula: "squares * * 3", note: null }] },
    ];
    const { catalogBlock } = promptFor({ assemblies: broken });
    expect(catalogBlock.assemblies[0]!.items[0]!.quantityFormula).toBeNull();
  });

  it("the system prompt carries the pre-waste rule, and no instruction to add waste", () => {
    expect(ESTIMATE_DRAFT_SYSTEM_PROMPT).toContain(PRE_WASTE_RULE);
    expect(PRE_WASTE_RULE).toMatch(/BEFORE waste/);
    // The two sentences the old prompt used to carry, which said the
    // opposite in the same document: rule 3's "adjust for waste factor" and
    // rule 4's worked example, "40 ridge ft + 10% waste".
    expect(ESTIMATE_DRAFT_SYSTEM_PROMPT).not.toMatch(/adjust(ed)? for waste/i);
    expect(ESTIMATE_DRAFT_SYSTEM_PROMPT).not.toMatch(/\+ 10% waste/i);
  });

  it("the instruction block names base_quantity and never a bare quantity field", () => {
    const { instructionBlock } = promptFor();
    const instruction = String(instructionBlock.instruction);
    expect(instruction).toContain('"base_quantity": number');
    expect(instruction).not.toContain('"quantity": number');
    expect(instruction).toMatch(/PRE-waste/);
  });
});

describe("the output schema (T099, contracts/api.md §5)", () => {
  const line = {
    price_book_item_id: "pb-shingle",
    base_quantity: 60,
    rationale: "20 squares x 3 bundles a square",
    confidence: "high" as const,
  };

  it("fills the fields a model omitted with the documented defaults", () => {
    const parsed = estimateDraftOutputSchema.parse({ lines: [line] });
    expect(parsed.lines[0]).toEqual({ ...line, quantity_basis: "assumption", line_type: "standard", measurement_refs: [] });
    expect(parsed.modifier_codes_suggested).toEqual([]);
    expect(parsed.conditions_observed).toEqual({});
    expect(parsed.scope_notes).toEqual([]);
    expect(parsed.exclusions).toEqual([]);
    expect(parsed.unknowns).toEqual([]);
  });

  it("accepts the three line types the model may assign", () => {
    for (const line_type of ["standard", "unit_price", "note"] as const) {
      expect(estimateDraftOutputSchema.parse({ lines: [{ ...line, line_type }] }).lines[0]!.line_type).toBe(line_type);
    }
  });

  it("REFUSES the three that are human-only — an allowance is a dollar figure (§5.5)", () => {
    for (const line_type of ["allowance", "alternate", "optional"]) {
      expect(() => estimateDraftOutputSchema.parse({ lines: [{ ...line, line_type }] }), line_type).toThrow();
    }
  });

  it("carries the advisory channels through, typed", () => {
    const parsed = estimateDraftOutputSchema.parse({
      lines: [line],
      modifier_codes_suggested: ["STEEP_GT"],
      conditions_observed: { layer_count: 2 },
      exclusions: ["Gutters excluded"],
      unknowns: [{ item: "decking", recommend: "unit_price" }],
    });
    expect(parsed.modifier_codes_suggested).toEqual(["STEEP_GT"]);
    expect(parsed.conditions_observed).toEqual({ layer_count: 2 });
    expect(parsed.unknowns).toEqual([{ item: "decking", recommend: "unit_price" }]);
  });

  it("refuses a non-numeric observation rather than passing a sentence into the pricing path's vocabulary", () => {
    expect(() => estimateDraftOutputSchema.parse({ lines: [line], conditions_observed: { layer_count: "two" } })).toThrow();
  });

  it("strips a price the model tried to smuggle onto a line", () => {
    const parsed = estimateDraftOutputSchema.parse({ lines: [{ ...line, unit_cost_cents: 999_999, price: 12_345 }] });
    expect(parsed.lines[0]).not.toHaveProperty("unit_cost_cents");
    expect(parsed.lines[0]).not.toHaveProperty("price");
  });

  it("still requires a rationale and a confidence — a quantity with no account of itself is not reviewable", () => {
    expect(() => estimateDraftOutputSchema.parse({ lines: [{ ...line, rationale: "" }] })).toThrow();
    expect(() => estimateDraftOutputSchema.parse({ lines: [{ ...line, confidence: "certain" }] })).toThrow();
  });
});
