/**
 * Registry look-back scan — HANDOFF-actions-across-boards.md §10.2 / §21.1 (b),
 * the generic scanner: "a tile declares what to scan; a shared function decides
 * the band. New boards get 'what needs you today' without a provider file."
 *
 * Every MetricDef in the semantic layer that carries an `alertPolicies` entry
 * with a `lookback` block is scanned here — the same way, whichever board owns
 * it. One policy is one (metric × window): the policy's `windowDays` is the
 * window, its `lookback.expected` says what "should have been" (a sibling
 * metric such as the demand forecast, the weekday-matched baseline the
 * executor already computes, or a BUSINESS_TARGET), its `dimension` says
 * which entities are read (each store, each category…) and `lookback.entities`
 * whether the total is read too. The gate is `severityFor` — §9's one test —
 * with the usual swing read off the four prior same-length windows, exactly as
 * the RCA engine's premise check reads it.
 *
 * Detection is deterministic and never calls an LLM (§8 item 1). Every number
 * comes from `executeMetricCalls`, so the item and Ask Munim can never disagree
 * on a figure (munim-add-metric's "one computation, never two"). The rows land
 * in the insight ledger as server-authored items whose investigation target IS
 * the window they flagged, so the background pass narrates the right thing.
 *
 * This replaced scan/lookback.ts (the first slice, Sales only, 5-Sep) the
 * same night: its rules are now the two `net_sales` policies in schema.ts.
 */
import { aboveOrBelow, wholePct } from "@workspace/board-grammar";
import { executeMetricCalls, type MetricCall } from "../../ask/metric-tool.js";
import { BUSINESS_TARGETS } from "../../ask/semantic-layer/business-targets.js";
import { SEMANTIC_LAYER, type AlertPolicy, type LookbackSpec, type MetricDef } from "../../ask/semantic-layer/schema.js";
import { logger } from "../../../lib/logger.js";
import { isMetricAvailable } from "../../../lib/capabilities.js";
import { brandHasPhysicalStores, isActionBoardVisible } from "../capability-filter.js";
import { byUnit, inr, pct } from "../format.js";
import type { AuthoredItem } from "../insight-ledger.js";
import { mapWithConcurrency } from "../pass-plan.js";
import { DEFAULT_FLOOR_PCT, severityFor } from "../severity.js";
import type { ActionDriver, FlaggedEntity, InvestigationTarget } from "../types.js";

/** This window plus the four prior same-length windows the swing is read from — the engine's own count. */
const HISTORY_WINDOWS = 4;

export interface RegistryPolicy {
  table: string;
  metric: MetricDef;
  policy: AlertPolicy & { lookback: LookbackSpec };
}

/**
 * Every (metric × policy) the registry declares a look-back for. Six policies
 * are declared today, all in `schema.ts`, next to the metric they belong to
 * (HANDOFF-actions-across-boards.md §21.3):
 *
 * | Metric                              | Windows  | Expected                                     | Entities         | Board            |
 * |--------------------------------------|----------|-----------------------------------------------|------------------|-------------------|
 * | `v4_trading_day.net_sales`            | 7, 28    | `metric`: `forecast_net_sales`                 | each store + net | network-pulse     |
 * | `v4_inventory_snapshot.days_of_cover` | 28       | `target`: `cover_days_target_band` (low edge)  | each category    | inventory-aging   |
 * | `fact_order_line.web_conversion_window` | 7, 28, 7 | `trailing` 28 days (7, 28); `target`: `website_conversion_rate_min_pct` (7) | the website (total) | web-flow |
 *
 * (`net_sales` and `web_conversion_window` each carry more than one
 * `alertPolicies[]` entry — one per window/expected pair above — which is why
 * three metrics add up to six policies.) Read this table before opening
 * `schema.ts` to see what is scanned; open `schema.ts` for the exact
 * `materiality` / `floorPct` / action-template wording per policy.
 */
/**
 * Brand gating (brand contract §1): a look-back is scanned only when its board
 * is visible and the brand's data feeds both the metric and the sibling metric
 * it is measured against. Always true in legacy mode.
 */
function policyFedByBrand(table: string, metric: MetricDef, lookback: LookbackSpec): boolean {
  if (!isActionBoardVisible(lookback.board)) return false;
  if (!isMetricAvailable(`${table}.${metric.name}`)) return false;
  if (lookback.expected.kind === "metric" && !isMetricAvailable(`${table}.${lookback.expected.metric}`)) return false;
  return true;
}

export function lookbackPolicies(): RegistryPolicy[] {
  const out: RegistryPolicy[] = [];
  for (const [table, def] of Object.entries(SEMANTIC_LAYER.tables)) {
    for (const metric of def.metrics ?? []) {
      for (const policy of metric.alertPolicies ?? []) {
        if (policy.lookback && policyFedByBrand(table, metric, policy.lookback)) {
          out.push({ table, metric, policy: policy as AlertPolicy & { lookback: LookbackSpec } });
        }
      }
    }
  }
  return out;
}

/** One entity's numbers over the policy's window, the swing behind them, and the share_of figure when the policy asks for one. */
export interface EntityCheck {
  /** null = the total (no dimension). */
  key: string | null;
  label: string;
  observed: number;
  expected: number;
  deviationPct: number;
  typicalDeviationPct: number;
  historyPoints: number;
  /** The `share_of` metric's value over the same window, when the policy's impact needs it. */
  shareBase?: number;
}

interface WindowValues {
  /** keyed by the dimension value ("" for the total) */
  byKey: Map<string, { value: number; label: string }>;
}

function keyOf(row: Record<string, unknown>, dimension: string): string {
  return String(row[dimension] ?? "");
}

function labelOf(row: Record<string, unknown>, dimension: string): string {
  const stem = dimension.replace(/_id$/, "");
  for (const k of [`${stem}_name`, "name", "label", dimension]) {
    const v = row[k];
    if (typeof v === "string" && v) return v;
  }
  return keyOf(row, dimension);
}

function valuesOf(result: Awaited<ReturnType<typeof executeMetricCalls>>[number] | undefined, dimension: string | null): WindowValues | null {
  if (!result || result.status !== "ok") return null;
  const byKey = new Map<string, { value: number; label: string }>();
  if (dimension) {
    for (const row of result.series ?? []) {
      const v = row["value"];
      if (typeof v === "number" && Number.isFinite(v)) byKey.set(keyOf(row, dimension), { value: v, label: labelOf(row, dimension) });
    }
  } else if (typeof result.value === "number" && Number.isFinite(result.value)) {
    byKey.set("", { value: result.value, label: "" });
  }
  return { byKey };
}

/**
 * The calls one policy needs, for one entity mode (per dimension key, or the
 * total): observed and expected over this window and the four prior ones, in
 * a fixed order, so `readChecks` can pair them back up.
 */
export function callsFor(p: RegistryPolicy, mode: "each" | "total"): MetricCall[] {
  const dimension = mode === "each" && p.policy.dimension ? [p.policy.dimension] : undefined;
  const n = p.policy.windowDays;
  const base = (metric: string, k: number): MetricCall => ({
    table: p.table,
    metric,
    dimension,
    dateRange: { lastNDays: n, offsetPeriods: k },
  });
  const calls: MetricCall[] = [];
  const exp = p.policy.lookback.expected;
  // A target is a constant: one window, no swing to read (a registry function
  // may not honour offsets, and a swing against a fixed number says little).
  const windows = exp.kind === "target" ? 0 : HISTORY_WINDOWS;
  for (let k = 0; k <= windows; k++) {
    calls.push(base(p.metric.name, k));
    if (exp.kind === "metric") calls.push(base(exp.metric, k));
    else if (exp.kind === "weekday_matched") calls.push({ ...base(p.metric.name, k), baselineWindow: n });
    // The N days immediately before window k — the Web Flow board's own baseline shape.
    else if (exp.kind === "trailing") calls.push({ ...base(p.metric.name, 0), dateRange: { lastNDays: exp.days, offsetDays: n * (k + 1) } });
  }
  if (p.policy.impact.kind === "share_of" || p.policy.impact.kind === "restore_stock") {
    const s = p.policy.impact;
    calls.push({ table: s.table ?? p.table, metric: s.metric, dimension, filters: s.filters, dateRange: { lastNDays: n } });
  }
  return calls;
}

function targetExpected(p: RegistryPolicy): number | null {
  const exp = p.policy.lookback.expected;
  if (exp.kind !== "target") return null;
  const t = BUSINESS_TARGETS[exp.targetKey];
  if (!t) return null;
  // A band: what "short" means depends on which way is bad — below the low
  // edge for direction "down", above the high edge for "up".
  if (t.comparator === "band") return p.policy.direction === "up" ? (t.value_high ?? t.value) : t.value;
  return t.value;
}

/** Pure: pair the executed calls back into one check per entity. */
export function readChecks(p: RegistryPolicy, mode: "each" | "total", results: Awaited<ReturnType<typeof executeMetricCalls>>, noStores = false): EntityCheck[] {
  const dimension = mode === "each" ? p.policy.dimension : null;
  const exp = p.policy.lookback.expected;
  const perWindow = exp.kind === "target" ? 1 : 2;
  const windows = exp.kind === "target" ? 0 : HISTORY_WINDOWS;
  const observed: (WindowValues | null)[] = [];
  const expected: (WindowValues | null)[] = [];
  for (let k = 0; k <= windows; k++) {
    observed.push(valuesOf(results[k * perWindow], dimension));
    expected.push(exp.kind === "target" ? null : valuesOf(results[k * perWindow + 1], dimension));
  }
  const needsBase = p.policy.impact.kind === "share_of" || p.policy.impact.kind === "restore_stock";
  const share = needsBase ? valuesOf(results[(windows + 1) * perWindow], dimension) : null;
  const constant = targetExpected(p);

  const out: EntityCheck[] = [];
  for (const [key, now] of observed[0]?.byKey ?? []) {
    const expNow = constant ?? expected[0]?.byKey.get(key)?.value ?? null;
    if (expNow === null || expNow === 0) continue;
    const deviationPct = ((now.value - expNow) / expNow) * 100;
    const prior: number[] = [];
    for (let k = 1; k <= HISTORY_WINDOWS; k++) {
      const o = observed[k]?.byKey.get(key)?.value;
      const e = constant ?? expected[k]?.byKey.get(key)?.value;
      if (o !== undefined && e !== undefined && e !== null && e !== 0) prior.push(Math.abs(((o - e) / e) * 100));
    }
    // Trimmed mean, as the engine's gate does: with ≥3 prior windows drop the
    // single largest so one festival window cannot deafen the swing.
    const sorted = [...prior].sort((a, b) => a - b);
    const pool = sorted.length >= 3 ? sorted.slice(0, -1) : sorted;
    const typical = pool.length ? pool.reduce((a, b) => a + b, 0) / pool.length : 0;
    const check: EntityCheck = {
      key: dimension ? key : null,
      label: dimension ? now.label || key : (noStores ? p.policy.lookback.totalLabelNoStores : undefined) ?? p.policy.lookback.totalLabel ?? "The network",
      observed: Number(now.value.toFixed(2)),
      expected: Number(expNow.toFixed(2)),
      deviationPct: Number(deviationPct.toFixed(1)),
      typicalDeviationPct: Number(typical.toFixed(1)),
      historyPoints: prior.length,
    };
    const sb = share?.byKey.get(key)?.value;
    if (sb !== undefined) check.shareBase = sb;
    out.push(check);
  }
  return out;
}

function expectedLabel(p: RegistryPolicy): string {
  const exp = p.policy.lookback.expected;
  if (exp.kind === "metric") return exp.label;
  // Plain words (ACTIONS-RENDERING-GUIDELINES §0.3): never "baseline" or "band".
  if (exp.kind === "weekday_matched") return "normal level for these weekdays";
  if (exp.kind === "trailing") return `level over the ${exp.days} days before`;
  const t = BUSINESS_TARGETS[exp.targetKey];
  return t?.comparator === "band" ? "target range" : "target";
}

function windowPhrase(n: number): string {
  return n === 1 ? "yesterday" : `the last ${n} days`;
}

function fill(template: string, vars: Record<string, string>): string {
  return template.replace(/\{(\w+)\}/g, (_, k: string) => vars[k] ?? `{${k}}`);
}

function entityFor(dimension: string | null, c: EntityCheck): FlaggedEntity | null {
  if (c.key === null || !dimension) return null;
  const kind: FlaggedEntity["kind"] | null = dimension === "store_id" ? "store" : dimension === "sku_id" ? "sku" : dimension === "category" ? "category" : null;
  return kind ? { kind, id: c.key, label: c.label } : null;
}

/** ₹ at stake over the window, by the policy's impact rule. */
export function impactOf(p: RegistryPolicy, c: EntityCheck): number {
  const gap = c.expected - c.observed;
  switch (p.policy.impact.kind) {
    case "gap_vs_expected":
      return Math.max(p.policy.direction === "up" ? -gap : gap, 0);
    case "value":
      return Math.max(c.observed, 0);
    case "share_of":
      // The deviation as a share of the named ₹ figure — "conversion 10%
      // under its baseline puts roughly 10% of the window's web sales at
      // stake". A scale, stated as one in the contextLine, never lost sales.
      return c.shareBase !== undefined ? Math.max((Math.abs(c.deviationPct) / 100) * c.shareBase, 0) : 0;
    case "restore_stock":
      // cover = stock ÷ daily COGS, so the stock that closes the gap is
      // (expected − observed) days × (stock ÷ observed days).
      return c.shareBase !== undefined && c.observed > 0 ? Math.max(((c.expected - c.observed) / c.observed) * c.shareBase, 0) : 0;
    default:
      return 0;
  }
}

/** Pure: the row for one entity once the numbers are in — null when it does not clear the policy. */
export function registryItem(p: RegistryPolicy, c: EntityCheck, brand: { noStores?: boolean } = {}): AuthoredItem | null {
  const { policy, metric } = p;
  const lb = policy.lookback;
  const n = policy.windowDays;
  const impactInr = impactOf(p, c);
  // The engine's own gate: a deviation is judged against the larger of the
  // 4% noise floor and the entity's usual swing over windows of this length.
  const spread = Math.max(c.typicalDeviationPct, policy.floorPct ?? DEFAULT_FLOOR_PCT);
  const verdict = severityFor(policy, {
    table: p.table,
    metric: metric.name,
    dimension: c.key === null ? null : policy.dimension,
    key: c.key,
    windowDays: n,
    observed: c.observed,
    expected: c.expected,
    deviationPct: c.deviationPct,
    spreadPct: c.typicalDeviationPct,
    sev: Math.abs(c.deviationPct) / spread,
    impactInr,
    method: policy.baseline.method,
    historyPoints: c.historyPoints,
  });
  if (!verdict) return null;

  const expLabel = expectedLabel(p);
  const window = windowPhrase(n);
  const fmt = (v: number) => byUnit(v, metric.unit, metric);
  const swing = pct(c.typicalDeviationPct).replace("+", "");
  const hasSwing = c.historyPoints > 0 && c.typicalDeviationPct > 0;
  const gap = c.expected - c.observed;
  const vars = { name: c.label, n: String(n), window, metric: metric.displayName, expected: expLabel };
  const drivers: ActionDriver[] = [
    { label: "Observed", value: fmt(c.observed), unit: window },
    {
      label: expLabel.charAt(0).toUpperCase() + expLabel.slice(1),
      value: fmt(c.expected),
      unit: lb.expected.kind === "target" ? "the declared target" : lb.expected.kind === "trailing" ? "the days before the window" : "same days",
    },
    // A swing is quoted only when there is one (history, and above zero) — never "±0.0%".
    { label: "Gap", value: fmt(gap), unit: hasSwing ? `${pct(c.deviationPct)} · normally moves ±${swing}` : `${pct(c.deviationPct)} against its ${expLabel}` },
  ];
  if (policy.impact.kind === "share_of" && c.shareBase !== undefined) {
    drivers.push({ label: policy.impact.label, value: inr(c.shareBase), unit: `${window} · ${inr(impactInr)} at that rate` });
  }
  if (policy.impact.kind === "restore_stock" && c.shareBase !== undefined) {
    drivers.push({ label: policy.impact.label, value: inr(impactInr), unit: `on ${inr(c.shareBase)} held today · a purchase requirement, not lost sales` });
  }
  const stake =
    policy.impact.kind === "share_of"
      ? `${inr(impactInr)} of ${policy.impact.label.toLowerCase()} at that rate (a scale, not lost sales)`
      : policy.impact.kind === "restore_stock"
        ? `${inr(impactInr)} of stock to buy to close the gap (not lost sales)`
        : `${inr(impactInr)} ${policy.direction === "up" ? "above" : "short"} over ${window}`;
  const basis = lb.basis ?? `compared with its ${expLabel}, not last year`;
  const investigable = lb.investigate !== false;
  const target: InvestigationTarget | null = investigable
    ? {
        table: p.table,
        metric: metric.name,
        filters: c.key === null || !policy.dimension ? [] : [{ column: policy.dimension, op: "eq", value: c.key }],
        windowDays: n,
        entityLabel: c.key === null ? c.label.toLowerCase() : c.label,
      }
    : null;

  return {
    patternKey: `${p.table}.${metric.name}:${c.key ?? "total"}:${n}d`,
    severity: verdict.severity,
    impactInr,
    // Plain voice (ACTIONS-RENDERING-GUIDELINES §0): the thing, then what happened to it.
    title: `${c.label} is ${aboveOrBelow(c.deviationPct)} its ${expLabel} over ${window}`,
    // A target has no swing to quote (one window, a fixed number), and a
    // swing of 0 is no measurement either — the clause is dropped, never "±0.0%".
    body: `${metric.displayName}: ${fmt(c.observed)} over ${window}, against ${fmt(c.expected)} for its ${expLabel}.${hasSwing ? ` Over ${n}-day periods it normally moves by about ${wholePct(c.typicalDeviationPct)} either way.` : ""}`,
    action: fill(c.key === null ? ((brand.noStores ? lb.action.noStores : undefined) ?? lb.action.total ?? lb.action.each) : lb.action.each, vars),
    contextLine: `How we measured: ${basis} · ${stake}`,
    // No `why` yet: that is the investigation's to write (needsInvestigation
    // is "target and no why"), and this target IS the window the row names.
    why: null,
    drivers,
    // The entity is what the cross-board de-dup merges on (§18.3): a store's
    // one-day miss and its 7-day look-back, a category's cover gap and the
    // holistic scan's read of the same category, are one real-world thing.
    entity: entityFor(policy.dimension, c),
    target,
  };
}

/**
 * Which readings a policy takes. A brand with no physical stores has one
 * `store_id` key (PilotStore's `web`, "Online store") whose numbers ARE the
 * total: reading both flagged one shortfall twice — once as a "store", once
 * as "the network" — so a store_id policy reads the total only there.
 */
export function entityModes(p: RegistryPolicy, noStores = false): ("each" | "total")[] {
  if (noStores && p.policy.dimension === "store_id") return ["total"];
  const modes: ("each" | "total")[] =
    p.policy.lookback.entities === "both" ? ["each", "total"] : [p.policy.lookback.entities ?? (p.policy.dimension ? "each" : "total")];
  return modes.filter((m) => m === "total" || p.policy.dimension);
}

export interface RegistryScanResult {
  /** Items grouped by the board slug that owns each policy. */
  byBoard: Map<string, AuthoredItem[]>;
  checked: number;
  policies: number;
  ms: number;
}

/**
 * Every registered look-back policy, each entity mode it asks for. One
 * policy is one executor batch (10–11 calls) whatever the entity count; three
 * batches run at a time — the measured ceiling for the single-process data
 * service. A policy whose calls fail is skipped and logged, never silently
 * emitted as "fine".
 */
export async function registryLookbackScan(): Promise<RegistryScanResult> {
  const t0 = performance.now();
  const policies = lookbackPolicies();
  const noStores = !brandHasPhysicalStores();
  const jobs = policies.flatMap((p) => entityModes(p, noStores).map((mode) => ({ p, mode })));
  const byBoard = new Map<string, AuthoredItem[]>();
  let checked = 0;
  await mapWithConcurrency(jobs, 3, async ({ p, mode }) => {
    try {
      // Every call is needed: Ask's 8-call cap dropped the oldest history
      // window and the share_of base (calls 9–11) without a word.
      const calls = callsFor(p, mode);
      const results = await executeMetricCalls(calls, calls.length);
      const failed = results.find((r) => r.status !== "ok");
      if (failed) {
        logger.warn({ table: p.table, metric: p.metric.name, windowDays: p.policy.windowDays, mode, status: failed.status, reason: failed.reason }, "registry-scan: a call failed — policy skipped this pass");
        return;
      }
      const checks = readChecks(p, mode, results, noStores);
      checked += checks.length;
      for (const c of checks) {
        const item = registryItem(p, c, { noStores });
        if (item) byBoard.set(p.policy.lookback.board, [...(byBoard.get(p.policy.lookback.board) ?? []), item]);
      }
    } catch (err) {
      logger.warn({ err, table: p.table, metric: p.metric.name, windowDays: p.policy.windowDays, mode }, "registry-scan: policy threw — skipped this pass");
    }
  });
  const flagged = [...byBoard.values()].reduce((n, xs) => n + xs.length, 0);
  logger.info({ policies: policies.length, checked, flagged, boards: [...byBoard.keys()] }, "registry-scan: done");
  return { byBoard, checked, policies: policies.length, ms: performance.now() - t0 };
}
