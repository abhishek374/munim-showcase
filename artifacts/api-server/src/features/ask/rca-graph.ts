/**
 * Ask Munim — the RCA investigation as a LangGraph subgraph (B2, 15-Sep-2026,
 * .agents/specs/rca-subgraph-steer.md).
 *
 * One compiled graph, two callers: the Ask graph's `rca` node invokes it with
 * the node's own config (so every step streams as a stage event through the
 * parent's custom stream), and `runRcaInvestigation` (rca-engine.ts) invokes
 * it for Actions and any other caller with a writer that bridges to
 * `onEvent`. The nodes are the sections of the former monolithic
 * `investigateOne`, one per node, making the SAME executor calls in the SAME
 * order with the SAME stage events — rca-parity.test.ts holds the recording
 * that proves it. Budgets (RCA_BUDGETS) and the steering caps are enforced
 * in the ROUTE functions; nodes do one unit of work per visit.
 *
 *   start → headline ─(premise fails)─▶ collect
 *     ▼
 *   decompose → drivers → discover → scan⟲ → drill⟲ → hypothesize → enrich → verify⟲
 *     → [steer on, primary, budget] rcaSteer → rcaProbe⟲ → collect
 *     → collect ─(more targets)─▶ headline | ─▶ conclude → END
 *
 * STEERING (B5, ASK_RCA_STEER=on): after the fixed pass on the primary, a
 * small LLM call (`rcaSteer`) sees a compact summary and an ALLOWLIST of legal
 * next probes built in code — drill a material contributor into another
 * dimension from the gate's candidate pool, check a declared driver metric,
 * compare a contributor against its own baseline — and picks exactly one id
 * (or stop) with a one-line reason. `rcaProbe` (code) re-validates the pick,
 * runs it through the executor, computes the shares and the verdict with the
 * engine's own thresholds, and appends an RcaStep. The model never produces a
 * number or a cause. At most 3 steering calls, 12 probe executor calls, no
 * repeated probe. Nothing here knows the domain: probes come from declared
 * dimensions, the join graph and the metric tree, so a procurement or finance
 * metric steers the same way a retail one does.
 */

import { StateSchema, ReducedValue, StateGraph, START, END, type LangGraphRunnableConfig } from "@langchain/langgraph";
import { z } from "zod-v4";
import { SEMANTIC_LAYER, type DriverEdge, type MetricDef } from "./semantic-layer/schema.js";
import { executeMetricCalls, type MetricCall, type MetricDateRange, type MetricResult } from "./metric-tool.js";
import { getRcaPriors, saveRcaPattern, type RcaDimensionRecord, type RcaPriors } from "./rca-patterns.js";
import type { PlannerResult } from "./planner.js";
import { logger } from "../../lib/logger.js";
import {
  computeAnomalyCheck,
  exploratoryDimensions,
  windowLabel,
  candidateSliceDimensions,
  profileMetric,
  callChangePointService,
  callDimensionProfile,
  callEventEffect,
  callEventRegister,
  summedKindOf,
  type EventEffectResponse,
  type EventSpec,
  type AnomalyCheck,
  type GateOutcome,
} from "./anomaly-gate.js";
import {
  RCA_BUDGETS,
  MAX_DRIVER_CHECKS,
  selectRcaTargets,
  headlineWindows,
  checkDrivers,
  namedMetricForComponent,
  gateJudged,
  relatednessNote,
  seriesMap,
  num,
  inrLike,
  keyDriverFields,
  KEY_DRIVER_SUPPORT_FLOOR,
  type Investigation,
  type Contributor,
  type DimensionScan,
  type SegmentCell,
  type SegmentScan,
  type Hypothesis,
  type RatioComponent,
  type DriverCheck,
  type RcaStep,
  type RcaProbeKind,
  type ChangePoint,
  type DimensionProfileEntry,
  type LeverReading,
  judgeLevers,
  judgeDemand,
  leverStanding,
} from "./rca-engine.js";
import { usageFromResponse, type LlmUsage } from "./llm-usage.js";
import { GEMINI_MODEL, ASK_RCA_KEY_DRIVERS, ASK_RCA_CHANGE_POINTS, ASK_RCA_DRIVER_PROFILE, ASK_RCA_LEVERS, ASK_RCA_EVENTS, ASK_GATE_REGIMES } from "./config.js";
import { eventInQuestion, type EventReading } from "./rca-events.js";
import { isTransient } from "./transient.js";

// ── Steering caps (route-enforced) ───────────────────────────────────────────

export const RCA_STEER_CAPS = {
  /** Steering (LLM) calls per investigation. */
  maxSteerCalls: 3,
  /** Executor calls the probes may spend, all kinds together. */
  maxProbeCalls: 12,
} as const;

/** Loops of up to 10 scans + 3 drills + 5 verifies + 6 steer/probe visits per target × 3 targets, plus the fixed nodes. */
const RCA_RECURSION_LIMIT = 200;

// ── State ─────────────────────────────────────────────────────────────────────

/** One legal next probe, built in code. The id is what the model picks. */
export interface RcaProbe {
  id: string;
  kind: RcaProbeKind;
  description: string;
  /** Executor calls the probe will spend. */
  cost: number;
  dimension: string;
  key: string;
  /** drill: the other dimension; driver: "table.metric"; baseline: unused. */
  target?: string;
}

/** The per-target working block — plain data only (the parent may checkpoint). */
export interface RcaWork {
  primary: MetricCall;
  primaryMetric: string;
  cur: MetricDateRange;
  prior: MetricDateRange;
  n: number;
  anchor: { start: string; end: string } | null;
  curTotal: number;
  priorTotal: number;
  totalDelta: number;
  pctChange: number | null;
  window: string;
  gate: GateOutcome | null;
  anomalyCheck: AnomalyCheck | null;
  premiseHolds: boolean;
  rcaReason?: string;
  components?: RatioComponent[];
  driverChecks?: DriverCheck[];
  priors: RcaPriors;
  toScan: string[];
  exploratory: string[];
  dimensionsSkipped: string[];
  scanIndex: number;
  scans: DimensionScan[];
  drillIndex: number;
  segmentScans: SegmentScan[];
  hypotheses: Hypothesis[];
  verifyIndex: number;
  /** The question's windows as the executor resolved them (concrete dates). */
  curWindow?: { start: string; end: string } | null;
  priorWindow?: { start: string; end: string } | null;
  /** ASK_RCA_CHANGE_POINTS: the located level shift, when there is one. */
  changePoint?: ChangePoint;
  /** ASK_RCA_DRIVER_PROFILE: the candidate dimensions as this brand's recent weeks describe them. */
  dimensionProfile?: DimensionProfileEntry[];
  /** ASK_RCA_LEVERS: the levers of the member that carried the move. */
  levers?: LeverReading[];
  /** ASK_RCA_EVENTS: the measured events, and — when the question asks about
   * one — the windows the scan compares because of it (the event's days and
   * its clean reference days). */
  events?: EventReading[];
  eventWindows?: { interest: { start: string; end: string }; reference: { start: string; end: string } };
  /** Set by headline when the premise fails (the early-return shape). */
  result?: Investigation;
  /** The old `catch → null`: this target is skipped, the rest continue. */
  failed?: boolean;
}

export interface RcaGraphInput {
  question: string;
  plan: PlannerResult;
  gate?: GateOutcome | null;
  /** B5: run the steering loop on the primary after the fixed pass. */
  steer?: boolean;
}

const append = <T>(current: T[], next: T[]): T[] => [...current, ...next];

export const RcaGraphState = new StateSchema({
  question: z.string(),
  plan: z.custom<PlannerResult>(),
  gate: z.custom<GateOutcome | null>().default(null),
  steer: z.boolean().default(false),

  targets: z.array(z.custom<MetricCall>()).default(() => []),
  targetIndex: z.number().default(0),
  work: z.custom<RcaWork | null>().default(null),
  completed: z.array(z.custom<Investigation>()).default(() => []),

  // steering (primary only)
  allowlist: z.array(z.custom<RcaProbe>()).default(() => []),
  pick: z.custom<{ action: "probe" | "stop"; probeId?: string; reason: string } | null>().default(null),
  steps: z.array(z.custom<RcaStep>()).default(() => []),
  probesRun: z.array(z.string()).default(() => []),
  steerCalls: z.number().default(0),
  probeCalls: z.number().default(0),
  steerStop: z.string().optional(),

  usage: new ReducedValue(z.array(z.custom<LlmUsage>()).default(() => []), { reducer: append<LlmUsage> }),

  investigation: z.custom<Investigation | null>().default(null),
});

export type RcaGraphStateT = typeof RcaGraphState.State;
type Update = typeof RcaGraphState.Update;

type Emit = (stage: string, detail?: string) => void;
const emitter = (config: LangGraphRunnableConfig): Emit => (stage, detail) => {
  config.writer?.({ stage, detail });
};

const baseCallFor =
  (primary: MetricCall) =>
  (dateRange: MetricDateRange, dimension?: string[], filters?: MetricCall["filters"]): MetricCall => ({
    table: primary.table,
    metric: primary.metric,
    dimension,
    filters: [...(primary.filters ?? []), ...(filters ?? [])],
    dateRange,
  });

function work(state: RcaGraphStateT): RcaWork {
  if (!state.work) throw new Error("rca-graph: work block missing from state");
  return state.work;
}

/**
 * The old `try { … } catch → null` per target: a node that throws marks the
 * target failed (same warn line as before) instead of aborting the graph,
 * and the routes send it to collect, which skips it.
 */
function guarded(fn: (state: RcaGraphStateT, config: LangGraphRunnableConfig) => Promise<Update>) {
  return async (state: RcaGraphStateT, config: LangGraphRunnableConfig): Promise<Update> => {
    try {
      return await fn(state, config);
    } catch (err) {
      logger.warn({ err, question: state.question }, "rca-engine: investigation failed — falling back to generic path");
      return { work: { ...(state.work ?? ({} as RcaWork)), failed: true } };
    }
  };
}

// ── Nodes: the fixed pass ─────────────────────────────────────────────────────

async function start(state: RcaGraphStateT): Promise<Update> {
  const targets = selectRcaTargets(state.question, state.plan);
  return { targets, targetIndex: 0, completed: [], investigation: null };
}

/** Headline delta, then STEP 0 — the premise (gate v2 outcome, or the v1 check). */
async function headline(state: RcaGraphStateT, config: LangGraphRunnableConfig): Promise<Update> {
  const emit = emitter(config);
  const primary = state.targets[state.targetIndex]!;
  const table = SEMANTIC_LAYER.tables[primary.table]!;
  const primaryMetric = `${primary.table}.${primary.metric}`;
  // The gate outcome belongs to the primary (the first, most relevant
  // target) — it was computed for that call's table/metric/filters.
  const gate = state.targetIndex === 0 && state.gate && state.gate.evidence.metric === primaryMetric ? state.gate : null;
  const baseCall = baseCallFor(primary);

  // plan.namedDay (gate branch, 15-Sep): a day the question named resolves
  // in code and drives the window, exactly as the gate's own does.
  const head = await headlineWindows(baseCall, primary, state.plan.namedDay ?? null);
  if (!head) return { work: { ...emptyWork(primary, primaryMetric, gate), failed: true } };
  const { cur, n, anchor, curTotal, priorTotal } = head;
  const prior = head.prior!;
  if (curTotal === null || priorTotal === null) return { work: { ...emptyWork(primary, primaryMetric, gate), failed: true } };
  const totalDelta = curTotal - priorTotal;
  const pctChange = priorTotal !== 0 ? (totalDelta / priorTotal) * 100 : null;
  const window = windowLabel(cur, head.curWindow, head.priorWindow);

  // With the v2 gate on, its outcome IS the premise check — the v1 check is
  // skipped. Without it, v1 runs when the primary table has a real date axis
  // (inventory_snapshot doesn't — dateColumn null — so this falls through to
  // normal RCA there, not a hard requirement).
  let anomalyCheck: AnomalyCheck | null = null;
  if (gate) {
    anomalyCheck = gate.anomalyCheck ?? null;
    emit("rca-premise", `gate v2: ${gate.triage.verdict} — ${gate.route.route === "answer" ? "no investigation" : `investigating (${gate.route.reason})`}`);
  } else if (table.dateColumn) {
    // A second metric of a gated question has no gate outcome of its own. It
    // is judged by the gate all the same (regimes on), so one answer never
    // holds two metrics against two different ideas of "normal": the primary
    // inside the current regime, this one against weeks from before it.
    const judged = ASK_GATE_REGIMES && state.gate ? await gateJudged(baseCall(cur), cur, state.gate.evidence.scope?.baseline.chosen ?? undefined) : null;
    if (judged) {
      emit("rca-premise", `gate baseline${judged.baseline ? ` (${judged.baseline})` : ""}: ${judged.isAnomalous ? "outside" : "within"} its normal range`);
      anomalyCheck = { observed: judged.observed, expected: judged.expected, deviationPct: judged.deviationPct, typicalDeviationPct: judged.bandPct ?? 0, isAnomalous: judged.isAnomalous };
    } else {
      emit("rca-premise", "checking whether the drop is real vs weekday baseline");
      anomalyCheck = await computeAnomalyCheck(baseCall, n, curTotal, anchor);
    }
  }
  // Without a gate outcome (v1), a question about an event's effect is still
  // investigated: the event is measured whether or not the window is anomalous.
  const askedEvent = ASK_RCA_EVENTS && !gate && state.targetIndex === 0 && !!eventInQuestion(state.question);
  const premiseHolds = gate ? gate.route.route === "rca" : askedEvent || !(anomalyCheck && !anomalyCheck.isAnomalous);
  const w: RcaWork = {
    ...emptyWork(primary, primaryMetric, gate),
    cur,
    prior,
    n,
    anchor,
    curTotal,
    priorTotal,
    totalDelta,
    pctChange,
    window,
    anomalyCheck,
    premiseHolds,
    curWindow: head.curWindow?.start && head.curWindow.end ? { start: head.curWindow.start, end: head.curWindow.end } : null,
    priorWindow: head.priorWindow?.start && head.priorWindow.end ? { start: head.priorWindow.start, end: head.priorWindow.end } : null,
  };
  if (!premiseHolds) {
    emit("rca-premise", "within normal range — no anomaly");
    w.result = {
      primaryMetric,
      window,
      totalDelta: { current: curTotal, prior: priorTotal, delta: totalDelta, pctChange: pctChange === null ? null : Number(pctChange.toFixed(1)) },
      dimensionsScanned: [],
      dimensionsSkipped: [],
      hypotheses: [],
      outcome: "not-an-anomaly",
      priorsUsed: 0,
      budgets: RCA_BUDGETS,
      ...(anomalyCheck ? { anomalyCheck } : {}),
      ...(gate ? { gate } : {}),
    };
    void saveRcaPattern({ question: state.question, primaryMetric, materialDimensions: [], deadEnds: [], outcome: "not-an-anomaly" });
    return { work: w };
  }
  // Why RCA runs when the gate's verdict alone would not have sent it here —
  // the answer labels such findings as description, not cause.
  const rcaReason = gate && gate.route.reason !== "verdict" ? gate.route.reason : askedEvent ? "event" : undefined;
  return { work: { ...w, ...(rcaReason ? { rcaReason } : {}) } };
}

function emptyWork(primary: MetricCall, primaryMetric: string, gate: GateOutcome | null): RcaWork {
  return {
    primary,
    primaryMetric,
    cur: { lastNDays: 7 },
    prior: { lastNDays: 7, offsetPeriods: 1 },
    n: 7,
    anchor: null,
    curTotal: 0,
    priorTotal: 0,
    totalDelta: 0,
    pctChange: null,
    window: "",
    gate,
    anomalyCheck: null,
    premiseHolds: false,
    priors: { material: [], deadEnds: [], patternCount: 0 },
    toScan: [],
    exploratory: [],
    dimensionsSkipped: [],
    scanIndex: 0,
    scans: [],
    drillIndex: 0,
    segmentScans: [],
    hypotheses: [],
    verifyIndex: 0,
  };
}

/** Key drivers: an unexpected move under this share of the total change is
 * "in line with the rest"; a contributor at or over KEY_DRIVER_DOMINANT of
 * the scope that moved in line with it makes its dimension non-discriminating. */
const PROFILE_MAX_DIMS = 16;          // candidate dimensions profiled per investigation
const PROFILE_DOMINANT = 0.9;         // a top value at or over this share: the dimension is not scanned
const PROFILE_WEEKDAY_FLOOR = 0.05;   // weekday strength under this: no timing line
const KEY_DRIVER_MATERIAL = 0.1;
const KEY_DRIVER_DOMINANT = 0.9;

/** A dimension that describes the DATE (weekday, month, occasion phase…)
 * splits a period-over-period change by the calendar, not by the business:
 * its contributors get no key-driver reading. Read from the declared calendar
 * table, so nothing here names a column. */
function isDateAttribute(dim: string): boolean {
  const cal = SEMANTIC_LAYER.tables["calendar"];
  return dim === "date" || dim === "week" || dim === "month" || !!cal?.columns.some((c) => c.name === dim) || !!cal?.dimensions.includes(dim);
}

/**
 * LEVERS (ASK_RCA_LEVERS) — price, availability and demand of ONE member (a
 * product) over the two windows. Three or four grouped executor calls; every
 * figure is computed here. Returns null when the member's daily units could
 * not be read; a lever whose metric is not declared or not available for the
 * brand is simply absent (the evidence says "not on record").
 */
async function readLevers(
  levers: NonNullable<NonNullable<MetricDef["productProxies"]>[number]["levers"]>,
  fine: string,
  member: string,
  cur: { start: string; end: string },
  prior: { start: string; end: string },
): Promise<LeverReading | null> {
  // Two weeks past the window, to see whether sales came back after a run of no-sale days.
  const span = { start: prior.start, end: isoAddDays(cur.end, 14) };
  const call = (m: { table: string; metric: string }, dimension: string[], dateRange: MetricDateRange = span): MetricCall => ({ table: m.table, metric: m.metric, dimension, dateRange });
  const mine = (r: MetricResult | undefined): Record<string, unknown>[] =>
    r?.status === "ok" ? (r.series ?? []).filter((row) => String(row[fine]) === member) : [];
  const dayOf = (row: Record<string, unknown>): string => String(row["date"] ?? "").slice(0, 10);
  const val = (row: Record<string, unknown>): number => (typeof row["value"] === "number" ? (row["value"] as number) : 0);

  const [unitsR, valueR] = await executeMetricCalls([call(levers.units, [fine, "date"]), call(levers.value, [fine, "date"])]);
  if (unitsR?.status !== "ok") return null;
  const unitsByDay = new Map<string, number>();
  for (const row of mine(unitsR)) unitsByDay.set(dayOf(row), (unitsByDay.get(dayOf(row)) ?? 0) + val(row));
  const valueByDay = new Map<string, number>();
  for (const row of mine(valueR)) valueByDay.set(dayOf(row), (valueByDay.get(dayOf(row)) ?? 0) + val(row));
  const daysIn = (w: { start: string; end: string }): string[] => {
    const out: string[] = [];
    for (let d = w.start; d <= w.end; d = isoAddDays(d, 1)) out.push(d);
    return out;
  };
  const sum = (m: Map<string, number>, days: string[]): number => days.reduce((a, d) => a + (m.get(d) ?? 0), 0);
  const curDays = daysIn(cur);
  const priorDays = daysIn(prior);
  const sold = (days: string[]): number => days.filter((d) => (unitsByDay.get(d) ?? 0) > 0).length;
  // the longest run of no-sale days in the current window
  let best: { start: string; end: string; days: number } | undefined;
  let runStart: string | null = null;
  for (const d of [...curDays, ""]) {
    const empty = d !== "" && (unitsByDay.get(d) ?? 0) <= 0;
    if (empty && runStart === null) runStart = d;
    if (!empty && runStart !== null) {
      const end = d === "" ? curDays[curDays.length - 1]! : isoAddDays(d, -1);
      const days = isoDaysBetween(runStart, end) + 1;
      if (!best || days > best.days) best = { start: runStart, end, days };
      runStart = null;
    }
  }
  const uPrior = sum(unitsByDay, priorDays);
  const uCur = sum(unitsByDay, curDays);
  // Nothing sold in the earlier window: did it ever sell before? (90 days back.)
  let lastSaleBefore: string | undefined;
  if (uPrior <= 0 && uCur > 0) {
    const [earlier] = await executeMetricCalls([call(levers.units, [fine, "date"], { start: isoAddDays(prior.start, -90), end: isoAddDays(prior.start, -1) })]);
    lastSaleBefore = mine(earlier)
      .filter((row) => val(row) > 0)
      .map(dayOf)
      .sort()
      .pop();
  }
  const base: Omit<LeverReading, "reading"> = {
    member: { dimension: fine, key: member },
    current: cur,
    prior,
    volume: {
      prior: uPrior,
      current: uCur,
      daysSoldPrior: sold(priorDays),
      daysSoldCurrent: sold(curDays),
      daysPrior: priorDays.length,
      daysCurrent: curDays.length,
      ...(best ? { zeroRun: best.days, zeroRunStart: best.start, zeroRunEnd: best.end } : {}),
      ...((): { resumedOn?: string } => {
        if (!best) return {};
        const later = [...unitsByDay.entries()].filter(([d, u]) => d > best!.end && u > 0).map(([d]) => d).sort()[0];
        return later ? { resumedOn: later } : {};
      })(),
      ...((): { firstSale?: string } => {
        const first = [...priorDays, ...curDays].find((d) => (unitsByDay.get(d) ?? 0) > 0);
        return first ? { firstSale: first } : {};
      })(),
      ...(lastSaleBefore ? { lastSaleBefore } : {}),
    },
  };
  if (valueR?.status === "ok") {
    const pPrior = uPrior > 0 ? sum(valueByDay, priorDays) / uPrior : null;
    const pCur = uCur > 0 ? sum(valueByDay, curDays) / uCur : null;
    if (pPrior !== null && pCur !== null && pPrior !== 0) {
      base.price = { prior: Number(pPrior.toFixed(2)), current: Number(pCur.toFixed(2)), changePct: Number((((pCur - pPrior) / pPrior) * 100).toFixed(1)) };
    } else if (pCur !== null) {
      base.priceNow = Number(pCur.toFixed(2));
    }
  }
  if (levers.demand) {
    const by = levers.demand.by;
    const [dCur, dPrior] = await executeMetricCalls([call(levers.demand, [fine, by], cur), call(levers.demand, [fine, by], prior)]);
    if (dCur?.status === "ok" && dPrior?.status === "ok") {
      const bySource = (rows: Record<string, unknown>[]): Map<string, number> => {
        const m = new Map<string, number>();
        for (const row of rows) m.set(String(row[by] ?? "(none)"), (m.get(String(row[by] ?? "(none)")) ?? 0) + val(row));
        return m;
      };
      const c = bySource(mine(dCur));
      const p = bySource(mine(dPrior));
      const rows = [...new Set([...c.keys(), ...p.keys()])]
        .map((key) => ({ key, prior: p.get(key) ?? 0, current: c.get(key) ?? 0 }))
        .sort((a, z) => z.prior + z.current - (a.prior + a.current))
        .slice(0, 5);
      // No rows at all means the split is not recorded for these windows
      // (a source column that begins later), not that there were no orders.
      if (rows.length) base.demand = { by, rows, ...judgeDemand(rows) };
    }
  }
  for (const key of ["stock", "sessions"] as const) {
    const m = levers[key];
    if (!m) continue;
    const [rc, rp] = await executeMetricCalls([call(m, [fine], cur), call(m, [fine], prior)]);
    if (rc?.status === "ok" && rp?.status === "ok") {
      const one = (r: MetricResult): number | null => {
        const row = mine(r)[0];
        return row ? val(row) : null;
      };
      const before = one(rp);
      const now = one(rc);
      if (before !== null && now !== null) base[key] = { prior: before, current: now };
    }
  }
  return { ...base, reading: judgeLevers(base) };
}

/** The contributors a key-driver scan keeps, from a list ranked by |delta|:
 * the top two by size, then the top unexpected mover in the DIRECTION of the
 * change being explained (what set the period apart), then the top one
 * against it (what offset the change). At most four; a contributor under the
 * support floor is never kept for its unexpected move. */
function keepKeyDrivers(ranked: Contributor[], direction: number): Contributor[] {
  const kept = ranked.slice(0, 2);
  const eligible = ranked
    .filter((c) => c.unexpectedDelta !== undefined && (c.support ?? 0) >= KEY_DRIVER_SUPPORT_FLOOR)
    .sort((a, z) => Math.abs(z.unexpectedDelta!) - Math.abs(a.unexpectedDelta!));
  const sign = direction >= 0 ? 1 : -1;
  const withIt = eligible.find((c) => c.unexpectedDelta! * sign > 0);
  const againstIt = eligible.find((c) => c.unexpectedDelta! * sign < 0);
  for (const c of [withIt, againstIt]) if (c && !kept.includes(c)) kept.push(c);
  if (kept.length < 3 && ranked[2] && !kept.includes(ranked[2])) kept.push(ranked[2]);
  return kept;
}

/** The two largest contributors moving against `direction` that the scan did not keep. */
function offsetsOf(ranked: Contributor[], kept: Contributor[], direction: number): Contributor[] {
  const sign = direction >= 0 ? 1 : -1;
  return ranked.filter((c) => c.delta * sign < 0 && !kept.includes(c)).slice(0, 2);
}

/** The kept contributor that moved most unexpectedly WITH the change. */
function leadKeyDriver(kept: Contributor[], direction: number): Contributor | undefined {
  const sign = direction >= 0 ? 1 : -1;
  return kept
    .filter((c) => c.unexpectedDelta !== undefined && c.unexpectedDelta * sign > 0 && (c.support ?? 0) >= KEY_DRIVER_SUPPORT_FLOOR)
    .sort((a, z) => Math.abs(z.unexpectedDelta!) - Math.abs(a.unexpectedDelta!))[0];
}

/** A date attribute that repeats every `cycleDays` splits two windows fairly
 * only when each window is a whole number of cycles. */
function balancedCycle(dim: string, windowDays: number): boolean {
  const cycle = SEMANTIC_LAYER.tables["calendar"]?.columns.find((c) => c.name === dim)?.cycleDays;
  return !!cycle && windowDays >= cycle && windowDays % cycle === 0;
}

/** Proxies for a metric that declares none: when it is a declared COMPONENT
 * of another metric on the same table (bills is the traffic side of net
 * sales), that parent's proxies describe the same activity at a finer grain.
 * Narration-only, exactly as the parent's are. */
function inheritedProxies(tableKey: string, metric: string | undefined) {
  const table = SEMANTIC_LAYER.tables[tableKey];
  const parent = table?.metrics.find(
    (m) => m.rcaProxies?.length && m.drivers?.some((d) => d.kind === "component" && d.table === tableKey && d.metric === metric),
  );
  return (parent?.rcaProxies ?? []).map((px) => ({ ...px, note: `${px.note}; borrowed from ${tableKey}.${parent!.name}, which this metric is a component of` }));
}

const isoAddDays = (iso: string, days: number): string => {
  const d = new Date(`${iso}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
};
const isoDaysBetween = (a: string, b: string): number => Math.round((Date.parse(`${b}T00:00:00Z`) - Date.parse(`${a}T00:00:00Z`)) / 86_400_000);

/** The longest stretch either side of a shift the scan compares. */
const LOCATE_MAX_DAYS = 28;

/**
 * LOCATE (ASK_RCA_CHANGE_POINTS) — where did the primary's level shift?
 * One data-service call over the daily series. A shift that settles inside
 * the question's window moves the scan to either side of it (equal lengths,
 * after it settled vs before it began) and re-measures the two totals; a
 * shift inside the comparison window is recorded for the answer to state.
 * Additive metrics only; anything else, or no shift, changes nothing.
 */
async function locate(state: RcaGraphStateT, config: LangGraphRunnableConfig): Promise<Update> {
  if (!ASK_RCA_CHANGE_POINTS) return {};
  const w = work(state);
  const cw = w.curWindow;
  const pw = w.priorWindow;
  const profile = profileMetric(w.primary.table, w.primary.metric ?? "");
  if (!cw || !pw || !profile?.additive) return {};
  const emit = emitter(config);
  emit("rca-locate", "checking whether the level shifted, and when");
  const lookback = Math.max(112, isoDaysBetween(pw.start, cw.end) + 1 + LOCATE_MAX_DAYS);
  const res = await callChangePointService(w.primary, profile, { start: cw.start, end: cw.end }, lookback);
  if (res.status !== "ok" || !res.shifts.length) return {};
  const latestFirst = [...res.shifts].reverse();
  const inWindow = latestFirst.find((s) => s.end > cw.start && s.start <= cw.end);
  const shift = inWindow ?? latestFirst.find((s) => s.start >= pw.start && s.end <= cw.start);
  if (!shift) return {};
  const base: ChangePoint = {
    start: shift.start,
    end: shift.end,
    ratio: shift.ratio === null ? null : Number(shift.ratio.toFixed(2)),
    levelBefore: Number(shift.levelBefore.toFixed(2)),
    levelAfter: Number(shift.levelAfter.toFixed(2)),
    position: inWindow ? "in-window" : "in-reference",
  };
  emit("rca-locate", `level changed ${shift.start === shift.end ? `on ${shift.start}` : `between ${shift.start} and ${shift.end}`}`);
  // An event the question asks about has already fixed the windows (its days
  // against its clean reference days): the shift is reported, not re-anchored on.
  if (!inWindow || w.eventWindows) return { work: { ...w, changePoint: base } };

  // Either side of the shift, equal lengths: after it settled vs before it
  // began, never reaching back across an earlier shift or the data's start.
  const refEnd = isoAddDays(shift.start, -1);
  const floor = res.shifts.filter((s) => s.end < shift.start).map((s) => s.end).sort().pop() ?? res.window?.start ?? pw.start;
  const after = isoDaysBetween(shift.end, cw.end) + 1;
  const before = isoDaysBetween(floor, refEnd) + 1;
  const m = Math.min(LOCATE_MAX_DAYS, after, before);
  if (m < 3) return { work: { ...w, changePoint: base } };
  const interest = { start: shift.end, end: isoAddDays(shift.end, m - 1) };
  const reference = { start: isoAddDays(refEnd, -(m - 1)), end: refEnd };
  const baseCall = baseCallFor(w.primary);
  const [curR, priorR] = await executeMetricCalls([baseCall(interest), baseCall(reference)]);
  const c = num(curR!);
  const p = num(priorR!);
  if (c === null || p === null) return { work: { ...w, changePoint: base } };
  const totalDelta = c - p;
  return {
    work: {
      ...w,
      cur: interest,
      prior: reference,
      n: m,
      curTotal: c,
      priorTotal: p,
      totalDelta,
      pctChange: p !== 0 ? (totalDelta / p) * 100 : null,
      window: `${interest.start} to ${interest.end} vs ${reference.start} to ${reference.end} (either side of the level change)`,
      changePoint: { ...base, scanWindows: { interest, reference }, asked: { window: w.window, current: w.curTotal, prior: w.priorTotal } },
    },
  };
}

/** The windows the scan compares when they were moved off the question's own: an asked event's, else a located shift's. */
const scanWindowsOf = (w: RcaWork): RcaWork["eventWindows"] => w.eventWindows ?? w.changePoint?.scanWindows;

const EVENTS_NEARBY_MAX = 2;
/** Days of the executor's own daily figures sent for a metric the data service cannot read day by day: an occasion a year back, and the days before it. */
const EVENTS_SERIES_DAYS = 600;

const toReading = (r: EventEffectResponse, fallback: { name: string; kind: EventReading["kind"] }, asked: boolean): EventReading => ({
  name: r.name ?? fallback.name,
  kind: r.kind ?? fallback.kind,
  asked,
  verdict: r.verdict ?? "cannot-tell",
  ...(r.reason ? { reason: r.reason } : r.status === "unavailable" ? { reason: "the measurement could not be run" } : {}),
  ...(r.event ? { event: r.event } : {}),
  ...(r.days !== undefined ? { days: r.days } : {}),
  ...(r.actual !== undefined ? { actual: r.actual } : {}),
  ...(r.expected !== undefined ? { expected: r.expected } : {}),
  ...(r.absoluteEffect !== undefined ? { absoluteEffect: r.absoluteEffect } : {}),
  ...(r.relativeEffectPct !== undefined ? { relativeEffectPct: r.relativeEffectPct } : {}),
  ...(r.bandPct !== undefined ? { bandPct: r.bandPct } : {}),
  ...(r.effectiveWindow !== undefined ? { effectiveWindow: r.effectiveWindow } : {}),
  ...(r.rangeEffect ? { rangeEffect: r.rangeEffect } : {}),
  ...(r.postEffect !== undefined ? { postEffect: r.postEffect } : {}),
  ...(r.otherStandouts?.length ? { otherStandouts: r.otherStandouts } : {}),
  ...(r.reference ? { reference: r.reference } : {}),
  ...(r.referencePerDay !== undefined ? { referencePerDay: r.referencePerDay } : {}),
  ...(r.baseline ? { baseline: r.baseline } : {}),
  ...(r.confidence ? { confidence: r.confidence } : {}),
  ...(r.confounders?.length ? { confounders: r.confounders } : {}),
  ...(r.ownStep ? { ownStep: r.ownStep } : {}),
});

/**
 * EVENT EFFECTS (ASK_RCA_EVENTS, spec §4) — the event the question asks about,
 * else the occasions that fall near the window, each measured by the data
 * service against the days around it. An asked event also moves the scan: its
 * days against its clean reference days (never across a level shift), equal
 * lengths — so "what else differed" is read on the same days as the effect.
 */
async function eventEffects(state: RcaGraphStateT, config: LangGraphRunnableConfig): Promise<Update> {
  if (!ASK_RCA_EVENTS) return {};
  const w0 = work(state);
  // The event is measured on the metric itself, not on the slice of it a
  // calendar filter leaves: "net sales where occasion_code = friendship_day"
  // exists only on the occasion's days, so nothing around it can be compared.
  const onCalendar = (f: { column: string }): boolean => isDateAttribute(f.column.split(".").pop() ?? f.column);
  const w: RcaWork = w0.primary.filters?.some(onCalendar) ? { ...w0, primary: { ...w0.primary, filters: w0.primary.filters.filter((f) => !onCalendar(f)) } } : w0;
  const profile = profileMetric(w.primary.table, w.primary.metric ?? "");
  // A registry metric (Shopify's net sales) has no daily series the data
  // service can read; when its unit says it is a sum, the executor's own
  // daily figures are measured instead — the same numbers the answer quotes.
  const summed = profile?.kind === "level" ? summedKindOf(w.primary.table, w.primary.metric ?? "") : null;
  const dateCol = SEMANTIC_LAYER.tables[w.primary.table]?.dateColumn;
  if (!profile || (profile.kind === "level" && !(summed && dateCol))) return {};
  const emit = emitter(config);
  const asked = state.targetIndex === 0 ? eventInQuestion(state.question) : null;
  let daily: { kind: "amount" | "count"; series: Record<string, number> } | undefined;
  if (summed && dateCol) {
    const [byDay] = await executeMetricCalls([baseCallFor(w.primary)({ lastNDays: EVENTS_SERIES_DAYS }, [dateCol])]);
    // the executor names a date grouping "date" whatever the table calls its column
    const series: Record<string, number> = {};
    for (const row of byDay?.series ?? []) {
      const day = row[dateCol] ?? row["date"];
      if (typeof day === "string" && typeof row["value"] === "number") series[day.slice(0, 10)] = row["value"];
    }
    if (!Object.keys(series).length) return {};
    daily = { kind: summed, series };
  }
  const measure = (spec: EventSpec): Promise<EventEffectResponse> => callEventEffect(w.primary, profile, spec, daily);

  if (!asked) {
    // The occasions whose run-up or peak touches the two windows, the ones
    // on the current window first, then the major ones, then the nearest.
    const cw = w.curWindow;
    const pw = w.priorWindow;
    if (!cw || !pw) return {};
    const touching = await callEventRegister(pw.start, cw.end);
    if (!touching.length) return {};
    const onCurrent = (e: { start: string; end: string }): boolean => e.start <= cw.end && e.end >= cw.start;
    const picked = [...touching]
      .sort((a, b) => Number(onCurrent(b)) - Number(onCurrent(a)) || Number(b.major) - Number(a.major) || Math.abs(isoDaysBetween(a.peak, cw.end)) - Math.abs(isoDaysBetween(b.peak, cw.end)))
      .slice(0, EVENTS_NEARBY_MAX);
    emit("rca-events", `measuring ${picked.map((e) => e.name).join(", ")} against the days around ${picked.length === 1 ? "it" : "them"}`);
    const measured = await Promise.all(
      picked.map(async (e) => toReading(await measure({ kind: "occasion", name: e.name, peak: e.peak, preDays: e.preDays, postDays: e.postDays }), { name: e.name, kind: "occasion" }, false)),
    );
    return { work: { ...w0, events: measured } };
  }

  const spec: EventSpec =
    asked.kind === "occasion"
      ? { kind: "occasion", name: asked.name, ...(asked.year ? { year: asked.year } : {}), ...(asked.lastYear ? { lastYear: true } : {}) }
      : { kind: "onset", day: asked.day, month: asked.month, ...(asked.year ? { year: asked.year } : {}) };
  emit("rca-events", asked.kind === "occasion" ? `measuring ${asked.name.replace(/_/g, " ")} against the days around it` : `measuring what changed from ${asked.label}`);
  const res = await measure(spec);
  const reading = toReading(res, { name: asked.kind === "occasion" ? asked.name.replace(/_/g, " ") : `what began on ${res.event?.start ?? asked.label}`, kind: asked.kind }, true);
  if (asked.kind === "onset" && res.event?.start) reading.name = `what began on ${res.event.start}`;
  emit("rca-events", `${reading.name}: ${reading.verdict.replace(/-/g, " ")}`);
  // Not measured: the question's own primary stands. Measured: the scan runs on the unfiltered metric too.
  const withReading: RcaWork = { ...(reading.actual === undefined ? w0 : w), events: [reading] };

  // Move the scan to the event's days against its clean reference days.
  const ev = reading.event;
  const ref = reading.reference;
  if (!ev || !ref?.from || !ref.to || reading.actual === undefined) return { work: withReading };
  const span = reading.kind === "occasion" && reading.effectiveWindow ? { start: reading.effectiveWindow.start, end: reading.effectiveWindow.end } : { start: ev.start, end: ev.end };
  const refEnd = reading.kind === "onset" ? ref.to : isoAddDays(span.start, -1);
  const m = Math.min(LOCATE_MAX_DAYS, isoDaysBetween(span.start, span.end) + 1, isoDaysBetween(ref.from, refEnd) + 1);
  if (m < 3) return { work: withReading };
  const interest = { start: span.start, end: isoAddDays(span.start, m - 1) };
  const reference = { start: isoAddDays(refEnd, -(m - 1)), end: refEnd };
  const baseCall = baseCallFor(w.primary);
  const [curR, priorR] = await executeMetricCalls([baseCall(interest), baseCall(reference)]);
  const c = num(curR!);
  const p = num(priorR!);
  if (c === null || p === null) return { work: withReading };
  const totalDelta = c - p;
  return {
    work: {
      ...withReading,
      cur: interest,
      prior: reference,
      n: m,
      curTotal: c,
      priorTotal: p,
      totalDelta,
      pctChange: p !== 0 ? (totalDelta / p) * 100 : null,
      curWindow: interest,
      priorWindow: reference,
      // the v1 premise check was for the question's own window, not these two
      anomalyCheck: w.gate ? w.anomalyCheck : null,
      window: `${interest.start} to ${interest.end} vs ${reference.start} to ${reference.end} (${reading.name}: its days against its reference days)`,
      eventWindows: { interest, reference },
    },
  };
}

/** RATIO DECOMPOSITION — each side of a declared ratio measured cur vs prior. */
async function decompose(state: RcaGraphStateT, config: LangGraphRunnableConfig): Promise<Update> {
  const emit = emitter(config);
  const w = work(state);
  const table = SEMANTIC_LAYER.tables[w.primary.table]!;
  const metricDef = table.metrics.find((m) => m.name === w.primary.metric);
  const spec = metricDef?.spec as { kind?: string; numerator?: unknown; denominator?: unknown } | undefined;
  if (spec?.kind !== "ratio") return {};
  const numMeta = namedMetricForComponent(w.primary.table, spec.numerator);
  const denMeta = namedMetricForComponent(w.primary.table, spec.denominator);
  if (!numMeta || !denMeta) return {};
  emit("rca-decompose", `ratio metric — measuring ${numMeta.name} and ${denMeta.name} separately`);
  const compCall = (metric: string, dateRange: MetricDateRange): MetricCall => ({
    table: w.primary.table,
    metric,
    filters: w.primary.filters ?? [],
    dateRange,
  });
  const [nc, np, dc, dp] = await executeMetricCalls([
    compCall(numMeta.name, w.cur),
    compCall(numMeta.name, w.prior),
    compCall(denMeta.name, w.cur),
    compCall(denMeta.name, w.prior),
  ]);
  const vals = [num(nc!), num(np!), num(dc!), num(dp!)];
  if (!vals.every((v) => v !== null)) return {};
  const [ncv, npv, dcv, dpv] = vals as number[];
  const numPct = npv !== 0 ? ((ncv - npv) / npv) * 100 : null;
  const denPct = dpv !== 0 ? ((dcv - dpv) / dpv) * 100 : null;
  const numDrives = Math.abs(numPct ?? 0) >= Math.abs(denPct ?? 0);
  const components: RatioComponent[] = [
    { role: "numerator", metric: `${w.primary.table}.${numMeta.name}`, displayName: numMeta.displayName, current: ncv, prior: npv, pctChange: numPct === null ? null : Number(numPct.toFixed(1)), driver: numDrives },
    { role: "denominator", metric: `${w.primary.table}.${denMeta.name}`, displayName: denMeta.displayName, current: dcv, prior: dpv, pctChange: denPct === null ? null : Number(denPct.toFixed(1)), driver: !numDrives },
  ];
  return { work: { ...w, components } };
}

/** DRIVER CHECKS — the declared metric tree, each 1-hop driver over the same windows plus its own baseline. */
async function drivers(state: RcaGraphStateT, config: LangGraphRunnableConfig): Promise<Update> {
  const emit = emitter(config);
  const w = work(state);
  const table = SEMANTIC_LAYER.tables[w.primary.table]!;
  const metricDef = table.metrics.find((m) => m.name === w.primary.metric);
  if (!metricDef?.drivers?.length) return {};
  emit("rca-drivers", `checking ${Math.min(metricDef.drivers.length, MAX_DRIVER_CHECKS)} declared driver metrics`);
  // The drivers are measured over the SAME windows as the primary whenever
  // those are concrete dates (a named period, a month, or either side of a
  // located shift) — not the latest n days (the B6 fix, which had reached the
  // headline but not the drivers: a July question asked in October measured
  // September's orders and could rule the real driver out). A relative
  // "last n days" question has no anchor and is measured exactly as before.
  const scanWin = scanWindowsOf(w);
  const follow = scanWin || w.anchor;
  const checks = await checkDrivers(
    metricDef.drivers,
    w.primary,
    w.n,
    emit,
    follow ? { cur: w.cur, prior: w.prior, anchor: scanWin ? scanWin.interest : w.anchor } : undefined,
    // The question was judged by the regime-aware gate: every driver is too.
    ASK_GATE_REGIMES && !!state.gate,
    state.gate?.evidence.scope?.baseline.chosen ?? undefined,
  );
  return checks.length ? { work: { ...w, driverChecks: checks } } : {};
}

/** DISCOVERY plan — priors, declared order, exploration slots, the budget split; the scans themselves loop below. */
async function discover(state: RcaGraphStateT, config: LangGraphRunnableConfig): Promise<Update> {
  const emit = emitter(config);
  const w = work(state);
  const table = SEMANTIC_LAYER.tables[w.primary.table]!;
  const priors = await getRcaPriors(w.primaryMetric);
  // Alias axes (store_id vs store_name etc.) are the same explanatory
  // dimension — scanning both wastes budget on a guaranteed duplicate.
  // Key drivers: an attribute of the DATE (weekday, month, occasion phase…)
  // is not a contributor to a change between two periods — "month=2026-08:
  // 633 → 0" is the calendar, not a cause — so it is neither scanned nor
  // explored. Festivals are measured as events, not as slices.
  // The exception is one that repeats on a cycle (weekday: 7 days) when the
  // windows are whole cycles: every value then has the same number of days on
  // each side, and the split says WHEN the change fell (never why).
  const dated = (d: string): boolean => ASK_RCA_KEY_DRIVERS && isDateAttribute(d) && !balancedCycle(d, w.n);
  const raw = table.dimensions.filter((d) => d !== "date" && d !== table.dateColumn && !dated(d));
  const candidates = raw.filter((d) => !(d.endsWith("_id") && raw.includes(d.replace(/_id$/, "_name"))));
  // EXPLORATION — join-reachable dimensions the table doesn't declare, with
  // reserved slots so pattern memory can't lock discovery into what's known.
  const EXPLORE_SLOTS = 3;
  const exploreCandidates = exploratoryDimensions(w.primary.table, state.question, new Set([...raw, "date", table.dateColumn ?? ""])).filter((d) => !dated(d));
  // With the v2 gate: the dimensions its flagged slices sit on are scanned
  // FIRST — the investigation starts where the evidence already points.
  const gateDims = [...new Set((w.gate?.triage.investigate ?? []).map((i) => i.dimension))].filter(
    (d) => candidates.includes(d) || exploreCandidates.includes(d),
  );
  const ordered = [
    ...gateDims,
    ...priors.material.filter((d) => !gateDims.includes(d) && (candidates.includes(d) || exploreCandidates.includes(d))),
    ...candidates.filter((d) => !gateDims.includes(d) && !priors.material.includes(d) && !priors.deadEnds.includes(d)),
    ...priors.deadEnds.filter((d) => !gateDims.includes(d) && candidates.includes(d)),
  ];
  let declaredSlice = ordered.slice(0, Math.max(RCA_BUDGETS.maxDimensionScans - EXPLORE_SLOTS, 1));
  let exploreSlice = exploreCandidates
    .filter((d) => !declaredSlice.includes(d) && !priors.deadEnds.includes(d))
    .slice(0, RCA_BUDGETS.maxDimensionScans - declaredSlice.length);

  // DRIVER PROFILE (ASK_RCA_DRIVER_PROFILE): what the brand's own recent
  // weeks say about each candidate, in place of declared order. One
  // data-service call per candidate, in parallel; a failed call leaves that
  // dimension where it was.
  let dimensionProfile: DimensionProfileEntry[] | undefined;
  let profiledScan: string[] | undefined;
  const metricProfile = profileMetric(w.primary.table, w.primary.metric ?? "");
  const scanWin = scanWindowsOf(w);
  const curEnd = scanWin?.interest.end ?? w.curWindow?.end;
  const priorStart = scanWin?.reference.start ?? w.priorWindow?.start;
  if (ASK_RCA_DRIVER_PROFILE && metricProfile?.additive && curEnd && priorStart) {
    const pool = [...new Set([...ordered, ...exploreCandidates])].filter((d) => !isDateAttribute(d)).slice(0, PROFILE_MAX_DIMS);
    emit("rca-profile", `reading how ${pool.length} dimensions have behaved on this brand's recent weeks`);
    const regime = w.gate?.evidence.regime;
    const since = regime?.applied ? regime.start : undefined;
    const results = await Promise.all(
      pool.map((d) => callDimensionProfile(w.primary, metricProfile, d, { start: priorStart, end: curEnd }, since, isoAddDays(priorStart, -1))),
    );
    dimensionProfile = pool.map((d, i) => {
      const r = results[i]!;
      const entry: DimensionProfileEntry = {
        dimension: d,
        verdict: r.status === "ok" ? (r.verdict ?? "unscored") : "unscored",
        ...(r.topValue !== undefined ? { topValue: r.topValue } : {}),
        ...(r.topShare !== undefined ? { topShare: r.topShare } : {}),
        ...(r.since ? { since: r.since } : {}),
        ...(r.typicalUnexpectedShare !== undefined ? { typicalUnexpectedShare: r.typicalUnexpectedShare } : {}),
        ...(r.weeksScored !== undefined ? { weeksScored: r.weeksScored } : {}),
      };
      const share = entry.topShare !== null && entry.topShare !== undefined ? ` ("${entry.topValue}" is ${Math.round(entry.topShare * 100)}%)` : "";
      // The top value's share decides first, whatever else is true of the
      // dimension: a checkout that switched two months ago is, today, one
      // value holding nearly everything.
      if (entry.verdict === "empty") entry.skipped = "it has no values in this period";
      else if (entry.verdict === "dominant" || entry.verdict === "single" || (entry.topShare ?? 0) >= PROFILE_DOMINANT) entry.skipped = `one value is nearly everything${share}`;
      else if (entry.verdict === "identifier") entry.skipped = "an identifier, not a slice";
      else if ((entry.verdict === "begins" || entry.verdict === "switch") && entry.since && entry.since > priorStart)
        entry.skipped =
          entry.verdict === "begins"
            ? `it has values only from ${entry.since}, inside this comparison — the two periods are not like for like on it`
            : `its main value "${entry.topValue}" first appears on ${entry.since}, inside this comparison — a change in how this is recorded, not a driver`;
      return entry;
    });
    // The weekday, when it explains almost nothing for this metric, is not worth a timing line.
    const ws = w.gate?.evidence.seasonality?.weekdayStrength;
    const cyclic = [...ordered, ...exploreCandidates].filter((d) => isDateAttribute(d));
    if (ws !== null && ws !== undefined && ws < PROFILE_WEEKDAY_FLOOR) {
      for (const d of cyclic) dimensionProfile.push({ dimension: d, verdict: "weak", skipped: `the weekday explains almost nothing for this metric here (strength ${ws.toFixed(2)})` });
    }
    const out = new Set(dimensionProfile.filter((e) => e.skipped).map((e) => e.dimension));
    const rank = (d: string): number => {
      const e = dimensionProfile!.find((x) => x.dimension === d);
      const t = e?.typicalUnexpectedShare ?? 0;
      return gateDims.includes(d) ? 1000 : e?.verdict === "informative" ? 100 + t : e?.verdict === "weak" ? t : 50;
    };
    const kept = [...new Set([...ordered, ...exploreCandidates])].filter((d) => !out.has(d));
    const ranked = kept.map((d, i) => ({ d, i })).sort((a, z) => rank(z.d) - rank(a.d) || a.i - z.i).map((x) => x.d);
    profiledScan = ranked.slice(0, RCA_BUDGETS.maxDimensionScans);
    declaredSlice = profiledScan.filter((d) => table.dimensions.includes(d));
    exploreSlice = profiledScan.filter((d) => !table.dimensions.includes(d));
  }
  const profileOut = new Set((dimensionProfile ?? []).filter((e) => e.skipped).map((e) => e.dimension));
  const toScan = profiledScan ?? [...declaredSlice, ...exploreSlice];
  const exploratory = exploreSlice.filter((d) => !table.dimensions.includes(d));
  const dimensionsSkipped = [
    ...ordered.filter((d) => !toScan.includes(d) && !profileOut.has(d)),
    ...exploreCandidates.filter((d) => !toScan.includes(d) && !ordered.includes(d) && !profileOut.has(d)),
  ];
  emit("rca", `investigating ${w.primaryMetric}: ${inrLike(w.totalDelta)} change over ${w.n}d — scanning ${toScan.length} dimensions`);
  return { work: { ...w, priors, toScan, exploratory, dimensionsSkipped, scanIndex: 0, scans: [], ...(dimensionProfile ? { dimensionProfile } : {}) } };
}

/** One dimension scan per visit — the materiality scan (2 executor calls). */
async function scan(state: RcaGraphStateT, config: LangGraphRunnableConfig): Promise<Update> {
  const emit = emitter(config);
  const w = work(state);
  const dim = w.toScan[w.scanIndex]!;
  const baseCall = baseCallFor(w.primary);
  emit("rca-scan", `scanning ${dim} for material contributors`);
  const [curR, priorR] = await executeMetricCalls([baseCall(w.cur, [dim]), baseCall(w.prior, [dim])]);
  const curBy = seriesMap(curR!, dim);
  const priorBy = seriesMap(priorR!, dim);
  const keys = new Set([...curBy.keys(), ...priorBy.keys()]);
  // KEY DRIVERS (ASK_RCA_KEY_DRIVERS, additive metrics): each contributor also
  // carries its move against the rest of the scope, and the kept three are the
  // top two by size plus the top unexpected mover — a segment that moved
  // against the scope is evidence even when its own delta is small.
  const keyDrivers = ASK_RCA_KEY_DRIVERS && keys.size >= 2 && !isDateAttribute(dim) && !!profileMetric(w.primary.table, w.primary.metric ?? "")?.additive;
  const ranked: Contributor[] = [...keys]
    .map((key) => {
      const c = curBy.get(key) ?? 0;
      const p = priorBy.get(key) ?? 0;
      return {
        key,
        current: c,
        prior: p,
        delta: c - p,
        shareOfDelta: Math.abs(w.totalDelta) > Math.abs(w.priorTotal) * 0.005 ? (c - p) / w.totalDelta : null,
        ...(keyDrivers ? (keyDriverFields(c, p, w.curTotal, w.priorTotal) ?? {}) : {}),
      };
    })
    .sort((a, z) => Math.abs(z.delta) - Math.abs(a.delta));
  const contributors = keyDrivers ? keepKeyDrivers(ranked, w.totalDelta) : ranked.slice(0, 3);
  const top = contributors[0];
  // A dimension with a single observed value can't discriminate anything —
  // and, with key drivers, neither can one where a single value is nearly the
  // whole scope and moved in line with it ("GoKwik checkout: 99% of the drop"
  // when 99% of orders are GoKwik checkout).
  // (Not conditional on how it moved against the rest: at 90% "the rest" is
  // a handful of rows, and a ratio against it is noise.)
  const dominant = keyDrivers && !!top && (top.support ?? 0) >= KEY_DRIVER_DOMINANT;
  const singleValued = keys.size < 2 || dominant;
  const materiality = !singleValued && top && Math.abs(w.totalDelta) > 0 ? Math.min(Math.abs(top.delta) / Math.abs(w.totalDelta), 1.5) : 0;
  const scanFailed = curR?.status !== "ok" && priorR?.status !== "ok";
  const entry: DimensionScan = {
    dimension: dim,
    ...(w.exploratory.includes(dim) ? { exploratory: true } : {}),
    materiality: Number(materiality.toFixed(2)),
    topContributors: contributors,
    ...(offsetsOf(ranked, contributors, w.totalDelta).length ? { offsets: offsetsOf(ranked, contributors, w.totalDelta) } : {}),
    note: scanFailed
      ? `not scannable: ${curR?.reason ?? curR?.status ?? "join rejected"}`
      : dominant
        ? `"${top!.key}" is nearly the whole scope — no discriminating power`
        : singleValued
        ? "single-valued — no discriminating power"
        : ASK_RCA_KEY_DRIVERS && isDateAttribute(dim)
        ? "a date attribute — it says WHEN inside the window the change fell, never why"
        : top
          ? undefined
          : "no signal in either window",
  };
  return { work: { ...w, scans: [...w.scans, entry], scanIndex: w.scanIndex + 1 } };
}

/** The material dimension pairs to cross — pure, so the route can ask too. */
function drillPairsOf(scans: DimensionScan[]): [string, string][] {
  const material = scans
    .filter((s) => s.materiality >= 0.1 && !(ASK_RCA_KEY_DRIVERS && isDateAttribute(s.dimension)))
    .sort((a, z) => z.materiality - a.materiality);
  const pairs: [string, string][] = [];
  for (let i = 0; i < material.length; i++) {
    for (let j = i + 1; j < material.length; j++) pairs.push([material[i]!.dimension, material[j]!.dimension]);
  }
  return pairs;
}

/** SEGMENT DRILL — one material pair per visit, crossed in a 2-D grouped query per window. */
async function drill(state: RcaGraphStateT, config: LangGraphRunnableConfig): Promise<Update> {
  const emit = emitter(config);
  const w = work(state);
  const [dimA, dimB] = drillPairsOf(w.scans)[w.drillIndex]!;
  const baseCall = baseCallFor(w.primary);
  emit("rca-drill", `crossing ${dimA} × ${dimB} for interaction segments`);
  const [curR, priorR] = await executeMetricCalls([baseCall(w.cur, [dimA, dimB]), baseCall(w.prior, [dimA, dimB])]);
  const cellMap = (r: MetricResult): Map<string, { a: string; b: string; v: number }> => {
    const out = new Map<string, { a: string; b: string; v: number }>();
    for (const row of r.series ?? []) {
      const v = row["value"];
      if (typeof v === "number") {
        const a = String(row[dimA]);
        const b = String(row[dimB]);
        out.set(`${a} ${b}`, { a, b, v });
      }
    }
    return out;
  };
  const segmentScans = [...w.segmentScans];
  if (curR?.status === "ok" || priorR?.status === "ok") {
    const curBy = cellMap(curR!);
    const priorBy = cellMap(priorR!);
    const keys = new Set([...curBy.keys(), ...priorBy.keys()]);
    const cells: SegmentCell[] = [...keys]
      .map((k) => {
        const meta = curBy.get(k) ?? priorBy.get(k)!;
        const c = curBy.get(k)?.v ?? 0;
        const p = priorBy.get(k)?.v ?? 0;
        return {
          keys: { [dimA]: meta.a, [dimB]: meta.b },
          current: c,
          prior: p,
          delta: c - p,
          shareOfDelta: Math.abs(w.totalDelta) > 0 ? Number(((c - p) / w.totalDelta).toFixed(2)) : null,
        };
      })
      .sort((x, z) => Math.abs(z.delta) - Math.abs(x.delta))
      .slice(0, 5);
    if (cells.length) segmentScans.push({ dimensions: [dimA, dimB], topCells: cells });
  }
  return { work: { ...w, segmentScans, drillIndex: w.drillIndex + 1 } };
}

/** HYPOTHESES — ranked by observed materiality; gate-seeded first; segment refinement. */
async function hypothesize(state: RcaGraphStateT): Promise<Update> {
  const w = work(state);
  const direction = w.totalDelta >= 0 ? "increase" : "drop";
  const hypotheses: Hypothesis[] = w.scans
    .filter((s) => s.materiality >= 0.1 && s.topContributors.length)
    .sort((a, z) => z.materiality - a.materiality)
    .slice(0, RCA_BUDGETS.maxHypotheses)
    .map((s, i) => {
      // Key drivers: the hypothesis is about the contributor that moved WITH
      // the change. The largest mover can be one that rose while the total
      // fell (a launch in a bad week) — that is an offset, not an explanation.
      const withChange = ASK_RCA_KEY_DRIVERS ? s.topContributors.find((c) => c.delta * w.totalDelta > 0) : undefined;
      const t = withChange ?? s.topContributors[0]!;
      const share = withChange && Math.abs(w.totalDelta) > 0 ? Math.min(Math.abs(t.delta) / Math.abs(w.totalDelta), 1.5) : s.materiality;
      // Key drivers: say whether the top contributor moved MORE than the rest
      // (what set the period apart) or only moved with the total.
      const vs = `${t.ownRatio ?? "new"}x against ${t.restRatio}x for the rest`;
      const against =
        t.unexpectedDelta === undefined || t.restRatio === undefined
          ? ""
          : Math.abs(t.unexpectedDelta) < KEY_DRIVER_MATERIAL * Math.abs(w.totalDelta)
            ? ` — but it moved in line with the rest (${vs}), so its size, not its behaviour, puts it first`
            : t.unexpectedDelta * w.totalDelta > 0
              ? ` — and it moved more than the rest (${vs})`
              : ` — but it moved less than the rest (${vs}), so its size, not its behaviour, puts it first`;
      const timing = ASK_RCA_KEY_DRIVERS && isDateAttribute(s.dimension);
      return {
        rank: i + 1,
        statement: `${s.dimension}: "${t.key}" accounts for ~${Math.round(share * 100)}% of the ${direction} in ${w.primaryMetric}${timing ? " — timing only: this is when it fell, not why" : against}`,
        dimension: s.dimension,
        contributorKey: t.key,
        ...(timing ? { timing: true } : {}),
        ...(!timing && against.includes("its size, not its behaviour") ? { sizeOnly: true } : {}),
      };
    });
  // GATE-SEEDED hypotheses: a slice the gate flagged against its OWN baseline
  // is a hypothesis in its own right even when the period-over-period scan did
  // not rank it (the masked case). Verified below like any other; ranked first.
  for (const pick of [...(w.gate?.triage.investigate ?? [])].reverse()) {
    if (hypotheses.some((h) => h.dimension === pick.dimension && h.contributorKey === pick.key)) continue;
    // Key drivers: a slice flagged on a dimension with one value (or one value
    // holding nearly everything) is the scope itself — "100% of the decline is
    // in the web channel" when there is only a web channel.
    if (ASK_RCA_KEY_DRIVERS && w.scans.find((s) => s.dimension === pick.dimension)?.note?.includes("no discriminating power")) continue;
    const row = w.gate?.evidence.rows.find((r) => r.level === "slice" && r.dimension === pick.dimension && r.key === pick.key);
    hypotheses.unshift({
      rank: 0,
      statement: `${pick.dimension}: "${pick.key}" moved against its own baseline${row && row.deviationPct !== null ? ` (${row.deviationPct > 0 ? "+" : ""}${row.deviationPct.toFixed(1)}% vs expected)` : ""} — flagged by the anomaly gate`,
      dimension: pick.dimension,
      contributorKey: pick.key,
      source: "gate",
    });
  }
  hypotheses.forEach((h, i) => (h.rank = i + 1));

  // SEGMENT REFINEMENT — the parsimony rule: (a) a hypothesis becomes the
  // segment when one cell carries ≥80% of its contributor's delta; (b) a cell
  // under no chosen contributor that alone explains ≥25% is an interaction.
  for (const drillScan of w.segmentScans) {
    const [dimA, dimB] = drillScan.dimensions;
    for (const h of hypotheses) {
      if (h.segment || (h.dimension !== dimA && h.dimension !== dimB)) continue;
      const under = drillScan.topCells.filter((c) => c.keys[h.dimension] === h.contributorKey);
      const parentDelta = w.scans.find((s) => s.dimension === h.dimension)?.topContributors.find((c) => c.key === h.contributorKey)?.delta;
      const dominant = under[0];
      if (dominant && parentDelta && Math.abs(parentDelta) > 0 && Math.abs(dominant.delta) / Math.abs(parentDelta) >= 0.8) {
        h.segment = Object.entries(dominant.keys).map(([column, value]) => ({ column, value }));
        const other = h.dimension === dimA ? dimB : dimA;
        h.statement += ` — concentrated in ${other}="${dominant.keys[other]}" (${Math.round((Math.abs(dominant.delta) / Math.abs(parentDelta)) * 100)}% of that contributor's move)`;
      }
    }
    const chosenKeys = new Set(hypotheses.map((h) => h.contributorKey));
    const interaction = drillScan.topCells.find(
      (c) => !Object.values(c.keys).some((v) => chosenKeys.has(v)) && c.shareOfDelta !== null && Math.abs(c.shareOfDelta) >= 0.25,
    );
    if (interaction && hypotheses.length < RCA_BUDGETS.maxHypotheses + w.segmentScans.length) {
      hypotheses.push({
        rank: hypotheses.length + 1,
        statement: `interaction: ${Object.entries(interaction.keys)
          .map(([k, v]) => `${k}="${v}"`)
          .join(" × ")} accounts for ~${Math.round(Math.abs(interaction.shareOfDelta!) * 100)}% of the ${direction} in ${w.primaryMetric} — invisible to any single-dimension slice`,
        dimension: dimA,
        contributorKey: interaction.keys[dimA]!,
        segment: Object.entries(interaction.keys).map(([column, value]) => ({ column, value })),
      });
    }
  }
  return { work: { ...w, hypotheses, verifyIndex: 0 } };
}

/** ENRICH — per-segment baseline on the most material declared scan, then the proxy scans. */
async function enrich(state: RcaGraphStateT, config: LangGraphRunnableConfig): Promise<Update> {
  const emit = emitter(config);
  const w = work(state);
  const table = SEMANTIC_LAYER.tables[w.primary.table]!;
  const metricDef = table.metrics.find((m) => m.name === w.primary.metric);
  const baseCall = baseCallFor(w.primary);
  const scans = w.scans.map((s) => ({ ...s, topContributors: s.topContributors.map((c) => ({ ...c })) }));

  // PER-SEGMENT BASELINE — each top contributor of the most material declared
  // dimension against its OWN weekday-matched expected (1 grouped call).
  if (table.dateColumn) {
    const topScan = scans
      .filter((s) => !s.exploratory && s.materiality >= 0.1 && table.dimensions.includes(s.dimension))
      .sort((a, z) => z.materiality - a.materiality)[0];
    if (topScan) {
      const [expR] = await executeMetricCalls([{ ...baseCall(w.cur, [topScan.dimension]), baselineWindow: w.n }]);
      if (expR?.status === "ok" && expR.series) {
        const expBy = seriesMap(expR, topScan.dimension);
        for (const c of topScan.topContributors) {
          const e = expBy.get(c.key);
          if (typeof e === "number" && e !== 0) {
            c.expected = Number(e.toFixed(2));
            c.vsOwnBaselinePct = Number((((c.current - e) / e) * 100).toFixed(1));
          }
        }
      }
    }
  }

  // PROXY SCANS — sibling metrics at a finer grain supply dimensions this
  // table lacks. Narration-only evidence; never verified hypotheses.
  const leverReadings: LeverReading[] = [];
  const moved = scanWindowsOf(w);
  const leverWin = moved
    ? { cur: moved.interest, prior: moved.reference }
    : w.curWindow && w.priorWindow
      ? { cur: w.curWindow, prior: w.priorWindow }
      : null;
  // At most three ordinary proxies, as before — and the product proxy on top
  // of them, never crowded out by them (a metric that borrows three proxies
  // would otherwise never reach the product).
  const proxies = [
    ...(metricDef?.rcaProxies?.length ? metricDef.rcaProxies : ASK_RCA_KEY_DRIVERS ? inheritedProxies(w.primary.table, w.primary.metric) : []).slice(0, 3),
    ...(ASK_RCA_KEY_DRIVERS ? (metricDef?.productProxies ?? []).slice(0, 1) : []),
  ];
  for (const proxy of proxies) {
    const pTable = SEMANTIC_LAYER.tables[proxy.table];
    const pMetric = pTable?.metrics.find((m) => m.name === proxy.metric);
    if (!pTable || !pMetric || pMetric.spec.kind === "not_computable") continue;
    const carried = (w.primary.filters ?? []).filter((fl) => pTable.dimensions.includes(fl.column) || pTable.columns.some((col) => col.name === fl.column));
    const droppedCols = (w.primary.filters ?? []).filter((fl) => !carried.includes(fl)).map((fl) => fl.column);
    const pCall = (dateRange: MetricDateRange, dimension?: string[]): MetricCall => ({
      table: proxy.table,
      metric: proxy.metric,
      dimension,
      filters: carried,
      dateRange,
    });
    const [ptc, ptp] = await executeMetricCalls([pCall(w.cur), pCall(w.prior)]);
    const pt = num(ptc!);
    const pp = num(ptp!);
    if (pt === null || pp === null) continue;
    const pDelta = pt - pp;
    // A PRODUCT proxy declares coarse → fine (category, product): the fine
    // dimension is opened INSIDE the coarse contributor that moved most
    // unexpectedly with the change, not scanned flat — in a week of launches
    // the flat product list is all new products, and the one that stopped
    // selling inside the category that fell never surfaces.
    const hierarchical = ASK_RCA_KEY_DRIVERS && (metricDef?.productProxies ?? []).includes(proxy) && proxy.dimensions.length >= 2;
    let lead: Contributor | undefined;
    for (const dim of proxy.dimensions.slice(0, 2)) {
      if (hierarchical && dim === proxy.dimensions[1] && lead) {
        const parentDim = proxy.dimensions[0]!;
        emit("rca-proxy", `opening ${parentDim}="${lead.key}" by ${dim} via ${proxy.table}.${proxy.metric}`);
        const [curR2, priorR2] = await executeMetricCalls([pCall(w.cur, [parentDim, dim]), pCall(w.prior, [parentDim, dim])]);
        const inside = (r: MetricResult | undefined): Map<string, number> => {
          const m = new Map<string, number>();
          if (r?.status !== "ok") return m;
          for (const row of r.series ?? []) {
            const v = row["value"];
            if (typeof v === "number" && String(row[parentDim]) === lead!.key) m.set(String(row[dim]), (m.get(String(row[dim])) ?? 0) + v);
          }
          return m;
        };
        const curIn = inside(curR2);
        const priorIn = inside(priorR2);
        const childKeys = new Set([...curIn.keys(), ...priorIn.keys()]);
        const parentDelta = lead.current - lead.prior;
        const children: Contributor[] = [...childKeys]
          .map((key) => {
            const c = curIn.get(key) ?? 0;
            const p = priorIn.get(key) ?? 0;
            return {
              key,
              current: c,
              prior: p,
              delta: c - p,
              shareOfDelta: Math.abs(parentDelta) > 0 ? Number(((c - p) / parentDelta).toFixed(2)) : null,
              ...(childKeys.size >= 2 ? (keyDriverFields(c, p, lead!.current, lead!.prior) ?? {}) : {}),
            };
          })
          .sort((a, z) => Math.abs(z.delta) - Math.abs(a.delta));
        const keptChildren = keepKeyDrivers(children, parentDelta);
        const topChild = keptChildren[0];
        scans.push({
          dimension: `${dim} inside ${parentDim}="${lead.key}" [via ${proxy.table}.${proxy.metric}]`,
          exploratory: true,
          materiality: topChild && Math.abs(parentDelta) > 0 ? Number(Math.min(Math.abs(topChild.delta) / Math.abs(parentDelta), 1.5).toFixed(2)) : 0,
          topContributors: keptChildren,
          ...(offsetsOf(children, keptChildren, parentDelta).length ? { offsets: offsetsOf(children, keptChildren, parentDelta) } : {}),
          inside: { dimension: parentDim, key: lead.key, prior: lead.prior, current: lead.current },
          note: `${proxy.note}; ${childKeys.size} ${dim} values inside ${parentDim}="${lead.key}", which moved ${lead.prior} → ${lead.current}; shares and "the rest" are of that ${parentDim} only`,
        });
        // LEVERS — for the member that carried most of that move: its price,
        // its availability and where its orders came from.
        const carrier = keptChildren.find((c) => c.delta * parentDelta > 0);
        if (ASK_RCA_LEVERS && proxy.levers && leverWin && carrier && !leverReadings.some((r) => r.member.key === carrier.key)) {
          emit("rca-levers", `measuring price, availability and demand for ${dim}="${carrier.key}"`);
          try {
            const reading = await readLevers(proxy.levers, dim, carrier.key, leverWin.cur, leverWin.prior);
            if (reading) leverReadings.push(reading);
          } catch (err) {
            logger.warn({ err, member: carrier.key }, "rca-levers: could not read the levers — the investigation continues without them");
          }
        }
        continue;
      }
      emit("rca-proxy", `scanning ${dim} via ${proxy.table}.${proxy.metric}`);
      const [curR, priorR] = await executeMetricCalls([pCall(w.cur, [dim]), pCall(w.prior, [dim])]);
      const curBy = seriesMap(curR!, dim);
      const priorBy = seriesMap(priorR!, dim);
      const pKeys = new Set([...curBy.keys(), ...priorBy.keys()]);
      const pKeyDrivers = ASK_RCA_KEY_DRIVERS && pKeys.size >= 2 && !isDateAttribute(dim) && !!profileMetric(proxy.table, proxy.metric)?.additive;
      const pRanked: Contributor[] = [...pKeys]
        .map((key) => {
          const c = curBy.get(key) ?? 0;
          const p = priorBy.get(key) ?? 0;
          return {
            key,
            current: c,
            prior: p,
            delta: c - p,
            shareOfDelta: Math.abs(pDelta) > 0 ? Number(((c - p) / pDelta).toFixed(2)) : null,
            ...(pKeyDrivers ? (keyDriverFields(c, p, pt, pp) ?? {}) : {}),
          };
        })
        .sort((a, z) => Math.abs(z.delta) - Math.abs(a.delta));
      // "With the change" is the PRIMARY's direction: the proxy may count
      // something else (units, not orders) and move the other way overall.
      const contributors = pKeyDrivers ? keepKeyDrivers(pRanked, w.totalDelta) : pRanked.slice(0, 3);
      if (hierarchical && dim === proxy.dimensions[0] && pKeyDrivers) lead = leadKeyDriver(contributors, w.totalDelta);
      const top = contributors[0];
      scans.push({
        dimension: `${dim} [via ${proxy.table}.${proxy.metric}]`,
        exploratory: true,
        materiality: top && Math.abs(pDelta) > 0 ? Number(Math.min(Math.abs(top.delta) / Math.abs(pDelta), 1.5).toFixed(2)) : 0,
        topContributors: contributors,
        ...(offsetsOf(pRanked, contributors, pDelta).length ? { offsets: offsetsOf(pRanked, contributors, pDelta) } : {}),
        note: `${proxy.note}; shares are of the proxy's own delta (${pp} → ${pt})${droppedCols.length ? `; filters not carried: ${droppedCols.join(", ")}` : ""}`,
      });
    }
  }
  return { work: { ...w, scans, ...(leverReadings.length ? { levers: leverReadings } : {}) } };
}

/** VERIFICATION — one hypothesis per visit: re-measure filtered to the implicated contributor. */
async function verify(state: RcaGraphStateT, config: LangGraphRunnableConfig): Promise<Update> {
  const emit = emitter(config);
  const w = work(state);
  const table = SEMANTIC_LAYER.tables[w.primary.table]!;
  const baseCall = baseCallFor(w.primary);
  const hypotheses = w.hypotheses.map((h) => ({ ...h }));
  const h = hypotheses[w.verifyIndex]!;
  emit("rca-verify", `testing: ${h.statement}`);
  const f = (h.segment ?? [{ column: h.dimension, value: h.contributorKey }]).map((s) => ({ column: s.column, op: "eq" as const, value: s.value }));
  // A join-supplied (undeclared) column can be GROUPED by but not filtered on
  // — verify those via a grouped re-measure, summing the matching rows.
  let c: number | null;
  let p: number | null;
  if (f.some((x) => !table.dimensions.includes(x.column))) {
    const dims = f.map((x) => x.column);
    const [curR, priorR] = await executeMetricCalls([baseCall(w.cur, dims), baseCall(w.prior, dims)]);
    const pick = (r: MetricResult | undefined): number | null => {
      if (r?.status !== "ok") return null;
      let sum = 0;
      for (const row of r.series ?? []) {
        const v = row["value"];
        if (typeof v === "number" && f.every((x) => String(row[x.column]) === String(x.value))) sum += v;
      }
      return sum;
    };
    c = pick(curR);
    p = pick(priorR);
  } else {
    const [curR, priorR] = await executeMetricCalls([baseCall(w.cur, undefined, f), baseCall(w.prior, undefined, f)]);
    c = num(curR!);
    p = num(priorR!);
  }
  // A filter that matches no rows in either window tested nothing: the slice
  // was measured when it was proposed (a gate pick names a merged spelling —
  // "DIY kit" — that an exact filter on the raw column does not match), so
  // 0 → 0 is a test that did not run, never a refutation. Re-measure grouped,
  // matching the label as the proposing call printed it.
  if (c === 0 && p === 0) {
    const dims = f.map((x) => x.column);
    const [curR, priorR] = await executeMetricCalls([baseCall(w.cur, dims), baseCall(w.prior, dims)]);
    const pick = (r: MetricResult | undefined): number | null => {
      if (r?.status !== "ok") return null;
      let sum = 0;
      for (const row of r.series ?? []) {
        const v = row["value"];
        if (typeof v === "number" && f.every((x) => String(row[x.column]) === String(x.value))) sum += v;
      }
      return sum;
    };
    c = pick(curR);
    p = pick(priorR);
  }
  if (c === null || p === null) {
    h.verification = { verdict: "inconclusive", contributionPct: null, detail: "filtered re-measure unavailable" };
  } else if (c === 0 && p === 0) {
    h.verification = { verdict: "inconclusive", contributionPct: null, detail: `filtered to ${f.map((x) => `${x.column}="${x.value}"`).join(" AND ")}: no rows matched in either window — not tested` };
  } else {
    const share = Math.abs(w.totalDelta) > 0 ? (c - p) / w.totalDelta : null;
    const pct = share === null ? null : Math.round(share * 100);
    h.verification = {
      verdict: pct === null ? "inconclusive" : pct >= 25 ? "supported" : pct < 10 ? "refuted" : "inconclusive",
      contributionPct: pct,
      detail: `filtered to ${f.map((x) => `${x.column}="${x.value}"`).join(" AND ")}: ${p} → ${c} vs total ${w.priorTotal} → ${w.curTotal}`,
    };
  }
  return { work: { ...w, hypotheses, verifyIndex: w.verifyIndex + 1 } };
}

/** COLLECT — the target's Investigation (outcome + pattern memory), then on to the next target. */
async function collect(state: RcaGraphStateT): Promise<Update> {
  const w = state.work;
  const next = { targetIndex: state.targetIndex + 1, work: null };
  if (!w || w.failed) return next;
  if (w.result) return { ...next, completed: [...state.completed, w.result] };

  // A timing hypothesis (which weekday) or one that leads only by size is
  // "supported" as arithmetic and still explains nothing: it never makes an
  // investigation "explained".
  const supported = w.hypotheses.filter((h) => h.verification?.verdict === "supported" && !h.timing && !h.sizeOnly);
  // An anomalous driver whose direction is consistent with the primary's move
  // is a cause even when no dimension slice concentrates the delta.
  const consistentAnomalousDriver = (w.driverChecks ?? []).some(
    (d) => d.anomalous === true && d.pctChange !== null && (d.direction === "same" ? d.pctChange * (w.pctChange ?? 0) > 0 : d.pctChange * (w.pctChange ?? 0) < 0),
  );
  // A definite lever reading on the member that carried the move is evidence
  // of a cause too, even when no slice of the primary concentrates the delta.
  const leverCause = (w.levers ?? []).some((l) => leverStanding(l, { rcaReason: w.rcaReason, dimensionsScanned: w.scans }) === "cause-eligible");
  const outcome: Investigation["outcome"] =
    supported.length && (supported[0]!.verification!.contributionPct ?? 0) >= 40 ? "explained" : supported.length || consistentAnomalousDriver || leverCause ? "partial" : "inconclusive";

  const steered = state.targetIndex === 0 && state.steer;
  const steps = steered ? state.steps : [];
  const stoppedBecause = steered ? state.steerStop ?? (state.steerCalls >= RCA_STEER_CAPS.maxSteerCalls ? "budget-steer" : state.probeCalls >= RCA_STEER_CAPS.maxProbeCalls ? "budget-probe" : "not-started") : undefined;

  const investigation: Investigation = {
    primaryMetric: w.primaryMetric,
    window: w.window,
    totalDelta: { current: w.curTotal, prior: w.priorTotal, delta: w.totalDelta, pctChange: w.pctChange === null ? null : Number(w.pctChange.toFixed(1)) },
    dimensionsScanned: w.scans,
    dimensionsSkipped: w.dimensionsSkipped,
    hypotheses: w.hypotheses,
    outcome,
    priorsUsed: w.priors.patternCount,
    budgets: RCA_BUDGETS,
    ...(w.anomalyCheck ? { anomalyCheck: w.anomalyCheck } : {}),
    ...(w.components ? { components: w.components } : {}),
    ...(w.segmentScans.length ? { segmentScans: w.segmentScans } : {}),
    ...(w.driverChecks ? { driverChecks: w.driverChecks } : {}),
    ...(w.gate ? { gate: w.gate } : {}),
    ...(w.rcaReason ? { rcaReason: w.rcaReason } : {}),
    ...(w.changePoint ? { changePoint: w.changePoint } : {}),
    ...(w.dimensionProfile ? { dimensionProfile: w.dimensionProfile } : {}),
    ...(w.levers?.length ? { levers: w.levers } : {}),
    ...(w.events?.length ? { events: w.events } : {}),
    ...(steered ? { steps, steering: { calls: state.steerCalls, probes: state.probesRun.length, executorCalls: state.probeCalls, stoppedBecause: stoppedBecause! } } : {}),
  };

  // Pattern memory — material vs dead-end, fire-and-forget. Steered findings
  // join only when SUPPORTED (a verified drill's other dimension); refuted
  // steps are never written as dead ends.
  const material: RcaDimensionRecord[] = w.scans
    .filter((s) => s.materiality >= 0.25)
    .map((s) => ({ dimension: s.dimension, materiality: s.materiality, topContributor: s.topContributors[0]?.key }));
  for (const st of steps) {
    if (st.finding.verdict !== "supported" || st.probe.kind !== "drill" || !st.probe.target) continue;
    if (material.some((m) => m.dimension === st.probe.target)) continue;
    material.push({ dimension: st.probe.target, materiality: Math.abs((st.finding.contributionPct ?? 0) / 100), topContributor: st.finding.topKey });
  }
  const deadEnds = w.scans.filter((s) => s.materiality < 0.1).map((s) => s.dimension);
  void saveRcaPattern({ question: state.question, primaryMetric: w.primaryMetric, materialDimensions: material, deadEnds, outcome });
  return { ...next, completed: [...state.completed, investigation] };
}

/** CONCLUDE — the primary plus secondaries and the measured relatedness note. */
async function conclude(state: RcaGraphStateT): Promise<Update> {
  const [head, ...rest] = state.completed;
  if (!head) return { investigation: null };
  if (rest.length) {
    head.secondaries = rest;
    head.relatedNote = rest.map((r) => relatednessNote(head, r)).join(" · ");
  }
  return { investigation: head };
}

// ── Steering (B5) ─────────────────────────────────────────────────────────────

const aliasStem = (d: string): string => d.replace(/_(id|name)$/, "");
const isProxyScan = (s: DimensionScan): boolean => s.dimension.includes(" [via ");

/**
 * The ALLOWLIST — every legal next probe, built in code from what the fixed
 * pass found and what the semantic layer declares. Three sources and nothing
 * else: drill a material contributor into another dimension from the gate's
 * candidate pool (declared / join-reachable / metric-tree), check a declared
 * driver metric (at scope when unchecked, or inside a material contributor's
 * slice for same-table drivers), compare a contributor against its own
 * baseline. Probes already run are excluded, so a repeat is never offered.
 */
export function buildAllowlist(w: RcaWork, question: string, probesRun: readonly string[]): RcaProbe[] {
  const table = SEMANTIC_LAYER.tables[w.primary.table];
  if (!table) return [];
  const def = table.metrics.find((m) => m.name === w.primary.metric);
  const pool = candidateSliceDimensions(w.primary.table, w.primary.metric ?? "", question);
  const out: RcaProbe[] = [];
  const seen = new Set(probesRun);
  const add = (p: RcaProbe): void => {
    if (seen.has(p.id)) return;
    seen.add(p.id);
    out.push(p);
  };
  const drilled = new Set(w.segmentScans.map((s) => s.dimensions.map(aliasStem).sort().join("×")));
  // A dimension the fixed pass found single-valued or not scannable cannot
  // localise anything — never a drill target.
  const useless = new Set(w.scans.filter((s) => s.note?.startsWith("single-valued") || s.note?.startsWith("not scannable")).map((s) => aliasStem(s.dimension)));
  const stepped = new Set<string>();
  // Material contributors: the top contributor of every material non-proxy
  // scan, most material first, plus any verified hypothesis's contributor.
  const contributors: { dimension: string; key: string; share: number }[] = [];
  for (const s of [...w.scans].filter((s) => !isProxyScan(s) && s.materiality >= 0.1).sort((a, z) => z.materiality - a.materiality)) {
    const t = s.topContributors[0];
    if (t && !contributors.some((c) => c.dimension === s.dimension && c.key === t.key)) contributors.push({ dimension: s.dimension, key: t.key, share: s.materiality });
  }
  for (const h of w.hypotheses) {
    if (h.verification?.verdict === "supported" && !h.segment && !contributors.some((c) => c.dimension === h.dimension && c.key === h.contributorKey)) {
      contributors.push({ dimension: h.dimension, key: h.contributorKey, share: (h.verification.contributionPct ?? 0) / 100 });
    }
  }
  for (const c of contributors.slice(0, 3)) {
    const scan = w.scans.find((s) => s.dimension === c.dimension);
    const top = scan?.topContributors.find((t) => t.key === c.key);
    // drill: into another pool dimension not already crossed with this one
    for (const other of pool) {
      if (aliasStem(other.dimension) === aliasStem(c.dimension) || useless.has(aliasStem(other.dimension))) continue;
      if (drilled.has([aliasStem(c.dimension), aliasStem(other.dimension)].sort().join("×"))) continue;
      const id = `drill|${c.dimension}=${c.key}|${other.dimension}`;
      if (stepped.has(id)) continue;
      stepped.add(id);
      add({
        id,
        kind: "drill",
        description: `drill ${c.dimension}="${c.key}" (${Math.round(c.share * 100)}% of the delta) by ${other.dimension} [${other.origin}${other.via ? ` via ${other.via}` : ""}${other.cardinality !== undefined ? `, ~${other.cardinality} values` : ""}]`,
        cost: 2,
        dimension: c.dimension,
        key: c.key,
        target: other.dimension,
      });
    }
    // baseline: this contributor vs its own weekday-matched expected, when the
    // fixed pass did not already baseline it (declared dims only — the
    // grouped baselineWindow call needs a filterable axis).
    if (table.dateColumn && table.dimensions.includes(c.dimension) && top && top.expected === undefined) {
      add({
        id: `baseline|${c.dimension}=${c.key}`,
        kind: "baseline",
        description: `compare ${c.dimension}="${c.key}" against its OWN weekday-matched baseline (is this contributor's move real, or its normal swing?)`,
        cost: 1,
        dimension: c.dimension,
        key: c.key,
      });
    }
    // driver inside the contributor's slice: the driver's table must declare
    // the dimension (same table, or a shared dimension name — a stock-out
    // rate per store_id beside sales per store_id), so the filter is legal.
    if (table.dimensions.includes(c.dimension)) {
      for (const e of def?.drivers ?? []) {
        const dt = SEMANTIC_LAYER.tables[e.table];
        const dm = dt?.metrics.find((m) => m.name === e.metric);
        if (!dt || !dm || dm.spec.kind === "not_computable" || !dt.dimensions.includes(c.dimension)) continue;
        add({
          id: `driver|${e.table}.${e.metric}|${c.dimension}=${c.key}`,
          kind: "driver",
          description: `check driver ${dm.displayName} (${e.kind}, ${e.direction}-direction) inside ${c.dimension}="${c.key}" — ${e.relationship}`,
          cost: 3,
          dimension: c.dimension,
          key: c.key,
          target: `${e.table}.${e.metric}`,
        });
      }
    }
  }
  // Drivers inside the QUESTION's own scope: the fixed pass carries the
  // primary's filters only to same-table drivers, so a cross-table driver
  // (stock-outs on the inventory table) was checked network-wide even when
  // the question was about one store. Where the driver's table declares the
  // filtered dimension, the scoped check is a legal probe.
  for (const f of w.primary.filters ?? []) {
    if (f.op !== "eq") continue;
    for (const e of def?.drivers ?? []) {
      if (e.table === w.primary.table) continue;
      const dt = SEMANTIC_LAYER.tables[e.table];
      const dm = dt?.metrics.find((m) => m.name === e.metric);
      if (!dt || !dm || dm.spec.kind === "not_computable" || !dt.dimensions.includes(f.column)) continue;
      add({
        id: `driver|${e.table}.${e.metric}|${f.column}=${String(f.value)}`,
        kind: "driver",
        description: `check driver ${dm.displayName} (${e.kind}, ${e.direction}-direction) inside ${f.column}="${String(f.value)}" — the fixed pass could only check it network-wide — ${e.relationship}`,
        cost: 3,
        dimension: f.column,
        key: String(f.value),
        target: `${e.table}.${e.metric}`,
      });
    }
  }
  // Scope-level driver checks the fixed pass could not make (beyond its cap, or unavailable then).
  for (const e of def?.drivers ?? []) {
    const key = `${e.table}.${e.metric}`;
    const done = (w.driverChecks ?? []).find((d) => d.metric === key);
    if (done && done.status === "ok") continue;
    const dm = SEMANTIC_LAYER.tables[e.table]?.metrics.find((m) => m.name === e.metric);
    if (!dm || dm.spec.kind === "not_computable") continue;
    add({
      id: `driver|${key}|scope`,
      kind: "driver",
      description: `check driver ${dm.displayName} (${e.kind}, ${e.direction}-direction) over the same windows — ${e.relationship}`,
      cost: 3,
      dimension: "",
      key: "",
      target: key,
    });
  }
  return out;
}

const STEER_SCHEMA = {
  type: "object",
  properties: {
    action: { type: "string", enum: ["probe", "stop"] },
    probeId: { type: "string" },
    reason: { type: "string" },
  },
  required: ["action", "reason"],
};

/** The compact summary the steering call reads — numbers already computed, never asked for. */
export function steerSummary(w: RcaWork, state: { steps: RcaStep[]; steerCalls: number; probeCalls: number }): string {
  const lines: string[] = [];
  const pct = (v: number | null | undefined): string => (v === null || v === undefined ? "—" : `${v > 0 ? "+" : ""}${v.toFixed(1)}%`);
  lines.push(`METRIC: ${w.primaryMetric} · window ${w.window}`);
  lines.push(`HEADLINE: ${w.priorTotal} → ${w.curTotal} (delta ${w.totalDelta}, ${pct(w.pctChange)})`);
  if (w.gate) {
    lines.push(`GATE: ${w.gate.triage.verdict} — ${w.gate.triage.reason}`);
    if (w.rcaReason === "deviation") lines.push(`NOTE: the gate found this move WITHIN the metric's normal range; the investigation describes what moved — no probe can establish a cause here.`);
  } else if (w.anomalyCheck) {
    lines.push(`PREMISE: observed ${w.anomalyCheck.observed} vs expected ${w.anomalyCheck.expected} (${pct(w.anomalyCheck.deviationPct)})`);
  }
  if (w.components?.length) lines.push(`RATIO SIDES: ${w.components.map((c) => `${c.role} ${c.displayName} ${pct(c.pctChange)}${c.driver ? " ← driver" : ""}`).join(" · ")}`);
  if (w.driverChecks?.length) {
    lines.push(`DRIVERS: ${w.driverChecks.map((d) => `${d.displayName} ${d.status === "unavailable" ? "unavailable" : `${pct(d.pctChange)}${d.anomalous === undefined ? "" : d.anomalous ? " ANOMALOUS vs own baseline" : " within range"}`}`).join(" · ")}`);
  }
  const material = w.scans.filter((s) => s.materiality >= 0.1).sort((a, z) => z.materiality - a.materiality).slice(0, 8);
  lines.push(`CONTRIBUTORS (top per dimension, share of the delta):`);
  for (const s of material) {
    lines.push(`  - ${s.dimension}: ${s.topContributors.slice(0, 3).map((c) => `${c.key} ${c.prior}→${c.current} (${c.shareOfDelta === null ? "—" : `${Math.round(c.shareOfDelta * 100)}%`}${c.vsOwnBaselinePct !== undefined ? `, ${pct(c.vsOwnBaselinePct)} vs own baseline` : ""})`).join(", ")}`);
  }
  const dead = w.scans.filter((s) => s.materiality < 0.1).map((s) => s.dimension);
  if (dead.length) lines.push(`NO SIGNAL: ${dead.join(", ")}`);
  lines.push(`HYPOTHESES:`);
  for (const h of w.hypotheses) lines.push(`  ${h.rank}. ${h.statement} → ${h.verification ? `${h.verification.verdict.toUpperCase()}${h.verification.contributionPct !== null ? ` (${h.verification.contributionPct}% of the delta)` : ""}` : "not tested"}`);
  if (state.steps.length) {
    lines.push(`PROBES ALREADY RUN:`);
    for (const st of state.steps) lines.push(`  - ${st.probe.id} → ${st.finding.verdict.toUpperCase()}: ${st.finding.detail}`);
  }
  lines.push(`BUDGET: ${RCA_STEER_CAPS.maxSteerCalls - state.steerCalls} steering call(s) left including this one · ${RCA_STEER_CAPS.maxProbeCalls - state.probeCalls} executor call(s) left for probes`);
  return lines.join("\n");
}

async function steerLlm<T>(fn: () => Promise<T>): Promise<T> {
  let last: unknown;
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      return await fn();
    } catch (err) {
      last = err;
      if (!isTransient(err) || attempt === 2) throw err;
      logger.info({ attempt: attempt + 1 }, "rca-graph: steering call transient failure — retrying");
      await new Promise((r) => setTimeout(r, 400 * 2 ** attempt));
    }
  }
  throw last;
}

/** Node: the steering call — one probe id from the allowlist, or stop. */
async function rcaSteer(state: RcaGraphStateT, config: LangGraphRunnableConfig): Promise<Update> {
  const emit = emitter(config);
  const w = work(state);
  const allowlist = buildAllowlist(w, state.question, state.probesRun);
  if (!allowlist.length) {
    emit("rca-steer", "no further legal probes — stopping");
    return { allowlist, pick: null, steerStop: "no-allowlist" };
  }
  emit("rca-steer", `choosing the next probe (${state.steerCalls + 1} of ${RCA_STEER_CAPS.maxSteerCalls}) from ${allowlist.length} legal options`);
  const prompt = `You are steering a root-cause investigation that a deterministic engine is running. Choose the SINGLE most informative next probe from the ALLOWLIST by its id, or "stop" when no remaining probe would change the conclusion. You cannot compute, estimate or state any number, and you cannot name a cause — the engine runs the probe and judges it with its own thresholds. Prefer probes that test the largest unexplained share of the move, that could refute the leading hypothesis, or that separate "this segment fell" from "this segment always swings". Do not spend budget re-confirming a hypothesis already SUPPORTED with a large share.

QUESTION: ${state.question}
${steerSummary(w, state)}

ALLOWLIST (pick exactly one id, or stop):
${allowlist.map((p) => `- ${p.id} [${p.kind}, ${p.cost} call${p.cost === 1 ? "" : "s"}]: ${p.description}`).join("\n")}`;
  try {
    // Lazy: the Gemini client asserts credentials at import time, and the
    // fixed pass (Actions, tests, the flag off) must never need them.
    const { ai, ThinkingLevel } = await import("@workspace/integrations-gemini-ai");
    const response = await steerLlm(() =>
      ai.models.generateContent({
        model: GEMINI_MODEL,
        contents: [{ role: "user", parts: [{ text: prompt }] }],
        config: { responseMimeType: "application/json", responseSchema: STEER_SCHEMA, thinkingConfig: { thinkingLevel: ThinkingLevel.LOW } },
      }),
    );
    const parsed = JSON.parse(response.text ?? "{}") as { action?: unknown; probeId?: unknown; reason?: unknown };
    const action = parsed.action === "probe" ? "probe" : "stop";
    const pick = {
      action: action as "probe" | "stop",
      ...(typeof parsed.probeId === "string" ? { probeId: parsed.probeId } : {}),
      reason: typeof parsed.reason === "string" && parsed.reason.trim() ? parsed.reason.trim() : "",
    };
    const usage = usageFromResponse("rca-steer", GEMINI_MODEL, response);
    emit("rca-steer", pick.action === "probe" ? `→ ${pick.probeId ?? "?"}: ${pick.reason}` : `stop: ${pick.reason || "no further probe worth running"}`);
    return {
      allowlist,
      pick,
      steerCalls: state.steerCalls + 1,
      ...(pick.action === "stop" ? { steerStop: "stop" } : {}),
      ...(usage ? { usage: [usage] } : {}),
    };
  } catch (err) {
    logger.warn({ err, metric: w.primaryMetric }, "rca-graph: steering call failed — stopping the loop");
    emit("rca-steer", "steering call failed — stopping");
    return { allowlist, pick: null, steerCalls: state.steerCalls + 1, steerStop: "llm-failed" };
  }
}

/** The verification rule, verbatim: a SIGNED share of the total delta — a cell moving against the total is refuted. */
const verdictFor = (pct: number | null): RcaStep["finding"]["verdict"] => (pct === null ? "inconclusive" : pct >= 25 ? "supported" : pct < 10 ? "refuted" : "inconclusive");

/** Node: validate the pick against the allowlist, run it, judge it in code, append the step. */
async function rcaProbe(state: RcaGraphStateT, config: LangGraphRunnableConfig): Promise<Update> {
  const emit = emitter(config);
  const w = work(state);
  const pick = state.pick;
  // A repeat is reported as such (the allowlist never offers one, so it
  // would otherwise read as off-list); anything else not on the list stops.
  if (pick?.probeId && state.probesRun.includes(pick.probeId)) {
    logger.info({ pick }, "rca-graph: steering repeated a probe — stopped");
    emit("rca-probe", `"${pick.probeId}" was already run — stopping`);
    return { steerStop: "repeat" };
  }
  const probe = pick?.probeId ? state.allowlist.find((p) => p.id === pick.probeId) : undefined;
  if (!pick || pick.action !== "probe" || !probe) {
    logger.info({ pick, allowlist: state.allowlist.map((p) => p.id) }, "rca-graph: steering pick outside the allowlist — stopped");
    emit("rca-probe", `pick "${pick?.probeId ?? "?"}" is not a legal probe — stopping`);
    return { steerStop: "off-list" };
  }
  if (state.probeCalls + probe.cost > RCA_STEER_CAPS.maxProbeCalls) {
    emit("rca-probe", `"${probe.id}" would exceed the probe budget — stopping`);
    return { steerStop: "budget-probe" };
  }
  emit("rca-probe", `${probe.kind}: ${probe.description}`);
  let step: RcaStep;
  try {
    step = await runProbe(w, probe, state.steps.length + 1, pick.reason);
  } catch (err) {
    // A failing probe never discards the fixed pass — the loop just stops.
    logger.warn({ err, probe: probe.id }, "rca-graph: probe failed — stopping the steering loop");
    emit("rca-probe", `"${probe.id}" failed — stopping`);
    return { steerStop: "probe-failed", probesRun: [...state.probesRun, probe.id] };
  }
  const scans = step.finding.contributorExpected !== undefined ? withBaseline(w.scans, probe, step) : w.scans;
  emit("rca-probe", `→ ${step.finding.verdict.toUpperCase()}: ${step.finding.detail}`);
  return {
    work: { ...w, scans },
    steps: [...state.steps, step],
    probesRun: [...state.probesRun, probe.id],
    probeCalls: state.probeCalls + step.calls,
  };
}

/** A baseline probe's expected lands on the scan's contributor too — the same field the fixed pass fills. */
function withBaseline(scans: DimensionScan[], probe: RcaProbe, step: RcaStep): DimensionScan[] {
  return scans.map((s) =>
    s.dimension !== probe.dimension
      ? s
      : {
          ...s,
          topContributors: s.topContributors.map((c) =>
            c.key !== probe.key ? c : { ...c, expected: step.finding.contributorExpected, vsOwnBaselinePct: step.finding.contributionPct ?? undefined },
          ),
        },
  );
}

async function runProbe(w: RcaWork, probe: RcaProbe, index: number, reason: string): Promise<RcaStep> {
  const table = SEMANTIC_LAYER.tables[w.primary.table]!;
  const baseCall = baseCallFor(w.primary);
  const sign = Math.sign(w.totalDelta);
  const base = { index, probe: { id: probe.id, kind: probe.kind, description: probe.description, ...(probe.target ? { target: probe.target } : {}) }, reason };
  const inconclusive = (calls: number, detail: string): RcaStep => ({ ...base, calls, finding: { verdict: "inconclusive", contributionPct: null, detail } });

  if (probe.kind === "drill") {
    const other = probe.target!;
    const [curR, priorR] = await executeMetricCalls([baseCall(w.cur, [probe.dimension, other]), baseCall(w.prior, [probe.dimension, other])]);
    const cells = (r: MetricResult | undefined): Map<string, number> => {
      const out = new Map<string, number>();
      if (r?.status !== "ok") return out;
      for (const row of r.series ?? []) {
        const v = row["value"];
        if (typeof v === "number" && String(row[probe.dimension]) === probe.key) out.set(String(row[other]), v);
      }
      return out;
    };
    const curBy = cells(curR);
    const priorBy = cells(priorR);
    if (!curBy.size && !priorBy.size) return inconclusive(2, `drill unavailable: ${curR?.reason ?? curR?.status ?? "no rows"}`);
    const parent = w.scans.find((s) => s.dimension === probe.dimension)?.topContributors.find((c) => c.key === probe.key);
    const parentDelta = parent ? parent.delta : null;
    const rows = [...new Set([...curBy.keys(), ...priorBy.keys()])]
      .map((k) => {
        const c = curBy.get(k) ?? 0;
        const p = priorBy.get(k) ?? 0;
        return {
          key: k,
          prior: p,
          current: c,
          delta: c - p,
          shareOfTotal: Math.abs(w.totalDelta) > 0 ? Number(((c - p) / w.totalDelta).toFixed(2)) : null,
          shareOfContributor: parentDelta && Math.abs(parentDelta) > 0 ? Number(((c - p) / parentDelta).toFixed(2)) : null,
        };
      })
      .sort((a, z) => Math.abs(z.delta) - Math.abs(a.delta))
      .slice(0, 5);
    const top = rows[0]!;
    const pct = top.shareOfTotal === null ? null : Math.round(top.shareOfTotal * 100);
    return {
      ...base,
      calls: 2,
      finding: {
        verdict: verdictFor(pct),
        contributionPct: pct,
        topKey: top.key,
        detail: `${probe.dimension}="${probe.key}" by ${other}: top cell ${other}="${top.key}" ${top.prior} → ${top.current} (delta ${top.delta}${pct !== null ? `, ${pct}% of the total delta` : ""}${top.shareOfContributor !== null ? `, ${Math.round(top.shareOfContributor * 100)}% of this contributor's move` : ""})`,
        rows,
      },
    };
  }

  if (probe.kind === "baseline") {
    const [expR] = await executeMetricCalls([{ ...baseCall(w.cur, [probe.dimension]), baselineWindow: w.n }]);
    if (expR?.status !== "ok" || !expR.series) return inconclusive(1, `baseline unavailable: ${expR?.reason ?? expR?.status ?? "no series"}`);
    const e = seriesMap(expR, probe.dimension).get(probe.key);
    const c = w.scans.find((s) => s.dimension === probe.dimension)?.topContributors.find((x) => x.key === probe.key);
    if (typeof e !== "number" || e === 0 || !c) return inconclusive(1, "no baseline for this contributor");
    const dev = ((c.current - e) / e) * 100;
    const floor = profileMetric(w.primary.table, w.primary.metric ?? "")?.floorPct ?? 4;
    const verdict: RcaStep["finding"]["verdict"] = Math.abs(dev) < floor ? "refuted" : Math.abs(dev) >= 2 * floor && Math.sign(dev) === sign ? "supported" : "inconclusive";
    return {
      ...base,
      calls: 1,
      finding: {
        verdict,
        contributionPct: Number(dev.toFixed(1)),
        contributorExpected: Number(e.toFixed(2)),
        detail: `${probe.dimension}="${probe.key}": ${c.current} vs its own weekday-matched expected ${Number(e.toFixed(2))} (${dev > 0 ? "+" : ""}${dev.toFixed(1)}%; noise floor ±${floor}%${verdict === "supported" ? " — a real move against its own baseline" : verdict === "refuted" ? " — within its normal swing" : ""})`,
      },
    };
  }

  // driver
  const [dTable, dMetric] = (probe.target ?? "").split(".") as [string, string];
  const edge = (table.metrics.find((m) => m.name === w.primary.metric)?.drivers ?? []).find((e) => e.table === dTable && e.metric === dMetric) as DriverEdge | undefined;
  const dt = SEMANTIC_LAYER.tables[dTable];
  if (!edge || !dt) return inconclusive(0, "driver not declared");
  // The probe's own filter, plus the primary's filters for a same-table
  // driver (as checkDrivers carries them) — never duplicated when the probe's
  // dimension IS one of the primary's filters.
  const extra = probe.dimension ? [{ column: probe.dimension, op: "eq" as const, value: probe.key }] : [];
  const carry = dTable === w.primary.table ? (w.primary.filters ?? []).filter((f) => !(f.op === "eq" && f.column === probe.dimension)) : [];
  const dCall = (dateRange: MetricDateRange): MetricCall => ({ table: dTable, metric: dMetric, filters: [...carry, ...extra], dateRange });
  const calls: MetricCall[] = [dCall(w.cur), dCall(w.prior)];
  if (dt.dateColumn) calls.push({ ...dCall(w.cur), baselineWindow: w.n });
  const [curR, priorR, expR] = await executeMetricCalls(calls);
  const cv = num(curR!);
  const pv = num(priorR!);
  const ev = expR ? num(expR) : null;
  if (cv === null) return inconclusive(calls.length, `driver unavailable: ${curR?.reason ?? curR?.status ?? "no value"}`);
  const ref = ev !== null && ev !== 0 ? ev : pv !== null && pv !== 0 ? pv : null;
  if (ref === null) return inconclusive(calls.length, `driver ${dMetric}: ${pv ?? "—"} → ${cv} — no baseline to judge against`);
  const dev = ((cv - ref) / ref) * 100;
  const floor = profileMetric(dTable, dMetric)?.floorPct ?? 4;
  const consistent = edge.direction === "same" ? Math.sign(dev) === sign : Math.sign(dev) === -sign;
  const verdict: RcaStep["finding"]["verdict"] = Math.abs(dev) < floor ? "refuted" : Math.abs(dev) >= 2 * floor && consistent ? "supported" : "inconclusive";
  return {
    ...base,
    calls: calls.length,
    finding: {
      verdict,
      contributionPct: Number(dev.toFixed(1)),
      detail: `${dMetric}${probe.dimension ? ` inside ${probe.dimension}="${probe.key}"` : ""}: ${pv ?? "—"} → ${cv}, ${dev > 0 ? "+" : ""}${dev.toFixed(1)}% vs ${ev !== null && ev !== 0 ? "its own weekday-matched expected" : "the prior window"} ${ref} (${edge.direction}-direction driver; noise floor ±${floor}%${verdict === "supported" ? " — consistent with the move" : verdict === "refuted" ? " — within its normal range, ruled out" : " — not conclusive"})`,
    },
  };
}

// ── Routes (budgets live here) ───────────────────────────────────────────────

function routeStart(state: RcaGraphStateT): "headline" | typeof END {
  return state.targets.length ? "headline" : END;
}

function routeHeadline(state: RcaGraphStateT): "eventEffects" | "collect" {
  const w = state.work;
  return !w || w.failed || !w.premiseHolds ? "collect" : "eventEffects";
}

const failedOr =
  <T extends string>(next: (state: RcaGraphStateT) => T) =>
  (state: RcaGraphStateT): T | "collect" =>
    !state.work || state.work.failed ? "collect" : next(state);

const routeEventEffects = failedOr(() => "locate" as const);
const routeLocate = failedOr(() => "decompose" as const);
const routeDecompose = failedOr(() => "drivers" as const);
const routeDrivers = failedOr(() => "discover" as const);
const routeDiscover = failedOr((s) => (s.work!.toScan.length && s.work!.scanIndex < RCA_BUDGETS.maxDimensionScans ? "scan" : afterScans(s)));
const routeScan = failedOr((s) => (s.work!.scanIndex < Math.min(s.work!.toScan.length, RCA_BUDGETS.maxDimensionScans) ? "scan" : afterScans(s)));
const afterScans = (s: RcaGraphStateT): "drill" | "hypothesize" => (drillPairsOf(s.work!.scans).length ? "drill" : "hypothesize");
const routeDrill = failedOr((s) => (s.work!.drillIndex < Math.min(drillPairsOf(s.work!.scans).length, RCA_BUDGETS.maxSegmentDrillPairs) ? "drill" : "hypothesize"));
const routeHypothesize = failedOr(() => "enrich" as const);
const routeEnrich = failedOr((s) => (s.work!.hypotheses.length && s.work!.verifyIndex < RCA_BUDGETS.maxVerificationTests ? "verify" : afterFixedPass(s)));
const routeVerify = failedOr((s) => (s.work!.verifyIndex < Math.min(s.work!.hypotheses.length, RCA_BUDGETS.maxVerificationTests) ? "verify" : afterFixedPass(s)));

/** Steering runs on the PRIMARY only, when the flag is on and both caps have room. */
function afterFixedPass(s: RcaGraphStateT): "rcaSteer" | "collect" {
  if (!s.steer || s.targetIndex !== 0) return "collect";
  return s.steerCalls < RCA_STEER_CAPS.maxSteerCalls && s.probeCalls < RCA_STEER_CAPS.maxProbeCalls ? "rcaSteer" : "collect";
}
function routeSteer(s: RcaGraphStateT): "rcaProbe" | "collect" {
  return !s.steerStop && s.pick?.action === "probe" ? "rcaProbe" : "collect";
}
function routeProbe(s: RcaGraphStateT): "rcaSteer" | "collect" {
  if (s.steerStop || !s.work || s.work.failed) return "collect";
  return afterFixedPass(s);
}
function routeCollect(s: RcaGraphStateT): "headline" | "conclude" {
  return s.targetIndex < s.targets.length ? "headline" : "conclude";
}

// ── Graph ─────────────────────────────────────────────────────────────────────

export function buildRcaGraph() {
  return new StateGraph(RcaGraphState)
    .addNode("start", start)
    .addNode("headline", guarded(headline))
    .addNode("eventEffects", guarded(eventEffects))
    .addNode("locate", guarded(locate))
    .addNode("decompose", guarded(decompose))
    .addNode("drivers", guarded(drivers))
    .addNode("discover", guarded(discover))
    .addNode("scan", guarded(scan))
    .addNode("drill", guarded(drill))
    .addNode("hypothesize", guarded(hypothesize))
    .addNode("enrich", guarded(enrich))
    .addNode("verify", guarded(verify))
    .addNode("rcaSteer", rcaSteer)
    .addNode("rcaProbe", rcaProbe)
    .addNode("collect", collect)
    .addNode("conclude", conclude)
    .addEdge(START, "start")
    .addConditionalEdges("start", routeStart, ["headline", END])
    .addConditionalEdges("headline", routeHeadline, ["eventEffects", "collect"])
    .addConditionalEdges("eventEffects", routeEventEffects, ["locate", "collect"])
    .addConditionalEdges("locate", routeLocate, ["decompose", "collect"])
    .addConditionalEdges("decompose", routeDecompose, ["drivers", "collect"])
    .addConditionalEdges("drivers", routeDrivers, ["discover", "collect"])
    .addConditionalEdges("discover", routeDiscover, ["scan", "drill", "hypothesize", "collect"])
    .addConditionalEdges("scan", routeScan, ["scan", "drill", "hypothesize", "collect"])
    .addConditionalEdges("drill", routeDrill, ["drill", "hypothesize", "collect"])
    .addConditionalEdges("hypothesize", routeHypothesize, ["enrich", "collect"])
    .addConditionalEdges("enrich", routeEnrich, ["verify", "rcaSteer", "collect"])
    .addConditionalEdges("verify", routeVerify, ["verify", "rcaSteer", "collect"])
    .addConditionalEdges("rcaSteer", routeSteer, ["rcaProbe", "collect"])
    .addConditionalEdges("rcaProbe", routeProbe, ["rcaSteer", "collect"])
    .addConditionalEdges("collect", routeCollect, ["headline", "conclude"])
    .addEdge("conclude", END);
}

type CompiledRca = ReturnType<ReturnType<typeof buildRcaGraph>["compile"]>;
let compiled: CompiledRca | null = null;

/** The one compiled subgraph. Never checkpointed on its own: it is deterministic
 * executor work, and the parent's resume granularity (the rca node) is what we had. */
export function getRcaGraph(): CompiledRca {
  compiled ??= buildRcaGraph().compile({ checkpointer: false });
  return compiled;
}

/** Test hook. */
export function resetRcaGraphForTests(): void {
  compiled = null;
}

/**
 * Invoke the compiled subgraph. Pass the calling node's `config` so stage
 * events stream through the parent's custom stream; a standalone caller
 * passes `{ writer }` to receive them. The recursion limit is raised for this
 * invocation only.
 */
export async function invokeRcaGraph(
  input: RcaGraphInput,
  config: LangGraphRunnableConfig = {},
): Promise<{ investigation: Investigation | null; usage: LlmUsage[] }> {
  const out = await getRcaGraph().invoke(
    { question: input.question, plan: input.plan, gate: input.gate ?? null, steer: input.steer ?? false },
    { ...config, recursionLimit: RCA_RECURSION_LIMIT },
  );
  return { investigation: out.investigation ?? null, usage: out.usage ?? [] };
}
