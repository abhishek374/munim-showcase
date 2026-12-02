/**
 * Stores are named, never coded (prod, 5-Oct-2026: a custom-formula answer
 * listed "s10 at 422.93, s6 at 444.8…"). The rows the answer writer reads
 * carry store_name beside store_id, and a code-built table's label column is
 * the store's name — from this brand's store list.
 */
import { beforeEach, describe, expect, it } from "vitest";
import { storeNameById } from "./stores.js";
import { withStoreName, gatheredDataBlock, type MetricResult } from "./metric-tool.js";
import { rowLabel } from "./answer-conventions.js";

beforeEach(() => {
  storeNameById.clear();
  storeNameById.set("s10", "Yelahanka");
  storeNameById.set("s2", "Koramangala");
});

describe("withStoreName", () => {
  it("adds the name right after the id; web reads Online; unknown ids and named rows are unchanged", () => {
    expect(JSON.stringify(withStoreName({ store_id: "s10", value: 422.93 }))).toBe('{"store_id":"s10","store_name":"Yelahanka","value":422.93}');
    expect(withStoreName({ store_id: "web", value: 470 })).toEqual({ store_id: "web", store_name: "Online", value: 470 });
    expect(withStoreName({ store_id: "s99", value: 1 })).toEqual({ store_id: "s99", value: 1 });
    expect(withStoreName({ store_id: "s10", store_name: "Yelahanka (new)", value: 1 })).toEqual({ store_id: "s10", store_name: "Yelahanka (new)", value: 1 });
    expect(withStoreName({ category: "DIY kit", value: 3 })).toEqual({ category: "DIY kit", value: 3 });
  });

  it("the answer writer's data block shows store names on store-keyed rows", () => {
    const r = {
      call: { table: "agg_trading_day", rawSpec: { table: "agg_trading_day", aggregation: "SUM", column: "discount_inr" }, dimension: ["store_id"] },
      status: "ok",
      label: "avg discount per bill by store",
      series: [{ store_id: "s10", value: 422.93 }, { store_id: "s2", value: 506.34 }],
    } as unknown as MetricResult;
    const block = gatheredDataBlock([r])!;
    expect(block).toContain('"store_name":"Yelahanka"');
    expect(block).toContain('"store_name":"Koramangala"');
  });
});

describe("rowLabel", () => {
  it("a store row is called by its name", () => {
    const r = { call: { table: "t", metric: "m", dimension: ["store_id"] } } as unknown as MetricResult;
    expect(rowLabel(r, { store_id: "s10", value: 1 })).toBe("Yelahanka");
    expect(rowLabel(r, { store_id: "web", value: 1 })).toBe("Online");
    expect(rowLabel(r, { store_id: "s99", value: 1 })).toBe("s99");
  });
});
