/**
 * Phase 3 on the second board — the Product Catalogue digest is pure over
 * the seven snapshots the board reads; every figure in it is pre-formatted
 * through the house formatters so the model copies rather than re-formats,
 * and the board's own flagged items ride along so they are never restated.
 * The prompt is one set of rules under a per-board framing paragraph.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

// holisticScan loads the Gemini client lazily (inside the call); the mock
// covers that dynamic import too, so the absent-case tests below drive the
// model's reply directly.
vi.mock("@workspace/integrations-gemini-ai", () => ({ ai: { models: { generateContent: vi.fn() } } }));

import { ai } from "@workspace/integrations-gemini-ai";
import { DIGEST_MAX_CATEGORIES, HOLISTIC_MAX_ITEMS, INVENTORY_HOLISTIC, groundedImpact, rupeesOf, PRODUCT_HOLISTIC, holisticScan, productCatalogueDigestFrom, systemPromptFor, validateHolistic } from "./holistic-scan.js";

const mGen = vi.mocked(ai.models.generateContent);

const PAYLOADS = {
  catalog: {
    latest: "2026-08-08",
    isWeekend: true,
    targets: { pctSoldWeekday: 30, pctSoldWeekend: 35, skusTo80: 60, newSkuShare: [8, 12] },
    statBand: {
      sales: { value: 9_112_194, vs: 7.9695, retail: 7_950_451, web: 1_161_743 },
      pctSold: { value: 98.23, active: 111, ranged: 113 },
      skusTo80: { value: 63 },
      newSkuShare: { value: 0, newestAgeDays: 62 },
    },
    pulse: { all: { aggregates: [{ label: "7-day average", sales: 53_507_282, expected: 47_903_439, vs: 11.698, active: 113, ranged: 113, n80: 63 }] } },
  },
  winnersLosers: {
    rows: [
      { name: "Bearista Cup", cat: "Drinkware", quad: "Winner", s30: 4_396_322, contrib: 2.0377, split: "86 / 14", price: 629, vel: { yday: -12.13, d7: -35.34, d30: 9.69 } },
      { name: "Soft Toy - Mini Coconut", cat: "Plushies & Soft Toys", quad: "Steady", s30: 2_283_676, contrib: 1.0585, split: "90 / 10", price: 399, vel: { yday: 2, d7: -4, d30: -11.24 } },
      { name: "Winter Candle 220g", cat: "Candles & Fragrance", quad: "Exit?", s30: 800_000, contrib: 0.4, split: "70 / 30", price: 899, vel: { yday: -20, d7: -30, d30: -40 } },
    ],
  },
  topSellers: {
    panes: {
      "d30|all": {
        rows: [{ rank: 1, name: "EDP Perfume - Our Beloved Summer", cat: "Candles & Fragrance", unitsYest: 482, u7: 3996, u30: 16945, webShare: 15.05, price: 459 }],
        average: { u30: 3222.9, webShare: 13.16, price: 955.02 },
      },
    },
  },
  skuMaturity: {
    panes: { all: { whole: { label: "Whole catalogue", n: 120, nMeas: 25, d5: 100, d15: 100, d30: 100, till: 96.67, web: 12.84, price: 923 }, cohorts: [{ label: "07 Jun 2026", n: 1, nMeas: 1, d5: 100, d15: 100, d30: 100, till: 100, web: 6.99, price: 439, read: "in line with the catalogue's usual curve", milestoneKey: "d5", gap: 0 }] } },
    worstCohort: null,
  },
  attributes: {
    dims: {
      value: [
        {
          code: "__category__",
          rows: [{ value: "Candles & Fragrance", shareYest: 16.26, share7: 16.74, share30: 16.98, units30: 67_859, sales30: 36_639_073, index: 121.25, topSkus: [{ name: "Cushion- 90's TV show (Chibi)", sharePct: 17.06 }, { name: "EDP Perfume - Our Beloved Summer", sharePct: 15.9 }, { name: "third", sharePct: 9 }] }],
        },
      ],
    },
  },
  demandCalendar: {
    nearestSignal: { name: "Independence Day", daysOut: 7, windowDays: 9, fwdTotal: 72_440_258, vsRecent: -20.32, up: 3.23, worked: "Greeting Cards +15%, Bags & Totes +12%", signal: "steady, no special buy" },
    ahead: [{ name: "Independence Day", daysOut: 7, peak: "2026-08-15", lastComparable: "independence '25", whatWorked: "Greeting Cards +15%, Bags & Totes +12%", signal: "steady, no special buy", drill: { cats: [{ name: "Greeting Cards", uplift: 15.16 }, { name: "Bags & Totes", uplift: 11.97 }, { name: "Home Decor", uplift: 9.54 }, { name: "DIY", uplift: 8.8 }] } }],
    behind: [{ name: "Friendship Day", window: "23 Jul → 03 Aug", headline: "+183% uplift vs baseline; Drinkware led at +240%", status: "closed" }],
  },
  exceptions: { items: [{ type: "decliningSku" as const, name: "Soft Toy - Mini Coconut", skuId: "sku-plush-15", outside: false, s30: 2_283_676 }] },
};

describe("productCatalogueDigestFrom", () => {
  const digest = productCatalogueDigestFrom(PAYLOADS);

  it("pre-formats every figure through the house formatters and keeps the digest small", () => {
    expect(digest["statBand"]).toMatchObject({
      salesYesterday: "₹91.1L",
      vsExpectedPct: "+8.0%",
      pctOfRangeSold: "98.2%",
      pctOfRangeSoldTarget: "35% (weekend)",
      activeOfRanged: "111 of 113",
      skusTo80PctOfSales: 63,
      skusTo80Target: 60,
      newSkuSharePct: "0.0%",
      newSkuShareTargetBand: "8–12%",
    });
    expect(digest["windows"]).toEqual([{ label: "7-day average", sales: "₹5.35Cr", expected: "₹4.79Cr", vsExpectedPct: "+11.7%", activeOfRanged: "113 of 113", skusTo80PctOfSales: 63 }]);
    expect(JSON.stringify(digest).length).toBeLessThan(8_000);
  });

  it("a brand with null targets gets no % of range sold target, never \"0%\"", () => {
    const noTargets = productCatalogueDigestFrom({
      ...PAYLOADS,
      catalog: { ...PAYLOADS.catalog, targets: { pctSoldWeekday: null, pctSoldWeekend: null, skusTo80: null, newSkuShare: null } },
    } as unknown as typeof PAYLOADS);
    expect((noTargets["statBand"] as Record<string, unknown>)["pctOfRangeSoldTarget"]).toBeNull();
  });

  it("reads the quadrants, the winners, the band-breakers and the largest genuine decliners from winners-losers", () => {
    expect(digest["quadrants"]).toEqual({ Winner: 1, Steady: 1, "Exit?": 1 });
    expect((digest["winners"] as unknown[])[0]).toMatchObject({ name: "Bearista Cup", sales30d: "₹44.0L", networkContributionPct: "2.0%", velocity30dVsPrior30: "+9.7%", velocity7dVsPrior7: "−35.3%" });
    expect((digest["outsideForecastBand"] as { name: string }[]).map((r) => r.name)).toEqual(["Winter Candle 220g"]);
    // Ranked by sales × |30-day decline|: the candle (8 L × 40 %) outranks the soft toy (22.8 L × 11 %).
    expect((digest["largestDecliners30d"] as { name: string }[]).map((r) => r.name)).toEqual(["Winter Candle 220g", "Soft Toy - Mini Coconut"]);
  });

  it("reads category share against its 30-day index, the top sellers against the catalogue average, maturity and the calendar", () => {
    expect((digest["categories"] as unknown[])[0]).toEqual({
      category: "Candles & Fragrance",
      sales30d: "₹3.66Cr",
      salesShare30dPct: "17.0%",
      salesShare7dPct: "16.7%",
      salesShareYesterdayPct: "16.3%",
      indexVs30d: "121",
      topSkus: ["Cushion- 90's TV show (Chibi) (17% of the category)", "EDP Perfume - Our Beloved Summer (16% of the category)"],
    });
    expect(digest["topSellers30d"]).toMatchObject({ rows: [{ rank: 1, units30d: "16,945", webSharePct: "15.1%", price: "₹459" }], catalogueAverage: { units30d: "3,222.9", webSharePct: "13.2%", price: "₹955" } });
    expect(digest["maturity"]).toMatchObject({ wholeCatalogue: { skus: 120, soldToDatePct: "97%" }, recentCohorts: [{ milestone: "d5", gapVsCatalogueAtMilestone: "0%" }] });
    expect(digest["demandCalendar"]).toMatchObject({
      nearest: { name: "Independence Day", expectedOverWindow: "₹7.24Cr", vsRecentDaysPct: "−20.3%", lastYearUpliftVsBaselinePct: "+3.2%" },
      ahead: [{ name: "Independence Day", categoryUpliftLastYear: ["Greeting Cards +15%", "Bags & Totes +12%", "Home Decor +10%"] }],
      behind: [{ name: "Friendship Day", status: "closed" }],
    });
  });

  it("carries the board's own flagged items so the model never restates one", () => {
    expect(digest["alreadyFlaggedItems"]).toEqual([{ type: "decliningSku", name: "Soft Toy - Mini Coconut", outsideBand: false, sales30d: "₹22.8L" }]);
  });

  it("survives a missing snapshot — the section is null, the rest still reads", () => {
    const partial = productCatalogueDigestFrom({ ...PAYLOADS, catalog: null, demandCalendar: null });
    expect(partial["statBand"]).toBeNull();
    expect(partial["windows"]).toEqual([]);
    expect(partial["demandCalendar"]).toBeNull();
    expect(partial["quadrants"]).toEqual({ Winner: 1, Steady: 1, "Exit?": 1 });
  });
});

describe("productCatalogueDigestFrom — an online-only brand without trusted stock (PilotStore, 4-Oct-2026)", () => {
  const online = productCatalogueDigestFrom(PAYLOADS, { noStores: true, stockReliable: false });
  const text = JSON.stringify(online);

  it("carries no channel split and no network wording: every sale is online", () => {
    for (const key of ["\"retail\"", "\"web\"", "retailWebSplit", "webSharePct", "networkContributionPct"]) expect(text).not.toContain(key);
    expect((online["winners"] as unknown[])[0]).toMatchObject({ name: "Bearista Cup", shareOfSales30dPct: "2.0%" });
  });

  it("drops the category index — sales share ÷ stock share is 0 without stock counts", () => {
    const first = (online["categories"] as Record<string, unknown>[])[0];
    expect(first).not.toHaveProperty("indexVs30d");
    expect(first).toMatchObject({ category: "Candles & Fragrance", salesShare30dPct: "17.0%" });
  });

  it("keeps the largest categories only, so a 180-category Shopify catalogue stays a digest", () => {
    const row = (i: number) => ({ value: `Cat ${i}`, sales30: i * 1_000, share30: 1, share7: 1, shareYest: 1, index: 100, topSkus: [] });
    const many = productCatalogueDigestFrom({ ...PAYLOADS, attributes: { dims: { value: [{ code: "__category__", rows: Array.from({ length: 180 }, (_, i) => row(i)) }] } } });
    const cats = many["categories"] as { category: string }[];
    expect(cats).toHaveLength(DIGEST_MAX_CATEGORIES);
    expect(cats[0]!.category).toBe("Cat 179");
  });

  it("frames the prompt for an online store when asked, and keeps the retail framing otherwise", () => {
    const prompt = systemPromptFor(PRODUCT_HOLISTIC, true);
    expect(prompt.startsWith("You read the product catalogue board of an online-only store")).toBe(true);
    expect(prompt).not.toContain("sells almost only in one channel");
    expect(systemPromptFor(PRODUCT_HOLISTIC)).toBe(systemPromptFor(PRODUCT_HOLISTIC, false));
    // A board with no online framing keeps its own.
    expect(systemPromptFor(INVENTORY_HOLISTIC, true)).toBe(systemPromptFor(INVENTORY_HOLISTIC));
  });
});

describe("holistic prompt per board", () => {
  it("shares one rule set under a board-specific framing paragraph", () => {
    const inv = systemPromptFor(INVENTORY_HOLISTIC);
    const prod = systemPromptFor(PRODUCT_HOLISTIC);
    expect(inv.startsWith("You read a retail inventory board")).toBe(true);
    expect(prod.startsWith("You read a retail product catalogue board")).toBe(true);
    const rulesOf = (s: string) => s.slice(s.indexOf("Rules, all mandatory:"));
    expect(rulesOf(inv)).toBe(rulesOf(prod));
    for (const p of [inv, prod]) {
      expect(p).toContain("never restate one of them");
      expect(p).toContain("NEVER name a cause");
    }
  });

  it("still drops a pattern that names a cause or opens with a command, whichever board it came from", () => {
    const ok = { patternKey: "candles_share_rising_decliners", severity: "needs_look", impactInr: 800000, title: "Candles & Fragrance is gaining share while its band-breaker is its largest decliner", body: "₹3.66Cr in 30 days against a 17.0% share, with Winter Candle 220g at -40.0% against its prior 30.", action: "Check ranging for Winter Candle 220g against the category's top two.", contextLine: "17.0% share · read against the 30-day index of 121", why: "Category share and the winners-losers quadrant are read together on the same 30-day window.", evidence: [{ label: "Share, 30 days", value: "17.0%" }, { label: "Winter Candle 220g", value: "-40.0%" }] };
    expect(validateHolistic([ok])).toHaveLength(1);
    expect(validateHolistic([{ ...ok, why: "The share rose because the candle declined." }])).toHaveLength(0);
    expect(validateHolistic([{ ...ok, title: "Check the candle range" }])).toHaveLength(0);
  });
});

// ── The absent case (tds-reading plan T2b, 27-Sep) ───────────────────────────
// "When the correct answer is nothing": the scan's null outcome is an EMPTY
// array — the prompt asks for it by name, the validator produces it for any
// shape it cannot read, and a failed or unusable model reply is treated as no
// pattern. Nothing here can invent a pattern; a pattern exists only when the
// model wrote one that passed every check.

describe("holistic scan — 'no cross-number pattern' is explicit and is the default", () => {
  const spec = { slug: "test-board", title: "Test board", framing: "You read a test board.", digest: async () => ({ statBand: { capitalInStock: "₹1.2Cr" } }) };
  const reply = (text: string | undefined) => ({ text, candidates: [{ finishReason: "STOP" }], usageMetadata: {} }) as never;

  beforeEach(() => {
    vi.resetAllMocks();
  });

  it("the prompt names the empty outcome: return [] when nothing spans several numbers", () => {
    for (const p of [systemPromptFor(INVENTORY_HOLISTIC), systemPromptFor(PRODUCT_HOLISTIC)]) {
      expect(p).toContain("Return a JSON array (possibly empty)");
      expect(p).toContain("Return [] if nothing spans several numbers.");
    }
  });

  it("validateHolistic reads every unusable shape as no pattern — never a default pattern", () => {
    for (const raw of [undefined, null, "", "no pattern", 0, {}, { patterns: [] }, { items: [{ title: "x" }] }, [], [null], [{}], ["a string"], [{ title: "Only a title" }]]) {
      expect(validateHolistic(raw)).toEqual([]);
    }
  });

  it("an empty, blank, prose or non-JSON model reply yields items: [] (and the raw text for the log), not an item", async () => {
    for (const text of [undefined, "", "[]", "```json\n[]\n```", "No pattern spans several numbers on this board.", "{\"patterns\": []}", "[{\"title\": \"half an item\"}]"]) {
      mGen.mockResolvedValueOnce(reply(text));
      const run = await holisticScan(spec);
      expect(run.items).toEqual([]);
      expect(run.digestBytes).toBeGreaterThan(0);
    }
    expect(mGen).toHaveBeenCalledTimes(7);
  });

  it("a model call that throws is the same absent outcome: items: [], no raw", async () => {
    mGen.mockRejectedValueOnce(new Error("503 overloaded"));
    const run = await holisticScan(spec);
    expect(run.items).toEqual([]);
    expect(run.raw).toBeUndefined();
  });

  it("a real pattern still comes through — and only up to the cap — so the empty default is not a dead switch", async () => {
    const item = { patternKey: "capital_vs_cover", severity: "needs_look", impactInr: 12000000, title: "Capital in stock is high while cover is short", body: "₹1.2Cr in stock against a short cover band.", action: "Move stock from the surplus band to the short band.", contextLine: "₹1.2Cr in stock · read against the cover bands", why: "Capital and the cover bands are read together on the same day.", evidence: [{ label: "Capital in stock", value: "₹1.2Cr" }, { label: "Cover", value: "short" }] };
    mGen.mockResolvedValueOnce(reply(JSON.stringify([item, { ...item, patternKey: "second" }, { ...item, patternKey: "third" }])));
    const run = await holisticScan(spec);
    expect(run.items.map((i) => i.patternKey)).toEqual(["capital_vs_cover", "second"]);
    expect(run.items).toHaveLength(HOLISTIC_MAX_ITEMS);
  });
});

describe("holistic validator — the ₹ impact must be traceable to the evidence (4-Oct-2026)", () => {
  const base = {
    patternKey: "jigsaw_share_vs_decliners",
    severity: "needs_look",
    title: "Jigsaw Puzzle share is expanding while its top revenue drivers decline",
    body: "Jigsaw Puzzle rose from a 5.2% 30-day share to 9.0% yesterday.",
    action: "Add fresh themes to Jigsaw Puzzle before the decliners drag the category.",
    contextLine: "₹77.1k category 30-day sales · 9.0% yesterday against 5.2% over 30 days",
    why: "Category share across three windows is read against the 30-day velocity of its top SKUs.",
  };

  it("drops to 0 an impact the evidence does not show (PilotStore's ₹47,900 with only % rows)", () => {
    const [it] = validateHolistic([{ ...base, impactInr: 47900, evidence: [{ label: "30-day share", value: "5.2%" }, { label: "Yesterday share", value: "9.0%" }] }]);
    expect(it!.impactInr).toBe(0);
  });

  it("keeps an impact that is one evidence row, or the sum of the rows it lists, within display rounding", () => {
    const sum = [
      { label: "Jigsaw Puzzle HP Chibi, 30 days", value: "₹24.7k" },
      { label: "Jigsaw Puzzle Chibi CP, 30 days", value: "₹15.1k" },
      { label: "Van Gogh Starry Night, 30 days", value: "₹8.1k" },
      { label: "Yesterday share", value: "9.0%" },
    ];
    expect(validateHolistic([{ ...base, impactInr: 47853, evidence: sum }])[0]!.impactInr).toBe(47853);
    expect(validateHolistic([{ ...base, impactInr: 77104, evidence: [{ label: "Category sales", value: "₹77.1k" }, { label: "Share", value: "5.2%" }] }])[0]!.impactInr).toBe(77104);
    expect(validateHolistic([{ ...base, impactInr: 15053, evidence: [{ label: "Sales", value: "15,053", unit: "₹" }, { label: "Share", value: "1.0%" }] }])[0]!.impactInr).toBe(15053);
    // Off by more than the rounding of the rows: not the sum of anything shown.
    expect(validateHolistic([{ ...base, impactInr: 60000, evidence: sum }])[0]!.impactInr).toBe(0);
  });

  it("reads −₹ rows and plain rupees", () => {
    expect(rupeesOf({ value: "−₹1.2L" })).toEqual({ value: -120000, tolerance: 5000.5 });
    expect(rupeesOf({ value: "₹483" })).toEqual({ value: 483, tolerance: 1 });
    expect(rupeesOf({ value: "9.0%" })).toBeNull();
    expect(groundedImpact(120000, [{ value: "−₹1.2L" }])).toBe(120000);
  });
});
