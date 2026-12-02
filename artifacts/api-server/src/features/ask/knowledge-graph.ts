/**
 * Ask v2 (workstream C) — the semantic knowledge graph: retrieval instead of a
 * giant prompt.
 *
 * The planner used to carry the whole semantic layer in one 128K-character
 * prompt (ask-workflow-diagnosis.md §2: 15 of 34 tables NOT COMPUTABLE for the
 * brand, the derived grammar at 91% depth, key columns hidden). The idea is
 * borrowed from code-review-graph: build a graph once and QUERY it per
 * question instead of loading everything.
 *
 *   nodes  table (REAL table, with its useWhen) · column · metric · value · join
 *          · gotcha (a table's gotchas and always-filter; the brand overlay's
 *            gotchas) · sample_question (linked to the metric it asks for) ·
 *            alias (value aliases, spelling clusters and category mappings) ·
 *            context (the business context, every number stripped) ·
 *            convention (the answer conventions) · unblocker (what would make a
 *            NOT COMPUTABLE metric computable)
 *   edges  table —has→ column · table —has→ metric · metric —reads→ column ·
 *          column —holds→ value · table —join→ table (keys + cardinality) ·
 *          table —warns→ gotcha · sample_question —asks→ metric ·
 *          column —aliases→ alias · metric —unblocked_by→ unblocker
 *   tags   every node carries business functions (business-functions.ts):
 *          sales, customers, product, marketing, inventory, web_funnel, finance
 *   search three modes (step 4 retrieval eval, eval/ask-munim/retrieval/):
 *          bm25   — full text over each node's text, light stemming and a
 *                   small business-synonym table (the v1 search);
 *          embed  — cosine over Gemini embeddings (graph.db, built at
 *                   gen:knowledge-graph time; the question embedded once);
 *          hybrid — reciprocal-rank fusion of the two.
 *          The router's question function boosts (or narrows to) the nodes
 *          of that function, falling back wide when nothing fits; its
 *          searchTerms (the question in Munim's words) are added to the query;
 *          a near / none fit retrieves deeper.
 *
 * The in-memory graph is always built from the live semantic layer (the
 * source of truth); graph.db (graph-db.ts) supplies the node vectors whose
 * text is unchanged and the profiled row counts. No graph.db, no key or a
 * failed embedding call → full-text search, never an error.
 *
 * Deterministic: the same question (and the same stored vectors) always
 * retrieves the same block.
 */
import { brandProxy, brandState } from "../../lib/brand-context.js";
import { SEMANTIC_LAYER, isComputable, rawTableName, type MetricDef, type MetricSpec, type TableDef } from "./semantic-layer/schema.js";
import { columnValuesFor } from "./column-values.js";
import { getEntityGraph, realTable, resolveJoinPath, type EntityEdge } from "./entity-graph-adapter.js";
import { getBrand } from "../../lib/brand-profile.js";
import { BUSINESS_CONTEXT, qualitativeContext } from "./business-context.js";
import { spellingGroups } from "./semantic-layer/value-dictionary.js";
import { BASE_MEDIUM_ALIASES, BASE_VALUE_ALIASES } from "./value-aliases.js";
import { functionsForMetric, functionsForPart, functionsForTable, functionsForText, type BusinessFunction } from "./business-functions.js";
import { cachedQueryVector, dot, embedQuery, embeddingsAvailable, textHash, EMBED_MODEL } from "./embeddings.js";
import { loadGraphDb } from "./graph-db.js";

export type NodeKind = "table" | "column" | "metric" | "value" | "join" | "gotcha" | "sample_question" | "alias" | "context" | "convention" | "unblocker";

export interface KgNode {
  id: string;
  kind: NodeKind;
  label: string;
  /** The searchable text (tokenised once at build; embedded at gen:knowledge-graph). */
  text: string;
  /** REAL table for table/column/value/join/gotcha nodes; the semantic table for a metric; "brand" / "" for brand-wide nodes. */
  table: string;
  /** metric nodes: whether the loaded brand can compute it. */
  computable?: boolean;
  /** Business functions (business-functions.ts); [] = neutral (conventions). */
  functions: BusinessFunction[];
  data?: Record<string, unknown>;
  /** The stored embedding, when graph.db holds one for this exact text. */
  vec?: Float32Array;
}

export interface KgEdge {
  from: string;
  to: string;
  rel: "has_column" | "has_metric" | "reads" | "holds" | "joins" | "warns" | "asks" | "aliases" | "unblocked_by";
}

export interface KgHit {
  node: KgNode;
  score: number;
}

export interface KnowledgeGraph {
  nodes: Map<string, KgNode>;
  edges: KgEdge[];
  /** token → node ids (inverted index) */
  index: Map<string, Map<string, number>>;
  docLen: Map<string, number>;
  avgLen: number;
  /** Nodes carrying a stored vector (0 = full text only). */
  embedded: number;
}

/** The text a node is embedded (and hashed) from. */
export function embedText(n: Pick<KgNode, "kind" | "label" | "text">): string {
  return `${n.kind.replace(/_/g, " ")}: ${n.label.replace(/[_.=]/g, " ")}\n${n.text}`.slice(0, 2000);
}

// ── Configuration ────────────────────────────────────────────────────────────

export type RetrievalMode = "bm25" | "embed" | "hybrid";
export type FunctionMode = "off" | "boost" | "narrow";

/**
 * ASK_RETRIEVAL: bm25 | embed | hybrid. Default hybrid, from the step-4
 * retrieval eval (eval/ask-munim/retrieval/, 135 queries, PilotStore brand):
 * mean recall@5 / @10 / MRR over metrics, tables and gotchas — BM25 0.665 /
 * 0.826 / 0.535, embeddings 0.777 / 0.899 / 0.642, hybrid 0.776 / 0.897 /
 * 0.651; with the router's function tags (narrow) hybrid is 0.799 / 0.912 /
 * 0.655, the best of every configuration, in legacy mode too.
 */
export const RETRIEVAL_MODE: RetrievalMode = (["bm25", "embed", "hybrid"] as const).find((m) => m === process.env["ASK_RETRIEVAL"]) ?? "hybrid";
/** ASK_RETRIEVAL_FUNCTIONS: off | boost | narrow — how the router's question function is used (narrow: eval above). */
export const FUNCTION_MODE: FunctionMode = (["off", "boost", "narrow"] as const).find((m) => m === process.env["ASK_RETRIEVAL_FUNCTIONS"]) ?? "narrow";
/** How long a question's embedding may take before retrieval goes full-text only. */
const EMBED_TIMEOUT_MS = Number(process.env["ASK_RETRIEVAL_EMBED_TIMEOUT_MS"] ?? 1500);
/** A node of the question's function scores (1 + boost) times its own score. */
const FUNCTION_BOOST = 0.3;
/** Reciprocal-rank fusion constant (the usual 60). */
const RRF_K = 60;
/**
 * A sample question may lift its linked metric to this share of its own
 * score. Off (0) by default: in the step-4 eval a 0.8 lift moved recall@10 up
 * by under 0.01 and cost R@5 and MRR (the links are full-text guesses).
 */
const SAMPLE_LIFT = Number(process.env["ASK_RETRIEVAL_SAMPLE_LIFT"] ?? 0);

// ── Text ─────────────────────────────────────────────────────────────────────

/** Business words that name the same thing — query-side expansion only. */
const SYNONYMS: Record<string, string[]> = {
  revenue: ["sales"],
  turnover: ["sales"],
  returning: ["repeat"],
  repeat: ["returning"],
  loyal: ["repeat"],
  aov: ["average", "order", "value"],
  basket: ["order"],
  bill: ["order", "txn"],
  bought: ["order", "sales"],
  buy: ["order", "sales"],
  customer: ["customers"],
  shopper: ["customer"],
  product: ["sku", "title"],
  item: ["sku", "product"],
  code: ["discount"],
  coupon: ["discount", "code"],
  promo: ["discount"],
  utm: ["source"],
  instagram: ["utm", "source"],
  google: ["utm", "source"],
  traffic: ["utm", "source"],
  category: ["product", "type"],
  type: ["category"],
  first: ["first"],
  second: ["repeat", "order"],
  days: ["gap", "date"],
  time: ["gap", "date"],
  together: ["co", "occurrence", "pair"],
  pair: ["co", "occurrence"],
  refund: ["return", "refunded"],
  return: ["refund"],
  units: ["qty", "quantity"],
  quantity: ["qty", "units"],
  lapsed: ["last", "order", "date"],
};

const STOP = new Set(["the", "a", "an", "of", "and", "or", "to", "in", "on", "for", "by", "with", "is", "are", "was", "were", "what", "which", "how", "do", "does", "did", "our", "we", "us", "it", "that", "this", "from", "at", "as", "be", "most", "more", "than", "per", "each", "much", "many", "who", "when", "why", "have", "has", "not", "but", "they", "them", "their", "its"]);

function stem(w: string): string {
  if (w.length > 4 && w.endsWith("ies")) return `${w.slice(0, -3)}y`;
  if (w.length > 4 && w.endsWith("es") && /(ch|sh|x|ss)es$/.test(w)) return w.slice(0, -2);
  if (w.length > 3 && w.endsWith("s") && !w.endsWith("ss")) return w.slice(0, -1);
  if (w.length > 5 && w.endsWith("ing")) return w.slice(0, -3);
  if (w.length > 4 && w.endsWith("ed")) return w.slice(0, -2);
  return w;
}

export function tokenize(text: string): string[] {
  return (text.toLowerCase().match(/[a-z0-9₹%]+/g) ?? []).filter((w) => !STOP.has(w)).map(stem);
}

function queryTokens(q: string): string[] {
  const base = tokenize(q);
  const out = new Set(base);
  for (const raw of q.toLowerCase().match(/[a-z]+/g) ?? []) {
    for (const s of SYNONYMS[raw] ?? SYNONYMS[stem(raw)] ?? []) out.add(stem(s));
  }
  return [...out];
}

// ── Conventions (the answer rules a question can need, as retrievable nodes) ─

/** One node each. Neutral (no function): any question may need them. */
export const CONVENTIONS: readonly { key: string; text: string }[] = [
  { key: "as_of", text: "\"As of\", \"today\", \"yesterday\", \"this week\" and \"last week\" anchor on the latest day of data on record, never the wall clock." },
  { key: "default_window", text: "A question that names no window: all history for a customer, lifecycle, cohort, basket or ranking question; the latest 30 days only for a plain level of sales, orders or traffic. State the default window used." },
  { key: "elapsed_days", text: "\"Within N days\" and \"days between\" count elapsed days from the first event (date difference), stated as days." },
  { key: "rate_base", text: "A rate or share always carries its base: the numerator and the denominator count beside the percentage (repeat customers ÷ customers)." },
  { key: "no_invented_thresholds", text: "No invented thresholds or minimum bases: a ranking keeps every row unless the question names a minimum (\"minimum 30 customers\")." },
  { key: "driver_senses", text: "A driver has two senses: a LEVEL driver is contribution and share of the total; a CHANGE driver is the Δ value between two periods (default), share of the change, Δ share in points, or own growth with a minimum base. Show both periods' levels." },
  { key: "code_cost", text: "The cost or discount of a discount code is what it gave on ALL the orders it was used on, unless the question says the first order; a cost per repeat customer with zero repeat customers ranks worst, never dropped." },
  { key: "net_vs_tax", text: "Net sales are after discounts and before tax and refunds; say net vs incl. tax, and units vs rupees, when the question leaves it open." },
];

// ── Build ────────────────────────────────────────────────────────────────────

const clip = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);

function specColumns(s: MetricSpec, out: Set<string> = new Set()): Set<string> {
  if (s.kind === "simple") {
    out.add(s.column);
    for (const f of s.filters ?? []) out.add(f.column);
  } else if (s.kind === "ratio") {
    specColumns(s.numerator, out);
    specColumns(s.denominator, out);
  }
  return out;
}

function realOf(t: TableDef): string | null {
  return t.realSource ? rawTableName(t.realSource) : null;
}

const words = (s: string) => s.replace(/_/g, " ");

function bm25Index(nodes: Map<string, KgNode>): Pick<KnowledgeGraph, "index" | "docLen" | "avgLen"> {
  const index = new Map<string, Map<string, number>>();
  const docLen = new Map<string, number>();
  for (const n of nodes.values()) {
    const toks = tokenize(`${n.label.replace(/[_.=]/g, " ")} ${n.text}`);
    docLen.set(n.id, toks.length);
    for (const tok of toks) {
      const posting = index.get(tok) ?? new Map<string, number>();
      posting.set(n.id, (posting.get(n.id) ?? 0) + 1);
      index.set(tok, posting);
    }
  }
  const avgLen = [...docLen.values()].reduce((a, b) => a + b, 0) / Math.max(1, docLen.size);
  return { index, docLen, avgLen };
}

function bm25Scores(g: Pick<KnowledgeGraph, "index" | "docLen" | "avgLen" | "nodes">, query: string): Map<string, number> {
  const toks = queryTokens(query);
  const N = g.nodes.size;
  const k1 = 1.2;
  const b = 0.75;
  const scores = new Map<string, number>();
  for (const tok of toks) {
    const posting = g.index.get(tok);
    if (!posting) continue;
    const idf = Math.log(1 + (N - posting.size + 0.5) / (posting.size + 0.5));
    for (const [id, tf] of posting) {
      const len = g.docLen.get(id) ?? 1;
      scores.set(id, (scores.get(id) ?? 0) + idf * ((tf * (k1 + 1)) / (tf + k1 * (1 - b + (b * len) / g.avgLen))));
    }
  }
  return scores;
}

export function buildKnowledgeGraph(): KnowledgeGraph {
  const nodes = new Map<string, KgNode>();
  const edges: KgEdge[] = [];
  const put = (n: KgNode) => {
    if (!nodes.has(n.id)) nodes.set(n.id, n);
  };
  const samples: { id: string; table: string | null }[] = [];
  for (const t of Object.values(SEMANTIC_LAYER.tables)) {
    if (t.hidden) continue;
    const real = realOf(t) ?? t.name;
    const tid = `table:${real}`;
    const prev = nodes.get(tid);
    const tText = `${words(real)} ${words(t.name)} ${t.grain} ${t.useWhen} ${clip(t.description, 300)}`;
    if (prev) prev.text += ` ${tText}`;
    else put({ id: tid, kind: "table", label: real, text: tText, table: real, functions: functionsForTable(real), data: { semanticNames: [t.name], grain: t.grain, dateColumn: t.dateColumn } });
    if (prev) (prev.data!["semanticNames"] as string[]).push(t.name);
    for (const c of t.columns) {
      const cid = `column:${real}.${c.name}`;
      put({ id: cid, kind: "column", label: `${real}.${c.name}`, text: `${words(c.name)} ${c.meaning}`, table: real, functions: functionsForPart(real, c.name), data: { type: c.type, meaning: c.meaning } });
      edges.push({ from: tid, to: cid, rel: "has_column" });
      const cv = columnValuesFor(t, c.name);
      for (const v of cv?.values.slice(0, 60) ?? []) {
        const vid = `value:${real}.${c.name}=${v}`;
        put({ id: vid, kind: "value", label: `${real}.${c.name} = ${v}`, text: v, table: real, functions: functionsForPart(real, c.name), data: { column: c.name, value: v } });
        edges.push({ from: cid, to: vid, rel: "holds" });
      }
    }
    for (const m of t.metrics) {
      const mid = `metric:${t.name}.${m.name}`;
      const fns = functionsForMetric(real, m.name);
      put({
        id: mid,
        kind: "metric",
        label: `${t.name}.${m.name}`,
        text: `${words(m.name)} ${m.displayName} ${m.formulaDescription} ${(m.gotchas ?? []).join(" ")}`,
        table: t.name,
        computable: isComputable(m),
        functions: fns,
        data: { metric: m.name, displayName: m.displayName, unit: m.unit, formula: clip(m.formulaDescription, 200), real },
      });
      edges.push({ from: tid, to: mid, rel: "has_metric" });
      for (const col of specColumns(m.spec)) edges.push({ from: mid, to: `column:${real}.${col}`, rel: "reads" });
      if (m.spec.kind === "not_computable") {
        const uid = `unblocker:${t.name}.${m.name}`;
        put({
          id: uid,
          kind: "unblocker",
          label: `${t.name}.${m.name} not computable`,
          text: `${m.displayName} is not computable: ${m.spec.reason} What would unblock it: ${m.spec.unblockedBy}`,
          table: t.name,
          functions: fns,
          data: { metric: m.name, displayName: m.displayName, unblockedBy: m.spec.unblockedBy },
        });
        edges.push({ from: mid, to: uid, rel: "unblocked_by" });
      }
    }
    // A table's always-filter and gotchas: the mistakes a new analyst makes with it.
    const gotchas = [...(t.alwaysFilter ? [`ALWAYS FILTER: ${t.alwaysFilter}`] : []), ...(t.gotchas ?? [])];
    gotchas.forEach((g, i) => {
      const gid = `gotcha:${t.name}#${i}`;
      put({ id: gid, kind: "gotcha", label: `${t.name} gotcha`, text: g, table: real, functions: functionsForPart(real, g), data: { semantic: t.name } });
      edges.push({ from: tid, to: gid, rel: "warns" });
    });
    (t.sampleQuestions ?? []).forEach((q, i) => {
      const sid = `sample:${t.name}#${i}`;
      put({ id: sid, kind: "sample_question", label: `${t.name} sample question`, text: q, table: real, functions: functionsForTable(real), data: { semantic: t.name } });
      samples.push({ id: sid, table: t.name });
    });
  }
  for (const je of getEntityGraph().edges) {
    const jid = `join:${je.id}`;
    put({
      id: jid,
      kind: "join",
      label: joinLabel(je),
      text: `${words(je.from)} ${words(je.to)} ${words(je.name)} ${je.on.map((o) => `${o.left} ${o.right}`).join(" ")}`,
      table: je.from,
      functions: [...new Set([...functionsForTable(je.from).slice(0, 1), ...functionsForTable(je.to).slice(0, 1)])],
      data: { edge: je },
    });
    edges.push({ from: `table:${je.from}`, to: jid, rel: "joins" }, { from: jid, to: `table:${je.to}`, rel: "joins" });
  }
  addBrandContext(nodes, edges, put, samples);
  for (const c of CONVENTIONS) put({ id: `convention:${c.key}`, kind: "convention", label: `convention ${words(c.key)}`, text: c.text, table: "", functions: [] });
  const idx = bm25Index(nodes);
  linkSampleQuestions({ nodes, ...idx }, samples, edges);
  return { nodes, edges, ...idx, embedded: 0 };
}

/** The brand overlay's gotchas, sample questions and value aliases, the business context and the base aliases. */
function addBrandContext(nodes: Map<string, KgNode>, edges: KgEdge[], put: (n: KgNode) => void, samples: { id: string; table: string | null }[]): void {
  const brand = getBrand();
  const overlay = brand?.overlay ?? null;
  (overlay?.gotchas ?? []).forEach((g, i) => put({ id: `gotcha:brand#${i}`, kind: "gotcha", label: "brand gotcha", text: g, table: "brand", functions: functionsForText(g) }));
  (overlay?.sample_questions ?? []).forEach((q, i) => {
    const id = `sample:brand#${i}`;
    put({ id, kind: "sample_question", label: "brand sample question", text: q, table: "brand", functions: functionsForText(q) });
    samples.push({ id, table: null });
  });
  // Value aliases: the spelling clusters and synonyms (brand overlay, or the
  // legacy generated groups) — a category column's groups are its category mapping.
  const groups = spellingGroups();
  for (const key of Object.keys(groups).sort()) {
    const [table, column] = [key.slice(0, key.indexOf(".")), key.slice(key.indexOf(".") + 1)];
    for (const [canonical, members] of Object.entries(groups[key] ?? {})) {
      const id = `alias:${key}=${canonical}`;
      put({
        id,
        kind: "alias",
        label: `${key} = ${canonical}`,
        text: `${words(column)} ${canonical} also stored as ${members.filter((m) => m !== canonical).join(", ")}`,
        table,
        functions: functionsForPart(table, column),
        data: { column: key, canonical, members, category: /category|product_type/.test(column) },
      });
      if (nodes.has(`column:${key}`)) edges.push({ from: `column:${key}`, to: id, rel: "aliases" });
    }
  }
  [...BASE_VALUE_ALIASES, ...BASE_MEDIUM_ALIASES].forEach((g, i) =>
    put({ id: `alias:base#${i}`, kind: "alias", label: `traffic source ${g[0]}`, text: `utm source medium ${g.join(", ")}`, table: "", functions: ["marketing"], data: { members: [...g] } }),
  );
  // The business context, as the prompts see it: every figure stripped.
  const lines: { section: string; text: string }[] = [];
  if (brand) {
    let section = "";
    for (const raw of qualitativeContext(brand.businessContext ?? "").split("\n")) {
      const h = raw.match(/^\s*#+\s*(.+)$/);
      if (h) section = h[1]!.trim();
      else if (/^\s*[-*]\s+\S/.test(raw)) lines.push({ section, text: raw.replace(/^\s*[-*]\s+/, "").trim() });
    }
  } else {
    const c = BUSINESS_CONTEXT;
    const legacy: [string, string[]][] = [
      ["identity", [c.identity]],
      ["mission", c.mission ? [c.mission] : []],
      ["key goals", c.keyGoals],
      ["key metrics", [c.keyMetrics]],
      ["key targets", c.keyTargets],
      ["expansion", c.expansion ? [c.expansion] : []],
      ["how decisions get made", c.thoughtProcess],
    ];
    for (const [section, texts] of legacy) for (const t of texts) lines.push({ section, text: qualitativeContext(t) });
  }
  lines
    .filter((l) => l.text.length > 12)
    .forEach((l, i) => put({ id: `context:${i}`, kind: "context", label: `business context ${l.section}`.trim(), text: l.text, table: "", functions: functionsForText(l.text), data: { section: l.section } }));
}

/**
 * Link each sample question to the metric it asks for: the best full-text
 * match among its table's metrics (any metric for a brand-wide question).
 * Deterministic, built once; a hit on the question lifts that metric.
 */
function linkSampleQuestions(g: Pick<KnowledgeGraph, "nodes" | "index" | "docLen" | "avgLen">, samples: { id: string; table: string | null }[], edges: KgEdge[]): void {
  for (const s of samples) {
    const node = g.nodes.get(s.id)!;
    const scores = bm25Scores(g, node.text);
    let best: KgNode | null = null;
    let bestScore = 0;
    for (const [id, sc] of scores) {
      const m = g.nodes.get(id)!;
      if (m.kind !== "metric" || (s.table && m.table !== s.table) || (!s.table && !m.computable)) continue;
      if (sc > bestScore || (sc === bestScore && best && id < best.id)) [best, bestScore] = [m, sc];
    }
    if (!best) continue;
    node.data = { ...(node.data ?? {}), metrics: [best.label] };
    node.functions = [...new Set([...best.functions, ...node.functions])];
    edges.push({ from: s.id, to: best.id, rel: "asks" });
  }
}

function joinLabel(je: EntityEdge): string {
  const card = je.cardinality === "many_to_one" ? "N:1" : je.cardinality === "one_to_one" ? "1:1" : "1:N";
  return `${je.from} -[${je.name}]-> ${je.to} on ${je.on.map((o) => (o.left === o.right ? o.left : `${o.left}=${o.right}`)).join(",")} (${card})`;
}

/** Every node's text hash and every edge, hashed: graph.db's semantic_version. */
export function semanticVersion(g: KnowledgeGraph): string {
  const parts: string[] = [];
  for (const n of [...g.nodes.values()].sort((a, z) => (a.id < z.id ? -1 : 1))) parts.push(`${n.id}|${textHash(embedText(n))}|${n.functions.join(",")}|${n.computable ?? ""}`);
  for (const e of g.edges) parts.push(`${e.from}>${e.rel}>${e.to}`);
  return textHash(parts.join("\n"));
}

// Per brand (multi-brand): each brand's graph is built from its own semantic
// layer, overlay and business context (lib/brand-context.ts).
const graphState = brandState(() => ({ graph: null as KnowledgeGraph | null }));

export function knowledgeGraph(): KnowledgeGraph {
  const st = graphState();
  st.graph ??= buildKnowledgeGraph();
  return st.graph;
}

/** Test hook. */
export function resetKnowledgeGraph(): void {
  graphState().graph = null;
  scoreCache.clear();
  vectorsTried_st().v = null;
}

// ── Stored vectors (graph.db) and the question's vector ──────────────────────

const vectorsTried_st = brandState(() => ({ v: null as Promise<number> | null })); // per brand (multi-brand)

/** Attach graph.db's vectors to the nodes whose embedded text is unchanged. Returns how many. */
export function attachStoredVectors(g: KnowledgeGraph, stored: Map<string, { hash: string; vec: Float32Array }>): number {
  let n = 0;
  for (const node of g.nodes.values()) {
    const sv = stored.get(node.id);
    if (sv && sv.hash === textHash(embedText(node))) {
      node.vec = sv.vec;
      n++;
    } else delete node.vec;
  }
  g.embedded = n;
  scoreCache.clear();
  return n;
}

/** Load graph.db once per process and attach its vectors (tests never do: VITEST). */
async function ensureVectors(): Promise<number> {
  if (process.env["VITEST"] && !process.env["ASK_RETRIEVAL_TEST_DB"]) return 0;
  const st = vectorsTried_st();
  st.v ??= (async () => {
    const db = await loadGraphDb();
    if (!db || (db.embedModel && db.embedModel !== EMBED_MODEL)) return 0;
    return attachStoredVectors(knowledgeGraph(), db.vectors);
  })().catch(() => 0);
  return st.v;
}

/** Hints a caller passes from the router's reading. */
export interface RetrievalHints {
  functions?: BusinessFunction[];
  /** The question in Munim's words (the router's rewrite). */
  terms?: string;
  fit?: "exact" | "near" | "none";
}

/** The query text search runs on: the question, plus the router's rewrite. */
export function queryText(question: string, terms?: string): string {
  const t = terms?.trim();
  return t ? `${question}\n${t}` : question;
}

/**
 * Before searching for a question: load the stored vectors and embed the
 * question (and its rewrite) once, within EMBED_TIMEOUT_MS. Never throws;
 * when anything is missing the search is full text.
 */
export async function prepareRetrieval(question: string, hints: RetrievalHints = {}, mode: RetrievalMode = RETRIEVAL_MODE): Promise<boolean> {
  const outcome = await prepareRetrievalOutcome(question, hints, mode);
  return outcome === "embedded" || outcome === "cached";
}

/**
 * What preparing the question's embedding came to (Ask determinism, 7-Oct-2026 —
 * recorded on the router's ledger row, ask-determinism.ts): "embedded" / "cached"
 * = hybrid retrieval has the vector; "timeout" = the embedding call lost the
 * EMBED_TIMEOUT_MS race and retrieval is keyword-only (BM25); "unavailable" (no
 * stored vectors or no key), "error" and "bm25-mode" are keyword-only too.
 */
export type EmbeddingOutcome = "embedded" | "cached" | "timeout" | "unavailable" | "error" | "bm25-mode";

export async function prepareRetrievalOutcome(question: string, hints: RetrievalHints = {}, mode: RetrievalMode = RETRIEVAL_MODE): Promise<EmbeddingOutcome> {
  if (mode === "bm25") return "bm25-mode";
  try {
    const n = await ensureVectors();
    if (!n || !embeddingsAvailable()) return "unavailable";
    const text = queryText(question, hints.terms);
    if (cachedQueryVector(text)) return "cached";
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<null>((res) => {
      timer = setTimeout(() => res(null), EMBED_TIMEOUT_MS);
      (timer as { unref?: () => void }).unref?.();
    });
    const v = await Promise.race([embedQuery(text), timeout]).finally(() => clearTimeout(timer));
    return v !== null ? "embedded" : "timeout";
  } catch {
    return "error";
  }
}

/** The retrieval a search for this question runs RIGHT NOW: "hybrid" when its vector is ready, else "bm25-only" (recorded per call, ask-determinism.ts). */
export function retrievalModeFor(question: string, hints: RetrievalHints = {}): "hybrid" | "embed" | "bm25-only" {
  if (RETRIEVAL_MODE === "bm25") return "bm25-only";
  try {
    return knowledgeGraph().embedded && cachedQueryVector(queryText(question, hints.terms)) ? RETRIEVAL_MODE : "bm25-only";
  } catch {
    return "bm25-only";
  }
}

// ── Query ────────────────────────────────────────────────────────────────────

export interface SearchOptions {
  kinds?: NodeKind[];
  limit?: number;
  /** Metric nodes the loaded brand cannot compute are dropped (default true). */
  computableOnly?: boolean;
  /** Restrict to these REAL tables (and semantic tables mapping to them). */
  tables?: string[];
  /** bm25 | embed | hybrid (default RETRIEVAL_MODE); embed/hybrid need the question's vector (prepareRetrieval), else bm25. */
  mode?: RetrievalMode;
  /** The question's business functions (the router's). */
  functions?: BusinessFunction[];
  /** boost (default FUNCTION_MODE) | narrow | off. */
  functionMode?: FunctionMode;
  /** The router's rewrite, added to the query. */
  terms?: string;
}

/** Scores over the WHOLE graph for one query text and mode (cached: one question searches several kinds). */
const scoreCache = brandProxy(() => new Map<string, Map<string, number>>(), new Map<string, Map<string, number>>()); // per brand (multi-brand)

function fusedScores(g: KnowledgeGraph, text: string, mode: RetrievalMode): { scores: Map<string, number>; mode: RetrievalMode } {
  const qv = mode !== "bm25" && g.embedded ? cachedQueryVector(text) : undefined;
  const eff: RetrievalMode = qv ? mode : "bm25";
  const key = `${eff}\u0000${text}`;
  const hit = scoreCache.get(key);
  if (hit) return { scores: hit, mode: eff };
  const lexical = bm25Scores(g, text);
  let scores: Map<string, number>;
  if (eff === "bm25") scores = lexical;
  else {
    const sem = new Map<string, number>();
    for (const n of g.nodes.values()) if (n.vec) sem.set(n.id, dot(qv!, n.vec));
    if (eff === "embed") scores = sem;
    else {
      // Reciprocal-rank fusion: each list ranks the whole graph.
      scores = new Map();
      const rank = (m: Map<string, number>) => [...m.entries()].sort((a, z) => z[1] - a[1] || (a[0] < z[0] ? -1 : 1)).map(([id]) => id);
      rank(lexical).forEach((id, i) => scores.set(id, (scores.get(id) ?? 0) + 1 / (RRF_K + i + 1)));
      rank(sem).forEach((id, i) => scores.set(id, (scores.get(id) ?? 0) + 1 / (RRF_K + i + 1)));
    }
  }
  // A sample question asks for its linked metric: the metric scores at least
  // 0.8 of the question's score.
  const lifted = new Map(scores);
  for (const e of SAMPLE_LIFT > 0 ? g.edges : []) {
    if (e.rel !== "asks") continue;
    const s = scores.get(e.from);
    if (s && s * SAMPLE_LIFT > (lifted.get(e.to) ?? 0)) lifted.set(e.to, s * SAMPLE_LIFT);
  }
  if (scoreCache.size > 200) scoreCache.clear();
  scoreCache.set(key, lifted);
  return { scores: lifted, mode: eff };
}

/** Search the graph. Ties break on id, so the order is deterministic. */
export function searchKnowledge(query: string, opts: SearchOptions = {}): KgHit[] {
  const g = knowledgeGraph();
  const { scores } = fusedScores(g, queryText(query, opts.terms), opts.mode ?? RETRIEVAL_MODE);
  const tableSet = opts.tables ? new Set(opts.tables.flatMap((t) => [t, realTable(t) ?? t])) : null;
  const computableOnly = opts.computableOnly !== false;
  const limit = opts.limit ?? 10;
  const fns = opts.functions?.length ? new Set(opts.functions) : null;
  const fmode = fns ? (opts.functionMode ?? FUNCTION_MODE) : "off";
  const hits: KgHit[] = [];
  const fitting = new Set<string>();
  for (const [id, score] of scores) {
    if (score <= 0) continue;
    const node = g.nodes.get(id)!;
    if (opts.kinds && !opts.kinds.includes(node.kind)) continue;
    if (computableOnly && node.kind === "metric" && !node.computable) continue;
    if (tableSet && !tableSet.has(node.table) && !(node.kind === "metric" && tableSet.has(String(node.data?.["real"])))) continue;
    const ofFunction = !!fns && node.functions.some((f) => fns.has(f));
    if (ofFunction || !node.functions.length) fitting.add(id);
    hits.push({ node, score: fmode === "boost" && ofFunction ? score * (1 + FUNCTION_BOOST) : score });
  }
  hits.sort((a, z) => z.score - a.score || a.node.id.localeCompare(z.node.id));
  if (fmode === "narrow") {
    // Narrow to the question's function (neutral nodes stay); fall back wide
    // when too little fits: the fitting nodes first, then the rest.
    const inFn = hits.filter((h) => fitting.has(h.node.id));
    if (inFn.length >= Math.min(limit, 3)) return [...inFn, ...hits.filter((h) => !fitting.has(h.node.id))].slice(0, limit);
  }
  return hits.slice(0, limit);
}

/** The nodes one edge away, optionally of some kinds. */
export function neighbors(id: string, kinds?: NodeKind[]): KgNode[] {
  const g = knowledgeGraph();
  const out: KgNode[] = [];
  for (const e of g.edges) {
    const other = e.from === id ? e.to : e.to === id ? e.from : null;
    if (!other) continue;
    const n = g.nodes.get(other);
    if (n && (!kinds || kinds.includes(n.kind)) && !out.includes(n)) out.push(n);
  }
  return out;
}

export interface MetricCandidate {
  table: string;
  metric: string;
  displayName: string;
  unit: string;
  formula: string;
  score: number;
}

function hintOpts(h: RetrievalHints): Pick<SearchOptions, "functions" | "terms"> {
  return { ...(h.functions?.length ? { functions: h.functions } : {}), ...(h.terms ? { terms: h.terms } : {}) };
}

/** The registered metrics nearest a question, computable for the brand, best first. */
export function metricCandidates(question: string, limit = 12, hints: RetrievalHints & Pick<SearchOptions, "mode" | "functionMode"> = {}): MetricCandidate[] {
  return searchKnowledge(question, { kinds: ["metric"], limit, ...hintOpts(hints), ...(hints.mode ? { mode: hints.mode } : {}), ...(hints.functionMode ? { functionMode: hints.functionMode } : {}) }).map(({ node, score }) => ({
    table: node.table,
    metric: String(node.data?.["metric"]),
    displayName: String(node.data?.["displayName"]),
    unit: String(node.data?.["unit"]),
    formula: String(node.data?.["formula"]),
    score: Math.round(score * 10000) / 10000,
  }));
}

/**
 * Adaptive depth for the router's candidates (the fit is not known yet): when
 * the best match is not clearly ahead of the rest — a near or no fit is
 * likely — the router judges more candidates.
 */
export function adaptiveCandidateCount(question: string, base: number, wide: number): number {
  const lexical = metricCandidates(question, 2, { mode: "bm25" });
  if (lexical.length < 2) return wide;
  const g = knowledgeGraph();
  if (RETRIEVAL_MODE !== "bm25" && g.embedded && cachedQueryVector(question)) {
    // With vectors: the full-text and the embedding searches agree on the best metric.
    const semantic = metricCandidates(question, 1, { mode: "embed" });
    return semantic[0] && `${semantic[0].table}.${semantic[0].metric}` === `${lexical[0]!.table}.${lexical[0]!.metric}` ? base : wide;
  }
  return lexical[0]!.score >= lexical[1]!.score * 1.25 ? base : wide;
}

export interface Retrieval {
  metrics: MetricCandidate[];
  /** REAL tables, ranked by what the question touches (metrics' tables first). */
  tables: string[];
  /** "table.column — meaning" for the columns the question names. */
  columns: string[];
  /** "table.column = value" stored values the question names. */
  values: string[];
  /** Join paths between the ranked tables, as the system resolves them. */
  joins: string[];
  /** "table: gotcha" for the gotchas nearest the question (tables' and the brand's). */
  gotchas: string[];
}

export interface RetrieveOptions extends RetrievalHints {
  metrics?: number;
  columns?: number;
  values?: number;
  gotchas?: number;
  mode?: RetrievalMode;
  functionMode?: FunctionMode;
}

/**
 * What one question needs from the semantic layer: the nearest computable
 * metrics, the tables they and the question's columns sit on, the stored
 * values it names, the gotchas that apply and the system-resolved join paths
 * between those tables. A near or none fit retrieves deeper.
 */
export function retrieveForQuestion(question: string, opts: RetrieveOptions = {}): Retrieval {
  const deep = opts.fit === "near" || opts.fit === "none";
  const base: SearchOptions = { ...hintOpts(opts), ...(opts.mode ? { mode: opts.mode } : {}), ...(opts.functionMode ? { functionMode: opts.functionMode } : {}) };
  const metrics = searchKnowledge(question, { ...base, kinds: ["metric"], limit: opts.metrics ?? (deep ? 18 : 12) }).map(({ node, score }) => ({
    table: node.table,
    metric: String(node.data?.["metric"]),
    displayName: String(node.data?.["displayName"]),
    unit: String(node.data?.["unit"]),
    formula: String(node.data?.["formula"]),
    score: Math.round(score * 10000) / 10000,
  }));
  const live = liveTables();
  const colHits = searchKnowledge(question, { ...base, kinds: ["column"], limit: 60 })
    .filter((h) => live.has(h.node.table))
    .slice(0, opts.columns ?? (deep ? 20 : 14));
  // A stored value counts only when the question says it: every word of the
  // value is a word of the question (no synonyms, no partial numbers).
  const qWords = new Set(tokenize(question));
  const valHits = searchKnowledge(question, { kinds: ["value"], limit: 60, mode: "bm25" })
    .filter((h) => live.has(h.node.table))
    .filter((h) => {
      const vt = tokenize(String(h.node.data?.["value"] ?? ""));
      return vt.length > 0 && vt.some((w) => /[a-z]{3,}/.test(w)) && vt.every((w) => qWords.has(w));
    })
    .slice(0, opts.values ?? 8);
  const tableHits = searchKnowledge(question, { ...base, kinds: ["table"], limit: 12 }).filter((h) => live.has(h.node.table));
  const gotchaHits = searchKnowledge(question, { ...base, kinds: ["gotcha"], limit: 30 })
    .filter((h) => h.node.table === "brand" || live.has(h.node.table))
    .slice(0, opts.gotchas ?? (deep ? 6 : 4));
  const tables: string[] = [];
  const addTable = (t: string | null | undefined) => {
    if (t && !tables.includes(t)) tables.push(t);
  };
  for (const m of metrics.slice(0, 6)) addTable(realTable(m.table));
  for (const c of colHits) addTable(c.node.table);
  for (const t of tableHits) addTable(t.node.table);
  const joins: string[] = [];
  const top = tables.slice(0, deep ? 6 : 5);
  for (let i = 0; i < top.length; i++) {
    for (let j = 0; j < top.length; j++) {
      if (i === j) continue;
      const p = resolveJoinPath(top[i]!, top[j]!);
      if (p && p.steps.length && !p.fanOut && !joins.includes(p.note)) joins.push(p.note);
    }
  }
  return {
    metrics,
    tables,
    columns: colHits.map((h) => `${h.node.label} — ${clip(String(h.node.data?.["meaning"] ?? ""), 90)}`),
    values: valHits.map((h) => h.node.label),
    joins: joins.slice(0, 8),
    gotchas: gotchaHits.map((h) => `${h.node.table === "brand" ? "brand" : String(h.node.data?.["semantic"] ?? h.node.table)}: ${clip(h.node.text, 220)}`),
  };
}

/** How many registered metrics the composer's safety net lists. */
export const SAFETY_NET_METRICS = 30;

/**
 * The retrieval safety net (4-Oct-2026): when the router's fit is "none", the
 * composer's first step gets a WIDE retrieval — business functions off (a
 * question tagged "marketing" still sees the customer metrics), the router's
 * searchTerms added to the query, the top SAFETY_NET_METRICS metrics — so it
 * reuses a registered metric the narrow search missed before composing a
 * custom one. Code only: no extra LLM call.
 */
export function wideRetrieval(question: string, terms?: string): Retrieval {
  return retrieveForQuestion(question, { fit: "none", functionMode: "off", metrics: SAFETY_NET_METRICS, ...(terms?.trim() ? { terms: terms.trim() } : {}) });
}

/**
 * REAL tables worth retrieving from for the loaded brand: those behind a
 * semantic table with a computable metric, and dimension tables (lookups).
 */
function liveTables(): Set<string> {
  const out = new Set<string>();
  for (const t of Object.values(SEMANTIC_LAYER.tables)) {
    if (t.hidden) continue;
    const real = realOf(t) ?? t.name;
    if (t.layer === "dimension" || t.metrics.some(isComputable)) out.add(real);
  }
  return out;
}

/** The retrieval as a compact prompt block (a few thousand characters, never the whole layer). */
export function retrievalBlock(r: Retrieval): string {
  const lines: string[] = ["RETRIEVED FOR THIS QUESTION (the semantic knowledge graph's nearest nodes — not the whole layer):"];
  if (r.metrics.length) {
    lines.push("Registered metrics nearest the question (computable for this brand):");
    for (const m of r.metrics) lines.push(`  - ${m.table}.${m.metric} — ${m.displayName} [${m.unit}]: ${m.formula}`);
  }
  if (r.columns.length) {
    lines.push("Columns the question names:");
    for (const c of r.columns) lines.push(`  - ${c}`);
  }
  if (r.values.length) lines.push(`Stored values the question names: ${r.values.join("; ")}`);
  if (r.joins.length) {
    lines.push("Join paths between these tables (resolved by the system — N:1 lookups):");
    for (const j of r.joins) lines.push(`  - ${j}`);
  }
  if (r.gotchas?.length) {
    lines.push("Gotchas that apply:");
    for (const g of r.gotchas) lines.push(`  - ${g}`);
  }
  return lines.join("\n");
}

/** A metric definition by its semantic name ("table.metric"). */
export function metricDef(table: string, metric: string): MetricDef | undefined {
  return SEMANTIC_LAYER.tables[table]?.metrics.find((m) => m.name === metric);
}
