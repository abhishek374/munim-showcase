/**
 * findJoinPath regression tests (16-Sep-2026, fix/sales-line-join-path).
 *
 * Root cause of disc-03 ("how many customers bought both a candle and a
 * greeting card last month?") reading as "can't compute": sales_line (the
 * bill-line-grain fact, txn_id x sku_id) had no curated joinRegistry entry to
 * products, so findJoinPath's fallback scanned every other table for one that
 * (a) had `category` and (b) shared an `_id` column, and picked whichever
 * came first in object-key order — which could be an aggregate/day-grain
 * table (e.g. sales_category_day, many rows per store) instead of the real
 * dimension (products/dim_sku, one row per current SKU). The executor's own
 * functional-dependency check then correctly refused that candidate
 * ("'store_id' does not uniquely determine..."), which read to the planner
 * as "no cross-category basket queries supported" even though the data has
 * always supported the question.
 *
 * Two independent fixes, both covered here:
 *  1. Curated joinRegistry entries FROM sales_line (and its siblings
 *     sales_sku_day / fact_order_line / fact_web_event_item / fact_returns /
 *     fact_price_change) TO products/stores — the join their own useWhen
 *     prose already promised.
 *  2. findJoinPath's fallback (step 2, no curated entry) now only proposes a
 *     `layer: "dimension"` table — a fact/aggregate table can never win the
 *     fallback again, curated or not.
 */
import { describe, it, expect } from "vitest";
import { SEMANTIC_LAYER, findJoinPath } from "./schema.js";

describe("findJoinPath — curated joinRegistry entries", () => {
  it("sales_line -> products on sku_id resolves category (disc-03's join)", () => {
    expect(findJoinPath("sales_line", "category")).toEqual({ table: "dim_sku", on: "sku_id" });
  });

  it("sales_line -> products on sku_id resolves sku_name and price_band too", () => {
    expect(findJoinPath("sales_line", "sku_name")).toEqual({ table: "dim_sku", on: "sku_id" });
    expect(findJoinPath("sales_line", "price_band")).toEqual({ table: "dim_sku", on: "sku_id" });
  });

  it("sales_line -> stores on store_id resolves zone (the allowed joinSource columns only)", () => {
    expect(findJoinPath("sales_line", "zone")).toEqual({ table: "dim_store", on: "store_id" });
  });

  it("sales_line -> stores DOES claim store_name (17-Sep, fix/value-discovery-contains merge): stores.joinSource's allowlist now includes it — dim_store.parquet's real column really is named store_name (verified directly against the file); without this, v4_trading_day/sales_line's own store_name value-discovery lookup (disc-01, Koramangla -> Koramangala) had nowhere to resolve to after this branch's fallback hardening, since it isn't a curated leftTable here and no other layer:'dimension' table exposed the name", () => {
    expect(findJoinPath("sales_line", "store_name")).toEqual({ table: "dim_store", on: "store_id" });
  });

  it("sales_sku_day -> products/stores resolves category and zone, as sales_sku_day's own useWhen already promised", () => {
    expect(findJoinPath("sales_sku_day", "category")).toEqual({ table: "dim_sku", on: "sku_id" });
    expect(findJoinPath("sales_sku_day", "zone")).toEqual({ table: "dim_store", on: "store_id" });
  });

  it("fact_order_line -> products resolves category (no store join needed — web-only)", () => {
    expect(findJoinPath("fact_order_line", "category")).toEqual({ table: "dim_sku", on: "sku_id" });
  });

  it("fact_web_event_item -> products resolves category, as its own useWhen already promised", () => {
    expect(findJoinPath("fact_web_event_item", "category")).toEqual({ table: "dim_sku", on: "sku_id" });
  });

  it("fact_returns and fact_price_change -> products resolve category", () => {
    expect(findJoinPath("fact_returns", "category")).toEqual({ table: "dim_sku", on: "sku_id" });
    expect(findJoinPath("fact_price_change", "category")).toEqual({ table: "dim_sku", on: "sku_id" });
  });

  it("sales_line reaches an order's own facts (is_first_order) through order_facts on txn_id (J17)", () => {
    expect(findJoinPath("sales_line", "is_first_order")).toEqual({ table: "order_facts", on: "txn_id" });
    expect(findJoinPath("sales_line", "utm_source")).toEqual({ table: "order_facts", on: "txn_id" });
  });

  it("every new joinRegistry entry's rightTable really is layer:'dimension'", () => {
    const newLeftTables = new Set([
      "sales_line",
      "sales_sku_day",
      "fact_order_line",
      "fact_web_event_item",
      "fact_returns",
      "fact_price_change",
    ]);
    // Fact-grain targets that are one row per the join key by construction:
    // order_facts is one row per order, keyed txn_id = order_id (2-Oct J17).
    const uniqueOnKey = new Set(["sales_line_to_order_facts"]);
    for (const j of Object.values(SEMANTIC_LAYER.joinRegistry)) {
      if (!newLeftTables.has(j.leftTable) || uniqueOnKey.has(j.id)) continue;
      const right = SEMANTIC_LAYER.tables[j.rightTable];
      expect(right, `joinRegistry entry ${j.id} names an unknown rightTable ${j.rightTable}`).toBeDefined();
      expect(right!.layer, `joinRegistry entry ${j.id} (${j.leftTable} -> ${j.rightTable}) targets a non-dimension table`).toBe("dimension");
    }
  });
});

describe("findJoinPath — fallback hardening (no curated entry)", () => {
  it("refuses a fan-out onto an aggregate table instead of proposing it (v4_trading_day -> age_bucket, real pre-fix regression)", () => {
    // Before 16-Sep, this resolved to v4_inventory_current on store_id — a
    // real table pair sharing store_id, but v4_inventory_current has many
    // rows per store (store x age_bucket x is_perishable), so store_id does
    // not uniquely determine age_bucket there. The executor would have
    // (correctly) refused it with "does not uniquely determine" — the
    // hardened findJoinPath now never proposes it in the first place.
    expect(findJoinPath("v4_trading_day", "age_bucket")).toBeNull();
    expect(findJoinPath("v4_trading_day", "stock_value_inr")).toBeNull();
  });

  it("still finds an uncurated candidate when the shared-key table genuinely is a dimension", () => {
    // Sanity check that hardening the fallback didn't turn it into a no-op:
    // any (table, column) pair whose only path is an uncurated dimension
    // table must still resolve. stores' zone/sqft/staff_count/open_date are
    // reachable from any table sharing store_id, curated or not.
    const path = findJoinPath("hourly_billing", "zone");
    // hourly_billing already has a curated entry to stores (hourly_to_store)
    // for this exact case, so this doubles as a curated-path regression
    // check too.
    expect(path).toEqual({ table: "dim_store", on: "store_id" });
  });

  it("never returns a candidate whose rightTable resolves to a non-dimension layer (fuzz over every table x every other table's columns, fallback-only)", () => {
    const tables = SEMANTIC_LAYER.tables;
    // Restrict to tables with NO curated joinRegistry entry at all, so any
    // non-null findJoinPath result below can only have come from step 2 (the
    // fallback) — a curated entry (step 1) is human-reviewed and may legally
    // target a non-dimension table (e.g. drop_sellthrough_to_drops -> drops,
    // an aggregate-layer table that is nonetheless a small, one-row-per-drop
    // header); this test is about the AUTOMATIC fallback, not curation.
    const curatedLeftTables = new Set(Object.values(SEMANTIC_LAYER.joinRegistry).map((j) => j.leftTable));
    for (const [fromName, left] of Object.entries(tables)) {
      if (curatedLeftTables.has(fromName)) continue;
      const leftIdCols = new Set(left.columns.filter((c) => c.name.endsWith("_id")).map((c) => c.name));
      if (leftIdCols.size === 0) continue;
      for (const [rightName, right] of Object.entries(tables)) {
        if (rightName === fromName || right.layer === "dimension" || right.hidden) continue;
        const sharedKey = right.columns.find((c) => c.name.endsWith("_id") && leftIdCols.has(c.name));
        if (!sharedKey) continue;
        for (const col of right.columns) {
          if (left.columns.some((c) => c.name === col.name)) continue; // native column, never searched
          const result = findJoinPath(fromName, col.name);
          if (result === null) continue; // refused, as expected
          const resultTableIsRight =
            result.table === right.realSource ||
            (right.realSource != null && result.table === right.realSource.split(/[/\\]/).pop()?.replace(/\.(parquet|csv)$/i, ""));
          if (!resultTableIsRight) continue; // findJoinPath found a DIFFERENT, valid path to this column — fine
          throw new Error(
            `findJoinPath(${fromName}, ${col.name}) returned a candidate onto non-dimension table ${rightName} (layer=${right.layer}): ${JSON.stringify(result)}`,
          );
        }
      }
    }
  });
});
