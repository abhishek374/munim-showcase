/**
 * Ask v2 retrieval, step 4: the knowledge graph's new nodes, business-function
 * tags, hybrid search (with synthetic vectors — no API call), the persisted
 * graph.db (write → read → describeEntity row counts) and the router's
 * functions key. The measured eval is eval/ask-munim/retrieval/ (run by
 * scripts/retrieval-eval.ts, never in CI: it needs graph.db and the API).
 */
import { afterEach, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  attachStoredVectors,
  buildKnowledgeGraph,
  embedText,
  knowledgeGraph,
  metricCandidates,
  resetKnowledgeGraph,
  retrievalBlock,
  retrieveForQuestion,
  searchKnowledge,
  semanticVersion,
  SAFETY_NET_METRICS,
  wideRetrieval,
} from "./knowledge-graph.js";
import { BUSINESS_FUNCTIONS, TABLE_FUNCTIONS, functionsForMetric, parseFunctions } from "./business-functions.js";
import { putQueryVector, textHash } from "./embeddings.js";
import { loadGraphDb, readGraphDb, resetGraphDb, tableStatsSync, writeGraphDb } from "./graph-db.js";
import { getEntityGraph, describeEntity } from "./entity-graph-adapter.js";
import { parseRolesReading, retrievalHints, rolesSchemaProperties, ROLES_ROUTER_SECTION } from "./router-roles.js";

afterEach(() => {
  resetKnowledgeGraph();
  resetGraphDb();
  delete process.env["MUNIM_GRAPH_DB"];
});

describe("the new nodes", () => {
  it("gotchas, sample questions (linked to a metric), aliases, conventions and unblockers are nodes", () => {
    const g = buildKnowledgeGraph();
    const kinds = new Set([...g.nodes.values()].map((n) => n.kind));
    for (const k of ["gotcha", "sample_question", "alias", "convention", "unblocker"] as const) expect(kinds.has(k)).toBe(true);
    expect(g.nodes.get("gotcha:customer_facts#4")?.text).toContain("FIRST-ORDER PRODUCT");
    const asks = g.edges.filter((e) => e.rel === "asks");
    expect(asks.length).toBeGreaterThan(10);
    for (const e of asks) expect(g.nodes.get(e.to)?.kind).toBe("metric");
    // A table's gotchas hang off the table.
    expect(g.edges.some((e) => e.rel === "warns" && e.from === "table:customer_facts" && e.to === "gotcha:customer_facts#4")).toBe(true);
  });

  it("a gotcha is retrievable and reaches the prompt block", () => {
    const hits = searchKnowledge("repeat rate by the product in the customer's first order", { kinds: ["gotcha"], limit: 3, mode: "bm25" });
    expect(hits.map((h) => h.node.id)).toContain("gotcha:customer_facts#4");
    const r = retrieveForQuestion("repeat rate by the product in the customer's first order", { mode: "bm25" });
    expect(r.gotchas.length).toBeGreaterThan(0);
    expect(retrievalBlock(r)).toContain("Gotchas that apply:");
  });

  it("the semantic version is stable for the same layer", () => {
    expect(semanticVersion(buildKnowledgeGraph())).toBe(semanticVersion(buildKnowledgeGraph()));
  });
});

describe("business-function tags", () => {
  it("every real table of the entity graph is declared, and every metric and table node is tagged", () => {
    const missing = Object.keys(getEntityGraph().tables).filter((t) => !TABLE_FUNCTIONS[t]);
    expect(missing).toEqual([]);
    for (const n of knowledgeGraph().nodes.values()) {
      if (n.kind === "metric" || n.kind === "table") expect(n.functions.length, n.id).toBeGreaterThan(0);
    }
  });

  it("a metric's name wins over its table (a discount metric on a sales table is finance)", () => {
    expect(functionsForMetric("sales_sku_day", "sku_discount_rate_pct")).toContain("finance");
    expect(functionsForMetric("customer_facts", "repeat_rate")).toEqual(["customers"]);
  });

  it("the model's list is validated: known functions only, at most two", () => {
    expect(parseFunctions(["Customers", "nonsense", "finance", "sales"])).toEqual(["customers", "finance"]);
    expect(parseFunctions("web funnel")).toEqual(["web_funnel"]);
    expect(parseFunctions(undefined)).toEqual([]);
  });

  it("narrow puts the question's function first and falls back wide when too little fits", () => {
    const q = "discount by product category";
    const narrowed = searchKnowledge(q, { kinds: ["metric"], limit: 5, mode: "bm25", functions: ["finance"], functionMode: "narrow" });
    expect(narrowed[0]!.node.functions).toContain("finance");
    // A function nothing matches keeps the wide list.
    const scope = { kinds: ["metric" as const], limit: 5, mode: "bm25" as const, tables: ["customer_facts"] };
    const wide = searchKnowledge("repeat customers", scope);
    const none = searchKnowledge("repeat customers", { ...scope, functions: ["web_funnel"], functionMode: "narrow" });
    expect(wide.length).toBeGreaterThan(0);
    expect(none.map((h) => h.node.id)).toEqual(wide.map((h) => h.node.id));
  });
});

describe("hybrid search", () => {
  function unit(i: number, dims = 8): Float32Array {
    const v = new Float32Array(dims);
    v[i] = 1;
    return v;
  }

  it("embed ranks by the stored vectors; hybrid falls back to full text when the question has no vector", () => {
    const g = knowledgeGraph();
    const target = "metric:customer_facts.median_days_to_second_order";
    const stored = new Map([...g.nodes.values()].map((n) => [n.id, { hash: textHash(embedText(n)), vec: unit(n.id === target ? 0 : 1) }]));
    expect(attachStoredVectors(g, stored)).toBe(g.nodes.size);
    const q = "zebra quantum lighthouse";
    putQueryVector(q, unit(0));
    expect(metricCandidates(q, 1, { mode: "embed" })[0]).toMatchObject({ table: "customer_facts", metric: "median_days_to_second_order" });
    // hybrid fuses both lists: the embedding's first is near the top
    expect(metricCandidates(q, 3, { mode: "hybrid" }).map((m) => m.metric)).toContain("median_days_to_second_order");
    // no question vector → full text, the same order as bm25
    const other = "repeat rate by first order category";
    expect(metricCandidates(other, 5, { mode: "hybrid" })).toEqual(metricCandidates(other, 5, { mode: "bm25" }));
  });

  it("a stored vector whose text changed is not used", () => {
    const g = knowledgeGraph();
    const stored = new Map([...g.nodes.values()].map((n) => [n.id, { hash: "stale", vec: unit(0) }]));
    expect(attachStoredVectors(g, stored)).toBe(0);
  });

  it("a near or none fit retrieves deeper", () => {
    const q = "net sales";
    expect(retrieveForQuestion(q, { mode: "bm25", fit: "none" }).metrics.length).toBeGreaterThan(retrieveForQuestion(q, { mode: "bm25", fit: "exact" }).metrics.length);
  });
});

describe("graph.db", () => {
  it("writes, reads back vectors and row counts, and describeEntity carries the counts", async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "kg-"));
    const file = path.join(dir, "graph.db");
    try {
      const vec = Float32Array.from([0.6, 0.8]);
      await writeGraphDb(file, {
        meta: { semantic_version: "s1", data_version: "d1" },
        nodes: [{ id: "table:customer_facts", kind: "table", label: "customer_facts", table: "customer_facts", text: "customers", functions: ["customers"], textHash: "h1" }],
        edges: [{ from: "table:customer_facts", to: "metric:customer_facts.repeat_rate", rel: "has_metric" }],
        vectors: new Map([["table:customer_facts", { hash: "h1", vec }]]),
        embedModel: "m",
        embedDims: 2,
        stats: new Map([["customer_facts", { rows: 9214, distinctKeys: { customer_id: 9214 }, profiledAt: "2026-10-04" }]]),
        statsDataVersion: "d1",
      });
      const db = await readGraphDb(file);
      expect(db?.meta["semantic_version"]).toBe("s1");
      expect(db?.embedModel).toBe("m");
      expect(Array.from(db!.vectors.get("table:customer_facts")!.vec)).toEqual([expect.closeTo(0.6, 5), expect.closeTo(0.8, 5)]);
      process.env["MUNIM_GRAPH_DB"] = file;
      await loadGraphDb();
      expect(tableStatsSync("customer_facts")).toEqual({ rows: 9214, distinctKeys: { customer_id: 9214 }, profiledAt: "2026-10-04" });
      expect(describeEntity("customer_facts")?.stats?.rows).toBe(9214);
    } finally {
      resetGraphDb();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("a missing file reads as null", async () => {
    expect(await readGraphDb(path.join(os.tmpdir(), "no-such-graph.db"))).toBeNull();
  });
});

describe("the safety net: fit none retrieves wide", () => {
  const Q = "Which discount code costs us the most in discount per repeat customer it creates?";

  it("functions off, the top 30 metrics, deterministic", () => {
    const narrow = retrieveForQuestion(Q, { fit: "none", functions: ["marketing"], mode: "bm25", functionMode: "narrow" });
    const wide = wideRetrieval(Q);
    expect(SAFETY_NET_METRICS).toBe(30);
    expect(narrow.metrics.length).toBeLessThan(wide.metrics.length);
    expect(wide.metrics.length).toBe(30);
    // Wide is not narrowed to the router's function: a metric outside "marketing" ranks in it.
    expect(wide.metrics.some((m) => !functionsForMetric(m.table, m.metric).includes("marketing"))).toBe(true);
    expect(wideRetrieval(Q).metrics).toEqual(wide.metrics);
  });

  it("the router's searchTerms join the query", () => {
    const plain = wideRetrieval("which code is the worst");
    const withTerms = wideRetrieval("which code is the worst", "discount code repeat customers second order");
    const refs = (r: typeof plain) => r.metrics.map((m) => `${m.table}.${m.metric}`);
    expect(refs(withTerms)).not.toEqual(refs(plain));
    expect(refs(withTerms).some((r) => /repeat/.test(r))).toBe(true);
  });
});

describe("the router's functions key", () => {
  it("is in the section and the schema, parsed and handed to retrieval", () => {
    expect(ROLES_ROUTER_SECTION).toContain("- functions:");
    for (const f of BUSINESS_FUNCTIONS) expect(ROLES_ROUTER_SECTION).toContain(`"${f}"`);
    expect(rolesSchemaProperties()).toHaveProperty("functions");
    const r = parseRolesReading({ fit: "near", candidates: [], window: "all history", windowStated: false, grain: "customer", measure: "m", driver: "none", difficulty: "hard", functions: ["customers", "bogus"], searchTerms: "repeat rate" });
    expect(r?.functions).toEqual(["customers"]);
    // Rewrite is off by default (ASK_RETRIEVAL_REWRITE): its terms are not taken.
    expect(r?.searchTerms).toBeUndefined();
    expect(retrievalHints(r)).toEqual({ functions: ["customers"], fit: "near" });
  });
});
