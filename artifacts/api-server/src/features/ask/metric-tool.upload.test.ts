/**
 * metric-tool.ts × session upload tables (T11 v1): checkFilterValues' code
 * gate on a valueFrom filter, the /data/metric body (owner + untouched
 * valueFrom; a rawSpec over an upload sent raw), and the labels that name the
 * FILE rather than upload_x. Bare fetch mocked, no data service.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../../lib/object-storage.js", () => ({
  objectFile: () => ({}),
  getPrivateObjectDir: () => "/bucket/private",
  signObjectURL: async (o: { objectPath: string }) => `https://bucket.example${o.objectPath}?X-Amz-Signature=s`,
}));

import { checkFilterValues, describeFilter, executeMetricCalls, resolveSpec, type MetricCall } from "./metric-tool.js";
import type { UploadTable } from "./upload-tables.js";
import { _testResetCache } from "./dimension-resolver.js";
import * as storesModule from "./stores.js";

const promo: UploadTable = {
  table: "upload_0123456789ab",
  name: "promo-list.xlsx",
  hash: "h",
  rowCount: 312,
  columns: [
    { name: "SKU", type: "VARCHAR" },
    { name: "Target", type: "DOUBLE" },
  ],
  expiresAt: "2099-01-01T00:00:00Z",
  objectPath: "/bucket/private/ask-attachments/u1/a",
};
const opts = { uploads: [promo], owner: "u1" };
const valueFrom = { upload: promo.table, column: "SKU" };

describe("checkFilterValues — valueFrom (T11)", () => {
  const base = (filters: MetricCall["filters"]): MetricCall => ({ table: "sales_sku_day", metric: "sku_net_sales", filters });

  it("accepts a valid valueFrom filter untouched, without validating any literal value", () => {
    const call = base([{ column: "sku_id", op: "in", valueFrom }]);
    const r = checkFilterValues(call, opts);
    expect("error" in r).toBe(false);
    expect((r as { call: MetricCall }).call).toBe(call);
  });

  it('rejects an op other than "in"', () => {
    const r = checkFilterValues(base([{ column: "sku_id", op: "eq", valueFrom }]), opts);
    expect((r as { error: string }).error).toMatch(/valueFrom needs "op": "in" \(got "eq"\)/);
  });

  it("rejects a filter carrying both value and valueFrom", () => {
    const r = checkFilterValues(base([{ column: "sku_id", op: "in", value: ["sku-a-01"], valueFrom }]), opts);
    expect((r as { error: string }).error).toMatch(/either "value" or "valueFrom", not both/);
  });

  it("rejects an upload that is not one of this turn's, naming the ones that are — and a malformed name", () => {
    const r = checkFilterValues(base([{ column: "sku_id", op: "in", valueFrom: { upload: "upload_ffffffffffff", column: "SKU" } }]), opts);
    expect((r as { error: string }).error).toMatch(/unknown upload table upload_ffffffffffff — attach the file again/);
    expect((r as { error: string }).error).toContain('upload_0123456789ab ("promo-list.xlsx")');
    const none = checkFilterValues(base([{ column: "sku_id", op: "in", valueFrom }]));
    expect((none as { error: string }).error).toMatch(/no file is registered for this conversation/);
    const bad = checkFilterValues(base([{ column: "sku_id", op: "in", valueFrom: { upload: "upload_x", column: "SKU" } }]), opts);
    expect((bad as { error: string }).error).toMatch(/is not an upload table name/);
  });

  it("rejects a column the upload does not have, listing its columns", () => {
    const r = checkFilterValues(base([{ column: "sku_id", op: "in", valueFrom: { upload: promo.table, column: "sku" } }]), opts);
    expect((r as { error: string }).error).toMatch(/"sku" is not a column of upload_0123456789ab \("promo-list.xlsx"\) — its columns are: SKU, Target/);
  });

  it("checks populationFilters and rawSpec.filters too, and a rawSpec over an unknown upload", () => {
    const pop = checkFilterValues({ ...base(undefined), dimension: ["sku_id"], includeZeros: true, populationFilters: [{ column: "sku_id", op: "eq", valueFrom }] }, opts);
    expect((pop as { error: string }).error).toMatch(/population filter on sku_id: valueFrom needs "op": "in"/);
    const raw = checkFilterValues(
      { table: promo.table, rawSpec: { table: promo.table, aggregation: "SUM", column: "Target", filters: [{ column: "SKU", op: "in", value: [1], valueFrom }] } },
      opts,
    );
    expect((raw as { error: string }).error).toMatch(/rawSpec filter on SKU/);
    const stale = checkFilterValues({ table: "upload_ffffffffffff", rawSpec: { table: "upload_ffffffffffff", aggregation: "SUM", column: "Target" } }, opts);
    expect((stale as { error: string }).error).toMatch(/unknown upload table upload_ffffffffffff/);
  });

  it("a plain literal filter is still validated exactly as before (no behaviour change without valueFrom)", () => {
    const r = checkFilterValues(base([{ column: "store_id", op: "eq", value: "s1" }]), opts);
    expect("error" in r).toBe(false);
  });
});

describe("resolveSpec — a rawSpec over an upload runs raw as written", () => {
  it("does not try to resolve the upload against a semantic table or a dictionary metric", () => {
    const spec = resolveSpec({ table: promo.table, rawSpec: { table: promo.table, aggregation: "SUM", column: "Target" } });
    expect(spec).toMatchObject({ kind: "simple", table: promo.table, aggregation: "SUM", column: "Target" });
  });
});

describe("executeMetricCalls — the /data/metric body and the labels (T11)", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    _testResetCache();
    vi.spyOn(storesModule, "ensureStoresLoaded").mockResolvedValue(undefined);
  });

  it("sends owner and the untouched valueFrom filter, and labels the call by file and row count", async () => {
    const fetchMock = vi.fn(async (_url: string, _init?: RequestInit) => ({
      ok: true,
      json: async () => ({ status: "ok", value: 4200 }),
    }));
    vi.stubGlobal("fetch", fetchMock);
    const call: MetricCall = {
      table: "sales_sku_day",
      metric: "sku_net_sales",
      filters: [{ column: "sku_id", op: "in", valueFrom }],
      dateRange: { lastNDays: 7 },
    };
    const [r] = await executeMetricCalls([call], undefined, opts);
    expect(r!.status).toBe("ok");
    const [url, init] = fetchMock.mock.calls[0]!;
    expect(String(url)).toMatch(/\/data\/metric$/);
    const body = JSON.parse((init as RequestInit).body as string);
    expect(body.owner).toBe("u1");
    expect(body.filters).toEqual([{ column: "sku_id", op: "in", valueFrom }]);
    expect(body.raw).toBeUndefined();
    expect(r!.label).toContain('sales_sku_day.sku_net_sales');
    expect(r!.label).toContain('where sku_id filtered by 312 SKU from "promo-list.xlsx"');
    expect(r!.label).not.toContain("upload_0123456789ab");
  });

  it("a rawSpec over the upload is sent raw with owner, no dateRange, and labelled by the file", async () => {
    const fetchMock = vi.fn(async (_url: string, _init?: RequestInit) => ({
      ok: true,
      json: async () => ({ status: "ok", value: 99 }),
    }));
    vi.stubGlobal("fetch", fetchMock);
    const call: MetricCall = { table: promo.table, rawSpec: { table: promo.table, aggregation: "SUM", column: "Target" } };
    const [r] = await executeMetricCalls([call], undefined, opts);
    expect(r!.status).toBe("ok");
    const body = JSON.parse((fetchMock.mock.calls[0]![1] as RequestInit).body as string);
    expect(body.raw).toBe(true);
    expect(body.owner).toBe("u1");
    expect(body.dateRange).toBeNull();
    expect(body.spec).toMatchObject({ kind: "simple", table: promo.table, aggregation: "SUM", column: "Target" });
    expect(r!.label).toContain("raw:SUM(upload promo-list.xlsx.Target)");
  });

  it("a stale upload reference is a PLAN error before any network call", async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    const call: MetricCall = { table: "sales_sku_day", metric: "sku_net_sales", filters: [{ column: "sku_id", op: "in", valueFrom: { upload: "upload_ffffffffffff", column: "SKU" } }] };
    const [r] = await executeMetricCalls([call], undefined, opts);
    expect(r!.status).toBe("error");
    expect(r!.errorKind).toBe("plan");
    expect(r!.reason).toMatch(/unknown upload table upload_ffffffffffff — attach the file again/);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("the data service's own 400 for an unknown upload is classified as a plan error", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => ({ ok: false, status: 400, json: async () => ({ detail: "unknown upload table upload_0123456789ab — attach the file again" }) })),
    );
    const call: MetricCall = { table: "sales_sku_day", metric: "sku_net_sales", filters: [{ column: "sku_id", op: "in", valueFrom }] };
    const [r] = await executeMetricCalls([call], undefined, opts);
    expect(r!.status).toBe("error");
    expect(r!.errorKind).toBe("plan");
    expect(r!.reason).toMatch(/attach the file again/);
  });

  it("without opts the body carries no owner — every existing caller is unchanged", async () => {
    const fetchMock = vi.fn(async (_url: string, _init?: RequestInit) => ({ ok: true, json: async () => ({ status: "ok", value: 1 }) }));
    vi.stubGlobal("fetch", fetchMock);
    await executeMetricCalls([{ table: "v4_trading_day", metric: "net_sales" }]);
    const body = JSON.parse((fetchMock.mock.calls[0]![1] as RequestInit).body as string);
    expect("owner" in body).toBe(false);
    expect((fetchMock.mock.calls[0]![1] as RequestInit).headers).toEqual({ "Content-Type": "application/json" });
  });

  it("carries a signed link to the upload's stored copy, so either data-service machine can answer", async () => {
    const fetchMock = vi.fn(async (_url: string, _init?: RequestInit) => ({ ok: true, json: async () => ({ status: "ok", value: 1 }) }));
    vi.stubGlobal("fetch", fetchMock);
    const stored = { ...promo, sourcePath: "/bucket/private/ask-upload-tables/u1/h.json" };
    const call: MetricCall = { table: "sales_sku_day", metric: "sku_net_sales", filters: [{ column: "sku_id", op: "in", valueFrom }] };
    await executeMetricCalls([call], undefined, { uploads: [stored], owner: "u1" });
    const headers = (fetchMock.mock.calls[0]![1] as RequestInit).headers as Record<string, string>;
    expect(JSON.parse(Buffer.from(headers["x-upload-sources"]!, "base64url").toString("utf8"))).toEqual([
      { table: promo.table, url: "https://bucket.example/bucket/private/ask-upload-tables/u1/h.json?X-Amz-Signature=s" },
    ]);
    // a table with no stored copy sends nothing extra
    await executeMetricCalls([call], undefined, opts);
    expect((fetchMock.mock.calls[1]![1] as RequestInit).headers).toEqual({ "Content-Type": "application/json" });
  });
});

describe("describeFilter — valueFrom", () => {
  it("names the file and count with the upload list, and the upload column without it", () => {
    const f = { column: "sku_id", op: "in" as const, valueFrom };
    expect(describeFilter(f, [promo])).toBe('sku_id filtered by 312 SKU from "promo-list.xlsx"');
    expect(describeFilter(f)).toBe("sku_id in upload_0123456789ab.SKU");
  });
});
