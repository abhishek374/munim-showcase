import { describe, expect, it } from "vitest";
import { buildQueue, DEFAULT_CONCURRENCY, DEFAULT_MAX_PER_BOARD, mapWithConcurrency, selectForInvestigation, type PassCandidate } from "./pass-plan.js";
import { entityKey, impactBucket, ledgerKeyForItem, ledgerKeyForTarget, signatureFor, skuTarget, storeTarget } from "./investigation-target.js";
import { translate as translateInventory, type SummaryItem } from "./scan/inventory-aging.js";
import { translate as translateCatalogue, type ExcItem } from "./scan/product-catalogue.js";

type Sev = "act_today" | "needs_look" | "worth_knowing";

const c = (ledgerKey: string, severity: Sev, impactRupees: number, extra: Partial<PassCandidate> = {}): PassCandidate => ({
  ledgerKey,
  severity,
  impactRupees,
  needsInvestigation: true,
  investigable: true,
  boards: ["inventory-aging"],
  targetKey: `target:${ledgerKey}`,
  ...extra,
});

describe("selectForInvestigation — §17 item 2's budget, §18.1's size", () => {
  it("defaults to five per board per pass", () => {
    expect(DEFAULT_MAX_PER_BOARD).toBe(5);
  });

  it("ranks severity first, impact within the band, and caps at N", () => {
    const picked = selectForInvestigation(
      [c("a", "worth_knowing", 9_00_000), c("b", "needs_look", 1_000), c("c", "act_today", 500), c("d", "act_today", 20_000), c("e", "needs_look", 5_000)],
      3,
    );
    expect(picked.map((p) => p.ledgerKey)).toEqual(["d", "c", "e"]);
  });

  it("counts a shared ledger key once, skips already-investigated and non-investigable items", () => {
    const picked = selectForInvestigation(
      [
        c("entity|sku|sku-plush-09", "act_today", 17_000),
        c("entity|sku|sku-plush-09", "needs_look", 99_000), // same entity, dedup'd
        c("done", "act_today", 50_000, { needsInvestigation: false }),
        c("cohort", "needs_look", 0, { investigable: false }),
        c("entity|sku|sku-plush-15", "needs_look", 1_000),
      ],
      5,
    );
    expect(picked.map((p) => p.ledgerKey)).toEqual(["entity|sku|sku-plush-09", "entity|sku|sku-plush-15"]);
  });
});

describe("buildQueue — §18.2's one queue across boards", () => {
  const BOARDS = ["inventory-aging", "product-catalogue"];

  it("picks a row that two boards share once, and it counts as served for both", () => {
    const merged = c("entity|sku|sku-plush-09", "needs_look", 110_000, { boards: ["inventory-aging", "product-catalogue"] });
    const { queue, skippedForBudget } = buildQueue([merged, c("entity|sku|sku-bottles-15", "act_today", 20_000)], BOARDS, 1);
    // Inventory's one slot goes to the act_today row; the merged row still runs under Product Catalogue's budget.
    expect(queue.map((e) => e.candidates.map((x) => x.ledgerKey))).toEqual([["entity|sku|sku-bottles-15"], ["entity|sku|sku-plush-09"]]);
    expect(skippedForBudget).toEqual({ "inventory-aging": 0, "product-catalogue": 0 });
  });

  it("groups rows whose investigation is the same target into one run, ranked", () => {
    const { queue } = buildQueue(
      [
        c("entity|sku|a", "needs_look", 5_000, { targetKey: "store:Indiranagar" }),
        c("entity|sku|b", "act_today", 17_000, { targetKey: "store:Indiranagar" }),
        c("entity|sku|d", "worth_knowing", 1_000, { targetKey: "store:Jayanagar" }),
      ],
      ["inventory-aging"],
      5,
    );
    expect(queue.map((e) => ({ target: e.targetKey, rows: e.candidates.map((x) => x.ledgerKey) }))).toEqual([
      { target: "store:Indiranagar", rows: ["entity|sku|b", "entity|sku|a"] },
      { target: "store:Jayanagar", rows: ["entity|sku|d"] },
    ]);
  });

  it("reports what each board had pending and did not get", () => {
    const { queue, skippedForBudget } = buildQueue(
      [c("a", "act_today", 3), c("b", "act_today", 2), c("c", "worth_knowing", 1), c("x", "needs_look", 9, { boards: ["product-catalogue"] })],
      BOARDS,
      2,
    );
    expect(queue.map((e) => e.candidates[0]!.ledgerKey)).toEqual(["a", "b", "x"]);
    expect(skippedForBudget).toEqual({ "inventory-aging": 1, "product-catalogue": 0 });
  });
});

describe("mapWithConcurrency — bounded, order-preserving", () => {
  it("defaults to three in flight", () => {
    expect(DEFAULT_CONCURRENCY).toBe(3);
  });

  it("never exceeds the limit and returns results in input order", async () => {
    let inFlight = 0;
    let peak = 0;
    const out = await mapWithConcurrency([30, 5, 20, 1, 10, 2], 2, async (ms, i) => {
      inFlight++;
      peak = Math.max(peak, inFlight);
      await new Promise((r) => setTimeout(r, ms));
      inFlight--;
      return `${i}:${ms}`;
    });
    expect(peak).toBe(2);
    expect(out).toEqual(["0:30", "1:5", "2:20", "3:1", "4:10", "5:2"]);
  });

  it("copes with a limit larger than the list, and an empty list", async () => {
    expect(await mapWithConcurrency([1, 2], 8, async (n) => n * 2)).toEqual([2, 4]);
    expect(await mapWithConcurrency([], 3, async (n: number) => n)).toEqual([]);
  });
});

describe("ledger keys and signatures — §18.3: the row is the entity", () => {
  it("the investigation's identity keys by metric × entity × window with filters sorted", () => {
    const t = storeTarget("Indiranagar");
    expect(ledgerKeyForTarget(t)).toBe("v4_trading_day.net_sales|store_id=Indiranagar|7d");
    expect(ledgerKeyForTarget({ ...t, filters: [{ column: "z", op: "eq", value: "1" }, { column: "a", op: "eq", value: "2" }] })).toBe(
      "v4_trading_day.net_sales|a=2&z=1|7d",
    );
    expect(ledgerKeyForTarget(skuTarget("sku-plush-09", "Soft Plush Panda"))).toBe("sales_sku_day.sku_net_sales|sku_id=sku-plush-09|28d");
    // An `in` filter keys by its sorted values, so member order never forks the run.
    expect(ledgerKeyForTarget({ ...t, filters: [{ column: "sku_id", op: "in", value: ["b", "a"] }] })).toBe(
      "v4_trading_day.net_sales|sku_id=a,b|7d",
    );
  });

  it("two providers naming the same SKU id share one key; the same name on a different id does not", () => {
    const panda = { kind: "sku" as const, id: "sku-plush-09", label: "Soft Plush Panda" };
    const a = ledgerKeyForItem({ boardSlug: "inventory-aging", itemId: "dead-stock:Soft Plush Panda at Koramangala is dead network-wide", entity: panda });
    const b = ledgerKeyForItem({ boardSlug: "product-catalogue", itemId: "declining:Soft Plush Panda", entity: panda });
    expect(a).toBe(b);
    expect(a).toBe("entity|sku|sku-plush-09");
    // Real data: "Candle - There for you" is sku-candles-02 on the catalogue's decliner list and sku-candles-09 on the transfer queue.
    expect(entityKey({ kind: "sku", id: "sku-candles-02", label: "Candle - There for you" })).not.toBe(
      entityKey({ kind: "sku", id: "sku-candles-09", label: "Candle - There for you" }),
    );
    expect(ledgerKeyForItem({ boardSlug: "product-catalogue", itemId: "cohort:d15:Diwali", entity: null })).toBe("item|product-catalogue|cohort:d15:Diwali");
  });

  it("signature moves only on a meaningful magnitude change", () => {
    // Half-decade buckets: 12k and 16k sit in one, 90k is two away.
    expect(impactBucket(12_000)).toBe(impactBucket(16_000));
    expect(impactBucket(16_000)).not.toBe(impactBucket(90_000));
    expect(signatureFor({ severity: "act_today", impactRupees: 17_000 })).toBe("act_today|4.0");
  });
});

describe("scans resolve the entity the same way on both providers", () => {
  const inv = (over: Partial<SummaryItem> & Pick<SummaryItem, "kind" | "headline">): SummaryItem => ({
    line: "",
    action: "",
    impactInr: 1_000,
    ...over,
  });

  it("a transfer and a stock-out of one SKU are one row; the stock-out lends the row its store investigation", () => {
    const [transfer, stockout] = translateInventory([
      inv({ kind: "transfer", headline: "Belly Pot Candle - Pink: move 398 units, Malleshwaram → Indiranagar", skuId: "sku-candles-01", skuName: "Belly Pot Candle - Pink" }),
      inv({ kind: "stockout", headline: "Belly Pot Candle - Pink is out at Indiranagar", skuId: "sku-candles-01", skuName: "Belly Pot Candle - Pink", storeId: "s3", storeName: "Indiranagar" }),
    ]);
    expect(ledgerKeyForItem(transfer!)).toBe("entity|sku|sku-candles-01");
    expect(ledgerKeyForItem(stockout!)).toBe("entity|sku|sku-candles-01");
    expect(transfer!.target).toBeNull();
    expect(stockout!.target).toEqual(storeTarget("Indiranagar"));
  });

  it("a declining SKU on the catalogue lands on the inventory board's row for the same id", () => {
    const [declining, cohort] = translateCatalogue([
      { type: "decliningSku", name: "Soft Plush Panda", skuId: "sku-plush-09", outside: false, s30: 2_00_000 } satisfies ExcItem,
      { type: "behindCohort", label: "Monsoon '26", key: "d15" } satisfies ExcItem,
    ], "2026-10-01");
    const [dead] = translateInventory([
      inv({ kind: "dead-stock", headline: "Soft Plush Panda at Koramangala is dead network-wide", skuId: "sku-plush-09", skuName: "Soft Plush Panda", storeId: "s2", storeName: "Koramangala" }),
    ]);
    expect(ledgerKeyForItem(declining!)).toBe(ledgerKeyForItem(dead!));
    // The declining SKU investigates its own v3 daily sales, by id.
    expect(declining!.target).toEqual(skuTarget("sku-plush-09", "Soft Plush Panda"));
    expect(dead!.target).toEqual(storeTarget("Koramangala"));
    expect(cohort!.entity).toBeNull();
    // A cohort item from a snapshot without its member list stays lifecycle-only.
    expect(cohort!.target).toBeNull();
  });

  it("a cohort behind the curve investigates its members' sales over half its age, 3–14 days", () => {
    const cohortItem = (cohortDate: string): ExcItem => ({ type: "behindCohort", label: "26 Aug – 1 Sep 2026", key: "d5", skuIds: ["s2", "s1"], cohortDate });
    const [old] = translateCatalogue([cohortItem("2026-08-26")], "2026-10-01");
    expect(old!.target).toMatchObject({
      table: "sales_sku_day",
      metric: "sku_net_sales",
      filters: [{ column: "sku_id", op: "in", value: ["s1", "s2"] }],
      windowDays: 14,
    });
    const [young] = translateCatalogue([cohortItem("2026-09-22")], "2026-10-01");
    expect(young!.target?.windowDays).toBe(5);
    const [tooYoung] = translateCatalogue([cohortItem("2026-09-28")], "2026-10-01");
    expect(tooYoung!.target).toBeNull();
  });

  it("an older snapshot without ids still resolves — on a name-keyed entity, from the headline", () => {
    const [dead] = translateInventory([inv({ kind: "dead-stock", headline: "Soft Plush Panda at Koramangala is dead network-wide" })]);
    expect(dead!.entity).toEqual({ kind: "sku", id: "name:Soft Plush Panda", label: "Soft Plush Panda" });
    expect(dead!.target).toEqual(storeTarget("Koramangala"));
  });
});
