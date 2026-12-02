/**
 * stripResidualFabrications — the residual-findings ship-gate (2026-08-29).
 * Reproduces the two eval failures that motivated it: board-no-baseline
 * (an unbacked "8%" target shipped in prose) and ins-03 (invented category
 * figures in answer + supportingData surviving the revision pass).
 */
import { describe, it, expect } from "vitest";
import { completeRankedList, finalizeStep, namesListRow, stripResidualFabrications } from "./pipeline-steps.js";
import type { AskResult } from "./ask-service.js";
import type { MetricResult } from "./metric-tool.js";
import type { PlannerResult } from "./planner.js";
import { storeNameById } from "./stores.js";

const finding = (label: string, token: string): string =>
  `${label} states "${token}" which does not trace to any gathered metric result or snapshot figure — replace it with a real gathered number, or say the figure isn't available (never estimate silently)`;

const base = (over: Partial<AskResult>): AskResult =>
  ({ answer: "", confidence: "medium", followUps: [], ...over }) as unknown as AskResult;

describe("stripResidualFabrications", () => {
  it("drops the sentence carrying an unbacked figure from the answer (board-no-baseline case)", () => {
    const r = base({
      answer:
        "Frozen capital across the network stands at ₹19.80Cr. The network target is ≤8% of stock value, so this needs attention. Yelahanka holds the largest share.",
    });
    const stripped = stripResidualFabrications(r, [finding("answer", "8%")]);
    expect(r.answer).not.toContain("8%");
    expect(r.answer).toContain("₹19.80Cr");
    expect(r.answer).toContain("Yelahanka");
    expect(stripped).toHaveLength(1);
  });

  it("never ships a placeholder: a one-sentence answer is rebuilt without the claim", () => {
    const r = base({ answer: "The network target is ≤8% of stock value." });
    stripResidualFabrications(r, [finding("answer", "8%")]);
    expect(r.answer).not.toContain("8%");
    expect(r.answer).not.toContain("figure not available");
    expect(r.answer).toMatch(/couldn't be traced to the data gathered/);
  });

  it("threeway A ce-23: a one-sentence supportingData whose claim is unbacked goes — no placeholder reaches the user", () => {
    const r = base({
      answer: "JP Nagar showed the strongest relative performance, beating its weekday baseline by +61.9% (₹42.9L vs ₹26.5L baseline).",
      supportingData: "Network sales exceeded the total weekday baseline of ₹3.56Cr by +50.2% over the last 7 days.",
    });
    const stripped = stripResidualFabrications(r, [finding("supportingData", "₹3.56Cr")]);
    expect(r.supportingData).toBeNull();
    expect(r.answer).toContain("JP Nagar showed the strongest relative performance");
    expect(stripped).toEqual(['supportingData: removed unbacked "₹3.56Cr"']);
  });

  it("threeway H ce-15: the unbacked daily average leaves the answer and the note, nothing spliced in", () => {
    const r = base({
      answer:
        "Over the last 7 days, Koramangala achieved ₹78.42L in net sales. Average daily sales stood at ₹11.20L. " +
        "You can review Koramangala's category breakdown or check performance against weekday baselines next.",
      supportingData: "Average daily sales stood at ₹11.20L vs the flat planning baseline of ₹1.78L/day",
    });
    stripResidualFabrications(r, [finding("answer", "₹11.20L"), finding("supportingData", "₹11.20L")]);
    expect(r.answer).toBe(
      "Over the last 7 days, Koramangala achieved ₹78.42L in net sales. You can review Koramangala's category breakdown or check performance against weekday baselines next.",
    );
    expect(r.supportingData).toBeNull();
  });

  it("a one-sentence field keeps its sentence when the figure sits in a parenthetical", () => {
    const r = base({ answer: "Koramangala (₹11.20L) led the network this week." });
    stripResidualFabrications(r, [finding("answer", "₹11.20L")]);
    expect(r.answer).toBe("Koramangala led the network this week.");
  });

  it("an answer emptied of its only claim reads the table instead", () => {
    const r = base({ answer: "Koramangala averaged ₹11.20L a day.", tableData: [{ Store: "Koramangala", "Net Sales": "₹78.42L" }] });
    stripResidualFabrications(r, [finding("answer", "₹11.20L")]);
    expect(r.answer).toMatch(/^The table below carries the answer/);
    expect(r.answer).not.toContain("₹11.20L");
  });

  it("strips supportingData too (ins-03 case)", () => {
    const r = base({
      answer: "Yelahanka leads this week.",
      supportingData: "Ahead of HSR Layout (₹12.9L). Store count is 11.",
    });
    const stripped = stripResidualFabrications(r, [finding("supportingData", "₹12.9L")]);
    expect(r.supportingData).not.toContain("₹12.9L");
    expect(r.supportingData).toContain("Store count is 11.");
    expect(stripped).toHaveLength(1);
  });

  it("clears a flagged tableData cell without breaking the row shape", () => {
    const r = base({
      answer: "ok",
      tableData: [
        { Store: "Yelahanka", Sales: "₹21.3L" },
        { Store: "HSR", Sales: "₹9.9L" },
      ],
    });
    stripResidualFabrications(r, [finding('tableData row 1 "Sales"', "₹21.3L")]);
    expect(r.tableData![0]!["Sales"]).toBe("—");
    expect(Object.keys(r.tableData![0]!)).toEqual(Object.keys(r.tableData![1]!));
  });

  it("ignores format-contract findings and tokens no longer present", () => {
    const r = base({ answer: "Sales were ₹17.3L." });
    const stripped = stripResidualFabrications(r, [
      "tableData rows do not all share the same columns — every row must have the identical key set",
      finding("answer", "₹9.9L"),
    ]);
    expect(r.answer).toBe("Sales were ₹17.3L.");
    expect(stripped).toHaveLength(0);
  });
});

describe("isGrounded percent-fraction equivalence (via validateAnswer)", async () => {
  const { validateAnswer } = await import("./answer-validator.js");
  const result = (over: Record<string, unknown>) =>
    ({ answer: "", confidence: "medium", followUps: [], ...over }) as never;
  it("grounds a percent against its raw fraction (rca-02 sell-through case)", () => {
    const narrow = ["drop_sellthrough.sell_through_by_drop: 0.4882798413270826"];
    expect(validateAnswer(result({ answer: "Sell-through is 48.8% at day 9." }), narrow, narrow)).toEqual([]);
  });
  it("still flags a percent with no fraction behind it", () => {
    const narrow = ["drop_sellthrough.sell_through_by_drop: 0.4882798413270826"];
    expect(validateAnswer(result({ answer: "Sell-through is 61.2%." }), narrow, narrow)).toHaveLength(1);
  });
});

describe("declared semantic-layer rules ground the validator (via reviewStep)", async () => {
  const { reviewStep } = await import("./pipeline-steps.js");
  const result = (over: Record<string, unknown>) =>
    ({ answer: "", confidence: "medium", followUps: [], ...over }) as never;
  it("accepts a declared baseline threshold cited in prose (board-no-baseline case)", () => {
    const findings = reviewStep(
      result({ answer: "Frozen capital is high against the network target of 8% of stock value." }),
      { dataSnapshot: "", storeList: "", gathered: [] },
    );
    expect(findings.filter((f) => f.includes("8%"))).toEqual([]);
  });
  it("threeway W alert-01: a figure the user stated grounds — the ₹70L threshold is not an invented claim", () => {
    const answer = "Frozen capital stands at ₹1.02Cr, already above your ₹70L threshold.";
    const ctx = { dataSnapshot: "Frozen capital (network): ₹1.02Cr", storeList: "", gathered: [] };
    expect(reviewStep(result({ answer }), ctx).some((f) => f.includes("₹70L"))).toBe(true);
    const withQuestion = reviewStep(result({ answer }), { ...ctx, question: "Set up an alert for when frozen cash crosses ₹70L." });
    expect(withQuestion.filter((f) => f.includes("₹70L"))).toEqual([]);
  });
  it("a percentage the user stated still needs this turn's evidence", () => {
    const findings = reviewStep(result({ answer: "Sales fell 20% last week." }), {
      dataSnapshot: "",
      storeList: "",
      gathered: [],
      question: "Why did sales fall 20% last week?",
    });
    expect(findings.some((f) => f.includes("20%"))).toBe(true);
  });
  it("still flags a percentage that is neither computed nor declared", () => {
    const findings = reviewStep(
      result({ answer: "Frozen capital is 37.4% above target." }),
      { dataSnapshot: "", storeList: "", gathered: [] },
    );
    expect(findings.some((f) => f.includes("37.4%"))).toBe(true);
  });
});

describe("stripResidualFabrications — multi-card sets", () => {
  const cards = () => [
    {
      title: "Network vs Target",
      answer: "MTD sales stand at ₹9.70Cr. The pace target is 88.7%, so this needs watching.",
      stats: [{ label: "MTD Pace", value: "88.7%" }],
      tableData: null,
      chartData: null,
      chartType: null,
      chartSeries: null,
    },
    {
      title: "Store View",
      answer: "Koramangala leads.",
      stats: null,
      tableData: [
        { Store: "Koramangala", Sales: "₹1.42Cr" },
        { Store: "HSR", Sales: "₹9.9L" },
      ],
      chartData: null,
      chartType: null,
      chartSeries: null,
    },
  ];

  it("drops the flagged sentence from a card's answer, keeping its real figures", () => {
    const r = base({ answer: "ok", cards: cards() });
    const stripped = stripResidualFabrications(r, [finding("card 1 answer", "88.7%")]);
    expect(r.cards![0]!.answer).not.toContain("88.7%");
    expect(r.cards![0]!.answer).toContain("₹9.70Cr");
    expect(stripped).toHaveLength(1);
  });

  it("clears a flagged card stat and a flagged card table cell without breaking shape", () => {
    const r = base({ answer: "ok", cards: cards() });
    stripResidualFabrications(r, [
      finding('card 1 stat "MTD Pace"', "88.7%"),
      finding('card 2 tableData row 2 "Sales"', "₹9.9L"),
    ]);
    expect(r.cards![0]!.stats![0]!.value).toBe("—");
    expect(r.cards![1]!.tableData![1]!["Sales"]).toBe("—");
    expect(r.cards![1]!.tableData![0]!["Sales"]).toBe("₹1.42Cr");
    expect(Object.keys(r.cards![1]!.tableData![1]!)).toEqual(Object.keys(r.cards![1]!.tableData![0]!));
  });

  it("ignores a card finding whose card index does not exist", () => {
    const r = base({ answer: "ok", cards: cards() });
    const stripped = stripResidualFabrications(r, [finding("card 5 answer", "88.7%")]);
    expect(stripped).toEqual([]);
    expect(r.cards![0]!.answer).toContain("88.7%");
  });
});

/**
 * completeRankedList — a counted list is named in full (28-Sep-2026). The
 * prose in these cases is what the answer model wrote on the ranked-list run
 * (eval/ask-munim/runs/2026-09-28-ranked-list): five rows from the executor,
 * all five in the chart, two in the prose.
 */
describe("completeRankedList", () => {
  const skuRows = [
    { sku_id: "sku-bottles-tumblers-01", value: 2169, _name: "Bearista Cup (Bear cup)" },
    { sku_id: "sku-candles-11", value: 3996, _name: "EDP Perfume - Our Beloved Summer" },
    { sku_id: "sku-cards-02", value: 3136, _name: "Cross hearts - Greeting card" },
    { sku_id: "sku-plush-08", value: 2454, _name: "Mini Soft toy - Polar Bear" },
    { sku_id: "sku-stationery-08", value: 2789, _name: "Pen Set Bow Bunny" },
  ];
  const breakdown = (series: Record<string, unknown>[], dimension: string, label: string): MetricResult =>
    ({ status: "ok", label, series, call: { table: "t", dimension: [dimension], dateRange: { lastNDays: 7 } } }) as unknown as MetricResult;
  const top5Skus = (): MetricResult[] => [breakdown(skuRows, "sku_id", "raw:SUM(sales_sku_day.units) over the 5 sku_id with the highest SUM(units) by sku_id (last 7d)")];
  const skuChart = [...skuRows].sort((a, z) => z.value - a.value).map((r) => ({ label: r._name, value: r.value }));
  const question = "Which 5 SKUs sold the most units in the last 7 days?";
  const twoNamed =
    "Over the last 7 days, EDP Perfume - Our Beloved Summer was the highest-volume SKU across the network with 3,996 units sold. Cross hearts - Greeting card followed in second with 3,136 units. These figures were calculated by summing daily unit sales per SKU from sales_sku_day. Check stock levels for these top movers across all stores to prevent unexpected stockouts.";

  it("ctl-02: names the three rows the prose left out, in rank order, after the sentences that name the others", () => {
    const r = base({ answer: twoNamed, answerType: "chart", chartData: skuChart });
    const notes = completeRankedList(r, question, top5Skus());
    expect(notes).toEqual(["answer: the prose named 2 of the top 5 — added Pen Set Bow Bunny; Mini Soft toy - Polar Bear; Bearista Cup (Bear cup)"]);
    expect(r.answer).toContain(
      "followed in second with 3,136 units. The rest of the top 5: Pen Set Bow Bunny, Mini Soft toy - Polar Bear and Bearista Cup (Bear cup) — figures in the chart below. These figures were calculated",
    );
    // every sentence the model wrote is still there, whole, and the advice is still the close
    for (const s of twoNamed.split(/(?<=[.!?])\s+/)) expect(r.answer).toContain(s);
    expect(r.answer.endsWith("to prevent unexpected stockouts.")).toBe(true);
    // the code writes names, never a figure
    expect(r.answer).not.toMatch(/2,789|2,454|2,169|2789|2454|2169/);
  });

  it("leaves a prose that names all five alone, shortened names included", () => {
    const full =
      "EDP Perfume - Our Beloved Summer led with 3,996 units, followed by Cross hearts - Greeting card (3,136 units). Pen Set Bow Bunny (2,789 units), Mini Soft toy - Polar Bear (2,454 units), and Bearista Cup (2,169 units) completed the top five.";
    const r = base({ answer: full, answerType: "chart", chartData: skuChart });
    expect(completeRankedList(r, question, top5Skus())).toEqual([]);
    expect(r.answer).toBe(full);
  });

  it("a prose that names none gets the whole list first", () => {
    const r = base({ answer: "Together, the top 5 SKUs generated 14,544 units.", answerType: "table", tableData: skuChart.map((p) => ({ SKU: p.label, "Units Sold": p.value })) });
    completeRankedList(r, question, top5Skus());
    expect(r.answer).toBe(
      "The top 5: EDP Perfume - Our Beloved Summer, Cross hearts - Greeting card, Pen Set Bow Bunny, Mini Soft toy - Polar Bear and Bearista Cup (Bear cup) — figures in the table below. Together, the top 5 SKUs generated 14,544 units.",
    );
  });

  it("rank-04: ten rows are not listed in prose — the prose is pointed at the table, once", () => {
    const names = ["Fridge Magent CP", "Bottle - Loop Charm (400ml)", "Cushion- 90's TV show (Chibi)", "EDP Perfume - Our Beloved Summer", "Fur Bag - Unicorn",
      "DIY Pixel Hello Kitty", "Astro Supercute Bags", "Fridge Magnet - Friends", "Bearista Cup (Bear cup)", "Bottle Graphic"];
    const rows = names.map((n, i) => ({ sku_id: `sku-${i}`, value: 1_800_000 - i * 70_000, _name: n }));
    // a plain breakdown: every SKU came back, the ten are the ten largest
    const all = [...Array.from({ length: 30 }, (_, i) => ({ sku_id: `sku-x${i}`, value: 1000 + i, _name: `Other item ${i}` })), ...rows];
    const gathered = [breakdown(all, "sku_id", "sales_sku_day.sku_net_sales by sku_id (last 7d)")];
    const asked = "Top 10 SKUs by net sales over the last 7 days.";
    const prose =
      "Over the last 7 days, Fridge Magent CP was the top-selling SKU generating ₹17.8L in net sales, followed closely by Bottle - Loop Charm (400ml) at ₹17.3L and Cushion- 90's TV show (Chibi) at ₹15.6L. The top 10 SKUs span home decor, bottles, plush, and candles. Ensure stock levels for these top movers are well maintained across high-traffic stores.";
    const r = base({ answer: prose, answerType: "table", tableData: rows.map((x) => ({ SKU: x._name, "Net Sales": x.value })) });
    expect(completeRankedList(r, asked, gathered)).toEqual(["answer: the prose named 3 of the top 10 and did not point at the table — pointer added"]);
    expect(r.answer).toContain("at ₹15.6L. The table below lists all 10. The top 10 SKUs span");
    expect(completeRankedList(r, asked, gathered)).toEqual([]);
  });

  it("rank-01: an answer that ranked the physical stores only, and shows them, is left alone", () => {
    const stores: [string, string, number][] = [["s1", "Jayanagar", 4199995], ["s2", "Koramangala", 7842025], ["s3", "Indiranagar", 6410575],
      ["s5", "Whitefield", 4403020], ["s7", "JP Nagar", 4285988], ["s8", "Sadashivanagar", 4457524]];
    for (const [id, name] of stores) storeNameById.set(id, name);
    const series = [...stores.map(([store_id, , value]) => ({ store_id, value })), { store_id: "web", value: 7002505 }];
    const prose = "Koramangala generated the highest net sales among physical stores at ₹78.4L, followed by Indiranagar at ₹64.1L.";
    const r = base({ answer: prose, answerType: "table", tableData: ["Koramangala", "Indiranagar", "Sadashivanagar", "Whitefield", "JP Nagar"].map((s) => ({ Store: s, "Net Sales": "₹1L" })) });
    // the executor's five include the web channel; the answer's table does not, so the list is not the code's to complete
    expect(completeRankedList(r, "Top 5 stores by net sales over the last 7 days.", [breakdown(series, "store_id", "v4_trading_day.net_sales by store_id (last 7d)")])).toEqual([]);
    expect(r.answer).toBe(prose);
  });

  it("bottom N reads the smallest rows", () => {
    const stores: [string, string, number][] = [["s10", "Yelahanka", 19], ["s9", "Banashankari", 26], ["s4", "HSR Layout", 31], ["s6", "Malleshwaram", 34], ["s2", "Koramangala", 78]];
    for (const [id, name] of stores) storeNameById.set(id, name);
    const r = base({ answer: "Yelahanka sold the least at ₹19.4L.", answerType: "table", tableData: stores.map(([, Store]) => ({ Store })) });
    completeRankedList(r, "What are the bottom 3 stores by net sales?", [breakdown(stores.map(([store_id, , value]) => ({ store_id, value })), "store_id", "net sales by store")]);
    expect(r.answer).toBe("Yelahanka sold the least at ₹19.4L. The rest of the bottom 3: Banashankari and HSR Layout — figures in the table below.");
  });

  it("advice that mentions a product is not the list: the names go before it", () => {
    const prose =
      "EDP Perfume - Our Beloved Summer led the network with 3,996 units sold, followed by Cross hearts - Greeting card at 3,136 units. Together, the top 5 SKUs generated 14,544 units. Check store-level stock depth for EDP Perfume and Cross hearts ahead of the weekend.";
    const r = base({ answer: prose, answerType: "chart", chartData: skuChart });
    completeRankedList(r, question, top5Skus());
    expect(r.answer).toContain("at 3,136 units. The rest of the top 5: Pen Set Bow Bunny, Mini Soft toy - Polar Bear and Bearista Cup (Bear cup) — figures in the chart below. Together, the top 5 SKUs");
    expect(r.answer.endsWith("ahead of the weekend.")).toBe(true);
  });

  it("never writes a raw id: rows with no name leave the prose alone", () => {
    storeNameById.delete("s10");
    const series = [{ store_id: "s10", value: 19 }, { store_id: "s9", value: 26 }, { store_id: "s4", value: 31 }];
    storeNameById.set("s9", "Banashankari");
    storeNameById.set("s4", "HSR Layout");
    const prose = "Yelahanka sold the least at ₹19.4L.";
    const r = base({ answer: prose, answerType: "table", tableData: [{ Store: "Yelahanka", "Store ID": "s10" }, { Store: "Banashankari", "Store ID": "s9" }, { Store: "HSR Layout", "Store ID": "s4" }] });
    expect(completeRankedList(r, "What are the bottom 3 stores by net sales?", [breakdown(series, "store_id", "net sales by store")])).toEqual([]);
    expect(r.answer).toBe(prose);
    const unnamed = skuRows.map(({ sku_id, value }) => ({ sku_id, value }));
    const r2 = base({ answer: twoNamed, answerType: "chart", chartData: skuChart });
    expect(completeRankedList(r2, question, [breakdown(unnamed, "sku_id", "units by sku")])).toEqual([]);
  });

  it("does nothing when the question counts no list, the prose already points at the chart, or two breakdowns compete", () => {
    const chart = { answerType: "chart" as const, chartData: skuChart };
    expect(completeRankedList(base({ answer: twoNamed, ...chart }), "Which SKUs sold the most units in the last 7 days?", top5Skus())).toEqual([]);
    expect(completeRankedList(base({ answer: `${twoNamed} The chart below shows all five.`, ...chart }), question, top5Skus())).toEqual([]);
    // no table or chart under the prose: there is nothing to point at, and nothing that confirms the list
    expect(completeRankedList(base({ answer: twoNamed }), question, top5Skus())).toEqual([]);
    // this week and last week by SKU, more rows than asked: the ranking is the answer's own derivation
    const more = [...skuRows, { sku_id: "sku-x", value: 10, _name: "Tote" }];
    const two = [breakdown(more, "sku_id", "this week"), breakdown(more, "sku_id", "last week")];
    expect(completeRankedList(base({ answer: twoNamed, ...chart }), question, two)).toEqual([]);
  });

  it("finalizeStep runs it on a plain question and logs what it added; a board or pulse card is left alone", () => {
    const draft = (): AskResult =>
      base({
        answer: twoNamed, sourceFunction: "units", grain: "sku", supportingData: null, answerType: "chart", chartType: "hbar", tableData: null, chartData: skuChart.map((p) => ({ ...p })),
        working: { metricName: "units", dateRange: "Last 7 days", filters: "none", joinPath: "n/a" },
        spec: { name: "Top 5 SKUs by units", shortDescription: "", grain: "sku", scheduleDescription: "", triggerRule: "", fireCondition: "", cadence: "daily", vizType: "bar", metrics: [] },
      });
    const planOf = (intent: PlannerResult["intent"]): PlannerResult =>
      ({ intent, tables: ["sales_sku_day"], metrics: [], metricCalls: top5Skus().map((r) => r.call), invalidRefs: [], closestMetrics: [], subQuestions: [], matchedRegistryId: null, matchReason: "", contract: [] }) as unknown as PlannerResult;

    const asked = finalizeStep(draft(), question, planOf("question"), top5Skus(), null);
    expect(asked.answer).toContain("The rest of the top 5: Pen Set Bow Bunny, Mini Soft toy - Polar Bear and Bearista Cup (Bear cup) — figures in the chart below.");
    expect(asked.iterations?.stripped).toEqual(["answer: the prose named 2 of the top 5 — added Pen Set Bow Bunny; Mini Soft toy - Polar Bear; Bearista Cup (Bear cup)"]);

    const card = finalizeStep(draft(), question, planOf("pulse"), top5Skus(), null);
    expect(card.answer).toBe(twoNamed);
    expect(card.iterations).toBeUndefined();
  });

  it("namesListRow reads a shortened name, and not a category word", () => {
    const labels = skuRows.map((r) => r._name);
    const named = (text: string) => labels.filter((l) => namesListRow(text, l, labels.filter((x) => x !== l)));
    expect(named("EDP Perfume led; Cross hearts card second; Mini Soft toy Bear; Bearista Cup")).toHaveLength(4);
    expect(named("The top 5 items represent strong demand across fragrance, greeting cards, stationery, plush toys, and drinkware.")).toEqual([]);
  });
});
