/**
 * Ask Munim — one call-trace shape shared by both engines.
 *
 * The AGENT engine (agent-engine.ts) has always recorded one entry per tool
 * call it made in the bounded loop — what it called, how long it took,
 * whether it succeeded, and (when it didn't) why. The WORKFLOW engine
 * (graph.ts) makes the same KIND of calls — executeMetricCalls per plan
 * attempt, runRcaInvestigation for a causal question — but until 15-Sep only
 * `timing.stages` (a stage-name → ms total) reached the answer, so a workflow
 * failure had no "why" for the eval readout (compare-engines.mjs) to print.
 *
 * This is the neutral home for the entry shape so graph.ts's `executeMetrics`
 * and `rca` nodes can populate it the same way agent-engine.ts's tool loop
 * always has. `AgentTraceEntry` (agent-engine.ts) is now an alias of this —
 * nothing that imports it needs to change.
 */
import type { Investigation } from "./rca-engine.js";
import type { GateOutcome } from "./anomaly-gate.js";

/**
 * run_investigation's note: the outcome, plus the anomaly-gate verdict when
 * one is on state (gate v2: triage verdict → route) — otherwise the
 * investigation's own step-0 premise check, when it ran. Cheap: all of it is
 * already on the investigation or the state. Shared by the workflow's rca node
 * (graph.ts) and the agent loop's run_investigation tool (agent-engine.ts), so
 * both engines' trace rows read the same.
 */
export function investigationNoteOf(investigation: Investigation | null, gate?: GateOutcome | null): string {
  const gateNote = gate
    ? ` — anomaly gate v2: verdict ${gate.triage.verdict} (${gate.triage.by}) → ${gate.route.route} (${gate.route.reason})`
    : "";
  if (!investigation) return `no scannable primary metric for this plan; the review gate's generic deep-dive is the fallback${gateNote}`;
  if (gateNote) return `outcome: ${investigation.outcome}${gateNote}`;
  const a = investigation.anomalyCheck;
  const step0 = a
    ? ` — anomaly gate (step 0): ${a.isAnomalous ? "anomalous" : "within normal range"} (observed ${a.observed} vs expected ${a.expected}, ${a.deviationPct}% deviation)`
    : "";
  return `outcome: ${investigation.outcome}${step0}`;
}

export interface CallTraceEntry {
  /**
   * Which attempt/turn this call belongs to. The agent loop uses the tool-call
   * index within its bounded loop; the workflow uses the plan-attempt number
   * (0 the first plan, 1 the bounded replan) — every call made under one plan
   * attempt shares that attempt's step number, since the workflow does not
   * turn-by-turn like the agent does.
   */
  step: number;
  tool: string;
  /** A one-line rendering of the arguments, for the ledger and the eval. */
  args: string;
  /**
   * Wall time for this call, milliseconds. The agent loop times each tool
   * call individually; the workflow's executor runs a plan attempt's calls in
   * one batch with no per-call timing exposed, so its entries carry the
   * batch's total time split evenly across the calls in that attempt — see
   * the comment at the call site in graph.ts.
   */
  ms: number;
  ok: boolean;
  /**
   * Evidence id when the call landed in the evidence ledger the answer prompt
   * reads from — `eN` for the agent loop (agent-engine.ts's own ledger
   * order), `dN` for the workflow (the `[dN]` tags metric-tool.ts's
   * gatheredDataBlock prints, matching the call's index in `AskGraphState`'s
   * `gathered`). Assigned to every call regardless of status — an error or
   * NOT_COMPUTABLE row still gets a `[dN]` tag in the gathered block.
   */
  evidence?: string;
  /** The tool's error or reason text when the call did not succeed — the eval reads why a step failed. */
  note?: string;
  /** Which engine produced this entry — set when a reader needs to tell them apart in a mixed listing. */
  engine?: "graph" | "agent" | "composer";
}
