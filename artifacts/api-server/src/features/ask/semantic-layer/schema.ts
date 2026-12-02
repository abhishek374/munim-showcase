/**
 * Munim Semantic Layer
 * Structured data dictionary for the AI agent — tables, columns, metrics, joins.
 * This is the single source of truth the agent uses to understand the data model.
 */
import { BUSINESS_TARGETS as T } from "./business-targets.js";
import { VIRTUAL_DIMENSIONS } from "./virtual-dimensions.js";
import { businessName } from "../../../lib/brand.js";
import { brandProxy, brandScoped } from "../../../lib/brand-context.js";
import { getBrand } from "../../../lib/brand-profile.js";
import { applyBrandOverlay, brandOnly, legacyOnly, legacyOr } from "./brand-overlay.js";
import { applyConventions, type ConventionId } from "./conventions.js";
import { applyCapabilityGate, registerLayerBuilder } from "../capability-gate.js";
import { applyShopifySessions } from "./shopify-sessions.js";
import { applyCustomerReturn } from "./customer-return.js";
import { applyShopifyMetrics } from "./shopify-metrics.js";
import { applyComposerMetrics } from "./composer-metrics.js";
import { oneHopLookup } from "./entity-graph.js";

export type ColumnType = "string" | "number" | "date" | "boolean" | "enum";

export interface ColumnDef {
  name: string;
  type: ColumnType;
  meaning: string; // business meaning
  /** A date attribute that repeats on a fixed cycle of days (weekday: 7).
   * RCA may split a change by it only when both windows are whole cycles —
   * then every value has the same number of days on each side and the split
   * says WHEN the change fell. An attribute without a cycle (month, occasion)
   * differs between any two periods by construction and is never scanned. */
  cycleDays?: number;
  grain?: string; // e.g. "one row per store-day"
  /**
   * DECLARED legal values of an `enum` column — a hand-written CONTRACT.
   * Rendered inline in the planner prompt (planner.ts semanticIndex) and
   * enforced before the network call (metric-tool.ts checkFilterValues): a
   * filter value outside this list is a plan error, never a silent
   * `value: null`.
   *
   * A plain `string` column needs NO entry here to get the same two
   * behaviours. Its real values are auto-discovered from data/v3 into
   * column-values.generated.ts and attached at runtime by column-values.ts —
   * which is strictly better for anything nobody has hand-typed, and cannot
   * go stale the way a typed list does (this file declares 3 price bands;
   * dim_sku has 4 — `pnpm check:column-values` now says so). Reach for
   * `enum` + `enumValues` only when the list is a genuine CONTRACT the data
   * must obey, not merely a description of what it currently holds.
   */
  enumValues?: string[];
  /**
   * B8 (7-Oct-2026, J11): the reading an answer takes whenever it uses this
   * column, stated to the owner as a "Read as:" line built in code
   * (reading-lines.ts definitionReadingLine) — e.g. a launch date that is the
   * first SALE, not the listing date. Only for a column whose everyday word
   * has two readings.
   */
  readAs?: string;
}

// ── Executable metric specs ───────────────────────────────────────────────────
//
// Every metric MUST carry a spec: either an executable definition the generic
// Python executor (POST /data/metric) can run against the real CSVs, or an
// explicit not_computable with the reason and what unblocks it. TypeScript
// refuses to compile a metric without one — there is no way to add a metric
// to the semantic layer that silently can't be computed. Column/table names
// in specs reference the REAL v3 table (a file in data/v3 or a v3.py derived
// table — v3.has_table), which is generally NOT the semantic table key this
// metric is listed under (v4_trading_day → agg_trading_day, order_lines →
// sales_category_day, …).

/**
 * A percentile aggregation, `P<n>` for n in 1..99 — P50 is the median, P90
 * the 90th percentile. Interpolated (DuckDB `quantile_cont`), the same
 * convention MEDIAN already uses, so P50 and MEDIAN agree exactly.
 *
 * Typed as a template literal rather than a fixed list so the planner can ask
 * for any percentile a question actually names (P75, P95, P99) without a
 * schema edit; the data service validates the number and 400s "unknown
 * aggregation" on anything outside 1..99, which the graph's bounded re-plan
 * feeds back to the planner.
 */
export type PercentileAggregation = `P${number}`;

export type Aggregation =
  | "SUM"
  | "COUNT"
  | "AVG"
  | "COUNT_DISTINCT"
  | "MEDIAN"
  | "MAX"
  | PercentileAggregation;

/**
 * Filter operators. `contains` is a case-insensitive SUBSTRING test on the
 * column's text form — server-side, so "SKUs with 'gift' in the name" is one
 * filtered call, not a full pull the caller sifts through. `is_null` /
 * `is_not_null` take NO value (any `value` present is IGNORED) — they are
 * the only ops for which `FilterSpec.value` may be omitted.
 */
export type FilterOp =
  | "eq"
  | "gte"
  | "lte"
  | "lt"
  | "gt"
  | "in"
  | "contains"
  | "is_null"
  | "is_not_null";

/** Ops that carry no value — `FilterSpec.value` is omitted (or ignored). */
export const VALUELESS_FILTER_OPS: ReadonlySet<string> = new Set(["is_null", "is_not_null"]);

export interface FilterSpec {
  column: string;
  op: FilterOp;
  /**
   * The compared value. `boolean` is in the union because the planner really
   * does emit it and the executor really does honour it — dim_sku's SCD2
   * `is_current eq true` is the standing example (dimension-resolver.ts).
   * Omitted for the valueless ops (is_null / is_not_null); the array form is
   * only meaningful for `in`.
   */
  value?: string | number | boolean | (string | number)[];
  /**
   * The value list comes from somewhere the model never reads. Only
   * meaningful with op "in", and `value` is then OMITTED. Two sources:
   *
   * - `{ upload, column }` — T11 (27-Sep-2026, ASK_UPLOAD_TABLES): a column
   *   of a session upload table (a CSV/XLSX the user attached, registered on
   *   the data service as `upload_<12hex>`). The data service resolves it in
   *   SQL (`column IN (SELECT "SKU" FROM upload_x)`), so a 300-id list is
   *   never transcribed by the model. metric-tool.ts's checkFilterValues
   *   rejects any other op, a filter carrying both, and an upload that is not
   *   one of the turn's own registered tables.
   * - `{ call, column, limit? }` — T7 (27-Sep-2026, ASK_PLAN_DEPENDENT_STEPS):
   *   a column of the RESULT ROWS of an EARLIER call in the same plan.
   *   `call` is the 0-based index into `metricCalls` (it must be smaller than
   *   the referencing call's own index — a forward or self reference is a
   *   plan error, never a hang); `column` is a key of that call's rows — its
   *   dimension column (`sku_id`, `store_id`), read as the raw id the
   *   executor returned, never a decorated `_name` label. The executor runs
   *   the dependency first, dedupes the column, and rewrites this filter to a
   *   plain `in` list before the data service sees it (`limit`, default and
   *   maximum 500 distinct values — more is a plan error naming the cap).
   *   The model never sees or copies the intermediate ids.
   */
  valueFrom?: { upload: string; column: string } | { call: number; column: string; limit?: number };
}

export type MetricSpec =
  | {
      kind: "simple";
      /** REAL v3 table name (data/v3 file or v3.py derived table), not the semantic table key. */
      table: string;
      aggregation: Aggregation;
      column: string;
      /** Standing filters baked into the metric (e.g. days_since_last_sale >= 90). */
      filters?: FilterSpec[];
      /**
       * Two-stage aggregation: group + aggregate FIRST, then apply the outer
       * aggregation across the groups. E.g. baseline = per-date SUM of sales,
       * then MEDIAN across dates. Runtime dimension (if any) is added to both.
       */
      preAggregate?: { groupBy: string[]; aggregation: Aggregation };
      /**
       * Baseline-style date window: only rows whose weekday matches the
       * as-of date's weekday, within the trailing N days. Mirrors prior_28().
       */
      sameWeekdayWindowDays?: number;
      /**
       * RCA anomaly gate only: sum of each date's own weekday-matched
       * baseline expectation (sameWeekdayWindowDays:28, per date) across a
       * window of N days ending at the (dateRange-filtered) latest date —
       * one call instead of N. Scalar only (no dimension). Mutually
       * exclusive with sameWeekdayWindowDays — the executor sets that
       * internally per day. See main.py _run_baseline_window.
       */
      baselineWindow?: number;
      /**
       * Snapshot semantics: keep only the rows of the LATEST day inside the
       * window (the maximum date among the rows that survive the window and
       * filters). For a table that is a series of snapshots
       * (inventory_snapshot) this is the only correct reading of "right now"
       * — a windowed SUM would add every snapshot in the window together.
       * With a dateRange: the latest snapshot as of the window's end; without:
       * the latest the table has. With topKByChange each of the two windows
       * reads its own latest snapshot (stock now vs stock N days ago).
       */
      latestOnly?: boolean;
      /**
       * Safe division (16-Sep-2026), the rawSpec ratio shape: this spec's own
       * `aggregation(column)` divided by `divideBy.aggregation(divideBy.column)`,
       * same table/filters/groupBy/dateRange as the numerator — one DuckDB
       * expression (`agg(num) / NULLIF(agg(den), 0)`, metric_sql.run_simple),
       * so a zero denominator is null, never Infinity or a 500. Only ever set
       * from metric-tool.ts's rawSpec resolution, never by a dictionary
       * metric (which reaches for `kind: "ratio"` below instead) — and
       * mutually exclusive with preAggregate/sameWeekdayWindowDays/
       * baselineWindow (the data service 400s the combination).
       */
      divideBy?: { column: string; aggregation: Aggregation };
    }
  | {
      kind: "ratio";
      numerator: MetricSpec;
      denominator: MetricSpec;
      /** Constant multiplier applied to the ratio (e.g. 1000 for "per 1000 sent"). Default 1. */
      scale?: number;
    }
  /** Store metadata attribute (config.py STORES) — e.g. sqft as a ratio denominator. */
  | { kind: "store_attr"; attr: "sqft" | "staff_count" | "baseline_daily_sales" }
  /**
   * v4 metric-function registry: `fn` names a registered Python metric function
   * (data-service metric_registry.REGISTRY) that reuses the board's OWN
   * computation — so Ask and the board return the same number for an
   * algorithmic metric (frozen capital, cover, transfers…) that a plain
   * mask→group→aggregate spec cannot express. Slice via dimension/filters.
   */
  | { kind: "registry"; fn: string }
  | { kind: "not_computable"; reason: string; unblockedBy: string };

/** The same measure on another data layer (see MetricDef.alternates). */
export interface MetricAlternate {
  /** Semantic table the alternate lives on. */
  table: string;
  layer: DataLayer;
  /** The alternate's own spec — a real computation, never a pointer to prose. */
  spec: MetricSpec;
  /** What differs, if anything (grain, a column the layer lacks, a filter that is implicit). */
  note?: string;
}

/** A sibling table that carries (approximately) the same measure at a finer
 * grain, giving RCA dimensions this metric's own table can never supply —
 * e.g. net_sales lives at store×day, but category-level sales exist on
 * order_lines and hourly revenue on transactions. Proxy scans are labeled
 * evidence, not exact decompositions: the measure may come from a different
 * universe (legacy vs v4) and shares are relative to the PROXY's own delta. */
export interface RcaProxy {
  table: string;
  metric: string;
  /** Dimensions worth scanning on the proxy (subset of its declared dims). */
  dimensions: string[];
  note: string;
  /** The levers of ONE member of the proxy's finest dimension (a product):
   * what RCA measures for the member that carried a move (ASK_RCA_LEVERS).
   * Every entry is a registered metric that can be grouped by that dimension.
   * `units` and `value` give volume, days sold and price per unit (value ÷
   * units); `demand` splits the member's orders by where they came from;
   * `stock` and `sessions` are read when the brand has them and reported as
   * not on record when it does not. */
  levers?: {
    units: { table: string; metric: string };
    value: { table: string; metric: string };
    demand?: { table: string; metric: string; by: string };
    stock?: { table: string; metric: string };
    sessions?: { table: string; metric: string };
  };
}

/** A metric→metric causal edge (SOMA-style metric tree, declared not learned).
 * `component` = an arithmetic identity side (net_sales = bills × avg_bill_value);
 * `influence` = a statistically/operationally linked metric on any table
 * (stockouts suppress sales). RCA runs its anomaly check on each 1-hop driver
 * so "which metric did it" is measured evidence, not planner luck — dimension
 * scans are structurally blind to another metric being the cause. */
export interface DriverEdge {
  table: string;
  metric: string;
  kind: "component" | "influence";
  /** "same" = driver and metric move together; "inverse" = driver up pushes metric down. */
  direction: "same" | "inverse";
  /** One-line prose for the answer's narration — why this edge exists. */
  relationship: string;
}

/**
 * How "what needs you today" (the Actions-across-boards surface) reads this
 * metric — HANDOFF-actions-across-boards.md §9.1. Evaluated by the shared
 * `severityFor()` function (`features/actions/severity.ts`, §10.1) — never by
 * board/provider code. One entry per dimension TYPE ("net sales × store_id"),
 * never per dimension value. A metric may carry more than one (e.g. a network
 * scalar policy and a per-store policy).
 *
 * Phase 1a (this field + `severityFor`) only declares the policy and computes
 * what it WOULD say — see `severity.ts`'s module doc for shadow-mode status.
 * The generic server-side scanner that would run these automatically (§10.2)
 * is Phase 1b and does not exist yet.
 */
export interface AlertPolicy {
  /** Group-by column (must be in the table's `dimensions`), or null for the
   *  network scalar. For a `registry`-kind metric whose Python function
   *  returns rows at a finer grain than any declared dimension (e.g. SKU ×
   *  store), this names that implicit key (§9.4) rather than a real column. */
  dimension: string | null;
  /** Comparison window in days. 1 = yesterday vs its own expectation. */
  windowDays: number;
  /** How "expected" is computed. */
  baseline:
    | { method: "weekday_matched"; historyWindows: 4 } // = computeAnomalyCheck
    | { method: "forecast_band"; lowerColumn: string; upperColumn: string; centerColumn: string }
    | { method: "target"; targetKey: string } // BUSINESS_TARGETS[targetKey]
    | { method: "metric"; metric: string; label: string } // a sibling metric on the same table IS the expectation (the demand forecast)
    | { method: "trailing"; days: number } // the same metric over the N days immediately before the window (the Web Flow board's own baseline)
    | { method: "none" }; // magnitude-only (a stock-out exists or it doesn't)
  /** Which way is bad. */
  direction: "down" | "up" | "either";
  /** How "₹ at stake" is derived for ranking and for the floor. */
  impact:
    | { kind: "gap_vs_expected" } // |observed − expected| in the metric's unit (must be INR)
    | { kind: "value" } // the metric's own value (₹ frozen, ₹/day unserved)
    | { kind: "value_times"; metric: string } // e.g. units gap × list_price (registry fn)
    /** For a non-₹ metric (a rate, days of cover): the deviation as a share of a named ₹
     *  figure over the same window — "conversion 10% under baseline puts ~10% of the
     *  window's web sales at stake". A scale the row says is one, never lost sales. */
    | { kind: "share_of"; metric: string; label: string; table?: string; filters?: { column: string; op: "eq"; value: string }[] }
    /** For a ratio whose denominator is a ₹ stock (days of cover = stock ÷ daily COGS): the ₹ of
     *  stock that would close the gap to the expectation — (expected − observed) ÷ observed × the
     *  named ₹ figure. A purchase requirement, said so, never lost sales. */
    | { kind: "restore_stock"; metric: string; label: string; table?: string; filters?: { column: string; op: "eq"; value: string }[] };
  materiality: {
    /** Below this ₹ at stake nothing is emitted, whatever the deviation. */
    minImpactInr: number;
    /** Optional: below this expected base the entity is too small to judge
     *  statistically (a ₹8k/day store swings ±30% on noise). */
    minBaseInr?: number;
    /** Optional: at least this many history points behind `typical` — else
     *  the entity is emitted no higher than needs_look (§9.3 rule 5). */
    minHistoryPoints?: number;
  };
  /** Optional worth_knowing trigger: same-direction deviation N days running
   *  while still inside the band (R1's "3+ consecutive days", made real). */
  trend?: { consecutiveDays: number };
  /** Optional: a policy that is informational by construction (a forecast
   *  note, a transfer opportunity) — capped at worth_knowing, floor only. */
  informational?: true;
  /** Optional override of the default 4% noise floor (§9.2) below which a
   *  deviation is measurement noise even for a perfectly stable metric. */
  floorPct?: number;
  /**
   * Present = the registry look-back scanner (actions/scan/registry.ts, HANDOFF
   * §10.2 / §21) evaluates this policy every pass: the metric over `windowDays`
   * against `expected`, per `dimension` key and/or the total, gated by
   * `severityFor`, written to the insight ledger under `board`. Absent = the
   * policy is a Phase 1a shadow the board providers still evaluate themselves.
   */
  lookback?: LookbackSpec;
}

export interface LookbackSpec {
  /** The board whose "What needs you today" tile and pane group owns the row. */
  board: string;
  /** Read each `dimension` key, the total (no dimension), or both. Default: each when a dimension is set, else total. */
  entities?: "each" | "total" | "both";
  /** What "should have been". `metric`: a sibling metric on the same table (the forecast). */
  expected:
    | { kind: "metric"; metric: string; label: string }
    | { kind: "weekday_matched" }
    | { kind: "trailing"; days: number }
    | { kind: "target"; targetKey: string };
  /** The imperative next step (guidelines §7). `{name}`, `{n}`, `{window}`, `{metric}`, `{expected}` are filled. */
  action: {
    each: string;
    total?: string;
    /** The total's step for a brand with no physical stores (an online-only
     *  Shopify brand): there a store_id policy reads the total only, and no
     *  action may send anyone to a store lead or a shop floor. */
    noStores?: string;
  };
  /** How the total row is named ("The network", "The website"). */
  totalLabel?: string;
  /** The total's name for a brand with no physical stores ("The business") — "network" means a chain of stores. */
  totalLabelNoStores?: string;
  /** Replaces "expectation is the {expected}, not last year" in the contextLine when the basis needs its own words. */
  basis?: string;
  /** false = no investigation target (a registry ratio the engine cannot slice). Default true. */
  investigate?: boolean;
}

/** A factor that would plausibly explain this metric's move but for which NO
 * data source exists in Munim at all (footfall, weather). Declared beside
 * `drivers` so an investigation can SAY it could not check it — "not
 * measurable" is a stated finding, never a silent omission
 * (HANDOFF-actions-across-boards.md §19.2). Never executed, never a driver. */
export interface UnmeasuredFactor {
  /** How the panel names it: "Footfall". */
  factor: string;
  /** Why it cannot be checked, in one clause — what is absent, and what stands in for it if anything. */
  reason: string;
}

/**
 * Anomaly gate v2 (.agents/specs/anomaly-gate-v2.md §3, §6) — what the gate
 * cannot read off the spec/unit metadata, declared per metric. Every field
 * is optional: the gate derives the kind from `spec` + `unit`, weekly
 * seasonality from a daily table, and the slice dimensions from the LLM's
 * ranking of a code-built pool; a declaration here overrides or seeds that.
 * Domain-general on purpose — a finance tenant declares
 * `sliceBy: ["cost_centre", "account"]`, procurement `["supplier"]`.
 */
export interface MetricAnomalyProfile {
  /** Override the metadata-derived kind (e.g. a SUM that is really a count, or a registry metric that IS a daily amount). */
  kind?: "amount" | "count" | "average" | "rate" | "ratio" | "level";
  /** Ordered dimensions always worth slicing for this metric — always included in the scan, before the LLM's picks. */
  sliceBy?: string[];
  /** Rates only: minimum denominator (trials) before a rate can be judged — below it the row is "insufficient volume". Default 30. */
  minDenominator?: number;
  /** Noise floor in % of expected below which a deviation is never flagged (default 4). */
  floorPct?: number;
  /** A declared target PER PERIOD (per day at day grain) — enters the baseline race as the `target` candidate and marks the metric as target-bearing for gap-to-target questions. */
  target?: number;
}

/** A generic date lookup: the dates on `table` whose `column` is one of `values` (retail: dim_date.occasion_phase ∈ {peak, post}; finance: is_month_end = true). */
export interface CalendarExclusion {
  table: string;
  dateColumn: string;
  column: string;
  values: (string | number | boolean)[];
  /** Optional: the column naming the occasion (retail: occasion_code) — the
   *  gate reports it for the current and comparison windows so a calendar
   *  fact is citable as CONTEXT ("the comparison Saturday was the Friendship
   *  Day peak"), never as the cause of a move the gate measured as noise. */
  labelColumn?: string;
}

/** Per-table anomaly declarations — seasonality, calendar exclusions and a default slice list every metric on the table inherits. */
export interface TableAnomalyProfile {
  /** The period the baseline should match on. Default for a daily table: weekly. */
  seasonality?: "weekly" | "monthly" | "business-day" | "none";
  /** Dates to drop from a baseline pool (kept in the runner-up candidate so the pull is visible). */
  calendarExclusions?: CalendarExclusion;
  /** Default slice dimensions for metrics on this table that declare none. */
  sliceBy?: string[];
}

export interface MetricDef {
  name: string;
  displayName: string;
  /** Human-readable prose — documentation only, never executed. */
  formulaDescription: string;
  unit: string;
  baselineRule: string;
  /** The executable definition (or explicit not_computable). REQUIRED. */
  spec: MetricSpec;
  /**
   * "reference" — a comparator series (a baseline, target or forecast) an
   * actual is measured AGAINST, never the thing that moved. RCA and the
   * anomaly gate never pick it as the investigated metric while an actual
   * qualifies ("why did Whitefield trade below baseline" investigates
   * net_sales, not the baseline). Omitted = an ordinary measure.
   */
  role?: "reference";
  /** Anomaly gate v2 declarations (kind override, slice list, denominator floor, target) — see MetricAnomalyProfile. */
  anomalyProfile?: MetricAnomalyProfile;
  /** Finer-grain sibling metrics RCA scans for dimensions this table lacks. */
  rcaProxies?: RcaProxy[];
  /** PRODUCT-LEVEL proxies, scanned with the others under ASK_RCA_KEY_DRIVERS
   * (.agents/specs/rca-augmented-analytics.md §12): a metric whose own table
   * has no product axis (orders on the order table) names the product-grain
   * metric that shows WHICH category and product moved. Narration-only, like
   * rcaProxies; they fold into rcaProxies when the flag becomes the default. */
  productProxies?: RcaProxy[];
  /** 1-hop causal drivers RCA checks for their own anomalies (see DriverEdge). */
  drivers?: DriverEdge[];
  /** How "what needs you today" reads this metric (HANDOFF-actions-across-boards.md §9.1). */
  alertPolicies?: AlertPolicy[];
  /** Named factors with no data source — what an investigation must report as not checkable (see UnmeasuredFactor). */
  unmeasured?: UnmeasuredFactor[];
  /**
   * Dimensions this ONE metric's registry function understands that are NOT
   * in the table's own `dimensions` list — because no other metric on the
   * table can group by them. The *_by_period web-flow metrics are the case:
   * their Python function (metric_registry.py) takes dimension=['period']
   * and refuses everything else, but "period" (yesterday/last_7d_avg/
   * last_30d_avg/last_month_avg/current_month_avg/last_same_weekday) is a
   * label this function invents at query time, not a column of
   * fact_web_event — so it does not belong in TableDef.dimensions (that
   * would advertise "period" as valid for sessions/mobile_error_session_rate/
   * etc, which reject it). Checked per-call by resolveSpec's dimension loop
   * in metric-tool.ts, right after `metric` resolves, and rendered per-metric
   * (not per-table) by planner.semanticIndex() — keep both in step with any
   * new entry here.
   */
  extraDimensions?: string[];
  /**
   * The SAME measure on another data layer, when one exists — e.g. net_sales
   * on v4_trading_day (aggregate) is also SUM(net_sales_inr) on sales_sku_day
   * (intermediate) and on sales_line (raw), and the three reconcile exactly.
   * `spec` above stays the preferred (cheapest) source; alternates are listed
   * freshest-last so a resolver can walk down when the preferred layer lags
   * the asked window. Declared, not routed, in stage 1 — rendered into the
   * prompts so the answer can say which layer served which dates once the
   * executor does the routing (stage 2).
   */
  alternates?: MetricAlternate[];
  /**
   * B8 (7-Oct-2026, J9): the two sides this metric compares, in the owner's
   * words, with `{anchor}` for the call's anchor filter value ("orders with
   * {anchor} against orders without {anchor}"). When the router's reading
   * names the comparison asked, finalize states this one beside it
   * (reading-lines.ts comparisonReadingLine), so a different comparison is
   * never silent. Retest-b9 (J9): `{partner|words}` is the call's with_*
   * filter value (the partner), else `words`; a comparison with a partner slot
   * depends on the call, so its line is stated even when no comparison was read.
   */
  comparison?: string;
  /**
   * The DEFAULT comparison rule (ASK_DEFAULT_COMPARISON, default-comparison.ts):
   * how a period answer that names no comparison compares this metric.
   * "additive" — per day against a trailing window (1 day → the 7 days before;
   * 2–7 days → the 30 days before; longer → the previous equal period);
   * "ratio" — the same ratio over that window (a ratio of sums); "period" — a
   * distinct count (customers) against the previous period of the same length
   * (the same day last week for one day), never per day; "none" — no
   * default comparison. Omitted = the generic default by the spec's kind
   * (comparisonKindOf: SUM / COUNT additive, ratio / AVG / a percent unit ratio).
   */
  defaultComparison?: "additive" | "ratio" | "period" | "none";
  /** Metric-level gotchas (S3): what this metric silently does or does not do. */
  gotchas?: string[];
  /**
   * Munim's number conventions this metric is computed under (ex-GST, calendar
   * days, identified customers only, merged categories) — written by
   * applyConventions from the ONE rule set in conventions.ts; set here by hand
   * only to override it.
   */
  conventions?: ConventionId[];
}

/** Derived, never hand-set. */
export function isComputable(m: MetricDef): boolean {
  return m.spec.kind !== "not_computable";
}

/** The unit the percentage metrics declare — exactly "%", so a prose unit that merely mentions one ("mixed (rates in %, …)") is not read as a percentage. */
export function isPercentUnit(unit: string): boolean {
  return unit.trim() === "%";
}

/**
 * A "%"-unit metric's returned value in PERCENT POINTS (35.7 for 35.7%) — the
 * one place the scale of a percentage is decided. Derived from the spec the
 * data service executes, never hand-set per metric and never guessed from the
 * value's size: stockout_rate returns 0.17 and means 0.17%.
 *
 * The data service does not return every "%" metric on the same scale
 * (checked 27-Sep-2026 by running all 55 against data/v3):
 *  - a `ratio` spec returns numerator ÷ denominator × `spec.scale` (main.py
 *    _run_spec), so the default scale of 1 is a 0–1 FRACTION
 *    (gross_margin_pct 0.357, the web funnel and campaign rates) and
 *    scale 100 is already percent points (sku_discount_rate_pct);
 *  - a `registry` function multiplies by 100 in Python and a `simple` spec
 *    reads a baked *_pct column — both return percent points as they are.
 * The answer model makes the same conversion when it writes "35.7%" from a
 * gathered 0.357 (answer-validator.ts isGrounded accepts the ×100 reading);
 * code that prints a "%" metric must come through here instead.
 */
export function percentPoints(m: MetricDef, value: number): number {
  if (m.spec.kind !== "ratio") return value;
  return (value * 100) / (m.spec.scale || 1);
}

export type DataLayer = "raw" | "intermediate" | "aggregate" | "dimension";
/** Freshest first — the order a resolver walks when an upper layer lags. */
export const DATA_LAYER_ORDER: readonly DataLayer[] = ["raw", "intermediate", "aggregate"];

export interface TableDef {
  name: string;
  description: string;
  grain: string;
  /**
   * When to pick THIS table over others — the disambiguation rule the planner
   * reads when a metric could plausibly come from more than one place.
   * Ported from the data service's manifest.py (the CSV-accurate schema).
   */
  useWhen: string;
  /** The REAL CSV backing this semantic table (null = no CSV exists). */
  realSource: string | null;
  /**
   * The REAL table's default date column for dateRange filtering (null = the
   * table has no time axis). Varies per table — date / week_ending /
   * sent_date — so it's declared here, never guessed.
   */
  dateColumn: string | null;
  /**
   * Columns on the REAL table that are valid groupBy/filter dimensions.
   * get_metric's dimension/filter params are validated against this list —
   * dimension validity is checked in code, never inferred from prose.
   */
  dimensions: string[];
  columns: ColumnDef[];
  metrics: MetricDef[];
  /**
   * Excluded from the planner's context entirely (semanticIndex() filters it
   * out) once every metric on this table has a preferred replacement
   * elsewhere. A prose-only "DEPRECATED"/"DO NOT USE" useWhen was tried first
   * (inventory_snapshot) and didn't stop the planner from still picking it —
   * the table was shown every call regardless of what its own useWhen said.
   * This is the real switch; don't rely on useWhen prose alone to deter use.
   */
  hidden?: boolean;
  /**
   * The DATA LAYER this table sits in (10-Sep-2026, mirrors data-service
   * layers.py — `pnpm check:layers` fails when the two disagree):
   *   raw           what the source system emitted, stored as it arrived —
   *                 the freshest a table can be (bill lines, web events,
   *                 order lines, the inventory snapshot, footfall)
   *   intermediate  a fact rebuilt from raw at a working grain (SKU-day,
   *                 customer-visit, SKU-day forecast); refreshes after raw
   *   aggregate     the pre-shaped rollups boards read first (store-day,
   *                 hour, period, league, campaign); cheapest, last to refresh
   *   dimension     reference tables, no freshness axis of their own
   * The same measure often lives on all three (net sales on v4_trading_day,
   * sales_sku_day and sales_line). The aggregate is preferred for cost; when
   * its refresh lags the question's window the tail comes from the layer
   * below and the two are unioned at the boundary. Stage 1 declares this
   * (and renders it into the prompts); the executor that routes on it is
   * stage 2 — see docs/features/data-layers.md.
   */
  layer: DataLayer;
  /** The tables this one is computed from (lineage), by REAL table name. Empty for raw tables. */
  derivedFrom?: string[];
  /** Expected refresh cadence once real sources land: "hourly" | "daily" | "weekly" | "on-change". */
  refresh?: string;
  /**
   * The RAW table a one-hop enrichment join should reach this entity's
   * columns through, for an entity whose own TableDef is not backed by a
   * scannable file (`realSource: null` — `stores` is served from the data
   * service's static store config, so findJoinPath had nothing to name and
   * every "… in North zone stores" question failed as an unknown column,
   * even though this table's and sales_sku_day's useWhen both promise the
   * join).
   *
   * `columns` is an EXPLICIT allowlist, not a mirror of `columns` above: the
   * two shapes are only partly the same (this entity's `name`/`location`
   * are dim_store's `store_name`/`locality`, and `baseline_daily_sales` is a
   * config-only planning number with no v3 source at all). Listing only the
   * columns that exist under the SAME name on the raw table keeps
   * findJoinPath from proposing a join the executor would 400 on.
   *
   * Nothing else reads this — the entity's store_attr metrics, its prompt
   * entry and its realSource are all unchanged.
   */
  joinSource?: { table: string; columns: string[] };
  /**
   * The three fields a data-context interview captures that a schema usually
   * does not (blueprint S3, 15-Sep-2026; borrowed from Claude's Data plugin
   * data-context-extractor). All optional; rendered into the planner's
   * semantic index (all three), the answer node's semantic block (filter and
   * gotchas) and SEMANTIC.md.
   *
   * alwaysFilter — the filter every query on this table must carry unless the
   * question explicitly asks otherwise ("is_current = true"). One line.
   * gotchas — the mistakes a new analyst makes with this table: non-unique
   * names, snapshot-vs-series, synthetic-data limits, which column is the date.
   * sampleQuestions — two or three questions phrased the way a store owner asks
   * them, so the planner has a phrasing anchor for the table.
   */
  alwaysFilter?: string;
  gotchas?: string[];
  sampleQuestions?: string[];
  /** Anomaly gate v2: seasonality, calendar exclusions, default slices — see TableAnomalyProfile. */
  anomalyProfile?: TableAnomalyProfile;
  /**
   * A SNAPSHOT table — semi-additive: each row is an entity's state on one
   * day, so its measures add across entities, never across dates. The data
   * service enforces it (layers.py SNAPSHOTS, the one declaration; this is its
   * mirror, held equal by `pnpm check:layers`): a call with no date
   * dimension/filter reads ONE snapshot — the latest when it has no dateRange
   * (echoed as meta.window), the latest inside its dateRange otherwise — and
   * flags meta.latestSnapshot. A series across snapshot dates has to be asked
   * for with the date on the call.
   */
  snapshot?: boolean;
}

export interface JoinDef {
  id: string;
  leftTable: string;
  rightTable: string;
  on: string; // human-readable join condition
  joinType: "inner" | "left" | "right";
  description: string;
}

export interface SemanticLayer {
  tables: Record<string, TableDef>;
  joinRegistry: Record<string, JoinDef>;
}

/**
 * Metric-tree tier classification (kept as one central map so the whole
 * taxonomy is reviewable at a glance):
 *  - L0: a board's headline metric — the roots of the metric tree.
 *  - L1: a measured cause — appears as a DriverEdge source or carries
 *    drivers of its own one hop below an L0.
 *  - reference: a comparison line or calendar counter (baseline, forecast,
 *    target, pacing) — NEVER a tree node; it explains nothing, it is what
 *    metrics are compared AGAINST. The drift guard enforces this.
 * Unlisted metrics are unclassified: candidates awaiting a tier decision
 * when their board gets the metric-tree treatment.
 */
export type MetricTier = "L0" | "L1" | "reference";
export const METRIC_TIERS: Record<string, MetricTier> = {
  "v4_trading_day.net_sales": "L0",
  "v4_trading_day.gross_profit": "L0",
  "v4_inventory_current.capital_in_stock": "L0",
  "v4_inventory_snapshot.frozen_capital": "L0",
  "drop_sellthrough.sell_through_by_drop": "L0",
  "fact_order_line.online_net_sales": "L0",

  "v4_trading_day.bills": "L1",
  "fact_web_event.sessions": "L1",
  "fact_web_event.website_conversion_rate": "L1",
  "fact_web_event.orders_per_purchasing_session": "L1",
  "fact_order_line.online_aov": "L1",
  "fact_web_event.session_to_view_rate": "L1",
  "fact_web_event.view_to_cart_rate": "L1",
  "fact_web_event.cart_to_checkout_rate": "L1",
  "fact_web_event.checkout_to_purchase_rate": "L1",
  "v4_trading_day.avg_bill_value": "L1",
  "v4_trading_day.units_sold": "L1",
  "v4_trading_day.gross_margin_pct": "L1",
  "v4_inventory_snapshot.stockout_rate": "L1",
  "v4_inventory_snapshot.stockouts_on_sellers": "L1",
  "v4_inventory_snapshot.days_of_cover": "L1",
  "v4_inventory_snapshot.dead_stock_value": "L1",
  "v4_inventory_current.aged_stock_value": "L1",
  "campaigns.incremental_revenue": "L1",
  "campaigns.delivery_rate": "L1",
  "campaigns.open_rate": "L1",
  "campaigns.treated_purchase_rate": "L1",
  "campaigns.holdout_purchase_rate": "L1",
  "fact_web_event.funnel_revenue_exposure": "L1",
  "fact_web_event.cart_to_purchase_rate": "L1",
  "fact_site_probe_minute.site_uptime_pct": "L1",
  "v4_stock_movement.receipts_vs_expected": "L1",
  "fact_web_event.search_query_diagnosis": "L1",
  "fact_web_event.search_suggestion_ctr": "L1",
  "fact_web_event.search_to_cart_rate": "L1",
  "fact_web_event.search_revenue_exposure": "L1",
  "fact_web_event.payment_revenue_exposure": "L1",
  "fact_web_event.payment_failure_rate_by_segment": "L1",
  "fact_web_event.payment_funnel_stage_gap": "L1",
  "fact_web_event_item.product_opportunity_score": "L1",
  "fact_web_event_item.sku_view_to_cart_rate": "L1",
  "fact_web_event_item.sku_cart_to_purchase_rate": "L1",
  "fact_web_event_item.sku_entry_sessions": "L1",
  "fact_web_event_item.product_stock_context": "L1",
  "fact_order_line.net_sales_gap_contribution": "L1",
  "fact_returns.return_exposure_value": "L1",
  // Conversion carries a footfall driver since 5-Sep (v4_input_metrics.footfall / conversion_rate).
  "v4_input_metrics.conversion_rate": "L1",
  // In-stock rate carries a stockout_lost_sales driver (component, inverse) — a measured tree node, not a reference.
  "v4_input_metrics.in_stock_rate": "L1",

  "v4_trading_day.baseline": "reference",
  "v4_trading_day.baseline_profit": "reference",
  "v4_trading_day.forecast_net_sales": "reference",
  "v4_trading_day.mtd_sales": "reference",
  "v4_trading_day.mtd_pace": "reference",
  "targets.target": "reference",
  "targets.vs_target": "reference",
  "drops.days_into_cycle": "reference",
  "hourly_billing.hourly_pacing": "reference",
};
export const metricTier = (table: string, metric: string): MetricTier | undefined =>
  METRIC_TIERS[`${table}.${metric}`];

/**
 * The base layer, brand-neutral except for the items wrapped in legacyOnly() /
 * legacyOr() — the legacy (PilotStore POS) overlay, kept only when no brand
 * folder is loaded (brand-overlay.ts). SEMANTIC_LAYER below is what callers read.
 *
 * A function (multi-brand): its legacyOnly()/legacyOr()/brandOnly() items and
 * business name are the CURRENT brand's, so it is built once per brand.
 */
function baseSemanticLayer(): SemanticLayer {
  return {
  tables: {
    // ── v4 universe (the go-forward common layer) ────────────────────────────
    // These read the v3 parquet star schema — the SAME data the boards render
    // from — so Ask and the boards answer from one universe. Their spec.table
    // values name v3 files (executable since the metric executor now resolves
    // data/v3/*; see main.py _metric_table_df). One PARAMETERISED metric per
    // concept: slice by passing a dimension/filter, never a metric-per-value.
    // Metrics needing the board's exact algorithm (latest snapshot, velocity,
    // greedy transfer matching, GMROI) are marked not_computable here and become
    // registry functions that reuse the board's own computation in Phase 3 —
    // deliberately NOT re-answered from the stale legacy universe.
    v4_trading_day: {
      name: "v4_trading_day",
      layer: "aggregate",
      derivedFrom: ["sales_sku_day", "footfall", "fact_order_line", "forecast_sku_day"],
      refresh: "daily",
      description:
        "v4 · daily trading aggregate — net/gross sales, units, bills, COGS, margin, plus the demand forecast and weekday baseline, one row per store-day. The canonical daily sales fact the boards render from.",
      grain:
        "1 row per store × calendar day (grain_level='store'); pre-summed network and channel rollups share the table under grain_level='network'|'channel'",
      useWhen:
        "Any network/store daily sales, units, bills, margin or trend question. This is the one (v4) universe every board reads. ALWAYS filter grain_level='store' (the metrics below already do) so store rows are never mixed with the pre-summed network/channel rollups.",
      gotchas: [
        "aggregate layer, settled days only: for today or an unsettled day step down to sales_sku_day, then sales_line, and read the whole window from that one layer",
        legacyOr(
          "\"yesterday\" is the table's latest date, never the wall clock (2026-08-08 in the synthetic universe)",
          "\"yesterday\" is the table's latest date, never the wall clock",
        ),
      ],
      sampleQuestions: [
        "How did the network trade yesterday?",
        ...legacyOnly("Net sales by store for the last 7 days vs the same days last week", "Which store is furthest below its weekday baseline this week?"),
      ],
      realSource: "data/v3/agg_trading_day.parquet",
      dateColumn: "date",
      // Anomaly gate v2 declarations (this TENANT's calendar and slices —
      // the gate itself reads only these fields, never the retail meaning).
      anomalyProfile: {
        seasonality: "weekly",
        calendarExclusions: { table: "dim_date", dateColumn: "date", column: "occasion_phase", values: ["peak", "post"], labelColumn: "occasion_code" },
        sliceBy: ["store_id"],
      },
      dimensions: ["store_id", "grain_level", "date"],
      columns: [
        { name: "date", type: "date", meaning: "Trading day (YYYY-MM-DD)" },
        { name: "store_id", type: "string", meaning: "Store id (s1–s11, web) — 'NETWORK' on rollup rows" },
        { name: "grain_level", type: "enum", meaning: "Row grain", enumValues: ["store", "network", "channel"] },
        { name: "net_sales_inr", type: "number", meaning: "Net sales after returns/discount, INR" },
        { name: "gross_sales_inr", type: "number", meaning: "Gross sales before discount, INR" },
        { name: "discount_inr", type: "number", meaning: "Discount value, INR" },
        { name: "cogs_inr", type: "number", meaning: "Cost of goods sold, INR" },
        { name: "units", type: "number", meaning: "Units sold" },
        { name: "bills", type: "number", meaning: "Bill/transaction count" },
        { name: "gross_margin_pct", type: "number", meaning: "Gross margin %, i.e. (1 - cogs_inr/net_sales_inr) × 100" },
        { name: "forecast_net_sales_inr", type: "number", meaning: "Demand forecast for net sales, INR" },
        { name: "baseline_inr", type: "number", meaning: "Weekday-matched baseline expectation, INR — from the days since the member's last located level change only" },
        { name: "gross_profit_inr", type: "number", meaning: "Gross profit = net_sales_inr − cogs_inr, INR" },
        { name: "baseline_profit_inr", type: "number", meaning: "Weekday-matched gross-profit baseline expectation, INR — same days as baseline_inr" },
        { name: "baseline_since", type: "date", meaning: "The first day of the level the baseline is drawn from (the last located level change); null when sales never jumped to a new level" },
        { name: "baseline_basis", type: "string", meaning: "'weekday' = median of 2–4 same weekdays since the level change; 'level' = mean of the preceding 7 days since the change (too few same weekdays yet); null = no baseline yet" },
      ],
      metrics: [
        {
          name: "net_sales",
          displayName: "Net Sales (₹)",
          formulaDescription:
            "SUM(net_sales_inr) over store-grain rows. Group by store_id for per-store; omit for the network total. Filter date for a window.",
          unit: "INR",
          baselineRule: "vs weekday-matched baseline_inr, or the prior like-for-like period",
          anomalyProfile: { sliceBy: ["store_id"] },
          // Actions across boards, look-back (HANDOFF §21): the store's last 7 /
          // 28 days against the demand forecast — the same expectation the
          // board's own daily rule uses. NOT the weekday baseline: in the
          // festival run-up every store sits 40–60% above it for a month.
          alertPolicies: [
            {
              dimension: "store_id",
              windowDays: 7,
              baseline: { method: "metric", metric: "forecast_net_sales", label: "forecast" },
              direction: "down",
              impact: { kind: "gap_vs_expected" },
              materiality: { minImpactInr: 50_000, minBaseInr: 100_000, minHistoryPoints: 3 },
              lookback: {
                board: "network-pulse",
                entities: "both",
                totalLabel: "The network",
                totalLabelNoStores: "The business",
                expected: { kind: "metric", metric: "forecast_net_sales", label: "forecast" },
                action: {
                  noStores: "Read the week's orders, average order and top SKUs against the forecast before the weekly review — check traffic, ads and out-of-stock bestsellers first.",
                  each: "Ask the {name} store lead what changed this week — stock, staffing or footfall — before the weekly review.",
                  total: legacyOr("Read the store split before the weekly review — a network week that is short usually has two or three stores behind it, not eleven.", "Read the store split before the weekly review — a short network week usually has a few stores behind it, not all of them."),
                },
              },
            },
            {
              dimension: "store_id",
              windowDays: 28,
              baseline: { method: "metric", metric: "forecast_net_sales", label: "forecast" },
              direction: "down",
              impact: { kind: "gap_vs_expected" },
              materiality: { minImpactInr: 150_000, minBaseInr: 400_000, minHistoryPoints: 3 },
              lookback: {
                board: "network-pulse",
                entities: "both",
                totalLabel: "The network",
                totalLabelNoStores: "The business",
                expected: { kind: "metric", metric: "forecast_net_sales", label: "forecast" },
                action: {
                  noStores: "Take the month to the weekly review as a gap, not a bad day — check the range on the site, ad spend and the campaigns sent over the month.",
                  each: "Take {name} to the weekly review as a month-long gap, not a bad day — check its ranging, staffing and the campaign sends it was in over the month.",
                  total: "Review the network's month at the weekly review — a sustained gap across stores points at range or demand, not one store's floor.",
                },
              },
            },
          ],
          spec: {
            kind: "simple",
            table: "agg_trading_day",
            aggregation: "SUM",
            column: "net_sales_inr",
            filters: [{ column: "grain_level", op: "eq", value: "store" }],
          },
          rcaProxies: [
            {
              table: "order_lines",
              metric: "category_sales",
              dimensions: ["category"],
              note: "category-grain net sales (v3 sales_category_day — sales_sku_day rolled up by dim_sku category; since 8-Sep-2026 the store-day aggregate is derived from this same SKU fact, so category sums reconcile exactly with v4_trading_day net sales)",
            },
            {
              table: "hourly_billing",
              metric: "hourly_revenue",
              dimensions: ["hour"],
              note: "hour-grain net sales (v3 agg_trading_hour, store grain — sums to the v4 daily total)",
            },
            {
              table: "v4_customer_day",
              metric: "identified_sales",
              dimensions: ["customer_type"],
              note: legacyOr(
                "identified (loyalty-linked) customers only — fresh vs repeat share of THEIR sales; the unidentified remainder of net sales is invisible here, so treat shares as directional and say so",
                "identified customers only (orders that carry a customer id) — fresh vs repeat share of THEIR sales; the unidentified remainder of net sales is invisible here, so treat shares as directional and say so",
              ),
            },
          ],
          // Sales-first metric tree (PilotStore: physical stores + Shopify web
          // front, both landing in this table as store rows incl. store_id
          // 'web'). Components are the traffic × basket identity; influences
          // are the operational levers most likely to move it.
          drivers: [
            {
              table: "v4_trading_day",
              metric: "bills",
              kind: "component",
              direction: "same",
              relationship: "net_sales = bills × avg_bill_value — the TRAFFIC side: fewer customers billing means fewer rupees even at a steady basket",
            },
            {
              table: "v4_trading_day",
              metric: "avg_bill_value",
              kind: "component",
              direction: "same",
              relationship: "net_sales = bills × avg_bill_value — the BASKET side: smaller baskets shrink sales even at steady traffic",
            },
            {
              table: "v4_inventory_snapshot",
              metric: "stockout_rate",
              kind: "influence",
              direction: "inverse",
              relationship: "stock-outs on proven sellers suppress sales — customers walk without the item they came for",
            },
            {
              table: "campaigns",
              metric: "incremental_revenue",
              kind: "influence",
              direction: "same",
              relationship: "campaign activity (WhatsApp/SMS sends) lifts sales during and shortly after the send window",
            },
          ],
          // What a store owner would also ask about and Munim cannot check —
          // declared so an investigation reports them as not measurable
          // rather than checking only what it can and saying nothing
          // (actions-across-boards §19.1/§19.2, verified against the data).
          // Footfall itself is now measurable (footfall.parquet wired up
          // 5-Sep as v4_input_metrics.footfall/conversion_rate) — only
          // weather and marketing-spend-skew remain genuinely unmeasured.
          unmeasured: [
            { factor: "Weather", reason: "no weather feed is joined to the trading calendar" },
            {
              factor: "Marketing spend skew",
              reason: "campaign sends are checked, but whether spend was allocated away from this store is not modeled",
            },
          ],
          alternates: [
            { table: "sales_sku_day", layer: "intermediate", spec: { kind: "simple", table: "sales_sku_day", aggregation: "SUM", column: "net_sales_inr" }, note: "same rupees, SKU grain \u2014 reconciles exactly (derived_sales.py)" },
            { table: "sales_line", layer: "raw", spec: { kind: "simple", table: "sales_line", aggregation: "SUM", column: "net_sales_inr" }, note: "bill lines; the freshest copy of the same rupees" },
          ],
        },
        {
          name: "gross_sales",
          displayName: "Gross Sales (₹)",
          formulaDescription: "SUM(gross_sales_inr) over store-grain rows.",
          unit: "INR",
          baselineRule: "vs prior like-for-like period",
          spec: {
            kind: "simple",
            table: "agg_trading_day",
            aggregation: "SUM",
            column: "gross_sales_inr",
            filters: [{ column: "grain_level", op: "eq", value: "store" }],
          },
          alternates: [
            { table: "sales_sku_day", layer: "intermediate", spec: { kind: "simple", table: "sales_sku_day", aggregation: "SUM", column: "gross_sales_inr" } },
            { table: "sales_line", layer: "raw", spec: { kind: "simple", table: "sales_line", aggregation: "SUM", column: "gross_sales_inr" } },
          ],
        },
        {
          name: "forecast_net_sales",
          displayName: "Forecast Net Sales (₹)",
          formulaDescription:
            "SUM(forecast_net_sales_inr) over store-grain rows — the demand forecast for net sales (forecast_engine.py, published by build_derived.py, stored in agg_trading_day; past days carry the forecast made the evening before). Pair with net_sales (actual) at the same date/store grain for an actual-vs-forecast / where-will-it-land view.",
          unit: "INR",
          baselineRule: "this IS the forecast; compare actual net_sales against it",
          role: "reference",
          spec: {
            kind: "simple",
            table: "agg_trading_day",
            aggregation: "SUM",
            column: "forecast_net_sales_inr",
            filters: [{ column: "grain_level", op: "eq", value: "store" }],
          },
        },
        {
          name: "units_sold",
          displayName: "Units Sold",
          formulaDescription: "SUM(units) over store-grain rows.",
          anomalyProfile: { kind: "count", sliceBy: ["store_id"] },
          unit: "units",
          baselineRule: "vs prior like-for-like period",
          spec: {
            kind: "simple",
            table: "agg_trading_day",
            aggregation: "SUM",
            column: "units",
            filters: [{ column: "grain_level", op: "eq", value: "store" }],
          },
          drivers: [
            {
              table: "v4_inventory_snapshot",
              metric: "stockout_rate",
              kind: "influence",
              direction: "inverse",
              relationship: "units can't sell from empty shelves — rising stock-outs on sellers cap unit volume directly",
            },
          ],
          alternates: [
            { table: "sales_sku_day", layer: "intermediate", spec: { kind: "simple", table: "sales_sku_day", aggregation: "SUM", column: "units" } },
            { table: "sales_line", layer: "raw", spec: { kind: "simple", table: "sales_line", aggregation: "SUM", column: "qty" }, note: "line qty" },
          ],
        },
        {
          name: "bills",
          displayName: "Bills",
          formulaDescription: "SUM(bills) over store-grain rows — transaction count.",
          anomalyProfile: { kind: "count", sliceBy: ["store_id"] },
          unit: "bills",
          baselineRule: "vs prior like-for-like period",
          spec: {
            kind: "simple",
            table: "agg_trading_day",
            aggregation: "SUM",
            column: "bills",
            filters: [{ column: "grain_level", op: "eq", value: "store" }],
          },
          alternates: [
            { table: "sales_line", layer: "raw", spec: { kind: "simple", table: "sales_line", aggregation: "COUNT_DISTINCT", column: "txn_id" }, note: "distinct bills; equals footfall bills + online orders by construction" },
          ],
        },
        {
          name: "baseline",
          displayName: "Weekday-Matched Baseline (₹)",
          formulaDescription:
            "SUM(baseline_inr) over store-grain rows — each row's own weekday-matched expectation (median of the trailing 4 same weekdays), drawn ONLY from days since the member's last located level change (baseline_since), so it never reaches back across a jump to a new level. While fewer than two same weekdays exist since the change it is the mean of the preceding 7 days since the change (baseline_basis = 'level'); with fewer than three of those it is null — no baseline yet. Pair with net_sales at the same date/store/dimension; a day with a null baseline has no comparison, say so rather than sum around it.",
          unit: "INR",
          baselineRule: "this IS the baseline; compare actual net_sales against it. Since 6-Oct-2026 it uses only days since the last level change (baseline_since): an occasion after a step-up is no longer measured against the old level",
          role: "reference",
          spec: {
            kind: "simple",
            table: "agg_trading_day",
            aggregation: "SUM",
            column: "baseline_inr",
            filters: [{ column: "grain_level", op: "eq", value: "store" }],
          },
        },
        {
          name: "gross_profit",
          displayName: "Gross Profit per Store (₹)",
          formulaDescription:
            "SUM(gross_profit_inr) over store-grain rows — gross_profit_inr = net_sales_inr − cogs_inr, precomputed once per store-day in agg_trading_day (never recomputed from sales_sku_day/dim_sku a second way). Group by store_id for per-store; omit for the network total. Filter date for a window. Same figure the Profit per Store pulse card and board tile render.",
          unit: "INR",
          baselineRule: "vs weekday-matched baseline_profit_inr (same rolling-median-of-4 convention as net_sales' baseline_inr, over the same days since the level change)",
          spec: {
            kind: "simple",
            table: "agg_trading_day",
            aggregation: "SUM",
            column: "gross_profit_inr",
            filters: [{ column: "grain_level", op: "eq", value: "store" }],
          },
          drivers: [
            {
              table: "v4_trading_day",
              metric: "net_sales",
              kind: "component",
              direction: "same",
              relationship: "gross_profit = net_sales − cogs — a sales move flows straight through to profit unless margin moves the other way",
            },
            {
              table: "v4_trading_day",
              metric: "gross_margin_pct",
              kind: "component",
              direction: "same",
              relationship: "at flat sales, a margin change (discounting, mix shift) moves profit directly",
            },
          ],
        },
        {
          name: "baseline_profit",
          displayName: "Weekday-Matched Profit Baseline (₹)",
          formulaDescription:
            "SUM(baseline_profit_inr) over store-grain rows — each row's own weekday-matched gross-profit expectation (median of the trailing 4 same-weekday values since the member's last located level change, never a blended all-days average — identical convention to v4_trading_day.baseline, applied to gross_profit_inr instead of net_sales_inr). Pair with gross_profit at the same date/store for an actual-vs-baseline comparison.",
          unit: "INR",
          baselineRule: "this IS the baseline; compare actual gross_profit against it",
          role: "reference",
          spec: {
            kind: "simple",
            table: "agg_trading_day",
            aggregation: "SUM",
            column: "baseline_profit_inr",
            filters: [{ column: "grain_level", op: "eq", value: "store" }],
          },
        },
        {
          name: "gross_margin_pct",
          displayName: "Gross Margin (%)",
          formulaDescription:
            "SUM(gross_profit_inr) / SUM(net_sales_inr) × 100 over store-grain rows — a ratio, never averaged or totalled across days/stores (recomputed fresh per window/grouping, per the design guideline). Group by store_id for per-store; omit for network margin.",
          unit: "%",
          baselineRule: "vs prior like-for-like period",
          spec: {
            kind: "ratio",
            numerator: {
              kind: "simple",
              table: "agg_trading_day",
              aggregation: "SUM",
              column: "gross_profit_inr",
              filters: [{ column: "grain_level", op: "eq", value: "store" }],
            },
            denominator: {
              kind: "simple",
              table: "agg_trading_day",
              aggregation: "SUM",
              column: "net_sales_inr",
              filters: [{ column: "grain_level", op: "eq", value: "store" }],
            },
          },
        },
        {
          name: "mtd_sales",
          displayName: "Month-to-Date Sales (₹)",
          formulaDescription: "SUM(net_sales_inr) over store-grain rows, month start → latest date. Pass dateRange:{mtd:true}.",
          unit: "INR",
          baselineRule: "Same-period prior month",
          spec: {
            kind: "simple",
            table: "agg_trading_day",
            aggregation: "SUM",
            column: "net_sales_inr",
            filters: [{ column: "grain_level", op: "eq", value: "store" }],
          },
        },
        {
          name: "avg_bill_value",
          displayName: "Average Bill Value (₹)",
          formulaDescription: "SUM(net_sales_inr) / SUM(bills) over store-grain rows.",
          unit: "INR",
          baselineRule: "vs prior like-for-like period",
          spec: {
            kind: "ratio",
            numerator: {
              kind: "simple",
              table: "agg_trading_day",
              aggregation: "SUM",
              column: "net_sales_inr",
              filters: [{ column: "grain_level", op: "eq", value: "store" }],
            },
            denominator: {
              kind: "simple",
              table: "agg_trading_day",
              aggregation: "SUM",
              column: "bills",
              filters: [{ column: "grain_level", op: "eq", value: "store" }],
            },
          },
        },
        {
          name: "mtd_pace",
          displayName: "MTD Pace (%)",
          formulaDescription:
            "MTD net_sales_inr ÷ (this month's targets.target_inr × day_of_month / days_in_month) × 100 — same day-of-month proration analytics/routes/network.ts's mtdPace already used, now computable against v4 instead of not_computable (targets.target_inr exists, and is now wired into the semantic layer — see the targets table).",
          unit: "%",
          baselineRule: `100% = exactly on pro-rated plan. Below ${T.mtd_pace_watch_pct.value}% is watch, below ${T.mtd_pace_attention_pct.value}% needs attention`,
          spec: { kind: "registry", fn: "mtd_pace_v4" },
        },
      ],
    },
    // Forecast accuracy (3-Oct-2026): how far the demand forecast was from what
    // sold, scored on the forecast tables' backtest rows (data-service
    // metrics/forecast_accuracy.py — the Sales Deep Dive's Forecast accuracy
    // tile calls the same functions). Metrics only: no file of its own.
    forecast_accuracy: {
      name: "forecast_accuracy",
      layer: "aggregate",
      derivedFrom: ["forecast_network_day", "forecast_store_day", "forecast_sku_day", "sales_sku_day", "agg_trading_day"],
      refresh: "weekly",
      description:
        "How accurate the demand forecast has been: each past day's forecast (the backtest rows — made before the day, never revised with its own sales) scored against actual sales. Revenue figures are net sales (₹), the orders forecast's figures are orders (forecast_orders_*), SKU figures are units.",
      grain: "metrics only — one figure per window (or per store / SKU group)",
      useWhen:
        "Any question about trusting the forecast: 'how accurate is our forecast?', 'is the forecast too high or too low?', 'can I plan stock on the forecast?', 'which products does the forecast get wrong?'. For the forecast itself (expected sales) use v4_trading_day.forecast_net_sales.",
      gotchas: [
        "Every metric defaults to the last 30 days ending at the latest day that has both sales and a forecast; pass lastNDays 7 for the last week. The answer echoes the window used",
        "WAPE is the headline (total absolute error ÷ total sales). MAPE averages each day's % error and skips days with no sales; on a small or patchy sales history it reads much worse than WAPE — quote WAPE first",
        "forecast_bias is signed: negative = the forecast ran BELOW actual sales (under-forecast), positive = above",
        "naive_forecast_wape is the benchmark (same weekday last week). A forecast WAPE above it means the forecast is doing worse than simply copying last week",
        "forecast_band_coverage is the share of days actual NET SALES landed inside the stored 80% net-sales band (the same measure as forecast_wape and the by-days-ahead band; units until 4-Oct-2026). The band is calibrated on the forecast's own past errors, so over months it lands near 80%; a single week or month can read well above or below",
        "forecast_orders_* score the ORDERS forecast in orders against actual orders (agg_trading_day.bills): forecast_orders_wape, forecast_orders_bias, forecast_orders_band_coverage and the benchmark naive_orders_wape. Quote them for 'how accurate is the orders forecast?'; revenue accuracy stays forecast_wape",
        "SKU metrics are percentiles across SKUs of each SKU's WAPE (units) over the window; group with sku_group = top10 (by net sales), bottom10 (smallest sellers that sold on 3+ days) or rest. A slow seller's WAPE above 100% is normal: one unit sold on a day the forecast spread 0.3 across",
        "The forecast is Munim's demand forecast (method munim-local-ensemble): recent level, weekday shape and the Indian occasion calendar, combined by how well each part forecast recently. The backtest rows are each day's forecast made the evening before",
      ],
      sampleQuestions: [
        "How accurate is our forecast?",
        "Is the forecast too high or too low lately?",
        "How well does the forecast do on our top 10 products?",
      ],
      realSource: null,
      dateColumn: null,
      dimensions: ["store_id", "sku_group"],
      columns: [
        { name: "store_id", type: "string", meaning: "Store id — the network/store metrics group or filter by it" },
        {
          name: "sku_group",
          type: "enum",
          meaning: "SKU sales group over the window: top10 by net sales, bottom10 (smallest sellers with 3+ selling days), rest",
          enumValues: ["top10", "bottom10", "rest"],
        },
      ],
      metrics: [
        {
          name: "forecast_wape",
          displayName: "Forecast error, WAPE (%)",
          formulaDescription:
            "SUM(|forecast − actual|) ÷ SUM(actual) × 100 over the window's days, daily net sales, the forecast each day had before it happened. Lower is better.",
          unit: "%",
          baselineRule: "vs naive_forecast_wape (same weekday last week) — a forecast should beat it",
          spec: { kind: "registry", fn: "forecast_wape" },
        },
        {
          name: "forecast_mape",
          displayName: "Forecast error, MAPE (%)",
          formulaDescription:
            "MEAN(|forecast − actual| ÷ actual) × 100 over the window's days with sales (days with no sales are excluded). Daily net sales.",
          unit: "%",
          baselineRule: "vs the same metric over the other window (7 vs 30 days); MAPE reads worse than WAPE when small days miss",
          spec: { kind: "registry", fn: "forecast_mape" },
        },
        {
          name: "forecast_bias",
          displayName: "Forecast bias (%)",
          formulaDescription:
            "SUM(forecast − actual) ÷ SUM(actual) × 100, daily net sales: negative = forecast below actual (under-forecast), positive = above.",
          unit: "%",
          baselineRule: "0% = unbiased; beyond ±5% the forecast leans consistently one way",
          spec: { kind: "registry", fn: "forecast_bias" },
        },
        {
          name: "forecast_band_coverage",
          displayName: "Days inside the forecast band (%)",
          formulaDescription: "Share of the window's days whose actual net sales landed inside the stored 80% net-sales band (lower_80_net_sales_inr..upper_80_net_sales_inr).",
          unit: "%",
          baselineRule: "no fixed target: the band is the forecast's own (the exporter's min/max of four weekdays is not a calibrated 80%)",
          spec: { kind: "registry", fn: "forecast_band_coverage" },
        },
        {
          name: "naive_forecast_wape",
          displayName: "Benchmark error, same weekday last week (WAPE %)",
          formulaDescription:
            "WAPE of the naive forecast 'same weekday last week' (actual net sales 7 days earlier) over the same days — the bar a forecast has to clear.",
          unit: "%",
          baselineRule: "this IS the benchmark; compare forecast_wape against it",
          spec: { kind: "registry", fn: "naive_forecast_wape" },
        },
        {
          name: "forecast_sku_wape_median",
          displayName: "SKU forecast error, median WAPE (%)",
          formulaDescription:
            "Median across SKUs of each SKU's WAPE (units) over the window. Group by sku_group for top 10 / bottom 10 / rest.",
          unit: "%",
          baselineRule: "vs the other sku_group rows on the same call (top10 vs bottom10 vs rest)",
          spec: { kind: "registry", fn: "forecast_sku_wape_median" },
        },
        {
          name: "forecast_sku_wape_p25",
          displayName: "SKU forecast error, 25th percentile WAPE (%)",
          formulaDescription: "25th percentile across SKUs of each SKU's WAPE (units) over the window; group by sku_group.",
          unit: "%",
          baselineRule: "vs the other sku_group rows on the same call",
          spec: { kind: "registry", fn: "forecast_sku_wape_p25" },
        },
        {
          name: "forecast_sku_wape_p75",
          displayName: "SKU forecast error, 75th percentile WAPE (%)",
          formulaDescription: "75th percentile across SKUs of each SKU's WAPE (units) over the window; group by sku_group.",
          unit: "%",
          baselineRule: "vs the other sku_group rows on the same call",
          spec: { kind: "registry", fn: "forecast_sku_wape_p75" },
        },
        {
          name: "forecast_sku_wape_p90",
          displayName: "SKU forecast error, 90th percentile WAPE (%)",
          formulaDescription:
            "90th percentile across SKUs of each SKU's WAPE (units) over the window — how wrong the worst-forecast tenth of SKUs is; group by sku_group.",
          unit: "%",
          baselineRule: "vs the other sku_group rows on the same call",
          spec: { kind: "registry", fn: "forecast_sku_wape_p90" },
        },
        {
          name: "forecast_orders_wape",
          displayName: "Orders forecast error, WAPE (%)",
          formulaDescription:
            "SUM(|forecast orders − actual orders|) ÷ SUM(actual orders) × 100 over the window's days, the orders forecast each day had the evening before. Lower is better.",
          unit: "%",
          baselineRule: "vs naive_orders_wape (same weekday last week, in orders) — the orders forecast should beat it",
          spec: { kind: "registry", fn: "forecast_orders_wape" },
        },
        {
          name: "forecast_orders_bias",
          displayName: "Orders forecast bias (%)",
          formulaDescription: "SUM(forecast orders − actual orders) ÷ SUM(actual orders) × 100: negative = forecast below actual, positive = above.",
          unit: "%",
          baselineRule: "0% = unbiased; beyond ±5% the orders forecast leans consistently one way",
          spec: { kind: "registry", fn: "forecast_orders_bias" },
        },
        {
          name: "forecast_orders_band_coverage",
          displayName: "Days inside the orders forecast band (%)",
          formulaDescription: "Share of the window's days whose actual orders landed inside the stored 80% orders band (lower_80_orders..upper_80_orders).",
          unit: "%",
          baselineRule: "about 80% over months when the band is calibrated",
          spec: { kind: "registry", fn: "forecast_orders_band_coverage" },
        },
        {
          name: "naive_orders_wape",
          displayName: "Orders benchmark error, same weekday last week (WAPE %)",
          formulaDescription: "WAPE of 'same weekday last week' (actual orders 7 days earlier) over the same days — the bar the orders forecast has to clear.",
          unit: "%",
          baselineRule: "this IS the benchmark; compare forecast_orders_wape against it",
          spec: { kind: "registry", fn: "naive_orders_wape" },
        },
      ],
    },
    // Accuracy by days ahead (4-Oct-2026): the forecast made 1, 7, 14 or 30
    // days before each day — replayed (forecast_network_horizon) and as
    // published (forecast_vintage). data-service metrics/forecast_accuracy.py;
    // the Forecast accuracy tile's "By days ahead" block calls the same functions.
    forecast_lead_accuracy: {
      name: "forecast_lead_accuracy",
      layer: "aggregate",
      derivedFrom: ["forecast_network_horizon", "forecast_vintage", "sales_sku_day", "agg_trading_day"],
      refresh: "weekly",
      description:
        "How the forecast's accuracy drops the further ahead it is made: network net-sales error, bias and band coverage of the forecast made N days before each day (N = 1, 7, 14, 30), against the same-weekday benchmark. Two sources: the forecast replayed from history (available now) and the forecasts actually published (live, scored as their days arrive).",
      grain: "metrics only — one figure per lead time (days_ahead)",
      useWhen:
        "Questions about how far ahead the forecast can be trusted: 'how accurate is the forecast a month out?', 'how much worse is the 30-day forecast than tomorrow's?', 'can I plan next month on the forecast?', 'how have the published forecasts done?'. For 1-day-ahead accuracy over a window use forecast_accuracy.forecast_wape.",
      gotchas: [
        "Group by days_ahead to get 1, 7, 14 and 30 days ahead in one call; without it each metric returns the 30-days-ahead figure (filter days_ahead to pick another lead, 1-30)",
        "Window: target days in the last 90 ending at the latest day of sales (pass lastNDays to change it)",
        "forecast_horizon_* is the forecast REPLAYED from history at each lead time (never tuned on the day it scores). forecast_live_* is the forecasts actually PUBLISHED; it needs vintages published N days before a scored day, so live 30-day figures appear a month after publishing starts — forecast_live_scored_days says how many days were scored, and 0 means 'not yet', never 'perfect'",
        "naive_horizon_wape is the benchmark at each lead: the same weekday in the last week known when the forecast was made. A longer lead is expected to miss more — compare against the benchmark at the SAME lead",
        "Errors grow fastest for a brand that is growing or stepping up: a step-up is invisible to every forecast made before it",
        "forecast_orders_horizon_* and naive_orders_horizon_wape are the same scores for the ORDERS forecast, in orders; forecast_orders_live_wape scores the published orders forecasts (none until a forecast with orders has been published N days before a scored day)",
      ],
      sampleQuestions: [
        "How accurate is the forecast 30 days out?",
        "How does forecast accuracy change with how far ahead it is made?",
        "How have our published forecasts done?",
      ],
      realSource: null,
      dateColumn: null,
      dimensions: ["days_ahead"],
      columns: [
        { name: "days_ahead", type: "number", meaning: "How many days before the target day the forecast was made (1-30; the tile shows 1, 7, 14, 30)" },
      ],
      metrics: [
        {
          name: "forecast_horizon_wape",
          displayName: "Forecast error by days ahead, WAPE (%)",
          formulaDescription:
            "SUM(|forecast made N days ahead − actual|) ÷ SUM(actual) × 100, daily network net sales, target days in the last 90; N = days_ahead (scalar: 30).",
          unit: "%",
          baselineRule: "vs naive_horizon_wape at the same days_ahead — the forecast should beat it",
          spec: { kind: "registry", fn: "forecast_horizon_wape" },
        },
        {
          name: "forecast_horizon_bias",
          displayName: "Forecast bias by days ahead (%)",
          formulaDescription: "SUM(forecast made N days ahead − actual) ÷ SUM(actual) × 100: negative = too low, positive = too high.",
          unit: "%",
          baselineRule: "0% = unbiased; beyond ±5% the forecast leans one way at that lead",
          spec: { kind: "registry", fn: "forecast_horizon_bias" },
        },
        {
          name: "forecast_horizon_band_coverage",
          displayName: "Days inside the 80% band, by days ahead (%)",
          formulaDescription: "Share of target days whose net sales fell inside the 80% band of the forecast made N days ahead.",
          unit: "%",
          baselineRule: "about 80% when the band is calibrated; well below = the band is too narrow at that lead",
          spec: { kind: "registry", fn: "forecast_horizon_band_coverage" },
        },
        {
          name: "naive_horizon_wape",
          displayName: "Benchmark error by days ahead, WAPE (%)",
          formulaDescription: "WAPE of the same weekday in the last week known N days ahead (7 × ceil(N/7) days back) over the same days.",
          unit: "%",
          baselineRule: "this IS the benchmark; compare forecast_horizon_wape at the same days_ahead",
          spec: { kind: "registry", fn: "naive_horizon_wape" },
        },
        {
          name: "forecast_live_wape",
          displayName: "Published forecast error by days ahead, WAPE (%)",
          formulaDescription: "WAPE of the forecasts actually published (stored vintages) N days before each day, network net sales, target days in the last 90.",
          unit: "%",
          baselineRule: "vs forecast_horizon_wape at the same days_ahead (live should match the replay)",
          spec: { kind: "registry", fn: "forecast_live_wape" },
        },
        {
          name: "forecast_live_band_coverage",
          displayName: "Published forecasts: days inside the 80% band (%)",
          formulaDescription: "Share of scored days inside the published forecast's 80% band, N days ahead.",
          unit: "%",
          baselineRule: "about 80% when calibrated",
          spec: { kind: "registry", fn: "forecast_live_band_coverage" },
        },
        {
          name: "forecast_live_scored_days",
          displayName: "Published forecasts: days scored",
          formulaDescription: "Number of days in the window a published forecast made N days earlier can be scored on (0 = none yet).",
          unit: "count",
          baselineRule: "no baseline: a count of evidence behind forecast_live_wape",
          spec: { kind: "registry", fn: "forecast_live_scored_days" },
        },
        {
          name: "forecast_orders_horizon_wape",
          displayName: "Orders forecast error by days ahead, WAPE (%)",
          formulaDescription:
            "SUM(|orders forecast made N days ahead − actual orders|) ÷ SUM(actual orders) × 100, daily network orders, target days in the last 90; N = days_ahead (scalar: 30).",
          unit: "%",
          baselineRule: "vs naive_orders_horizon_wape at the same days_ahead",
          spec: { kind: "registry", fn: "forecast_orders_horizon_wape" },
        },
        {
          name: "forecast_orders_horizon_bias",
          displayName: "Orders forecast bias by days ahead (%)",
          formulaDescription: "SUM(orders forecast made N days ahead − actual) ÷ SUM(actual) × 100: negative = too low, positive = too high.",
          unit: "%",
          baselineRule: "0% = unbiased",
          spec: { kind: "registry", fn: "forecast_orders_horizon_bias" },
        },
        {
          name: "forecast_orders_horizon_band_coverage",
          displayName: "Days inside the orders 80% band, by days ahead (%)",
          formulaDescription: "Share of target days whose orders fell inside the 80% band of the orders forecast made N days ahead.",
          unit: "%",
          baselineRule: "about 80% when the band is calibrated",
          spec: { kind: "registry", fn: "forecast_orders_horizon_band_coverage" },
        },
        {
          name: "naive_orders_horizon_wape",
          displayName: "Orders benchmark error by days ahead, WAPE (%)",
          formulaDescription: "WAPE of the same weekday's orders in the last week known N days ahead (7 × ceil(N/7) days back).",
          unit: "%",
          baselineRule: "this IS the benchmark; compare forecast_orders_horizon_wape at the same days_ahead",
          spec: { kind: "registry", fn: "naive_orders_horizon_wape" },
        },
        {
          name: "forecast_orders_live_wape",
          displayName: "Published orders forecast error by days ahead, WAPE (%)",
          formulaDescription: "WAPE of the orders forecasts actually published (stored vintages) N days before each day, network orders, target days in the last 90.",
          unit: "%",
          baselineRule: "vs forecast_orders_horizon_wape at the same days_ahead",
          spec: { kind: "registry", fn: "forecast_orders_live_wape" },
        },
      ],
    },
    // The monthly forecast (4-Oct-2026): the current year by month and the next
    // 12 months, network and channel (data-service forecast_monthly.py →
    // forecast_month; metrics/forecast_month.py). The Sales Deep Dive's "Next
    // 12 months" view calls the same functions.
    forecast_outlook: {
      name: "forecast_outlook",
      layer: "aggregate",
      derivedFrom: ["forecast_month", "forecast_month_backtest", "forecast_network_day", "forecast_store_day"],
      refresh: "weekly",
      description:
        "The monthly forecast: expected net sales for every month of the current year and the next 12 months — actual sales for the days that have happened plus the forecast for the rest — with an 80% range, overall and by channel (stores / web). The first 30 days are the daily forecast; after that a projection of its level with the festival calendar added back.",
      grain: "metrics only — one figure per month (or channel), or a total",
      useWhen:
        "Questions about the months ahead or how the year will close: 'what will we sell next month?', 'what is the forecast for December?', 'how will this year end?', 'what do the next 12 months look like?', 'how accurate is the monthly forecast?'. For the next 30 days day by day use v4_trading_day.forecast_net_sales.",
      gotchas: [
        "forecast_month_net_sales grouped by month returns every month of the current year and the next 12; scalar (no month filter) = the next 12 months' total. Filter month = 'YYYY-MM' for one month, year = 'YYYY' for a calendar year",
        "A month's figure is EXPECTED net sales: actual to date + forecast. Past months are actuals; the current month mixes both. forecast_year_net_sales is the current calendar year's total",
        "Always quote the range (forecast_month_lower_80 .. forecast_month_upper_80) with a month's figure. Range totals over several months add the months' ranges (conservative)",
        "A brand with under a year of material sales gets no month-of-year pattern and a deliberately wide range; the months ahead assume today's level holds and carry no further growth — say so",
        "Where the published festival calendar stops, a month uses the average festival effect of its calendar month (the answer should call those months estimated)",
        "forecast_month_backtest_wape: how far the monthly forecast missed in its own rolling backtest, by months_ahead (scalar = 1 month ahead)",
        "ORDERS: forecast_orders = expected orders over the next 30 days (filter days_ahead lte N for the next N days; group by date for the daily path, store_id per store); forecast_month_orders = expected orders by month, like forecast_month_net_sales; forecast_aov = expected AOV (net sales per order, network only)",
        "The revenue forecast is made DIRECTLY on net sales (it beat orders × AOV in the backtest), so forecast_orders × forecast_aov is close to, but not exactly, the net-sales forecast — quote each metric as it is, never multiply them",
      ],
      sampleQuestions: [
        "What will we sell next month?",
        "How will this year close?",
        "What do the next 12 months look like by month?",
      ],
      realSource: null,
      dateColumn: null,
      dimensions: ["month", "channel", "months_ahead", "date", "store_id"],
      columns: [
        { name: "month", type: "string", meaning: "Calendar month, YYYY-MM (the current year and the next 12 months)" },
        { name: "date", type: "date", meaning: "Forecast day — forecast_orders / forecast_aov only (the next 30 days by default)" },
        { name: "store_id", type: "string", meaning: "Store id — forecast_orders only" },
        { name: "days_ahead", type: "number", meaning: "Days after the last day of sales (1-30) — forecast_orders / forecast_aov filter only (lte N = the next N days)" },
        {
          name: "channel",
          type: "enum",
          meaning: "Sales channel: stores (retail) or web (the online store); omit for overall",
          enumValues: ["stores", "web"],
        },
        { name: "year", type: "string", meaning: "Calendar year, YYYY — filter only" },
        { name: "months_ahead", type: "number", meaning: "Months ahead of the backtest origin (1-12) — forecast_month_backtest_wape only" },
      ],
      metrics: [
        {
          name: "forecast_month_net_sales",
          displayName: "Expected net sales by month (₹)",
          formulaDescription:
            "Per month: actual net sales to date + the forecast for the rest of the month (daily forecast for 30 days, then the monthly projection). Scalar = the next 12 months.",
          unit: "INR",
          baselineRule: "vs the same month last year, and with its 80% range (forecast_month_lower_80 / upper_80)",
          spec: { kind: "registry", fn: "forecast_month_net_sales" },
        },
        {
          name: "forecast_month_lower_80",
          displayName: "Expected net sales by month, low end of the 80% range (₹)",
          formulaDescription: "Actual to date + forecast × exp(−1.28σ), σ by months ahead from the monthly backtest, never below a history-length floor.",
          unit: "INR",
          baselineRule: "the low end to plan commitments on",
          spec: { kind: "registry", fn: "forecast_month_lower_80" },
        },
        {
          name: "forecast_month_upper_80",
          displayName: "Expected net sales by month, high end of the 80% range (₹)",
          formulaDescription: "Actual to date + forecast × exp(+1.28σ).",
          unit: "INR",
          baselineRule: "the high end to size stock cover for",
          spec: { kind: "registry", fn: "forecast_month_upper_80" },
        },
        {
          name: "forecast_year_net_sales",
          displayName: "Expected net sales this calendar year (₹)",
          formulaDescription: "The current calendar year: actual months + the current month's actual and forecast + the forecast months to December.",
          unit: "INR",
          baselineRule: "vs last year's actual total",
          spec: { kind: "registry", fn: "forecast_year_net_sales" },
        },
        {
          name: "forecast_month_backtest_wape",
          displayName: "Monthly forecast error in backtest, WAPE (%)",
          formulaDescription: "WAPE of monthly net sales forecast N months ahead over the last 12 month-end origins of the rolling backtest (scalar: 1 month ahead).",
          unit: "%",
          baselineRule: "vs the run rate (last 28 days × days in the month) in the same backtest",
          spec: { kind: "registry", fn: "forecast_month_backtest_wape" },
        },
        {
          name: "forecast_orders",
          displayName: "Expected orders (next 30 days)",
          formulaDescription:
            "SUM of the daily orders forecast over the days: by default the 30 days after the last day of sales; days_ahead lte N keeps the next N days; an explicit window selects its days (past days carry the forecast each had the evening before).",
          unit: "orders",
          baselineRule: "vs actual orders over the same number of past days",
          spec: { kind: "registry", fn: "forecast_orders" },
        },
        {
          name: "forecast_aov",
          displayName: "Expected average order value (₹)",
          formulaDescription: "The AOV forecast (network net sales per order, forecast as its own series), averaged over the days weighted by the orders forecast; default the next 30 days.",
          unit: "INR",
          baselineRule: "vs the actual AOV of the last 30 days",
          spec: { kind: "registry", fn: "forecast_aov" },
        },
        {
          name: "forecast_month_orders",
          displayName: "Expected orders by month",
          formulaDescription:
            "Per month: actual orders to date + the orders forecast for the rest (daily forecast for 30 days, then the monthly projection). Scalar = the next 12 months.",
          unit: "orders",
          baselineRule: "vs the same month last year",
          spec: { kind: "registry", fn: "forecast_month_orders" },
        },
      ],
    },
    v4_inventory_current: {
      name: "v4_inventory_current",
      layer: "aggregate",
      derivedFrom: ["inventory_snapshot", "dim_sku"],
      refresh: "daily",
      description:
        "v4 · current on-hand inventory value by store, age bucket and perishability (latest snapshot). The 'how much capital is in stock and how old is it' fact.",
      grain: "1 row per store × age_bucket × is_perishable, at the latest snapshot",
      useWhen:
        "Capital-in-stock and current-ageing questions. For frozen/dead/cover/GMROI — which need days-since-last-sale, velocity or the board's ageing rules — use the metric registry (Phase 3), not a raw SUM here. Note: includes every store incl. web; the board's headline is physical-only, so a physical filter is the parity refinement.",
      gotchas: [
        legacyOr(
          "No date column and no history: 75 rows, one snapshot at the latest date. Any 'trend', 'last month' or 'vs last week' question about stock belongs on v4_inventory_snapshot (dateColumn snapshot_date)",
          "No date column and no history: one snapshot at the latest date. Any 'trend', 'last month' or 'vs last week' question about stock belongs on v4_inventory_snapshot (dateColumn snapshot_date)",
        ),
        ...legacyOnly(
          "store_id 'web' is in the table (₹3.19Cr of ₹23.7Cr). The board's capital_in_stock is physical stores only — filter store_id != 'web' when you sum stock_value_inr yourself, or the number will not match the Inventory & Cash board",
        ),
        "age_bucket has four bands only (0-14, 15-30, 31-60, 60+); 'older than 90 days' cannot be answered here — use v4_inventory_snapshot.days_on_shelf",
        "'skus' is a count column per row, not a row count: use SUM(skus), never COUNT(*)",
      ],
      sampleQuestions: legacyOnly("How much capital is sitting in stock older than 60 days at each store?", "What share of Koramangala's stock value is perishable?"),
      realSource: "data/v3/agg_inventory_day.parquet",
      dateColumn: null,
      dimensions: ["store_id", "age_bucket", "is_perishable"],
      columns: [
        { name: "store_id", type: "string", meaning: "Store id (s1–s11, web)" },
        { name: "age_bucket", type: "enum", meaning: "Stock age band in days-on-shelf", enumValues: ["0-14", "15-30", "31-60", "60+"] },
        { name: "is_perishable", type: "boolean", meaning: "Occasion/perishable stock (true) vs evergreen (false)" },
        { name: "stock_value_inr", type: "number", meaning: "On-hand stock value at cost, INR" },
        { name: "skus", type: "number", meaning: "Distinct SKUs in the bucket" },
      ],
      metrics: [
        {
          name: "capital_in_stock",
          displayName: "Capital in Stock (₹)",
          formulaDescription:
            "SUM(stock_value_inr) at the latest snapshot, physical stores (board-exact via the registry). Group by store_id / category / is_perishable to slice.",
          unit: "INR",
          baselineRule: `vs days-of-cover target band (${T.cover_days_target_band.value}–${T.cover_days_target_band.value_high})`,
          spec: { kind: "registry", fn: "capital_in_stock" },
          // Inventory-board L0. Aged stock is the stale slice of this same
          // capital; sales velocity is what converts it back to cash.
          drivers: [
            {
              table: "v4_inventory_current",
              metric: "aged_stock_value",
              kind: "component",
              direction: "same",
              relationship: "aged (60+ day) stock is the slowest slice of capital in stock — when total capital swells, check whether the aged slice is what grew",
            },
            {
              table: "v4_trading_day",
              metric: "net_sales",
              kind: "influence",
              direction: "inverse",
              relationship: "sell-down converts stock to cash — weak sales leave capital sitting in inventory",
            },
            {
              table: "v4_inventory_snapshot",
              metric: "days_of_cover",
              kind: "influence",
              direction: "same",
              relationship: "buying ahead of demand raises cover and capital together — a cover move alongside a capital move points at purchasing, not sales",
            },
          ],
        },
        {
          name: "aged_stock_value",
          displayName: "Aged Stock Value (₹)",
          formulaDescription: "SUM(stock_value_inr) in the 60+ day age bucket — capital sitting longest.",
          unit: "INR",
          baselineRule: `vs aged-stock target (≤${T.aged_stock_max_pct.value}% of stock)`,
          spec: {
            kind: "simple",
            table: "agg_inventory_day",
            aggregation: "SUM",
            column: "stock_value_inr",
            filters: [{ column: "age_bucket", op: "eq", value: "60+" }],
          },
          drivers: [
            {
              table: "v4_trading_day",
              metric: "net_sales",
              kind: "influence",
              direction: "inverse",
              relationship: "stock ages when it stops selling — a sales slowdown is what pushes value into the 60+ bucket, with a lag",
            },
          ],
          alternates: [
            { table: "v4_inventory_snapshot", layer: "raw", spec: { kind: "simple", table: "inventory_snapshot", aggregation: "SUM", column: "stock_value_inr", latestOnly: true, filters: [{ column: "days_since_last_sale", op: "gt", value: 60 }] }, note: "the latest snapshot's rows with days_since_last_sale > 60 — the rollup's own 60+ bucket rule (pd.cut edge: 61 days and up); latestOnly is what makes it the same number" },
          ],
        },
      ],
    },
    v4_inventory_snapshot: {
      name: "v4_inventory_snapshot",
      layer: "raw",
      refresh: "daily",
      snapshot: true,
      description:
        "v4 · raw SKU × store stock on hand, with unit cost, stock value and days-since-last-sale — dated, so it carries history. The base for frozen/dead/cover, which need the latest snapshot and per-SKU ageing rules.",
      grain: "1 row per SKU × store × snapshot_date",
      useWhen:
        "Frozen capital, dead stock, days-of-cover and never-moved questions — those carry the board's ageing/velocity rules, so prefer the registry metrics for them. " +
        "For anything else this table is a normal fact and a plain SUM is fine, PROVIDED you pass dateRange {lastNDays: 1} to select the latest snapshot — it carries 540 days of history, so an unwindowed SUM double-counts every one of them (₹12,927Cr instead of ₹22.85Cr). " +
        "Windowed that way it matches the registry to the rupee, and because it is SKU × store grain it is the table to use when a question needs a SKU attribute that only lives on `products` — brand/character_ip, subcategory, price band, vendor — which the store × age_bucket aggregate cannot reach.",
      alwaysFilter: "latestOnly: true (or dateRange {lastNDays: 1}) for any \"right now\" question — this is a daily SERIES of snapshots",
      gotchas: [
        "a windowed SUM adds several days' snapshots together and overstates stock by the window length",
        "no date axis for the RCA premise check: a stock-state \"why\" runs the investigation without the anomaly gate",
      ],
      sampleQuestions: ["How much capital is frozen in stock older than 90 days?", ...legacyOnly("Which SKUs at Yelahanka have not moved in 60 days?")],
      realSource: "data/v3/inventory_snapshot.parquet",
      dateColumn: "snapshot_date",
      dimensions: ["store_id", "sku_id", "snapshot_date"],
      columns: [
        { name: "snapshot_date", type: "date", meaning: "Snapshot day (YYYY-MM-DD)" },
        { name: "store_id", type: "string", meaning: "Store id" },
        { name: "sku_id", type: "string", meaning: "SKU id" },
        { name: "qty_on_hand", type: "number", meaning: "Units on hand" },
        { name: "unit_cost", type: "number", meaning: "Cost per unit, INR" },
        { name: "stock_value_inr", type: "number", meaning: "qty_on_hand × unit_cost, INR" },
        { name: "days_since_last_sale", type: "number", meaning: "Days since this SKU last sold at this store" },
      ],
      metrics: [
        {
          name: "frozen_capital",
          displayName: "Frozen Capital (₹)",
          formulaDescription:
            "Board rule: on-hand value past its own ageing floor at the LATEST snapshot — evergreen 60d, occasion/perishable 30d. Not a plain SUM (that counts every snapshot date); reuses the board's stat-band computation.",
          unit: "INR",
          baselineRule: `vs frozen-capital target (≤${T.frozen_capital_max_pct.value}% of stock)`,
          spec: { kind: "registry", fn: "frozen_capital" },
          // The demo's marquee inventory metric. Dead stock is frozen
          // capital's extreme tail; sales velocity is what thaws it.
          drivers: [
            {
              table: "v4_inventory_snapshot",
              metric: "dead_stock_value",
              kind: "component",
              direction: "same",
              relationship: "dead stock (90+ days unsold) is the extreme tail of frozen capital — if frozen grew, check whether it is new freezing or old stock going fully dead",
            },
            {
              table: "v4_trading_day",
              metric: "net_sales",
              kind: "influence",
              direction: "inverse",
              relationship: "sales velocity thaws capital — a sales slowdown is the usual upstream cause of a frozen-capital rise, with a lag",
            },
            {
              table: "v4_inventory_current",
              metric: "aged_stock_value",
              kind: "influence",
              direction: "same",
              relationship: "the 60+ age bucket feeds the frozen pool — aged stock rising now is frozen capital rising next",
            },
          ],
        },
        {
          name: "transfer_freeable",
          displayName: "Freeable by Transfer (₹)",
          formulaDescription:
            "SUM(value_released_inr) over the greedy per-SKU transfer plan — cash freed by moving stock between stores, no new spend.",
          unit: "INR",
          baselineRule: "n/a — an opportunity size, not a target",
          spec: { kind: "registry", fn: "transfer_freeable" },
          // HANDOFF-actions-across-boards.md §9.4 — an opportunity, not a gap:
          // informational by construction, capped at worth_knowing regardless
          // of size. Floor mirrors the tile's own "₹10,000 or more" rule
          // (board-specs.ts inventory-aging tile). Shadow-only in Phase 1a —
          // see severity.ts; inventory-aging.ts still assigns severity by hand.
          alertPolicies: [
            {
              dimension: "sku",
              windowDays: 1,
              direction: "up",
              informational: true,
              baseline: { method: "none" },
              impact: { kind: "value" },
              materiality: { minImpactInr: 10_000 },
            },
          ],
        },
        {
          name: "stockouts_on_sellers",
          displayName: "Stock-outs on Sellers",
          formulaDescription:
            "COUNT of ranged-and-selling SKUs at qty 0 (15-day velocity above the selling gate), latest snapshot, physical stores.",
          unit: "count",
          baselineRule: `vs stock-out-rate target (≤${T.stockout_rate_max_pct.value}%)`,
          spec: { kind: "registry", fn: "stockouts_on_sellers" },
        },
        {
          name: "stockout_risk_per_day",
          displayName: "Stock-out Risk (₹/day)",
          formulaDescription:
            "SUM(15-day velocity × list_price) over stock-out-on-seller rows — rupees/day of unserved demand, latest snapshot, physical stores.",
          unit: "INR/day",
          baselineRule: "n/a — a risk size, not a target",
          spec: { kind: "registry", fn: "stockout_risk_per_day" },
          // HANDOFF-actions-across-boards.md §9.4 exactly: no baseline exists
          // for "should this SKU be out" (method: none), so band comes from
          // impact tiers alone (§9.3 rule 4), normalised to a 7-day stake
          // (windowDays) so it ranks on the same ₹-over-horizon basis as
          // gap-kind items elsewhere in the registry (§9.3 rule 2). Replaces
          // inventory-aging.ts's flat `stockout -> act_today` (§7.2) — shadow
          // only until the Step 1 diff is reviewed (severity.ts module doc).
          alertPolicies: [
            {
              dimension: "sku_store",
              windowDays: 7,
              direction: "up",
              baseline: { method: "none" },
              impact: { kind: "value" },
              materiality: { minImpactInr: 7_000 }, // ~= Rs 1,000/day
            },
          ],
        },
        {
          name: "stockout_lost_sales",
          displayName: "Stock-out Lost Sales (₹, est.)",
          formulaDescription:
            "SUM over SKU×store pairs at zero on hand in the window of: the store's OWN in-stock sell-through (units/day on in-stock days, the 28 days before the window plus the window's in-stock days) × days at zero × realised price at that store (list price if it never sold there). Sellers only (15-day velocity gate). An ESTIMATE that assumes demand on a zero-stock day was displaced, not substituted to another SKU or store — never a verified cause; always rendered with its assumptions (actions-across-boards §19.3). Filter/group by store_id, sku_id, category; dateRange sets the window (default: the latest 7 snapshot days). Grouped by sku_id the rows also carry zero_days, instock_days, velocity_per_day, price_inr.",
          unit: "INR",
          baselineRule: "n/a — an estimate of revenue foregone, read against the store's own gap to its baseline",
          spec: { kind: "registry", fn: "stockout_lost_sales" },
        },
        {
          name: "days_of_cover",
          displayName: "Days of Cover (network)",
          formulaDescription: "capital in stock ÷ trailing daily COGS — network days of cover.",
          unit: "days",
          baselineRule: `vs the days-of-cover target band (${T.cover_days_target_band.value}–${T.cover_days_target_band.value_high})`,
          spec: { kind: "registry", fn: "days_of_cover" },
          // Actions across boards, look-back (HANDOFF §21): each category's
          // cover against the low edge of the band — the arithmetic version of
          // what the holistic scan found by reading ("Bags & Totes at 37.7 days
          // against 55–65"). ₹ at stake is the cover gap as a share of the
          // category's capital in stock: a scale, said so, never lost sales.
          alertPolicies: [
            {
              dimension: "category",
              windowDays: 28,
              baseline: { method: "target", targetKey: "cover_days_target_band" },
              direction: "down",
              impact: { kind: "restore_stock", table: "v4_inventory_current", metric: "capital_in_stock", label: "Stock to restore the band" },
              // A category a few days under the band is inside tolerance; the
              // 10% floor (of the band edge) is what "short" means here.
              floorPct: 10,
              materiality: { minImpactInr: 500_000, minHistoryPoints: 0 },
              lookback: {
                board: "inventory-aging",
                entities: "each",
                expected: { kind: "target", targetKey: "cover_days_target_band" },
                basis: `the band is the business's own ${T.cover_days_target_band.value}–${T.cover_days_target_band.value_high} days, read per category on trailing 28-day COGS`,
                investigate: false,
                action: {
                  each: "Bring {name} back inside the cover band — expedite the inbound orders already raised for its short lines before raising new ones.",
                },
              },
            },
          ],
        },
        {
          name: "dead_stock_value",
          displayName: "Dead Stock Value (₹)",
          formulaDescription:
            "SUM(stock_value_inr) of SKU×store rows meeting ALL THREE: stock on hand (qty > 0), no sale at that store for 60+ days (30+ for occasion-tagged stock, which ages against its event), and 30-day velocity under 0.03 units/day (under ~1 unit a month). Group by dead_kind: 'store' = still selling ≥0.5 units/day network-wide (transfer it), 'network' = moving nowhere (markdown/kill).",
          unit: "INR",
          baselineRule: "n/a — a clearance/kill queue size",
          spec: { kind: "registry", fn: "dead_stock_value" },
          // HANDOFF-actions-across-boards.md §9.4 exactly — replaces
          // inventory-aging.ts's flat `dead-stock -> needs_look` (§7.2), which
          // today can never rank a ₹5L dead-stock line above a ₹500 stock-out.
          // Shadow only until the Step 1 diff is reviewed (severity.ts).
          alertPolicies: [
            {
              dimension: "sku_store",
              windowDays: 1,
              direction: "up",
              baseline: { method: "none" },
              impact: { kind: "value" },
              materiality: { minImpactInr: 20_000 },
            },
          ],
        },
        {
          name: "inventory_to_sales_index",
          displayName: "Inventory-to-Sales Index",
          formulaDescription:
            "inventory share ÷ sales share × 100 per category (>100 over-stocked, <100 starved), 7-day sales window. Group by category.",
          unit: "index",
          baselineRule: `Target band ${T.inventory_to_sales_band.value}–${T.inventory_to_sales_band.value_high} (±${100 - T.inventory_to_sales_band.value}% around 100)`,
          spec: { kind: "registry", fn: "inventory_to_sales_index" },
        },
        {
          name: "gmroi",
          displayName: "GMROI",
          formulaDescription: "annualised gross margin ÷ average inventory at cost (ratio of sums), latest week.",
          unit: "ratio",
          baselineRule: `vs GMROI target (≥${T.gmroi_min.value.toFixed(1)})`,
          spec: { kind: "registry", fn: "gmroi" },
        },
        {
          name: "turns",
          displayName: "Inventory Turns",
          formulaDescription: "annualised COGS ÷ average inventory at cost, latest week.",
          unit: "ratio",
          baselineRule: "vs turns target",
          spec: { kind: "registry", fn: "turns" },
        },
        {
          name: "aged_pct",
          displayName: "Aged Stock %",
          formulaDescription: "aged stock value (≥60d) ÷ total stock value × 100, latest week close.",
          unit: "%",
          baselineRule: `vs aged-stock target (≤${T.aged_stock_max_pct.value}%)`,
          spec: { kind: "registry", fn: "aged_pct" },
        },
        {
          name: "avg_stock_age_days",
          displayName: "Avg Stock Age (days)",
          formulaDescription:
            "value-weighted average days_since_last_sale over on-hand stock, latest week close — freshness proxy. " +
            "No receipt/intake date is recorded, so this reads recency of movement, not literal shelf-arrival age.",
          unit: "days",
          baselineRule: `vs the refresh-cadence target (≤${T.avg_stock_age_max_days.value} days)`,
          spec: { kind: "registry", fn: "avg_stock_age_days" },
        },
        {
          name: "stockout_rate",
          displayName: "Stock-out Rate %",
          formulaDescription:
            "SKU×store pairs at zero stock ÷ all ranged-and-selling pairs × 100. 'Ranged and selling' = 15-day velocity above 0.05 units/day — a pair nobody buys from doesn't count as a stock-out.",
          unit: "%",
          baselineRule: `vs stock-out-rate target (≤${T.stockout_rate_max_pct.value}%)`,
          spec: { kind: "registry", fn: "stockout_rate" },
          drivers: [
            {
              table: "v4_inventory_snapshot",
              metric: "stockouts_on_sellers",
              kind: "component",
              direction: "same",
              relationship: "the numerator — proven sellers sitting at zero stock are what the rate counts",
            },
          ],
        },
      ],
    },
    v4_input_metrics: {
      name: "v4_input_metrics",
      layer: "aggregate",
      derivedFrom: ["footfall", "agg_trading_day", "agg_trading_hour", "fact_customer_visit", "inventory_snapshot", "sales_sku_day"],
      refresh: "daily",
      description:
        "v4 · the founder's daily-question layer — the OUTPUT is profit per store; these are the INPUTS a " +
        "store owner checks every day: enough stock of what sells (in-stock rate), enough variety and " +
        "freshness on offer (new-SKU share), are the same customers coming back (repeat-customer share), and " +
        "the traffic-to-sale chain in between (footfall, conversion, average bill, items per bill). Backs the " +
        "WIP board's Input scorecard and Inputs-vs-target tiles (board-specs.ts wip:input-scorecard, " +
        "wip:inputs-vs-target) — one computation (data-service metrics/input_metrics.py), never re-derived here.",
      grain: "1 row per physical store per window, plus a NETWORK row",
      useWhen:
        "\"Which input is off at <store>\" or \"is the network pacing on footfall/conversion/basket/in-stock/" +
        "freshness/repeat-customers\" questions. Pass dimension=['store_id'] for the per-store breakdown " +
        "(repeat_customer_share refuses it — network only, see its own note). date_range.lastNDays sets the " +
        "trailing window (default 7); there is no baseline/target reading through /data/metric itself — that " +
        "presentation lives on GET /data/v3/inputs/scorecard, which reads this SAME computation.",
      realSource:
        "data/v3/footfall.parquet, agg_trading_day.parquet, agg_stockout_day.parquet, sales_sku_day.parquet, " +
        "dim_sku.parquet, fact_customer_visit.parquet",
      dateColumn: null,
      dimensions: ["store_id"],
      columns: [
        { name: "store_id", type: "string", meaning: "Physical store id, or NETWORK for the network aggregate" },
      ],
      metrics: [
        {
          name: "footfall",
          displayName: "Footfall (visitors)",
          formulaDescription: "SUM(visitors) over the window (default trailing 7 days), per physical store or network. Source: footfall.parquet.",
          unit: "count",
          baselineRule: `vs the trailing-4-same-weekday median (this board's own baseline convention); target ≥${T.input_footfall_min_daily.value}/day × the window (demo default, business_targets)`,
          spec: { kind: "registry", fn: "footfall" },
        },
        {
          name: "conversion_rate",
          displayName: "Conversion Rate (%)",
          formulaDescription: "SUM(bills) ÷ SUM(visitors) × 100 over the window — recomputed from windowed sums, never an average of daily rates.",
          unit: "%",
          baselineRule: `vs the trailing-4-same-weekday median; target ≥${T.input_conversion_rate_min_pct.value}% (demo default)`,
          spec: { kind: "registry", fn: "conversion_rate" },
          drivers: [
            {
              table: "v4_input_metrics",
              metric: "footfall",
              kind: "component",
              direction: "same",
              relationship: "conversion turns footfall into bills — a footfall drop with steady conversion is a traffic problem, not a floor problem",
            },
          ],
        },
        {
          name: "avg_bill_value",
          displayName: "Average Bill (₹)",
          formulaDescription: "SUM(net_sales_inr) ÷ SUM(bills) over the window — the window's own ATV, not an average of daily ATVs.",
          unit: "INR",
          baselineRule: `vs the trailing-4-same-weekday median; target ≥₹${T.input_avg_bill_min_inr.value} (demo default)`,
          spec: { kind: "registry", fn: "avg_bill_value_v4" },
        },
        {
          name: "items_per_bill",
          displayName: "Items per Bill",
          formulaDescription: "SUM(units) ÷ SUM(bills) over the window — the window's own UPT.",
          unit: "ratio",
          baselineRule: `vs the trailing-4-same-weekday median; target ≥${T.input_items_per_bill_min.value} (demo default)`,
          spec: { kind: "registry", fn: "items_per_bill" },
        },
        {
          name: "in_stock_rate",
          displayName: "In-stock Rate on Sellers (%)",
          formulaDescription:
            "100 − (SUM(stockout_skus) ÷ SUM(ranged_skus) × 100) over the window — the exact inverse of " +
            "v4_inventory_snapshot.stockout_rate, same underlying agg_stockout_day counts, never re-derived a second way.",
          unit: "%",
          baselineRule: `vs the trailing-4-same-weekday median; target ≥${100 - T.stockout_rate_max_pct.value}% (100% − the Inventory board's own stock-out-rate ceiling)`,
          spec: { kind: "registry", fn: "in_stock_rate" },
          drivers: [
            {
              table: "v4_inventory_snapshot",
              metric: "stockout_lost_sales",
              kind: "component",
              direction: "inverse",
              relationship: "the ₹ gap behind a low in-stock rate is this same stockout-lost-sales estimate, not a separately invented figure",
            },
          ],
        },
        {
          name: "new_sku_share",
          displayName: "New-SKU Share of Sales (%)",
          formulaDescription:
            "SUM(net_sales_inr) of SKUs launched within 30 days of the sale date ÷ SUM(net_sales_inr), over the " +
            "window — the same 30-day floor the Product Catalogue board's new-SKU share uses.",
          unit: "%",
          baselineRule: `vs the trailing-4-same-weekday median; target band ${T.input_new_sku_share_band.value}–${T.input_new_sku_share_band.value_high}% (the Product Catalogue board's own band)`,
          spec: { kind: "registry", fn: "new_sku_share_v4" },
        },
        {
          name: "repeat_customer_share",
          displayName: "Repeat-customer Share (%)",
          formulaDescription:
            "SUM(sales) of visits the customer_type virtual dimension marks 'repeat' ÷ SUM(sales) of all " +
            "identified visits, over the window.",
          unit: "%",
          baselineRule: `vs the trailing-4-same-weekday median; target ≥${T.input_repeat_customer_share_min_pct.value}% (demo default)`,
          spec: { kind: "registry", fn: "repeat_customer_share" },
          // Two stated, real gaps — not computation bugs: (1) NETWORK grain
          // only, since fact_customer_visit.parquet carries no store_id
          // (scripts/gen_customer_visits.py collapses to customer×date before
          // a store could be attached); a dimension=['store_id'] call refuses
          // honestly rather than fabricating a per-store split. (2) it is a
          // REVENUE share, not a bills share — the visits table has no bill
          // count. (3) this dataset stops minting first-time customers after
          // Nov 2025, so any recent window reads ~100% repeat — a property of
          // the data, not a broken metric.
        },
      ],
    },
    v4_stock_movement: {
      name: "v4_stock_movement",
      layer: "raw",
      refresh: "daily",
      description:
        "v4 · append-only stock movement ledger — one row per discrete inventory event (transfer, receipt, writeoff, adjustment). The 'why did stock change' half of the inventory model; inventory_snapshot is the 'what is on hand now' half (Databricks reference model: stock_ledger + stock_position). No board tile reads this yet — ask-only.",
      grain: "1 row per movement event (SKU × store × event_date × event_type, can repeat per day)",
      useWhen:
        "Transfer, receipt, writeoff or stock-adjustment questions — anything asking WHY or HOW MUCH MOVED, not just what's on hand now (that's v4_inventory_snapshot/v4_inventory_current). Prefer the registry metrics (transfer_volume, writeoff_rate, writeoff_value_inr, receipts_vs_expected) over a raw SUM — writeoff/receipt rate needs the sales-fact denominator, and transfer volume must count each transfer once (via the transfer_in leg only) to avoid double-counting the matching transfer_out. " +
        "qty is SIGNED (positive = stock increase, negative = decrease) for every event_type, including adjustment. Sales themselves are NOT events here — they live on sales_sku_day; this ledger only carries non-sale movements. " +
        "KNOWN LIMITATION: writeoffs in this synthetic dataset are receiving-side (damaged/rejected on arrival), not shrinkage of aged/dead stock — the underlying snapshot generator has no mechanic that reduces genuinely dead stock, so this ledger (derived from the snapshot's own deltas) cannot invent one without contradicting the snapshot. See scripts/gen_stock_movement.py's docstring for the full reconciliation approach.",
      realSource: "data/v3/stock_movement.parquet",
      dateColumn: "event_date",
      // event_date belongs here too (9-Sep, same fix as fact_order_line.order_date)
      // — multiple movement events land on the same day, so a day-by-day trend
      // ("writeoffs by day", "transfers per day") needs it as a groupBy, not just
      // a dateRange filter. Declaring a table's dateColumn for range-filtering
      // and omitting it from `dimensions` made every breakdown-by-day 400.
      dimensions: ["store_id", "sku_id", "event_type", "counterparty_store_id", "reason", "event_date"],
      columns: [
        { name: "event_id", type: "string", meaning: "Unique event identifier" },
        { name: "store_id", type: "string", meaning: "Store where the event happened (s1–s11, web)" },
        { name: "sku_id", type: "string", meaning: "SKU id" },
        { name: "event_date", type: "date", meaning: "Date the event was booked (YYYY-MM-DD)" },
        {
          name: "event_type",
          type: "enum",
          meaning: "What kind of movement this row is",
          enumValues: ["transfer_in", "transfer_out", "receipt", "writeoff", "adjustment"],
        },
        { name: "qty", type: "number", meaning: "Signed change in qty_on_hand this event caused (+ = increase, - = decrease)" },
        { name: "unit_cost", type: "number", meaning: "Cost per unit at the time of the event, INR" },
        { name: "value_inr", type: "number", meaning: "qty × unit_cost, signed the same way as qty" },
        { name: "counterparty_store_id", type: "string", meaning: "The other store in a transfer (null except for transfer_in/transfer_out); web is never a counterparty — it is fulfilled from a DC, not another store's shelf" },
        { name: "reason", type: "string", meaning: "Free-text cause — populated for receipt (opening balance only), writeoff, transfer and adjustment rows; null for an ordinary receipt" },
      ],
      metrics: [
        {
          name: "transfer_volume",
          displayName: "Transfer Volume (units)",
          formulaDescription:
            "SUM(qty) over transfer_in events in the window (default trailing 28 days) — counted once per transfer via the transfer_in leg, whose matching transfer_out at the donor store carries the same magnitude by construction. Group by store_id (recipient), counterparty_store_id (donor) or sku_id.",
          unit: "count",
          baselineRule: "n/a — a movement volume, not a target",
          spec: { kind: "registry", fn: "transfer_volume" },
        },
        {
          name: "writeoff_value_inr",
          displayName: "Writeoff Value (₹)",
          formulaDescription: "SUM(|value_inr|) over writeoff events in the window (default trailing 28 days). Group by store_id, sku_id or reason.",
          unit: "INR",
          baselineRule: "n/a — a loss size, not a target",
          spec: { kind: "registry", fn: "writeoff_value_inr" },
        },
        {
          name: "writeoff_rate",
          displayName: "Writeoff Rate (%)",
          formulaDescription:
            "SUM(|qty| of writeoff events) ÷ SUM(units sold), same window (default trailing 28 days) and same store_id/sku_id slice on both sides, × 100.",
          unit: "%",
          baselineRule: "n/a — no target set yet",
          spec: { kind: "registry", fn: "writeoff_rate" },
        },
        {
          name: "receipts_vs_expected",
          displayName: "Receipts vs Expected (%)",
          formulaDescription:
            "SUM(qty of receipt events, excludes inter-store transfers) ÷ SUM(units sold), same window (default trailing 28 days) and same store_id/sku_id slice on both sides, × 100. 100% = replenishing exactly what is selling.",
          unit: "%",
          baselineRule: "vs 100% (replenishing exactly what is selling)",
          spec: { kind: "registry", fn: "receipts_vs_expected" },
          drivers: [
            {
              table: "v4_inventory_snapshot",
              metric: "stockout_rate",
              kind: "influence",
              direction: "inverse",
              relationship: "under-replenishing relative to sell-through is a leading indicator of stock-outs a few weeks out",
            },
          ],
        },
      ],
    },
    targets: {
      name: "targets",
      layer: "dimension",
      refresh: "on-change",
      description: "v4 · monthly sales target per store — the same figures the boards' target-vs-actual tiles read.",
      grain: "1 row per store × calendar month",
      useWhen:
        "Any 'target', 'vs target', 'below/above target' question. Filter store_id/month (eq) to scope to a store and month — this is a small flat table, not a daily date axis, so dateRange/MTD machinery does not apply to it directly.",
      realSource: "data/v3/targets.parquet",
      dateColumn: null,
      dimensions: ["store_id", "month"],
      columns: [
        { name: "store_id", type: "string", meaning: "Store id (s1–s11, web)" },
        { name: "month", type: "string", meaning: "Calendar month, YYYY-MM" },
        { name: "target_inr", type: "number", meaning: "Sales target for that store and month, INR" },
      ],
      metrics: [
        {
          name: "target",
          displayName: "Sales Target (₹)",
          formulaDescription:
            "SUM(target_inr) for one month. Filter store_id (eq) to scope to a store; filter month (eq, 'YYYY-MM') for a specific month — omitting month defaults to the latest trading month (never sums across all months; a bare column SUM here previously did exactly that and produced an 18-month total sitting next to a correctly one-month-scoped vs_target).",
          unit: "INR",
          baselineRule: "n/a — this IS the target",
          role: "reference",
          spec: { kind: "registry", fn: "target_v4" },
        },
        {
          name: "vs_target",
          displayName: "Sales vs Target (%)",
          formulaDescription:
            "Month-to-date net sales (v4_trading_day) ÷ that store's full-month target × 100. v1: NOT day-of-month prorated (compares MTD-so-far actual against the whole month's target, so it under-reads early in the month by design) — a prorated version would reuse mtd_pace_v4's proration math. Filter store_id to scope to one store; omit for network total (sums targets across all stores for the month).",
          unit: "%",
          baselineRule: "vs 100 (on target)",
          spec: { kind: "registry", fn: "vs_target" },
        },
      ],
    },
    business_targets: {
      name: "business_targets",
      layer: "dimension",
      refresh: "on-change",
      description: "Declared business thresholds and targets — one row per named threshold. Single source for the numbers that otherwise live only as prose in other metrics' baselineRule (frozen-capital ≤8%, aged-stock ≤10%, GMROI ≥2.0, etc. — see business-targets.generated.ts).",
      grain: "one row per target_key",
      useWhen:
        "'What's the target/threshold for X' questions, or to look up the actual number behind a baselineRule's prose (e.g. what is the frozen-capital target). Filter target_key (eq) to a single row — this is a small flat lookup table, not a dated series.",
      realSource: "data/v3/business_targets.parquet",
      dateColumn: null,
      dimensions: ["target_key"],
      columns: [
        { name: "target_key", type: "string", meaning: "Unique id for this threshold, e.g. frozen_capital_max_pct" },
        { name: "metric_table", type: "string", meaning: "Semantic-layer table the threshold applies to" },
        { name: "metric_name", type: "string", meaning: "Semantic-layer metric the threshold applies to" },
        { name: "comparator", type: "enum", meaning: "How to compare the metric against value/value_high", enumValues: ["lte", "gte", "lt", "gt", "eq", "band"] },
        { name: "value", type: "number", meaning: "The threshold value (low bound of the band, when comparator is 'band')" },
        { name: "value_high", type: "number", meaning: "High bound of the band when comparator is 'band'; blank otherwise" },
        { name: "unit", type: "string", meaning: "Unit of value/value_high, e.g. %, days, ratio" },
        { name: "scope", type: "string", meaning: "'network' for every row today — column exists so per-store overrides can be added later without a schema change" },
        { name: "description", type: "string", meaning: "One-line business explanation of the threshold" },
      ],
      metrics: [
        {
          name: "target_value",
          displayName: "Target Value",
          formulaDescription: "MAX(value) for one target_key (a single-row lookup — filter target_key eq to scope it)",
          unit: "n/a — see the row's own unit column",
          baselineRule: "n/a — this IS a declared target",
          spec: { kind: "simple", table: "business_targets", aggregation: "MAX", column: "value" },
        },
        {
          name: "target_value_high",
          displayName: "Target Value (band high)",
          formulaDescription: "MAX(value_high) for one target_key — only meaningful when comparator is 'band'",
          unit: "n/a — see the row's own unit column",
          baselineRule: "n/a — this IS a declared target",
          spec: { kind: "simple", table: "business_targets", aggregation: "MAX", column: "value_high" },
        },
      ],
    },
    // ── v4 · category-day sales (8-Sep: moved off order_lines.csv) ──────────
    // sales_category_day is a v3.py DERIVED table: sales_sku_day rolled up to
    // date × store × category through dim_sku (current rows) — the same fact
    // the Sales board's category card and the Product board read. Since
    // 8-Sep-2026 agg_trading_day is itself DERIVED from sales_sku_day
    // (derived_sales.py), so the category sum over a window equals
    // v4_trading_day.net_sales for the same window — a consistency test pins
    // it. (Before that the aggregate was a stale generator output ~15% away.)
    // The entity keeps its historical name so stored specs, the Sales
    // Deep Dive category tiles, R4 and the eval bank keep resolving.
    order_lines: {
      name: "order_lines",
      layer: "aggregate",
      derivedFrom: ["sales_sku_day", "dim_sku", "dim_store"],
      refresh: "daily",
      description: "Category-day sales (v4) — net sales, units, discount and COGS per store × category × day, from sales_sku_day via dim_sku.",
      grain: "one row per date × store × category",
      useWhen:
        "Category-level sales and units by store and date: share of sales by category, a category's trend, best/worst category, one category at one store (store_id 'web' is the online channel). Derived from the SKU-day fact (sales_sku_day), the same fact v4_trading_day is derived from since 8-Sep-2026, so category sums reconcile exactly with v4_trading_day.net_sales; use it for category shares, mix and trends, and v4_trading_day, never from a sum over categories. Knows: category net/gross sales, discount, COGS, units, store, date. " +
        "BASKET questions about a category live here too, as three registry metrics computed from the orders themselves (sales_line bills × the category): attach_rate (share of orders containing a category), category_co_occurrence (what else is in the orders that contain a category) and aov_with_category (order value with vs without a category). Each takes the ANCHOR category as a filter {column: 'category', op: 'eq', value: '<category>'} — use the exact category spelling from this table's category values. " +
        "Does NOT know: individual bills (the category-day rows have no bill id — the basket metrics read the bills themselves) — for SKU-level questions use products / the Product board tables.",
      gotchas: [
        "Despite the name this is NOT bill lines: it is category × store × day, derived from sales_sku_day via dim_sku. Bill-level questions (bill value, basket size) go to sales_line; the three category-basket metrics (attach_rate, category_co_occurrence, aov_with_category) are registered here but count orders from sales_line",
        "basket metrics need the anchor category as a category filter; an order counts once however many lines of the category it holds, and an order = a bill (one checkout), not a customer",
        "store_id 'web' is included, so a network total here is stores + online; say so, or filter store_id != 'web' for 'the stores'",
        "category comes from dim_sku's current row, so a SKU that changed category is counted under its current category for all history",
      ],
      sampleQuestions: ["Which category grew the most last week vs the week before?", ...legacyOnly("Share of net sales by category at Indiranagar this month")],
      realSource: "sales_category_day",
      dateColumn: "date",
      anomalyProfile: {
        seasonality: "weekly",
        calendarExclusions: { table: "dim_date", dateColumn: "date", column: "occasion_phase", values: ["peak", "post"], labelColumn: "occasion_code" },
        sliceBy: ["category", "store_name"],
      },
      dimensions: ["store_id", "store_name", "category", "date"],
      columns: [
        { name: "date", type: "date", meaning: "Trading day (YYYY-MM-DD)" },
        { name: "store_id", type: "string", meaning: "Store id (s1–s11, web)" },
        { name: "store_name", type: "string", meaning: "Store display name (dim_store, current row)" },
        { name: "category", type: "string", meaning: "Product category (dim_sku, current row)" },
        { name: "net_sales_inr", type: "number", meaning: "Net sales after discount, INR" },
        { name: "gross_sales_inr", type: "number", meaning: "Gross sales before discount, INR" },
        { name: "discount_inr", type: "number", meaning: "Discount value, INR" },
        { name: "cogs_inr", type: "number", meaning: "Cost of goods sold, INR" },
        { name: "units", type: "number", meaning: "Units sold" },
      ],
      metrics: [
        {
          name: "category_sales",
          displayName: "Category Sales (₹)",
          formulaDescription: "SUM(net_sales_inr) from sales_category_day, by category/store/date",
          unit: "₹",
          baselineRule: "Same weekday trailing 4-week median per category",
          spec: { kind: "simple", table: "sales_category_day", aggregation: "SUM", column: "net_sales_inr" },
        },
        {
          name: "attach_rate",
          displayName: legacyOr("Greeting Card Attach Rate (%)", "Attach Rate (%)"),
          formulaDescription: legacyOr(
            "COUNT(DISTINCT bill WHERE the bill has a line of the anchor category — the category filter, default Greeting Cards) / COUNT(DISTINCT bill) * 100, over sales_line bills in the window. Rows carry orders and orders_with_category",
            "COUNT(DISTINCT order WHERE the order has a line of the anchor category — the category filter) / COUNT(DISTINCT order) * 100, over the orders in the window. Rows carry orders and orders_with_category",
          ),
          unit: "%",
          baselineRule: "Store's own 4-week average",
          // 2-Oct-2026: computable. The registry function counts the bills
          // themselves (sales_line × dim_sku's current category) — the
          // "registered metric on sales_line" the old not_computable named.
          spec: { kind: "registry", fn: "attach_rate" },
          gotchas: [
            legacyOr(
              "the anchor category is the category filter; with none it is Greeting Cards. Group by store_id for a per-store rate",
              "the anchor category is the category filter and is required",
            ),
          ],
        },
        {
          name: "category_co_occurrence",
          displayName: "Categories Bought With a Category",
          formulaDescription:
            "For the orders in the window that contain the anchor category (the category filter, required): per OTHER category, the number of those orders that also contain it (orders_with_both) and that as a share of the anchor's orders (share_of_anchor_orders_pct), ranked. Every row also carries anchor_orders and anchor_orders_with_another_category (how many anchor orders hold any other category at all). Counts bills from sales_line × the current category.",
          unit: "orders",
          baselineRule: "Same window shifted back (offsetDays)",
          spec: { kind: "registry", fn: "category_co_occurrence" },
          gotchas: [
            "answers 'what else is in the basket' at CATEGORY level; for the products inside the anchor category itself, read sales_line joined to products",
          ],
        },
        {
          name: "aov_with_category",
          displayName: "Order Value With vs Without a Category (₹)",
          formulaDescription:
            "Two rows: orders WITH the anchor category (the category filter, required) and orders WITHOUT it — orders, avg_order_net_sales (net sales per order, ₹) and avg_units; the first row carries difference_inr and difference_pct (with − without, ÷ without, signed) and the same gap unsigned as gap_inr / gap_pct with with_category_orders_are ('larger' / 'smaller') — quote gap_inr with that word. Window: the dateRange, else all history.",
          unit: "₹",
          baselineRule: "The without-category orders of the same window are the comparison",
          comparison: "orders with {anchor} against orders without {anchor}",
          spec: { kind: "registry", fn: "aov_with_category" },
        },
      ],
    },

    // ── v4 · SKU-day sales (9-Sep-2026) ──────────────────────────────────────
    // sales_sku_day is the finest-grain store sales fact in the universe:
    // date × store × SKU, 545,772 rows. Declared here so the planner can ask
    // daily SKU questions directly (before this, only the weekly rollup
    // sku_weekly_sales and the category rollup order_lines were declared, and
    // a metric drafted from the dictionary alone concluded daily SKU sales did
    // not exist). Since 8-Sep-2026 agg_trading_day is DERIVED from this table
    // (derived_sales.py), so its sums reconcile exactly with v4_trading_day.
    sales_sku_day: {
      name: "sales_sku_day",
      layer: "intermediate",
      derivedFrom: ["sales_line"],
      refresh: "daily",
      description: "SKU-day sales (v4) — net sales, gross sales, discount, COGS and units per store × SKU × day. The fact the Sales aggregates and the category/weekly rollups are derived from.",
      grain: "one row per date × store × SKU",
      useWhen:
        "Daily SKU-level questions: a SKU's sales or units on a day or over a window, top/bottom SKUs by sales in a period, a SKU at one store, a SKU's day-by-day trend, discount rate or average selling price per SKU. " +
        "Prefer sku_weekly_sales for week-over-week movers (it carries sku_name and category on the row) and order_lines for category shares; use v4_trading_day for network/store totals, bills, ATV and margin — they reconcile with this table exactly but carry the baseline and bills this table does not. " +
        "sku_name, category, subcategory, price_band and the other catalogue attributes come through the products join on sku_id; store_name through stores on store_id. store_id 'web' is the online channel. " +
        "Does NOT know: bills/transactions, customers, sessions, stock on hand (v4_inventory_current), or the weekday-matched baseline (v4_trading_day).",
      realSource: "data/v3/sales_sku_day.parquet",
      dateColumn: "date",
      dimensions: ["date", "store_id", "sku_id"],
      columns: [
        { name: "date", type: "date", meaning: "Trading day (YYYY-MM-DD)" },
        { name: "store_id", type: "string", meaning: "Store id (s1–s11, web)" },
        { name: "sku_id", type: "string", meaning: "SKU identifier (sku-<category>-NN — joins to products.sku_id)" },
        { name: "units", type: "number", meaning: "Units sold" },
        { name: "gross_sales_inr", type: "number", meaning: "Gross sales before discount, INR" },
        { name: "discount_inr", type: "number", meaning: "Discount value, INR" },
        { name: "net_sales_inr", type: "number", meaning: "Net sales after discount, INR (gross − discount)" },
        { name: "cogs_inr", type: "number", meaning: "Cost of goods sold, INR" },
      ],
      metrics: [
        {
          name: "sku_net_sales",
          displayName: "SKU Net Sales (₹)",
          formulaDescription: "SUM(net_sales_inr) from sales_sku_day, by SKU/store/date",
          unit: "₹",
          baselineRule: "Same window shifted back (offsetDays) — no weekday-matched baseline at SKU grain",
          spec: { kind: "simple", table: "sales_sku_day", aggregation: "SUM", column: "net_sales_inr" },
          alternates: [
            { table: "sales_line", layer: "raw", spec: { kind: "simple", table: "sales_line", aggregation: "SUM", column: "net_sales_inr" } },
          ],
        },
        {
          name: "sku_units",
          displayName: "SKU Units Sold",
          formulaDescription: "SUM(units) from sales_sku_day, by SKU/store/date",
          unit: "units",
          baselineRule: "Same window shifted back (offsetDays)",
          spec: { kind: "simple", table: "sales_sku_day", aggregation: "SUM", column: "units" },
          alternates: [
            { table: "sales_line", layer: "raw", spec: { kind: "simple", table: "sales_line", aggregation: "SUM", column: "qty" } },
          ],
        },
        {
          name: "sku_gross_sales",
          displayName: "SKU Gross Sales (₹)",
          formulaDescription: "SUM(gross_sales_inr) from sales_sku_day",
          unit: "₹",
          baselineRule: "Same window shifted back (offsetDays)",
          spec: { kind: "simple", table: "sales_sku_day", aggregation: "SUM", column: "gross_sales_inr" },
          alternates: [
            { table: "sales_line", layer: "raw", spec: { kind: "simple", table: "sales_line", aggregation: "SUM", column: "gross_sales_inr" } },
          ],
        },
        {
          name: "sku_discount",
          displayName: "SKU Discount (₹)",
          formulaDescription: "SUM(discount_inr) from sales_sku_day",
          unit: "₹",
          baselineRule: "Same window shifted back (offsetDays)",
          spec: { kind: "simple", table: "sales_sku_day", aggregation: "SUM", column: "discount_inr" },
          alternates: [
            { table: "sales_line", layer: "raw", spec: { kind: "simple", table: "sales_line", aggregation: "SUM", column: "discount_inr" } },
          ],
        },
        {
          name: "sku_cogs",
          displayName: "SKU COGS (₹)",
          formulaDescription: "SUM(cogs_inr) from sales_sku_day",
          unit: "₹",
          baselineRule: "Same window shifted back (offsetDays)",
          spec: { kind: "simple", table: "sales_sku_day", aggregation: "SUM", column: "cogs_inr" },
          alternates: [
            { table: "sales_line", layer: "raw", spec: { kind: "simple", table: "sales_line", aggregation: "SUM", column: "cogs_inr" } },
          ],
        },
        {
          name: "sku_discount_rate_pct",
          displayName: "SKU Discount Rate (%)",
          formulaDescription: "SUM(discount_inr) / SUM(gross_sales_inr) × 100 from sales_sku_day — markdown depth per SKU/store/window",
          unit: "%",
          baselineRule: "Same window shifted back (offsetDays)",
          spec: {
            kind: "ratio",
            numerator: { kind: "simple", table: "sales_sku_day", aggregation: "SUM", column: "discount_inr" },
            denominator: { kind: "simple", table: "sales_sku_day", aggregation: "SUM", column: "gross_sales_inr" },
            scale: 100,
          },
        },
        {
          name: "sku_avg_selling_price",
          displayName: "SKU Average Selling Price (₹)",
          formulaDescription: "SUM(net_sales_inr) / SUM(units) from sales_sku_day — realised price per unit after discount",
          unit: "₹",
          baselineRule: "Same window shifted back (offsetDays)",
          spec: {
            kind: "ratio",
            numerator: { kind: "simple", table: "sales_sku_day", aggregation: "SUM", column: "net_sales_inr" },
            denominator: { kind: "simple", table: "sales_sku_day", aggregation: "SUM", column: "units" },
          },
        },
      ],
    },

    // ── v4 · bill lines (9-Sep-2026) ─────────────────────────────────────────
    // sales_line is the bill-level fact: one row per SKU line on a bill,
    // 4.84M rows / 1.99M bills, published as data/v3/sales_line/ (one Parquet
    // part per month — the first partitioned table; v3.table_files is the
    // seam). It is the ONLY table that knows a bill's value, so distribution
    // questions (median bill, bills above ₹X, basket size) resolve here.
    // It sums to sales_sku_day cell by cell (fix_margins.py allocates each
    // SKU-day's discount across its lines), its physical-store bill counts
    // ARE footfall.bills and its web bills are fact_order_line's orders, so
    // every figure agrees with v4_trading_day by construction.
    sales_line: {
      name: "sales_line",
      layer: "raw",
      refresh: "daily",
      description: "Bill lines (v4) — one row per SKU on a bill: qty, gross, discount, net, COGS, the hour, the store, and the identified customer when there is one. The fact behind bill-value distributions.",
      grain: "one row per bill line (txn_id × sku_id)",
      useWhen:
        "Bill-level questions that need the DISTRIBUTION of bills rather than a total: median / typical bill value, how many bills were above or below ₹X, basket size (lines or units per bill), a bill-value percentile, bills by hour. " +
        "Use median_bill_value for 'typical bill' — it is the per-bill net (SUM of the bill's lines) then MEDIAN, which v4_trading_day cannot express (it carries only bills and net, so only the mean/ATV). " +
        "For totals, ATV, bills, margin, the weekday-matched baseline and forecast use v4_trading_day — same numbers, already rolled up, and it carries the baseline this table does not. For SKU/category rollups use sales_sku_day / sku_weekly_sales / order_lines. " +
        "sku_name, category, price_band — and the PRODUCT (product_id / product_title; a SKU is a variant) — come through the products join on sku_id, so 'top products by net sales' is line_net_sales grouped by product_title; store_name through stores on store_id; a customer's first-order facts (first_order_utm_source, first_order_has_discount_code, …) through customer_facts on customer_id; customer_id is the same key customer_visits / v4_customer_day use, and is NULL on an anonymous bill (about half of physical-store bills and 38% of web bills — NULL means unidentified, not a different customer). " +
        "store_id 'web' is the online channel; shipping_fee_inr, delivery_status and is_return are populated for web lines only. " +
        "Does NOT know: footfall/visitors, stock, campaigns, the forecast, or the baseline. A 28-day median over 4.8M lines answers in ~0.3s; the whole history in ~0.5s.",
      gotchas: [
        "raw, partitioned and the heaviest scan in the universe — for distributions and 2–3 day live windows, not for long trends (those belong on v4_trading_day)",
        "median_bill_value is the per-bill net (SUM of the bill's lines) then MEDIAN — a MEDIAN over lines is a different, smaller number",
      ],
      sampleQuestions: [...legacyOnly("What is the typical bill value at Koramangala this month?"), "How many bills were above ₹2,000 yesterday?"],
      realSource: "data/v3/sales_line/ (monthly Parquet partitions)",
      dateColumn: "date",
      dimensions: ["date", "store_id", "hour", "sku_id", "customer_id", "delivery_status"],
      columns: [
        { name: "line_id", type: "string", meaning: "Bill-line identifier (unique per row)" },
        { name: "txn_id", type: "string", meaning: "Bill / transaction identifier — the grouping key for anything per bill" },
        { name: "date", type: "date", meaning: "Trading day (YYYY-MM-DD)" },
        { name: "hour", type: "number", meaning: "Hour of day the bill was raised (10–20)" },
        { name: "store_id", type: "string", meaning: "Store id (s1–s11, web)" },
        { name: "sku_id", type: "string", meaning: "SKU identifier (joins to products.sku_id)" },
        { name: "customer_id", type: "string", meaning: "Identified customer, or NULL for an anonymous bill" },
        { name: "qty", type: "number", meaning: "Units of this SKU on the bill" },
        { name: "list_price", type: "number", meaning: "List price per unit, INR" },
        { name: "gross_sales_inr", type: "number", meaning: "qty × list_price, INR" },
        { name: "discount_inr", type: "number", meaning: "Discount on the line, INR (the SKU-day's discount allocated across its lines)" },
        { name: "net_sales_inr", type: "number", meaning: "gross − discount, INR" },
        { name: "cogs_inr", type: "number", meaning: "qty × unit cost, INR" },
        { name: "shipping_fee_inr", type: "number", meaning: "Shipping fee, INR — web lines only, NULL in stores" },
        { name: "delivery_status", type: "string", meaning: "delivered / in_transit / rto — web lines only" },
        { name: "is_return", type: "boolean", meaning: "Line was returned — web lines only (stores: false)" },
      ],
      metrics: [
        {
          name: "median_bill_value",
          displayName: "Median Bill Value (₹)",
          formulaDescription: "Per bill: SUM(net_sales_inr) over its lines (grouped by txn_id); then MEDIAN across bills in the window — the typical bill, robust to a few very large baskets. Compare with avg_bill_value / v4_trading_day.atv (the mean).",
          unit: "₹",
          baselineRule: "Same window shifted back (offsetDays)",
          spec: {
            kind: "simple", table: "sales_line", aggregation: "MEDIAN", column: "net_sales_inr",
            preAggregate: { groupBy: ["txn_id"], aggregation: "SUM" },
          },
        },
        {
          name: "avg_bill_value",
          displayName: "Average Bill Value (₹)",
          formulaDescription: "Per bill: SUM(net_sales_inr) over its lines; then AVG across bills — identical to v4_trading_day.atv (net ÷ bills) for the same window, computed from the bills themselves.",
          unit: "₹",
          baselineRule: "Same window shifted back (offsetDays)",
          spec: {
            kind: "simple", table: "sales_line", aggregation: "AVG", column: "net_sales_inr",
            preAggregate: { groupBy: ["txn_id"], aggregation: "SUM" },
          },
        },
        {
          name: "bill_count",
          displayName: "Bills",
          formulaDescription: "COUNT_DISTINCT(txn_id) — bills in the window; equals v4_trading_day.bills (footfall bills for stores, distinct online orders for web).",
          unit: "bills",
          baselineRule: "Same window shifted back (offsetDays)",
          spec: { kind: "simple", table: "sales_line", aggregation: "COUNT_DISTINCT", column: "txn_id" },
        },
        {
          name: "units_per_bill",
          displayName: "Units per Bill",
          formulaDescription: "Per bill: SUM(qty); then AVG across bills — basket size in units (v4_trading_day.upt from the bills themselves).",
          unit: "units",
          baselineRule: "Same window shifted back (offsetDays)",
          spec: {
            kind: "simple", table: "sales_line", aggregation: "AVG", column: "qty",
            preAggregate: { groupBy: ["txn_id"], aggregation: "SUM" },
          },
        },
        {
          name: "lines_per_bill",
          displayName: "Lines per Bill",
          formulaDescription: "Per bill: COUNT of lines (distinct SKUs on the bill); then AVG across bills.",
          unit: "lines",
          baselineRule: "Same window shifted back (offsetDays)",
          spec: {
            kind: "simple", table: "sales_line", aggregation: "AVG", column: "line_id",
            preAggregate: { groupBy: ["txn_id"], aggregation: "COUNT" },
          },
        },
        {
          name: "line_net_sales",
          displayName: "Net Sales from bill lines (₹)",
          formulaDescription: "SUM(net_sales_inr) over bill lines — the same rupees as v4_trading_day.net_sales and sales_sku_day.sku_net_sales (reconciles exactly); here so a bill-level question can filter by hour, customer or delivery_status and still total.",
          unit: "₹",
          baselineRule: "Same window shifted back (offsetDays)",
          spec: { kind: "simple", table: "sales_line", aggregation: "SUM", column: "net_sales_inr" },
        },
      ],
    },

    products: {
      name: "products",
      layer: "dimension",
      refresh: "on-change",
      description: "Master SKU catalogue (v3 dim_sku) — one CURRENT row per SKU (plus closed-out historical rows for versioned SKUs), with category, cost, and pricing.",
      grain: "one row per SKU per version (slowly-changing dimension — see is_current caveat below)",
      useWhen:
        "SKU attributes: name, category, subcategory, cost, MRP, list price, price band, evergreen flag, launch date, vendor. The real, complete SKU catalog (24-Aug: previously believed not to exist — inventory.csv/drop_sellthrough.csv were used as thin substitutes; dim_sku actually has all of this, correctly keyed with the same sku_id format every v4/v3 table uses). " +
        "This is a slowly-changing dimension table (valid_from/valid_to/is_current/change_reason columns track history): a handful of SKUs (3-Sep: cost revisions, MRP/list-price revisions, and category recategorisations) have TWO rows — one closed-out (is_current=false, valid_to set) and one current (is_current=true, valid_to=9999-12-31). Every other SKU still has exactly one row. ALWAYS filter to is_current=true unless the question is explicitly about price/category history — an unfiltered COUNT(sku_id) or join on sku_id double-counts every versioned SKU (126 raw rows vs 120 real SKUs), and an unfiltered join that selects a column which actually changed (category, unit_cost, mrp, list_price) returns an ambiguous/wrong value for that SKU. " +
        "For markdown depth, price-change cadence, or 'how long since this SKU's price changed' — use fact_price_change instead, a separate finer-grained price-event log kept consistent with this table's current mrp/list_price/unit_cost (2026-09-03). " +
        "Does NOT know: current on-hand stock (join to v4_inventory_snapshot on sku_id for that).",
      alwaysFilter: "is_current = true — this is a slowly-changing dimension; drop the filter only when the question asks about a SKU's history",
      gotchas: [
        legacyOr(
          "sku_name is NOT unique (8 current rows share a name with another) — key every join and every count on sku_id",
          "sku_name may not be unique — key every join and every count on sku_id",
        ),
        "a \"contains\" filter on sku_name is a case-insensitive substring, not a search: pass the bare word",
        legacyOr(
          "PRODUCT vs SKU: a product is product_id (name product_title); a SKU is a VARIANT of a product. In this universe every SKU is its own product (product_id = sku_id, product_title = sku_name), so the two rank the same",
          "PRODUCT vs SKU: a product is product_id (name product_title); a SKU (sku_id, sku_name = title + variant) is a VARIANT of a product. 'Top products' ranks product_title (or product_id) — reach it from a sales table through the products join on sku_id and group by product_title — never sku_id, which splits one product across its sizes and colours",
        ),
        "name products by product_title in answers, never by product_id or sku_id; two different products can share a title (group by product_id when they must stay apart, and show the title)",
      ],
      sampleQuestions: ["How many current SKUs have 'gift' in the name?", "Which SKUs launched in the last 90 days?", "What is the average list price by category?", "What were our top 10 products by net sales last month?"],
      realSource: "data/v3/dim_sku.parquet",
      dateColumn: null,
      dimensions: [
        "sku_id", "sku_name", "category", "category_id", "subcategory", "character_ip",
        "price_band", "is_evergreen", "occasion_tag", "lifecycle_archetype", "vendor_id", "is_current",
        "product_id", "product_title",
        // Standard columns the d2c exporter writes at onboarding (4-Oct-2026); a brand only.
        ...brandOnly("category_std", "sku_family"),
      ],
      columns: [
        { name: "sku_id", type: "string", meaning: "Unique SKU identifier (sku-<category>-NN — same format as every v4/v3 table)" },
        { name: "sku_name", type: "string", meaning: "Product display name" },
        { name: "category", type: "string", meaning: "Product category" },
        { name: "category_id", type: "string", meaning: "Category slug" },
        { name: "subcategory", type: "string", meaning: "Finer-grained product type within category" },
        { name: "character_ip", type: "string", meaning: "Licensed character tie-in, when applicable (e.g. Hello Kitty, Doraemon, Snoopy)" },
        { name: "unit_cost", type: "number", meaning: "Landing cost per unit, INR" },
        { name: "mrp", type: "number", meaning: "Maximum retail price per unit, INR" },
        { name: "list_price", type: "number", meaning: "Selling list price per unit, INR" },
        { name: "price_band", type: "enum", meaning: "Price bucket for merchandising", enumValues: ["300-699", "700-1499", "1500+"] },
        { name: "is_evergreen", type: "boolean", meaning: "True if always-on (not tied to a time-limited drop)" },
        { name: "occasion_tag", type: "string", meaning: "Gifting occasion this SKU is merchandised for, when applicable" },
        { name: "lifecycle_archetype", type: "string", meaning: "Sales-pattern archetype (hero, steady, slow_burner, late_bloomer, …)" },
        { name: "launch_date", type: "date", meaning: "Date this SKU first went on sale" },
        { name: "discontinued_date", type: "date", meaning: "Date discontinued, null if still active" },
        { name: "vendor_id", type: "string", meaning: "FK to the supplying vendor" },
        { name: "is_current", type: "boolean", meaning: "SCD flag — true for the current record of this SKU. Always filter is_current=true unless deliberately querying price/category history." },
        { name: "image_path", type: "string", meaning: "Catalogue image of the SKU (empty when none)" },
        { name: "product_id", type: "string", meaning: "The PRODUCT this SKU is a variant of — the grain 'top products' ranks at. Legacy: = sku_id (no variant tier); a Shopify brand: the Shopify product id (a deleted product: its SKU id)" },
        { name: "product_title", type: "string", meaning: "The product's name (Shopify: the product's current title; legacy: = sku_name) — what an answer calls the product" },
        { name: "product_image", type: "string", meaning: "The product's image URL, NULL when none is known" },
        ...brandOnly<ColumnDef>(
          {
            name: "category_std",
            type: "string",
            meaning:
              "The STANDARD category — THE DEFAULT for every 'by category' question: the merchant's labels merged across case, spacing and plural ('Soft Toys' = 'Soft Toy'), named by the most common spelling, with the brand's own mapping applied (semantic_overlay.json dimension_mappings). Ask reads category as category_std",
          },
          {
            name: "sku_family",
            type: "string",
            meaning:
              "Best-effort product FAMILY: variants and near-duplicate products grouped into one series ('DIY Block Set Super Hero', 'DIY Block Set TV' → 'DIY Block Set'; 'Bottle - Urban Sip' and 'Bottle - Urban Sip (700ml)' → one). Rule-based, not hand-curated — a family of one is the product's own title. Use for 'by series / product line / family' questions",
          },
        ),
      ],
      metrics: [],
    },

    // ── Customer / order / product facts (2-Oct-2026) ───────────────────────
    // The join tables behind "customers whose FIRST order …", "orders that
    // contain X" and "products in their first 30 days" — questions the
    // PilotStore vs Shopify Sidekick head-to-head showed neither side could
    // answer. Built by the data service's derived build (derived_facts.py +
    // semantic/*.sql) from Munim's own sales_line, fact_order_line and dim_sku,
    // in legacy and brand mode alike: one definition. What a mode does not
    // record (the legacy universe has no discount codes or UTM on orders) is
    // NULL, never a guessed value.
    customer_facts: {
      name: "customer_facts",
      layer: "dimension",
      derivedFrom: ["order_facts", "sales_line", "dim_sku"],
      refresh: "daily",
      description:
        "One row per identified customer: their FIRST order (id, date, net, discount code, UTM source/medium, its main category), how many orders they placed, the gap to their second order, and whether they came back within 30 / 60 / 90 / 180 days of the first.",
      grain: "one row per identified customer (customer_id); first_purchase_date is the date axis",
      useWhen:
        "Questions about customers by what their FIRST order was, or whether they came back: repeat rate by first-order discount code, UTM source, category or store — repeat_rate (lifetime: ever placed a second order) is the DEFAULT when the question names no window ('repeat rate by …', 'lose customers after the first order', 'second-order rate'); repeat_rate_30d/60d/90d/180d only when it names one — grouped by first_order_has_discount_code / first_order_utm_source / first_order_category; which first category becomes repeat buyers (customer_count filtered orders_count >= 2, grouped by first_order_category); how long until the second order (median_days_to_second_order); customers acquired in a window (a dateRange filters first_purchase_date — omit it for all customers). " +
        "Join it to sales_line / order_facts on customer_id to slice ORDERS by a customer-level fact. Use v4_customer_day for fresh-vs-repeat SALES in a window and customers_came_back for one window's customers returning in the next.",
      gotchas: [
        "right-censoring: repeat_within_<N>d is NULL when the first purchase is fewer than N days before the data's last day — that customer has not had the whole window. The repeat_rate_* metrics count only non-NULL rows; quote how many customers had the full window (customer_count filtered repeat_within_<N>d is_not_null), and when the cohort may be recent (a split by first_order_utm_source — stores usually start recording UTM part-way through their history — or a recent dateRange) plan repeat_rate_30d ALONGSIDE the longer window in the same plan: if the longer one comes back NULL for a group, nobody in it has been watched that long yet, so answer with the 30-day rate and say the longer one cannot exist yet",
        "first means first in the order history this data holds: a customer who bought before the history begins looks new",
        "first_order_category is the category with the HIGHEST TOTAL net sales across the first order's lines (each category's lines summed, not its single largest line) — one category per customer, even when the first order held several",
        "the 30/60/90/180-day repeat rates are DIFFERENT cohorts: each counts only customers watched that long, so the longer windows hold fewer, older customers — a rate that falls from 30 to 90 days is a smaller, older cohort, never 'customers stop coming back' (a customer who repeated within 30 days also repeated within 90). Compare groups on ONE rate; for 'which group loses customers' use repeat_rate (lifetime) with its own base, and leave out groups under 30 customers",
        "no product here: a customer's FIRST-ORDER PRODUCT (repeat rate by first product) is a custom query over the order lines — from sales_line joined to order_facts on \"txn_id=order_id\" (is_first_order = 1), to dim_sku on sku_id (is_current = true; product_title) and to customer_facts on customer_id (orders_count); group by customer_id + product_title, then by product_title: customers, and repeat customers where orders_count >= 2. Never join customer_facts to dim_sku",
        legacyOr(
          "this universe records no discount codes or UTM on orders: first_order_has_discount_code, first_order_discount_code and first_order_utm_* are NULL for every customer — say the data does not record them, never read NULL as 'full price' or 'no source'",
          "first_order_has_discount_code is 1/0 from the order's Shopify discount codes (an automatic discount with no code is 0 — first_order_discount_inr > 0 is 'any discount'); first_order_utm_source is NULL when the order carried no UTM (a store usually starts recording UTM part-way through its history)",
        ),
        "customers only: anonymous orders (no customer id) are not here",
        "orders ≠ visit-days: v4_customer_day rows are customer-DAYS (two orders on one day are one row) — for 'customers with 3+ orders', lapsed buyers by order count and every order-count threshold use orders_count here, never a count of visit rows",
      ],
      sampleQuestions: [
        "Do customers whose first order used a discount code come back within 60 days more often than full-price customers?",
        "Which traffic source brings customers with the highest 30-day repeat rate?",
        "Which category is most often the first purchase of customers who became repeat buyers?",
      ],
      realSource: "data/v3/customer_facts.parquet",
      dateColumn: "first_purchase_date",
      dimensions: [
        "first_purchase_date", "first_order_store_id", "first_order_has_discount_code", "first_order_discount_code",
        "first_order_utm_source", "first_order_utm_medium", "first_order_category", "orders_count",
        "repeat_within_30d", "repeat_within_60d", "repeat_within_90d", "repeat_within_180d",
      ],
      columns: [
        { name: "customer_id", type: "string", meaning: "Identified customer (the key sales_line / order_facts / v4_customer_day carry)" },
        { name: "first_order_id", type: "string", meaning: "The customer's first order (order_facts.order_id / sales_line.txn_id)" },
        { name: "first_purchase_date", type: "date", meaning: "Day of the first order (= dim_customer.first_purchase_date)" },
        { name: "first_order_store_id", type: "string", meaning: "Store of the first order ('web' = online)" },
        { name: "first_order_net_sales_inr", type: "number", meaning: "Net sales of the first order, INR" },
        { name: "first_order_discount_inr", type: "number", meaning: "Discount on the first order, INR (any discount, code or not)" },
        { name: "first_order_has_discount_code", type: "number", meaning: "1 = the first order carried a discount code, 0 = it did not, NULL = the source records no codes" },
        { name: "first_order_discount_code", type: "string", meaning: "The first order's discount code (the first one when several), NULL when none or not recorded" },
        { name: "first_order_utm_source", type: "string", meaning: "UTM source of the first order, NULL when it carried none or none is recorded" },
        { name: "first_order_utm_medium", type: "string", meaning: "UTM medium of the first order" },
        { name: "first_order_category", type: "string", meaning: "ONE category per customer: the category with the HIGHEST TOTAL net sales across the first order's lines (each category's lines summed; ties: the category name, alphabetically) — when the first order held several categories, the others are not counted; say so when quoting it" },
        { name: "orders_count", type: "number", meaning: "ORDERS the customer placed in the whole history (2+ = a repeat buyer) — real orders, not visit-days (two orders on one day count 2)" },
        { name: "lifetime_net_sales_inr", type: "number", meaning: "Net sales over all the customer's orders, INR" },
        { name: "last_order_date", type: "date", meaning: "Day of the latest order" },
        { name: "second_order_gap_days", type: "number", meaning: "Days from the first order to the second; NULL for a one-order customer" },
        { name: "days_observed", type: "number", meaning: "Days from the first order to the data's last day — how long the customer has been watched" },
        { name: "repeat_within_30d", type: "number", meaning: "1 = a second order within 30 days of the first, 0 = none, NULL = fewer than 30 days observed (right-censored)" },
        { name: "repeat_within_60d", type: "number", meaning: "As repeat_within_30d, for 60 days" },
        { name: "repeat_within_90d", type: "number", meaning: "As repeat_within_30d, for 90 days" },
        { name: "repeat_within_180d", type: "number", meaning: "As repeat_within_30d, for 180 days" },
      ],
      metrics: [
        {
          name: "customer_count",
          displayName: "Customers",
          formulaDescription: "COUNT(DISTINCT customer_id) over customer_facts — group by a first-order fact; filter orders_count >= 2 for repeat buyers; a dateRange selects customers by first_purchase_date (acquired in the window)",
          unit: "customers",
          baselineRule: "Same window shifted back (offsetDays)",
          spec: { kind: "simple", table: "customer_facts", aggregation: "COUNT_DISTINCT", column: "customer_id" },
        },
        {
          name: "repeat_rate",
          displayName: "Repeat Rate, Lifetime (%)",
          formulaDescription: "COUNT(customers with orders_count >= 2) ÷ COUNT(customers) × 100 — of the customers (acquired in the window when a dateRange is given), the share who ever placed a second order in the synced history. The default repeat rate when no window is named; group by first_order_category / first_order_utm_source / first_order_discount_code / first_order_store_id. Recent customers have had less time to come back, so a group acquired mostly in the last weeks reads low — say so when groups differ in age",
          unit: "%",
          baselineRule: "The other first-order groups of the same history (e.g. one category vs the store-wide rate)",
          spec: {
            kind: "ratio",
            numerator: { kind: "simple", table: "customer_facts", aggregation: "COUNT_DISTINCT", column: "customer_id", filters: [{ column: "orders_count", op: "gte", value: 2 }] },
            denominator: { kind: "simple", table: "customer_facts", aggregation: "COUNT_DISTINCT", column: "customer_id" },
            scale: 100,
          },
        },
        {
          name: "repeat_rate_30d",
          displayName: "Repeat Rate within 30 Days (%)",
          formulaDescription: "SUM(repeat_within_30d) ÷ COUNT(repeat_within_30d) × 100 — of the customers observed for at least 30 days after their first order, the share who placed a second order within 30 days of it; right-censored customers (NULL) are left out of both sides. Group by first_order_has_discount_code / first_order_utm_source / first_order_category / first_order_store_id",
          unit: "%",
          baselineRule: "The other first-order groups of the same cohort (e.g. code vs full price)",
          spec: {
            kind: "ratio",
            numerator: { kind: "simple", table: "customer_facts", aggregation: "SUM", column: "repeat_within_30d" },
            denominator: { kind: "simple", table: "customer_facts", aggregation: "COUNT", column: "repeat_within_30d" },
            scale: 100,
          },
        },
        {
          name: "repeat_rate_60d",
          displayName: "Repeat Rate within 60 Days (%)",
          formulaDescription: "SUM(repeat_within_60d) ÷ COUNT(repeat_within_60d) × 100 — as repeat_rate_30d, over customers observed for at least 60 days",
          unit: "%",
          baselineRule: "The other first-order groups of the same cohort (e.g. code vs full price)",
          spec: {
            kind: "ratio",
            numerator: { kind: "simple", table: "customer_facts", aggregation: "SUM", column: "repeat_within_60d" },
            denominator: { kind: "simple", table: "customer_facts", aggregation: "COUNT", column: "repeat_within_60d" },
            scale: 100,
          },
        },
        {
          name: "repeat_rate_90d",
          displayName: "Repeat Rate within 90 Days (%)",
          formulaDescription: "SUM(repeat_within_90d) ÷ COUNT(repeat_within_90d) × 100 — as repeat_rate_30d, over customers observed for at least 90 days",
          unit: "%",
          baselineRule: "The other first-order groups of the same cohort (e.g. code vs full price)",
          spec: {
            kind: "ratio",
            numerator: { kind: "simple", table: "customer_facts", aggregation: "SUM", column: "repeat_within_90d" },
            denominator: { kind: "simple", table: "customer_facts", aggregation: "COUNT", column: "repeat_within_90d" },
            scale: 100,
          },
        },
        {
          name: "repeat_rate_180d",
          displayName: "Repeat Rate within 180 Days (%)",
          formulaDescription: "SUM(repeat_within_180d) ÷ COUNT(repeat_within_180d) × 100 — as repeat_rate_30d, over customers observed for at least 180 days",
          unit: "%",
          baselineRule: "The other first-order groups of the same cohort (e.g. code vs full price)",
          spec: {
            kind: "ratio",
            numerator: { kind: "simple", table: "customer_facts", aggregation: "SUM", column: "repeat_within_180d" },
            denominator: { kind: "simple", table: "customer_facts", aggregation: "COUNT", column: "repeat_within_180d" },
            scale: 100,
          },
        },
        {
          name: "median_days_to_second_order",
          displayName: "Median Days to Second Order",
          formulaDescription: "MEDIAN(second_order_gap_days) over customers with a second order. Its base is the REPEAT customers in each group (customer_count filtered second_order_gap_days is_not_null), not all customers — quote that count beside each median, and caveat a median over fewer than 30 repeat customers as a small base",
          unit: "days",
          baselineRule: "Same window shifted back (offsetDays)",
          spec: { kind: "simple", table: "customer_facts", aggregation: "MEDIAN", column: "second_order_gap_days" },
        },
      ],
    },

    order_facts: {
      name: "order_facts",
      layer: "intermediate",
      derivedFrom: ["sales_line", "fact_order_line"],
      refresh: "daily",
      description:
        "One row per order (a bill — sales_line's txn_id): store, day, net sales, units, lines, and the customer's ORDER SEQUENCE (order_seq, is_first_order), the order's discount code and UTM source/medium.",
      grain: "one row per order (order_id = sales_line.txn_id)",
      useWhen:
        "Order-level questions that need where the order sits in the customer's history or what the order carried: first orders vs repeat orders (is_first_order / order_seq — AOV of first orders, revenue from 2nd+ orders), orders with a discount code, orders by UTM source, AOV by any of those (avg_order_value). " +
        "For plain order counts and AOV over time v4_trading_day / sales_line are cheaper; for a customer-level fact on an order join customer_facts on customer_id.",
      gotchas: [
        "order_seq and is_first_order are NULL on anonymous orders (no customer id) — they are nobody's nth order",
        legacyOr(
          "this universe records no discount codes or UTM on orders: order_has_discount_code, discount_code, utm_source and utm_medium are NULL on every order — say so, never read NULL as 'no code' or 'no source'",
          "order_has_discount_code is 1/0 from the order's Shopify discount codes (NULL only when the source records no codes); utm_source is NULL when the order carried no UTM",
        ),
        "a SQL view rebuilt from sales_line on every call: fine for any window, but prefer v4_trading_day for long plain trends",
      ],
      sampleQuestions: ["What is the average value of first orders vs repeat orders in the last 90 days?", "What share of last month's orders used a discount code?"],
      realSource: "order_facts",
      dateColumn: "order_date",
      dimensions: [
        "order_date", "store_id", "customer_id", "order_seq", "is_first_order",
        "order_has_discount_code", "discount_code", "utm_source", "utm_medium",
      ],
      columns: [
        { name: "order_id", type: "string", meaning: "Order / bill id (= sales_line.txn_id; for a Shopify brand the Shopify order id)" },
        { name: "customer_id", type: "string", meaning: "Identified customer, NULL for an anonymous order" },
        { name: "order_date", type: "date", meaning: "Day of the order" },
        { name: "store_id", type: "string", meaning: "Store ('web' = online)" },
        { name: "order_ts", type: "date", meaning: "Order timestamp (the source's order time, else day + hour) — what order_seq is ranked by" },
        { name: "net_sales_inr", type: "number", meaning: "Net sales of the order (sum of its lines), INR" },
        { name: "gross_sales_inr", type: "number", meaning: "Gross sales of the order, INR" },
        { name: "discount_inr", type: "number", meaning: "Discount on the order, INR (code or not)" },
        { name: "units", type: "number", meaning: "Units on the order" },
        { name: "lines", type: "number", meaning: "Lines (SKUs) on the order" },
        { name: "order_seq", type: "number", meaning: "The customer's nth order (1 = first), NULL when anonymous" },
        { name: "is_first_order", type: "number", meaning: "1 = the customer's first order, 0 = a repeat order, NULL when anonymous" },
        { name: "order_has_discount_code", type: "number", meaning: "1 = the order carried a discount code, 0 = none, NULL = not recorded" },
        { name: "discount_code", type: "string", meaning: "The order's discount code (the first when several)" },
        { name: "utm_source", type: "string", meaning: "UTM source the order carried" },
        { name: "utm_medium", type: "string", meaning: "UTM medium the order carried" },
        { name: "txn_id", type: "string", meaning: "= order_id under sales_line's name for it — the key sales_line joins on (sales_line_to_order_facts)" },
      ],
      metrics: [
        {
          name: "order_count",
          displayName: "Orders",
          formulaDescription: "COUNT(DISTINCT order_id) over order_facts — split by is_first_order / order_has_discount_code / utm_source",
          unit: "orders",
          baselineRule: "Same window shifted back (offsetDays)",
          spec: { kind: "simple", table: "order_facts", aggregation: "COUNT_DISTINCT", column: "order_id" },
        },
        {
          name: "avg_order_value",
          displayName: "Average Order Value (₹)",
          formulaDescription: "AVG(net_sales_inr) over order_facts (each row is one order) — split by is_first_order, order_has_discount_code or utm_source",
          unit: "₹",
          baselineRule: "Same window shifted back (offsetDays)",
          spec: { kind: "simple", table: "order_facts", aggregation: "AVG", column: "net_sales_inr" },
        },
        {
          name: "discount_code_order_share",
          displayName: "Orders with a Discount Code (%)",
          formulaDescription: "SUM(order_has_discount_code) ÷ COUNT(order_has_discount_code) × 100 — over the orders whose codes are recorded",
          unit: "%",
          baselineRule: "Same window shifted back (offsetDays)",
          spec: {
            kind: "ratio",
            numerator: { kind: "simple", table: "order_facts", aggregation: "SUM", column: "order_has_discount_code" },
            denominator: { kind: "simple", table: "order_facts", aggregation: "COUNT", column: "order_has_discount_code" },
            scale: 100,
          },
        },
      ],
    },

    product_facts: {
      name: "product_facts",
      layer: "dimension",
      derivedFrom: ["dim_sku", "sales_line"],
      refresh: "daily",
      description:
        "One row per PRODUCT (product_id; a SKU is a variant): its name, image and category, its LAUNCH (its title's first sale in the data we have; the listing date is not used) and what it sold in its first 30 days on sale, plus units and net sales to date.",
      grain: "one row per product that has sold (product_id); product_launch_date is the date axis",
      useWhen:
        "Launch questions: products launched in a window (a dateRange filters product_launch_date), which launches sold fastest in their first 30 days (launch_units_30d / launch_net_sales_30d grouped by product_title), the typical launch (typical_launch_units_30d = the MEDIAN over products), launches by category. " +
        "For a product's sales in a calendar window use sales_line / sales_sku_day joined to products and grouped by product_title. " +
        "PORTFOLIO decisions read this table too: which categories / price bands to buy more of or stop buying (launch_hit_rate and launch_dud_rate grouped by category or price_band, with launches_scored for the base), " +
        "the early read on new products (launch_units_14d / typical_launch_units_14d grouped by product_title), " +
        "and products that have stopped moving (dormant_products grouped by product_title, category). A keep-or-cut / buy-or-stop question names BOTH sides, each with its measure.",
      gotchas: [
        "launch_outcome is RELATIVE TO THE BRAND: hit = one of the head launches that together made half of all scored launches' first-30-day units (launch_hit_threshold_units is the cut), dud = at or below the 25th percentile (launch_dud_threshold_units). Only launches with a full 30 days that are not history-start are scored (launch_outcome NULL otherwise). Quote the cut in units when you use hit or dud",
        "rank categories / price bands for buying by launch_hit_rate and launch_dud_rate with launches_scored as the base — never by products_launched (a count of launches is how much was tried, not how well it sold) and never by an average of units per launch (a few hits dominate it). Leave out groups with fewer than about 10 scored launches or say they are thin",
        "dormant (is_dormant = 1) = listed on the storefront (product_status active or unknown), on sale 90+ days and 0 units in the last 90 days, as of the data's last day — sales only, no stock counts, so it answers 'what has stopped moving' even when stock counts are unreliable. Draft / unlisted / archived products (product_status) are not on sale and are never dormant: do not call them 'let go' candidates from sales alone. dormant_products ignores dateRange (as-of the last day)",
        "price_band = the brand's own price quartiles of its products' median list price (the label carries the rupee cut points)",
        "these are the store's synced sales channels only: when the business context says sales also happen elsewhere (offline stores on another POS, marketplaces), say the reading is for these channels' demand only",
        "launch = the day the product's TITLE first sold in the data we have — never the listing date and never a date before the data begins; a product that has never sold has no launch and is not a row — a product re-listed under an existing title (a new product id) is not a launch: it shares the title's launch date (the earliest first sale across its product ids) and first-30-day window; products already selling when the history begins have launch_is_history_start = true (their real launch is earlier) — leave them out of launch comparisons",
        "product_units_first_30d / product_net_sales_first_30d are NULL while a product is younger than 30 days (right-censored) — compare young launches per day (product_units_to_date ÷ days_on_sale) and say they are young",
        "rank and name launches by product_title — the first-30-day sums are then each title's own; grouped by product_id, a row is one listing's share of its title's window",
      ],
      sampleQuestions: [
        "For products launched in the last 6 months, which sold fastest in their first 30 days compared with our typical launch?",
        "Which categories should I buy more of and which should I stop buying, judged by how their launches sold?",
        "Which products should I let go of and which should I double down on?",
        "Which products have stopped selling or are not moving?",
        "Which new products look like winners or duds from their first two weeks?",
      ],
      realSource: "data/v3/product_facts.parquet",
      dateColumn: "product_launch_date",
      dimensions: ["product_id", "product_title", "category", "product_launch_date", "launch_is_history_start", "launch_outcome", "price_band", "product_status"],
      columns: [
        { name: "product_id", type: "string", meaning: "Product id (products.product_id)" },
        { name: "product_title", type: "string", meaning: "Product name — what an answer calls it" },
        { name: "product_image", type: "string", meaning: "Product image URL, NULL when none is known" },
        { name: "category", type: "string", meaning: "Product category" },
        { name: "product_launch_date", type: "date", meaning: "The first sale of the product's title in the data we have (the earliest first sale across every product id carrying the title); the listing date is not used, and a product that has never sold has no row", readAs: "a product's launch date is the day its title first sold in the data we have, not the day it was listed (a re-listed title keeps that first sale's date); products that have never sold are not included" },
        { name: "launch_is_history_start", type: "boolean", meaning: "true = the first sale is the history's first day (launched before the data begins)" },
        { name: "days_on_sale", type: "number", meaning: "Days from launch to the data's last day, inclusive" },
        { name: "product_units_first_30d", type: "number", meaning: "Units sold in the launch day + 29 days; NULL when younger than 30 days" },
        { name: "product_net_sales_first_30d", type: "number", meaning: "Net sales in the launch day + 29 days, INR; NULL when younger than 30 days" },
        { name: "product_units_to_date", type: "number", meaning: "Units sold since launch" },
        { name: "product_net_sales_to_date", type: "number", meaning: "Net sales since launch, INR" },
        { name: "skus_sold", type: "number", meaning: "How many of the product's SKUs (variants) have sold" },
        { name: "product_units_first_14d", type: "number", meaning: "Units sold in the launch day + 13 days (the early read); NULL when younger than 14 days" },
        { name: "product_net_sales_first_14d", type: "number", meaning: "Net sales in the launch day + 13 days, INR; NULL when younger than 14 days" },
        { name: "launch_outcome", type: "enum", meaning: "'hit' / 'middle' / 'dud' for a scored launch (full 30 days, not history-start), brand-relative; NULL when not scored" },
        { name: "is_launch_hit", type: "number", meaning: "1 when launch_outcome = 'hit', 0 for another scored launch, NULL when not scored" },
        { name: "is_launch_dud", type: "number", meaning: "1 when launch_outcome = 'dud', 0 for another scored launch, NULL when not scored" },
        { name: "launch_hit_threshold_units", type: "number", meaning: "The brand's hit cut in first-30-day units (same on every row)" },
        { name: "launch_dud_threshold_units", type: "number", meaning: "The brand's dud cut in first-30-day units (same on every row)" },
        { name: "list_price", type: "number", meaning: "Median current list price of the product's SKUs, INR" },
        { name: "price_band", type: "enum", meaning: "The brand's price quartile of list_price, labelled with its rupee range; NULL without a price" },
        { name: "product_status", type: "enum", meaning: "Listing status: active when any current SKU is active, else draft / unlisted / archived / deleted; NULL = unknown (read as listed)" },
        { name: "units_last_90d", type: "number", meaning: "Units sold in the 90 days to the data's last day" },
        { name: "days_since_last_sale", type: "number", meaning: "Days from the product's last sale to the data's last day" },
        { name: "is_dormant", type: "number", meaning: "1 = listed, on sale 90+ days and 0 units in the last 90 days (as of the last day); else 0" },
      ],
      metrics: [
        {
          name: "products_launched",
          displayName: "Products Launched",
          formulaDescription: "COUNT(DISTINCT product_id) by product_launch_date (its title's first sale in the data we have; never-sold products are not counted) in the window",
          unit: "products",
          baselineRule: "Same window shifted back (offsetDays)",
          spec: { kind: "simple", table: "product_facts", aggregation: "COUNT_DISTINCT", column: "product_id" },
        },
        {
          name: "launch_units_30d",
          displayName: "Units in First 30 Days",
          formulaDescription: "SUM(product_units_first_30d) — group by product_title (or product_id) for each launch's first-30-day units; products younger than 30 days are NULL and drop out",
          unit: "units",
          baselineRule: "vs typical_launch_units_30d (the median launch of the same window)",
          spec: { kind: "simple", table: "product_facts", aggregation: "SUM", column: "product_units_first_30d" },
        },
        {
          name: "typical_launch_units_30d",
          displayName: "Typical Launch: Units in First 30 Days",
          formulaDescription: "MEDIAN(product_units_first_30d) over the products launched in the window that have a full 30 days — the typical launch",
          unit: "units",
          baselineRule: "n/a — this IS the baseline for launch_units_30d (the typical launch)",
          role: "reference",
          spec: { kind: "simple", table: "product_facts", aggregation: "MEDIAN", column: "product_units_first_30d" },
        },
        {
          name: "launch_net_sales_30d",
          displayName: "Net Sales in First 30 Days (₹)",
          formulaDescription: "SUM(product_net_sales_first_30d) — group by product_title for each launch",
          unit: "₹",
          baselineRule: "vs typical_launch_net_sales_30d",
          spec: { kind: "simple", table: "product_facts", aggregation: "SUM", column: "product_net_sales_first_30d" },
        },
        {
          name: "typical_launch_net_sales_30d",
          displayName: "Typical Launch: Net Sales in First 30 Days (₹)",
          formulaDescription: "MEDIAN(product_net_sales_first_30d) over the products launched in the window with a full 30 days",
          unit: "₹",
          baselineRule: "n/a — this IS the baseline for launch_net_sales_30d (the typical launch)",
          role: "reference",
          spec: { kind: "simple", table: "product_facts", aggregation: "MEDIAN", column: "product_net_sales_first_30d" },
        },
        {
          name: "launches_scored",
          displayName: "Launches Scored",
          formulaDescription: "COUNT(is_launch_hit) — launches with a full first 30 days that are not history-start; the base of launch_hit_rate / launch_dud_rate",
          unit: "products",
          baselineRule: "Same window shifted back (offsetDays)",
          spec: { kind: "simple", table: "product_facts", aggregation: "COUNT", column: "is_launch_hit" },
        },
        {
          name: "launch_hit_rate",
          displayName: "Launch Hit Rate (%)",
          formulaDescription: "SUM(is_launch_hit) / COUNT(is_launch_hit) × 100 — share of scored launches that were hits (brand-relative: the head launches carrying half of launch units). Group by category or price_band to choose what to buy more of",
          unit: "%",
          baselineRule: "vs the brand's overall launch_hit_rate (ungrouped)",
          spec: {
            kind: "ratio",
            numerator: { kind: "simple", table: "product_facts", aggregation: "SUM", column: "is_launch_hit" },
            denominator: { kind: "simple", table: "product_facts", aggregation: "COUNT", column: "is_launch_hit" },
            scale: 100,
          },
        },
        {
          name: "launch_dud_rate",
          displayName: "Launch Dud Rate (%)",
          formulaDescription: "SUM(is_launch_dud) / COUNT(is_launch_dud) × 100 — share of scored launches that were duds (at or below the brand's 25th percentile of first-30-day units). Group by category or price_band to choose what to stop buying",
          unit: "%",
          baselineRule: "vs the brand's overall launch_dud_rate (ungrouped)",
          spec: {
            kind: "ratio",
            numerator: { kind: "simple", table: "product_facts", aggregation: "SUM", column: "is_launch_dud" },
            denominator: { kind: "simple", table: "product_facts", aggregation: "COUNT", column: "is_launch_dud" },
            scale: 100,
          },
        },
        {
          name: "launch_units_14d",
          displayName: "Units in First 14 Days",
          formulaDescription: "SUM(product_units_first_14d) — group by product_title for each launch's early read; launches younger than 14 days are NULL and drop out",
          unit: "units",
          baselineRule: "vs typical_launch_units_14d (the median launch of the same window)",
          spec: { kind: "simple", table: "product_facts", aggregation: "SUM", column: "product_units_first_14d" },
        },
        {
          name: "typical_launch_units_14d",
          displayName: "Typical Launch: Units in First 14 Days",
          formulaDescription: "MEDIAN(product_units_first_14d) over the products launched in the window that have a full 14 days",
          unit: "units",
          baselineRule: "n/a — this IS the baseline for launch_units_14d (the typical launch)",
          role: "reference",
          spec: { kind: "simple", table: "product_facts", aggregation: "MEDIAN", column: "product_units_first_14d" },
        },
        {
          name: "dormant_products",
          displayName: "Dormant Products",
          formulaDescription: "SUM(is_dormant) — listed products on sale 90+ days with 0 units in the last 90 days, as of the data's last day (sales only, no stock counts). Group by product_title to name them, by category to size them",
          unit: "products",
          baselineRule: "n/a — a point-in-time count as of the last day",
          spec: { kind: "simple", table: "product_facts", aggregation: "SUM", column: "is_dormant" },
        },
      ],
    },


    stores: {
      name: "stores",
      layer: "dimension",
      refresh: "on-change",
      description: "Store master — one row per physical location.",
      grain: "one row per store",
      useWhen:
        "Store metadata: sqft, staff count, zone, flat planning baseline. Not a CSV — served from the data service's store config. Use as the denominator/join side for per-store ratios (e.g. sales per sqft). CAUTION: baseline_daily_sales here is the FLAT all-days planning number — above/below-baseline performance claims must use orders.baseline (weekday-matched) instead, and any shown baseline figure must be labeled with which definition it is. Knows: physical attributes, zone, flat baselines. Does NOT know: sales (join to sales_daily), customers, demographics.",
      realSource: null,
      // The store master IS a real v3 table (dim_store, SCD2 with is_current);
      // only the store_attr executor path reads the config copy. Declaring it
      // here is what lets a fact table one-hop to zone/sqft/staff_count — see
      // joinSource on TableDef. "store_name" added 17-Sep (fix/sales-line-
      // join-path merge): dim_store.parquet's real column IS "store_name"
      // (verified directly against the file — this table's own `columns`
      // below misleadingly calls it "name", the config copy's own field
      // name, a pre-existing inconsistency not touched here); without it,
      // findJoinPath's now-dimension-only fallback had nowhere left to send
      // a store_name value-discovery lookup (v4_trading_day/sales_line only
      // carry store_id), so disc-01 (Koramangla -> Koramangala) silently
      // stopped resolving after the join-path hardening. Value-discovery-only
      // impact — a real fact-table join still only ever needs zone/sqft/
      // staff_count/open_date, never a name for aggregation.
      joinSource: { table: "dim_store", columns: ["zone", "sqft", "staff_count", "open_date", "store_name"] },
      dateColumn: null,
      dimensions: ["store_id", "store_name", "zone"],
      columns: [
        { name: "store_id", type: "string", meaning: "Unique store identifier (s1–s11)" },
        { name: "name", type: "string", meaning: legacyOr("Store display name (e.g. Koramangala, Jayanagar)", "Store display name") },
        { name: "location", type: "string", meaning: "Full address / locality descriptor" },
        { name: "zone", type: "enum", meaning: "Broad zone grouping for reporting", enumValues: ["North","South","East","West"] },
        { name: "open_date", type: "date", meaning: "Date the store opened (YYYY-MM-DD)" },
        { name: "sqft", type: "number", meaning: "Store floor area in square feet" },
        { name: "staff_count", type: "number", meaning: "Number of staff rostered at the store" },
        { name: "baseline_daily_sales", type: "number", meaning: "Expected daily sales in INR, used for pacing targets" },
      ],
      metrics: [
        {
          name: "sales_per_sqft",
          displayName: "Sales per Sq Ft (₹)",
          formulaDescription: "SUM(net_sales_inr) over v4_trading_day store-grain rows ÷ sqft — scope with a store_id filter (the only store key both sides carry) or group by store_id",
          unit: "₹/sqft",
          baselineRule: "Store's own 4-week trailing median",
          spec: {
            kind: "ratio",
            numerator: {
              kind: "simple",
              table: "agg_trading_day",
              aggregation: "SUM",
              column: "net_sales_inr",
              filters: [{ column: "grain_level", op: "eq", value: "store" }],
            },
            denominator: { kind: "store_attr", attr: "sqft" },
          },
        },
      ],
    },

    // ── v4 · campaigns (8-Sep: moved off the legacy campaigns.csv) ───────────
    // Two v3 tables back this entity, one rule between them:
    //   agg_campaign  — one row per campaign: targeted/treated/holdout counts,
    //                   delivered/opened, conversions per arm, and the
    //                   holdout-differenced headline numbers (lift_pp,
    //                   incremental_revenue_inr, iroi) built offline by
    //                   scripts/gen_aggregates.py from comms_send × the
    //                   identified-customer visits in the 30 days after send.
    //   campaign_send — one row per RECIPIENT (v3.py derived table): arm,
    //                   channel, delivered/opened/clicked, converted (0/1) and
    //                   revenue_30d_inr, from the SAME 30-day rule at runtime.
    //                   Every rate below is a ratio over this table so it
    //                   re-cuts by campaign / channel / offer_type / window
    //                   with no per-metric code.
    // data-service tests/test_campaigns_v3.py asserts agg_campaign ==
    // campaign_send's per-campaign aggregates, so the two can't drift apart.
    campaigns: {
      name: "campaigns",
      layer: "aggregate",
      derivedFrom: ["comms_send", "fact_customer_visit", "dim_campaign"],
      refresh: "daily",
      description: "Campaigns (v4) — WhatsApp/SMS sends with a 10% holdout; one header row per campaign plus a per-recipient send fact.",
      grain: "one row per campaign (agg_campaign); one row per recipient on campaign_send",
      useWhen:
        "Campaign performance with real holdout math on the v3 universe: lift, incremental revenue, iROI, cost per incremental rupee (per campaign, from agg_campaign) and the funnel/arm rates — delivery, open, treated vs holdout purchase rate and avg basket, revenue per 1000 sent (ratios over campaign_send, so they can be filtered to one campaign, channel, offer_type or send window). 12 campaigns, Mar-2025 → Jun-2026, ids cmp01…cmp12. Conversion = an identified-customer purchase within 30 days of sent_date. Knows: who was messaged, arm, channel, offer type, delivered/opened/clicked, 30-day revenue per recipient, cost. Does NOT know: match rate (every recipient is an identified customer by construction — campaign_match_rate is not computable), creative content, or which SKUs a converted recipient bought.",
      realSource: "data/v3/agg_campaign.parquet",
      dateColumn: "sent_date",
      dimensions: ["campaign_id", "campaign_name", "channel", "offer_type", "sent_date"],
      columns: [
        { name: "campaign_id", type: "string", meaning: "Unique campaign identifier (cmp01…cmp12)" },
        { name: "campaign_name", type: "string", meaning: "Campaign display name" },
        { name: "sent_date", type: "date", meaning: "Date the campaign was sent (YYYY-MM-DD)" },
        { name: "channel", type: "enum", meaning: "Delivery channel", enumValues: ["whatsapp", "sms+whatsapp"] },
        { name: "offer_type", type: "enum", meaning: "The offer mechanic", enumValues: ["flat_discount", "bundle", "early_access", "free_gift"] },
        { name: "targeted", type: "number", meaning: "Recipients in the send, treated + holdout (agg_campaign)" },
        { name: "treated", type: "number", meaning: "Recipients who were actually messaged (agg_campaign)" },
        { name: "holdout", type: "number", meaning: "Recipients held out as the control group, ~10% (agg_campaign)" },
        { name: "delivered", type: "number", meaning: "Messages that reached the recipient (agg_campaign count; 0/1 per row on campaign_send)" },
        { name: "opened", type: "number", meaning: "Delivered messages that were opened (agg_campaign count; 0/1 per row on campaign_send)" },
        { name: "treated_conv", type: "number", meaning: "Treated recipients who bought within 30 days of send (agg_campaign)" },
        { name: "holdout_conv", type: "number", meaning: "Holdout recipients who bought within 30 days of send (agg_campaign)" },
        { name: "lift_pp", type: "number", meaning: "treated purchase rate − holdout purchase rate, percentage points (agg_campaign)" },
        { name: "incremental_revenue_inr", type: "number", meaning: "(treated revenue per head − holdout revenue per head) × treated count, INR — can be negative (agg_campaign)" },
        { name: "cost_inr", type: "number", meaning: "Campaign cost, INR (agg_campaign / dim_campaign)" },
        { name: "iroi", type: "number", meaning: "incremental_revenue_inr ÷ cost_inr (agg_campaign)" },
        { name: "arm", type: "enum", meaning: "campaign_send only — which group the recipient was in", enumValues: ["treated", "holdout"] },
        { name: "converted", type: "number", meaning: "campaign_send only — 1 if the recipient bought within 30 days of send" },
        { name: "revenue_30d_inr", type: "number", meaning: "campaign_send only — the recipient's identified spend in the 30 days after send, INR" },
      ],
      metrics: [
        {
          name: "incremental_revenue",
          displayName: "Incremental Revenue (₹)",
          formulaDescription: "SUM(incremental_revenue_inr) from agg_campaign — per campaign: (treated 30-day revenue per head − holdout 30-day revenue per head) × treated count",
          unit: "₹",
          baselineRule: "Holdout group — the counterfactual; negative means the holdout out-spent the treated group",
          spec: { kind: "simple", table: "agg_campaign", aggregation: "SUM", column: "incremental_revenue_inr" },
          // Campaign-funnel L1: the definition's own components plus the
          // delivery funnel upstream of them.
          drivers: [
            {
              table: "campaigns",
              metric: "treated_purchase_rate",
              kind: "component",
              direction: "same",
              relationship: "the definition's treated side — fewer treated customers buying means less incremental revenue",
            },
            {
              table: "campaigns",
              metric: "holdout_purchase_rate",
              kind: "component",
              direction: "inverse",
              relationship: "the definition's counterfactual side — a HIGH holdout rate means customers were buying anyway, shrinking the campaign's true lift",
            },
            {
              table: "campaigns",
              metric: "delivery_rate",
              kind: "influence",
              direction: "same",
              relationship: "messages that never arrive can't lift anything — a delivery drop (stale number lists) caps the whole funnel",
            },
            {
              table: "campaigns",
              metric: "open_rate",
              kind: "influence",
              direction: "same",
              relationship: "delivered but unread is still unseen — open rate is the attention gate between delivery and purchase",
            },
          ],
        },
        {
          name: "roi",
          displayName: "Campaign ROI (×)",
          formulaDescription: "SUM(incremental_revenue_inr) / SUM(cost_inr) from agg_campaign — pooled over the campaigns in scope (one campaign: its own iroi)",
          unit: "×",
          baselineRule: `Breakeven = ${T.campaign_roi_breakeven.value.toFixed(1)}×; target >${T.campaign_roi_whatsapp_target.value}× for WhatsApp sends`,
          spec: {
            kind: "ratio",
            numerator: { kind: "simple", table: "agg_campaign", aggregation: "SUM", column: "incremental_revenue_inr" },
            denominator: { kind: "simple", table: "agg_campaign", aggregation: "SUM", column: "cost_inr" },
          },
        },
        {
          name: "incremental_lift_pp",
          displayName: "Incremental Lift (pp)",
          formulaDescription: "AVG(lift_pp) from agg_campaign — per campaign: treated 30-day purchase rate − holdout 30-day purchase rate, in percentage points",
          unit: "pp",
          baselineRule: `0 pp = no lift; meaningful lift typically >${T.campaign_lift_meaningful_pp.value} pp for this audience`,
          spec: { kind: "simple", table: "agg_campaign", aggregation: "AVG", column: "lift_pp" },
        },
        {
          name: "campaign_match_rate",
          displayName: "Campaign Match Rate (%)",
          formulaDescription: "recipients matched to a billing identity ÷ recipients × 100 — an identity-resolution quality gauge",
          unit: "%",
          baselineRule: `Indian retail match rates run ${T.campaign_match_rate_band.value}–${T.campaign_match_rate_band.value_high}%; when a source carries it, always report alongside incremental_revenue`,
          spec: {
            kind: "not_computable",
            reason:
              "comms_send is keyed on identified customers — every recipient is matched by construction, so there is no unmatched-recipient count to measure (reporting 100% would be a fabrication)",
            unblockedBy: "a comms export that includes recipients who could not be linked to a customer identity",
          },
        },
        {
          name: "treated_purchase_rate",
          displayName: "Treated Group Purchase Rate (%)",
          formulaDescription: "SUM(converted) / COUNT(recipients) over campaign_send rows with arm = treated — share of messaged recipients who bought within 30 days of send",
          unit: "%",
          baselineRule: "Compare against holdout_purchase_rate for the same campaign, never in isolation",
          spec: {
            kind: "ratio",
            numerator: { kind: "simple", table: "campaign_send", aggregation: "SUM", column: "converted", filters: [{ column: "arm", op: "eq", value: "treated" }] },
            denominator: { kind: "simple", table: "campaign_send", aggregation: "COUNT", column: "customer_id", filters: [{ column: "arm", op: "eq", value: "treated" }] },
          },
        },
        {
          name: "holdout_purchase_rate",
          displayName: "Holdout Group Purchase Rate (%)",
          formulaDescription: "SUM(converted) / COUNT(recipients) over campaign_send rows with arm = holdout — share of held-out recipients who bought within 30 days of send anyway",
          unit: "%",
          baselineRule: "The counterfactual — what treated would have done without the campaign",
          spec: {
            kind: "ratio",
            numerator: { kind: "simple", table: "campaign_send", aggregation: "SUM", column: "converted", filters: [{ column: "arm", op: "eq", value: "holdout" }] },
            denominator: { kind: "simple", table: "campaign_send", aggregation: "COUNT", column: "customer_id", filters: [{ column: "arm", op: "eq", value: "holdout" }] },
          },
        },
        {
          name: "treated_avg_basket",
          displayName: "Treated Group Avg Basket (₹)",
          formulaDescription: "SUM(revenue_30d_inr) / SUM(converted) over campaign_send rows with arm = treated — 30-day spend per converting treated recipient",
          unit: "₹",
          baselineRule: "Compare against holdout_avg_basket for basket-size lift, separate from purchase-rate lift",
          spec: {
            kind: "ratio",
            numerator: { kind: "simple", table: "campaign_send", aggregation: "SUM", column: "revenue_30d_inr", filters: [{ column: "arm", op: "eq", value: "treated" }] },
            denominator: { kind: "simple", table: "campaign_send", aggregation: "SUM", column: "converted", filters: [{ column: "arm", op: "eq", value: "treated" }] },
          },
        },
        {
          name: "holdout_avg_basket",
          displayName: "Holdout Group Avg Basket (₹)",
          formulaDescription: "SUM(revenue_30d_inr) / SUM(converted) over campaign_send rows with arm = holdout — 30-day spend per converting holdout recipient",
          unit: "₹",
          baselineRule: "The counterfactual basket size",
          spec: {
            kind: "ratio",
            numerator: { kind: "simple", table: "campaign_send", aggregation: "SUM", column: "revenue_30d_inr", filters: [{ column: "arm", op: "eq", value: "holdout" }] },
            denominator: { kind: "simple", table: "campaign_send", aggregation: "SUM", column: "converted", filters: [{ column: "arm", op: "eq", value: "holdout" }] },
          },
        },
        {
          name: "delivery_rate",
          displayName: "Delivery Rate (%)",
          formulaDescription: "SUM(delivered) / COUNT(recipients) over campaign_send — pooled across the recipients in scope, both arms",
          unit: "%",
          baselineRule: `WhatsApp/SMS typically ${T.campaign_delivery_rate_band.value}-${T.campaign_delivery_rate_band.value_high}%; a lower rate signals a stale or invalid number list`,
          spec: {
            kind: "ratio",
            numerator: { kind: "simple", table: "campaign_send", aggregation: "SUM", column: "delivered" },
            denominator: { kind: "simple", table: "campaign_send", aggregation: "COUNT", column: "customer_id" },
          },
        },
        {
          name: "open_rate",
          displayName: "Open Rate (%)",
          formulaDescription: "SUM(opened) / SUM(delivered) over campaign_send — pooled across the recipients in scope",
          unit: "%",
          baselineRule: `Indian WhatsApp campaigns typically ${T.campaign_open_rate_band.value}-${T.campaign_open_rate_band.value_high}%`,
          spec: {
            kind: "ratio",
            numerator: { kind: "simple", table: "campaign_send", aggregation: "SUM", column: "opened" },
            denominator: { kind: "simple", table: "campaign_send", aggregation: "SUM", column: "delivered" },
          },
        },
        {
          name: "revenue_per_1000_sent",
          displayName: "Revenue per 1000 Sent (₹)",
          formulaDescription: "SUM(revenue_30d_inr, arm = treated) / COUNT(recipients, both arms) × 1000 over campaign_send — treated 30-day revenue per thousand recipients targeted",
          unit: "₹",
          baselineRule: "Efficiency metric — compare across campaigns of different sizes",
          spec: {
            kind: "ratio",
            numerator: { kind: "simple", table: "campaign_send", aggregation: "SUM", column: "revenue_30d_inr", filters: [{ column: "arm", op: "eq", value: "treated" }] },
            denominator: { kind: "simple", table: "campaign_send", aggregation: "COUNT", column: "customer_id" },
            scale: 1000,
          },
        },
        {
          name: "cost_per_incremental_rupee",
          displayName: "Cost per Incremental ₹ (×)",
          formulaDescription: "SUM(cost_inr) / SUM(incremental_revenue_inr) from agg_campaign — the inverse of roi; negative when the campaign lost incremental revenue",
          unit: "₹",
          baselineRule: `Below ${T.campaign_roi_breakeven.value.toFixed(1)} means the campaign is profitable on incremental revenue alone`,
          spec: {
            kind: "ratio",
            numerator: { kind: "simple", table: "agg_campaign", aggregation: "SUM", column: "cost_inr" },
            denominator: { kind: "simple", table: "agg_campaign", aggregation: "SUM", column: "incremental_revenue_inr" },
          },
        },
      ],
    },

    // ── Meta Ads (sample, 28-Sep-2026) ──────────────────────────────────────
    // agg_meta_ad_day is a SQL view (data-service v3.SQL_VIEWS): Meta's own daily
    // record per ad (fact_meta_ad_day) beside the REAL orders it brought, joined
    // through bridge_order_meta_ad (utm_content = ad_id) to fact_order_line.
    // Attributed sales exist nowhere else, so ROAS on joined orders cannot
    // disagree with the order ledger. Generator: scripts/gen_meta_ads.py.
    meta_ads: {
      name: "meta_ads",
      layer: "aggregate",
      derivedFrom: ["fact_meta_ad_day", "bridge_order_meta_ad", "fact_order_line", "dim_meta_ad"],
      refresh: "daily",
      description: "Meta Ads (Facebook/Instagram) — spend and Meta's own results per ad per day, beside the web orders each ad actually brought (joined by utm_content).",
      grain: "one row per ad per day",
      useWhen:
        "Ad spend, return on ad spend, cost per order and 'where is ad money burning' for the web store's Meta account: 3 campaigns (prospecting, retargeting, Advantage+), 7 adsets, 14 ads, 11-Apr-2026 → 8-Aug-2026 (the Pixel window). ROAS here is attributed net sales on JOINED orders ÷ spend — the honest number; meta_reported_roas is Meta's own claim, which over-counts. Knows: spend, impressions, link clicks, Meta's purchase count/value, joined orders, their net sales and gross margin, by campaign/adset/ad/day and the category an ad promotes. Does NOT know: audiences, creative content, placements, hourly delivery, or which products a joined order contained (join fact_order_line for that).",
      realSource: "agg_meta_ad_day",
      dateColumn: "date",
      dimensions: ["date", "campaign_name", "campaign_type", "adset_name", "ad_name", "promoted_category"],
      gotchas: [
        "Attribution is last click with a utm_content: an order is credited to one ad on its purchase day. Orders from instagram sessions only; other channels carry no ad",
        legacyOr(
          "meta_purchases / meta_purchase_value_inr are Meta's OWN count (it counts view-through and modelled conversions; the data does not record Meta's attribution window) and run ~40% above joined orders — never use them for ROAS unless the question asks what Meta reports",
          "meta_purchases / meta_purchase_value_inr are Meta's OWN count (it counts view-through and modelled conversions) and usually run above joined orders — never use them for ROAS unless the question asks what Meta reports",
        ),
        "Spend is per spending day; a day an ad spent but sold nothing has attributed_* = 0, not missing",
      ],
      sampleQuestions: [
        "Which adsets are below breakeven this month?",
        "How did Meta spend do last week?",
        "What is our return on ad spend by campaign?",
      ],
      columns: [
        { name: "date", type: "date", meaning: "The day (YYYY-MM-DD)" },
        { name: "campaign_id", type: "string", meaning: "Meta campaign id (mc_*)" },
        { name: "campaign_name", type: "string", meaning: "Meta campaign name" },
        { name: "campaign_type", type: "enum", meaning: "Campaign role", enumValues: ["prospecting", "retargeting", "advantage_plus"] },
        { name: "adset_id", type: "string", meaning: "Meta adset id (mas_*)" },
        { name: "adset_name", type: "string", meaning: "Meta adset name, e.g. 'Broad · Drinkware'" },
        { name: "ad_id", type: "string", meaning: "Meta ad id (mad_*) — the utm_content on the landing URL" },
        { name: "ad_name", type: "string", meaning: "Meta ad (creative) name" },
        { name: "promoted_category", type: "string", meaning: "Product category the adset promotes; null for catalogue-wide or audience adsets" },
        { name: "spend_inr", type: "number", meaning: "Amount spent that day, INR (Meta)" },
        { name: "impressions", type: "number", meaning: "Impressions that day (Meta)" },
        { name: "link_clicks", type: "number", meaning: "Link clicks that day (Meta)" },
        { name: "meta_purchases", type: "number", meaning: "Purchases Meta itself reports for the ad that day (over-counts joined orders)" },
        { name: "meta_purchase_value_inr", type: "number", meaning: "Purchase value Meta itself reports, INR" },
        { name: "attributed_orders", type: "number", meaning: "Web orders joined to the ad by utm_content, placed that day" },
        { name: "attributed_net_sales_inr", type: "number", meaning: "Net sales of those joined orders, INR (fact_order_line)" },
        { name: "attributed_gross_margin_inr", type: "number", meaning: "Net sales − COGS of those joined orders, INR" },
      ],
      metrics: [
        {
          name: "meta_spend",
          displayName: "Meta Spend (₹)",
          formulaDescription: "SUM(spend_inr) from agg_meta_ad_day",
          unit: "₹",
          baselineRule: "Same weekday over the prior 4 weeks",
          spec: { kind: "simple", table: "agg_meta_ad_day", aggregation: "SUM", column: "spend_inr" },
        },
        {
          name: "meta_attributed_net_sales",
          displayName: "Net Sales from Meta Ads (₹)",
          formulaDescription: "SUM(attributed_net_sales_inr) from agg_meta_ad_day — net sales of web orders joined to a Meta ad by utm_content",
          unit: "₹",
          baselineRule: "Same weekday over the prior 4 weeks",
          spec: { kind: "simple", table: "agg_meta_ad_day", aggregation: "SUM", column: "attributed_net_sales_inr" },
        },
        {
          name: "meta_attributed_orders",
          displayName: "Orders from Meta Ads",
          formulaDescription: "SUM(attributed_orders) from agg_meta_ad_day — web orders joined to a Meta ad by utm_content",
          unit: "count",
          baselineRule: "Same weekday over the prior 4 weeks",
          spec: { kind: "simple", table: "agg_meta_ad_day", aggregation: "SUM", column: "attributed_orders" },
        },
        {
          name: "meta_reported_purchases",
          displayName: "Purchases Meta Reports",
          formulaDescription: "SUM(meta_purchases) from agg_meta_ad_day — Meta's own purchase count, including view-through and modelled conversions; compare with meta_attributed_orders (joined orders)",
          unit: "count",
          baselineRule: "Compare with meta_attributed_orders: the gap is what Meta counts that never became a joined order",
          spec: { kind: "simple", table: "agg_meta_ad_day", aggregation: "SUM", column: "meta_purchases" },
        },
        {
          name: "roas",
          displayName: "Return on Ad Spend (×)",
          formulaDescription: "SUM(attributed_net_sales_inr) / SUM(spend_inr) from agg_meta_ad_day — on joined orders, not Meta's own count",
          unit: "×",
          baselineRule: `Breakeven = ${T.meta_roas_breakeven.value.toFixed(1)}× (1 ÷ gross margin); below it an adset loses money on its orders`,
          spec: {
            kind: "ratio",
            numerator: { kind: "simple", table: "agg_meta_ad_day", aggregation: "SUM", column: "attributed_net_sales_inr" },
            denominator: { kind: "simple", table: "agg_meta_ad_day", aggregation: "SUM", column: "spend_inr" },
          },
        },
        {
          name: "meta_reported_roas",
          displayName: "ROAS as Meta Reports It (×)",
          formulaDescription: "SUM(meta_purchase_value_inr) / SUM(spend_inr) from agg_meta_ad_day — Meta's own claim, including view-through and modelled purchases",
          unit: "×",
          baselineRule: "Compare with roas: the gap is what Meta counts that never became a joined order",
          spec: {
            kind: "ratio",
            numerator: { kind: "simple", table: "agg_meta_ad_day", aggregation: "SUM", column: "meta_purchase_value_inr" },
            denominator: { kind: "simple", table: "agg_meta_ad_day", aggregation: "SUM", column: "spend_inr" },
          },
        },
        {
          name: "meta_cost_per_order",
          displayName: "Cost per Joined Order (₹)",
          formulaDescription: "SUM(spend_inr) / SUM(attributed_orders) from agg_meta_ad_day",
          unit: "₹",
          baselineRule: "Same weekday over the prior 4 weeks",
          spec: {
            kind: "ratio",
            numerator: { kind: "simple", table: "agg_meta_ad_day", aggregation: "SUM", column: "spend_inr" },
            denominator: { kind: "simple", table: "agg_meta_ad_day", aggregation: "SUM", column: "attributed_orders" },
          },
        },
        {
          name: "meta_spend_below_breakeven",
          displayName: "Spend on Adsets Below Breakeven (₹)",
          formulaDescription:
            "SUM(spend_inr) in the window (default last 30 days) on adsets whose ROAS on joined orders (attributed net sales ÷ spend) is under business_targets.meta_roas_breakeven AND that were under it on at least 6 spending days.",
          unit: "₹",
          baselineRule: `Breakeven = ${T.meta_roas_breakeven.value.toFixed(1)}×; 0 means no adset is burning money`,
          spec: { kind: "registry", fn: "meta_spend_below_breakeven" },
        },
        {
          name: "meta_adset_days_below_breakeven",
          displayName: "Days Below Breakeven",
          formulaDescription:
            "Per adset, COUNT of spending days in the window (default last 30 days) whose ROAS on joined orders was under business_targets.meta_roas_breakeven; ungrouped, adset-days.",
          unit: "days",
          baselineRule: "6 or more days in 30 marks an adset as burning when its window ROAS is also under breakeven",
          spec: { kind: "registry", fn: "meta_adset_days_below_breakeven" },
        },
      ],
    },

    // ── v4 · hourly trading (8-Sep: moved off transactions.csv) ─────────────
    hourly_billing: {
      name: "hourly_billing",
      layer: "aggregate",
      derivedFrom: ["sales_sku_day", "footfall", "fact_order_line", "forecast_sku_day"],
      refresh: "hourly",
      description: "Hourly trading (v4) — net sales, bills and units per store × trading day × hour (10:00–20:00), from agg_trading_hour.",
      grain: "one row per store × calendar date × hour (grain_level='store'); a pre-summed network rollup shares the table under grain_level='network'",
      useWhen:
        "Intra-day patterns: revenue or bills by hour, which hours a store trades hardest, an hour's sales vs its usual. Always keep grain_level='store' (the metric spec does) — the 'network' rows are a rollup, not extra stores. Expected/pacing curves are computed by the data service (/data/v3/pulse/store-hourly, /data/v3/hourly/today), not stored, so hourly_pacing and billing_gap stay endpoint-backed. Knows: hour, store, date, net sales, bills, units. Does NOT know: staff on shift, expected curves.",
      alwaysFilter: "grain_level = 'store' (the metric spec applies it; when grouping or summing yourself, keep it or the NETWORK rows double every total)",
      gotchas: [
        ...legacyOnly(
          "Rows exist only for hours 10–20 (11 per store per day, dense — no missing hours). 'Average per hour of the day' divides by 11, not 24",
        ),
        "store_id 'NETWORK' rows (grain_level 'network') are a pre-summed rollup that equals the sum of the store rows; never mix the two grains in one query",
        "store_id 'web' has hourly rows too; 'the stores' means store_id != 'web'",
      ],
      sampleQuestions: [...legacyOnly("Which hour does Jayanagar bill the most on Saturdays?"), "Net sales by hour yesterday across the network"],
      realSource: "data/v3/agg_trading_hour.parquet",
      dateColumn: "date",
      anomalyProfile: {
        seasonality: "weekly",
        calendarExclusions: { table: "dim_date", dateColumn: "date", column: "occasion_phase", values: ["peak", "post"], labelColumn: "occasion_code" },
        sliceBy: ["store_id", "hour"],
      },
      dimensions: ["store_id", "date", "hour", "grain_level"],
      columns: [
        { name: "date", type: "date", meaning: "Trading day (YYYY-MM-DD)" },
        { name: "hour", type: "number", meaning: "Hour of day the bills fell in (10–20)" },
        { name: "store_id", type: "string", meaning: "Store id (s1–s11, web) — 'NETWORK' on rollup rows" },
        { name: "grain_level", type: "enum", meaning: "Row grain", enumValues: ["store", "network"] },
        { name: "net_sales_inr", type: "number", meaning: "Net sales in that hour, INR" },
        { name: "bills", type: "number", meaning: "Bills completed in that hour" },
        { name: "units", type: "number", meaning: "Units sold in that hour" },
      ],
      metrics: [
        {
          name: "hourly_revenue",
          displayName: "Hourly Revenue (₹)",
          formulaDescription: "SUM(net_sales_inr) over store-grain agg_trading_hour rows, by hour/store/date — sums to v4_trading_day.net_sales for the same day",
          unit: "INR",
          baselineRule: "vs the same hours in the prior like-for-like period",
          spec: {
            kind: "simple",
            table: "agg_trading_hour",
            aggregation: "SUM",
            column: "net_sales_inr",
            filters: [{ column: "grain_level", op: "eq", value: "store" }],
          },
        },
        {
          name: "hourly_pacing",
          displayName: "Network Pacing vs Curve (%)",
          formulaDescription: "Sold so far ÷ expected by now × 100 on the latest day (the Hourly board's index: the day's plan spread across hours by the shape of the last 8 same weekdays at each store), summed over stores or per store_id. A point-in-time reading: say which day and hour (meta.window)",
          unit: "%",
          baselineRule: `Curve-phased, not linear — deviations >${T.hourly_pacing_deviation_alert_pct.value}% trigger R2 trading alert`,
          spec: { kind: "registry", fn: "hourly_pacing" },
        },
        {
          name: "billing_gap",
          displayName: "Billing Gap (bills/hour)",
          formulaDescription: "Expected bills − actual bills for the latest day's hours so far: expected = the mean bills at that store and hour over the last 8 same weekdays (the Hourly board's window). Positive = fewer bills than usual. Group by hour and/or store_id; scalar = the gap summed over the hours so far",
          unit: "bills",
          baselineRule: `Alert if gap persists for ${T.billing_gap_alert_hours.value}+ consecutive hours at same store`,
          spec: { kind: "registry", fn: "billing_gap" },
        },
      ],
    },

    calendar: {
      name: "calendar",
      layer: "dimension",
      refresh: "on-change",
      description:
        "Retail calendar — one row per date with the occasion/festival mapping (Rakhi, Diwali, Friendship Day…), holiday and payday flags. Backed by v3 dim_date, which is itself derived from the curated dim_occasion calendar (real Karnataka dates, 2025–2026).",
      grain: "one row per calendar date (2025-02-01 → 2026-12-31)",
      useWhen:
        "Any 'was it a festival/occasion?' or seasonality question, and as the join side that lets dated fact tables slice by occasion — e.g. net sales by occasion_phase (pre/peak/post). occasion_code is the machine key (raksha_bandhan, friendship_day, diwali…); occasion_phase says where in the occasion window a date falls; NULL occasion columns = ordinary trading day. For the occasion master (peak dates, window lengths, is_major) see product.py's dim_occasion — not exposed as a table here.",
      gotchas: [
        "occasion_phase runs pre → peak → post around each festival (Friendship Day 2-Aug, Raksha Bandhan 28-Aug, Ganesh Chaturthi 14-Sep…); the weekday-matched baseline is built from ORDINARY days, so a festival week shifts what \"normal\" means",
      ],
      sampleQuestions: ["Which days last month were festival peaks?", "How did sales in the Raksha Bandhan pre-week compare with an ordinary week?"],
      realSource: "data/v3/dim_date.parquet",
      dateColumn: "date",
      dimensions: ["date", "weekday", "is_weekend", "month", "occasion_code", "occasion_phase", "is_holiday", "is_payday_window"],
      columns: [
        { name: "date", type: "date", meaning: "Calendar date (YYYY-MM-DD)" },
        { name: "weekday", type: "string", meaning: "Day name (Monday…Sunday)", cycleDays: 7 },
        { name: "is_weekend", type: "boolean", meaning: "Saturday/Sunday", cycleDays: 7 },
        { name: "month", type: "string", meaning: "Calendar month (YYYY-MM)" },
        { name: "occasion_code", type: "string", meaning: "Occasion this date belongs to (raksha_bandhan, friendship_day, diwali…) — null on ordinary days" },
        { name: "occasion_phase", type: "enum", meaning: "Where in the occasion window this date falls", enumValues: ["pre", "peak", "post"] },
        { name: "is_holiday", type: "boolean", meaning: "Public holiday" },
        { name: "is_payday_window", type: "boolean", meaning: "Month-end/start payday spending window" },
      ],
      metrics: [],
    },

    // ── v4 · drops (8-Sep: moved off drops_master.csv) ──────────────────────
    drops: {
      name: "drops",
      layer: "aggregate",
      derivedFrom: ["drop_daily", "dim_drop"],
      refresh: "daily",
      description: "Drop master + live position (v4) — one row per time-limited product range, from agg_drop_status (the Product board's table).",
      grain: "one row per drop",
      useWhen:
        "Drop lifecycle: launch/end dates, occasion, status, days live, SKU count, buy value, and the drop's current network position (units received/sold, sell-through %, cash at risk). For per-store or per-SKU sell-through use drop_sellthrough.sell_through_by_drop. Knows: drop timing, status, counts, position. Does NOT know: revenue per drop.",
      realSource: "data/v3/agg_drop_status.parquet",
      dateColumn: "launch_date",
      dimensions: ["drop_id", "drop_name", "status", "occasion_code"],
      columns: [
        { name: "drop_id", type: "string", meaning: "Unique drop identifier (d01, d02, …)" },
        { name: "drop_name", type: "string", meaning: "Drop display name (e.g. Rakhi Gifting Range 2026)" },
        { name: "occasion_code", type: "string", meaning: "Occasion the drop is built for (raksha_bandhan, diwali, …); null for seasonal ranges" },
        { name: "launch_date", type: "date", meaning: "Date the drop went live in stores (YYYY-MM-DD)" },
        { name: "range_end_date", type: "date", meaning: "Date the drop cycle ends and unsold stock is assessed for markdown" },
        { name: "planned_range_days", type: "number", meaning: "Planned length of the cycle in days" },
        { name: "status", type: "enum", meaning: "Whether the drop is currently active or closed", enumValues: ["active", "closed"] },
        { name: "total_skus", type: "number", meaning: "Distinct SKUs in the drop" },
        { name: "buy_value_inr", type: "number", meaning: "Total buy value of the range, INR" },
        { name: "units_received", type: "number", meaning: "Units received into stock across stores" },
        { name: "units_sold", type: "number", meaning: "Units sold since launch across stores" },
        { name: "cash_at_risk_inr", type: "number", meaning: "Cost value of unsold drop stock, INR" },
        { name: "sellthrough_pct", type: "number", meaning: "units_sold ÷ units_received × 100, network" },
        { name: "days_live", type: "number", meaning: "Calendar days since launch_date as of the latest data day" },
        { name: "clock_pct", type: "number", meaning: "days_live ÷ planned_range_days × 100 — how far through its cycle the drop is" },
        { name: "pace", type: "number", meaning: "sell-through progress ÷ cycle progress (>1 = ahead of plan)" },
      ],
      metrics: [
        {
          name: "days_into_cycle",
          displayName: "Days into Drop Cycle",
          formulaDescription: "days_live from agg_drop_status (latest data day − launch_date); MAX = the drop's single value",
          unit: "days",
          baselineRule: `Alert milestones: day ${T.drop_reorder_window_day.value} (reorder window), day ${T.drop_markdown_decision_day.value} (markdown decision point)`,
          spec: { kind: "simple", table: "agg_drop_status", aggregation: "MAX", column: "days_live" },
        },
      ],
    },

    // ── v4 · drop sell-through (8-Sep: moved off drop_sellthrough.csv) ──────
    // drop_sellthrough is a v3.py DERIVED table: each drop's LATEST
    // as_of_date in drop_daily (drop × store × SKU) joined to dim_sku /
    // dim_store / agg_drop_status for names and status. Keeps its name so the
    // Product & Catalogue board tile, the dictionary seed, R4/R6 and stored
    // specs resolve unchanged.
    drop_sellthrough: {
      name: "drop_sellthrough",
      layer: "aggregate",
      derivedFrom: ["drop_daily", "agg_drop_status", "dim_sku", "dim_store"],
      refresh: "daily",
      description: "Per-drop, per-store, per-SKU sell-through (v4) — each drop's latest position in drop_daily.",
      grain: "one row per drop × store × SKU, at the drop's most recent as_of_date",
      useWhen:
        "Drop/range sell-through % questions — by drop, store, SKU or category: units received vs sold and cash at risk per line, which stores or SKUs are flying/dying inside a drop. Filter status='active' for the live range. Does NOT know revenue per drop.",
      realSource: "drop_sellthrough",
      dateColumn: null,
      dimensions: ["drop_id", "drop_name", "status", "store_id", "store_name", "sku_id", "sku_name", "category"],
      columns: [
        { name: "drop_id", type: "string", meaning: "FK to drops" },
        { name: "drop_name", type: "string", meaning: "Drop display name" },
        { name: "status", type: "enum", meaning: "Drop status (agg_drop_status)", enumValues: ["active", "closed"] },
        { name: "as_of_date", type: "date", meaning: "The position date — the drop's latest day in drop_daily" },
        { name: "store_id", type: "string", meaning: "FK to stores" },
        { name: "store_name", type: "string", meaning: "Store display name" },
        { name: "sku_id", type: "string", meaning: "FK to products" },
        { name: "sku_name", type: "string", meaning: "Product display name" },
        { name: "category", type: "string", meaning: "Product category" },
        { name: "units_received", type: "number", meaning: "Units received into stock for this drop at this store" },
        { name: "units_sold", type: "number", meaning: "Units sold since drop launch (cumulative)" },
        { name: "sellthrough_pct", type: "number", meaning: "units_sold ÷ units_received × 100 for this line" },
        { name: "cash_at_risk_inr", type: "number", meaning: "Cost value of the unsold units, INR" },
      ],
      metrics: [
        {
          name: "sell_through_by_drop",
          displayName: "Drop Sell-Through (%)",
          formulaDescription: "SUM(units_sold) / SUM(units_received) × 100, per drop/store/SKU",
          unit: "%",
          baselineRule: `Target ${T.drop_sellthrough_day10_target_pct.value}% by day ${T.drop_reorder_window_day.value}, ${T.drop_sellthrough_day21_target_pct.value}% by day ${T.drop_markdown_decision_day.value} of a 30-day drop cycle`,
          spec: {
            kind: "ratio",
            numerator: { kind: "simple", table: "drop_sellthrough", aggregation: "SUM", column: "units_sold" },
            denominator: { kind: "simple", table: "drop_sellthrough", aggregation: "SUM", column: "units_received" },
          },
          // Product & Catalogue board L0. The ratio spec already decomposes
          // units_sold ÷ units_received; these edges add the cross-table
          // demand-side causes of a sell-through move.
          drivers: [
            {
              table: "v4_trading_day",
              metric: "units_sold",
              kind: "influence",
              direction: "same",
              relationship: "network unit demand — a broad demand dip drags every drop's sell-through; a demand-flat sell-through drop points at the drop itself (assortment, pricing, placement)",
            },
            {
              table: "campaigns",
              metric: "incremental_revenue",
              kind: "influence",
              direction: "same",
              relationship: "campaign pushes move drop units — a strong send window lifts sell-through for the featured range",
            },
          ],
        },
      ],
    },

    // ── v4 · customer-grain visit fact ──────────────────────────────────────
    // The customer data mart at customer × day. Its one custom dimension,
    // customer_type (fresh/repeat), is a rule-derived virtual dimension — see
    // virtual-dimensions.ts + data-service virtual_dims.py — not a stored
    // column, so the definition lives in code and every metric here splits by
    // it with no per-metric code. The parquet's stored 3-way `seg` label is
    // the finer, precomputed cousin — its rule lives in
    // scripts/gen_customer_visits.py (First-time = first ever; Regular = a
    // previous purchase within 30 days; Returning = more than 30 days since
    // the previous purchase) and First-time == customer_type='fresh' exactly.
    v4_customer_day: {
      name: "v4_customer_day",
      layer: "intermediate",
      derivedFrom: ["sales_line"],
      refresh: "daily",
      description:
        "v4 · identified-customer visits — one row per customer × day with that day's sales. The customer-grain fact behind fresh-vs-repeat splits and the Network Pulse board's customer segments.",
      grain: "1 row per identified customer × calendar day (a customer with two bills on one day is one row)",
      useWhen: legacyOr(
        "Any question about fresh (first-ever visit) vs repeat customers — their share of sales, customer counts, spend per customer — or identified-customer counts over a window. Split or filter by the virtual dimension customer_type. Covers IDENTIFIED (loyalty-linked) customers ONLY: identified_sales is a SUBSET of v4_trading_day.net_sales, so never present it as total sales and always name the coverage caveat. Distinct customer counts are NOT additive across days — always COUNT_DISTINCT over the window, never sum daily counts. No store or SKU on this table.",
        "Any question about fresh (first-ever visit) vs repeat customers — their share of sales, customer counts, spend per customer — or identified-customer counts over a window. How many of one period's customers came back in the next is customers_came_back. A share of ORDERS from repeat customers is identified_visits by customer_type (a visit is a customer-day with an order, the closest count to orders), alongside identified_sales by customer_type for the share of sales. Split or filter by the virtual dimension customer_type. Covers IDENTIFIED customers ONLY (orders that carry a customer id): identified_sales is a SUBSET of v4_trading_day.net_sales, so never present it as total sales and always name the coverage caveat. Distinct customer counts are NOT additive across days or across groups — a customer who is fresh on one day and repeat on a later day of the same window is in BOTH customer_type groups, so the fresh and repeat counts never add up to the window's customers: take the total from an ungrouped identified_customers call. No store or SKU on this table.",
      ),
      gotchas: [
        ...legacyOnly(
          "synthetic fact: no first-ever (fresh) customer arrives after Nov-2025, so a fresh-vs-repeat split on a recent window shows ~0 fresh — say so rather than reading it as a trend",
        ),
        "network grain only — there is no store_id on customer visits",
        "orders ≠ visit-days: a row is a customer-DAY, so a count of rows is visits, not orders — for a customer's ORDER count (3+ orders, second order) use customer_facts.orders_count / order_facts",
      ],
      sampleQuestions: ["What share of last week's sales came from repeat customers?", "How many identified customers bought in the last 30 days?"],
      realSource: "data/v3/fact_customer_visit.parquet",
      dateColumn: "date",
      dimensions: ["customer_id", "date", "seg"],
      columns: [
        { name: "customer_id", type: "string", meaning: "Identified customer id (dim_customer.customer_id)" },
        { name: "date", type: "date", meaning: "Visit day (YYYY-MM-DD)" },
        { name: "sales", type: "number", meaning: "That customer's sales that day, INR" },
        {
          name: "seg",
          type: "enum",
          meaning: "Visit type ON THAT DAY, by gap since the customer's previous purchase (scripts/gen_customer_visits.py): First-time = first ever identified purchase (== customer_type 'fresh'); Regular = previous purchase within 30 days; Returning = more than 30 days since the previous purchase. Use customer_type for the plain fresh/repeat split; use seg only when the question separates regulars from lapsed-and-back customers.",
          enumValues: ["First-time", "Regular", "Returning"],
        },
      ],
      metrics: [
        {
          name: "identified_sales",
          displayName: "Identified-Customer Sales (₹)",
          formulaDescription:
            "SUM(sales) over identified-customer visit rows. Group by customer_type for the fresh vs repeat split; filter date for a window. A subset of net_sales — only bills linked to a known customer.",
          unit: "INR",
          baselineRule: "vs the same window one period earlier (prior week/month), fresh and repeat shares compared separately",
          spec: { kind: "simple", table: "customer_visits", aggregation: "SUM", column: "sales" },
        },
        {
          name: "identified_customers",
          displayName: "Identified Customers",
          formulaDescription:
            "COUNT(DISTINCT customer_id) over the window. Group by customer_type for fresh vs repeat customer counts. Not additive across days — one call per window, never a sum of daily values.",
          unit: "customers",
          baselineRule: "vs the same window one period earlier",
          spec: { kind: "simple", table: "customer_visits", aggregation: "COUNT_DISTINCT", column: "customer_id" },
        },
        {
          name: "identified_visits",
          displayName: "Identified Customer Visits",
          formulaDescription: "COUNT of customer × day visit rows over the window. Group by customer_type for fresh vs repeat visits.",
          unit: "visits",
          baselineRule: "vs the same window one period earlier",
          spec: { kind: "simple", table: "customer_visits", aggregation: "COUNT", column: "customer_id" },
        },
        {
          name: "identified_spend_per_customer",
          displayName: "Spend per Identified Customer (₹)",
          formulaDescription:
            "identified_sales ÷ identified_customers over the window — the window's sales over its distinct customers, never over days. Group by customer_type to compare fresh vs repeat spend.",
          unit: "INR",
          baselineRule: "vs the same window one period earlier",
          spec: {
            kind: "ratio",
            numerator: { kind: "simple", table: "customer_visits", aggregation: "SUM", column: "sales" },
            denominator: { kind: "simple", table: "customer_visits", aggregation: "COUNT_DISTINCT", column: "customer_id" },
          },
        },
      ],
    },

    // ── v4 · weekly customer cohorts (8-Sep: moved off customer_cohorts.csv) ─
    // agg_customer_week is a v3.py DERIVED table — Saturday week_ending ×
    // network — built from fact_customer_visit.parquet + dim_customer.parquet
    // with the customer-domain rules in data-service virtual_dims/customer.py:
    // the SAME fresh/repeat rule as the customer_type virtual dimension on
    // v4_customer_day, plus its LAPSE_DAYS (90) lapse rule. One rule, two
    // surfaces — a fresh-vs-repeat split and "new customers this week" cannot
    // disagree about who is new.
    customer_cohorts: {
      name: "customer_cohorts",
      layer: "aggregate",
      derivedFrom: ["fact_customer_visit", "dim_customer"],
      refresh: "daily",
      description: "Weekly customer-base cohorts (v4) — active base, new/repeat, lapsed/reactivated and occasion cohorts, one row per week, network grain.",
      grain: "one row per Saturday week_ending (2025-02-15 → latest), network level",
      useWhen:
        "Weekly cohort COUNTS of identified customers: active base (a purchase in the trailing 90 days), new (first-ever visit that week), repeat (a repeat visit that week), lapsed (last purchase turned 90 days old that week with nothing since), reactivated (bought that week after a gap longer than 90 days), and the active base split by dim_customer's occasion_breadth_segment (Diwali-only, Rakhi-only, multi-occasion). Every metric is a single-row weekly value — pair with dateRange on the target week, or trend by week_ending. The visit fact starts 2025-02-15, so the first ~13 weeks are left-censored (every customer's first observed visit reads as new; say so if quoting them). For fresh vs repeat SALES or a customer split over an arbitrary window, use v4_customer_day with customer_type instead — same rule, finer grain. Does NOT know: individual customers, per-store splits, demographics.",
      gotchas: [
        "Weekly grain, one row per Saturday week_ending, network only: lastNDays 7 returns ONE row and lastNDays 30 returns four; there is no store split",
        "active_loyalty_base, lapsed and the occasion cohorts are rolling 90-day stocks — read one week's value with MAX, never SUM them across weeks. new_customers and reactivated_customers are weekly flows and can be summed",
        ...legacyOnly("'Customers' here means identified (loyalty) customers only; anonymous bills are not in the base"),
      ],
      sampleQuestions: ["How big is the active customer base this week vs eight weeks ago?", "How many customers lapsed last month?"],
      realSource: "agg_customer_week",
      dateColumn: "week_ending",
      dimensions: ["week_ending"],
      columns: [
        { name: "week_ending", type: "date", meaning: "Saturday week end date (YYYY-MM-DD)" },
        { name: "active_loyalty_base", type: "number", meaning: "Distinct identified customers with a purchase in the 90 days ending week_ending" },
        { name: "repeat_customers", type: "number", meaning: "Distinct customers who made a repeat (not first-ever) visit that week" },
        { name: "new_customers", type: "number", meaning: "Customers whose first-ever identified visit fell in that week" },
        { name: "lapsed_customers", type: "number", meaning: "Customers whose last purchase turned 90 days old that week with no purchase since (a customer can lapse more than once)" },
        { name: "reactivated_customers", type: "number", meaning: "Customers who bought that week after more than 90 days without a purchase" },
        { name: "diwali_only_cohort", type: "number", meaning: "Active-base customers whose occasion_breadth_segment is diwali_only" },
        { name: "rakhi_only_cohort", type: "number", meaning: "Active-base customers whose occasion_breadth_segment is rakhi_only" },
        { name: "multi_occasion_cohort", type: "number", meaning: "Active-base customers whose occasion_breadth_segment is multi_occasion" },
      ],
      metrics: [
        // One row per week — MAX is a single-row lookup, same convention as
        // drops.days_into_cycle. Pair with dateRange:{start,end} on the
        // target week to isolate one row.
        { name: "active_loyalty_base", displayName: "Active Customer Base", formulaDescription: "Distinct identified customers with a purchase in the trailing 90 days ending that week (MAX = the week's single value)", unit: "customers", baselineRule: "Prior week", spec: { kind: "simple", table: "agg_customer_week", aggregation: "MAX", column: "active_loyalty_base" } },
        { name: "repeat_customers", displayName: "Repeat Customers", formulaDescription: "Distinct customers with a repeat visit (any visit after their first-ever) in the week", unit: "customers", baselineRule: "Prior week", spec: { kind: "simple", table: "agg_customer_week", aggregation: "MAX", column: "repeat_customers" } },
        { name: "new_customers", displayName: "New Customers", formulaDescription: "Customers whose first-ever identified visit fell in the week — the same rule as customer_type = fresh on v4_customer_day", unit: "customers", baselineRule: "Prior week", spec: { kind: "simple", table: "agg_customer_week", aggregation: "MAX", column: "new_customers" } },
        { name: "lapsed_customers", displayName: "Lapsed Customers", formulaDescription: "Customers who lapsed in the week: their last purchase turned 90 days old with no purchase since (LAPSE_DAYS in virtual_dims/customer.py)", unit: "customers", baselineRule: "Prior week", spec: { kind: "simple", table: "agg_customer_week", aggregation: "MAX", column: "lapsed_customers" } },
        { name: "reactivated_customers", displayName: "Reactivated Customers", formulaDescription: "Customers who bought in the week after a gap longer than 90 days since their previous purchase", unit: "customers", baselineRule: "Prior week", spec: { kind: "simple", table: "agg_customer_week", aggregation: "MAX", column: "reactivated_customers" } },
        { name: "diwali_only_cohort", displayName: "Diwali-Only Cohort", formulaDescription: "Active-base customers (trailing 90 days) whose stored occasion_breadth_segment is diwali_only", unit: "customers", baselineRule: "Prior week", spec: { kind: "simple", table: "agg_customer_week", aggregation: "MAX", column: "diwali_only_cohort" } },
        { name: "rakhi_only_cohort", displayName: "Rakhi-Only Cohort", formulaDescription: "Active-base customers (trailing 90 days) whose stored occasion_breadth_segment is rakhi_only", unit: "customers", baselineRule: "Prior week", spec: { kind: "simple", table: "agg_customer_week", aggregation: "MAX", column: "rakhi_only_cohort" } },
        { name: "multi_occasion_cohort", displayName: "Multi-Occasion Cohort", formulaDescription: "Active-base customers (trailing 90 days) whose stored occasion_breadth_segment is multi_occasion", unit: "customers", baselineRule: "Prior week", spec: { kind: "simple", table: "agg_customer_week", aggregation: "MAX", column: "multi_occasion_cohort" } },
      ],
    },

    sku_weekly_sales: {
      name: "sku_weekly_sales",
      layer: "aggregate",
      derivedFrom: ["sales_sku_day", "dim_sku"],
      refresh: "daily",
      description: "Weekly units sold per SKU, network-wide (v4 — derived in v3.py from sales_sku_day × dim_sku, Saturday week_ending).",
      grain: "one row per week × SKU",
      useWhen:
        "SKU movers — which products are selling up or down week over week, by name and category. Network grain only. Knows: SKU names, categories, weekly units. Does NOT know: revenue per SKU, per-store SKU sales.",
      gotchas: [
        "Weekly grain (Saturday week_ending), network only, units only — no revenue, no store. Revenue per SKU or a store's SKUs need sales_sku_day",
        "sku_name is not unique (products' rule applies): group and rank by sku_id and show the name alongside",
        "lastNDays 7 = one week row; week-over-week means two rows, so ask for lastNDays 14 and compare the two week_ending values",
      ],
      sampleQuestions: ["Which SKUs moved up the most last week vs the week before?", ...legacyOnly("Weekly units for the top 10 candles over the last 8 weeks")],
      realSource: "sku_weekly_sales",
      dateColumn: "week_ending",
      dimensions: ["sku_id", "sku_name", "category", "week_ending"],
      columns: [
        { name: "week_ending", type: "date", meaning: "Week end date" },
        { name: "sku_id", type: "string", meaning: "SKU identifier" },
        { name: "sku_name", type: "string", meaning: "Product display name" },
        { name: "category", type: "string", meaning: "Product category" },
        { name: "units_sold", type: "number", meaning: "Units sold that week, all stores" },
      ],
      metrics: [
        {
          name: "sku_units_sold",
          displayName: "SKU Units Sold",
          formulaDescription: "SUM(units_sold) from sku_weekly_sales, by SKU and/or week",
          unit: "units",
          baselineRule: "The SKU's own trailing-week average, not a network target — see main.py sku_movers()",
          spec: { kind: "simple", table: "sku_weekly_sales", aggregation: "SUM", column: "units_sold" },
        },
      ],
    },

    // ── Web Flow (2026-08-31) ──────────────────────────────────────────────
    // Supersedes web_session/web_funnel_daily/web_funnel_hourly/web_sku_daily
    // (deleted — see the removed NOT_CAPTURED-adjacent comment below). Event
    // grain with a child item table, an identity bridge that never overwrites
    // client_id, and an order-line ledger that is independent of Pixel
    // tracking (Shopify's Admin API has order history from day one; the Pixel
    // only went live 120 days before the dataset ends — fact_web_event has no
    // rows before that, by design, not a data gap).
    //
    // Session/funnel counts below are COUNT_DISTINCT on fact_web_event, not a
    // SUM of any pre-bucketed table — a session can straddle an hour boundary
    // (see fact_web_event's own generator comment), so summing hourly/segment
    // buckets silently double-counts. COUNT_DISTINCT over the raw event rows
    // is safe for any date range in one pass. native_session_funnel_hourly and
    // native_sales_hourly mirror ShopifyQL's own hour×segment output shape for
    // future board-tile caching; they are intentionally NOT registered with
    // metrics here so nobody sums across their buckets by mistake — query
    // fact_web_event / fact_order_line directly instead.
    //
    // PilotStore has no separate SKU-variant tier, so there is no new product
    // dimension table — `products` (dim_sku) already is the variant grain.
    fact_web_event: {
      name: "fact_web_event",
      layer: "raw",
      refresh: "hourly",
      description:
        "Web Pixel event stream — one row per event (session_start, product_view, search_submitted, add_to_cart, remove_from_cart, checkout_start, payment_attempt, purchase, purchase_failed). The source for funnel/session metrics, and — via nullable per-event columns — for technical experience (browser/os, page_load_ms, interaction_latency_ms, had_error), the payment funnel (payment_gateway, payment_method, payment_attempt_number, failure_reason on payment events only), and search autocomplete (suggestions_shown, suggestion_clicked on search_submitted rows only).",
      grain: "one row per event",
      useWhen:
        "Session counts, funnel stage counts (viewed/cart/checkout/purchase), device/source breakdown, search behaviour, technical experience (page-load/tap-latency percentiles, error rates by browser/os, conversion with vs without an error), and the payment funnel (attempted → failed → retried → completed, failure rate by gateway/method/reason). 'purchase_sessions' here is Pixel-OBSERVED — a checkout can complete without the purchase event firing (consent decline, page-load failure), so it is not the authoritative order count. For authoritative orders/revenue use fact_order_line, which is independent of the Pixel. Only covers the last 120 days (Pixel tracking start) — fact_order_line goes back further. SKU-level detail (what was viewed/added/purchased) lives in the child table fact_web_event_item, joined on event_id. Frontend had_error is the Pixel's view of client-side failures; fact_site_probe_minute is the independent server-side view — the two agree on the one checkout incident in the probe window by construction, but a Pixel error spike with a clean probe means a client-side (browser/app) problem, not an outage.",
      gotchas: [
        "device_type is mobile or desktop only — there is no \"unknown\" bucket to report",
        ...legacyOnly(
          "utm_source values are instagram, google, direct, whatsapp; order lines carry NO source, so \"sales via Instagram\" is a session-level figure, not an order total",
        ),
        "event_date is the day column; occurred_at is the timestamp — a dateRange filters event_date",
      ],
      sampleQuestions: ["What's the checkout drop-off by device this week?", "How many sessions came from Instagram yesterday?", "Which search queries had no results last week?"],
      realSource: "data/v3/fact_web_event.parquet",
      dateColumn: "event_date",
      anomalyProfile: {
        seasonality: "weekly",
        calendarExclusions: { table: "dim_date", dateColumn: "date", column: "occasion_phase", values: ["peak", "post"], labelColumn: "occasion_code" },
        sliceBy: ["device_type", "utm_source"],
      },
      dimensions: ["event_name", "device_type", "utm_source", "page_type", "munim_session_id", "client_id", "customer_id", "browser", "os", "had_error", "payment_gateway", "payment_method", "payment_attempt_number", "failure_reason", "suggestions_shown", "suggestion_clicked"],
      columns: [
        { name: "event_id", type: "string", meaning: "Unique event identifier" },
        {
          name: "event_name", type: "enum", meaning: "What happened",
          enumValues: ["session_start", "product_view", "search_submitted", "add_to_cart", "remove_from_cart", "checkout_start", "payment_attempt", "purchase", "purchase_failed"],
        },
        { name: "occurred_at", type: "date", meaning: "Event timestamp" },
        { name: "event_date", type: "date", meaning: "Calendar date of the event (YYYY-MM-DD)" },
        { name: "client_id", type: "string", meaning: "Anonymous browser identity — persists across visits, never overwritten on identification (see bridge_client_customer)" },
        { name: "munim_session_id", type: "string", meaning: "Munim-derived visit id — one session_start per session; do NOT assume this equals ShopifyQL's own session_id" },
        { name: "customer_id", type: "string", meaning: "Known Shopify customer id, once identified this visit or a prior one — null for anonymous sessions" },
        { name: "device_type", type: "enum", meaning: "Visit device", enumValues: ["mobile", "desktop"] },
        { name: "utm_source", type: "enum", meaning: "Traffic source", enumValues: ["instagram", "google", "direct", "whatsapp"] },
        { name: "page_type", type: "enum", meaning: "Page context the event fired on", enumValues: ["home", "product", "cart", "search", "checkout", "other"] },
        { name: "analytics_consent", type: "boolean", meaning: "False for the ~3% of sessions that declined analytics consent — those sessions carry only a session_start row, an honest gap rather than a back-filled funnel" },
        { name: "search_query", type: "string", meaning: "Search term, only on search_submitted rows" },
        { name: "suggestions_shown", type: "number", meaning: "1 if the search box showed autocomplete suggestions for this search, else 0 (~90% do) — only on search_submitted rows, null elsewhere. An int, not a boolean, same as had_error" },
        { name: "suggestion_clicked", type: "number", meaning: "1 if the visitor clicked one of the autocomplete suggestions, else 0 — only meaningful where suggestions_shown=1 (always 0 when nothing was shown); only on search_submitted rows, null elsewhere. This is a SUGGESTION click, not a results-page click — results-page click-through is not captured in this dataset. Use search_suggestion_ctr for the per-query rate" },
        { name: "order_id", type: "string", meaning: "FK to fact_order_line.order_id, only on purchase rows" },
        { name: "checkout_id", type: "string", meaning: "FK to fact_order_line.checkout_id, only on purchase rows" },
        // ── Technical experience (session-constant browser/os; per-event load, latency, error) ──
        {
          name: "browser", type: "enum", meaning: "Browser family, constant for every event of a session (same convention as device_type); mobile browsers only ever appear on mobile sessions",
          enumValues: ["Chrome Mobile", "Safari Mobile", "Chrome", "Safari", "Samsung Internet", "Firefox"],
        },
        {
          name: "os", type: "enum", meaning: "Operating system, constant per session and coherent with browser (Safari Mobile is always iOS, Samsung Internet always Android)",
          enumValues: ["Android", "iOS", "Windows", "macOS"],
        },
        { name: "page_load_ms", type: "number", meaning: "Page load time for THIS event's page, milliseconds — per event, long-tailed (mobile runs ~1.3x slower than desktop), so read percentiles (mobile_page_load_percentile), never the average" },
        { name: "interaction_latency_ms", type: "number", meaning: "Tap-to-response latency, milliseconds — populated ONLY on add_to_cart / checkout_start / payment_attempt (the 'did something happen when I tapped' moments); null on every other event, and a null is 'not measured', never 0" },
        { name: "had_error", type: "number", meaning: "1 if a client-side error fired on this event, else 0 (an int, not a boolean — same reason as fact_site_probe_minute.is_available). ~2% of events overall; spikes on checkout-related events during the checkout incident fact_site_probe_minute also records. Per event — use mobile_error_session_rate for the session-level view" },
        // ── Payment funnel (only on payment_attempt / purchase / purchase_failed rows) ──
        {
          name: "payment_gateway", type: "enum", meaning: "Payment gateway that handled the attempt — constant per session (the store's routing, not the shopper's choice). Null off payment events",
          enumValues: ["Razorpay", "PayU", "Stripe", "CCAvenue"],
        },
        {
          name: "payment_method", type: "enum", meaning: "Payment method chosen for THIS attempt — a retry may switch method, so it can differ between a session's attempt #1 and #2. Null off payment events",
          enumValues: ["UPI", "Card", "Wallet", "COD"],
        },
        { name: "payment_attempt_number", type: "number", meaning: "1 for a session's first payment attempt, 2 for a retry after a failed first attempt (~15% of paying sessions retry: their #1 payment_attempt is followed by a #1 purchase_failed, then a #2 payment_attempt that ends in purchase or purchase_failed). Set on payment_attempt/purchase/purchase_failed rows; null elsewhere" },
        {
          name: "failure_reason", type: "enum", meaning: "Why a payment attempt failed — only on purchase_failed rows, null everywhere else",
          enumValues: ["otp_timeout", "insufficient_funds", "gateway_timeout", "card_declined", "network_error"],
        },
      ],
      metrics: [
        {
          name: "sessions",
          displayName: "Sessions",
          formulaDescription: "COUNT(DISTINCT munim_session_id)",
          unit: "sessions",
          baselineRule: "vs weekday-matched trailing period",
          // a session belongs to one day, so the distinct count adds up across days
          defaultComparison: "additive",
          spec: { kind: "simple", table: "fact_web_event", aggregation: "COUNT_DISTINCT", column: "munim_session_id" },
        },
        {
          name: "unique_clients",
          displayName: "Unique Clients",
          formulaDescription: "COUNT(DISTINCT client_id) — distinct browsers/devices landing on the site, not sessions. A client_id persists across visits (see bridge_client_customer), so this is always <= sessions; the gap between the two is repeat-visit volume within the window.",
          unit: "clients",
          baselineRule: "vs weekday-matched trailing period",
          spec: { kind: "simple", table: "fact_web_event", aggregation: "COUNT_DISTINCT", column: "client_id" },
        },
        {
          name: "viewing_sessions",
          displayName: "Sessions with a Product View",
          formulaDescription: "COUNT(DISTINCT munim_session_id) WHERE event_name='product_view'",
          unit: "sessions",
          baselineRule: "vs weekday-matched trailing period",
          spec: {
            kind: "simple", table: "fact_web_event", aggregation: "COUNT_DISTINCT", column: "munim_session_id",
            filters: [{ column: "event_name", op: "eq", value: "product_view" }],
          },
        },
        {
          name: "cart_sessions",
          displayName: "Sessions with an Add to Cart",
          formulaDescription: "COUNT(DISTINCT munim_session_id) WHERE event_name='add_to_cart'",
          unit: "sessions",
          baselineRule: "vs weekday-matched trailing period",
          spec: {
            kind: "simple", table: "fact_web_event", aggregation: "COUNT_DISTINCT", column: "munim_session_id",
            filters: [{ column: "event_name", op: "eq", value: "add_to_cart" }],
          },
        },
        {
          name: "checkout_sessions",
          displayName: "Sessions that Reached Checkout",
          formulaDescription: "COUNT(DISTINCT munim_session_id) WHERE event_name='checkout_start'",
          unit: "sessions",
          baselineRule: "vs weekday-matched trailing period",
          spec: {
            kind: "simple", table: "fact_web_event", aggregation: "COUNT_DISTINCT", column: "munim_session_id",
            filters: [{ column: "event_name", op: "eq", value: "checkout_start" }],
          },
        },
        {
          name: "purchase_sessions",
          displayName: "Purchase-Completing Sessions (Pixel-observed)",
          formulaDescription: "COUNT(DISTINCT munim_session_id) WHERE event_name='purchase'. Pixel-observed, not the authoritative order count — use fact_order_line.orders for that.",
          unit: "sessions",
          baselineRule: "vs weekday-matched trailing period; compare against fact_order_line.orders to gauge Pixel firing loss",
          spec: {
            kind: "simple", table: "fact_web_event", aggregation: "COUNT_DISTINCT", column: "munim_session_id",
            filters: [{ column: "event_name", op: "eq", value: "purchase" }],
          },
          rcaProxies: [
            {
              table: "native_session_funnel_hourly",
              metric: "sessions_that_completed_checkout",
              dimensions: ["segment_value"],
              note: "single-hour, ShopifyQL-shaped funnel by device/referrer_source — do not sum across multiple hours (distinct sessions are not additive)",
            },
          ],
        },
        {
          name: "website_conversion_rate",
          displayName: "Website Conversion Rate (%)",
          // The declared floor doubles as the gate's target candidate (a rate
          // per period, as a fraction) and marks the metric target-bearing
          // for "why are we below target" questions.
          anomalyProfile: { kind: "rate", minDenominator: 30, sliceBy: ["device_type"], target: T.website_conversion_rate_min_pct.value / 100 },
          formulaDescription: "COUNT(DISTINCT munim_session_id WHERE event_name='purchase') / COUNT(DISTINCT munim_session_id) × 100",
          unit: "%",
          baselineRule: `vs website conversion floor (≥${T.website_conversion_rate_min_pct.value}%)`,
          spec: {
            kind: "ratio",
            numerator: {
              kind: "simple", table: "fact_web_event", aggregation: "COUNT_DISTINCT", column: "munim_session_id",
              filters: [{ column: "event_name", op: "eq", value: "purchase" }],
            },
            denominator: { kind: "simple", table: "fact_web_event", aggregation: "COUNT_DISTINCT", column: "munim_session_id" },
          },
          // L1: website_conversion_rate = session_to_view_rate × view_to_cart_rate
          // × cart_to_checkout_rate × checkout_to_purchase_rate (each a marginal
          // rate on the PREVIOUS stage, not on sessions — see those metrics).
          drivers: [
            { table: "fact_web_event", metric: "session_to_view_rate", kind: "component", direction: "same",
              relationship: "website_conversion_rate's first stage — a session that never views a product cannot convert" },
            { table: "fact_web_event", metric: "view_to_cart_rate", kind: "component", direction: "same",
              relationship: "product appeal/pricing/availability show up here first" },
            { table: "fact_web_event", metric: "cart_to_checkout_rate", kind: "component", direction: "same",
              relationship: "cart-page friction (shipping cost surprise, forced account creation) shows up here" },
            { table: "fact_web_event", metric: "checkout_to_purchase_rate", kind: "component", direction: "same",
              relationship: "the highest-stakes step — payment/checkout failures and outages concentrate here, see that metric's own influence edge to site_uptime_pct" },
          ],
        },
        {
          name: "cart_to_purchase_rate",
          displayName: "Cart-to-Purchase Rate (%)",
          formulaDescription: "COUNT(DISTINCT munim_session_id WHERE event_name='purchase') / COUNT(DISTINCT munim_session_id WHERE event_name='add_to_cart') × 100",
          unit: "%",
          baselineRule: `vs cart-to-purchase floor (≥${T.cart_to_purchase_rate_min_pct.value}%)`,
          spec: {
            kind: "ratio",
            numerator: {
              kind: "simple", table: "fact_web_event", aggregation: "COUNT_DISTINCT", column: "munim_session_id",
              filters: [{ column: "event_name", op: "eq", value: "purchase" }],
            },
            denominator: {
              kind: "simple", table: "fact_web_event", aggregation: "COUNT_DISTINCT", column: "munim_session_id",
              filters: [{ column: "event_name", op: "eq", value: "add_to_cart" }],
            },
          },
        },
        // Marginal, single-stage rates — each denominator is the PREVIOUS
        // stage, not sessions, so these are the L1 decomposition of
        // website_conversion_rate (see its drivers below) and the terms the
        // counterfactual funnel_revenue_exposure formula multiplies through.
        // cart_to_purchase_rate above spans cart→checkout→purchase combined —
        // kept as-is (real metric, used by funnel_revenue_exposure); these
        // four are the single-step breakdown of the same funnel.
        {
          name: "session_to_view_rate",
          displayName: "Session → Product View Rate (%)",
          formulaDescription: "COUNT(DISTINCT munim_session_id WHERE event_name='product_view') / COUNT(DISTINCT munim_session_id) × 100",
          unit: "%",
          baselineRule: "vs weekday-matched trailing period",
          spec: {
            kind: "ratio",
            numerator: {
              kind: "simple", table: "fact_web_event", aggregation: "COUNT_DISTINCT", column: "munim_session_id",
              filters: [{ column: "event_name", op: "eq", value: "product_view" }],
            },
            denominator: { kind: "simple", table: "fact_web_event", aggregation: "COUNT_DISTINCT", column: "munim_session_id" },
          },
        },
        {
          name: "view_to_cart_rate",
          displayName: "Product View → Add to Cart Rate (%)",
          formulaDescription: "COUNT(DISTINCT munim_session_id WHERE event_name='add_to_cart') / COUNT(DISTINCT munim_session_id WHERE event_name='product_view') × 100",
          unit: "%",
          baselineRule: "vs weekday-matched trailing period",
          spec: {
            kind: "ratio",
            numerator: {
              kind: "simple", table: "fact_web_event", aggregation: "COUNT_DISTINCT", column: "munim_session_id",
              filters: [{ column: "event_name", op: "eq", value: "add_to_cart" }],
            },
            denominator: {
              kind: "simple", table: "fact_web_event", aggregation: "COUNT_DISTINCT", column: "munim_session_id",
              filters: [{ column: "event_name", op: "eq", value: "product_view" }],
            },
          },
        },
        {
          name: "session_to_cart_rate",
          displayName: "Session → Add to Cart Rate (%)",
          formulaDescription: "COUNT(DISTINCT munim_session_id WHERE event_name='add_to_cart') / COUNT(DISTINCT munim_session_id) × 100 — the share of all sessions that add to cart",
          unit: "%",
          baselineRule: "vs weekday-matched trailing period",
          spec: {
            kind: "ratio",
            numerator: {
              kind: "simple", table: "fact_web_event", aggregation: "COUNT_DISTINCT", column: "munim_session_id",
              filters: [{ column: "event_name", op: "eq", value: "add_to_cart" }],
            },
            denominator: { kind: "simple", table: "fact_web_event", aggregation: "COUNT_DISTINCT", column: "munim_session_id" },
          },
        },
        {
          name: "cart_to_checkout_rate",
          displayName: "Add to Cart → Checkout Rate (%)",
          formulaDescription: "COUNT(DISTINCT munim_session_id WHERE event_name='checkout_start') / COUNT(DISTINCT munim_session_id WHERE event_name='add_to_cart') × 100",
          unit: "%",
          baselineRule: "vs weekday-matched trailing period",
          spec: {
            kind: "ratio",
            numerator: {
              kind: "simple", table: "fact_web_event", aggregation: "COUNT_DISTINCT", column: "munim_session_id",
              filters: [{ column: "event_name", op: "eq", value: "checkout_start" }],
            },
            denominator: {
              kind: "simple", table: "fact_web_event", aggregation: "COUNT_DISTINCT", column: "munim_session_id",
              filters: [{ column: "event_name", op: "eq", value: "add_to_cart" }],
            },
          },
        },
        {
          name: "checkout_to_purchase_rate",
          displayName: "Checkout → Purchase Rate (%)",
          formulaDescription: "COUNT(DISTINCT munim_session_id WHERE event_name='purchase') / COUNT(DISTINCT munim_session_id WHERE event_name='checkout_start') × 100",
          unit: "%",
          baselineRule: "vs weekday-matched trailing period",
          spec: {
            kind: "ratio",
            numerator: {
              kind: "simple", table: "fact_web_event", aggregation: "COUNT_DISTINCT", column: "munim_session_id",
              filters: [{ column: "event_name", op: "eq", value: "purchase" }],
            },
            denominator: {
              kind: "simple", table: "fact_web_event", aggregation: "COUNT_DISTINCT", column: "munim_session_id",
              filters: [{ column: "event_name", op: "eq", value: "checkout_start" }],
            },
          },
          // L1 decomposition of website_conversion_rate — see that metric's
          // drivers on this table for the full chain.
          drivers: [
            {
              table: "fact_site_probe_minute",
              metric: "site_uptime_pct",
              kind: "influence",
              direction: "inverse",
              relationship: "the last, highest-stakes step — a checkout-page outage during this window shows up here first",
            },
          ],
        },
        {
          name: "orders_per_purchasing_session",
          displayName: "Orders per Purchasing Session",
          formulaDescription:
            "COUNT(DISTINCT fact_order_line.order_id) / COUNT(DISTINCT fact_web_event.munim_session_id WHERE event_name='purchase'). Completes the revenue identity (sessions × conversion × orders_per_purchasing_session × AOV) — a purchasing session maps to exactly one order by construction in this dataset, so this reads exactly 1.0 for any window fully inside the 120-day Pixel tracking period (verified: 4,174 = 4,174 for a 7-day window). ALWAYS call with a date_range: fact_order_line's history runs the full ~540 days while fact_web_event only covers the last 120, so an UNSCOPED call divides all-time orders by 120-day-only purchase sessions and reads a meaningless ~4x inflated — that is a window-coverage artifact of comparing two tables with different natural history lengths, not a real multi-order-session finding. Kept as a real identity term because Shopify's own architecture allows a session to place more than one order — this metric is what would surface it if the business ever does.",
          unit: "orders/session",
          baselineRule: "expected ~1.0 — deviation is a data/window artifact, not a business signal, until multi-order sessions are a real pattern",
          spec: {
            kind: "ratio",
            numerator: { kind: "simple", table: "fact_order_line", aggregation: "COUNT_DISTINCT", column: "order_id" },
            denominator: {
              kind: "simple", table: "fact_web_event", aggregation: "COUNT_DISTINCT", column: "munim_session_id",
              filters: [{ column: "event_name", op: "eq", value: "purchase" }],
            },
          },
        },
        {
          name: "funnel_revenue_exposure",
          displayName: "Estimated Recoverable Exposure (₹)",
          formulaDescription:
            "COUNTERFACTUAL, per stage: eligible sessions (actual) × max(baseline stage rate − actual stage rate, 0) × the product of every LATER stage's baseline rate (through purchase) × baseline orders-per-purchasing-session × baseline AOV (fact_order_line.online_aov — the same AOV source the L0 revenue identity uses, never a different one). dimension=['stage'] ranks all four stages (session_to_view, view_to_cart, cart_to_checkout, checkout_to_purchase) independently — this is NOT additive: each stage's figure assumes every OTHER stage holds at its baseline rate, so summing two stages' figures double-counts the same eventual purchase. Use one stage's figure at a time, or normalize (stage's share ÷ sum of all stages') for a share-of-explained-gap read. dimension=['device_type'|'utm_source'|'new_vs_returning'|'landing_page'] instead breaks down ONE stage by segment — pass filters=[{column:'stage', value:...}] to pick which; landing_page is the session's OWN first-touched page_type (constant per session), not the raw per-event page_type column — filtering by the raw column would drop the session_start row that anchors 'eligible sessions' and break the funnel counts for any single page_type; defaults to checkout_to_purchase (the highest-stakes step) when no stage is named. new_vs_returning has THREE values (new/returning/unknown, not two) — a client_id first seen within the tracking window's first 7 days is 'unknown', not 'new': it could genuinely be a first visit, or a longtime visitor whose earlier history predates the 120-day Pixel window: no way to tell apart, so say so rather than guess. date_range.lastNDays sets the window (default 1 day). Call this an ESTIMATE on any card — it is recoverable exposure under a counterfactual, not guaranteed lost revenue.",
          unit: "INR",
          baselineRule: "0 = tracking its own trailing baseline; this metric IS the gap, expressed in ₹, labeled as an estimate",
          spec: { kind: "registry", fn: "funnel_revenue_exposure" },
          // Diagnostic child of the funnel's own marginal-rate chain — each
          // stage's exposure is directly downstream of that stage's own rate
          // (same relationship v4_trading_day.net_sales draws to
          // bills/avg_bill_value, just expressed as ₹ at risk instead of a
          // rate, and now genuinely per-stage rather than one collapsed rate).
          drivers: [
            {
              table: "fact_web_event",
              metric: "session_to_view_rate",
              kind: "component",
              direction: "inverse",
              relationship: "a falling rate here is the direct cause of rising session_to_view exposure",
            },
            {
              table: "fact_web_event",
              metric: "view_to_cart_rate",
              kind: "component",
              direction: "inverse",
              relationship: "a falling rate here is the direct cause of rising view_to_cart exposure",
            },
            {
              table: "fact_web_event",
              metric: "cart_to_checkout_rate",
              kind: "component",
              direction: "inverse",
              relationship: "a falling rate here is the direct cause of rising cart_to_checkout exposure",
            },
            {
              table: "fact_web_event",
              metric: "checkout_to_purchase_rate",
              kind: "component",
              direction: "inverse",
              relationship: "a falling rate here is the direct cause of rising checkout_to_purchase exposure — usually the largest ₹ figure since every upstream session has already survived the rest of the funnel",
            },
            {
              table: "fact_site_probe_minute",
              metric: "site_uptime_pct",
              kind: "influence",
              direction: "inverse",
              relationship: "a checkout-page outage window shows up here as a same-day conversion collapse for affected segments",
            },
          ],
        },
        {
          name: "funnel_stage_table",
          displayName: "Funnel Stage Table (Actual vs Baseline vs Impact)",
          formulaDescription:
            "The Web Flow board's RCA tile L1 table in full: for each of the 4 session→purchase stages " +
            "(session_to_view, view_to_cart, cart_to_checkout, checkout_to_purchase) — actualRatePct, " +
            "baselineRatePct (trailing 28 days), and impactInr (funnel_revenue_exposure's own per-stage " +
            "counterfactual, sign-flipped to read as a loss — negative when the stage underperforms its " +
            "baseline, exactly 0 when at or above it; not additive across stages, see funnel_revenue_exposure). " +
            "Same window discipline as net_sales_identity — date_range.lastNDays picks the actual window " +
            "(default 7); call both with the SAME date_range so the RCA tile's L0 and L1 tables read one " +
            "consistent period.",
          unit: "mixed (rates in %, impact in INR)",
          baselineRule: "IS the actual-vs-baseline comparison — not itself judged against a further baseline",
          spec: { kind: "registry", fn: "funnel_stage_table" },
        },
        // ── Journeys (web-flow:journeys, 2026-09-05) ──────────────────────
        // Session-level stage paths. Stage = the Pixel's own event names:
        // land (session_start), search (search_submitted), product
        // (product_view), cart (add_to_cart/remove_from_cart), checkout
        // (checkout_start/payment_attempt/purchase_failed), purchase. Events
        // inside a session are ordered by the funnel's LOGICAL rank, not
        // occurred_at — this dataset's timestamps are not sequenced within a
        // session (checkout precedes payment in only ~half of sessions), so
        // the clock only breaks ties. Which stages a session reached is real;
        // the order between them is imposed, and revisit loops are invisible.
        {
          name: "journey_path_sessions",
          displayName: "Journey Path Sessions (count)",
          formulaDescription:
            "Sessions per full stage path — dimension=['path'] returns the top 20 paths by sessions as 'land → product → cart → exit' strings ('exit' = ended without purchasing), no dimension = sessions in scope. Each session's events map to stages (land/search/product/cart/checkout/purchase) in logical funnel order with consecutive duplicate stages collapsed, so a stage counts once per session. filters=[{column:'event', value:<event or 'a,b'>}] (up to 3 events, AND) keeps only the SEGMENT — sessions containing all of them; event names are the raw event_name values plus the column-derived segments search_suggestion_click (search_submitted with suggestion_clicked=1), search_without_suggestions (suggestions_shown=0), client_error (any event with had_error=1), payment_retry (payment_attempt #2), payment_failed_technical (gateway_timeout/network_error) and payment_failed_card_auth (card_declined/insufficient_funds/otp_timeout). date_range.lastNDays ∈ {7, 14, 28} (default 7), ending at the latest tracked date; computed on fact_web_event rows directly, never the native_* hourly mirrors.",
          unit: "sessions",
          baselineRule: "share of sessions in the same window (a composition, not a trend) — compare the same path's share across 7/14/28-day windows",
          spec: { kind: "registry", fn: "journey_path_sessions" },
        },
        {
          name: "journey_stage_transitions",
          displayName: "Journey Stage Transitions (sessions)",
          formulaDescription:
            "Distinct sessions per stage → next-stage step over the same collapsed stage paths journey_path_sessions uses — dimension=['from_stage','to_stage'] is the Sankey's links (to_stage='exit' = the session ended there without purchasing); a session that repeats a step counts once on it. Same event filter and 7/14/28-day windows as journey_path_sessions.",
          unit: "sessions",
          baselineRule: "vs the same step in the prior window of equal length",
          spec: { kind: "registry", fn: "journey_stage_transitions" },
        },
        {
          name: "journey_event_purchase_rate",
          displayName: "Purchase Rate With vs Without an Event (%)",
          formulaDescription:
            "Sessions with a Pixel purchase ÷ sessions × 100, split by whether the session contained the segment in filters=[{column:'event', value:<event or 'a,b'>}] (up to 3 events, AND — required). dimension=['contains_event'] returns a 'with' and a 'without' row; no dimension returns the 'with' rate. An ASSOCIATION between the event(s) and buying — never a lift caused by them. Same 7/14/28-day windows and event names as journey_path_sessions.",
          unit: "%",
          baselineRule: "the 'without' row is the comparison — read the gap in pp, never as a causal lift",
          spec: { kind: "registry", fn: "journey_event_purchase_rate" },
        },
        {
          name: "journey_event_reach",
          displayName: "Event Reach (% of sessions)",
          formulaDescription:
            "Sessions containing ALL of the segment's events (filters=[{column:'event', value:<event or 'a,b'>}], up to 3, AND — required) ÷ all sessions in the window × 100. No dimensions. Same 7/14/28-day windows and event names as journey_path_sessions.",
          unit: "%",
          baselineRule: "vs the same segment's reach in the prior window of equal length",
          spec: { kind: "registry", fn: "journey_event_reach" },
        },
        {
          name: "search_query_sessions",
          displayName: "Search Sessions (count)",
          formulaDescription: "COUNT of distinct sessions that searched this query in the window (session grain) — the denominator search_to_cart_rate/search_to_purchase_rate/search_post_search_view_rate all divide by, so this table's volume column and its rate columns read from one computation. Group by search_query; date_range.lastNDays sets the window (default 7).",
          unit: "sessions",
          baselineRule: "vs the same query's own trailing period",
          spec: { kind: "registry", fn: "search_query_sessions" },
        },
        {
          name: "search_post_search_view_rate",
          displayName: "Post-Search Product-View Rate (%)",
          formulaDescription: "% of a query's search sessions with a product_view AFTERWARD in the same session. NOT a results-page click-through rate — no results-page impression/click events exist in this dataset, so which displayed result (if any) was clicked cannot be proven; this measures real post-search behavior instead, a weaker but honest claim. (Autocomplete SUGGESTION clicks ARE captured — see search_suggestion_ctr — but that is the dropdown, not the results list.) Group by search_query. With no dimension: the rate across the queries in scope, recomputed as SUM(those sessions) / SUM(search sessions) × 100 — never a sum of per-query rates.",
          unit: "%",
          baselineRule: "vs the same query's own trailing period",
          spec: { kind: "registry", fn: "search_post_search_view_rate" },
        },
        {
          name: "search_to_cart_rate",
          displayName: "Search → Cart Rate (%)",
          formulaDescription: "% of a query's search sessions with an add_to_cart afterward, same session. Group by search_query. With no dimension: the rate across the queries in scope, recomputed as SUM(those sessions) / SUM(search sessions) × 100 — never a sum of per-query rates.",
          unit: "%",
          baselineRule: "vs the same query's own trailing period",
          spec: { kind: "registry", fn: "search_to_cart_rate" },
        },
        {
          name: "search_to_purchase_rate",
          displayName: "Search → Purchase Rate (%)",
          formulaDescription: "% of a query's search sessions with a purchase afterward, same session. Group by search_query. With no dimension: the rate across the queries in scope, recomputed as SUM(those sessions) / SUM(search sessions) × 100 — never a sum of per-query rates.",
          unit: "%",
          baselineRule: "vs the same query's own trailing period",
          spec: { kind: "registry", fn: "search_to_purchase_rate" },
        },
        {
          name: "search_revenue_exposure",
          displayName: "Search Estimated Recoverable Exposure (₹)",
          formulaDescription: "This query's search_to_purchase_rate gap vs its OWN trailing 28-day baseline, × search sessions in the window, × baseline AOV (fact_order_line.online_aov). Positive only. ESTIMATE, not guaranteed lost revenue — same discipline as funnel_revenue_exposure. Group by search_query.",
          unit: "INR",
          baselineRule: "0 = tracking its own trailing baseline; this metric IS the gap, expressed in ₹",
          spec: { kind: "registry", fn: "search_revenue_exposure" },
        },
        {
          name: "search_suggestion_ctr",
          displayName: "Search Suggestion CTR (%)",
          formulaDescription: "Sessions that clicked an autocomplete SUGGESTION / sessions that were shown suggestions × 100, per query — read from the suggestions_shown / suggestion_clicked columns on search_submitted rows (session grain: a session searching the same query twice counts once). This measures the autocomplete dropdown SPECIFICALLY. It is NOT a results-page click-through rate — whether a listing on the results page was clicked is still not captured in this dataset (search_post_search_view_rate is the behavioural proxy for that). A low value on a query means the dropdown had nothing worth clicking (zero-result queries sit far below the rest by construction of the data); it does not by itself say the results page was bad. Group by search_query; date_range.lastNDays sets the window (default 7). With no dimension: the CTR across the queries in scope, recomputed as SUM(sessions that clicked) / SUM(sessions shown suggestions) × 100.",
          unit: "%",
          baselineRule: "vs the population median across queries in the same window (search_query_diagnosis uses 0.75 × median as its 'low' line)",
          spec: { kind: "registry", fn: "search_suggestion_ctr" },
        },
        {
          name: "search_query_diagnosis",
          displayName: "Search Query Diagnosis",
          formulaDescription: "Per-query classification by the FIRST funnel stage that fails, returned as a numeric code with the label available as the 'diagnosis' dimension: 1 assortment_relevance_gap (zero-result rate ≥ 50% — there is nothing to show); 2 suggestions_relevance_problem (results shown, but search_suggestion_ctr < 0.75 × the population median); 3 product_pricing_proposition_problem (suggestions clicked fine, but search_to_cart_rate < 0.75 × median); 4 checkout_payment_problem (carted fine, but post-search cart→purchase < 0.75 × median — a checkout/payment issue, not a search one); 0 performing_well (every stage healthy); 5 insufficient_evidence (< 30 search sessions in the window — do not read a diagnosis into it). Medians are over every query clearing the evidence floor in the SAME window, computed BEFORE any search_query filter, so a single-query call is judged against the population, not itself. dimension=['search_query'] or ['search_query','diagnosis'] → the code per query; dimension=['diagnosis'] alone → the COUNT of queries in each bucket (codes are never summed); a single search_query filter with no dimension → that query's code. Filter by diagnosis label to list one bucket's queries. The ₹ column for this table is search_revenue_exposure — not duplicated here. date_range.lastNDays sets the window (default 7; 30 is less noisy for the rate stages).",
          unit: "code",
          baselineRule: "n/a — a classification; 0 = performing well",
          spec: { kind: "registry", fn: "search_query_diagnosis" },
          drivers: [
            { table: "fact_web_event", metric: "search_suggestion_ctr", kind: "influence", direction: "inverse",
              relationship: "a low suggestion CTR is what classifies a query as a suggestions/relevance problem (code 2)" },
            { table: "fact_web_event", metric: "search_to_cart_rate", kind: "influence", direction: "inverse",
              relationship: "a low search→cart rate with healthy suggestions is what classifies a query as a product/pricing/proposition problem (code 3)" },
            { table: "fact_web_event", metric: "search_revenue_exposure", kind: "influence", direction: "same",
              relationship: "the ₹ at stake for the query this diagnosis names — rank the diagnosed queries by it" },
          ],
        },
        // ── Technical experience ───────────────────────────────────────────────
        {
          name: "mobile_page_load_percentile",
          displayName: "Page Load Percentile (ms)",
          formulaDescription: "QUANTILE(page_load_ms) — filters=[{column:'percentile', value:'median'|'p75'|'p95'}], default p75; never AVG (an average hides the slow tail a real shopper feels). Covers every device unless filtered — the 'mobile_' prefix names the domain, not a baked-in device filter; pass filters=[{column:'device_type', value:'mobile'}] for mobile only. dimension=['browser'|'os'|'device_type'|'utm_source'|'event_name'|'page_type'] finds the slowest segment by comparison. date_range.lastNDays narrows the window (default: whole 120-day tracked window).",
          unit: "ms",
          baselineRule: "vs the same percentile over the trailing period",
          spec: { kind: "registry", fn: "mobile_page_load_percentile" },
        },
        {
          name: "mobile_interaction_latency_percentile",
          displayName: "Tap-Response Latency Percentile (ms)",
          formulaDescription: "QUANTILE(interaction_latency_ms) over the rows that carry it — add_to_cart / checkout_start / payment_attempt only; every other event is null and excluded, never read as 0. Same percentile filter and dimensions as mobile_page_load_percentile (plus event_name to compare the three tap moments).",
          unit: "ms",
          baselineRule: "vs the same percentile over the trailing period",
          spec: { kind: "registry", fn: "mobile_interaction_latency_percentile" },
        },
        {
          name: "mobile_error_session_rate",
          displayName: "Sessions with an Error (%)",
          formulaDescription: "sessions with at least one had_error=1 event / sessions × 100 — session grain, so a session with three failing taps counts once. dimension=['browser'|'os'|'device_type'|'utm_source'] shows where errors concentrate. Compare with fact_site_probe_minute.site_uptime_pct: a spike here with a clean probe is a client-side problem, not an outage.",
          unit: "%",
          baselineRule: "vs weekday-matched trailing period",
          spec: { kind: "registry", fn: "mobile_error_session_rate" },
        },
        {
          name: "mobile_error_segment_conversion_rate",
          displayName: "Conversion Rate by Error Segment (%)",
          formulaDescription: "purchasing sessions / sessions × 100 for sessions WITH an error vs WITHOUT — dimension=['had_error'] returns both rows (1 = had an error), or filters=[{column:'had_error', value:1}] picks one. ASSOCIATION only: sessions that hit an error converted at this rate; nothing here proves the error caused the abandonment (same caveat product_journey_role carries).",
          unit: "%",
          baselineRule: "compare the had_error=1 row against the had_error=0 row, not against a floor",
          spec: { kind: "registry", fn: "mobile_error_segment_conversion_rate" },
        },
        {
          name: "mobile_conversion_loss",
          displayName: "Conversion Loss Associated with Errors (pp)",
          formulaDescription: "conversion_rate(sessions WITHOUT an error) − conversion_rate(sessions WITH an error), in percentage points, per slice from ONE session frame — never a difference of two separately-summed rates. Positive = error sessions convert worse. This is the 'conversion loss associated with poor experience' figure and it is an ASSOCIATION, not a causal claim — say 'sessions with an error converted X pp lower', never 'errors cost X pp'. dimension=['browser'|'os'|'device_type'|'utm_source'].",
          unit: "pp",
          baselineRule: "0 = error sessions convert no worse; this metric IS the gap",
          spec: { kind: "registry", fn: "mobile_conversion_loss" },
        },
        // ── Mobile experience as PERIOD ROWS (the L0 Daily Metrics tile's shape:
        // periods down, metrics across). Each is the matching window metric
        // above re-run per calendar day, then the MEAN of daily values per
        // period — never a differently-computed blended figure, so the
        // 'yesterday' row equals the window metric at lastNDays=1 exactly.
        // Periods: yesterday (latest complete tracked day) / last_7d_avg /
        // last_30d_avg / last_month_avg (prior calendar month) /
        // current_month_avg (month-to-date) / last_same_weekday (the single
        // prior occurrence of the weekday, as_of − 7d).
        {
          name: "mobile_error_session_rate_by_period",
          displayName: "Sessions with an Error by Period (%)",
          formulaDescription: "mobile_error_session_rate (sessions with ≥1 had_error=1 event / sessions × 100) computed per calendar day, then the MEAN of the daily values over each period. dimension=['period'] returns all six rows: yesterday, last_7d_avg, last_30d_avg, last_month_avg, current_month_avg, last_same_weekday; filters=[{column:'period', value:...}] picks one. Period is the ONLY grouping — segment by FILTER (device_type/browser/os/utm_source), e.g. filters=[{column:'device_type', value:'mobile'}] for the mobile-only tile. With neither a period dimension nor a period filter the metric refuses (there is no honest single number to return). date_range.lastNDays shifts the anchor day back, web_kpi_baseline's convention.",
          unit: "%",
          baselineRule: "compare the yesterday row against the 7d / 30d / last-month rows on the same tile",
          spec: { kind: "registry", fn: "mobile_error_session_rate_by_period" },
          extraDimensions: ["period"],
        },
        {
          name: "mobile_page_load_p75_by_period",
          displayName: "Page Load p75 by Period (ms)",
          formulaDescription: "The daily p75 of page_load_ms, then the MEAN of the daily p75s over each period (a mean of daily percentiles — never an average load time, which hides the slow tail). Same periods, filters and refusal rule as mobile_error_session_rate_by_period. For a single blended-window p75 use mobile_page_load_percentile with date_range instead.",
          unit: "ms",
          baselineRule: "compare the yesterday row against the 7d / 30d / last-month rows on the same tile",
          spec: { kind: "registry", fn: "mobile_page_load_p75_by_period" },
          extraDimensions: ["period"],
        },
        {
          name: "mobile_interaction_latency_median_by_period",
          displayName: "Tap-Response Latency Median by Period (ms)",
          formulaDescription: "The daily median of interaction_latency_ms over the rows that carry it (add_to_cart / checkout_start / payment_attempt), then the MEAN of the daily medians over each period. Same periods, filters and refusal rule as mobile_error_session_rate_by_period.",
          unit: "ms",
          baselineRule: "compare the yesterday row against the 7d / 30d / last-month rows on the same tile",
          spec: { kind: "registry", fn: "mobile_interaction_latency_median_by_period" },
          extraDimensions: ["period"],
        },
        {
          name: "mobile_conversion_loss_by_period",
          displayName: "Conversion Loss Associated with Errors by Period (pp)",
          formulaDescription: "mobile_conversion_loss (conversion of sessions WITHOUT an error − conversion of sessions WITH an error, pp) computed per calendar day from the same session frame, then the MEAN of the daily gaps over each period; a day with no errored sessions has no gap and is left out, never read as 0. ASSOCIATION, not causation — same wording rule as mobile_conversion_loss. Same periods, filters and refusal rule as mobile_error_session_rate_by_period.",
          unit: "pp",
          baselineRule: "0 = error sessions convert no worse; compare rows on the same tile",
          spec: { kind: "registry", fn: "mobile_conversion_loss_by_period" },
          extraDimensions: ["period"],
        },
        // ── Payment funnel: checkout_sessions (payment page reached) → attempted → failed → retried → purchase_sessions (completed) ──
        // Stage counts are plain COUNT_DISTINCT specs, same shape as the funnel
        // metrics above; only the by-segment failure rate and the exposure
        // estimate need a registry function. 'Payment page reached' IS
        // checkout_sessions and 'payment completed' IS purchase_sessions —
        // both already registered above, not duplicated here.
        {
          name: "payment_attempt_sessions",
          displayName: "Sessions that Attempted Payment",
          formulaDescription: "COUNT(DISTINCT munim_session_id) WHERE event_name='payment_attempt'. Payment funnel stage 2 (stage 1 = checkout_sessions, the payment page reached; stage 5 = purchase_sessions, completed).",
          unit: "sessions",
          baselineRule: "vs weekday-matched trailing period",
          spec: {
            kind: "simple", table: "fact_web_event", aggregation: "COUNT_DISTINCT", column: "munim_session_id",
            filters: [{ column: "event_name", op: "eq", value: "payment_attempt" }],
          },
        },
        {
          name: "payment_failed_sessions",
          displayName: "Sessions with a Failed Payment",
          formulaDescription: "COUNT(DISTINCT munim_session_id) WHERE event_name='purchase_failed'. Includes sessions whose FIRST attempt failed and then retried successfully — a failed session is not necessarily a lost session (see payment_retry_sessions).",
          unit: "sessions",
          baselineRule: "vs weekday-matched trailing period",
          spec: {
            kind: "simple", table: "fact_web_event", aggregation: "COUNT_DISTINCT", column: "munim_session_id",
            filters: [{ column: "event_name", op: "eq", value: "purchase_failed" }],
          },
        },
        {
          name: "payment_retry_sessions",
          displayName: "Sessions that Retried Payment",
          formulaDescription: "COUNT(DISTINCT munim_session_id) WHERE event_name='payment_attempt' AND payment_attempt_number >= 2 — sessions whose first attempt failed and who tried again.",
          unit: "sessions",
          baselineRule: "vs weekday-matched trailing period",
          spec: {
            kind: "simple", table: "fact_web_event", aggregation: "COUNT_DISTINCT", column: "munim_session_id",
            filters: [
              { column: "event_name", op: "eq", value: "payment_attempt" },
              { column: "payment_attempt_number", op: "gte", value: 2 },
            ],
          },
        },
        {
          name: "checkout_to_payment_rate",
          displayName: "Checkout → Payment Attempt Rate (%)",
          formulaDescription: "COUNT(DISTINCT munim_session_id WHERE event_name='payment_attempt') / COUNT(DISTINCT munim_session_id WHERE event_name='checkout_start') × 100 — how many sessions that reached the payment page actually tried to pay.",
          unit: "%",
          baselineRule: "vs weekday-matched trailing period",
          spec: {
            kind: "ratio",
            numerator: {
              kind: "simple", table: "fact_web_event", aggregation: "COUNT_DISTINCT", column: "munim_session_id",
              filters: [{ column: "event_name", op: "eq", value: "payment_attempt" }],
            },
            denominator: {
              kind: "simple", table: "fact_web_event", aggregation: "COUNT_DISTINCT", column: "munim_session_id",
              filters: [{ column: "event_name", op: "eq", value: "checkout_start" }],
            },
          },
        },
        {
          name: "payment_success_rate",
          displayName: "Payment Attempt → Purchase Rate (%)",
          formulaDescription: "COUNT(DISTINCT munim_session_id WHERE event_name='purchase') / COUNT(DISTINCT munim_session_id WHERE event_name='payment_attempt') × 100 — session grain: a session that failed once and then succeeded on retry counts as a success.",
          unit: "%",
          baselineRule: "vs weekday-matched trailing period",
          spec: {
            kind: "ratio",
            numerator: {
              kind: "simple", table: "fact_web_event", aggregation: "COUNT_DISTINCT", column: "munim_session_id",
              filters: [{ column: "event_name", op: "eq", value: "purchase" }],
            },
            denominator: {
              kind: "simple", table: "fact_web_event", aggregation: "COUNT_DISTINCT", column: "munim_session_id",
              filters: [{ column: "event_name", op: "eq", value: "payment_attempt" }],
            },
          },
        },
        {
          name: "payment_failure_rate",
          displayName: "Payment Failure Rate, Sessions (%)",
          formulaDescription: "COUNT(DISTINCT munim_session_id WHERE event_name='purchase_failed') / COUNT(DISTINCT munim_session_id WHERE event_name='payment_attempt') × 100 — session grain (any failed attempt). For the attempt-grain rate by gateway/method/reason use payment_failure_rate_by_segment.",
          unit: "%",
          baselineRule: "vs weekday-matched trailing period",
          spec: {
            kind: "ratio",
            numerator: {
              kind: "simple", table: "fact_web_event", aggregation: "COUNT_DISTINCT", column: "munim_session_id",
              filters: [{ column: "event_name", op: "eq", value: "purchase_failed" }],
            },
            denominator: {
              kind: "simple", table: "fact_web_event", aggregation: "COUNT_DISTINCT", column: "munim_session_id",
              filters: [{ column: "event_name", op: "eq", value: "payment_attempt" }],
            },
          },
        },
        {
          name: "payment_failure_rate_by_segment",
          displayName: "Payment Failure Rate by Segment (%)",
          formulaDescription: "failed payment attempts / ALL payment attempts × 100 at ATTEMPT grain (a retrying session contributes two attempts, so this can differ from the session-grain payment_failure_rate). dimension=['payment_gateway'|'payment_method'|'device_type'|'browser'|'os'] compares segments; dimension=['failure_reason'] splits the SAME overall rate by reason — each row is attempts failing for that reason / ALL attempts, so the rows sum to the overall rate (never 'share of failures', which would hide how many attempts failed at all). A failure_reason filter likewise keeps every attempt in the denominator.",
          unit: "%",
          baselineRule: "vs the segment's own trailing period",
          spec: { kind: "registry", fn: "payment_failure_rate_by_segment" },
        },
        {
          name: "payment_revenue_exposure",
          displayName: "Payment Step Estimated Recoverable Exposure (₹)",
          formulaDescription: "COUNTERFACTUAL for the payment_attempt → purchase step specifically: sessions that attempted payment (actual) × max(trailing-28-day baseline attempt-to-purchase rate − actual rate, 0) × baseline orders-per-purchasing-session × baseline AOV (fact_order_line.online_aov, same window — the same AOV source funnel_revenue_exposure uses). Positive only. One step NARROWER than funnel_revenue_exposure's checkout_to_purchase stage (which starts at checkout_start), so comparing the two isolates how much of the checkout-stage gap sits in payment itself vs in getting from the payment page to an attempt. dimension=['payment_gateway'|'payment_method'|'device_type'] breaks it down per segment against ITS OWN baseline rate. date_range.lastNDays sets the window (default 1 day). Call this an ESTIMATE on any card.",
          unit: "INR",
          baselineRule: "0 = tracking its own trailing baseline; this metric IS the gap, expressed in ₹, labeled as an estimate",
          spec: { kind: "registry", fn: "payment_revenue_exposure" },
          drivers: [
            {
              table: "fact_web_event",
              metric: "payment_failure_rate_by_segment",
              kind: "influence",
              direction: "same",
              relationship: "a rising attempt-grain failure rate is the direct mechanism behind rising payment-step exposure — split it by payment_gateway/failure_reason to name the culprit",
            },
            {
              table: "fact_site_probe_minute",
              metric: "site_uptime_pct",
              kind: "influence",
              direction: "inverse",
              relationship: "a checkout-page outage window shows up here as a same-day collapse in attempt-to-purchase rate",
            },
          ],
        },
        // ── Payments as PERIOD ROWS — same shape and period keys as the mobile
        // *_by_period metrics above (see that comment). Per-gateway columns are
        // each gateway's OWN rate, never blended with an 'all gateways' figure
        // (a gateway compared against an average that includes itself is a
        // weak comparison); the two stage rates are OVERALL by design.
        {
          name: "payment_failure_rate_by_period",
          displayName: "Payment Failure Rate by Period (%)",
          formulaDescription: "payment_failure_rate_by_segment's attempt-grain failure rate (failed attempts / all attempts × 100) computed per calendar day, then the MEAN of the daily values over each period. dimension=['period','payment_gateway'] returns one row per period × gateway (Razorpay / PayU / Stripe / CCAvenue), each gateway's OWN daily rate — the per-gateway columns of the Payments tile; dimension=['period'] alone is the overall rate. Periods: yesterday, last_7d_avg, last_30d_avg, last_month_avg, current_month_avg, last_same_weekday (the actual prior occurrence of the weekday, as_of − 7d — a single reference day, not a median). Filters: payment_gateway / payment_method / device_type / browser / os, and period. Refuses with neither a period dimension nor a period filter. NOTE on day-level rows (yesterday, last_same_weekday): a single day's rate for a small gateway (CCAvenue ≈ 5% of attempts, ~30/day) is noisy — read those rows as indicative and lean on the 7d/30d rows.",
          unit: "%",
          baselineRule: "compare each gateway's yesterday row against its own 7d / 30d / last-month rows — never against the all-gateway figure",
          spec: { kind: "registry", fn: "payment_failure_rate_by_period" },
          extraDimensions: ["period"],
        },
        {
          name: "payment_attempt_to_purchase_rate_by_period",
          displayName: "Payment Attempt → Purchase Rate by Period (%)",
          formulaDescription: "payment_success_rate's definition (sessions that purchased / sessions that attempted payment × 100, session grain — a retry that succeeds counts as a success) computed per calendar day, then the MEAN of the daily values over each period; dimension=['period'] returns all six rows. OVERALL across gateways by design (not per gateway, for now) — filter by device_type/browser/os for a segment; a payment_gateway filter is refused rather than silently ignored. Same period keys and refusal rule as payment_failure_rate_by_period.",
          unit: "%",
          baselineRule: "compare the yesterday row against the 7d / 30d / last-month rows on the same tile",
          spec: { kind: "registry", fn: "payment_attempt_to_purchase_rate_by_period" },
          extraDimensions: ["period"],
        },
        {
          name: "checkout_to_purchase_rate_by_period",
          displayName: "Checkout → Purchase Rate by Period (%)",
          formulaDescription: "checkout_to_purchase_rate's definition (sessions that purchased / sessions that reached checkout_start × 100) computed per calendar day, then the MEAN of the daily values over each period; dimension=['period'] returns all six rows. OVERALL across gateways by design; device_type/browser/os filters only. Same period keys and refusal rule as payment_failure_rate_by_period.",
          unit: "%",
          baselineRule: "compare the yesterday row against the 7d / 30d / last-month rows on the same tile",
          spec: { kind: "registry", fn: "checkout_to_purchase_rate_by_period" },
          extraDimensions: ["period"],
        },
        // ── Payment sub-funnel: checkout_start → payment_attempt → outcome,
        // each stage vs its OWN baseline (2026-09-03, replaces the single
        // blended attempt→purchase number the business owner flagged as too
        // coarse). No "reached gateway page" / "entered card details" event
        // exists in this data — payment_attempt is one instrumented moment
        // bundling all three; see payment_funnel_stage_sessions's
        // formulaDescription for the full stage list and the residual
        // limitation (a session that never reached the gateway and one whose
        // gateway page failed to load are indistinguishable — both are just
        // "no payment_attempt event").
        {
          name: "payment_funnel_stage_sessions",
          displayName: "Payment Funnel — Sessions by Stage (count)",
          formulaDescription: "Sessions reaching each stage of the checkout_start → payment_attempt → outcome sub-funnel: checkout_started (checkout_start event), payment_attempted (payment_attempt event, FIRST attempt only), first_attempt_succeeded / first_attempt_failed_technical (failure_reason in gateway_timeout, network_error) / first_attempt_failed_card_auth (failure_reason in card_declined, insufficient_funds, otp_timeout) — a mutually exclusive partition of payment_attempted by the first attempt's own outcome — recovered_via_retry (first-attempt failures where a retry, payment_attempt_number=2, then purchased), and purchase_completed (first_attempt_succeeded + recovered_via_retry, the same total payment_attempt_to_purchase_rate_by_period already counts as success, decomposed). dimension=['stage'] for all 7 rows. NOT additive across stages — purchase_completed overlaps first_attempt_succeeded and recovered_via_retry by construction. One value per stage with no total across stages: needs dimension=['stage'] or a filter on one stage.",
          unit: "count",
          baselineRule: "n/a — raw counts; see payment_funnel_stage_gap for the baseline comparison",
          spec: { kind: "registry", fn: "payment_funnel_stage_sessions" },
        },
        {
          name: "payment_funnel_stage_rate",
          displayName: "Payment Funnel — Stage Rate (%)",
          formulaDescription: "Each stage's own rate: sessions / that stage's own eligible base × 100 — payment_attempted over checkout_started; first_attempt_succeeded / first_attempt_failed_technical / first_attempt_failed_card_auth / purchase_completed over payment_attempted; recovered_via_retry over first-attempt failures only (first_attempt_failed_technical + first_attempt_failed_card_auth). Same 7 stages as payment_funnel_stage_sessions. One value per stage with no total across stages: needs dimension=['stage'] or a filter on one stage.",
          unit: "%",
          baselineRule: "vs this SAME stage's own trailing baseline — see payment_funnel_stage_baseline_rate / payment_funnel_stage_gap, never a blended cross-stage rate",
          spec: { kind: "registry", fn: "payment_funnel_stage_rate" },
        },
        {
          name: "payment_funnel_stage_baseline_rate",
          displayName: "Payment Funnel — Stage Baseline Rate (%)",
          formulaDescription: "payment_funnel_stage_rate's identical ratio, computed over the trailing 28 days (BASELINE_TRAILING_DAYS) immediately before the actual window — each stage's own history, never an all-stages blended baseline. One value per stage with no total across stages: needs dimension=['stage'] or a filter on one stage.",
          unit: "%",
          baselineRule: "this IS the baseline row for payment_funnel_stage_rate",
          role: "reference",
          spec: { kind: "registry", fn: "payment_funnel_stage_baseline_rate" },
        },
        {
          name: "payment_funnel_stage_gap",
          displayName: "Payment Funnel — Stage vs Baseline (pp)",
          formulaDescription: "payment_funnel_stage_rate − payment_funnel_stage_baseline_rate, in percentage points, SIGN-FLIPPED for first_attempt_failed_technical / first_attempt_failed_card_auth so the MOST NEGATIVE value across every stage row always names the worst-performing stage regardless of whether that stage's healthy direction is up or down. dimension=['stage'], sort ascending, to find it — this is the mechanism for highlighting ONE worst stage instead of a single blended attempt→purchase rate. One value per stage with no total across stages: needs dimension=['stage'] or a filter on one stage.",
          unit: "pp",
          baselineRule: "0 = tracking its own trailing baseline; this metric IS the gap",
          spec: { kind: "registry", fn: "payment_funnel_stage_gap" },
          drivers: [
            {
              table: "fact_web_event",
              metric: "payment_failure_rate_by_segment",
              kind: "influence",
              direction: "same",
              relationship: "a rising attempt-grain failure rate for a gateway/method shows up here as a widening first_attempt_failed_technical or first_attempt_failed_card_auth gap",
            },
          ],
        },
      ],
    },

    fact_web_event_item: {
      name: "fact_web_event_item",
      layer: "raw",
      refresh: "hourly",
      description: "Child of fact_web_event — one row per event × SKU (a cart/checkout event can touch several SKUs; a product_view carries exactly one).",
      grain: "one row per event × SKU",
      useWhen:
        "Which SKUs were viewed/added/removed/purchased. Join to fact_web_event on event_id for session/device/source context, or to products (dim_sku) on sku_id for category/price attributes. item_action distinguishes the funnel stage the SKU appeared at — 'purchased' is Pixel-observed (see fact_web_event's caveat); for authoritative purchased SKUs use fact_order_line instead.",
      realSource: "data/v3/fact_web_event_item.parquet",
      dateColumn: null,
      dimensions: ["sku_id", "item_action"],
      columns: [
        { name: "event_id", type: "string", meaning: "FK to fact_web_event.event_id" },
        { name: "line_sequence", type: "number", meaning: "Order of this SKU within the event, starting at 1" },
        { name: "sku_id", type: "string", meaning: "FK to products.sku_id" },
        { name: "quantity", type: "number", meaning: "Quantity implied at this funnel stage (1 unless a later order line says otherwise)" },
        { name: "unit_price", type: "number", meaning: "List price at the time, INR" },
        { name: "line_value", type: "number", meaning: "quantity × unit_price, INR" },
        {
          name: "item_action", type: "enum", meaning: "Funnel stage this row represents",
          enumValues: ["viewed", "added", "removed", "purchased"],
        },
      ],
      metrics: [
        {
          name: "sku_views",
          displayName: "SKU Views",
          formulaDescription: "COUNT(*) WHERE item_action='viewed', grouped by sku_id",
          unit: "views",
          baselineRule: "vs weekday-matched trailing period",
          spec: {
            kind: "simple", table: "fact_web_event_item", aggregation: "COUNT", column: "sku_id",
            filters: [{ column: "item_action", op: "eq", value: "viewed" }],
          },
        },
        {
          name: "sku_add_to_carts",
          displayName: "SKU Add-to-Carts",
          formulaDescription: "COUNT(*) WHERE item_action='added', grouped by sku_id",
          unit: "add-to-carts",
          baselineRule: "vs weekday-matched trailing period",
          spec: {
            kind: "simple", table: "fact_web_event_item", aggregation: "COUNT", column: "sku_id",
            filters: [{ column: "item_action", op: "eq", value: "added" }],
          },
        },
        {
          name: "product_journey_role",
          displayName: "Product Journey Role (sessions)",
          formulaDescription:
            "COUNT of sessions where a SKU played role ∈ {entry, cart_initiator, direct_purchase, substitute} — entry/cart_initiator are the first-touched SKU per session by event timestamp; substitute is viewed/added in a session that purchased a DIFFERENT sku. Group/filter by sku_id and/or role.",
          unit: "sessions",
          baselineRule: "n/a — a role composition count, not a trend metric",
          spec: { kind: "registry", fn: "product_journey_role" },
          // Journey ASSOCIATION only — the doc is explicit that this event
          // model proves "viewed/present during a converting session", never
          // "caused the conversion" (that needs a randomized experiment).
          // Never let this metric's prose claim causal influence.
        },
        {
          name: "product_stock_context",
          displayName: "Product Touches by Stock Status",
          formulaDescription:
            "COUNT of event-item touches (viewed/added/purchased) by network stock_status ∈ {in_stock, out_of_stock, unknown}, resolved via an AS-OF join to inventory_snapshot — the latest snapshot dated AT OR BEFORE the event's own date, per SKU, never the current/latest snapshot applied retroactively (that would falsely label a SKU 'out of stock' for a view from months before it ever ran out). 'unknown' means no snapshot exists that early — never silently treated as either. Network-wide stock (summed across stores) since web orders fulfil from that shared pool, not a separate web warehouse. Group/filter by sku_id, item_action, and/or stock_status.",
          unit: "touches",
          baselineRule: "n/a — a stock-status composition count, not a trend metric",
          spec: { kind: "registry", fn: "product_stock_context" },
        },
        {
          name: "sku_entry_sessions",
          displayName: "Entry Sessions (per SKU)",
          formulaDescription: "COUNT of sessions where this SKU was the first product viewed — real first-touch by event timestamp. Group by sku_id (per-SKU) or category (additive rollup — safe, this is a count).",
          unit: "sessions",
          baselineRule: "vs weekday-matched trailing period",
          spec: { kind: "registry", fn: "sku_entry_sessions" },
        },
        {
          name: "sku_view_to_cart_rate",
          displayName: "View → Cart Rate (per SKU) (%)",
          formulaDescription: "adds / views × 100, per SKU. sku_id only — a rate is never grouped by category (that would sum rates across SKUs); filter by category to scope to one category's SKUs instead. With no dimension: the rate of the SKUs in scope, recomputed as SUM(adds) / SUM(views) × 100 (every SKU, or the category / SKU filtered to) — never a sum of per-SKU rates.",
          unit: "%",
          baselineRule: "vs the SKU's own trailing period",
          spec: { kind: "registry", fn: "sku_view_to_cart_rate" },
        },
        {
          name: "sku_cart_to_purchase_rate",
          displayName: "Cart → Purchase Rate (per SKU) (%)",
          formulaDescription: "purchases / adds × 100, per SKU. sku_id only, same reason as sku_view_to_cart_rate. With no dimension: the rate of the SKUs in scope, recomputed as SUM(purchases) / SUM(adds) × 100 — never a sum of per-SKU rates.",
          unit: "%",
          baselineRule: "vs the SKU's own category median (see sku_purchase_rate_vs_category_gap)",
          spec: { kind: "registry", fn: "sku_cart_to_purchase_rate" },
        },
        {
          name: "sku_purchase_rate_vs_category_gap",
          displayName: "Purchase Rate vs Category (pp)",
          formulaDescription: "This SKU's cart_to_purchase_rate minus its OWN category's median rate — an in-category benchmark (categories convert very differently from each other; a network-wide benchmark would misjudge a normally-slow category as universally underperforming). Positive = converting better than its category peers. sku_id only. One value per SKU with no total across SKUs: needs dimension=['sku_id'] or a filter on one sku_id.",
          unit: "pp",
          baselineRule: "0 = exactly at category median",
          spec: { kind: "registry", fn: "sku_purchase_rate_vs_category_gap" },
        },
        // ── Product performance snapshot columns (one row per SKU, windowed
        // yesterday/7d/30d via date_range.lastNDays = 1/7/30). Views and
        // Purchases come from the SAME per-SKU frame as the two rates, so a
        // row's rate always equals its own counts' ratio. ₹ (Net sales) is
        // fact_order_line.sku_net_sales — the ledger, not the Pixel. Default
        // sort (by net sales) is a canvas concern, not encoded here.
        {
          name: "sku_view_sessions",
          displayName: "Views (sessions, per SKU)",
          formulaDescription: "COUNT of sessions that viewed this SKU in the window (item_action='viewed', session grain) — the denominator sku_view_to_cart_rate uses, from the same frame. Prefer this over sku_views for anything windowed: fact_web_event_item has no date column of its own, so sku_views cannot take a date_range. Group by sku_id, or category (additive rollup, honest for a count). date_range.lastNDays sets the window (default 30; 1 = yesterday, 7, 30 for the snapshot toggle).",
          unit: "sessions",
          baselineRule: "vs the SKU's own trailing period",
          spec: { kind: "registry", fn: "sku_view_sessions" },
        },
        {
          name: "sku_purchase_sessions",
          displayName: "Purchases (sessions, per SKU)",
          formulaDescription: "COUNT of sessions that purchased this SKU in the window (item_action='purchased', Pixel-observed) — the numerator sku_cart_to_purchase_rate uses, so the snapshot's Purchases column and its cart→purchase rate read from one computation. For the AUTHORITATIVE per-SKU order count use fact_order_line.orders grouped by sku_id, and for ₹ use fact_order_line.sku_net_sales — the Pixel's purchased items and the order ledger's lines are independent sources and will not match SKU-for-SKU. Group by sku_id or category. date_range.lastNDays sets the window (default 30).",
          unit: "sessions",
          baselineRule: "vs the SKU's own trailing period",
          spec: { kind: "registry", fn: "sku_purchase_sessions" },
        },
        {
          name: "product_opportunity_score",
          displayName: "Product Opportunity (₹, estimated)",
          formulaDescription: "The Product Opportunities table (3-Sep multi-signal redesign): ONLY SKUs with a real, CORROBORATED mismatch, each classified into ONE pattern (label in the 'opportunity' dimension) with a counterfactual ₹ opportunity. 4 independent signals per SKU, each a RATIO vs its own benchmark (never a raw count): views_trend (this SKU's SHARE of total network views, evidence vs baseline — corrected for site-wide growth, which otherwise lifts every SKU's raw view count and hides a real per-SKU decline), v2c_level (view→cart vs its own category's median), c2p_level (cart→purchase vs category median), c2p_trend (evidence cart→purchase vs this SKU's OWN rate in its trailing baseline window). investigate_checkout_friction / improve_page_price_offer / recover each require their OWN defining signal bad AND at least 2 of the 4 signals bad total — a second, independent signal must corroborate, not just the one metric that names the label. This directly fixes the prior design, where improve_page_price_offer's only gate was views≥median (a SIZE test, not a quality test) and its ₹ scaled with views — so almost every top-₹ SKU converged on that one label. replenish (network out of stock — a stock fact, not a statistical inference) and promote (converts fine, low exposure — the opposite direction from every 'bad' pattern) are not gated by signal corroboration. ₹ = rate gap × the relevant EVIDENCE-window session count × trailing-28-day AOV (fact_order_line). PERIOD FILTER: date_range.lastNDays picks the evidence window (default 30; 1='yesterday', 7='7d', matching the product snapshot's own toggle) and recomputes BOTH the ranking and every number shown against it — floored to 3 days, so a period selection still never ranks off one literal day (the same principle the original design used, applied per-window rather than fixed at 30). Each evidence window carries its own trailing-28-day baseline immediately before it, used for the two trend signals. Category/population benchmarks are recomputed over the evidence window's own population too. Every ₹ is an ESTIMATE, comparable across rows, not guaranteed revenue. dimension=['sku_id','opportunity'] → the table; ['sku_id'] → ₹ per flagged SKU; ['opportunity'] → an indicative per-pattern sum; ['sku_id','signal'] (optionally with 'opportunity') → the per-signal index breakdown instead of ₹ (or 'signals_bad_count' for the corroboration count, 0-4) — so two SKUs sharing a label can show different underlying evidence. Filter by sku_id, category, opportunity (label), or signal (name). A SKU absent from the result cleared no threshold — that is the intended reading, not missing data. Grouping by sku_id also decorates each row with _image and _name (dim_sku.image_path / sku_name) for a board thumbnail, with no separate lookup needed.",
          unit: "INR",
          baselineRule: "n/a — this metric IS the gap, expressed in ₹, labeled as an estimate; rank rows by it",
          spec: { kind: "registry", fn: "product_opportunity_score" },
          drivers: [
            { table: "fact_web_event_item", metric: "sku_view_to_cart_rate", kind: "influence", direction: "inverse",
              relationship: "a view→cart rate far below the category is the v2c_level signal — improve_page_price_offer also needs a second signal (views_trend, c2p_level, or c2p_trend) to also be bad" },
            { table: "fact_web_event_item", metric: "sku_cart_to_purchase_rate", kind: "influence", direction: "inverse",
              relationship: "a cart→purchase rate far below the category is c2p_level (flags investigate_checkout_friction, with corroboration); a recent collapse vs this SKU's own baseline is c2p_trend (flags recover, with corroboration)" },
            { table: "fact_web_event_item", metric: "sku_entry_sessions", kind: "influence", direction: "inverse",
              relationship: "low entry sessions on a SKU that converts at/above its category (both v2c_level and c2p_level fine) is the promote pattern — exposure, not conversion, is the constraint" },
            { table: "fact_web_event_item", metric: "product_stock_context", kind: "influence", direction: "same",
              relationship: "the replenish pattern reads the CURRENT network stock position (latest snapshot), where this metric reads stock as-of each touch — use it to see how much of the SKU's demand history landed while out of stock" },
          ],
        },
      ],
    },

    bridge_client_customer: {
      name: "bridge_client_customer",
      layer: "dimension",
      refresh: "on-change",
      description: "Identity resolution — one row per (client_id, customer_id) link, the first time it was established.",
      grain: "one row per identified client_id → customer_id link",
      useWhen:
        "Resolving an anonymous client_id to a known customer, or vice versa. The doc's own rule: never assume client_id is retroactively rewritten onto earlier events — resolved_person_id = customer_id when linked, otherwise client_id. A client_id NOT in this table is still fully anonymous. A customer_id can legitimately have several client_id rows (the same person across devices/incognito sessions) — that is expected, not a data quality issue.",
      realSource: "data/v3/bridge_client_customer.parquet",
      dateColumn: "first_linked_at",
      dimensions: ["client_id", "customer_id", "link_source"],
      columns: [
        { name: "client_id", type: "string", meaning: "Anonymous browser identity" },
        { name: "customer_id", type: "string", meaning: "Known Shopify customer identity" },
        { name: "first_linked_at", type: "date", meaning: "When this client_id first resolved to this customer_id" },
        { name: "last_linked_at", type: "date", meaning: "Most recent visit confirming the link (same as first_linked_at in this dummy generation — no re-link simulation yet)" },
        { name: "link_source", type: "enum", meaning: "How the link was established", enumValues: ["checkout_completed", "authenticated_visit"] },
        { name: "is_current", type: "boolean", meaning: "Always true today — reserved for a future re-link/supersede case" },
      ],
      metrics: [],
    },

    fact_order_line: {
      name: "fact_order_line",
      layer: "raw",
      refresh: "hourly",
      description: "Web-channel order line — the authoritative purchase ledger, independent of Pixel tracking. Reconciles exactly (units and net sales, per date) to sales_sku_day's store_id='web' rows.",
      grain: "one row per order × SKU line",
      useWhen:
        "Authoritative online orders, units and revenue — use this, not fact_web_event's purchase_sessions, whenever the question is about actual sales rather than observed browsing behaviour. Covers the FULL history (2025-02-15 onward), unlike the event tables — Shopify's Admin API has order history that predates the Pixel going live. checkout_id/client_id/customer_id are only populated for orders inside the last 120 days, where a matching Pixel session exists; older rows carry the sale with no journey attached, an honest gap rather than a back-fill.",
      gotchas: [
        "order_date is the day column (order_created_at is the timestamp): a dateRange filters order_date",
        "per-order conditions (\"orders above ₹2,000\") need preAggregate.having on order_id — a raw-row filter on net_sales_inr filters LINES, a different number",
      ],
      sampleQuestions: ["Total discount on online orders above ₹2,000 in the last 7 days", "Total sales of the top 5 SKUs by units sold over the last 30 days"],
      realSource: "data/v3/fact_order_line.parquet",
      dateColumn: "order_date",
      // order_date is a real, groupBy-safe column (9-Sep) — it was declared as
      // the dateColumn for range-filtering only, so "online net sales day by
      // day" 400'd with `dimension "order_date" is not valid`.
      dimensions: ["sku_id", "sales_channel", "order_date"],
      columns: [
        { name: "order_id", type: "string", meaning: "Order identifier" },
        { name: "sku_id", type: "string", meaning: "FK to products.sku_id" },
        { name: "ordered_quantity", type: "number", meaning: "Units on this line" },
        { name: "gross_sales_inr", type: "number", meaning: "Gross sales before discount, INR" },
        { name: "cogs_inr", type: "number", meaning: "Cost of goods sold, INR" },
        { name: "discount_inr", type: "number", meaning: "Discount value, INR" },
        { name: "net_sales_inr", type: "number", meaning: "Net sales after discount, INR" },
        { name: "refunded_quantity", type: "number", meaning: "Units refunded from this line (0 for most rows)" },
        { name: "refund_value_inr", type: "number", meaning: "Refund value, INR" },
        { name: "line_item_id", type: "string", meaning: "Unique line identifier" },
        { name: "order_created_at", type: "date", meaning: "Order timestamp" },
        { name: "order_date", type: "date", meaning: "Calendar date of the order" },
        { name: "sales_channel", type: "enum", meaning: "Always 'online' — this table is web-channel only", enumValues: ["online"] },
        { name: "checkout_id", type: "string", meaning: "FK to fact_web_event.checkout_id, only within the last 120 days" },
        { name: "client_id", type: "string", meaning: "FK to fact_web_event.client_id / bridge_client_customer.client_id, only within the last 120 days" },
        { name: "customer_id", type: "string", meaning: "Known customer, only within the last 120 days (older orders may still be a known customer — just not captured on this dummy pass)" },
      ],
      metrics: [
        {
          name: "orders",
          displayName: "Orders",
          formulaDescription: "COUNT(DISTINCT order_id)",
          unit: "orders",
          baselineRule: "vs weekday-matched trailing period",
          // an order belongs to one day, so the distinct count adds up across days
          defaultComparison: "additive",
          spec: { kind: "simple", table: "fact_order_line", aggregation: "COUNT_DISTINCT", column: "order_id" },
        },
        {
          name: "online_net_sales",
          displayName: "Online Net Sales (₹)",
          formulaDescription: "SUM(net_sales_inr)",
          unit: "INR",
          baselineRule: "vs weekday-matched trailing period",
          spec: { kind: "simple", table: "fact_order_line", aggregation: "SUM", column: "net_sales_inr" },
          // The web funnel-leak RCA card's L0 (corrected 2026-09-02: the
          // 3-term version silently assumed one order per purchasing
          // session — real when it holds, but the exact identity has a
          // 4th term, and dropping it is how a genuine window/timestamp
          // artifact would read as a false "conversion" swing instead):
          //
          //   online_net_sales = sessions × website_conversion_rate
          //                      × orders_per_purchasing_session × online_aov
          //
          // A true multiplicative identity (not a correlation), so a sales
          // miss decomposes cleanly into which term moved. website_conversion_rate
          // itself has its OWN L1 decomposition (see that metric's drivers,
          // same table) — session_to_view_rate × view_to_cart_rate ×
          // cart_to_checkout_rate × checkout_to_purchase_rate. This is what a
          // tile's Ask Munim button traverses for L2/L3 dimension scanning —
          // the tile shows the precomputed L0/L1 read, the engine does the
          // live drill-down (resolveContext in ask.ts injects this tile's
          // real component contract into that conversation automatically).
          drivers: [
            {
              table: "fact_web_event",
              metric: "sessions",
              kind: "component",
              direction: "same",
              relationship: "online_net_sales = sessions × website_conversion_rate × orders_per_purchasing_session × online_aov — the TRAFFIC side: fewer sessions means fewer rupees even at a steady conversion rate and basket",
            },
            {
              table: "fact_web_event",
              metric: "website_conversion_rate",
              kind: "component",
              direction: "same",
              relationship: "online_net_sales = sessions × website_conversion_rate × orders_per_purchasing_session × online_aov — the CONVERSION side: a falling rate is the usual first thing to check when sessions are steady but sales aren't. Has its own L1 decomposition — see that metric's drivers.",
            },
            {
              table: "fact_web_event",
              metric: "orders_per_purchasing_session",
              kind: "component",
              direction: "same",
              relationship: "online_net_sales = sessions × website_conversion_rate × orders_per_purchasing_session × online_aov — expected ~1.0 in this dataset; a real deviation here (not just window-boundary noise) would mean purchasing sessions are placing more or fewer orders each, distinct from whether they convert at all",
            },
            {
              table: "fact_order_line",
              metric: "online_aov",
              kind: "component",
              direction: "same",
              relationship: "online_net_sales = sessions × website_conversion_rate × orders_per_purchasing_session × online_aov — the BASKET side: fewer/cheaper items per order shrinks sales even at steady traffic and conversion",
            },
            {
              table: "fact_web_event",
              metric: "funnel_revenue_exposure",
              kind: "influence",
              direction: "same",
              relationship: "a rising rate gap vs baseline in any device/source segment is the operational cause behind a conversion-side miss, not just a symptom of one",
            },
            {
              table: "fact_site_probe_minute",
              metric: "site_uptime_pct",
              kind: "influence",
              direction: "inverse",
              relationship: "a checkout-page outage window suppresses conversion for the sessions that hit it during that window",
            },
          ],
        },
        {
          name: "sku_net_sales",
          displayName: "Net Sales per SKU (₹)",
          formulaDescription: "SUM(net_sales_inr) grouped by sku_id — the same sum online_net_sales takes, named as the Product performance snapshot's Net sales column so the per-SKU table reads entirely from sku_* metrics. Plain aggregate, no registry function (the executor's dateRange on fact_order_line handles yesterday/7d/30d directly): dimension=['sku_id'] with date_range.lastNDays = 1/7/30. The ledger figure, independent of the Pixel — use it (not fact_web_event_item's purchased items × price) for ₹.",
          unit: "INR",
          baselineRule: "vs the SKU's own trailing period",
          spec: { kind: "simple", table: "fact_order_line", aggregation: "SUM", column: "net_sales_inr" },
        },
        {
          name: "online_units",
          displayName: "Online Units Sold",
          formulaDescription: "SUM(ordered_quantity)",
          unit: "units",
          baselineRule: "vs weekday-matched trailing period",
          spec: { kind: "simple", table: "fact_order_line", aggregation: "SUM", column: "ordered_quantity" },
        },
        {
          name: "online_aov",
          displayName: "Online AOV (₹)",
          formulaDescription: "SUM(net_sales_inr) / COUNT(DISTINCT order_id)",
          unit: "INR",
          baselineRule: "vs weekday-matched trailing period",
          spec: {
            kind: "ratio",
            numerator: { kind: "simple", table: "fact_order_line", aggregation: "SUM", column: "net_sales_inr" },
            denominator: { kind: "simple", table: "fact_order_line", aggregation: "COUNT_DISTINCT", column: "order_id" },
          },
        },
        {
          name: "web_kpi_baseline",
          displayName: "Heartbeat KPI Baseline",
          formulaDescription:
            "MEDIAN over the same weekday, trailing 4 occurrences before as_of — pass filters=[{column:'metric', value:'sessions'|'orders'|'website_conversion_rate'|'online_aov'|'net_sales'}] to pick which heartbeat KPI. Add {column:'hour', value:0-23} for the LIVE heartbeat card: the baseline then compares cumulative-through-that-hour on comparable weekdays, never the full day — omitting the hour filter on a live intraday card is the exact part-vs-whole mistake this app's own design law forbids (shipped once: 44 orders by 4pm judged against a 558 full-day baseline). Pair with web_kpi_today_cumulative using the SAME hour. as_of defaults to the latest tracked date; date_range.lastNDays shifts it back (as_of = latest − (lastNDays−1)) for a baseline as of an earlier day.",
          unit: "varies by metric",
          baselineRule: "n/a — this metric IS the baseline",
          role: "reference",
          spec: { kind: "registry", fn: "web_kpi_baseline" },
        },
        {
          name: "web_conversion_window",
          displayName: "Website Conversion (%)",
          formulaDescription:
            "Purchasing sessions ÷ sessions across ONE window's days, in % (Pixel-observed; the same cached daily heartbeat series web_kpi_baseline reads). Honours the full dateRange grammar — lastNDays, offsetPeriods, offsetDays — so this week, the 28 days before it and the prior weeks are one function over different windows. Use fact_web_event.website_conversion_rate for a segment cut; this one is the whole site and is cheap enough to batch.",
          unit: "%",
          baselineRule: `vs the trailing 28 days immediately before the window (the Web Flow board's own baseline), and the ≥${T.website_conversion_rate_min_pct.value}% floor`,
          spec: { kind: "registry", fn: "web_conversion_window" },
          // Actions across boards, look-back (HANDOFF §21): the website's
          // conversion over the last 7 / 28 days against the 28 days before
          // the window — the Web Flow board's documented baseline — and the
          // week against the declared floor. ₹ at stake is the deviation as a
          // share of the same window's web net sales.
          alertPolicies: [
            {
              dimension: null,
              windowDays: 7,
              baseline: { method: "trailing", days: 28 },
              direction: "down",
              impact: { kind: "share_of", metric: "net_sales", table: "v4_trading_day", filters: [{ column: "store_id", op: "eq", value: "web" }], label: "Web net sales" },
              materiality: { minImpactInr: 25_000, minHistoryPoints: 3 },
              lookback: {
                board: "web-flow",
                entities: "total",
                totalLabel: "The website",
                expected: { kind: "trailing", days: 28 },
                action: { each: "Read the funnel stage that moved on the Web Flow board — a conversion drop over {window} sits in one stage, not everywhere." },
              },
            },
            {
              dimension: null,
              windowDays: 28,
              baseline: { method: "trailing", days: 28 },
              direction: "down",
              impact: { kind: "share_of", metric: "net_sales", table: "v4_trading_day", filters: [{ column: "store_id", op: "eq", value: "web" }], label: "Web net sales" },
              materiality: { minImpactInr: 75_000, minHistoryPoints: 3 },
              lookback: {
                board: "web-flow",
                entities: "total",
                totalLabel: "The website",
                expected: { kind: "trailing", days: 28 },
                action: { each: "Take the month's conversion to the weekly review with the Web Flow board's stage split — a month-long drift is a product-page or checkout change, not a bad day." },
              },
            },
            {
              dimension: null,
              windowDays: 7,
              baseline: { method: "target", targetKey: "website_conversion_rate_min_pct" },
              direction: "down",
              impact: { kind: "share_of", metric: "net_sales", table: "v4_trading_day", filters: [{ column: "store_id", op: "eq", value: "web" }], label: "Web net sales" },
              materiality: { minImpactInr: 25_000, minHistoryPoints: 0 },
              lookback: {
                board: "web-flow",
                entities: "total",
                totalLabel: "The website",
                expected: { kind: "target", targetKey: "website_conversion_rate_min_pct" },
                basis: `${T.website_conversion_rate_min_pct.value}% is the business's own conversion floor`,
                action: { each: "The website is under its conversion floor for the week — the stage that moved on the Web Flow board is the one to fix first." },
              },
            },
          ],
        },
        {
          name: "web_kpi_today_cumulative",
          displayName: "Heartbeat KPI Today So Far",
          formulaDescription:
            "The latest tracked date's CUMULATIVE (midnight-through-hour) value of one heartbeat KPI — pass filters=[{column:'metric', value:'sessions'|'orders'|'website_conversion_rate'|'online_aov'|'net_sales'}, {column:'hour', value:0-23}] (hour is required; this metric only exists for the intraday 'today so far' framing — for a full-day actual, use the KPI's own plain metric with no hour cut, e.g. fact_order_line.orders). Pairs with web_kpi_baseline's matching hour filter.",
          unit: "varies by metric",
          baselineRule: "vs web_kpi_baseline with the SAME hour filter",
          spec: { kind: "registry", fn: "web_kpi_today_cumulative" },
        },
        {
          name: "net_sales_gap_contribution",
          displayName: "Net Sales Gap Contribution (₹)",
          formulaDescription:
            "Exact log-mean (Divisia) decomposition of the online_net_sales gap across its 4 multiplicative terms — sessions, website_conversion_rate, orders_per_purchasing_session, online_aov. dimension=['term'] returns all 4, summing EXACTLY to the total gap by construction — unlike a naive one-at-a-time counterfactual swap (hold others at actual, vary one), which leaves an unexplained interaction residual. Window: actual = last N days (date_range.lastNDays, default 7); baseline = the 28 days PRECEDING that window, blended — the SAME window discipline as funnel_revenue_exposure, on purpose, so the RCA card's L0 identity and L1 stage table read from ONE period and never contradict each other (this used to default to a single weekday-matched day while the stage table defaulted to 7 days — a real, caught inconsistency: a '12% below baseline' daily figure sitting next to a '+₹4.1L above baseline' RCA card, both individually correct, about different windows). Always call this and funnel_revenue_exposure with the SAME lastNDays.",
          unit: "INR",
          baselineRule: "sums exactly to online_net_sales' actual-minus-baseline gap across all 4 terms",
          spec: { kind: "registry", fn: "net_sales_gap_contribution" },
          drivers: [
            {
              table: "fact_web_event",
              metric: "sessions",
              kind: "component",
              direction: "same",
              relationship: "this metric IS the ₹ share of the sales gap attributable to sessions moving, holding the identity's other 3 terms' contribution separate",
            },
          ],
        },
        {
          name: "net_sales_identity",
          displayName: "Net Sales Identity (Actual vs Baseline, all 4 terms)",
          formulaDescription:
            "The Web Flow board's RCA tile L0 table in full: for each of sessions, website_conversion_rate, " +
            "orders_per_purchasing_session and online_aov — the raw actual VALUE, the raw baseline VALUE, and " +
            "its ₹ contribution (net_sales_gap_contribution's own number — same underlying computation, so " +
            "the two can never disagree), plus the identity's own totalActual/totalBaseline/gap (online net " +
            "sales, actual vs baseline). date_range.lastNDays picks the actual window (default 7); baseline " +
            "is the 28 days immediately before it.",
          unit: "mixed (see per-term actual/baseline units)",
          baselineRule: "IS the actual-vs-baseline comparison — not itself judged against a further baseline",
          spec: { kind: "registry", fn: "net_sales_identity" },
        },
      ],
    },

    fact_returns: {
      name: "fact_returns",
      layer: "raw",
      refresh: "daily",
      description:
        "Reverse logistics — one row per returned order line, with reason and disposition. Derived one-way from fact_order_line's own refunded_quantity/refund_value_inr (never re-randomized), so the two can never disagree: SUM(qty)/SUM(refund_value_inr) here ties out exactly to fact_order_line's refund columns for the same lines.",
      grain: "one row per returned order line",
      useWhen:
        "Return reason, disposition (restock/writeoff/rtv) or reverse-logistics economics — fact_order_line only carries the raw refunded_quantity/refund_value_inr with no reason or outcome. Web-channel only today, same scope as fact_order_line itself (store_id is always 'web' — " + businessName() + " has no order-line-level fact for physical stores yet, so physical-store returns aren't captured at this grain)." +
        legacyOnly(
          " Return rate here (~5% of orders) is intentionally NOT bumped up to the ~15-30% often quoted for fashion e-commerce — that figure is driven by apparel fit/size returns, and PilotStore's catalogue (Drinkware, Candles & Fragrance, Stationery & Diaries, Home Decor, Bags & Totes, Greeting Cards, Plushies & Soft Toys, DIY & Craft Kits) has no sizes or fit.",
        ).join(""),
      gotchas: [
        ...legacyOnly(
          "The latest return_date (the dataset's last day) holds ~340 rows against ~40 on a normal day: returns whose latency ran past the data end are clamped onto it. Exclude the last day from any 'returns per day' trend or the last point looks like a spike",
        ),
        legacyOr(
          "store_id is always 'web' — a store's returns cannot be answered here (POS has no returns feed)",
          "store_id is always 'web' — returns come from the web store only, so a physical store's returns cannot be answered here",
        ),
        legacyOr(
          "qty is always 1, so return count = SUM(qty) = COUNT(*); refund_value_inr is a positive amount, not a negative sale — subtract it from fact_order_line sales yourself when asked for net-of-returns",
          "qty can be more than 1 (a line returns several units), so return count = COUNT(*) and returned units = SUM(qty); refund_value_inr is a positive amount, not a negative sale — subtract it from fact_order_line sales yourself when asked for net-of-returns",
        ),
        "return_date is the day the return was logged (order date + latency), so returns in a week can belong to orders from earlier weeks; a return RATE must divide by orders of the same order window, not the same return window",
      ],
      sampleQuestions: ["What are the top return reasons in the last 28 days?", "Which SKUs have the highest refund value this month, and what share was restocked?"],
      realSource: "data/v3/fact_returns.parquet",
      dateColumn: "return_date",
      // return_date too (9-Sep) — "returns by day" is the obvious trend on a
      // returns ledger and it needs the date as a groupBy, not just a filter.
      dimensions: ["sku_id", "store_id", "reason_code", "disposition", "return_date"],
      columns: [
        { name: "return_id", type: "string", meaning: "Unique return-event identifier" },
        { name: "order_id", type: "string", meaning: "FK to fact_order_line.order_id" },
        { name: "line_item_id", type: "string", meaning: "FK to fact_order_line.line_item_id — the specific line this return came from" },
        { name: "sku_id", type: "string", meaning: "FK to products.sku_id" },
        { name: "store_id", type: "string", meaning: "Always 'web' — fact_order_line (the source of every return here) is web-channel only" },
        { name: "return_date", type: "date", meaning: "Date the return was logged (order date + return latency)" },
        { name: "reason_code", type: "enum", meaning: "Why the customer returned it", enumValues: ["size_issue", "quality", "wrong_item", "changed_mind", "other"] },
        { name: "disposition", type: "enum", meaning: "What happened to the returned stock", enumValues: ["restock", "writeoff", "rtv"] },
        { name: "qty", type: "number", meaning: "Units returned on this line — equals fact_order_line.refunded_quantity for the same line" },
        { name: "refund_value_inr", type: "number", meaning: "Refund value, INR — equals fact_order_line.refund_value_inr for the same line" },
      ],
      metrics: [
        {
          name: "return_rate",
          displayName: "Return Rate (%)",
          formulaDescription: "COUNT(DISTINCT fact_returns.order_id) / COUNT(DISTINCT fact_order_line.order_id) × 100 — share of orders with at least one returned line.",
          unit: "%",
          baselineRule: "vs weekday-matched trailing period",
          spec: {
            kind: "ratio",
            numerator: { kind: "simple", table: "fact_returns", aggregation: "COUNT_DISTINCT", column: "order_id" },
            denominator: { kind: "simple", table: "fact_order_line", aggregation: "COUNT_DISTINCT", column: "order_id" },
          },
        },
        {
          name: "return_value_inr",
          displayName: "Return Value (₹)",
          formulaDescription: legacyOr(
            "SUM(refund_value_inr). Group by reason_code or disposition for a breakdown.",
            // batch-1 a13 (5-Oct-2026): ex-GST, like net sales — the refunded lines' net value
            "SUM(refund_value_inr) — the refunded lines' value EXCLUDING GST, like net sales (the GST refunded, refund_tax_inr, is not included). Group by reason_code or disposition for a breakdown.",
          ),
          unit: "INR",
          baselineRule: "vs weekday-matched trailing period",
          spec: { kind: "simple", table: "fact_returns", aggregation: "SUM", column: "refund_value_inr" },
        },
        {
          name: "return_count",
          displayName: "Returns (count)",
          formulaDescription: "COUNT(*) of return events. Group by reason_code for a returns-by-reason breakdown, or by disposition for the restock/writeoff/rtv split.",
          unit: "returns",
          baselineRule: "vs weekday-matched trailing period",
          spec: { kind: "simple", table: "fact_returns", aggregation: "COUNT", column: "return_id" },
        },
        {
          name: "restock_rate",
          displayName: "Restock Rate (%)",
          formulaDescription: "SUM(qty) WHERE disposition='restock' / SUM(qty) × 100 — share of returned units that went back on shelf rather than being written off or sent back to the vendor.",
          unit: "%",
          baselineRule: "vs weekday-matched trailing period",
          spec: {
            kind: "ratio",
            numerator: {
              kind: "simple", table: "fact_returns", aggregation: "SUM", column: "qty",
              filters: [{ column: "disposition", op: "eq", value: "restock" }],
            },
            denominator: { kind: "simple", table: "fact_returns", aggregation: "SUM", column: "qty" },
          },
        },
        {
          name: "return_exposure_value",
          displayName: "Return Exposure (₹)",
          formulaDescription:
            "SUM(refund_value_inr + restock_value_inr) per SKU, trailing 28 days — refund cost (money already paid out) plus the value of returns disposed 'restock' (capital that went back onto the shelf rather than exiting via writeoff/RTV), valued at the SKU's own current unit cost. Ties fact_returns (web channel) to the same SKU's on-hand capital on v4_inventory_snapshot's own base (physical network, latest snapshot) — the board card behind inventory-aging:return-exposure. Filter stuck=true for the subset whose restock rate clears 75% (well above the ~62% network baseline) — returns disproportionately piling back into stock rather than being resolved. Group by sku_id or category.",
          unit: "INR",
          baselineRule: "n/a — a capital-at-risk size, not a target",
          spec: { kind: "registry", fn: "return_exposure_value" },
          drivers: [
            {
              table: "v4_inventory_current",
              metric: "capital_in_stock",
              kind: "component",
              direction: "same",
              relationship: "the restock share of exposure is capital already counted in capital_in_stock — this metric explains WHY some of it keeps cycling back in, not a separate pool of stock",
            },
          ],
          // Not one of HANDOFF-actions-across-boards.md §9.4's original four
          // policies — this metric (and inventory-aging.ts's flat "Rs 25,000 =
          // act_today" cutoff on it) landed on feat/return-exposure-tile the
          // same day the plan was written, so it was never covered. Extending
          // the plan's own §9.3 rule 4 recipe (impact tiers only, no baseline
          // exists for "how much return exposure is normal for this SKU") to
          // the new metric rather than leaving it as the fourth hand-picked
          // threshold. minImpactInr chosen so act_today's 3x floor (Rs 25,500)
          // lands close to the current flat Rs 25,000 line — see the shadow
          // diff (severity.ts) for how often the two actually disagree.
          alertPolicies: [
            {
              dimension: "sku",
              windowDays: 1,
              direction: "up",
              baseline: { method: "none" },
              impact: { kind: "value" },
              materiality: { minImpactInr: 8_500 },
            },
          ],
        },
      ],
    },

    fact_site_probe_minute: {
      name: "fact_site_probe_minute",
      layer: "raw",
      refresh: "hourly",
      description: "Synthetic uptime probe, independent of the Pixel — home/collection/product/checkout pages hit once a minute so a traffic collapse can be told apart from a real outage.",
      grain: "one row per probe point × minute",
      useWhen:
        "Site availability and response time. This is deliberately a SEPARATE source from fact_web_event — if Pixel events stop, this table is what tells you whether the site is actually down versus the Pixel itself failing or consent blocking. Covers the trailing 90 days (2026-05-11 onward as of the 2026-09-02 generator round) — enough for a real month-to-date AND a real prior-month comparison, not just a live snapshot.",
      realSource: "data/v3/fact_site_probe_minute.parquet",
      dateColumn: "observed_at",
      dimensions: ["probe_type"],
      columns: [
        { name: "observed_at", type: "date", meaning: "Probe timestamp, one-minute cadence" },
        { name: "probe_type", type: "enum", meaning: "Which page was probed", enumValues: ["home", "collection", "product", "checkout"] },
        { name: "probe_url", type: "string", meaning: "URL probed" },
        { name: "http_status", type: "number", meaning: "HTTP status code returned" },
        { name: "is_available", type: "number", meaning: "1 if http_status < 500, else 0" },
        { name: "response_time_ms", type: "number", meaning: "Response time, milliseconds" },
        { name: "error_type", type: "string", meaning: "Error classification, null when available" },
      ],
      metrics: [
        {
          name: "site_uptime_pct",
          displayName: "Site Uptime (%)",
          formulaDescription: "SUM(is_available) / COUNT(*) × 100",
          unit: "%",
          baselineRule: `vs uptime floor (≥${T.site_uptime_min_pct.value}%)`,
          spec: {
            kind: "ratio",
            numerator: { kind: "simple", table: "fact_site_probe_minute", aggregation: "SUM", column: "is_available" },
            denominator: { kind: "simple", table: "fact_site_probe_minute", aggregation: "COUNT", column: "observed_at" },
          },
        },
        {
          name: "avg_response_time_ms",
          displayName: "Avg Response Time (ms)",
          formulaDescription: "AVG(response_time_ms) — superseded by site_probe_percentile for board display: an average hides the worst mobile experiences behind a healthy mean. Kept registered for Ask Munim; prefer the percentile metric on any card.",
          unit: "ms",
          baselineRule: "vs the probe's own trailing period average",
          spec: { kind: "simple", table: "fact_site_probe_minute", aggregation: "AVG", column: "response_time_ms" },
        },
        {
          name: "site_probe_percentile",
          displayName: "Response Time Percentile (ms)",
          formulaDescription:
            "QUANTILE(response_time_ms) — filters=[{column:'percentile', value:'median'|'p75'|'p95'}], default p75. dimension=['probe_type'] breaks it down per probed page (home/collection/product/checkout) — comparing p75 across the 4 rows is how you find the slowest endpoint, without a separate metric for it. date_range (lastNDays[+offsetPeriods] | mtd | start/end) genuinely narrows the window now — it was silently ignored until the 90-day history round (2026-09-02), when every call returned the whole-table quantile regardless of the requested window.",
          unit: "ms",
          baselineRule: "vs the probe's own trailing period percentile",
          spec: { kind: "registry", fn: "site_probe_percentile" },
        },
        {
          name: "site_probe_uptime",
          displayName: "Site/Checkout Uptime by Scope (%)",
          formulaDescription: "SUM(is_available)/COUNT(*) × 100 — the same formula as site_uptime_pct, exposed with a scope filter (filters=[{column:'scope', value:'site'|'checkout'}], default 'site' = all 4 probes blended) so the Site Health board tile reads its 'Site uptime' and 'Checkout uptime' rows from one metric. dimension=['probe_type'] breaks uptime down per probe instead, ignoring scope. Windowed like site_probe_percentile (date_range: lastNDays | mtd | start/end; no date_range = the whole 90-day probe log).",
          unit: "%",
          baselineRule: `vs uptime floor (≥${T.site_uptime_min_pct.value}%)`,
          spec: { kind: "registry", fn: "site_probe_uptime" },
        },
        {
          name: "site_health_now",
          displayName: "Site Up Right Now",
          formulaDescription:
            "allUp = true iff every probed page's LATEST recorded minute has is_available=1 (http_status < " +
            "500) — a right-now verdict for the Web Flow heartbeat tile's context line, not a rolled-up " +
            "uptime % (see site_uptime_pct / site_probe_uptime for that). downProbes names any probe_type " +
            "whose latest minute failed. No date_range — always the single latest observed_at per probe_type.",
          unit: "status",
          baselineRule: "not applicable — a point-in-time verdict, not a windowed comparison",
          spec: { kind: "registry", fn: "site_health_now" },
        },
      ],
    },

    fact_price_change: {
      name: "fact_price_change",
      layer: "raw",
      refresh: "daily",
      description:
        "Price-change audit trail — one row per recorded mrp/list_price/unit_cost change (scripts/gen_price_history.py). Closes the gap a Databricks retail reference-model comparison flagged (2026-09-03): products/dim_sku only ever carries the CURRENT price, so markdown-effectiveness and margin-erosion-over-time were not computable before this table existed.",
      grain: "one row per SKU × price_type × recorded change event",
      useWhen:
        "Markdown depth, price-change cadence, and 'how long since this SKU's price was touched' questions. A DIFFERENT, complementary concept to products' own valid_from/valid_to SCD2 versioning, not a duplicate of it: this is the finer-grained, price-specific event log (every individual price point over time, independent of whether products happens to version around it); products is the coarser 'what did the whole row look like at each version' snapshot. Designed to be CONSISTENT with products, not merged into one mechanism — the last recorded event per (sku_id, price_type) here always equals products' CURRENT mrp/list_price/unit_cost for that SKU, so the two can never disagree, but this table has no dependency on products carrying real historical rows. Not every SKU has recorded history — roughly a quarter of the catalogue has never had a price change, an honest gap, never a synthetic zero-change row.",
      realSource: "data/v3/fact_price_change.parquet",
      dateColumn: "changed_at",
      // changed_at too (9-Sep) — "price changes per day/month" is the cadence
      // question this table exists to answer.
      dimensions: ["sku_id", "price_type", "reason", "changed_at"],
      columns: [
        { name: "price_change_id", type: "string", meaning: "Unique price-change event identifier" },
        { name: "sku_id", type: "string", meaning: "FK to products.sku_id" },
        { name: "changed_at", type: "date", meaning: "Date this price took effect" },
        { name: "price_type", type: "enum", meaning: "Which of the SKU's three price fields changed", enumValues: ["mrp", "list_price", "unit_cost"] },
        { name: "old_value", type: "number", meaning: "Value before the change, INR" },
        { name: "new_value", type: "number", meaning: "Value after the change, INR" },
        { name: "price_change_pct", type: "number", meaning: "Signed % change, (new_value - old_value) / old_value × 100 — negative is a cut, positive is an increase" },
        {
          name: "markdown_depth_pct",
          type: "number",
          meaning:
            "Positive discount depth %, populated ONLY on the markdown/promotional CUT leg of a pair (null on the later revert-to-catalogue leg, and on cost_increase/correction rows) — derived once at generation time so markdown_depth and effective_discount_pct read the exact same number for a given row, never two independent computations of 'how deep was the cut'.",
        },
        { name: "reason", type: "enum", meaning: "Why the price changed", enumValues: ["seasonal_markdown", "promotional", "cost_increase", "correction"] },
      ],
      metrics: [
        {
          name: "markdown_depth",
          displayName: "Markdown Depth (%)",
          formulaDescription:
            "AVG(markdown_depth_pct) WHERE reason = 'seasonal_markdown' — average % cut of end-of-season clearance markdowns only (mrp rows), excluding both the later revert-to-catalogue leg (carries no markdown_depth_pct) and any promotional list_price activity.",
          unit: "%",
          baselineRule: "vs the SKU's own prior seasonal markdowns, or the network average",
          spec: {
            kind: "simple",
            table: "fact_price_change",
            aggregation: "AVG",
            column: "markdown_depth_pct",
            filters: [{ column: "reason", op: "eq", value: "seasonal_markdown" }],
          },
        },
        {
          name: "effective_discount_pct",
          displayName: "Effective Discount (%)",
          formulaDescription:
            "AVG(markdown_depth_pct) WHERE reason IN ('seasonal_markdown','promotional') — the SAME baked column markdown_depth reads, widened to include short promotional list_price cuts alongside seasonal mrp markdowns, for a blended 'how deep do discounts of any kind run' read. Never a second, independent computation of discount depth.",
          unit: "%",
          baselineRule: "vs markdown_depth (the seasonal-only, narrower slice of this same column)",
          spec: {
            kind: "simple",
            table: "fact_price_change",
            aggregation: "AVG",
            column: "markdown_depth_pct",
            filters: [{ column: "reason", op: "in", value: ["seasonal_markdown", "promotional"] }],
          },
        },
        {
          name: "price_change_frequency",
          displayName: "Price Changes per SKU",
          formulaDescription:
            "COUNT(price_change_id) / COUNT(DISTINCT sku_id) — average number of recorded price-change events per SKU that has at least one (not per SKU in the whole catalogue; a SKU with zero recorded events isn't a row in this table to begin with).",
          unit: "events/SKU",
          baselineRule: "vs the network average across all SKUs with recorded history",
          spec: {
            kind: "ratio",
            numerator: { kind: "simple", table: "fact_price_change", aggregation: "COUNT", column: "price_change_id" },
            denominator: { kind: "simple", table: "fact_price_change", aggregation: "COUNT_DISTINCT", column: "sku_id" },
          },
        },
        {
          name: "days_since_last_price_change",
          displayName: "Days Since Last Price Change",
          formulaDescription:
            "Dataset 'today' (sales_sku_day's latest tracked date) minus each SKU's most recent recorded fact_price_change event, averaged across SKUs — filters=[{column:'price_type'|'reason', value:...}] narrows this to e.g. 'days since the last cost increase'. SKUs with no recorded price-change event are excluded, never zero-filled or treated as infinitely stale (see metrics/pricing.py).",
          unit: "days",
          baselineRule: `vs the price-review cadence ceiling (≤${T.price_review_max_days.value} days)`,
          spec: { kind: "registry", fn: "days_since_last_price_change" },
        },
      ],
    },

    native_session_funnel_hourly: {
      name: "native_session_funnel_hourly",
      layer: "intermediate",
      derivedFrom: ["fact_web_event"],
      refresh: "hourly",
      description: "ShopifyQL-shaped hourly funnel, segmented by device/referrer_source — a future board-tile read-through cache, and an RCA proxy for fact_web_event's session metrics.",
      grain: "one row per hour × segment_type × segment_value",
      useWhen:
        "Single-hour or single-segment lookups, and as an RCA dimension-scan proxy (device/referrer_source) for fact_web_event's funnel metrics. NOT registered with its own metrics — summing 'sessions' (or any stage column) across multiple hours or multiple segment_value rows double-counts a session that spans the boundary. Query fact_web_event's COUNT_DISTINCT metrics directly for anything spanning more than one hour.",
      alwaysFilter: "segment_type = 'overall' unless the question slices by device or referrer_source; the three segment_types each partition ALL sessions, so summing across them triples every count",
      gotchas: [
        ...legacyOnly(
          "Hourly buckets from 2026-04-11 only (the Pixel went live ~120 days before the data end), so nothing here can be compared with last year or with the store calendar before April",
        ),
        "A session can straddle an hour boundary; summing hourly rows over a day over-counts vs COUNT_DISTINCT on fact_web_event. Prefer fact_web_event for any multi-hour session total",
        ...legacyOnly(
          "Conversion for " + businessName() + " = orders (fact_order_line) ÷ sessions: ~98% of its orders check out through GoKwik, off Shopify's native checkout, so Pixel-observed sessions_that_completed_checkout under-reports and referrer credit dies at GoKwik. Sessions, views and add-to-cart are trustworthy; completed-checkout and channel revenue are not",
        ),
      ],
      sampleQuestions: ["Which hour of the day has the highest add-to-cart rate on mobile?", "Sessions by referrer source for yesterday, hour by hour"],
      realSource: "data/v3/native_session_funnel_hourly.parquet",
      dateColumn: "period_start",
      dimensions: ["segment_type", "segment_value"],
      columns: [
        { name: "period_start", type: "date", meaning: "Hour bucket start" },
        { name: "sessions", type: "number", meaning: "Distinct sessions that hour, within this segment" },
        { name: "view_sessions", type: "number", meaning: "Distinct sessions with a product_view that hour" },
        { name: "sessions_with_cart_additions", type: "number", meaning: "Distinct sessions with an add_to_cart that hour" },
        { name: "sessions_that_reached_checkout", type: "number", meaning: "Distinct sessions with a checkout_start that hour" },
        { name: "sessions_that_completed_checkout", type: "number", meaning: "Distinct sessions with a purchase that hour (Pixel-observed)" },
        { name: "segment_type", type: "enum", meaning: "How this row is segmented", enumValues: ["overall", "device", "referrer_source"] },
        { name: "segment_value", type: "string", meaning: "Segment value (e.g. 'mobile', 'google'), or 'overall'" },
        { name: "shop_id", type: "string", meaning: "Constant — single-shop dataset" },
      ],
      metrics: [],
    },

    native_sales_hourly: {
      name: "native_sales_hourly",
      layer: "intermediate",
      derivedFrom: ["fact_order_line"],
      refresh: "hourly",
      description: "ShopifyQL-shaped hourly online sales — a future board-tile read-through cache mirroring fact_order_line.",
      grain: "one row per hour",
      useWhen:
        "Single-hour online sales lookups only. NOT registered with its own metrics — this is a plain rollup of fact_order_line for future caching; query fact_order_line directly for anything Ask Munim needs (it is source-of-truth, and safe to aggregate over any window since it isn't a distinct-count table).",
      realSource: "data/v3/native_sales_hourly.parquet",
      dateColumn: "period_start",
      dimensions: [],
      columns: [
        { name: "period_start", type: "date", meaning: "Hour bucket start" },
        { name: "orders", type: "number", meaning: "Distinct orders that hour" },
        { name: "ordered_quantity", type: "number", meaning: "Units sold that hour" },
        { name: "gross_sales_inr", type: "number", meaning: "Gross sales that hour, INR" },
        { name: "discount_inr", type: "number", meaning: "Discount that hour, INR" },
        { name: "net_sales_inr", type: "number", meaning: "Net sales that hour, INR" },
        { name: "sales_channel", type: "enum", meaning: "Always 'online'", enumValues: ["online"] },
      ],
      metrics: [],
    },

    native_search_daily: {
      name: "native_search_daily",
      layer: "intermediate",
      derivedFrom: ["fact_web_event"],
      refresh: "daily",
      description: "Daily search performance by query — new in this build; the prior web model had no search events at all.",
      grain: "one row per date × search_query",
      useWhen: "Search volume, zero-result rate, and which queries convert. Daily grain is the finest safe grain here — searches/zero_result_searches are additive counts, safe to SUM over any date range.",
      realSource: "data/v3/native_search_daily.parquet",
      dateColumn: "date",
      dimensions: ["search_query"],
      columns: [
        { name: "date", type: "date", meaning: "Calendar date" },
        { name: "search_query", type: "string", meaning: "Search term as submitted" },
        { name: "search_sessions", type: "number", meaning: "Distinct sessions that submitted this query that date — informational only, not registered as a metric (summing across search_query rows would double-count a session that searched more than once)" },
        { name: "searches", type: "number", meaning: "Total search submissions" },
        { name: "zero_result_searches", type: "number", meaning: "Of those, how many returned zero results" },
        { name: "search_sessions_completing_purchase", type: "number", meaning: "Of the sessions that ran this search, how many went on to purchase that day — informational, same non-additive caveat as search_sessions" },
      ],
      metrics: [
        {
          name: "searches",
          displayName: "Searches",
          formulaDescription: "SUM(searches)",
          unit: "searches",
          baselineRule: "vs weekday-matched trailing period",
          spec: { kind: "simple", table: "native_search_daily", aggregation: "SUM", column: "searches" },
        },
        {
          name: "zero_result_searches",
          displayName: "Zero-Result Searches",
          formulaDescription: "SUM(zero_result_searches)",
          unit: "searches",
          baselineRule: "vs weekday-matched trailing period",
          spec: { kind: "simple", table: "native_search_daily", aggregation: "SUM", column: "zero_result_searches" },
        },
        {
          name: "zero_result_search_rate",
          displayName: "Zero-Result Search Rate (%)",
          formulaDescription: "SUM(zero_result_searches) / SUM(searches) × 100",
          unit: "%",
          baselineRule: `vs zero-result-rate ceiling (≤${T.zero_result_search_rate_max_pct.value}%)`,
          spec: {
            kind: "ratio",
            numerator: { kind: "simple", table: "native_search_daily", aggregation: "SUM", column: "zero_result_searches" },
            denominator: { kind: "simple", table: "native_search_daily", aggregation: "SUM", column: "searches" },
          },
        },
      ],
    },
  },

  joinRegistry: {
    trading_day_to_calendar: {
      id: "trading_day_to_calendar",
      leftTable: "v4_trading_day",
      rightTable: "calendar",
      on: "v4_trading_day.date = calendar.date",
      joinType: "left",
      description:
        "Attach the retail calendar to daily sales — enables occasion_code/occasion_phase as sales dimensions (festival impact, pre/peak/post decomposition). Left join keeps ordinary trading days.",
    },
    order_lines_to_calendar: {
      id: "order_lines_to_calendar",
      leftTable: "order_lines",
      rightTable: "calendar",
      on: "order_lines.date = calendar.date",
      joinType: "left",
      description: "Attach the retail calendar to category-day sales — occasion slicing at category grain.",
    },
    hourly_to_store: {
      id: "hourly_to_store",
      leftTable: "hourly_billing",
      rightTable: "stores",
      on: "hourly_billing.store_id = stores.store_id",
      joinType: "inner",
      description: "Join hourly trading rows to store metadata — used in R2 trading alert pacing calculations",
    },
    drop_sellthrough_to_drops: {
      id: "drop_sellthrough_to_drops",
      leftTable: "drop_sellthrough",
      rightTable: "drops",
      on: "drop_sellthrough.drop_id = drops.drop_id",
      joinType: "inner",
      description: "Attach the drop header (occasion, launch/end dates, days live, pace) to per-store × SKU sell-through lines",
    },
    // 16-Sep-2026 — sales_line/sales_sku_day/fact_order_line/fact_web_event_item/
    // fact_returns/fact_price_change all carry sku_id and their own useWhen/column
    // prose already promises "joins to products.sku_id" (sales_line and
    // sales_sku_day promise store_id -> stores too), but no curated joinRegistry
    // entry ever existed FROM these bill-/line-grain tables. findJoinPath's
    // fallback then scanned every OTHER table for a shared `_id` column and could
    // land on an aggregate/day-grain table (e.g. sales_category_day on store_id,
    // many rows per store) instead — the executor's functional-dependency check
    // correctly refused those ("does not uniquely determine"), but the honest
    // fix is the curated join the prose already promised, not a rejected guess.
    // Root cause of disc-03 ("how many customers bought both a candle and a
    // greeting card") reading as "not computable": no path from sales_line to
    // category existed at all. products/stores are both layer:"dimension" (the
    // executor's is_current filter + FD check make the join safe even for
    // products' slowly-changing sku_id key), so these are exactly the curated,
    // human-reviewed joins step (1) of findJoinPath is meant to prefer.
    sales_line_to_products: {
      id: "sales_line_to_products",
      leftTable: "sales_line",
      rightTable: "products",
      on: "sales_line.sku_id = products.sku_id",
      joinType: "inner",
      description: legacyOr(
        "Attach SKU catalogue attributes (category, subcategory, price_band, sku_name) to bill lines — enables cross-category basket questions (e.g. customers who bought both a candle and a greeting card) and category slicing at bill grain.",
        "Attach SKU catalogue attributes (category, subcategory, price_band, sku_name) to bill lines — enables cross-category basket questions (e.g. customers who bought from two categories) and category slicing at bill grain.",
      ),
    },
    sales_line_to_stores: {
      id: "sales_line_to_stores",
      leftTable: "sales_line",
      rightTable: "stores",
      on: "sales_line.store_id = stores.store_id",
      joinType: "inner",
      description: "Attach store metadata (zone, sqft, staff_count, open_date) to bill lines.",
    },
    sales_sku_day_to_products: {
      id: "sales_sku_day_to_products",
      leftTable: "sales_sku_day",
      rightTable: "products",
      on: "sales_sku_day.sku_id = products.sku_id",
      joinType: "inner",
      description: "Attach SKU catalogue attributes (category, subcategory, price_band, sku_name, vendor) to daily SKU sales, as sales_sku_day's own useWhen already promises.",
    },
    sales_sku_day_to_stores: {
      id: "sales_sku_day_to_stores",
      leftTable: "sales_sku_day",
      rightTable: "stores",
      on: "sales_sku_day.store_id = stores.store_id",
      joinType: "inner",
      description: "Attach store metadata (zone, sqft, staff_count, open_date) to daily SKU sales, as sales_sku_day's own useWhen already promises.",
    },
    fact_order_line_to_products: {
      id: "fact_order_line_to_products",
      leftTable: "fact_order_line",
      rightTable: "products",
      on: "fact_order_line.sku_id = products.sku_id",
      joinType: "inner",
      description: "Attach SKU catalogue attributes (category, subcategory, price_band, sku_name) to web order lines.",
    },
    fact_web_event_item_to_products: {
      id: "fact_web_event_item_to_products",
      leftTable: "fact_web_event_item",
      rightTable: "products",
      on: "fact_web_event_item.sku_id = products.sku_id",
      joinType: "inner",
      description: "Attach SKU catalogue attributes (category, price_band) to viewed/added/purchased web event items, as fact_web_event_item's own useWhen already promises.",
    },
    fact_returns_to_products: {
      id: "fact_returns_to_products",
      leftTable: "fact_returns",
      rightTable: "products",
      on: "fact_returns.sku_id = products.sku_id",
      joinType: "inner",
      description: "Attach SKU catalogue attributes (category, subcategory, price_band) to returned order lines — e.g. which category has the highest return rate.",
    },
    sales_line_to_customer_facts: {
      id: "sales_line_to_customer_facts",
      leftTable: "sales_line",
      rightTable: "customer_facts",
      on: "sales_line.customer_id = customer_facts.customer_id",
      joinType: "inner",
      description: "Attach the customer's first-order facts (first order's discount code, UTM source, category; orders_count; repeat flags) to bill lines — e.g. sales from customers acquired through a UTM source.",
    },
    sales_line_to_order_facts: {
      id: "sales_line_to_order_facts",
      leftTable: "sales_line",
      rightTable: "order_facts",
      on: "sales_line.txn_id = order_facts.txn_id",
      joinType: "inner",
      description: "Attach the ORDER's own facts (is_first_order, order_seq, discount_code, utm_source) to its lines — e.g. product sales from repeat orders only (filter is_first_order = 0), grouped by product_title.",
    },
    order_facts_to_customer_facts: {
      id: "order_facts_to_customer_facts",
      leftTable: "order_facts",
      rightTable: "customer_facts",
      on: "order_facts.customer_id = customer_facts.customer_id",
      joinType: "inner",
      description: "Attach the customer's first-order facts to each of their orders — e.g. repeat orders of customers whose first order used a code.",
    },
    v4_customer_day_to_customer_facts: {
      id: "v4_customer_day_to_customer_facts",
      leftTable: "v4_customer_day",
      rightTable: "customer_facts",
      on: "v4_customer_day.customer_id = customer_facts.customer_id",
      joinType: "inner",
      description: "Attach the customer's first-order facts to customer visits — e.g. identified sales by first-order UTM source.",
    },
    fact_price_change_to_products: {
      id: "fact_price_change_to_products",
      leftTable: "fact_price_change",
      rightTable: "products",
      on: "fact_price_change.sku_id = products.sku_id",
      joinType: "inner",
      description: "Attach SKU catalogue attributes (category, subcategory, price_band) to price-change events — e.g. markdown depth by category.",
    },
  },
};
}

/** One brand's semantic layer, built (see SEMANTIC_LAYER). */
function buildSemanticLayer(): SemanticLayer {
  const brand = getBrand();
  const layer = applyBrandOverlay(
    // Brand mode: the web session metrics read Shopify's session counts (shopify-sessions.ts),
    // v4_customer_day gains customers_came_back (customer-return.ts), and the Shopify
    // order-grain metrics are added (shopify-metrics.ts: Total sales breakdown, COD vs
    // prepaid, returning customer rate, product return rate, ABC grade, discount codes).
    // B9 (7-Oct-2026): the measures the composer kept hand-writing, and the order channel (composer-metrics.ts).
    applyComposerMetrics(
      applyShopifyMetrics(applyCustomerReturn(applyShopifySessions(baseSemanticLayer(), brand), brand), brand),
      brand,
    ),
    brand,
  );
  // Brand capability gating (../capability-gate.ts): metrics this brand's data
  // cannot feed become not_computable with the contract's unblocker, before any
  // consumer reads the layer. A no-op without a capabilities.json (legacy).
  applyCapabilityGate(layer);
  // Munim's number conventions (conventions.ts) written into every metric definition.
  applyConventions(layer);
  return layer;
}

/**
 * The semantic layer the CURRENT request's brand sees: the base, plus that
 * brand's semantic_overlay.json metric_overrides (brand-overlay.ts), gated by
 * its capabilities. Legacy (the demo) is the base exactly as before.
 *
 * Multi-brand: one layer per brand, built on first use inside that brand
 * (lib/brand-context.ts brandProxy) and dropped with the brand's state on
 * POST /api/brand/refresh. Every `SEMANTIC_LAYER.tables…` read goes to the
 * request's brand's own object.
 */
const layerOfBrand = brandScoped(buildSemanticLayer);
export const SEMANTIC_LAYER: SemanticLayer = brandProxy(() => layerOfBrand());

/** The current brand's layer as a plain object (not the per-brand proxy) — for structuredClone. */
export function semanticLayerNow(): SemanticLayer {
  return layerOfBrand();
}
// The capability gate's readers build the current brand's layer first (capability-gate.ts).
registerLayerBuilder(() => void SEMANTIC_LAYER.tables);

export type { SemanticLayer as SemanticLayerType };

/**
 * "table.metric" → the metric's display name for a chart title, without a trailing unit
 * ("Spend on Adsets Below Breakeven (₹)" → "Spend on Adsets Below Breakeven"); undefined when
 * the key is not a registered metric of the current brand's layer.
 */
export function metricKeyDisplayName(key: string): string | undefined {
  const [table, metric, ...rest] = key.split(".");
  if (!table || !metric || rest.length) return undefined;
  const name = SEMANTIC_LAYER.tables[table]?.metrics.find((m) => m.name === metric)?.displayName;
  return name?.replace(/\s*\([^)]*\)\s*$/, "").trim() || undefined;
}

/**
 * The ONE real table the executor addresses for a semantic table's
 * `realSource`, or null when there isn't one.
 *
 *   "data/v3/inventory_snapshot.parquet"                → "inventory_snapshot"
 *   "agg_customer_week"                                 → "agg_customer_week"  (unchanged)
 *   "data/v3/sales_line/ (monthly Parquet partitions)"  → "sales_line"
 *   "data/v3/footfall.parquet, agg_trading_day.parquet, …" → null
 *
 * The last two are 9-Sep fixes. A PARTITIONED table's realSource is a
 * directory plus a prose annotation, and the plain split-on-"/" returned
 * " (monthly Parquet partitions)" for it — a table name that matches nothing,
 * so every consumer keyed on it (the planner's "real table for rawSpec" line,
 * metric-tool's rawSpec-is-this-table test, findJoinPath's join target,
 * column-values' key) silently pointed at garbage for sales_line. A
 * MULTI-SOURCE realSource (the inputs scorecard lists six files) has no single
 * real table at all; it used to yield whichever file happened to be last,
 * which is worse than admitting there is none — hence `string | null`, and
 * callers that need a name skip the table instead of inventing one.
 */
export function rawTableName(realSource: string | null | undefined): string | null {
  // An LLM-written rawSpec can arrive without a table (24-Nov-2026 prod: a
  // TypeError here cost the agent a tool step); no table names no real table.
  if (typeof realSource !== "string") return null;
  if (realSource.includes(",")) return null; // several real files behind one semantic table
  const path = realSource.replace(/\s*\(.*\)\s*$/, "").trim().replace(/[/\\]+$/, "");
  const base = path.split(/[/\\]/).pop() ?? path;
  const name = base.replace(/\.(parquet|csv)$/i, "").trim();
  return name || null;
}

/**
 * The RAW table a semantic entity's own rows come from
 * ("data/v3/dim_sku.parquet" → "dim_sku"), or null for an entity with no
 * single scannable file. Only ever used for an equality check against a
 * caller-named table, so an entity whose realSource is prose, null, or a
 * multi-file list simply never matches.
 */
export function realTableNameOf(semanticTable: string): string | null {
  const t = SEMANTIC_LAYER.tables[semanticTable];
  return t?.realSource ? rawTableName(t.realSource) : null;
}

/**
 * Find a way to bring `neededColumn` onto `fromTable` via ONE join — for a
 * genuinely new column no form of already exists there (e.g. "category" on
 * a sku/store-grain inventory table), as opposed to a wrong-name filter
 * value (that's dimension-resolver.ts's job, no join needed).
 *
 * 1. A pre-declared joinRegistry entry FROM this table to one that has the
 *    column — the curated, human-reviewed path.
 * 2. If none: a declared key edge of the entity graph (entity-graph.ts
 *    ENTITY_KEYS) from this table's real table into a dimension table that
 *    is one row per its key — many-to-one or one-to-one, never a fan-out.
 *    The executor still checks match-rate and functional dependency before
 *    trusting a number.
 *
 * Pure and synchronous — everything here is already in memory.
 */
export function findJoinPath(fromTable: string, neededColumn: string): { table: string; on: string } | null {
  // Ask v2 (3-Oct-2026): resolved on the entity graph (entity-graph.ts) — the
  // curated joinRegistry entries first, then the declared key edges
  // (many-to-one / one-to-one only, into a one-row-per-key dimension). The
  // old fallback guessed from any shared `_id` column; the graph knows which
  // side is the key, so a fan-out is never proposed.
  return oneHopLookup(fromTable, neededColumn);
}

/**
 * Information NO table captures, anywhere. Included verbatim in the planner's
 * context so questions about these get an immediate, authoritative "we don't
 * capture this" instead of a scan-and-guess (e.g. "how many Indians bought
 * it" → customer nationality is simply not recorded). Extend this list when
 * a new "we don't have that" question class shows up in the gap log.
 */
export const NOT_CAPTURED: string[] = [
  "Customer names, phone numbers, age, gender or nationality — none of these are recorded (a customer dimension DOES exist with loyalty tier, home store, pincode and acquisition channel; it simply carries no personal identifiers)",
  // "In-store bill-level line items" used to be listed here as not captured —
  // stale (16-Sep-2026): sales_line IS bill-line grain (txn_id x sku_id) for
  // stores, not just fact_order_line for web. Removed rather than reworded;
  // sales_line's own TableDef description/useWhen is the authoritative text now.
  "Per-bill phone capture — no customer_phone_captured flag exists",
  "Staffing effectiveness — staff counts exist per store, but no shift/hour staffing data",
  "Expected/target intra-day curves — computed on demand, not stored",
];

/**
 * Five entries were removed from NOT_CAPTURED on 2026-08-26 because they had
 * become false, and this list is handed to the planner as authoritative — so a
 * stale entry does not merely omit an answer, it makes the model decline a
 * question it could have answered, in the confident voice of "we don't capture
 * this". That failure is harder to catch than a wrong number, because the
 * answer reads as candour.
 *
 * What each claimed, and what actually exists:
 *
 *  - "Inventory history — a single current snapshot, no stock-over-time"
 *    inventory_snapshot carries 540 daily snapshots, 2025-02-15 → 2026-08-08.
 *
 *  - "Store-level SKU sales — only at network grain"
 *    sales_sku_day is date × store × sku, 545,772 rows.
 *
 *  - "Profit/margin — no per-sale margin or P&L data"
 *    agg_trading_day carries cogs_inr AND gross_margin_pct; sales_sku_day
 *    carries net_sales_inr and cogs_inr, so margin is a subtraction.
 *
 *  - "SKU sales/revenue by drop — no revenue column"
 *    true of drop_sellthrough alone; drop_daily joined to sales_sku_day on
 *    sku × store × date gives it.
 *
 *  - Web funnel (asserted in answers rather than listed here): "session
 *    traffic, conversion funnels and cart abandonment are not captured".
 *    2026-08-31 update: the old web_funnel_daily/web_session/web_sku_daily
 *    set this entry originally referred to has been deleted and replaced by
 *    the Web Flow event model — fact_web_event(+item), bridge_client_customer,
 *    fact_order_line, fact_site_probe_minute, native_search_daily — which IS
 *    registered below, with session/funnel metrics computed via COUNT_DISTINCT
 *    directly on fact_web_event (safe for any date range; the old table's
 *    hourly/daily split existed specifically to avoid summing non-additive
 *    distinct counts, a problem COUNT_DISTINCT-per-query sidesteps entirely).
 *
 * Several of those tables are not registered in SEMANTIC_LAYER yet, so a
 * question needing them still cannot be answered — but the honest reason is
 * "that table is not wired up", not "the business does not record it". Before
 * adding an entry here, check the file is genuinely absent rather than merely
 * unregistered.
 */

// ── Metric Dictionary ─────────────────────────────────────────────────────────

/**
 * The nine metrics originally seeded into the Config · Metric Dictionary
 * screen. As of the metric-dictionary-governance work, the LIVE curated list
 * lives in Postgres (`metric_dictionary_entry`, see @workspace/db) — editable,
 * versioned (`metric_dictionary_changelog`), and domain/owner-tagged — not
 * this array. This array is kept only as the one-time seed data for that
 * table (see scripts/seed-metric-dictionary.ts) and as a record of the
 * original curated set; nothing reads it at request time anymore.
 *
 * Note this is NOT metrics-registry.ts — that file is the R1–R7 *report*
 * registry, a different concept entirely. The two are easy to confuse.
 */
export interface DictionaryEntry {
  /** Metric name in SEMANTIC_LAYER.tables[table].metrics */
  name: string;
  table: string;
  /** Display label, overriding the semantic layer's when the design differs */
  label: string;
  grain: string;
}

export const METRIC_DICTIONARY_SEED: DictionaryEntry[] = [
  { name: "net_sales", table: "v4_trading_day", label: "Sales", grain: "store × day" },
  { name: "bills", table: "v4_trading_day", label: "Bills", grain: "store × day" },
  { name: "avg_bill_value", table: "v4_trading_day", label: "Avg bill", grain: "store × day" },
  { name: "baseline", table: "v4_trading_day", label: "Baseline", grain: "store × weekday" },
  { name: "mtd_pace", table: "v4_trading_day", label: "MTD pace", grain: "store × month" },
  {
    name: "sell_through_by_drop",
    table: "drop_sellthrough",
    label: "Sell-through %",
    grain: "drop × SKU",
  },
  { name: "attach_rate", table: "order_lines", label: "Attach rate", grain: "store × day" },
  {
    name: "frozen_capital",
    table: "v4_inventory_snapshot",
    label: "Frozen value",
    grain: "store × SKU",
  },
  {
    name: "incremental_lift_pp",
    table: "campaigns",
    label: "Incremental lift",
    grain: "campaign",
  },
  {
    name: "identified_sales",
    table: "v4_customer_day",
    label: "Identified-customer sales",
    grain: "customer × day",
  },
];

export interface ResolvedDictionaryMetric {
  definition: string;
  formula: string;
  unit: string;
  baselineRule: string;
  /** Every dimension the metric can be split or filtered by: the table's
   *  declared columns plus the virtual dimensions the executor materialises
   *  for it (month, channel, customer_type…). Read from the semantic layer,
   *  never stored — the dictionary shows dimensions ON the metric row, there
   *  is deliberately no separate dimensions tab. */
  dimensions: string[];
}

/**
 * Resolve one (table, metric) ref against SEMANTIC_LAYER — the executable
 * definition a metric_dictionary_entry row points at, joined fresh on every
 * read so the dictionary can never state a stale formula/unit. Null when the
 * ref no longer resolves (the table got hidden, or the metric was renamed) —
 * that's a bug for the caller to surface, not paper over with a placeholder.
 */
export function resolveDictionaryMetric(
  table: string,
  metricName: string,
): ResolvedDictionaryMetric | null {
  const t = SEMANTIC_LAYER.tables[table];
  const metric = t?.metrics.find((m) => m.name === metricName);
  if (!t || !metric) return null;
  return {
    definition: metric.displayName,
    formula: metric.formulaDescription,
    unit: metric.unit,
    baselineRule: metric.baselineRule,
    dimensions: metricDimensions(t),
  };
}

/** Real + virtual dimensions of a table, deduplicated, declared order first. */
export function metricDimensions(t: TableDef): string[] {
  const virtual = VIRTUAL_DIMENSIONS.filter(
    (d) => d.table === t.name || (d.table === null && t.dateColumn !== null),
  ).map((d) => d.name);
  return [...new Set([...t.dimensions, ...virtual])];
}

export interface LineageNode {
  table: string;
  name: string;
  label: string;
  tier: MetricTier | undefined;
  kind: DriverEdge["kind"];
  direction: DriverEdge["direction"];
  relationship: string;
}

export interface Lineage {
  /** This metric's own DriverEdge.drivers — what causally explains it. */
  explainedBy: LineageNode[];
  /** Every metric elsewhere in SEMANTIC_LAYER whose drivers name this one —
   *  the reverse edge, what this metric causally explains. Computed by
   *  scanning every table on every call rather than a precomputed index:
   *  the driver tree is small (a few dozen edges total) and this keeps the
   *  reverse direction guaranteed consistent with the forward one — an
   *  index would be a second place to forget to update. */
  explains: LineageNode[];
}

/**
 * The causal lineage of one (table, metric) ref: what explains it and what
 * it explains, both directions read straight from DriverEdge — never a
 * separate lineage table to keep in sync. "Used in" (boards/pulses) is a
 * consumption relationship, not a causal one, so it's resolved in the route
 * from board_card/pulse_card instead of here.
 */
export function resolveLineage(table: string, metricName: string): Lineage {
  const own = SEMANTIC_LAYER.tables[table]?.metrics.find((m) => m.name === metricName);
  const explainedBy: LineageNode[] = (own?.drivers ?? []).map((edge) => ({
    table: edge.table,
    name: edge.metric,
    label: SEMANTIC_LAYER.tables[edge.table]?.metrics.find((m) => m.name === edge.metric)?.displayName ?? edge.metric,
    tier: metricTier(edge.table, edge.metric),
    kind: edge.kind,
    direction: edge.direction,
    relationship: edge.relationship,
  }));

  const explains: LineageNode[] = [];
  for (const t of Object.values(SEMANTIC_LAYER.tables)) {
    for (const m of t.metrics) {
      const edge = m.drivers?.find((d) => d.table === table && d.metric === metricName);
      if (!edge) continue;
      explains.push({
        table: t.name,
        name: m.name,
        label: m.displayName,
        tier: metricTier(t.name, m.name),
        kind: edge.kind,
        direction: edge.direction,
        relationship: edge.relationship,
      });
    }
  }

  return { explainedBy, explains };
}
