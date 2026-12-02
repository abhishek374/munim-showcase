/**
 * Root and symptoms — T4 (.agents/specs/tds-reading-2026-09-27-plan.md). Pure.
 *
 * A store-week problem produces one row per SKU per board; twenty symptoms
 * bury the one cause (HANDOFF-actions-across-boards.md §19). This module
 * groups rows that share a VERIFIED upstream fact, by graph traversal over
 * facts the ledger already holds — never text similarity, never a model call:
 *
 *   a. Same verified target — rows whose investigation resolved to the same
 *      `targetKey` (investigation-target.ts `ledgerKeyForTarget`: the engine
 *      run the pass already shared between them, §18.2) AND whose outcome is
 *      `explained` or `partial` with at least one supported slice. The ROOT
 *      is the row the investigation is about — the store's own row for a
 *      store-week run (`ownsTarget`); with no such row in the list there is
 *      no cluster. A row that only BORROWED the run (a stock-out SKU at that
 *      store is investigated as the store's week) is a symptom only when the
 *      investigation names it: a supported slice on that SKU, or, for a
 *      stock-out item, a supported stock-out driver. Sharing a store and a
 *      week is not sharing a cause (28-Sep-2026).
 *   b. Lineage — a row on metric M whose investigation found a consistent
 *      driver D (classify-checks `driverConsistent`: anomalous, moving the
 *      declared way), where the semantic layer's DriverEdge for M names D
 *      (`resolveLineage(M).explainedBy`), and a flagged row on D exists for
 *      the same entity and window → the D row is the root, M's row a child.
 *
 * `inconclusive` / `not-an-anomaly` / missing investigations never cluster:
 * there is no verified fact to share. A row joins at most one cluster, the
 * target rule first. A cluster of one is a single. Output order is
 * deterministic: clusters by their most severe row, then total impact, then
 * root key; children the same way.
 */
import type { Investigation } from "../ask/rca-engine.js";
import { resolveLineage } from "../ask/semantic-layer/schema.js";
import { driverConsistent, isCalendarSlice, STOCKOUT_DRIVER } from "./classify-checks.js";
import { ledgerKeyForTarget } from "./investigation-target.js";
import { SEVERITY_ORDER, type ActionCluster, type ActionSeverity, type InsightRow, type InvestigationTarget } from "./types.js";

/** A metric ref as the semantic layer names it. */
export interface MetricRef {
  table: string;
  metric: string;
}

/** What one investigation verified — the only facts the rules read. */
export interface ClusterFacts {
  outcome: Investigation["outcome"];
  /** The engine's window label ("2026-08-02 → 2026-08-08 vs …"), for the root label's date. */
  window: string | null;
  /** Supported, non-calendar slices — the verified fact behind rule (a). */
  supportedSlices: number;
  /** What those slices name ("sku_id" = "sku-plush-09") — how a borrowed-run row is shown to be a symptom. */
  supportedSliceKeys: { dimension: string; key: string }[];
  /** Declared drivers that moved with the primary (classify-checks: consistent) — the fact behind rule (b). */
  supportedDrivers: MetricRef[];
}

/** The shape both rules read. Built from an InsightRow by `rowLikeOf`; tests build it directly. */
export interface LedgerRowLike {
  ledgerKey: string;
  /** "table.metric" — the row's own metric, null for a lifecycle-only row. */
  metric: string | null;
  /** The ledger's entity key ("store|s10", "category|Bags & Totes") — the same-entity join for rule (b). */
  entity: string | null;
  /** How the narration names the entity ("HSR Layout") — the root label. */
  entityLabel: string | null;
  windowDays: number | null;
  /** `ledgerKeyForTarget(target)` — the shared engine run, the join for rule (a). Null = not investigable. */
  targetKey: string | null;
  /** The row's own entity is what its target investigates — only such a row can be a root of rule (a). */
  ownsTarget: boolean;
  /** A stock-out item — a symptom of a supported stock-out driver. */
  stockout: boolean;
  severity: ActionSeverity;
  impactRupees: number;
  /** null = never investigated (or the investigation is not on record). */
  facts: ClusterFacts | null;
}

export interface Cluster<T extends LedgerRowLike = LedgerRowLike> {
  /** `target:<targetKey>` or `lineage:<root ledgerKey>` — which rule made it, stable across runs. */
  key: string;
  root: T;
  children: T[];
  label: string;
}

export interface ClusterOptions {
  /** DriverEdge lookup — `resolveLineage` by default; tests may inject a fixture. */
  lineage?: (table: string, metric: string) => MetricRef[];
}

const rank = (a: LedgerRowLike, z: LedgerRowLike): number =>
  SEVERITY_ORDER[a.severity] - SEVERITY_ORDER[z.severity] || z.impactRupees - a.impactRupees || (a.ledgerKey < z.ledgerKey ? -1 : a.ledgerKey > z.ledgerKey ? 1 : 0);

/** Split "v4_trading_day.net_sales" at its last dot; null when it is not a table.metric ref. */
export function metricRefOf(metric: string | null): MetricRef | null {
  if (!metric) return null;
  const i = metric.lastIndexOf(".");
  if (i <= 0 || i === metric.length - 1) return null;
  return { table: metric.slice(0, i), metric: metric.slice(i + 1) };
}

/** The verified facts of one investigation — the engine's own verdicts, re-read, never re-derived. */
export function clusterFactsOf(inv: Investigation): ClusterFacts {
  const supported = inv.hypotheses.filter((h) => h.verification?.verdict === "supported" && !isCalendarSlice(h.dimension, h.contributorKey));
  const supportedSlices = supported.length;
  const supportedSliceKeys = supported.flatMap((h) => [{ dimension: h.dimension, key: h.contributorKey }, ...(h.segment ?? []).map((s) => ({ dimension: s.column, key: s.value }))]);
  const supportedDrivers: MetricRef[] = [];
  for (const d of inv.driverChecks ?? []) {
    if (d.status !== "ok" || d.anomalous !== true || !driverConsistent(d, inv.totalDelta.pctChange)) continue;
    const ref = metricRefOf(d.metric);
    if (ref) supportedDrivers.push(ref);
  }
  return { outcome: inv.outcome, window: inv.window || null, supportedSlices, supportedSliceKeys, supportedDrivers };
}

/** "store|s10" against a target filtered on store_id → true; "sku|…" against the same target → false (it borrowed the store's run). */
export function ownsTarget(entity: string | null, target: InvestigationTarget | null): boolean {
  if (!target) return false;
  const kind = entity?.split("|")[0] || null;
  if (!target.filters.length) return kind === null;
  return kind !== null && target.filters.some((f) => f.column === kind || f.column.startsWith(`${kind}_`));
}

/** Does this investigation point at the row — a supported slice on its entity, or a supported stock-out driver for a stock-out item? */
export function namedBy(facts: ClusterFacts, r: LedgerRowLike): boolean {
  if (r.stockout && facts.supportedDrivers.some((d) => `${d.table}.${d.metric}` === STOCKOUT_DRIVER)) return true;
  const [kind, ...rest] = (r.entity ?? "").split("|");
  const id = rest.join("|").replace(/^name:/, "");
  if (!kind || !id) return false;
  return facts.supportedSliceKeys.some((s) => (s.dimension === kind || s.dimension.startsWith(`${kind}_`)) && s.key === id);
}

/** An InsightRow as the rules see it; `inv` is the row's stored investigation (null when none). */
export function rowLikeOf(row: InsightRow, inv: Investigation | null): LedgerRowLike & { row: InsightRow } {
  // Severity and impact follow the row's most severe / largest item, as the
  // pass ranks (background-pass.ts); an authored row carries its own.
  const lead = [...row.itemRefs].sort((a, z) => SEVERITY_ORDER[a.severity] - SEVERITY_ORDER[z.severity] || z.impactRupees - a.impactRupees)[0];
  return {
    row,
    ledgerKey: row.ledgerKey,
    metric: row.metric ?? (row.target ? `${row.target.table}.${row.target.metric}` : null),
    entity: row.entity,
    entityLabel: row.target?.entityLabel ?? null,
    windowDays: row.windowDays ?? row.target?.windowDays ?? null,
    targetKey: row.target ? ledgerKeyForTarget(row.target) : null,
    ownsTarget: ownsTarget(row.entity, row.target),
    stockout: row.itemRefs.some((ref) => ref.itemId.startsWith("stockout:")),
    severity: row.severity ?? lead?.severity ?? "worth_knowing",
    impactRupees: row.impactInr ?? lead?.impactRupees ?? 0,
    facts: inv ? clusterFactsOf(inv) : null,
  };
}

/** A verified investigation: explained or partial, with at least one supported slice (rule a's precondition). */
export function isVerified(facts: ClusterFacts | null): facts is ClusterFacts {
  return facts !== null && (facts.outcome === "explained" || facts.outcome === "partial") && facts.supportedSlices > 0;
}

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

/**
 * "7 days to 8 Aug" from the engine's window label ("2026-08-02 → 2026-08-08
 * vs …", or a single day "2026-08-08 vs …"); "last 7 days" when the label
 * carries no date. The date is a ledger fact; nothing here reads the clock.
 */
export function windowPhrase(windowDays: number | null, window: string | null): string {
  const days = windowDays ?? null;
  const m = window ? /^(\d{4})-(\d{2})-(\d{2})(?: → (\d{4})-(\d{2})-(\d{2}))?/.exec(window) : null;
  const end = m ? (m[4] ? `${parseInt(m[6]!, 10)} ${MONTHS[parseInt(m[5]!, 10) - 1]}` : `${parseInt(m[3]!, 10)} ${MONTHS[parseInt(m[2]!, 10) - 1]}`) : null;
  if (days === 1) return end ? end : "the day";
  const span = days ? `${days} days` : null;
  if (end) return span ? `${span} to ${end}` : `to ${end}`;
  return span ? `last ${span}` : "this window";
}

/** "<entity> · <window> — <N> items share this cause" — ledger facts only. */
export function clusterLabel(root: LedgerRowLike, size: number): string {
  const entity = root.entityLabel ?? root.entity?.split("|").pop() ?? "this entity";
  return `${entity} · ${windowPhrase(root.windowDays, root.facts?.window ?? null)} — ${size} item${size === 1 ? "" : "s"} share this cause`;
}

/**
 * The two rules, in order. Rows are never mutated; `clusters` and `singles`
 * together are exactly the input (each row once).
 */
export function clusterActionRows<T extends LedgerRowLike>(rows: T[], opts: ClusterOptions = {}): { clusters: Cluster<T>[]; singles: T[] } {
  const lineage = opts.lineage ?? ((table, metric) => resolveLineage(table, metric).explainedBy.map((n) => ({ table: n.table, metric: n.name })));
  const assigned = new Set<string>();
  const clusters: Cluster<T>[] = [];

  // (a) Same verified target — the run the pass already shared.
  const byTarget = new Map<string, T[]>();
  for (const r of rows) {
    if (!r.targetKey || !isVerified(r.facts)) continue;
    byTarget.set(r.targetKey, [...(byTarget.get(r.targetKey) ?? []), r]);
  }
  for (const [targetKey, members] of [...byTarget.entries()].sort(([a], [z]) => (a < z ? -1 : 1))) {
    if (members.length < 2) continue;
    // The root is the row the run is about; the rest join only if they are
    // about it too, or the run names them. Anything else stays a single.
    const root = members.filter((m) => m.ownsTarget).sort(rank)[0];
    if (!root || !isVerified(root.facts)) continue;
    const facts = root.facts;
    const children = members.filter((m) => m !== root && (m.ownsTarget || namedBy(facts, m))).sort(rank);
    if (!children.length) continue;
    for (const m of [root, ...children]) assigned.add(m.ledgerKey);
    clusters.push({ key: `target:${targetKey}`, root, children, label: clusterLabel(root, children.length + 1) });
  }

  // (b) Lineage — M's verified driver D, declared on M, flagged on D for the same entity and window.
  const byMetric = new Map<string, T[]>();
  for (const r of rows) if (r.metric) byMetric.set(r.metric, [...(byMetric.get(r.metric) ?? []), r]);
  const lineageChildren = new Map<string, { root: T; children: T[] }>();
  for (const r of [...rows].sort(rank)) {
    if (assigned.has(r.ledgerKey) || !r.facts || !isVerified(r.facts) || !r.entity || r.windowDays === null) continue;
    const own = metricRefOf(r.metric);
    if (!own) continue;
    const declared = lineage(own.table, own.metric);
    for (const d of r.facts.supportedDrivers) {
      if (!declared.some((e) => e.table === d.table && e.metric === d.metric)) continue;
      const roots = (byMetric.get(`${d.table}.${d.metric}`) ?? [])
        .filter((x) => x.ledgerKey !== r.ledgerKey && !assigned.has(x.ledgerKey) && x.entity === r.entity && x.windowDays === r.windowDays)
        .sort(rank);
      const root = roots[0];
      if (!root) continue;
      const entry = lineageChildren.get(root.ledgerKey) ?? { root, children: [] };
      entry.children.push(r);
      lineageChildren.set(root.ledgerKey, entry);
      assigned.add(r.ledgerKey);
      break;
    }
  }
  for (const [rootKey, { root, children }] of [...lineageChildren.entries()].sort(([a], [z]) => (a < z ? -1 : 1))) {
    // A root that itself became a child of another lineage root (a chain) is
    // still a valid root here — it was not `assigned` when its children joined.
    // Guard the one impossible case anyway: a root already counted elsewhere.
    if (clusters.some((c) => c.root.ledgerKey === rootKey || c.children.some((x) => x.ledgerKey === rootKey))) continue;
    assigned.add(rootKey);
    const ordered = [...children].sort(rank);
    clusters.push({ key: `lineage:${rootKey}`, root, children: ordered, label: clusterLabel(root, ordered.length + 1) });
  }

  const singles = rows.filter((r) => !assigned.has(r.ledgerKey));
  clusters.sort((a, z) => {
    const sevA = Math.min(...[a.root, ...a.children].map((r) => SEVERITY_ORDER[r.severity]));
    const sevZ = Math.min(...[z.root, ...z.children].map((r) => SEVERITY_ORDER[r.severity]));
    if (sevA !== sevZ) return sevA - sevZ;
    const impA = [a.root, ...a.children].reduce((n, r) => n + r.impactRupees, 0);
    const impZ = [z.root, ...z.children].reduce((n, r) => n + r.impactRupees, 0);
    if (impA !== impZ) return impZ - impA;
    return a.root.ledgerKey < z.root.ledgerKey ? -1 : a.root.ledgerKey > z.root.ledgerKey ? 1 : 0;
  });
  return { clusters, singles };
}

/** The `cluster` field for every row in a cluster, keyed by ledgerKey — what the route stamps. */
export function clusterStamps<T extends LedgerRowLike>(clusters: Cluster<T>[]): Map<string, ActionCluster> {
  const out = new Map<string, ActionCluster>();
  for (const c of clusters) {
    const size = c.children.length + 1;
    out.set(c.root.ledgerKey, { rootKey: c.root.ledgerKey, role: "root", size, label: c.label });
    for (const ch of c.children) out.set(ch.ledgerKey, { rootKey: c.root.ledgerKey, role: "child", size, label: c.label });
  }
  return out;
}
