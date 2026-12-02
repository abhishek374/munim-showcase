/**
 * The entity graph (Ask v2, workstream B; contract: docs/features/entity-graph.md).
 *
 * A declared, machine-readable map of every REAL table: its grain and primary
 * key, the entities its key columns identify (with every alias an entity goes
 * by — an order is `order_id` on order_facts / fact_order_line, `txn_id` on
 * sales_line and `first_order_id` on customer_facts), the relationships
 * between tables WITH cardinality, the date column and the metrics computed
 * from it. The system resolves join paths from it; a model names endpoints or
 * entity paths ("customer.first_order.product_title"), never join keys.
 *
 * Built from three sources:
 *   1. ENTITY_KEYS below — per real table, the grain, primary key and foreign
 *      keys (the only hand-declared part; one line per key column);
 *   2. the semantic layer (schema.ts) — layer, date column, metrics, columns;
 *   3. CURATED_EDGES (non-key joins) and REVIEWED_EDGES (proposals from
 *      `scripts/discover_join_keys.py` a person accepted).
 * Edges are GENERATED from the keys: a foreign key is a many-to-one edge to
 * the entity's home table, and (where named) the reverse one-to-many edge.
 *
 * Exported as JSON for the data service (artifacts/data-service/semantic/
 * entity_graph.json, `pnpm gen:entity-graph`; `pnpm check:entity-graph` fails
 * while it is stale). The derived-query compiler resolves entity paths from
 * that file with the same rules as resolveJoinPath here.
 *
 * Lazy: nothing is built at import, so schema.ts may import findJoinPath from
 * here without an evaluation cycle.
 */
import { brandProxy, brandState } from "../../../lib/brand-context.js";
import { SEMANTIC_LAYER, rawTableName, type TableDef, type DataLayer } from "./schema.js";
import { COLUMN_VALUES } from "./column-values-source.js";
import { columnValueCounts, spellingGroups } from "./value-dictionary.js";
import { aliasesFor } from "../value-aliases.js";
import { tableStatsSync, type TableStats } from "../graph-db.js";

// ── Contract types ───────────────────────────────────────────────────────────

export type Cardinality = "many_to_one" | "one_to_one" | "one_to_many";

export interface Cond {
  column: string;
  op: "eq";
  value: string | number | boolean;
}

export interface EntityKey {
  column: string;
  entity: string;
  role: "primary" | "foreign";
  /** Role name when a table points at the entity in a special way ("first_order"). */
  as?: string;
}

export interface EntityTable {
  table: string;
  semanticNames: string[];
  layer: DataLayer | null;
  grain: { entity: string; key: string[] };
  primaryKey: string[];
  keys: EntityKey[];
  dateColumn: string | null;
  /** The filter the primary key is unique under (dim_sku: is_current = true). */
  uniqueWhere?: Cond[];
  metrics: string[];
}

export interface EntityEdge {
  id: string;
  from: string;
  to: string;
  /** The path segment that walks this edge. */
  name: string;
  on: { left: string; right: string }[];
  cardinality: Cardinality;
  where?: Cond[];
  source: "entity" | "curated" | "reviewed";
  /**
   * A one-to-many edge that is the entity's canonical children (an order's
   * lines, a customer's orders): when a column is reachable only through a
   * fan-out, a preferred edge is tried before any other (an order's returns).
   */
  preferred?: true;
  note?: string;
}

export interface EntityGraph {
  version: 1;
  entities: Record<string, { table: string; key: string; aliases: string[] }>;
  tables: Record<string, EntityTable>;
  edges: EntityEdge[];
}

export interface JoinStep {
  from: string;
  to: string;
  name: string;
  on: { left: string; right: string }[];
  cardinality: Cardinality;
  where?: Cond[];
}

export interface JoinPath {
  from: string;
  to: string;
  column?: string;
  steps: JoinStep[];
  fanOut: boolean;
  note: string;
}

export interface EntityColumn {
  name: string;
  type: string;
  meaning: string;
  key?: "primary" | "foreign";
}

export interface EntityDescription {
  table: string;
  semanticNames: string[];
  layer: DataLayer | null;
  grain: { entity: string; key: string[] };
  grainText: string;
  primaryKey: string[];
  keys: EntityKey[];
  dateColumn: string | null;
  uniqueWhere?: Cond[];
  columns: EntityColumn[];
  edges: EntityEdge[];
  referencedBy: EntityEdge[];
  metrics: string[];
  topValues: Record<string, { value: string; count: number | null }[]>;
  /**
   * Profiled size (graph.db table_stats, written by gen:knowledge-graph):
   * rows and the distinct count of each key column. Absent until a graph.db
   * with row counts has been read (knowledge-graph prepareRetrieval).
   */
  stats?: TableStats;
}

export interface ValueMatchRow {
  value: string;
  count: number | null;
  score: number;
  via: "exact" | "case" | "spelling" | "synonym" | "fuzzy";
  column: string;
}

export interface ValueMatch {
  column: string;
  distinct: number;
  matches: ValueMatchRow[];
  /** Every stored spelling of the best match's cluster (case / plural / typo / synonym). */
  cluster: string[];
}

// ── Declarations: grain, primary key and foreign keys per REAL table ─────────

interface Fk {
  column: string;
  entity: string;
  as?: string;
  /** Name of the reverse (one-to-many) edge from the entity's home table, when it is a useful walk. */
  reverse?: string;
  /** The reverse edge is the entity's canonical children (order -> lines). */
  preferred?: true;
}
interface Decl {
  grain: string;
  key: string[];
  /** The entity's own id when this table is one row per entity (customer_facts.customer_id). */
  pk?: string[];
  uniqueWhere?: Cond[];
  fks?: Fk[];
  /** Columns that are the SAME key as the primary key under another name (order_facts.txn_id). */
  pkAliases?: string[];
}

const fk = (column: string, entity: string, opts: Omit<Fk, "column" | "entity"> = {}): Fk => ({ column, entity, ...opts });
const CURRENT: Cond[] = [{ column: "is_current", op: "eq", value: true }];

/**
 * The home table of each entity: the table that is one row per entity and
 * whose key every foreign key points at, plus every column name that means
 * the entity somewhere.
 */
const ENTITY_HOMES: Record<string, { table: string; key: string; aliases: string[] }> = {
  order: { table: "order_facts", key: "order_id", aliases: ["order_id", "txn_id", "first_order_id"] },
  order_line: { table: "sales_line", key: "line_id", aliases: ["line_id", "line_item_id"] },
  customer: { table: "customer_facts", key: "customer_id", aliases: ["customer_id"] },
  sku: { table: "dim_sku", key: "sku_id", aliases: ["sku_id"] },
  product: { table: "product_facts", key: "product_id", aliases: ["product_id"] },
  store: { table: "dim_store", key: "store_id", aliases: ["store_id", "first_order_store_id", "home_store_id", "counterparty_store_id"] },
  day: { table: "dim_date", key: "date", aliases: ["date", "order_date", "first_purchase_date", "event_date", "snapshot_date", "sent_date", "return_date", "as_of_date"] },
  vendor: { table: "dim_vendor", key: "vendor_id", aliases: ["vendor_id"] },
  drop: { table: "dim_drop", key: "drop_id", aliases: ["drop_id"] },
  campaign: { table: "dim_campaign", key: "campaign_id", aliases: ["campaign_id"] },
  meta_ad: { table: "dim_meta_ad", key: "ad_id", aliases: ["ad_id"] },
  occasion: { table: "dim_occasion", key: "occasion_sk", aliases: ["occasion_sk"] },
  web_event: { table: "fact_web_event", key: "event_id", aliases: ["event_id"] },
  return: { table: "fact_returns", key: "return_id", aliases: ["return_id"] },
};

/**
 * One entry per real table. `grain` is the entity a row is (or the combination
 * it is keyed by, e.g. "sku_day"); `key` the columns that make a row unique.
 * Aggregates that carry pre-summed network / channel rows (grain_level) get
 * NO foreign keys: a join from them on store_id would silently attach a
 * store's attributes to a network total.
 */
export const ENTITY_KEYS: Record<string, Decl> = {
  // ── order lines and orders ──
  sales_line: {
    grain: "order_line", key: ["line_id"], pk: ["line_id"],
    fks: [fk("txn_id", "order", { reverse: "lines", preferred: true }), fk("customer_id", "customer"), fk("sku_id", "sku"),
      fk("store_id", "store"), fk("date", "day")],
  },
  fact_order_line: {
    grain: "source_order_line", key: ["line_item_id"],
    fks: [fk("order_id", "order", { reverse: "source_lines" }), fk("customer_id", "customer"), fk("sku_id", "sku"),
      fk("order_date", "day")],
  },
  order_facts: {
    grain: "order", key: ["order_id"], pk: ["order_id"], pkAliases: ["txn_id"],
    fks: [fk("customer_id", "customer", { reverse: "orders", preferred: true }), fk("store_id", "store"), fk("order_date", "day")],
  },
  fact_returns: {
    grain: "return", key: ["return_id"], pk: ["return_id"],
    fks: [fk("order_id", "order", { reverse: "returns" }), fk("sku_id", "sku"), fk("store_id", "store")],
  },
  bridge_order_meta_ad: { grain: "order", key: ["order_id"], fks: [fk("ad_id", "meta_ad")] },
  // ── customers ──
  customer_facts: {
    grain: "customer", key: ["customer_id"], pk: ["customer_id"],
    fks: [fk("first_order_id", "order", { as: "first_order" }), fk("first_order_store_id", "store", { as: "first_order_store" }),
      fk("first_purchase_date", "day", { as: "first_purchase_day" })],
  },
  dim_customer: { grain: "customer", key: ["customer_id"], pk: ["customer_id"], fks: [fk("home_store_id", "store", { as: "home_store" })] },
  fact_customer_visit: { grain: "customer_day", key: ["customer_id", "date"], fks: [fk("customer_id", "customer", { reverse: "visits" }), fk("date", "day")] },
  bridge_client_customer: { grain: "client_link", key: ["client_id", "customer_id"], fks: [fk("customer_id", "customer")] },
  comms_send: { grain: "send", key: ["campaign_id", "customer_id"], fks: [fk("campaign_id", "campaign"), fk("customer_id", "customer")] },
  // ── products ──
  dim_sku: {
    grain: "sku", key: ["sku_id"], pk: ["sku_id"], uniqueWhere: CURRENT,
    fks: [fk("product_id", "product", { reverse: "skus", preferred: true }), fk("vendor_id", "vendor")],
  },
  product_facts: { grain: "product", key: ["product_id"], pk: ["product_id"] },
  sku_cohort: { grain: "sku", key: ["sku_id"], pk: ["sku_id"] },
  sku_attribute: { grain: "sku_attribute", key: ["sku_id", "attribute_code"], fks: [fk("sku_id", "sku")] },
  sku_channel_availability: { grain: "sku_store", key: ["sku_id", "store_id"], fks: [fk("sku_id", "sku"), fk("store_id", "store")] },
  fact_price_change: { grain: "price_change", key: ["price_change_id"], pk: ["price_change_id"], fks: [fk("sku_id", "sku")] },
  sku_weekly_sales: { grain: "sku_week", key: ["week_ending", "sku_id"], fks: [fk("sku_id", "sku")] },
  // ── SKU × store × day facts ──
  sales_sku_day: { grain: "sku_store_day", key: ["date", "store_id", "sku_id"], fks: [fk("sku_id", "sku"), fk("store_id", "store"), fk("date", "day")] },
  inventory_snapshot: { grain: "sku_store_day", key: ["snapshot_date", "store_id", "sku_id"], fks: [fk("sku_id", "sku"), fk("store_id", "store")] },
  forecast_sku_day: { grain: "sku_store_day_horizon", key: ["date", "store_id", "sku_id", "horizon"], fks: [fk("sku_id", "sku"), fk("store_id", "store")] },
  stock_movement: {
    grain: "stock_event", key: ["event_id"],
    fks: [fk("sku_id", "sku"), fk("store_id", "store"), fk("counterparty_store_id", "store", { as: "counterparty_store" })],
  },
  // ── stores, calendar, reference ──
  dim_store: { grain: "store", key: ["store_id"], pk: ["store_id"], uniqueWhere: CURRENT },
  dim_date: { grain: "day", key: ["date"], pk: ["date"], fks: [fk("occasion_sk", "occasion")] },
  dim_occasion: { grain: "occasion", key: ["occasion_sk"], pk: ["occasion_sk"] },
  dim_vendor: { grain: "vendor", key: ["vendor_id"], pk: ["vendor_id"] },
  targets: { grain: "store_month", key: ["store_id", "month"], fks: [fk("store_id", "store")] },
  footfall: { grain: "store_day_hour", key: ["date", "store_id", "hour"], fks: [fk("store_id", "store"), fk("date", "day")] },
  // ── drops ──
  dim_drop: { grain: "drop", key: ["drop_id"], pk: ["drop_id"] },
  agg_drop_status: { grain: "drop", key: ["drop_id"], pk: ["drop_id"] },
  bridge_drop_sku: { grain: "drop_sku", key: ["drop_id", "sku_id"], fks: [fk("drop_id", "drop"), fk("sku_id", "sku")] },
  drop_daily: { grain: "drop_sku_store_day", key: ["as_of_date", "drop_id", "sku_id", "store_id"], fks: [fk("drop_id", "drop"), fk("sku_id", "sku"), fk("store_id", "store")] },
  drop_sellthrough: { grain: "drop_sku_store", key: ["drop_id", "store_id", "sku_id"], fks: [fk("drop_id", "drop"), fk("sku_id", "sku"), fk("store_id", "store")] },
  // ── campaigns, web, ads ──
  dim_campaign: { grain: "campaign", key: ["campaign_id"], pk: ["campaign_id"] },
  agg_campaign: { grain: "campaign", key: ["campaign_id"], pk: ["campaign_id"] },
  fact_web_event: { grain: "web_event", key: ["event_id"], pk: ["event_id"], fks: [fk("customer_id", "customer")] },
  fact_web_event_item: { grain: "web_event_item", key: ["event_id", "line_sequence"], fks: [fk("event_id", "web_event", { reverse: "items" }), fk("sku_id", "sku")] },
  dim_meta_ad: { grain: "meta_ad", key: ["ad_id"], pk: ["ad_id"] },
  fact_meta_ad_day: { grain: "ad_day", key: ["date", "ad_id"], fks: [fk("ad_id", "meta_ad"), fk("date", "day")] },
  agg_meta_ad_day: { grain: "ad_day", key: ["date", "ad_id"], fks: [fk("ad_id", "meta_ad")] },
  // ── pre-summed aggregates: grain only (grain_level rows — no foreign keys, see above) ──
  agg_trading_day: { grain: "store_day", key: ["date", "store_id", "grain_level"] },
  agg_trading_hour: { grain: "store_day_hour", key: ["date", "hour", "store_id", "grain_level"] },
  agg_trading_period: { grain: "store_period", key: ["period", "store_id", "grain_level"] },
  agg_store_league_day: { grain: "store_day", key: ["date", "store_id", "grain_level"] },
  agg_inventory_day: { grain: "store_age_bucket", key: ["store_id", "age_bucket", "is_perishable", "grain_level"] },
  agg_stockout_day: { grain: "store_day", key: ["date", "store_id"] },
  agg_attribute_day: { grain: "attribute_day", key: ["date", "attribute_code", "value_text"] },
  sales_category_day: { grain: "category_store_day", key: ["date", "store_id", "category"] },
  agg_customer_week: { grain: "week", key: ["week_ending"] },
  forecast_store_day: { grain: "store_day_horizon", key: ["date", "store_id", "horizon"] },
  forecast_network_day: { grain: "day_horizon", key: ["date", "horizon"] },
  native_sales_hourly: { grain: "hour_channel", key: ["period_start", "sales_channel"] },
  native_search_daily: { grain: "day_query", key: ["date", "search_query"] },
  native_session_funnel_hourly: { grain: "hour_segment", key: ["period_start", "segment_type", "segment_value"] },
  fact_site_probe_minute: { grain: "probe_minute", key: ["observed_at", "probe_type", "probe_url"] },
  business_targets: { grain: "target", key: ["target_key"], pk: ["target_key"] },
  inventory_targets: { grain: "target", key: ["metric"], pk: ["metric"] },
  campaign_send: { grain: "campaign_send", key: [] },
};

/**
 * Non-key joins a person declared (none needed today: every curated
 * joinRegistry entry in schema.ts is a key join the declarations above
 * generate). Kept as the place for one, e.g. a range join to the calendar.
 */
export const CURATED_EDGES: EntityEdge[] = [];

/**
 * Edges proposed by scripts/discover_join_keys.py (names match, values
 * overlap) and ACCEPTED by a person — copy the proposal here with
 * source: "reviewed". Nothing is trusted automatically.
 */
export const REVIEWED_EDGES: EntityEdge[] = [];

// ── Build ────────────────────────────────────────────────────────────────────

/** Real table -> the semantic TableDef keys backed by it (realSource, or joinSource for a file-less entity). */
function semanticIndex(): Map<string, string[]> {
  const out = new Map<string, string[]>();
  for (const [name, t] of Object.entries(SEMANTIC_LAYER.tables)) {
    const real = t.realSource ? rawTableName(t.realSource) : t.joinSource?.table ?? null;
    if (!real) continue;
    out.set(real, [...(out.get(real) ?? []), name]);
  }
  return out;
}

function edgeId(from: string, name: string): string {
  return `${from}.${name}`;
}

export function buildEntityGraph(): EntityGraph {
  const sem = semanticIndex();
  const tables: Record<string, EntityTable> = {};
  const edges: EntityEdge[] = [];
  const names = [...new Set([...Object.keys(ENTITY_KEYS), ...sem.keys()])].sort();
  for (const table of names) {
    const d = ENTITY_KEYS[table];
    const semanticNames = sem.get(table) ?? [];
    const defs = semanticNames.map((n) => SEMANTIC_LAYER.tables[n]!).filter(Boolean);
    const withFile = defs.filter((t) => t.realSource);
    const layer = (withFile[0] ?? defs[0])?.layer ?? null;
    const dateColumn = withFile.find((t) => t.dateColumn)?.dateColumn ?? null;
    const metrics = defs.flatMap((t) => t.metrics.map((m) => `${t.name}.${m.name}`));
    const keys: EntityKey[] = [];
    if (d?.pk) {
      for (const c of [...d.pk, ...(d.pkAliases ?? [])]) keys.push({ column: c, entity: d.grain, role: "primary" });
    }
    for (const f of d?.fks ?? []) keys.push({ column: f.column, entity: f.entity, role: "foreign", ...(f.as ? { as: f.as } : {}) });
    tables[table] = {
      table,
      semanticNames,
      layer,
      grain: { entity: d?.grain ?? "unknown", key: d?.key ?? [] },
      primaryKey: d?.pk ?? [],
      keys,
      dateColumn,
      ...(d?.uniqueWhere ? { uniqueWhere: d.uniqueWhere } : {}),
      metrics,
    };
  }
  // One-to-one edges between two tables that are both one row per the same
  // entity (customer_facts <-> dim_customer), so a path can step across.
  for (const [table, d] of Object.entries(ENTITY_KEYS)) {
    const home = ENTITY_HOMES[d.grain];
    if (!home || home.table === table || !d.pk || d.pk.length !== 1) continue;
    const homeDecl = ENTITY_KEYS[home.table];
    edges.push({
      id: edgeId(table, d.grain), from: table, to: home.table, name: d.grain,
      on: [{ left: d.pk[0]!, right: home.key }], cardinality: "one_to_one", source: "entity",
      ...(homeDecl?.uniqueWhere ? { where: homeDecl.uniqueWhere } : {}),
    });
    edges.push({
      id: edgeId(home.table, table), from: home.table, to: table, name: table,
      on: [{ left: home.key, right: d.pk[0]! }], cardinality: "one_to_one", source: "entity",
      ...(d.uniqueWhere ? { where: d.uniqueWhere } : {}),
    });
  }
  for (const [table, d] of Object.entries(ENTITY_KEYS)) {
    for (const f of d.fks ?? []) {
      const home = ENTITY_HOMES[f.entity];
      if (!home || home.table === table) continue;
      const homeDecl = ENTITY_KEYS[home.table];
      const oneToOne = d.pk?.length === 1 && d.pk[0] === f.column;
      const name = f.as ?? f.entity;
      edges.push({
        id: edgeId(table, name), from: table, to: home.table, name,
        on: [{ left: f.column, right: home.key }],
        cardinality: oneToOne ? "one_to_one" : "many_to_one", source: "entity",
        ...(homeDecl?.uniqueWhere ? { where: homeDecl.uniqueWhere } : {}),
      });
      if (f.reverse) {
        edges.push({
          id: edgeId(home.table, f.reverse), from: home.table, to: table, name: f.reverse,
          on: [{ left: home.key, right: f.column }],
          cardinality: oneToOne ? "one_to_one" : "one_to_many", source: "entity",
          ...(f.preferred ? { preferred: true as const } : {}),
        });
      }
    }
  }
  edges.push(...CURATED_EDGES, ...REVIEWED_EDGES);
  edges.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  const entities = Object.fromEntries(Object.entries(ENTITY_HOMES).sort(([a], [b]) => (a < b ? -1 : 1)));
  return { version: 1, entities, tables, edges };
}

/**
 * The graph, built once per BRAND (multi-brand): it reads the brand's semantic
 * layer, whose columns differ between the demo and a brand (brandOnly items).
 */
const graphState = brandState(() => ({ graph: null as EntityGraph | null }));
export function getEntityGraph(): EntityGraph {
  const st = graphState();
  st.graph ??= buildEntityGraph();
  return st.graph;
}

// ── Columns (TableDef columns + every key column) ────────────────────────────

const COLUMNS_CACHE = brandProxy(() => new Map<string, Map<string, EntityColumn>>(), new Map<string, Map<string, EntityColumn>>()); // per brand

/** Every column known for a real table: the TableDef columns of each semantic table backed by it, plus every key column. */
export function tableColumns(table: string): Map<string, EntityColumn> {
  const hit = COLUMNS_CACHE.get(table);
  if (hit) return hit;
  const g = getEntityGraph();
  const t = g.tables[table];
  const out = new Map<string, EntityColumn>();
  for (const n of t?.semanticNames ?? []) {
    const def = SEMANTIC_LAYER.tables[n];
    if (!def) continue;
    const viaJoinSource = !def.realSource && def.joinSource?.table === table;
    for (const c of def.columns) {
      if (viaJoinSource && !def.joinSource!.columns.includes(c.name)) continue;
      if (!out.has(c.name)) out.set(c.name, { name: c.name, type: c.type, meaning: c.meaning });
    }
    if (viaJoinSource) {
      for (const c of def.joinSource!.columns) if (!out.has(c)) out.set(c, { name: c, type: "string", meaning: "" });
    }
  }
  for (const k of t?.keys ?? []) {
    const cur = out.get(k.column);
    out.set(k.column, {
      ...(cur ?? { name: k.column, type: "string", meaning: `${k.as ?? k.entity} id` }),
      key: k.role,
    });
  }
  COLUMNS_CACHE.set(table, out);
  return out;
}

// ── Path resolution ──────────────────────────────────────────────────────────

/** A semantic or real table name -> the real table, or null. */
export function realTable(name: string): string | null {
  const g = getEntityGraph();
  if (g.tables[name]) return name;
  const def = SEMANTIC_LAYER.tables[name];
  if (!def) return null;
  const real = def.realSource ? rawTableName(def.realSource) : def.joinSource?.table ?? null;
  return real && g.tables[real] ? real : null;
}

const safe = (e: EntityEdge) => e.cardinality !== "one_to_many";
/** Round 0: lookups only; round 1: + an entity's canonical children; round 2: any edge. */
const allowedIn = (e: EntityEdge, round: number) => safe(e) || (round >= 1 && e.preferred === true) || round >= 2;

function outEdges(table: string, available?: (t: string) => boolean): EntityEdge[] {
  return getEntityGraph().edges.filter((e) => e.from === table && (!available || available(e.to)));
}

/**
 * Shortest path (fewest edges; ties by edge id) from `from` to a table
 * satisfying `goal`. Safe (no one-to-many) paths win over any fan-out path,
 * and a path through an entity's canonical children (an order's lines) wins
 * over any other fan-out (an order's returns).
 */
function bfs(
  from: string,
  goal: (table: string) => boolean,
  available?: (t: string) => boolean,
  maxHops = 4,
): EntityEdge[] | null {
  for (const round of [0, 1, 2]) {
    const seen = new Set([from]);
    let frontier: { table: string; path: EntityEdge[] }[] = [{ table: from, path: [] }];
    for (let hop = 0; hop < maxHops && frontier.length; hop++) {
      const next: typeof frontier = [];
      for (const f of frontier) {
        for (const e of outEdges(f.table, available)) {
          if (seen.has(e.to) || !allowedIn(e, round)) continue;
          const path = [...f.path, e];
          if (goal(e.to)) return path;
          seen.add(e.to);
          next.push({ table: e.to, path });
        }
      }
      frontier = next;
    }
  }
  return null;
}

function toSteps(path: EntityEdge[]): JoinStep[] {
  return path.map((e) => ({
    from: e.from, to: e.to, name: e.name, on: e.on, cardinality: e.cardinality, ...(e.where ? { where: e.where } : {}),
  }));
}

const CARD_SHORT: Record<Cardinality, string> = { many_to_one: "N:1", one_to_one: "1:1", one_to_many: "1:N" };

function describePath(from: string, steps: JoinStep[], column?: string): string {
  if (!steps.length) return column ? `${column} is a column of ${from} — no join` : `${from}`;
  const hops = steps.map((s) => {
    const on = s.on.map((p) => (p.left === p.right ? p.left : `${p.left}=${p.right}`)).join(", ");
    const w = s.where?.length ? `, ${s.where.map((c) => `${c.column} = ${String(c.value)}`).join(", ")}` : "";
    return `-> ${s.to} on ${on} (${CARD_SHORT[s.cardinality]}${w})`;
  });
  const fan = steps.some((s) => s.cardinality === "one_to_many") ? " — FAN-OUT: rows multiply across the 1:N step" : "";
  return `${from} ${hops.join(" ")}${column ? ` for ${column}` : ""}${fan}`;
}

function result(from: string, to: string, path: EntityEdge[], column?: string): JoinPath {
  const steps = toSteps(path);
  return {
    from, to, ...(column ? { column } : {}), steps,
    fanOut: steps.some((s) => s.cardinality === "one_to_many"),
    note: describePath(from, steps, column),
  };
}

function hasColumn(table: string, column: string): boolean {
  return tableColumns(table).has(column);
}

/** The entity a segment names (an entity, a role alias, a table or a semantic table), as a goal test. */
function segmentGoal(seg: string): (t: string) => boolean {
  const g = getEntityGraph();
  const real = realTable(seg);
  return (t) => t === real || g.tables[t]?.grain.entity === seg || ENTITY_HOMES[seg]?.table === t;
}

/**
 * The join path from `from` to `to`.
 *
 * - `from`: a real or semantic table.
 * - `to`: a real/semantic table, "table.column", a bare column, or an entity
 *   path ("customer.first_order.product_title", "order.is_first_order").
 *
 * Each step carries its keys and cardinality. The shortest all-safe
 * (many-to-one / one-to-one) path wins; a path through a one-to-many edge is
 * returned only when no safe one exists, with `fanOut: true`. null = no path.
 */
export function resolveJoinPath(from: string, to: string, available?: (t: string) => boolean): JoinPath | null {
  const start = realTable(from);
  if (!start) return null;
  const target = to.trim();
  if (!target) return null;
  const toTable = realTable(target);
  if (toTable) {
    if (toTable === start) return result(start, toTable, []);
    const path = bfs(start, (t) => t === toTable, available);
    return path ? result(start, toTable, path) : null;
  }
  const parts = target.split(".");
  if (parts.length === 2 && realTable(parts[0]!) && hasColumn(realTable(parts[0]!)!, parts[1]!)) {
    const tt = realTable(parts[0]!)!;
    if (tt === start) return result(start, tt, [], parts[1]);
    const path = bfs(start, (t) => t === tt, available);
    return path ? result(start, tt, path, parts[1]) : null;
  }
  if (parts.length === 1) return resolveColumn(start, [], parts[0]!, available);
  return resolveEntityPath(start, parts, available);
}

function resolveColumn(start: string, prefix: EntityEdge[], column: string, available?: (t: string) => boolean): JoinPath | null {
  const cur = prefix.length ? prefix[prefix.length - 1]!.to : start;
  if (hasColumn(cur, column)) return result(start, cur, prefix, column);
  const path = bfs(cur, (t) => hasColumn(t, column), available);
  if (!path) return null;
  const full = [...prefix, ...path];
  return result(start, full[full.length - 1]!.to, full, column);
}

function resolveEntityPath(start: string, parts: string[], available?: (t: string) => boolean): JoinPath | null {
  const g = getEntityGraph();
  const segs = parts.slice(0, -1);
  const column = parts[parts.length - 1]!;
  // "customer.…" from customer_facts: the first segment names the base itself.
  if (segs.length && (segs[0] === g.tables[start]?.grain.entity || realTable(segs[0]!) === start)) segs.shift();
  const path: EntityEdge[] = [];
  let cur = start;
  for (const seg of segs) {
    const direct = outEdges(cur, available).find((e) => e.name === seg);
    const hop = direct ? [direct] : bfs(cur, segmentGoal(seg), available);
    if (!hop) return null;
    path.push(...hop);
    cur = hop[hop.length - 1]!.to;
  }
  return resolveColumn(start, path, column, available);
}

// ── describeEntity ───────────────────────────────────────────────────────────

const TOP_VALUES = 10;

/**
 * Everything a composer needs to use a table: grain and primary key, every
 * column INCLUDING the keys (never hidden), the edges out and in, the metrics
 * computed from it and the top values of its dimension columns.
 */
export function describeEntity(table: string): EntityDescription | null {
  const real = realTable(table);
  if (!real) return null;
  const g = getEntityGraph();
  const t = g.tables[real]!;
  const defs = t.semanticNames.map((n) => SEMANTIC_LAYER.tables[n]).filter((d): d is TableDef => Boolean(d));
  const cols = [...tableColumns(real).values()];
  const counts = columnValueCounts();
  const topValues: EntityDescription["topValues"] = {};
  for (const c of cols) {
    if (c.key) continue;
    const vals = COLUMN_VALUES[`${real}.${c.name}`];
    if (!vals?.length) continue;
    const cnt = counts[`${real}.${c.name}`] ?? {};
    topValues[c.name] = vals.slice(0, TOP_VALUES).map((v) => ({ value: v, count: cnt[v] ?? null }));
  }
  return {
    table: real,
    semanticNames: t.semanticNames,
    layer: t.layer,
    grain: t.grain,
    grainText: defs.find((d) => d.realSource)?.grain ?? defs[0]?.grain ?? "",
    primaryKey: t.primaryKey,
    keys: t.keys,
    dateColumn: t.dateColumn,
    ...(t.uniqueWhere ? { uniqueWhere: t.uniqueWhere } : {}),
    columns: cols,
    edges: g.edges.filter((e) => e.from === real),
    referencedBy: g.edges.filter((e) => e.to === real),
    metrics: t.metrics,
    topValues,
    ...(tableStatsSync(real) ? { stats: tableStatsSync(real)! } : {}),
  };
}

// ── findValues ───────────────────────────────────────────────────────────────

/** Lower case, accents and punctuation folded, separators collapsed. */
export function normValue(s: string): string {
  return s
    .normalize("NFKD")
    .replace(/\p{M}/gu, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
}

function levenshtein(a: string, b: string): number {
  if (a === b) return 0;
  const prev = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    let diag = prev[0]!;
    prev[0] = i;
    for (let j = 1; j <= b.length; j++) {
      const tmp = prev[j]!;
      prev[j] = Math.min(prev[j]! + 1, prev[j - 1]! + 1, diag + (a[i - 1] === b[j - 1] ? 0 : 1));
      diag = tmp;
    }
  }
  return prev[b.length]!;
}

function similarity(q: string, v: string): number {
  if (!q || !v) return 0;
  if (v.includes(q) || q.includes(v)) return 0.6 + 0.3 * (Math.min(q.length, v.length) / Math.max(q.length, v.length));
  return Math.max(0, 1 - levenshtein(q, v) / Math.max(q.length, v.length));
}

/** The "table.column" keys a column reference names: one key, or every table carrying a bare column. */
function valueKeys(column: string): string[] {
  const counts = columnValueCounts();
  const all = new Set([...Object.keys(COLUMN_VALUES), ...Object.keys(counts)]);
  if (column.includes(".")) {
    const [t, c] = [column.slice(0, column.indexOf(".")), column.slice(column.indexOf(".") + 1)];
    const real = realTable(t) ?? t;
    return all.has(`${real}.${c}`) ? [`${real}.${c}`] : [];
  }
  return [...all].filter((k) => k.slice(k.indexOf(".") + 1) === column).sort();
}

/**
 * The stored values of `column` that a person's word `query` most likely
 * means: exact, then case/punctuation, then the spelling cluster (case,
 * plural, typo — generated from the data), then a curated synonym (ig =
 * instagram), then fuzzy. Each match carries its row count.
 */
export function findValues(column: string, query: string, limit = 8): ValueMatch {
  const keys = valueKeys(column);
  const counts = columnValueCounts();
  const groups = spellingGroups();
  const q = normValue(query);
  const rows: ValueMatchRow[] = [];
  let distinct = 0;
  for (const key of keys) {
    const stored = COLUMN_VALUES[key] ?? Object.keys(counts[key] ?? {});
    const cnt = counts[key] ?? {};
    distinct += stored.length;
    const add = (value: string, score: number, via: ValueMatchRow["via"]) => {
      const prev = rows.find((r) => r.column === key && r.value === value);
      if (prev && prev.score >= score) return;
      if (prev) rows.splice(rows.indexOf(prev), 1);
      rows.push({ value, count: cnt[value] ?? null, score: Math.round(score * 1000) / 1000, via, column: key });
    };
    const [table, col] = [key.slice(0, key.indexOf(".")), key.slice(key.indexOf(".") + 1)];
    const byNorm = new Map<string, string[]>();
    for (const v of stored) byNorm.set(normValue(v), [...(byNorm.get(normValue(v)) ?? []), v]);
    for (const v of stored) {
      if (v === query) add(v, 1, "exact");
      else if (normValue(v) === q) add(v, 0.98, "case");
    }
    // Spelling clusters: every member of a group any exact/case hit belongs to.
    for (const members of Object.values(groups[key] ?? {})) {
      if (members.some((m) => normValue(m) === q)) for (const m of members) if (stored.includes(m)) add(m, 0.95, "spelling");
    }
    // Curated synonyms and overlay aliases (value-aliases.ts).
    for (const a of aliasesFor(table, col, query)) {
      for (const v of byNorm.get(normValue(a)) ?? []) add(v, 0.9, "synonym");
      for (const members of Object.values(groups[key] ?? {})) {
        if (members.some((m) => normValue(m) === normValue(a))) for (const m of members) if (stored.includes(m)) add(m, 0.88, "synonym");
      }
    }
    if (q.length >= 3) {
      for (const v of stored) {
        const s = similarity(q, normValue(v));
        if (s >= 0.6) add(v, s * 0.85, "fuzzy");
      }
    }
  }
  rows.sort((a, b) => b.score - a.score || (b.count ?? 0) - (a.count ?? 0) || (a.value < b.value ? -1 : 1));
  const top = rows.slice(0, limit);
  const best = top[0];
  let cluster: string[] = [];
  if (best) {
    const members = Object.values(groups[best.column] ?? {}).find((m) => m.includes(best.value));
    cluster = members ? [...members] : rows.filter((r) => r.score >= 0.88 && r.column === best.column).map((r) => r.value);
    if (!cluster.includes(best.value)) cluster.unshift(best.value);
  }
  return { column: keys[0] ?? column, distinct, matches: top, cluster };
}

// ── One-hop lookup for the metric executor (the findJoinPath replacement) ────

/**
 * ONE join that brings `neededColumn` onto semantic table `fromTable` for a
 * metric call (metric-tool / anomaly-gate / value discovery), in the shape
 * the metric executor takes: the target's REAL table and ONE key column the
 * two sides share by name. Only many-to-one / one-to-one edges into a table
 * that is one row per its key — never a fan-out. The left key must be a
 * declared column of `fromTable`; the target must declare `neededColumn`.
 *
 * Order: the curated joinRegistry entries first (human-reviewed, as before),
 * then the graph's key edges by id.
 */
export function oneHopLookup(fromTable: string, neededColumn: string): { table: string; on: string } | null {
  const left = SEMANTIC_LAYER.tables[fromTable];
  if (!left) return null;
  const leftCols = new Set(left.columns.map((c) => c.name));
  for (const j of Object.values(SEMANTIC_LAYER.joinRegistry)) {
    if (j.leftTable !== fromTable) continue;
    const right = SEMANTIC_LAYER.tables[j.rightTable];
    if (!right || right.hidden) continue;
    const target = right.joinSource ? right.joinSource.table : right.realSource ? rawTableName(right.realSource) : null;
    const has = right.joinSource ? right.joinSource.columns.includes(neededColumn) : right.columns.some((c) => c.name === neededColumn);
    if (!target || !has) continue;
    const onCol = j.on.split("=")[0]?.split(".")[1]?.trim();
    if (onCol && leftCols.has(onCol)) return { table: target, on: onCol };
  }
  const g = getEntityGraph();
  const real = realTable(fromTable);
  for (const e of real ? g.edges : []) {
    if (e.from !== real || e.cardinality === "one_to_many" || e.on.length !== 1) continue;
    // Calendar attributes stay with the curated calendar joins (the anomaly
    // gate never slices by them); entity paths still reach dim_date.
    if (e.to === ENTITY_HOMES["day"]!.table) continue;
    const target = g.tables[e.to];
    if (!target || target.layer !== "dimension") continue;
    const { left: l, right: r } = e.on[0]!;
    if (!leftCols.has(l)) continue;
    // The metric executor joins on ONE same-named key: the right side must carry the left name too.
    const rightCols = tableColumns(e.to);
    if (l !== r && !rightCols.has(l)) continue;
    if (!targetDeclares(e.to, neededColumn)) continue;
    return { table: e.to, on: l };
  }
  // A table with no declared keys (a pre-summed aggregate, a file-less
  // semantic table) still carries an entity's home key by name — store_id on
  // a store-day aggregate. Only the entity's HOME table, which is one row per
  // that key, is a lookup; a table that merely shares the column (targets,
  // bridges) is not.
  for (const [entity, home] of Object.entries(ENTITY_HOMES).sort(([a], [b]) => (a < b ? -1 : 1))) {
    if (entity === "day" || !leftCols.has(home.key) || home.table === real) continue;
    if (g.tables[home.table]?.layer !== "dimension") continue;
    if (targetDeclares(home.table, neededColumn)) return { table: home.table, on: home.key };
  }
  return null;
}

/** The column is declared on a non-hidden semantic table backed by `table` (or its joinSource allowlist). */
function targetDeclares(table: string, column: string): boolean {
  for (const n of getEntityGraph().tables[table]?.semanticNames ?? []) {
    const def = SEMANTIC_LAYER.tables[n];
    if (!def || def.hidden) continue;
    if (!def.realSource && def.joinSource?.table === table) {
      if (def.joinSource.columns.includes(column)) return true;
    } else if (def.columns.some((c) => c.name === column)) return true;
  }
  return false;
}

// ── Prompt text for the derived-query additions ──────────────────────────────

/** The grammar of entity-path selects and pairs, for the composer / planner prompt (workstream C places it). */
export const ENTITY_PATH_GRAMMAR =
  `ENTITY PATHS (the system writes the joins): a step that reads a REAL table may list "paths": ["order.is_first_order", "product.product_title", {"path": "customer.first_order.product_title", "as": "first_product"}]. ` +
  `Each segment is a relationship from the current table (order, customer, first_order, sku, product, store, lines, orders) and the last segment is a column; ` +
  `the executor adds the joins (many-to-one lookups, is_current applied), names the column after the last segment (or "as"), and the column can then be filtered and grouped like any other. ` +
  `A path through a one-to-many step (customer.first_order.product_title: an order has many lines) gives one row per base row and distinct value — a customer counts once per first-order product; meta.fanOut says so. ` +
  `resolve_join_path shows the path, keys and cardinality before you run it. ` +
  `PAIRS (two items bought together): {"name": "p", "from": <a step unique on (order, item)>, "pairs": {"group": "<order column>", "item": "<item column>"}, "groupBy": ["item_a", "item_b"], "measures": [{"name": "orders", "agg": "COUNT_DISTINCT", "column": "<order column>"}]} — each unordered pair once (item_a < item_b); only COUNT / COUNT_DISTINCT of the group are allowed after pairs.`;
