/**
 * Virtual dimensions live in TWO namespaces: this TS list speaks the
 * semantic-layer key the planner emits ("v4_trading_day"); the data-service
 * registry speaks the physical table ("agg_trading_day"). The 1-Sep bug was
 * naming the physical table here — isVirtualDimension never matched and the
 * planner advertised a table that doesn't resolve. The referential test
 * below makes that class of drift impossible to ship quietly.
 */
import { describe, expect, it } from "vitest";
import { SEMANTIC_LAYER } from "./schema.js";
import { VIRTUAL_DIMENSIONS, isVirtualDimension, virtualDimensionsBlock } from "./virtual-dimensions.js";

describe("virtual dimensions", () => {
  it("every table-scoped entry names a REAL semantic-layer table key", () => {
    for (const d of VIRTUAL_DIMENSIONS) {
      if (d.table !== null) {
        expect(SEMANTIC_LAYER.tables[d.table], `"${d.name}" names unknown table "${d.table}"`).toBeDefined();
      }
    }
  });

  it("channel is valid on v4_trading_day and nowhere else", () => {
    expect(isVirtualDimension("v4_trading_day", "channel")).toBe(true);
    expect(isVirtualDimension("sales_daily", "channel")).toBe(false);
  });

  it("month is valid everywhere (executor is the final authority)", () => {
    expect(isVirtualDimension("v4_trading_day", "month")).toBe(true);
    expect(isVirtualDimension("dim_sku", "month")).toBe(true);
  });

  it("week is valid everywhere, and says which Saturday and what a partial week means", () => {
    expect(isVirtualDimension("v4_trading_day", "week")).toBe(true);
    expect(isVirtualDimension("sales_sku_day", "week")).toBe(true);
    const entry = VIRTUAL_DIMENSIONS.find((d) => d.name === "week");
    // Open-ended like month — no value list to teach, so none is declared.
    expect(entry?.values).toBeUndefined();
    // The two things the planner and the answer must both be told: the
    // boundary, and that a clipped week still comes back.
    expect(entry?.meaning).toContain("Saturday");
    expect(entry?.meaning).toContain("PARTIAL WEEKS ARE REAL");
  });

  it("customer_type is valid on v4_customer_day only, with the two documented values", () => {
    expect(isVirtualDimension("v4_customer_day", "customer_type")).toBe(true);
    expect(isVirtualDimension("v4_trading_day", "customer_type")).toBe(false);
    const entry = VIRTUAL_DIMENSIONS.find((d) => d.name === "customer_type");
    expect(entry?.values).toEqual(["fresh", "repeat"]);
  });

  it("every declared value list is non-empty and free of duplicates", () => {
    for (const d of VIRTUAL_DIMENSIONS) {
      if (!d.values) continue;
      expect(d.values.length, d.name).toBeGreaterThan(0);
      expect(new Set(d.values).size, d.name).toBe(d.values.length);
    }
  });

  it("an unknown name is never a virtual dimension", () => {
    expect(isVirtualDimension("v4_trading_day", "galaxy")).toBe(false);
  });

  it("the planner block names each dimension with its scope", () => {
    const block = virtualDimensionsBlock();
    expect(block).toContain('"month"');
    expect(block).toContain('"week" (on every dated table)');
    expect(block).toContain('"channel" (on table "v4_trading_day")');
    expect(block).toContain('"STORES", "web"');
    expect(block).toContain('"customer_type" (on table "v4_customer_day")');
    expect(block).toContain('"fresh", "repeat"');
  });
});
