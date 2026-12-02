/**
 * One flagged item → one RCA investigation, timed and rendered.
 *
 * §13 item 2 / §16 item 2: "as simple as one more call in the existing
 * pipeline". The engine's real entry point is `runRcaInvestigation(question,
 * plan, onEvent)` — it takes a PlannerResult, so this builds the minimal one
 * (a single MetricCall, no LLM planner) and lets the engine do exactly what it
 * does for Ask Munim: premise check, driver checks, dimension scan,
 * verification, pattern memory. Same RCA_BUDGETS, nothing forked.
 *
 * §19.3: when the primary metric declares the stock-out driver and the move
 * is real, ONE more executor call fetches the store's stock-out lost-sales
 * estimate (registry metric `stockout_lost_sales`, the same path Ask would
 * take) so the stock-out check gets a physically-grounded number instead of
 * a rate's window-over-window move. §19.2: the metric's declared unmeasured
 * factors ride along so the renderer can state them.
 */
import { executeMetricCalls } from "../ask/metric-tool.js";
import { runRcaInvestigation, type Investigation } from "../ask/rca-engine.js";
import { getRcaPriors } from "../ask/rca-patterns.js";
import { evaluateGate, type GateOutcome, type GateVerdict } from "../ask/anomaly-gate.js";
import { ASK_GATE_V2, ASK_GATE_RCA_POLICY, ASK_RCA_STEER_ACTIONS } from "../ask/config.js";
import type { MetricCall } from "../ask/metric-tool.js";
import type { PlannerResult } from "../ask/planner.js";
import { SEMANTIC_LAYER, type MetricDef } from "../ask/semantic-layer/schema.js";
import { logger } from "../../lib/logger.js";
import { STOCKOUT_DRIVER } from "./classify-checks.js";
import { gapOf, lostSalesCall, lostSalesFromSeries } from "./lost-sales.js";
import { renderInsight } from "./render-insight.js";
import { brandHasPhysicalStores } from "./capability-filter.js";
import type { InvestigationTarget, RenderedInsight, StockoutLostSales } from "./types.js";

export interface InvestigationRun {
  investigation: Investigation | null;
  rendered: RenderedInsight | null;
  /** Wall-clock for the engine call alone. */
  ms: number;
  /** Wall-clock for the §19.3 estimate call, when it ran. */
  lostSalesMs: number | null;
  question: string;
  /** Anomaly gate v2 (ASK_GATE_V2=on): the rules-triaged outcome the engine
   * started from — its verdict is the severity signal the ranking can read.
   * Absent with the flag off or when the gate could not evaluate the metric. */
  gate?: GateOutcome;
}

/** The gate verdict as a ranking signal for the background pass (0 = nothing, 3 = severe). */
export function gateSeverityRank(verdict: GateVerdict | undefined): number {
  switch (verdict) {
    case "severe":
      return 3;
    case "anomaly":
      return 2;
    case "localized":
      return 1;
    default:
      return 0;
  }
}

/**
 * Gate a candidate before investigating it (ASK_GATE_V2=on): the same
 * module Ask uses, minus the two LLM calls — the rules triage decides, and
 * declared slices plus pattern-memory priors stand in for the LLM's picks.
 * Null with the flag off or when the gate cannot evaluate the metric, in
 * which case the engine runs its own v1 premise check as before.
 */
export async function gateCandidate(t: InvestigationTarget, question: string, call: MetricCall): Promise<GateOutcome | null> {
  if (!ASK_GATE_V2) return null;
  let priors: string[] = [];
  try {
    priors = (await getRcaPriors(`${t.table}.${t.metric}`)).material;
  } catch {
    priors = [];
  }
  try {
    return await evaluateGate({ question, primary: call, priors, policy: ASK_GATE_RCA_POLICY });
  } catch (err) {
    logger.warn({ err, target: t }, "actions: anomaly gate threw — investigating without it");
    return null;
  }
}

export function metricDef(t: InvestigationTarget): MetricDef | undefined {
  return SEMANTIC_LAYER.tables[t.table]?.metrics.find((m) => m.name === t.metric);
}

export function metricMeta(t: InvestigationTarget): { displayName: string; unit: string | undefined } {
  const def = metricDef(t);
  return { displayName: def?.displayName ?? `${t.table}.${t.metric}`, unit: def?.unit };
}

export function planFor(t: InvestigationTarget): { question: string; plan: PlannerResult } {
  const { displayName } = metricMeta(t);
  const call: MetricCall = {
    table: t.table,
    metric: t.metric,
    filters: t.filters,
    dateRange: { lastNDays: t.windowDays },
  };
  return {
    question: `Why did ${displayName} for ${t.entityLabel} move over the last ${t.windowDays} days?`,
    plan: {
      intent: "rca",
      tables: [t.table],
      metrics: [{ table: t.table, metricName: t.metric }],
      metricCalls: [call],
      invalidRefs: [],
      closestMetrics: [],
      subQuestions: [],
      matchedRegistryId: null,
      matchReason: "actions-across-boards: built from the flagged item, no planner",
      // No planner call, so no answer contract — the mechanism stays inert
      // and this path answers exactly as it did before (planner.ts).
      contract: [],
    },
  };
}

/** True when the primary metric's tree declares the stock-out driver — the only case the estimate means anything. */
export function declaresStockoutDriver(def: MetricDef | undefined): boolean {
  return Boolean(def?.drivers?.some((e) => `${e.table}.${e.metric}` === STOCKOUT_DRIVER));
}

/** One executor call; a failure degrades to "no estimate", logged, never an error. */
export async function fetchStockoutLostSales(t: InvestigationTarget, inv: Investigation): Promise<StockoutLostSales | null> {
  const call = lostSalesCall(t);
  if (!call) return null;
  try {
    const [r] = await executeMetricCalls([call]);
    if (!r || r.status !== "ok") {
      logger.info({ target: t, status: r?.status, reason: r?.reason }, "actions: stock-out lost-sales estimate unavailable");
      return null;
    }
    return lostSalesFromSeries(r.series, gapOf(inv), t.windowDays);
  } catch (err) {
    logger.warn({ err, target: t }, "actions: stock-out lost-sales estimate threw");
    return null;
  }
}

export async function investigateTarget(t: InvestigationTarget, onEvent?: (stage: string, detail?: string) => void): Promise<InvestigationRun> {
  const { question, plan } = planFor(t);
  const started = performance.now();
  const gate = await gateCandidate(t, question, plan.metricCalls[0]!);
  if (gate) onEvent?.("actions-gate", `${t.entityLabel}: ${gate.triage.verdict} → ${gate.route.route} (${gate.route.reason})`);
  let investigation: Investigation | null = null;
  try {
    // Steering (B5) stays OFF in the background loop unless ASK_RCA_STEER_ACTIONS=on — no LLM here by default.
    investigation = await runRcaInvestigation(question, plan, onEvent, { gate, steer: ASK_RCA_STEER_ACTIONS });
  } catch (err) {
    logger.warn({ err, target: t }, "actions: investigation threw");
  }
  const ms = performance.now() - started;
  if (!investigation) return { investigation, rendered: null, ms, lostSalesMs: null, question, ...(gate ? { gate } : {}) };

  const def = metricDef(t);
  let lostSales: StockoutLostSales | null = null;
  let lostSalesMs: number | null = null;
  if (investigation.outcome !== "not-an-anomaly" && declaresStockoutDriver(def)) {
    onEvent?.("actions-lost-sales", `${t.entityLabel}: stock-out lost-sales estimate`);
    const t0 = performance.now();
    lostSales = await fetchStockoutLostSales(t, investigation);
    lostSalesMs = performance.now() - t0;
  }
  const rendered = renderInsight(investigation, {
    entityLabel: t.entityLabel,
    unit: def?.unit,
    def,
    windowDays: t.windowDays,
    unmeasured: def?.unmeasured ?? [],
    lostSales,
    noStores: !brandHasPhysicalStores(),
  });
  return { investigation, rendered, ms, lostSalesMs, question, ...(gate ? { gate } : {}) };
}
