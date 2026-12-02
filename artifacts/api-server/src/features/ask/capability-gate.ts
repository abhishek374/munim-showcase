/**
 * Ask's capability gate — the planner never offers a number the brand's data
 * cannot feed (d2c `.agents/specs/munim-brand-contract.md` §1).
 *
 * Applied ONCE, to SEMANTIC_LAYER itself, at the end of schema.ts's module
 * evaluation — before any consumer derives a prompt block or a name list from
 * it — so the planner, the executor, RCA, the anomaly gate and the look-back
 * scans all read one gated layer:
 *
 *   - A metric the brand cannot feed becomes `not_computable`, with the
 *     contract's `unblocker` as its `unblockedBy`. That is the semantic layer's
 *     own "no third state" mechanism: the planner sees it marked
 *     [NOT COMPUTABLE] instead of as an offer, the executor returns
 *     NOT_COMPUTABLE with the unblocker, and the answer says what is needed
 *     ("needs reliable stock counts") — never a 0. Its alert policies go with
 *     it, so no look-back scans a number that is not there.
 *   - A table every one of whose metrics is gated, or that the contract's
 *     `tables` map marks absent, refuses raw-column queries as well
 *     (`capabilityGatedSpec`, called from metric-tool.ts resolveSpec): a
 *     placeholder stock column must not answer by the side door.
 *   - A COLUMN that backs only gated metrics, on a table that still has
 *     available ones, refuses raw reads too (`capabilityGatedColumnSpec`):
 *     the cost columns behind a gated margin (2-Oct brand eval, below).
 *
 * Legacy mode (no capabilities.json): nothing is touched. The layer is the
 * same object with the same specs, byte for byte.
 *
 * Kept out of schema.ts (owned by the semantic-overlay workstream) apart from
 * the one call; imports only types from it, so there is no import cycle.
 */
import { isMetricAvailableIn, type MaybeCapabilities } from "@workspace/board-grammar";
import { getCapabilities } from "../../lib/capabilities.js";
import { getBrand } from "../../lib/brand-profile.js";
import { brandState } from "../../lib/brand-context.js";
import type { MetricSpec, SemanticLayer } from "./semantic-layer/schema.js";

const DEFAULT_UNBLOCKER = "data this brand's connected sources do not provide yet";

const gated = new WeakSet<SemanticLayer>();
type ColumnGate = { metric: string; unblockedBy: string };

/**
 * The gate's findings, per brand (multi-brand, lib/brand-context.ts): written
 * by applyCapabilityGate while that brand's semantic layer is built, read by
 * the executor inside the same brand's requests.
 */
const gate = brandState(() => ({
  /** Table names (semantic and real) whose data this brand does not have. */
  unavailableTables: new Map<string, { reason: string; unblockedBy: string }>(),
  gatedColumns: new Map<string, Map<string, ColumnGate>>(),
  tableAliases: new Map<string, Set<string>>(),
}));

/**
 * The readers below must see the gate of a BUILT layer: the brand's semantic
 * layer is built lazily on first use (schema.ts), and a raw-column call can
 * arrive before anything else touched it. schema.ts registers how to build it
 * (no import cycle: this module imports only types from schema.ts).
 */
let ensureLayerBuilt: () => void = () => {};
export function registerLayerBuilder(fn: () => void): void {
  ensureLayerBuilt = fn;
}
function builtGate() {
  ensureLayerBuilt();
  return gate();
}

/**
 * gatedColumns: measure columns that back a gated metric and no available one, per
 * SEMANTIC table, with the gated metric each backs. A raw read of one is the
 * side door the 2-Oct brand eval found: gross_margin_pct was NOT COMPUTABLE
 * (unit costs on 71% of sales), yet rawSpec SUM(gross_profit_inr) ÷
 * SUM(net_sales_inr) over agg_trading_day — and SUM(cogs_inr) over
 * sales_category_day — produced a "62.5% margin" that counts uncosted sales
 * as free (47.6% on the costed lines).
 */
/* tableAliases: every name a call may use for a table (semantic, realSource, real file, a spec's own table) → semantic tables. */

/**
 * Flag-derived availability for a metric the exporter's capabilities.json
 * does not list yet — one added to Munim's base after the contract's subset
 * sheet. With no `metrics` entry the contract counts a metric as `no`; for
 * these the brand's own flag decides instead. An explicit entry always wins.
 */
type Caps = NonNullable<MaybeCapabilities>;
const FLAG_DERIVED: Readonly<Record<string, { flag: string; unblocker: string }>> = {
  "v4_customer_day.customers_came_back": {
    flag: "has_customer_ids",
    unblocker: "Orders carry no customer id, so a returning customer cannot be told from a new one",
  },
  // Fix 2 (6-Oct): repeat customers as a share of customers, beside the sales share.
  "v4_customer_day.repeat_customer_count_share": {
    flag: "has_customer_ids",
    unblocker: "Orders carry no customer id, so a repeat customer cannot be told from a new one",
  },
  // 2-Oct join bank (J18): the lifetime repeat rate, added after the subset sheet;
  // it reads the same customer_facts the listed repeat_rate_<N>d metrics do.
  "customer_facts.repeat_rate": {
    flag: "has_customer_ids",
    unblocker: "Orders carry no customer id, so a repeat customer cannot be told from a new one",
  },
};

/**
 * B9 (7-Oct-2026, composer-metrics.ts): metrics registered after a brand's contract was
 * written take the status of a SIBLING that reads the same data, until the contract lists
 * them itself (d2c assesses every metric in Munim's metric map from the data, 3b8c793 —
 * the next export states these). An explicit entry always wins.
 */
const SIBLING_DERIVED: Readonly<Record<string, string>> = {
  "customer_facts.spend_per_customer_60d": "customer_facts.repeat_rate_60d",
  "customer_facts.repeat_rate_by_first_product": "customer_facts.repeat_rate_60d",
  "customer_facts.repeat_order_unit_share": "customer_facts.repeat_rate_60d",
  "product_facts.days_to_n_units": "product_facts.launch_units_30d",
  "order_lines.aov_basket_mix": "order_lines.aov_with_category",
  "v4_trading_day.peak_week": "v4_trading_day.net_sales",
};

/** The key whose contract entry decides this metric: itself, or its sibling when the contract is silent on it. */
function decidingKey(caps: Caps, key: string): string {
  const sibling = SIBLING_DERIVED[key];
  return sibling && !caps.metrics[key] ? sibling : key;
}

function metricAvailable(caps: Caps, metricKey: string): boolean {
  const key = decidingKey(caps, metricKey);
  const derived = FLAG_DERIVED[key];
  if (derived && !caps.metrics[key]) {
    return (caps.flags as Record<string, boolean | undefined> | undefined)?.[derived.flag] === true;
  }
  return isMetricAvailableIn(caps, key);
}

/**
 * Whether a metric that is not available should also block the raw columns behind it. Yes for a
 * DATA reason (nothing to compute from, costs missing, data declared unreliable, too little
 * history): a custom formula over those columns would show the same wrong number the refusal
 * protects against. No for a metric nobody assessed — missing from the contract, or
 * reason "not_listed": that is a gap in our list, not in the data, so good data stays usable
 * (6-Oct-2026). An older contract without reasons keeps today's behaviour (block).
 */
function blocksColumns(caps: Caps, metricKey: string): boolean {
  const key = decidingKey(caps, metricKey);
  if (FLAG_DERIVED[key]) return true;
  const entry = caps.metrics[key] as { reason?: string } | undefined;
  if (!entry) return false;
  return entry.reason !== "not_listed";
}

function metricUnblocker(caps: Caps, metricKey: string): string | undefined {
  const key = decidingKey(caps, metricKey);
  const entry = caps.metrics[key];
  return entry ? entry.unblocker : FLAG_DERIVED[key]?.unblocker;
}

/**
 * For a metric gated on unit costs, the reason in figures: capabilities.json
 * `cost_coverage` ("unit costs are entered for about 71% of sales"), so the
 * answer says what IS there instead of "costs are not loaded". Null when the
 * unblocker is not about costs or the contract carries no coverage.
 */
function costReason(caps: Caps, unblockedBy: string): string | null {
  const cov = (caps as { cost_coverage?: number }).cost_coverage;
  if (typeof cov !== "number" || !/\bcosts?\b/i.test(unblockedBy) || /\bstock\b/i.test(unblockedBy)) return null;
  const pct = Math.round(cov * 100);
  return `unit costs are entered for about ${pct}% of sales by value (a share of sales, not of SKUs), so a margin over all sales would count the other ${100 - pct}% of sales as free.`;
}

/** The real table a realSource names (schema.ts rawTableName, kept local to avoid an import cycle). */
function realTableName(realSource: string): string | null {
  if (realSource.includes(",")) return null;
  const path = realSource.replace(/\s*\(.*\)\s*$/, "").trim().replace(/[/\\]+$/, "");
  const base = path.split(/[/\\]/).pop() ?? path;
  return base.replace(/\.(parquet|csv)$/i, "").trim() || null;
}

/** The measure columns a spec reads (a ratio's two sides; a simple spec's column and divideBy). */
function specColumns(spec: MetricSpec, out: Set<string> = new Set()): Set<string> {
  if (spec.kind === "simple") {
    out.add(spec.column);
    if (spec.divideBy) out.add(spec.divideBy.column);
  } else if (spec.kind === "ratio") {
    specColumns(spec.numerator, out);
    specColumns(spec.denominator, out);
  }
  return out;
}

const tokens = (text: string | undefined): string[] => (text ?? "").split(/[^A-Za-z0-9_]+/).filter(Boolean);

function addAlias(aliases: Map<string, Set<string>>, name: string | null | undefined, table: string): void {
  if (!name) return;
  let set = aliases.get(name);
  if (!set) aliases.set(name, (set = new Set()));
  set.add(table);
}

/** Every name that addresses each semantic table. */
function buildAliases(layer: SemanticLayer): Map<string, Set<string>> {
  const aliases = new Map<string, Set<string>>();
  for (const t of Object.values(layer.tables)) {
    addAlias(aliases, t.name, t.name);
    if (t.realSource) {
      addAlias(aliases, t.realSource, t.name);
      addAlias(aliases, realTableName(t.realSource), t.name);
    }
    for (const m of t.metrics) {
      const sides = m.spec.kind === "ratio" ? [m.spec.numerator, m.spec.denominator] : [m.spec];
      for (const s of sides) if (s.kind === "simple") addAlias(aliases, s.table, t.name);
    }
  }
  return aliases;
}

/**
 * The gated-column set, derived from the semantic layer and the gate alone:
 *  1. the columns behind each gated metric — its spec, its alternates' specs
 *     (each on its own semantic table), and for a registry metric (SQL in
 *     Python) the declared numeric columns of its table its formula names;
 *  2. widened along DECLARED lineage, to a fixed point — within a table, a
 *     numeric column whose `meaning` names a gated column is derived from it
 *     (agg_trading_day.gross_margin_pct "(1 - cogs_inr/net_sales_inr)"), and a
 *     numeric column a gated column's `meaning` names is one of its inputs
 *     (gross_profit_inr "= net_sales_inr − cogs_inr" → cogs_inr); across
 *     tables, the same-named column of a table linked by `derivedFrom`
 *     (sales_category_day.cogs_inr is sales_sku_day.cogs_inr rolled up);
 *  3. minus every column behind an AVAILABLE metric on that table
 *     (net_sales_inr stays readable everywhere it backs net sales).
 */
function deriveGatedColumns(
  layer: SemanticLayer,
  aliases: Map<string, Set<string>>,
  isGated: (key: string) => { unblockedBy: string } | null,
): Map<string, Map<string, ColumnGate>> {
  const out = new Map<string, Map<string, ColumnGate>>();
  const available = new Set<string>();
  const pair = (t: string, c: string) => `${t}.${c}`;
  const numeric = new Map<string, Set<string>>();
  for (const t of Object.values(layer.tables)) {
    numeric.set(t.name, new Set(t.columns.filter((c) => c.type === "number" && !t.dimensions.includes(c.name)).map((c) => c.name)));
  }
  let changed = false;
  // Only a declared numeric measure is gated — never an id or a dimension
  // (COUNT_DISTINCT(sku_id) behind a gated metric must not refuse every
  // other count of SKUs on that table).
  const gate = (t: string, c: string, info: ColumnGate) => {
    if (available.has(pair(t, c)) || !numeric.get(t)?.has(c)) return;
    let cols = out.get(t);
    if (!cols) out.set(t, (cols = new Map()));
    if (!cols.has(c)) {
      cols.set(c, info);
      changed = true;
    }
  };
  const gatedHere = (t: string, c: string) => out.get(t)?.get(c);

  // 1 + 3: what each metric reads. Available first, so a shared column
  // (net_sales_inr behind both net_sales and gross_margin_pct) is never gated.
  // A simple spec's columns belong to every semantic table over its REAL
  // table (stores.sales_per_sqft reads agg_trading_day's net_sales_inr, which
  // v4_trading_day.net_sales keeps available).
  const reads: { table: string; column: string; gate: ColumnGate | null }[] = [];
  const read = (home: string, spec: MetricSpec, info: ColumnGate | null) => {
    const sides = spec.kind === "ratio" ? [spec.numerator, spec.denominator] : [spec];
    for (const s of sides) {
      if (s.kind === "ratio") {
        read(home, s, info);
        continue;
      }
      const homes = new Set([home, ...(s.kind === "simple" ? (aliases.get(s.table) ?? []) : [])]);
      for (const c of specColumns(s)) for (const h of homes) reads.push({ table: h, column: c, gate: info });
    }
  };
  for (const t of Object.values(layer.tables)) {
    for (const m of t.metrics) {
      const g = isGated(`${t.name}.${m.name}`);
      const info = g ? { metric: m.displayName, unblockedBy: g.unblockedBy } : null;
      read(t.name, m.spec, info);
      if (m.spec.kind === "registry") {
        for (const w of tokens(m.formulaDescription)) if (numeric.get(t.name)?.has(w)) reads.push({ table: t.name, column: w, gate: info });
      }
      for (const a of m.alternates ?? []) read(a.table, a.spec, info);
    }
  }
  for (const r of reads) if (!r.gate) available.add(pair(r.table, r.column));
  for (const r of reads) if (r.gate) gate(r.table, r.column, r.gate);

  // 2: lineage, to a fixed point (a finite, only-growing set: terminates).
  const semanticOf = (real: string) => [...(aliases.get(real) ?? [])];
  do {
    changed = false;
    for (const t of Object.values(layer.tables)) {
      const num = numeric.get(t.name)!;
      for (const c of t.columns) {
        if (!num.has(c.name)) continue;
        const named = tokens(c.meaning).filter((w) => w !== c.name && num.has(w));
        const hit = gatedHere(t.name, c.name);
        if (hit) {
          for (const w of named) gate(t.name, w, hit);
        } else {
          const from = named.find((w) => gatedHere(t.name, w));
          if (from) gate(t.name, c.name, gatedHere(t.name, from)!);
        }
      }
      for (const real of t.derivedFrom ?? []) {
        for (const up of semanticOf(real)) {
          if (up === t.name) continue;
          for (const c of num) {
            if (!numeric.get(up)?.has(c)) continue;
            const down = gatedHere(t.name, c);
            const above = gatedHere(up, c);
            if (above && !down) gate(t.name, c, above);
            if (down && !above) gate(up, c, down);
          }
        }
      }
    }
  } while (changed);
  return out;
}

/**
 * Mutates `layer` in place for this brand's capabilities. Idempotent; a no-op in legacy mode.
 * `brandName` is how a refusal names the business: brand.json's display_name, never the
 * tenant id (`t_munim-demo`) a person would not recognise; "this brand" when there is none.
 */
export function applyCapabilityGate(
  layer: SemanticLayer,
  caps: MaybeCapabilities = getCapabilities(),
  brandName: string | null = getBrand()?.brand.display_name ?? null,
): void {
  if (!caps || gated.has(layer)) return;
  gated.add(layer);
  const who = brandName?.trim() || "this brand";
  const tables = new Map<string, { reason: string; unblockedBy: string }>();
  // The columns behind gated metrics are read off the specs BEFORE the loop
  // below replaces those specs with not_computable.
  const st = gate();
  st.tableAliases = buildAliases(layer);
  st.gatedColumns = deriveGatedColumns(layer, st.tableAliases, (key) =>
    metricAvailable(caps, key) || !blocksColumns(caps, key)
      ? null
      : { unblockedBy: metricUnblocker(caps, key) ?? DEFAULT_UNBLOCKER },
  );
  for (const t of Object.values(layer.tables)) {
    let available = 0;
    let firstUnblocker: string | null = null;
    for (const m of t.metrics) {
      const key = `${t.name}.${m.name}`;
      if (metricAvailable(caps, key)) {
        available += 1;
        continue;
      }
      const explicit = metricUnblocker(caps, key);
      const unblockedBy = explicit ?? DEFAULT_UNBLOCKER;
      firstUnblocker ??= unblockedBy;
      // Keep a metric the base layer already marked not_computable as it is —
      // its own reason is the better sentence — unless the brand's contract
      // names its own unblocker: the base reason then describes the legacy
      // POS data ("Greeting Cards", "sales_line bills"), not this brand's.
      if (m.spec.kind === "not_computable" && explicit) {
        m.spec = { kind: "not_computable", reason: `${m.displayName} is not available for ${who}.`, unblockedBy: explicit };
      } else if (m.spec.kind !== "not_computable") {
        m.spec = {
          kind: "not_computable",
          reason: `${m.displayName} is not available for ${who}: ${costReason(caps, unblockedBy) ?? "its data does not feed it."}`,
          unblockedBy,
        };
      }
      delete m.alertPolicies;
    }
    const markedAbsent =
      caps.tables?.[t.name] === false || (t.realSource != null && caps.tables?.[t.realSource] === false);
    if ((t.metrics.length > 0 && available === 0) || markedAbsent) {
      const entry = {
        reason: `${t.name} is not available for ${who}: its data does not feed it.`,
        unblockedBy: firstUnblocker ?? DEFAULT_UNBLOCKER,
      };
      tables.set(t.name, entry);
      if (t.realSource) {
        tables.set(t.realSource, entry);
        // And the real table name a rawSpec addresses ("inventory_snapshot"),
        // so a rawSpec filed under another semantic table cannot reach it.
        const real = realTableName(t.realSource);
        if (real && real !== t.name) tables.set(real, entry);
      }
    }
  }
  st.unavailableTables = tables;
}

/**
 * For a raw-column call: a not_computable spec when the table (semantic or
 * real name) is one the brand has no data for, else null. Always null in
 * legacy mode.
 */
export function capabilityGatedSpec(tableNames: (string | null | undefined)[]): MetricSpec | null {
  for (const name of tableNames) {
    const hit = name ? builtGate().unavailableTables.get(name) : undefined;
    if (hit) return { kind: "not_computable", reason: hit.reason, unblockedBy: hit.unblockedBy };
  }
  return null;
}

type RawColumns = {
  table?: string;
  column?: string;
  divideBy?: { column: string } | null;
  preAggregate?: { having?: { column: string } | null; topK?: { column: string } | null } | null;
};

/**
 * For a raw-column call: a not_computable spec — with the gated metric's own
 * unblocker, the same one a named call of that metric returns — when the
 * rawSpec measures, divides by, or ranks/filters groups by a column that
 * backs only gated metrics on a table the call reads; else null. `tables`
 * are the names the call uses (call.table; rawSpec.table is read from `raw`).
 * Always null in legacy mode (nothing is gated). Called on the rawSpec as
 * planned AND as resolved (a metric-named column resolves to its column).
 */
export function capabilityGatedColumnSpec(
  tables: (string | null | undefined)[],
  raw: RawColumns | null | undefined,
): MetricSpec | null {
  const { gatedColumns, tableAliases } = builtGate();
  if (!raw || !gatedColumns.size) return null;
  const names = [raw.column, raw.divideBy?.column, raw.preAggregate?.having?.column, raw.preAggregate?.topK?.column];
  const semantic = new Set<string>();
  for (const n of [...tables, raw.table]) for (const t of (n ? tableAliases.get(n) : undefined) ?? []) semantic.add(t);
  for (const t of semantic) {
    const cols = gatedColumns.get(t);
    for (const name of names) {
      const hit = name ? cols?.get(name) : undefined;
      if (hit) {
        return {
          kind: "not_computable",
          reason: `${name} is the data behind ${hit.metric}, which is not available for this brand — reading the column directly would give the figure that metric refuses. Needs: ${hit.unblockedBy}.`,
          unblockedBy: hit.unblockedBy,
        };
      }
    }
  }
  return null;
}

/** Tests and diagnostics: the gated columns as "semantic_table.column", sorted. Empty in legacy mode. */
export function gatedColumnNames(): string[] {
  return [...builtGate().gatedColumns].flatMap(([t, cols]) => [...cols.keys()].map((c) => `${t}.${c}`)).sort();
}

/** Tests only: forget which layers were gated and which tables and columns are absent. */
export function _resetCapabilityGateForTest(): void {
  const st = gate();
  st.unavailableTables = new Map();
  st.gatedColumns = new Map();
  st.tableAliases = new Map();
}
