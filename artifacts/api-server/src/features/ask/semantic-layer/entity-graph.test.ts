/**
 * The entity graph contract (docs/features/entity-graph.md): getEntityGraph,
 * resolveJoinPath, describeEntity, findValues, and findJoinPath now resolved
 * on the graph. Legacy mode by default; the brand cases re-import with a
 * temporary brand folder (the brand is read once at import).
 */
import { copyFileSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { buildEntityGraph, describeEntity, findValues, getEntityGraph, resolveJoinPath, ENTITY_PATH_GRAMMAR } from "./entity-graph.js";
import { findJoinPath } from "./schema.js";

const JSON_EXPORT = path.resolve(import.meta.dirname, "../../../../../data-service/semantic/entity_graph.json");

describe("getEntityGraph", () => {
  const g = getEntityGraph();
  it("declares grain, primary key and entity keys with their aliases", () => {
    expect(g.tables["sales_line"]!.primaryKey).toEqual(["line_id"]);
    expect(g.tables["order_facts"]!.primaryKey).toEqual(["order_id"]);
    expect(g.tables["order_facts"]!.keys).toContainEqual({ column: "txn_id", entity: "order", role: "primary" });
    expect(g.tables["customer_facts"]!.keys).toContainEqual({ column: "first_order_id", entity: "order", role: "foreign", as: "first_order" });
    expect(g.entities["order"]!.aliases).toEqual(expect.arrayContaining(["order_id", "txn_id", "first_order_id"]));
    expect(g.tables["dim_sku"]!.uniqueWhere).toEqual([{ column: "is_current", op: "eq", value: true }]);
    expect(g.tables["sales_line"]!.dateColumn).toBe("date");
    expect(g.tables["customer_facts"]!.metrics.length).toBeGreaterThan(0);
  });
  it("generates edges with cardinality from the keys", () => {
    const e = Object.fromEntries(g.edges.map((x) => [x.id, x]));
    expect(e["sales_line.order"]).toMatchObject({ to: "order_facts", cardinality: "many_to_one", on: [{ left: "txn_id", right: "order_id" }] });
    expect(e["order_facts.lines"]).toMatchObject({ to: "sales_line", cardinality: "one_to_many", preferred: true });
    expect(e["customer_facts.dim_customer"]!.cardinality).toBe("one_to_one");
    expect(e["sales_line.sku"]!.where).toEqual([{ column: "is_current", op: "eq", value: true }]);
    // pre-summed aggregates carry no foreign keys (network rows would match a store)
    expect(g.edges.some((x) => x.from === "agg_trading_day")).toBe(false);
  });
  it("the data service's JSON export is current (pnpm gen:entity-graph)", () => {
    const committed = readFileSync(JSON_EXPORT, "utf-8").replace(/\r\n/g, "\n");
    expect(committed).toBe(JSON.stringify(buildEntityGraph(), null, 1) + "\n");
  });
});

describe("resolveJoinPath", () => {
  it("a lookup: one many-to-one step, no fan-out", () => {
    const p = resolveJoinPath("sales_line", "order_facts")!;
    expect(p.steps).toHaveLength(1);
    expect(p.steps[0]).toMatchObject({ from: "sales_line", to: "order_facts", cardinality: "many_to_one", on: [{ left: "txn_id", right: "order_id" }] });
    expect(p.fanOut).toBe(false);
    expect(p.note).toContain("txn_id=order_id (N:1)");
  });
  it("a bare column: the nearest lookup that has it", () => {
    const p = resolveJoinPath("sales_line", "is_first_order")!;
    expect(p).toMatchObject({ to: "order_facts", column: "is_first_order", fanOut: false });
    const own = resolveJoinPath("sales_line", "net_sales_inr")!;
    expect(own.steps).toEqual([]);
  });
  it("an entity path through a one-to-many step is flagged as fan-out, via the order's lines (not its returns)", () => {
    const p = resolveJoinPath("customer_facts", "customer.first_order.product_title")!;
    expect(p.steps.map((s) => `${s.from}->${s.to}`)).toEqual(["customer_facts->order_facts", "order_facts->sales_line", "sales_line->dim_sku"]);
    expect(p.steps.map((s) => s.cardinality)).toEqual(["many_to_one", "one_to_many", "many_to_one"]);
    expect(p.fanOut).toBe(true);
    expect(p.note).toContain("FAN-OUT");
  });
  it("prefers a safe path and takes semantic names", () => {
    const p = resolveJoinPath("products", "product_facts")!;
    expect(p.steps.map((s) => s.to)).toEqual(["product_facts"]);
    expect(p.fanOut).toBe(false);
    expect(resolveJoinPath("customer_facts", "sales_line")!.fanOut).toBe(true);
  });
  it("null when nothing reaches the target, or a table is not available", () => {
    expect(resolveJoinPath("sales_line", "no_such_column_anywhere")).toBeNull();
    expect(resolveJoinPath("sales_line", "order_facts", (t) => t !== "order_facts")).toBeNull();
  });
});

describe("describeEntity", () => {
  it("shows keys and grain, never hiding a key column", () => {
    const d = describeEntity("customer_facts")!;
    expect(d.grain).toEqual({ entity: "customer", key: ["customer_id"] });
    expect(d.columns.find((c) => c.name === "customer_id")?.key).toBe("primary");
    expect(d.columns.find((c) => c.name === "first_order_id")?.key).toBe("foreign");
    expect(d.edges.map((e) => e.name)).toEqual(expect.arrayContaining(["first_order", "orders"]));
    expect(d.referencedBy.some((e) => e.from === "sales_line")).toBe(true);
  });
  it("resolves a semantic name and carries top values", () => {
    const d = describeEntity("products")!;
    expect(d.table).toBe("dim_sku");
    expect(d.topValues["category"]?.length).toBeGreaterThan(0);
    expect(d.topValues["category"]![0]!.count).toBeGreaterThan(0);
  });
});

describe("findValues (legacy values)", () => {
  it("exact, case and fuzzy", () => {
    expect(findValues("dim_sku.category", "Home Decor").matches[0]).toMatchObject({ value: "Home Decor", via: "exact" });
    expect(findValues("dim_sku.category", "home decor").matches[0]).toMatchObject({ value: "Home Decor", via: "case" });
    expect(findValues("dim_sku.category", "candles").matches[0]!.value).toBe("Candles & Fragrance");
  });
  it("a curated synonym on a traffic-source column", () => {
    const r = findValues("fact_web_event.utm_source", "insta");
    expect(r.matches[0]).toMatchObject({ value: "instagram", via: "synonym" });
  });
  it("a bare column searches every table that has it", () => {
    expect(findValues("utm_source", "google").matches[0]!.value).toBe("google");
  });
});

describe("findJoinPath on the graph", () => {
  it("keeps the curated and key lookups", () => {
    expect(findJoinPath("sales_line", "category")).toEqual({ table: "dim_sku", on: "sku_id" });
    expect(findJoinPath("sales_line", "is_first_order")).toEqual({ table: "order_facts", on: "txn_id" });
    expect(findJoinPath("v4_trading_day", "zone")).toEqual({ table: "dim_store", on: "store_id" });
  });
  it("no longer proposes a fan-out lookup (a product's many SKUs, a store's many monthly targets)", () => {
    expect(findJoinPath("product_facts", "category")).toBeNull();
    expect(findJoinPath("sales_line", "target_inr")).toBeNull();
    expect(findJoinPath("customer_facts", "link_source")).toBeNull();
  });
});

it("ENTITY_PATH_GRAMMAR names paths and pairs for the composer prompt", () => {
  expect(ENTITY_PATH_GRAMMAR).toContain("\"paths\"");
  expect(ENTITY_PATH_GRAMMAR).toContain("\"pairs\"");
});

describe("brand mode: the overlay's value dictionary", () => {
  afterEach(() => {
    delete process.env["MUNIM_BRAND_DIR"];
    vi.resetModules();
  });
  it("finds a stored spelling through clusters and synonyms, with counts", async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "entity-graph-brand-"));
    copyFileSync(path.resolve(import.meta.dirname, "../../../../test-fixtures/brand-shopify/brand.json"), path.join(dir, "brand.json"));
    writeFileSync(path.join(dir, "semantic_overlay.json"), JSON.stringify({
      version: 1,
      column_values: {
        "customer_facts.first_order_utm_source": ["direct", "facebook", "meta", "ig"],
        "dim_sku.category": ["DIY kit", "Journals", "Journas"],
        "fact_order_line.discount_code": ["GG100", "August100", "AUGUST100"],
      },
      column_value_counts: {
        "customer_facts.first_order_utm_source": { direct: 1581, facebook: 1288, meta: 737, ig: 519 },
        "dim_sku.category": { "DIY kit": 423, Journals: 9, Journas: 1 },
        "fact_order_line.discount_code": { GG100: 1722, August100: 405, AUGUST100: 3 },
      },
      value_aliases: {
        "customer_facts.first_order_utm_source": { facebook: ["facebook", "meta"], instagram: ["ig"] },
        "dim_sku.category": { Journals: ["Journals", "Journas"] },
        "fact_order_line.discount_code": { August100: ["August100", "AUGUST100"] },
      },
    }));
    process.env["MUNIM_BRAND_DIR"] = dir;
    vi.resetModules();
    const { resetBrandCache } = await import("../../../lib/brand-profile.js");
    resetBrandCache?.();
    const eg = await import("./entity-graph.js");
    const ig = eg.findValues("customer_facts.first_order_utm_source", "instagram");
    expect(ig.matches[0]).toMatchObject({ value: "ig", count: 519, via: "synonym" });
    const fb = eg.findValues("customer_facts.first_order_utm_source", "facebook");
    expect(fb.matches.map((m) => m.value).slice(0, 2)).toEqual(["facebook", "meta"]);
    expect(eg.findValues("dim_sku.category", "journas").cluster).toEqual(["Journals", "Journas"]);
    const code = eg.findValues("fact_order_line.discount_code", "august100");
    expect(code.cluster).toEqual(["August100", "AUGUST100"]);
    expect(code.matches.map((m) => m.value)).toEqual(expect.arrayContaining(["August100", "AUGUST100"]));
    const { aliasesFor } = await import("../value-aliases.js");
    // a group is symmetric: any member finds the others (case-only twins are matched by the caller)
    expect(aliasesFor("dim_sku", "category", "Journas")).toContain("Journals");
    expect(aliasesFor("customer_facts", "first_order_utm_source", "meta")).toEqual(expect.arrayContaining(["facebook", "fb"]));
  });
});
