/**
 * Answer-validator unit tests — pure code, no LLM, no DB.
 * Phase 0 of the LangGraph migration (.agents/specs/ask-langgraph-migration.md):
 * pin the review gate's behavior before the orchestration around it changes.
 */
import { describe, it, expect } from "vitest";
import {
  extractNumbers,
  repairTableKeys,
  validateAnswer,
  isCausalQuestion,
  isComparisonQuestion,
  deriveFigure,
  displayTolerance,
  normalizeAnswerCoverage,
  parseGatheredStructure,
  checkTotalRow,
  checkShareColumn,
  findRatioColumns,
  checkAverageOfAverages,
  checkEntityAttribution,
  parseStoreRoster,
  checkMeasureNotes,
} from "./answer-validator.js";
import type { AnswerContractCoverage, AskResult } from "./ask-service.js";

const result = (over: Partial<AskResult>): AskResult =>
  ({
    answer: "",
    supportingData: null,
    answerType: "prose",
    chartType: null,
    tableData: null,
    chartData: null,
    ...over,
  }) as AskResult;

describe("extractNumbers", () => {
  it("expands INR shorthand (Cr/L/K) to absolute values", () => {
    expect(extractNumbers("₹1.5L")).toEqual([150000]);
    expect(extractNumbers("₹2 Cr")).toEqual([20000000]);
    expect(extractNumbers("₹340K")).toEqual([340000]);
  });

  it("extracts percentages and comma-grouped or 4+ digit plain numbers", () => {
    expect(extractNumbers("up 12.5% to 1,726,960")).toEqual([12.5, 1726960]);
    expect(extractNumbers("4567 bills")).toEqual([4567]);
  });

  it("ignores years and small integers", () => {
    expect(extractNumbers("in 2026 we opened 5 stores")).toEqual([]);
  });
});

describe("validateAnswer", () => {
  const grounding = ["orders.daily_sales (last 7d): 1726960", "stores: 11 rows, zone West 43.2%"];

  it("passes a figure that matches a grounded number within rounding tolerance", () => {
    const findings = validateAnswer(result({ answer: "Sales were ₹17.3L this week." }), grounding);
    expect(findings).toEqual([]);
  });

  it("flags a material figure that traces to nothing", () => {
    const findings = validateAnswer(result({ answer: "Sales were ₹9.42L this week." }), grounding);
    expect(findings).toHaveLength(1);
    expect(findings[0]).toContain("₹9.42L");
    expect(findings[0]).toContain("does not trace");
  });

  it("always checks percentages, even small ones", () => {
    expect(validateAnswer(result({ answer: "West zone is 43.2% of sales." }), grounding)).toEqual([]);
    expect(validateAnswer(result({ answer: "West zone is 57.9% of sales." }), grounding)).toHaveLength(1);
  });

  it("ignores immaterial small integers in prose", () => {
    const findings = validateAnswer(result({ answer: "Top 3 of 11 stores carried the week." }), grounding);
    expect(findings).toEqual([]);
  });

  it("checks tableData cells and chartData values against grounding", () => {
    const findings = validateAnswer(
      result({
        tableData: [{ store: "Indiranagar", sales: "₹99.9L" }],
        chartData: [{ label: "network", value: 1726960 }],
      }),
      grounding,
    );
    expect(findings).toHaveLength(1);
    expect(findings[0]).toContain("tableData row 1");
  });

  it("flags ragged tableData rows (format contract)", () => {
    const findings = validateAnswer(
      result({ tableData: [{ store: "A", sales: 1726960 }, { store: "B" }] }),
      grounding,
    );
    expect(findings.some((f) => f.includes("identical key set"))).toBe(true);
    expect(findings.some((f) => f.includes("tableData row 2"))).toBe(true);
  });

  it("names the stray key and suggests the rename when a row mislabels a column", () => {
    // The rca-date-ambiguous defect: {"Saturday": "Saturday"} where the other
    // rows have {"Day": …} — the finding must be actionable, not just "ragged".
    const findings = validateAnswer(
      result({
        tableData: [
          { Date: "2026-07-26", Day: "Sunday" },
          { Date: "2026-08-01", Saturday: "Saturday" },
          { Date: "2026-08-02", Day: "Sunday" },
        ],
      }),
      grounding,
    );
    const f = findings.find((x) => x.includes("tableData row 2"));
    expect(f).toContain('rename key "Saturday" to "Day"');
  });

  it("repairTableKeys fixes the provable single-swap and nothing else", () => {
    // The exact rca-date-ambiguous defect — repaired in place, value kept.
    const swap = result({
      tableData: [
        { Date: "2026-07-26", Day: "Sunday" },
        { Date: "2026-08-01", Saturday: "Saturday" },
        { Date: "2026-08-02", Day: "Sunday" },
      ],
    });
    expect(repairTableKeys(swap)).toEqual(['tableData row 2: renamed stray key "Saturday" to "Day"']);
    expect(swap.tableData![1]).toEqual({ Date: "2026-08-01", Day: "Saturday" });
    // Idempotent: pass 2 finds nothing left to repair.
    expect(repairTableKeys(swap)).toEqual([]);
    // Missing-only rows (no stray to remap) are left for the validator finding.
    const missing = result({ tableData: [{ store: "A", sales: 1 }, { store: "B" }, { store: "C", sales: 3 }] });
    expect(repairTableKeys(missing)).toEqual([]);
    expect(missing.tableData![1]).toEqual({ store: "B" });
    // A 2×2 split has no majority — never guess.
    const split = result({
      tableData: [{ a: 1 }, { a: 2 }, { b: 3 }, { b: 4 }],
    });
    expect(repairTableKeys(split)).toEqual([]);
  });

  it("traces every chartData series entry, not just the primary value (ask-chart-types, 15-Sep)", () => {
    // The primary value (network's actual sales) traces; the second series
    // (a made-up "baseline") does not — the multi-series point must still
    // be flagged, exactly as an untraced single-series value would be.
    const findings = validateAnswer(
      result({
        chartData: [{ label: "network", value: 1726960, values: [1726960, 9990000] }],
      }),
      grounding,
    );
    expect(findings.some((f) => f.includes('chartData "network" series 2') && f.includes("does not trace"))).toBe(true);
  });

  it("flags non-finite chartData values (format contract)", () => {
    const findings = validateAnswer(
      result({
        chartData: [
          { label: "nan", value: Number.NaN },
          { label: "infinite", value: Number.POSITIVE_INFINITY },
        ],
      }),
      grounding,
    );
    expect(findings.some((f) => f.includes("non-finite"))).toBe(true);
  });

  it("caps findings at 8", () => {
    const rows = Array.from({ length: 12 }, (_, i) => ({ store: `S${i}`, sales: `₹${90 + i}.1L` }));
    const findings = validateAnswer(result({ tableData: rows }), grounding);
    expect(findings).toHaveLength(8);
  });

  describe("narrowGroundingTexts (percentages need this-turn provenance)", () => {
    // dataSnapshot-style standing context: a real figure, but not necessarily
    // what THIS turn's own gathered data computed.
    const broad = ["yesterday: net sales ₹1.17Cr (+5.4% vs weekday baseline)"];

    it("flags a percentage present only in the broad pool when a narrow pool is given", () => {
      const findings = validateAnswer(result({ answer: "Sales were up 5.4% vs last weekend." }), broad, []);
      expect(findings).toHaveLength(1);
      expect(findings[0]).toContain("5.4%");
    });

    it("passes a percentage that traces to the narrow (this-turn) pool", () => {
      const narrow = ["weekend_delta: 5.4%"];
      const findings = validateAnswer(result({ answer: "Sales were up 5.4% vs last weekend." }), broad, narrow);
      expect(findings).toEqual([]);
    });

    it("still checks plain totals leniently against the broad pool (legitimate context-reuse)", () => {
      const findings = validateAnswer(result({ answer: "Yesterday's net sales were ₹1.17Cr." }), broad, []);
      expect(findings).toEqual([]);
    });

    it("without narrowGroundingTexts, falls back to the old lenient behavior", () => {
      const findings = validateAnswer(result({ answer: "Sales were up 5.4% vs last weekend." }), broad);
      expect(findings).toEqual([]);
    });

    it("passes a percentage correctly derived from two real narrow-pool numbers, even though the % itself never appears", () => {
      // (11,708,301 - 11,112,330) / 11,112,330 ≈ 5.36% ≈ "5.4%"
      const narrow = ["net_sales: 11708301", "baseline: 11112330"];
      const findings = validateAnswer(result({ answer: "Sales beat baseline by 5.4%." }), broad, narrow);
      expect(findings).toEqual([]);
    });

    it("still flags a percentage that isn't derivable from any pair in the narrow pool", () => {
      const narrow = ["net_sales: 11708301", "baseline: 11112330"];
      const findings = validateAnswer(result({ answer: "Sales beat baseline by 47.0%." }), broad, narrow);
      expect(findings).toHaveLength(1);
    });

    it("flags a rupee figure attributed to a named entity, even without a %", () => {
      const storeList = ["stores: Yelahanka (s10), HSR Layout (s5)"];
      const findings = validateAnswer(
        result({ answer: "Focus on top accumulating stores like Yelahanka (₹21.3L) and HSR Layout (₹12.9L)." }),
        storeList,
        [],
      );
      expect(findings).toHaveLength(2);
      expect(findings[0]).toContain("₹21.3L");
      expect(findings[1]).toContain("₹12.9L");
    });

    it("passes an entity-attributed figure that traces to the narrow pool", () => {
      const storeList = ["stores: Yelahanka (s10)"];
      const narrow = ["dead_stock_value(store=s10): ₹21.3L"];
      const findings = validateAnswer(
        result({ answer: "Yelahanka (₹21.3L) carries the most frozen stock." }),
        storeList,
        narrow,
      );
      expect(findings).toEqual([]);
    });

    it("a bare, entity-free total still stays lenient against the broad pool", () => {
      const findings = validateAnswer(
        result({ answer: "Yesterday's net sales were ₹1.17Cr." }),
        broad, // contains "₹1.17Cr" as background context, not narrow
        [],
      );
      expect(findings).toEqual([]);
    });

    it("supportingData stays lenient too — a real, correctly-labeled figure from a different legitimate source (e.g. the always-on inventory overview) is accurate bonus context, not a fabrication", () => {
      const findings = validateAnswer(
        result({ supportingData: "₹6.0L is freeable via inter-store transfers." }),
        broad.concat(["inventory overview: freeable by stock transfer ₹6.0L"]),
        [],
      );
      expect(findings).toEqual([]);
    });
  });
});

describe("isCausalQuestion", () => {
  it("matches root-cause phrasings", () => {
    expect(isCausalQuestion("Why did sales drop last week?")).toBe(true);
    expect(isCausalQuestion("What's driving the gap between Koramangala and HSR?")).toBe(true);
    expect(isCausalQuestion("Which stores are underperforming?")).toBe(true);
  });

  it("does not match plain lookups", () => {
    expect(isCausalQuestion("What were sales yesterday?")).toBe(false);
    expect(isCausalQuestion("Show me MTD sales by store")).toBe(false);
  });
});

describe("isComparisonQuestion", () => {
  it("matches period/entity comparisons that aren't 'why'-phrased", () => {
    expect(isComparisonQuestion("What happened to sales last weekend compared to the one before?")).toBe(true);
    expect(isComparisonQuestion("Compare gift-hamper sell-through between Yelahanka and Koramangala.")).toBe(true);
    expect(isComparisonQuestion("How does this week's total differ from last month's?")).toBe(true);
    expect(isComparisonQuestion("Store A vs Store B this quarter.")).toBe(true);
  });

  it("does not match plain lookups", () => {
    expect(isComparisonQuestion("What were sales yesterday?")).toBe(false);
    expect(isComparisonQuestion("Show me MTD sales by store")).toBe(false);
  });
});

describe("validateAnswer — multi-card sets", () => {
  const grounding = ["orders.daily_sales (last 7d): 1726960", "stores: 11 rows, zone West 43.2%"];
  const card = (over: Record<string, unknown>) => ({
    title: "Card",
    answer: "",
    stats: null,
    tableData: null,
    chartData: null,
    chartType: null,
    chartSeries: null,
    ...over,
  });

  it("scans every card field with an addressable label", () => {
    const findings = validateAnswer(
      result({
        answer: "Two cards as requested.",
        cards: [
          card({ answer: "Sales were ₹9.42L this week.", stats: [{ label: "Pace", value: "88.7%" }] }),
          card({ tableData: [{ Store: "Koramangala", Sales: "₹7.77L" }], answer: "Store view." }),
        ],
      }),
      grounding,
    );
    expect(findings.some((f) => f.startsWith('card 1 answer states "₹9.42L"'))).toBe(true);
    expect(findings.some((f) => f.startsWith('card 1 stat "Pace" states "88.7%"'))).toBe(true);
    expect(findings.some((f) => f.startsWith('card 2 tableData row 1 "Sales" states "₹7.77L"'))).toBe(true);
  });

  it("passes cards whose figures trace to the grounding pool", () => {
    const findings = validateAnswer(
      result({
        answer: "ok",
        cards: [
          card({ answer: "Sales were ₹17.3L this week.", stats: [{ label: "West share", value: "43.2%" }] }),
          card({ tableData: [{ Store: "All", Sales: "₹17.3L" }], answer: "Store view." }),
        ],
      }),
      grounding,
    );
    expect(findings).toEqual([]);
  });

  it("enforces the shared-columns contract per card", () => {
    const findings = validateAnswer(
      result({
        answer: "ok",
        cards: [
          card({ answer: "a", stats: [{ label: "x", value: "n/a" }] }),
          card({ answer: "b", tableData: [{ Store: "A" }, { Shop: "B" }] }),
        ],
      }),
      grounding,
    );
    expect(findings.some((f) => f.startsWith("card 2 tableData rows do not all share"))).toBe(true);
  });
});

describe("derived cells reconcile row-locally (core rule 8, general form — 3-Sep)", () => {
  const gathered = ["sku-bags-02 net_sales 47200 units 69", "sku-candles-11 net_sales 31200 units 71", "online total net_sales 1485711", "sku-bags-02 baseline 40000"];
  const base = { answer: "Two SKUs shown.", answerType: "table" as const, confidence: "high" as const };

  it("unit price, share %, vs-baseline %, and a Total row all reconcile — whatever the column is called", () => {
    const result = {
      ...base,
      tableData: [
        { SKU: "sku-bags-02", "Net Sales": "₹47.2K", Units: 69, "Per piece": "₹684", "Share %": "3.2%", "vs last week": "+18.0%" },
        { SKU: "sku-candles-11", "Net Sales": "₹31.2K", Units: 71, "Per piece": "₹439", "Share %": "2.1%", "vs last week": "—" },
        { SKU: "Total", "Net Sales": "₹78.4K", Units: 140, "Per piece": "₹560", "Share %": "5.3%", "vs last week": "—" },
      ],
    } as unknown as AskResult;
    expect(validateAnswer(result, gathered, gathered)).toEqual([]);
  });

  it("prose may quote a derived figure the validated table carries", () => {
    const result = {
      ...base,
      answer: "sku-bags-02 sold at a unit price of ₹684.",
      tableData: [{ SKU: "sku-bags-02", "Net Sales": "₹47.2K", Units: 69, "Unit price": "₹684" }],
    } as unknown as AskResult;
    expect(validateAnswer(result, gathered, gathered)).toEqual([]);
  });

  it("a figure with no inputs to reconcile against is still flagged", () => {
    const result = { ...base, tableData: [{ SKU: "sku-bags-02", "Net Sales": "₹52.9K", Units: 69, "Per piece": "₹901" }] } as unknown as AskResult;
    const findings = validateAnswer(result, gathered, gathered);
    expect(findings.some((f) => f.includes("₹52.9K"))).toBe(true);
    expect(findings.some((f) => f.includes("₹901"))).toBe(true);
  });
});

describe("CARD NUMBERS grounding (card-scoped asks, 3-Sep)", () => {
  // The block card-numbers.ts appends for a pulse card / board tile in context.
  const cardBlock = [
    'CARD NUMBERS (as rendered for data through 2026-09-02) — card "Sales by store":',
    "table (2 rows) — Store | Sales | vs baseline",
    "  Yelahanka | ₹21.3L | +5.4%",
    "  Indiranagar | ₹4.5k | −2.1%",
    "  Total | ₹39.1L | +1.2%",
    "These are the card's own displayed figures — real, current values.",
  ].join("\n");

  it("a figure quoted straight off the card is grounded when the card is the subject (narrow pool)", () => {
    const r = result({
      answer: "Yelahanka (₹21.3L) is +5.4% against its baseline; Indiranagar sits at ₹4.5k.",
      answerType: "prose",
    });
    const findings = validateAnswer(r, ["DATA SNAPSHOT: nothing relevant", cardBlock], [cardBlock]);
    expect(findings).toEqual([]);
  });

  it("in the broad pool alone the bare total grounds but the percentage and per-entity figure still need this-turn provenance", () => {
    const r = result({ answer: "Sales were ₹39.1L. Yelahanka (₹21.3L) is +5.4% against baseline." });
    const findings = validateAnswer(r, ["DATA SNAPSHOT: nothing relevant", cardBlock], ["GATHERED: none"]);
    // The validator tokenizes the bare "5.4%" (its regex carries no sign).
    expect(findings.some((f) => f.includes('"5.4%"'))).toBe(true);
    expect(findings.some((f) => f.includes('"₹21.3L"'))).toBe(true);
    // The entity-free total is a legitimate context quote — broad pool suffices.
    expect(findings.some((f) => f.includes('"₹39.1L"'))).toBe(false);
  });

  it("reads the cards' lowercase-k rupee shorthand at its real magnitude", () => {
    expect(extractNumbers("₹4.5k")).toEqual([4500]);
    expect(extractNumbers("−₹1.5L")).toEqual([150000]);
  });

  it("an unavailable line carries no figures, so it can never ground anything", () => {
    const line = 'CARD NUMBERS — card "Live": card numbers unavailable: Data Service returned 502 (upstream unavailable)';
    expect(extractNumbers(line)).toEqual([]);
  });
});

/**
 * DERIVED ARITHMETIC (10-Sep).
 *
 * The gate used to flag every figure the model worked out from gathered
 * values — 83 of the 88 findings in the 103-turn run of 10-Sep were that one
 * message, and almost all of them were correct arithmetic. These pin the two
 * halves of the fix: correct derivations are accepted, wrong ones are not.
 */
describe("derived arithmetic over gathered numbers", () => {
  /** A GATHERED REAL DATA block shaped exactly as gatheredDataBlock renders one. */
  const block = (...lines: string[]) => ["GATHERED REAL DATA (computed by the data service for THIS question)", ...lines].join("\n");
  const rows = (tag: string, label: string, key: string, values: [string, number][]) =>
    [`[${tag}] ${label}:`, ...values.map(([name, v]) => `  {"${key}":"${name}","value":${v}}`)].join("\n");

  it("accepts a difference — the route-simple case, ₹1.30Cr = ₹2.21Cr − ₹91.1L", () => {
    const gathered = block("[d0] Net Sales (₹), 2026-08-08: 9112194", "[d1] Net Sales (₹), same day last week, 2026-08-01: 22100000");
    const r = result({ answer: "Yesterday's ₹91.1L is ₹1.30Cr below the 1 Aug Rakhi peak of ₹2.21Cr." });
    expect(validateAnswer(r, [gathered], [gathered])).toEqual([]);
  });

  it("accepts a percentage change", () => {
    const gathered = block("[d0] Net Sales (₹), latest day: 9112194", "[d1] Weekday-Matched Baseline (₹), latest day: 7708159");
    // (9112194 − 7708159) / 7708159 × 100 = 18.216…, stated to one decimal.
    const r = result({ answer: "Net sales ran 18.2% above the weekday-matched baseline." });
    expect(validateAnswer(r, [gathered], [gathered])).toEqual([]);
  });

  it("accepts a share of a total", () => {
    const gathered = block(
      rows("d0", "Frozen Capital (₹) by store, latest day", "store_name", [
        ["Yelahanka", 2196893],
        ["HSR Layout", 1484020],
        ["Banashankari", 1281455],
      ]),
      "[d1] Frozen Capital (₹), latest day: 10178202",
    );
    // 2,196,893 ÷ 10,178,202 × 100 = 21.58…
    const r = result({ answer: "Yelahanka alone holds 21.6% of the network's frozen capital." });
    expect(validateAnswer(r, [gathered], [gathered])).toEqual([]);
  });

  it("accepts a per-unit value — net sales ÷ bills", () => {
    const gathered = block("[d0] Net Sales (₹), latest day: 9112194", "[d1] Bills, latest day: 6144");
    // 9,112,194 ÷ 6,144 = 1,483.1…
    const r = result({ answer: "Average bill value worked out to ₹1,483 across the network." });
    expect(validateAnswer(r, [gathered], [gathered])).toEqual([]);
  });

  it("accepts the sum of the top rows of a series", () => {
    const gathered = block(
      rows("d0", "Dead Stock Value (₹) by sku, latest day", "sku_name", [
        ["Bottle - Vision Flow", 430794],
        ["Mini Soft Toy Pig", 356890],
        ["Bottle Fruit Pop", 351680],
        ["DIY Block Set TV", 311000],
        ["Cushion Flower", 218000],
      ]),
    );
    const r = result({ answer: "The top four SKUs account for ₹14.50L of the store's dead stock." });
    expect(validateAnswer(r, [gathered], [gathered])).toEqual([]);
  });

  it("accepts a figure derived from one entity's own two metrics, gathered as separate calls", () => {
    // Jayanagar's net sales and Jayanagar's baseline arrive in two different
    // result sets; the store name is what joins them.
    const gathered = block(
      rows("d0", "Net Sales (₹) by store, 2026-08-08", "store_name", [
        ["Jayanagar", 803000],
        ["Malleshwaram", 624000],
      ]),
      rows("d1", "Weekday-Matched Baseline (₹) by store, 2026-08-08", "store_name", [
        ["Jayanagar", 606000],
        ["Malleshwaram", 478000],
      ]),
    );
    const r = result({ answer: "Jayanagar beat its weekday baseline by ₹1.97L (₹8.03L against ₹6.06L)." });
    expect(validateAnswer(r, [gathered], [gathered])).toEqual([]);
  });

  it("tolerates ₹ lakh/crore rounding and one-decimal percentage rounding", () => {
    // ₹1.30Cr for a true 1.297Cr; 18.2% for a true 18.17%.
    expect(deriveFigure(13_000_000, displayTolerance("₹1.30Cr", 13_000_000), false, parseGatheredStructure(["[d0] a: 22100000\n[d1] b: 9130000"]))).toBeTruthy();
    expect(deriveFigure(18.2, displayTolerance("18.2%", 18.2), true, parseGatheredStructure(["[d0] a: 11817000\n[d1] b: 10000000"]))).toBeTruthy();
    // The tolerance is half a unit in the last displayed place, with a
    // relative floor (0.1% plain, 0.3% percent) — never isGrounded's flat 2%.
    expect(displayTolerance("₹1.30Cr", 13_000_000)).toBe(50_000);
    expect(displayTolerance("₹91.1L", 9_110_000)).toBe(9_110);
    expect(displayTolerance("18.2%", 18.2)).toBeLessThan(0.06);
  });

  it("still flags arithmetic that is wrong by more than the rounding it claims", () => {
    const gathered = block("[d0] Net Sales (₹), 2026-08-08: 9112194", "[d1] Net Sales (₹), same day last week: 22100000");
    // The true difference is ₹1.2988Cr — ₹1.45Cr is not it, at any rounding.
    const findings = validateAnswer(result({ answer: "Yesterday was ₹1.45Cr below the 1 Aug peak." }), [gathered], [gathered]);
    expect(findings).toHaveLength(1);
    expect(findings[0]).toContain("₹1.45Cr");
  });

  it("still flags a figure that matches nothing and derives from nothing", () => {
    const gathered = block("[d0] Net Sales (₹), 2026-08-08: 9112194");
    const findings = validateAnswer(result({ answer: "Sales were ₹9.42L this week." }), [gathered], [gathered]);
    expect(findings).toHaveLength(1);
    expect(findings[0]).toContain("₹9.42L");
  });

  it("derives only from THIS turn's executed results, never from standing context", () => {
    const broad = ["DATA SNAPSHOT: yesterday ₹91.1L against a weekday baseline of ₹77.1L"];
    // The two inputs are in the broad pool only — a percentage derived from
    // them is exactly the misapplied-standing-figure hole the narrow pool
    // exists to close.
    const findings = validateAnswer(result({ answer: "Koramangala was up 18.2% on its baseline." }), broad, ["GATHERED REAL DATA\n[d0] Bills: 6144"]);
    expect(findings.some((f) => f.includes("18.2%"))).toBe(true);
  });

  it("takes no operand triples — three-term arithmetic stays flagged", () => {
    const s = parseGatheredStructure(["[d0] a: 400000\n[d1] b: 300000\n[d2] c: 200000"]);
    // a − b − c = 100000 needs three operands; a − b = 100000 does not, so
    // use values where only the triple works: 400000 − 300000 − 200000 is
    // negative; take a + b + c = 900000 instead.
    expect(deriveFigure(900_000, displayTolerance("₹9.00L", 900_000), false, s)).toBeNull();
  });

  it("parses scalars, series columns and per-entity groups out of the block", () => {
    const s = parseGatheredStructure([
      block(
        "[d0] Net Sales (₹), latest day: 9112194",
        rows("d1", "Net Sales (₹) by store", "store_name", [
          ["Jayanagar", 803000],
          ["Malleshwaram", 624000],
        ]),
      ),
    ]);
    expect(s.scalars.some((o) => o.v === 9112194)).toBe(true);
    // sum and mean of the one series column.
    expect(s.totals.some((o) => o.v === 1427000)).toBe(true);
    expect(s.totals.some((o) => o.v === 713500)).toBe(true);
  });
});

/**
 * Findings replayed from the recorded 10-Sep run
 * (eval/ask-munim/runs/2026-09-10-winner-B/graph/transcripts/ and
 * eval/ask-munim/runs/2026-09-10-routing/A-pro/transcripts/). Each `gathered`
 * block below is reconstructed from that turn's own recorded workingDetail
 * results, lastMetricCalls and answer figures — the prompt block itself is
 * not stored in the transcripts — so what is pinned is the ARITHMETIC the
 * turn did, which is what the gate was flagging.
 */
describe("recorded findings from the 2026-09-10 eval run", () => {
  const block = (...lines: string[]) => ["GATHERED REAL DATA (computed by the data service for THIS question)", ...lines].join("\n");
  const rows = (tag: string, label: string, key: string, values: [string, number][]) =>
    [`[${tag}] ${label}:`, ...values.map(([name, v]) => `  {"${key}":"${name}","value":${v}}`)].join("\n");
  const accepted = (answer: string, gathered: string) => validateAnswer(result({ answer }), [gathered], [gathered]);

  it('route-simple turn 0: `answer states "₹1.30Cr"` — 2.21Cr − 91.1L', () => {
    // lastMetricCalls: net_sales {lastNDays:1} and {lastNDays:1, offsetDays:7}.
    const gathered = block("[d0] Net Sales (₹), 2026-08-08: 9112194", "[d1] Net Sales (₹), same day last week, 2026-08-01: 22100000");
    expect(accepted("Yesterday's ₹91.1L sits ₹1.30Cr below 1 Aug's ₹2.21Cr Rakhi peak.", gathered)).toEqual([]);
  });

  it('alert-02 turn 1: `answer states "₹1.97L"` — Jayanagar 8.03L − its 6.06L baseline', () => {
    const gathered = block(
      rows("d0", "Net Sales (₹) by store, 2026-08-08", "store_name", [
        ["Jayanagar", 803000],
        ["Malleshwaram", 624000],
        ["HSR Layout", 580000],
        ["Yelahanka", 320000],
      ]),
      rows("d1", "Weekday-Matched Baseline (₹) by store, 2026-08-08", "store_name", [
        ["Jayanagar", 606000],
        ["Malleshwaram", 478000],
        ["HSR Layout", 459000],
        ["Yelahanka", 304000],
      ]),
    );
    expect(accepted("Jayanagar posted the largest bounce, ₹1.97L above its weekday baseline.", gathered)).toEqual([]);
  });

  it('pulse-05 turn 1: `answer states "₹14.50L"` — the top four dead-stock SKUs', () => {
    const gathered = block(
      rows("d0", "Dead Stock Value (₹) by sku, latest day", "sku_name", [
        ["Bottle - Vision Flow (350 ML)", 430794],
        ["Mini Soft Toy Pig", 356890],
        ["Bottle Fruit Pop", 351680],
        ["DIY Block Set TV", 311000],
        ["Cushion Flower", 218000],
        ["EDP Perfume - Snow Drop", 133000],
      ]),
    );
    expect(accepted("Together the top 4 SKUs account for ₹14.50L of Yelahanka's dead stock.", gathered)).toEqual([]);
  });

  it('v4par-01 turn 1: `answer states "86.0%"` and `"₹18.9L"` — a top-3 sum and its share', () => {
    const gathered = block(
      rows("d0", "Frozen Capital (₹) by category, latest day", "category", [
        ["Drinkware", 782000],
        ["Plushies & Soft Toys", 618000],
        ["DIY & Craft Kits", 490000],
        ["Home Decor", 153000],
        ["Candles & Fragrance", 147000],
        ["Greeting Cards", 5800],
      ]),
    );
    expect(accepted("The top three categories carry ₹18.9L, 86.0% of Yelahanka's frozen stock.", gathered)).toEqual([]);
  });

  it('root-01 turn 1: `answer states "₹3.68L"` — the top three categories against the store total', () => {
    const gathered = block(
      rows("d0", "Category Sales (₹) by category, latest day", "category", [
        ["Home Decor", 132000],
        ["Candles & Fragrance", 124000],
        ["Bags & Totes", 112000],
        ["Drinkware", 98000],
        ["Plushies & Soft Toys", 91000],
      ]),
      "[d1] Net Sales (₹), latest day: 735256",
    );
    expect(accepted("The top three categories made ₹3.68L, 50.0% of Whitefield's ₹7.35L.", gathered)).toEqual([]);
  });

  it('route-simple turn 0: `answer states "18.2%"` STAYS flagged — it came from the snapshot, not from this turn', () => {
    // The turn gathered 91.1L and 2.21Cr; 18.2% was the snapshot's
    // weekday-baseline headline, and against what this turn actually ran the
    // change is −58.8%. Reusing it is the fabrication the gate is for.
    const gathered = block("[d0] Net Sales (₹), 2026-08-08: 9112194", "[d1] Net Sales (₹), same day last week, 2026-08-01: 22100000");
    const findings = accepted("Net sales were ₹91.1L, 18.2% above the weekday-matched baseline.", gathered);
    expect(findings).toHaveLength(1);
    expect(findings[0]).toContain("18.2%");
  });
});

describe("one displayed-precision tolerance (14-Sep; the flat 2% / 5% before this let wrong figures through)", () => {
  const block = (...lines: string[]) => ["GATHERED REAL DATA (computed by the data service for THIS question)", ...lines].join("\n");
  const accepted = (answer: string, gathered: string) => validateAnswer(result({ answer }), [gathered], [gathered]);

  it("week-01 (gap-fixes run): a series mean 0.4% off no longer grounds — 33,048 for a true 33,173", () => {
    const g = block("[d0] Net Sales (₹) by week, s2: 2026-07-18: 30120; 2026-07-25: 31890; 2026-08-01: 37509", "[d1] Weekly mean (₹): 33173");
    expect(accepted("Koramangala averaged ₹33,048 a week.", g)).toHaveLength(1);
    expect(accepted("Koramangala averaged ₹33,173 a week.", g)).toEqual([]);
  });

  it("week-02 (gap-fixes run): +123% no longer passes as 'some pair is within 5%' — the real change was +205%", () => {
    // No pair here is within half a point of 123% (bills rose 86%, sales 205%).
    const g = block("[d0] Net Sales (₹), last week: 6100000", "[d1] Net Sales (₹), the week before: 2000000", "[d2] Bills, last week: 4470", "[d3] Bills, the week before: 2400");
    expect(accepted("Sales rose +123% week on week.", g)).toHaveLength(1);
    expect(accepted("Sales rose +205% week on week.", g)).toEqual([]);
  });

  it("cal-02 (gap-fixes run): a dropped digit in the crore conversion is caught — ₹1.78Cr for 178,445,233", () => {
    const g = block("[d0] Net Sales (₹) (July 2026): 178445233 (= ₹17.84Cr)");
    expect(accepted("July net sales were ₹1.78Cr.", g)).toHaveLength(1);
    expect(accepted("July net sales were ₹17.84Cr.", g)).toEqual([]);
  });

  it("display rounding still passes: ₹1.2L for 118,000, ₹17.3L for 17,26,960, 18% for 18.17%", () => {
    const g = block("[d0] Net Sales (₹), yesterday: 118000", "[d1] Net Sales (₹), last 7 days: 1726960", "[d2] Net Sales (₹), baseline: 1461500");
    expect(accepted("Yesterday brought ₹1.2L, the week ₹17.3L, 18% above baseline.", g)).toEqual([]);
  });
});

describe("group sums over a dimensioned result (15-Sep, week-01 probe)", () => {
  const rows = [
    ["2026-06-27", "Koramangala", 6100000], ["2026-07-04", "Koramangala", 6300000], ["2026-07-11", "Koramangala", 5900000], ["2026-07-18", "Koramangala", 6000000],
    ["2026-07-25", "Koramangala", 7200000], ["2026-08-01", "Koramangala", 12600000], ["2026-08-08", "Koramangala", 7842025], ["2026-06-20", "Koramangala", 5858000],
    ["2026-06-27", "Web", 5000000], ["2026-07-04", "Web", 5100000], ["2026-07-11", "Web", 4900000], ["2026-07-18", "Web", 5200000],
    ["2026-07-25", "Web", 6100000], ["2026-08-01", "Web", 11000000], ["2026-08-08", "Web", 7300000], ["2026-06-20", "Web", 6000000],
  ];
  const gathered = [
    "GATHERED REAL DATA (computed by the data service for THIS question)",
    "[d0] Net Sales (₹) by week × store, last 56 days:",
    ...rows.map(([w, st, v]) => `  ${JSON.stringify({ week: w, store_id: st, value: v })}`),
  ].join("\n");
  const structure = parseGatheredStructure([gathered]);

  it("a store's total across its 8 weeks is derivable (sum of every cell naming that store)", () => {
    // Koramangala: 57,800,025 → "₹5.78Cr"
    expect(deriveFigure(57_800_000, displayTolerance("₹5.78Cr", 57_800_000), false, structure)).toMatch(/sum of d0\.value for Koramangala/);
  });

  it("one week's total across stores is derivable too", () => {
    // week of 1 Aug: 12.6M + 11.0M = 23,600,000 → "₹2.36Cr"
    expect(deriveFigure(23_600_000, displayTolerance("₹2.36Cr", 23_600_000), false, structure)).toMatch(/sum of d0\.value for 2026-08-01/);
  });

  it("a wrong store total still fails", () => {
    expect(deriveFigure(56_100_000, displayTolerance("₹5.61Cr", 56_100_000), false, structure)).toBeNull();
  });

  it("end to end: the 8-week total column passes, a wrong cell in it does not", () => {
    const table = [
      { Store: "Koramangala", "8-Wk Total": "₹5.78Cr", "Latest Week": "₹78.4L" },
      { Store: "Web", "8-Wk Total": "₹5.06Cr", "Latest Week": "₹73.0L" },
    ];
    expect(validateAnswer(result({ answer: "Koramangala led with ₹5.78Cr over 8 weeks.", tableData: table, answerType: "table" }), [gathered], [gathered])).toEqual([]);
    const bad = [
      { Store: "Koramangala", "8-Wk Total": "₹5.78Cr", "Latest Week": "₹78.4L" },
      { Store: "Web", "8-Wk Total": "₹5.26Cr", "Latest Week": "₹73.0L" },
    ];
    const findings = validateAnswer(result({ answer: "", tableData: bad, answerType: "table" }), [gathered], [gathered]);
    expect(findings).toHaveLength(1);
    expect(findings[0]).toContain("₹5.26Cr");
  });

  it("a one-row table cannot ground its own cell through the column's aggregate", () => {
    const lone = [{ Store: "Web", "8-Wk Total": "₹5.26Cr", "Latest Week": "₹73.0L" }];
    expect(validateAnswer(result({ answer: "", tableData: lone, answerType: "table" }), [gathered], [gathered])).toHaveLength(1);
  });
});

// ── Threeway 15-Sep: a percentage between two of the answer's traced figures ──

describe("a percentage between two traced figures the answer shows (threeway week-02, 15-Sep)", () => {
  const weeks: [string, number][] = [
    ["2026-06-20", 52192], ["2026-06-27", 31469], ["2026-07-04", 19972], ["2026-07-11", 21075],
    ["2026-07-18", 18990], ["2026-07-25", 25955], ["2026-08-01", 59079], ["2026-08-08", 36650],
  ];
  const gathered = [
    "GATHERED REAL DATA (computed by the data service for THIS question)",
    "[d0] Bills by week, last 56 days:",
    ...weeks.map(([w, v]) => `  ${JSON.stringify({ week: w, value: v })}`),
  ].join("\n");
  /** The table all three architectures drafted, before the residual strip cleared rows 3, 5 and 8. */
  const drafted = (wow: string[]) => weeks.map(([w, v], i) => ({ Week: w, Bills: v, "WoW %": wow[i]! }));
  const shipped = ["-", "-39.7%", "-36.5%", "+5.5%", "-9.9%", "+36.7%", "+127.6%", "-38.0%"];

  it("every week-on-week %, falls included, traces — W, A and H all lost -36.5%, -9.9% and -38.0%", () => {
    const r = result({ answer: "Bills fell 38.0% in the latest week to 36,650.", tableData: drafted(shipped), answerType: "table" });
    expect(validateAnswer(r, [gathered], [gathered])).toEqual([]);
  });

  it("a wrong week-on-week % is still flagged", () => {
    // Not -31.5%: that one derives by coincidence as the first two weeks'
    // share of the 8-week total (deriveFigure's prefix rule, which predates
    // this fix) — the same kind of accident that let -39.7% pass before it.
    const wrong = [...shipped];
    wrong[2] = "-44.4%";
    const findings = validateAnswer(result({ answer: "", tableData: drafted(wrong), answerType: "table" }), [gathered], [gathered]);
    expect(findings).toHaveLength(1);
    expect(findings[0]).toContain('tableData row 3 "WoW %" states "44.4%"');
  });

  it("the adjacent-row change reads the table's own traced cells, not a this-turn pair search", () => {
    // The weekly figures trace only through the broad pool here.
    const r = result({ answer: "", tableData: drafted(shipped), answerType: "table" });
    expect(validateAnswer(r, [gathered], ["[d0] Stores: 11"])).toEqual([]);
    const wrong = [...shipped];
    wrong[4] = "-12.9%";
    expect(validateAnswer(result({ answer: "", tableData: drafted(wrong), answerType: "table" }), [gathered], ["[d0] Stores: 11"])).toHaveLength(1);
  });

  describe("in prose, within one sentence", () => {
    const broad = "Average Bill Value (₹): prior window ₹1422.6; this window ₹1371.4";
    const narrow = "[d0] Bills: 6144";
    it("'from ₹1,423 to ₹1,371 (-3.6%)' reconciles at the displayed precision", () => {
      expect(validateAnswer(result({ answer: "Average Bill Value declined slightly from ₹1,423 to ₹1,371 (-3.6%)." }), [broad, narrow], [narrow])).toEqual([]);
    });
    it("a wrong percentage between them is flagged", () => {
      expect(validateAnswer(result({ answer: "Average Bill Value declined slightly from ₹1,423 to ₹1,371 (-5.1%)." }), [broad, narrow], [narrow])).toHaveLength(1);
    });
    it("both operands must trace: an invented 'from' figure grounds nothing", () => {
      const findings = validateAnswer(result({ answer: "Average Bill Value declined from ₹1,480 to ₹1,371 (-7.4%)." }), [broad, narrow], [narrow]);
      expect(findings).toHaveLength(2);
    });
    it("a percentage in another sentence does not borrow them", () => {
      expect(validateAnswer(result({ answer: "Average Bill Value went from ₹1,423 to ₹1,371. It fell 3.6%." }), [broad, narrow], [narrow])).toHaveLength(1);
    });
  });
});

// ── The answer contract (15-Sep) ─────────────────────────────────────────────

describe("validateAnswer — the answer contract", () => {
  const gathered = [
    "GATHERED REAL DATA",
    "[d0] Net Sales (₹), Koramangala, last 7 days: 1726960",
    "[d1] Net Sales (₹), Koramangala, same 7 days a week earlier: 1502400",
  ].join("\n");

  const contracted = (answer: string, items: string[], coverage: AnswerContractCoverage[]): AskResult =>
    result({ answer, contract: { items, coverage } });

  const check = (r: AskResult, texts: string[] = [gathered]) => validateAnswer(r, texts, texts);

  it("is inert when the plan carried no contract — an older plan, a tile refresh", () => {
    // The whole mechanism is opt-in per plan: same answer in, same findings out.
    const plain = check(result({ answer: "Sales were ₹17.3L." }));
    const empty = check(contracted("Sales were ₹17.3L.", [], []));
    expect(empty).toEqual(plain);
    expect(empty).toEqual([]);
  });

  it("does not flag a contract item that has no coverage entry — that rule is advisory", () => {
    // A missing self-report says nothing about whether the answer is wrong, and
    // a revision pass could only add the report itself. Logged, never a finding.
    expect(
      check(contracted("Koramangala took ₹17.3L over the last 7 days.", ["net sales, Koramangala, last 7 days", "the week before"], [])),
    ).toEqual([]);
  });

  it("flags a not_available item the answer never mentions to the reader", () => {
    const findings = check(
      contracted("Koramangala took ₹17.3L over the last 7 days.", ["net sales, Koramangala, last 7 days", "the footfall behind it"], [
        { item: "net sales, Koramangala, last 7 days", status: "covered", evidence: "d0" },
        { item: "the footfall behind it", status: "not_available", reason: "footfall is not captured" },
      ]),
    );
    expect(findings).toHaveLength(1);
    expect(findings[0]).toContain("[contract:unacknowledged]");
    expect(findings[0]).toContain("the footfall behind it");
  });

  it("accepts a not_available item the answer DOES tell the reader about", () => {
    expect(
      check(
        contracted(
          "Koramangala took ₹17.3L over the last 7 days. Footfall is not recorded, so I could not relate that to visits.",
          ["net sales, Koramangala, last 7 days", "the footfall behind it"],
          [
            { item: "net sales, Koramangala, last 7 days", status: "covered", evidence: "d0" },
            { item: "the footfall behind it", status: "not_available", reason: "footfall is not captured" },
          ],
        ),
      ),
    ).toEqual([]);
  });

  it("does not let ONE acknowledgment discharge an unrelated second missing item", () => {
    const findings = check(
      contracted("Koramangala took ₹17.3L. Footfall is not recorded for stores.", ["the footfall behind it", "the margin on those sales"], [
        { item: "the footfall behind it", status: "not_available", reason: "not captured" },
        { item: "the margin on those sales", status: "not_available", reason: "no cost column" },
      ]),
    );
    expect(findings).toHaveLength(1);
    expect(findings[0]).toContain("the margin on those sales");
  });

  it("reads an acknowledgment out of supportingData and a card's prose too", () => {
    const r = result({
      answer: "Koramangala took ₹17.3L over the last 7 days.",
      supportingData: "Footfall is not captured anywhere in the POS feed.",
      contract: { items: ["the footfall behind it"], coverage: [{ item: "the footfall behind it", status: "not_available" }] },
    });
    expect(check(r)).toEqual([]);
  });

  it("flags an item claimed covered by an evidence id this turn never gathered", () => {
    const findings = check(
      contracted("Koramangala took ₹17.3L over the last 7 days.", ["net sales, Koramangala, last 7 days"], [
        { item: "net sales, Koramangala, last 7 days", status: "covered", evidence: "d7" },
      ]),
    );
    expect(findings).toHaveLength(1);
    expect(findings[0]).toContain("[contract:evidence]");
    expect(findings[0]).toContain("d7");
  });

  it("accepts a real evidence id, with or without brackets, and the agent's eN ids", () => {
    const agentGathered = "[e0] Net Sales (₹), Koramangala, last 7 days: 1726960";
    const cases: [string, string][] = [["d0", gathered], ["[d1]", gathered], ["e0", agentGathered]];
    for (const [evidence, text] of cases) {
      const findings = check(
        contracted("Koramangala took ₹17.3L.", ["net sales, Koramangala, last 7 days"], [
          { item: "net sales, Koramangala, last 7 days", status: "covered", evidence },
        ]),
        [text],
      );
      expect(findings, `evidence ${evidence}`).toEqual([]);
    }
  });

  it("flags an item covered by a FIGURE that is in no gathered result", () => {
    const findings = check(
      contracted("Koramangala took ₹17.3L over the last 7 days.", ["net sales, Koramangala, last 7 days"], [
        { item: "net sales, Koramangala, last 7 days", status: "covered", evidence: "₹94.20L" },
      ]),
    );
    expect(findings).toHaveLength(1);
    expect(findings[0]).toContain("[contract:evidence]");
  });

  it("accepts a figure that IS a gathered number, and stays quiet when no evidence was cited at all", () => {
    expect(
      check(
        contracted("Koramangala took ₹17.3L.", ["net sales, Koramangala, last 7 days"], [
          { item: "net sales, Koramangala, last 7 days", status: "covered", evidence: "₹17.3L" },
        ]),
      ),
    ).toEqual([]);
    expect(
      check(
        contracted("Koramangala took ₹17.3L.", ["net sales, Koramangala, last 7 days"], [
          { item: "net sales, Koramangala, last 7 days", status: "covered" },
        ]),
      ),
    ).toEqual([]);
  });

  it("matches coverage to items case- and whitespace-insensitively", () => {
    const findings = check(
      contracted("Koramangala took ₹17.3L.", ["Net Sales, Koramangala, last 7 days"], [
        { item: "  net sales, koramangala, last 7 days ", status: "covered", evidence: "d9" },
      ]),
    );
    // The entry was matched at all (so it got checked) — and its id is bogus.
    expect(findings).toHaveLength(1);
    expect(findings[0]).toContain("[contract:evidence]");
  });
});

describe("normalizeAnswerCoverage", () => {
  it("drops malformed entries, defaults the status, and folds the agent's `note` into `reason`", () => {
    expect(
      normalizeAnswerCoverage([
        { item: "  a  ", status: "covered", evidence: " d0 " },
        { item: "b", status: "not_available", note: "not captured" },
        { item: "c", status: "nonsense" },
        { item: "" },
        "not an object",
        null,
      ]),
    ).toEqual([
      { item: "a", status: "covered", evidence: "d0" },
      { item: "b", status: "not_available", reason: "not captured" },
      { item: "c", status: "covered" },
    ]);
  });

  it("returns [] for anything that is not an array", () => {
    expect(normalizeAnswerCoverage(undefined)).toEqual([]);
    expect(normalizeAnswerCoverage({ item: "a" })).toEqual([]);
    expect(normalizeAnswerCoverage("d0")).toEqual([]);
  });
});

// ───────────────────────────────────────────────────────────────────────────
// C6 (15-Sep) — internal-consistency checks. Each block tests the pure
// function directly (trigger + every documented skip) and then once through
// validateAnswer, so the wiring is pinned too.
// ───────────────────────────────────────────────────────────────────────────

describe("checkTotalRow — a Total row that is not the total of the rows shown", () => {
  const storeTable = (total: string) => [
    { Store: "Koramangala", "Net Sales": "₹30.0L" },
    { Store: "Indiranagar", "Net Sales": "₹25.0L" },
    { Store: "Jayanagar", "Net Sales": "₹20.0L" },
    { Store: "Total", "Net Sales": total },
  ];

  it("fires when the stated total is not the sum of the rows", () => {
    const findings = checkTotalRow(storeTable("₹92.0L"), "tableData");
    expect(findings).toHaveLength(1);
    expect(findings[0]).toContain('column "Net Sales"');
    expect(findings[0]).toContain("7,500,000");
    expect(findings[0]).toContain("9,200,000");
  });

  it("passes when the total is right", () => {
    expect(checkTotalRow(storeTable("₹75.0L"), "tableData")).toEqual([]);
  });

  it("allows each row's own display rounding to accumulate into the total", () => {
    // 12.34 + 12.34 + 12.34 = 37.02, printed as 12.3 ×3 = 36.9 against ₹37.0L.
    const rows = [
      { Store: "A", Sales: "₹12.3L" },
      { Store: "B", Sales: "₹12.3L" },
      { Store: "C", Sales: "₹12.3L" },
      { Store: "Total", Sales: "₹37.0L" },
    ];
    expect(checkTotalRow(rows, "tableData")).toEqual([]);
  });

  it("skips percentage, average and other non-additive columns", () => {
    const rows = [
      { Store: "A", "Share %": "40.0%", "Avg Bill": "₹1,200", "Unique Customers": "500" },
      { Store: "B", "Share %": "35.0%", "Avg Bill": "₹1,100", "Unique Customers": "400" },
      { Store: "C", "Share %": "25.0%", "Avg Bill": "₹1,000", "Unique Customers": "300" },
      { Store: "Total", "Share %": "100.0%", "Avg Bill": "₹1,150", "Unique Customers": "900" },
    ];
    expect(checkTotalRow(rows, "tableData")).toEqual([]);
  });

  it("skips a top-N table — an Others row, or fewer rows than the gathered group count", () => {
    const withOthers = [
      { SKU: "A", Sales: "₹30.0L" },
      { SKU: "B", Sales: "₹25.0L" },
      { SKU: "Others", Sales: "₹20.0L" },
      { SKU: "Total", Sales: "₹99.0L" },
    ];
    expect(checkTotalRow(withOthers, "tableData")).toEqual([]);
    // Same numbers, no Others row, but the gathered result had 40 SKUs.
    const topN = [
      { SKU: "A", Sales: "₹30.0L" },
      { SKU: "B", Sales: "₹25.0L" },
      { SKU: "C", Sales: "₹20.0L" },
      { SKU: "Total", Sales: "₹99.0L" },
    ];
    expect(checkTotalRow(topN, "tableData", [40])).toEqual([]);
    expect(checkTotalRow(topN, "tableData", [3])).toHaveLength(1);
  });

  it("does not treat a metric named 'Total Discount' as a summary row", () => {
    const rows = [
      { Metric: "Net Sales", Value: "₹75.0L" },
      { Metric: "Gross Sales", Value: "₹82.0L" },
      { Metric: "Total Discount", Value: "₹7.0L" },
    ];
    expect(checkTotalRow(rows, "tableData")).toEqual([]);
  });

  it("skips a column where any body cell does not parse", () => {
    const rows = [
      { Store: "A", Sales: "₹30.0L" },
      { Store: "B", Sales: "n/a" },
      { Store: "C", Sales: "₹20.0L" },
      { Store: "Total", Sales: "₹99.0L" },
    ];
    expect(checkTotalRow(rows, "tableData")).toEqual([]);
  });

  it("needs at least two body rows", () => {
    expect(checkTotalRow([{ Store: "A", Sales: "₹30.0L" }, { Store: "Total", Sales: "₹99.0L" }], "tableData")).toEqual([]);
  });

  it("reaches the finding through validateAnswer", () => {
    const gathered = [
      "[d1] Net Sales by store",
      '{"store_name": "Koramangala", "net_sales": 3000000}',
      '{"store_name": "Indiranagar", "net_sales": 2500000}',
      '{"store_name": "Jayanagar", "net_sales": 2000000}',
    ].join("\n");
    const findings = validateAnswer(
      result({ answer: "", tableData: storeTable("₹92.0L"), answerType: "table" }),
      [gathered],
      [gathered],
    );
    expect(findings.some((f) => f.includes('column "Net Sales"') && f.includes("rows shown sum to"))).toBe(true);
  });
});

describe("checkShareColumn — shares that should add to 100 and do not", () => {
  const shares = (a: string, b: string, c: string, total: string | null) => {
    const rows: Record<string, unknown>[] = [
      { Store: "Koramangala", "Share of Sales": a },
      { Store: "Indiranagar", "Share of Sales": b },
      { Store: "Jayanagar", "Share of Sales": c },
    ];
    if (total !== null) rows.push({ Store: "Total", "Share of Sales": total });
    return rows;
  };

  it("fires when an exhaustive table's shares do not sum to 100", () => {
    const findings = checkShareColumn(shares("40.0%", "35.0%", "18.0%", "100.0%"), "tableData");
    expect(findings).toHaveLength(1);
    expect(findings[0]).toContain("93.0%");
    expect(findings[0]).toContain("not 100%");
  });

  it("passes shares that sum to 100, and forgives rounding", () => {
    expect(checkShareColumn(shares("40.0%", "35.0%", "25.0%", "100.0%"), "tableData")).toEqual([]);
    expect(checkShareColumn(shares("33.3%", "33.3%", "33.3%", "100.0%"), "tableData")).toEqual([]);
  });

  it("stands down when the summary row's own share cell is not ~100 — a per-row share of something else", () => {
    // "Discount % of Gross" per store: real, legitimate, and never adds to 100.
    const rows = [
      { Store: "A", "Discount % of Gross": "8.0%" },
      { Store: "B", "Discount % of Gross": "9.0%" },
      { Store: "C", "Discount % of Gross": "7.0%" },
      { Store: "Total", "Discount % of Gross": "8.1%" },
    ];
    expect(checkShareColumn(rows, "tableData")).toEqual([]);
  });

  it("without a summary row it needs the gathered group count to match, and a plausible sum", () => {
    expect(checkShareColumn(shares("40.0%", "35.0%", "18.0%", null), "tableData")).toEqual([]);
    expect(checkShareColumn(shares("40.0%", "35.0%", "18.0%", null), "tableData", [3])).toHaveLength(1);
    // Nowhere near 100 — not a share of the whole, whatever the header says.
    expect(checkShareColumn(shares("8.0%", "9.0%", "7.0%", null), "tableData", [3])).toEqual([]);
  });

  it("never fires on a top-N table", () => {
    const rows = [
      { SKU: "A", "Share of Sales": "40.0%" },
      { SKU: "B", "Share of Sales": "35.0%" },
      { SKU: "Others", "Share of Sales": "18.0%" },
      { SKU: "Total", "Share of Sales": "100.0%" },
    ];
    expect(checkShareColumn(rows, "tableData")).toEqual([]);
  });

  it("ignores columns whose header is not a share", () => {
    const rows = [
      { Store: "A", "Net Sales": "30.0" },
      { Store: "B", "Net Sales": "35.0" },
      { Store: "Total", "Net Sales": "100.0" },
    ];
    expect(checkShareColumn(rows, "tableData")).toEqual([]);
  });
});

describe("findRatioColumns / checkAverageOfAverages — the average of averages", () => {
  // Three stores; ABV = net_sales ÷ bills. Unweighted mean 1,600; weighted
  // (Σnet ÷ Σbills) = 6,000,000 ÷ 4,000 = 1,500.
  const rows = [
    { net_sales: 1_000_000, bills: 500, abv: 2000 },
    { net_sales: 2_000_000, bills: 1500, abv: 1333.3333333333333 },
    { net_sales: 3_000_000, bills: 2000, abv: 1500 },
  ];

  it("proves the ratio column row by row and reports both figures", () => {
    const found = findRatioColumns(rows);
    expect(found).toHaveLength(1);
    expect(found[0]!.ratioCol).toBe("abv");
    expect(found[0]!.numCol).toBe("net_sales");
    expect(found[0]!.denCol).toBe("bills");
    expect(found[0]!.unweighted).toBeCloseTo(1611.11, 1);
    expect(found[0]!.weighted).toBeCloseTo(1500, 5);
  });

  it("finds nothing when no column is a row-by-row quotient of two others", () => {
    expect(
      findRatioColumns([
        { net_sales: 1, bills: 2, abv: 7 },
        { net_sales: 3, bills: 4, abv: 9 },
        { net_sales: 5, bills: 6, abv: 11 },
      ]),
    ).toEqual([]);
  });

  it("does not read the reciprocal triple as a ratio — bills = net ÷ abv is arithmetic, not an average", () => {
    // Every triple below is row-exact; only the one NAMED like a ratio counts,
    // or "the average store took 1,333 bills" gets rewritten against nonsense.
    expect(findRatioColumns(rows).map((r) => r.ratioCol)).toEqual(["abv"]);
    expect(checkAverageOfAverages("Stores averaged 1,333 bills each.", "answer", findRatioColumns(rows))).toEqual([]);
  });

  it("fires on an average claim that equals the unweighted mean", () => {
    const ratios = findRatioColumns(rows);
    const findings = checkAverageOfAverages("The average bill value across the network was ₹1,611.", "answer", ratios);
    expect(findings).toHaveLength(1);
    expect(findings[0]).toContain("1,500");
    expect(findings[0]).toContain("weighted");
  });

  it("does not fire on the weighted figure, nor without an average claim", () => {
    const ratios = findRatioColumns(rows);
    expect(checkAverageOfAverages("The average bill value was ₹1,500.", "answer", ratios)).toEqual([]);
    expect(checkAverageOfAverages("Koramangala billed ₹1,611 on its best day.", "answer", ratios)).toEqual([]);
  });

  it("says nothing when the weighted and unweighted figures agree", () => {
    const even = [
      { net: 1000, bills: 10, abv: 100 },
      { net: 2000, bills: 20, abv: 100 },
      { net: 3000, bills: 30, abv: 100 },
    ];
    expect(checkAverageOfAverages("The average bill was ₹100.", "answer", findRatioColumns(even))).toEqual([]);
  });

  it("reaches the finding through validateAnswer from the answer's own table", () => {
    const table = [
      { Store: "A", "Net Sales": "1000000", Bills: "500", ABV: "2000" },
      { Store: "B", "Net Sales": "2000000", Bills: "1500", ABV: "1333" },
      { Store: "C", "Net Sales": "3000000", Bills: "2000", ABV: "1500" },
    ];
    const gathered = [
      "[d1] Net sales and bills by store",
      '{"store_name": "A", "net_sales": 1000000, "bills": 500, "abv": 2000}',
      '{"store_name": "B", "net_sales": 2000000, "bills": 1500, "abv": 1333.3333}',
      '{"store_name": "C", "net_sales": 3000000, "bills": 2000, "abv": 1500}',
    ].join("\n");
    const findings = validateAnswer(
      result({ answer: "The typical bill value across the three stores is ₹1,611.", tableData: table, answerType: "table" }),
      [gathered],
      [gathered],
    );
    expect(findings.some((f) => f.includes("plain mean of the per-row"))).toBe(true);
  });
});

describe("checkEntityAttribution — a figure hung on a store the turn never measured", () => {
  const storeList = [
    "  Koramangala (store_id: s2; South, 1400 sqft, 5 staff)",
    "  Indiranagar (store_id: s4; East, 1200 sqft, 4 staff)",
  ].join("\n");
  const gathered = ["[d1] Net Sales (₹), last 7 days: 2130000"].join("\n");
  const base = {
    roster: parseStoreRoster([storeList]),
    narrowText: gathered.toLowerCase(),
    cardText: "",
    coverage: { all: false, ids: new Set<string>() },
    alreadyFlagged: new Set<string>(),
    gatheredNames: new Set<string>(),
  };

  it("parses the store roster out of the STORES block", () => {
    expect(parseStoreRoster([storeList]).get("indiranagar")).toBe("s4");
  });

  it("fires on a real store name the plan never grouped or filtered on", () => {
    const findings = checkEntityAttribution("Indiranagar (₹21.3L) led the week.", "answer", base);
    expect(findings).toHaveLength(1);
    expect(findings[0]).toContain("Indiranagar");
    expect(findings[0]).toContain("₹21.3L");
  });

  it("stands down when a call grouped by store", () => {
    expect(
      checkEntityAttribution("Indiranagar (₹21.3L) led the week.", "answer", {
        ...base,
        coverage: { all: true, ids: new Set() },
      }),
    ).toEqual([]);
  });

  it("stands down when a call filtered to that store, and fires for a different one", () => {
    const filtered = { ...base, coverage: { all: false, ids: new Set(["s4"]) } };
    expect(checkEntityAttribution("Indiranagar (₹21.3L) led the week.", "answer", filtered)).toEqual([]);
    expect(checkEntityAttribution("Koramangala (₹21.3L) led the week.", "answer", filtered)).toHaveLength(1);
  });

  it("stands down when the turn's own evidence, the gathered rows or the context card name the store", () => {
    expect(
      checkEntityAttribution("Indiranagar (₹21.3L) led.", "answer", { ...base, narrowText: "indiranagar: 2130000" }),
    ).toEqual([]);
    expect(
      checkEntityAttribution("Indiranagar (₹21.3L) led.", "answer", { ...base, gatheredNames: new Set(["indiranagar"]) }),
    ).toEqual([]);
    expect(
      checkEntityAttribution("Indiranagar (₹21.3L) led.", "answer", { ...base, cardText: "indiranagar ₹21.3l" }),
    ).toEqual([]);
  });

  it("does not double-report a figure the grounding check already flagged", () => {
    expect(
      checkEntityAttribution("Indiranagar (₹21.3L) led.", "answer", { ...base, alreadyFlagged: new Set(["₹21.3L"]) }),
    ).toEqual([]);
  });

  it("ignores a capitalised word that is not a store", () => {
    expect(checkEntityAttribution("Diwali Week (₹21.3L) led.", "answer", base)).toEqual([]);
  });

  it("reaches the finding through validateAnswer, and needs the context to do it", () => {
    const answer = result({ answer: "Indiranagar (₹21.3L) led the week." });
    const texts = [storeList, gathered];
    expect(validateAnswer(answer, texts, [gathered]).some((f) => f.includes("no metric call this turn grouped"))).toBe(false);
    const withCtx = validateAnswer(answer, texts, [gathered], undefined, {
      calls: [{ table: "v4_trading_day", metric: "net_sales" } as never],
    });
    expect(withCtx.some((f) => f.includes("no metric call this turn grouped"))).toBe(true);
  });
});

describe("guard 3 — checkMeasureNotes: a raw fallback on a different scale must say so", () => {
  const evidence = [
    "GATHERED REAL DATA (computed by the data service for THIS question)",
    '[d0] Page Load p75 by Period (ms) by period:',
    '  {"period":"last_7d_avg","value":1695}',
    '[d1] raw:AVG(fact_web_event.page_load_ms) by week:',
    "  MEASURE NOTE: computed as AVG(page_load_ms) from raw rows; the dictionary metric mobile_page_load_percentile (Page Load Percentile (ms)) is QUANTILE(page_load_ms), p75 by default, so the two are not on the same scale",
    '  {"week":"2026-07-25","value":1360.03}',
    '  {"week":"2026-08-01","value":1361.17}',
    "[d2] raw:AVG(fact_web_event.had_error): 0.0241",
    "  MEASURE NOTE: computed as AVG(had_error) from raw rows; the dictionary metric mobile_error_session_rate is sessions with at least one had_error=1 event / sessions × 100, so the two are not on the same scale",
  ].join("\n");

  it("quoting a noted series without a disclosure is a stamped finding naming the result and the note", () => {
    const f = checkMeasureNotes(evidence, ["Page load was 1,695 ms (p75); weekly it held near 1,360 ms."]);
    expect(f).toHaveLength(1);
    expect(f[0]).toMatch(/^\[measure:scale\] the answer states figures from "raw:AVG\(fact_web_event\.page_load_ms\) by week"/);
    expect(f[0]).toContain("mobile_page_load_percentile");
  });

  it("a noted scalar quoted as a percentage (0.0241 → 2.41%) counts as quoted", () => {
    expect(checkMeasureNotes(evidence, ["The event error rate was 2.41%."])).toHaveLength(1);
  });

  it("any disclosure sentence the user reads clears it — prose or a table cell", () => {
    expect(checkMeasureNotes(evidence, ["Weekly it held near 1,360 ms — an average, which is not comparable with the p75."])).toEqual([]);
    expect(checkMeasureNotes(evidence, ["Weekly it held near 1,360 ms.", "Avg of events (different scale from p75)"])).toEqual([]);
  });

  it("inert without a MEASURE NOTE, and when only the dictionary figures are quoted", () => {
    expect(checkMeasureNotes(evidence.replace(/  MEASURE NOTE: .*\n?/g, ""), ["Weekly it held near 1,360 ms."])).toEqual([]);
    expect(checkMeasureNotes(evidence, ["Page load was 1,695 ms (p75)."])).toEqual([]);
  });
});
