/**
 * Ask Munim — the LangGraph engine, the sole Ask Munim orchestrator.
 *
 * .agents/specs/ask-langgraph-migration.md. A StateGraph whose nodes are thin
 * wrappers around the step functions in pipeline-steps.ts — LangGraph is used
 * for ORCHESTRATION ONLY (state, edges, per-node retries, custom-event
 * streaming, checkpoints). The raw Gemini calls, semantic layer, metric
 * executor, validator and RCA math are untouched inside the nodes; there are
 * no LangChain model wrappers and no LangSmith.
 *
 * START → loadContext → planQuestion → executeMetrics, then:
 *   - a PLAN-level execution error (bad filter value, unknown dimension) routes
 *     back to planQuestion once (the bounded plan-retry loop, 24-Aug) before
 *     falling through below;
 *   - causal questions go executeMetrics → rca → answer;
 *   - with ASK_GATE_V2=on (14-Sep, .agents/specs/anomaly-gate-v2.md) a causal
 *     question goes executeMetrics → anomalyGate (metric profile, LLM-ranked
 *     slice dimensions, the multi-level evidence table from the data
 *     service) → anomalyTriage (LLM verdict, then the ASK_GATE_RCA_POLICY
 *     route) → answer (the premise does not hold) or rca (starting at the
 *     flagged slices) → answer; an investigation on record skips the gate;
 *   - everything else goes executeMetrics → answer.
 * answer → validate, then:
 *   - validator findings, or a causal question wanting more depth → deepDive
 *     (routes back to answer) or straight back to answer — one bounded
 *     revision (passes ≤ 2);
 *   - otherwise, unless ASK_DESIGN_REVIEW=off, when the answer is a board/pulse
 *     card, a causal answer, or a period/entity comparison → designReview,
 *     which routes back to answer for at most one rewrite, then finalize;
 *   - otherwise → finalize → END.
 *
 * The REVIEW-GATE loop is bounded: same prompts, one revision pass at most
 * (passes ≤ 2), deterministic fallbacks, one of 11 stage names per node. The
 * PLAN-RETRY loop (24-Aug): when metric execution fails for a plan-level
 * reason (bad filter value, unknown dimension — never a genuine
 * NOT_COMPUTABLE gap or an infra failure, see metric-tool.ts's
 * MetricResult.errorKind), the graph engine routes back to planQuestion once
 * with the failure fed back as context and self-corrects. This is exactly
 * the kind of dynamic, node-level control flow that was the original
 * argument for the LangGraph migration — retries are per node (a transient
 * answer failure no longer re-runs the planner), and state is one typed
 * object instead of ~20 locals.
 *
 * THE AGENT ENGINE (14-Sep, `x-ask-engine: agent`, agent-engine.ts): the
 * same graph with a second front half. loadContext routes to `agent` instead
 * of planQuestion; `agent` is a Command-routed node — the MODEL names the
 * next node from three declared ends: agentTools (run the calls it asked
 * for), agent (a one-time nudge), or answer (it called finish, or hit the
 * budget). Its evidence lands in `gathered` and its investigation in
 * `investigation`, so answer → validate → designReview → finalize are shared
 * byte-for-byte. The workflow is the control in every comparison.
 *
 * THE ROUTER (15-Sep, ASK_ROUTER=on, router.ts; default off = none of this is
 * in the graph): START fans out to loadContext AND `router` (one flash-lite
 * label call); both join at `dispatch`. The label changes what happens only
 * with a second, code key:
 *   - edit_previous + editGuard (the previous answer's calls cover the whole
 *     message) → dispatch sets the plan to those calls and goes straight to
 *     executeMetrics (no planner). The escape hatch: the answer's
 *     needsNewData self-report (answer -.-> overturnSkip) or the validator's
 *     data-missing findings (validate -.-> overturnSkip) send it back to
 *     planQuestion ONCE, the reason as retry context;
 *   - needs_new_data + the executor rejecting the FIRST plan → routeExecute
 *     sends the run to `agent` (entry "router") without the replan;
 *   - why / comparison are OR-ed into the causal / comparison decisions.
 *
 * AGENT VERIFY (15-Sep, ASK_AGENT_VERIFY=on; off = none of this fires, the
 * agentReentry node is in the graph but never routed to): on any turn the
 * agent loop answered, (1) the finish guard checks finish's coverage against
 * the contract and the ledger in code — the first failure goes back to the
 * model, a second is accepted with the failing items not established; (2)
 * validate -.-> agentReentry --> agent: a first-pass data-missing finding (the
 * router's classification) re-opens the loop ONCE with the findings and at
 * most 3 more turns, instead of a rewrite.
 *
 * (A hand-rolled "legacy" orchestrator lived in ask-service.ts through the
 * migration as the rollback path, with an ASK_ENGINE env switch selecting
 * between it and this graph; both ran the same pipeline-steps.ts functions.
 * Removed once the graph engine was the only one in use — see git history
 * for the pre-removal comparison.)
 */

import { randomUUID } from "node:crypto";
import {
  StateSchema,
  ReducedValue,
  UntrackedValue,
  StateGraph,
  Command,
  START,
  END,
  type LangGraphRunnableConfig,
  type RetryPolicy,
} from "@langchain/langgraph";
import { z } from "zod-v4";
import { uploadTablesBlock, type UploadTable } from "./upload-tables.js";
import {
  agentTurn,
  seededTileOf,
  planFromLedger,
  recoveryPreamble,
  pushbackPreamble,
  gapsPreamble,
  unavailablePreamble,
  contractGrounding,
  markSupportingEvidence,
  runToolCalls,
  checkFinishCoverage,
  finishRejectionReply,
  answerFinish,
  reentryMessage,
  REENTRY_FINISH_REPLY,
  AGENT_REENTRY_TURNS,
  AGENT_REENTRY_TOOL_CALLS,
  type AgentContract,
  type AgentStop,
  type Content,
  type FunctionCall,
  rejectionSummary,
  type FinishCheck,
  type PremiseCheck,
} from "./agent-engine.js";
import { latestDataDay } from "./named-day.js";
import type { AgentProposal } from "./propose-card.js";
import {
  decideWorkflowProposal,
  isPureCommand,
  proposalOrigin,
  reuseSource,
  workflowDraftPulse,
  workflowProposeCard,
  type WorkflowProposalTurn,
} from "./workflow-proposals.js";
import { investigationNoteOf, type CallTraceEntry } from "./call-trace.js";
import { boardDepsForUser } from "./card-proposals.js";
import { logger } from "../../lib/logger.js";
import { executeMetricCalls, executedDatasets, findBreakdown, gatheredDataBlock, MAX_CALLS_VALUE_DISCOVERY, type MetricCall, type MetricResult } from "./metric-tool.js";
import { planQuestion, tileEditPlan, type PlannerResult } from "./planner.js";
import { isCausalTurn, isComparisonTurn, routerIntent, routerQuestionType, type QuestionType, type RoutingIntent } from "./question-type.js";
import { investigationDigest, selectRcaTargets, type Investigation } from "./rca-engine.js";
import { invokeRcaGraph } from "./rca-graph.js";
import { getRcaPriors } from "./rca-patterns.js";
import {
  evaluateGate,
  withTriage,
  needsLlmTriage,
  candidateSliceDimensions,
  profileMetric,
  alwaysInvestigate,
  gateBlock,
  metricDescriptions,
  checkLocalizedAnswer,
  localizedRevisionBlock,
  localizedContractLine,
  evidenceAnswer,
  isNonAnswer,
  type GateOutcome,
  type GateTriage,
  type GateVerdict,
  type SliceCandidate,
  type MetricProfile,
} from "./anomaly-gate.js";
import { summarizeUsage, usageFromResponse, withContextSizes, type LlmUsage } from "./llm-usage.js";
import { ai, ThinkingLevel } from "@workspace/integrations-gemini-ai";
import {
  ASK_DESIGN_REVIEW,
  DESIGN_REVIEW_MODEL,
  ASK_GATE_V2,
  ASK_GATE_RCA_POLICY,
  ASK_RCA_STEER,
  ASK_AGENT_RECOVERY,
  ASK_AGENT_RECOVERY_AFTER,
  ASK_AGENT_ON_PUSHBACK,
  ASK_AGENT_ON_GAPS,
  ASK_AGENT_ON_UNAVAILABLE,
  ASK_WORKFLOW_PROPOSALS,
  ASK_WORKFLOW_PROFILE_TABLE,
  ASK_WORKFLOW_PROFILE_TABLE_MAX_TABLES,
  ASK_WORKFLOW_PROFILE_TABLE_TIMEOUT_MS,
  ASK_VALUE_DISCOVERY,
  ASK_VALUE_DISCOVERY_MAX_LOOKUPS,
  ASK_VALUE_DISCOVERY_TIMEOUT_MS,
  ASK_AGENT_VERIFY,
  ASK_ROUTER,
  ASK_ROUTER_WHY_AGENT,
  ASK_REQUEST_DEADLINE_MS,
  ASK_QUESTION_BUDGET_CENTS,
  ASK_PATIENT_RETRY_MS,
  ASK_ROLES,
  ASK_ANSWER_TABLE,
  ASK_ANSWER_LAYOUT,
  ASK_SCORECARD,
  ASK_DATA_INCIDENT_NOTE,
  GEMINI_MODEL,
  NODE_GEN_CONFIG,
} from "./config.js";
import { dataIncidentNote } from "./data-incident-note.js";
import { ASK_CANCELLED, AskAbortedError, throwIfAskAborted, withAskAbort } from "./ask-abort.js";
import { withRequestDeadline, markProgress, hasBudgetForRetry, idleMs, markDeadlineExceeded, deadlineWasExceeded, reportAskProgress, requestClock, type ObservedUsage } from "./request-deadline.js";
import { modelsTriedBy } from "@workspace/integrations-gemini-ai/errors";
import { detectSemanticGap, pickCandidateTables, profileForRetry, retryContextFor } from "./workflow-profile-table.js";
import { applyValueDiscovery, buildAmbiguousSkuDisclosure, redactCandidateIds, redactCandidateIdsDeep } from "./workflow-value-discovery.js";
import { undeclaredTableNames } from "./undeclared-tables.js";
import { SEMANTIC_LAYER } from "./semantic-layer/schema.js";
import {
  classifyRoute,
  editGuard,
  planFromPrevious,
  editAnswerBlock,
  answerOverturnReason,
  validatorOverturnReason,
  dataMissingFindings,
  handoffGapFindings,
  type PreviousAnswer,
  type RouteDecision,
  type SkipOverturn,
} from "./router.js";
import { checkNodeBudget } from "./node-budget.js";
import { stateUnacknowledgedUnavailable } from "./answer-validator.js";
import { buildBoardCardSpec, type BoardCardVerdict } from "./board-card-contract.js";
import { cardRulesForPrompt, dropSatisfiedBaselineFindings } from "./card-rules.js";
import {
  loadContextStep,
  buildContents,
  writeAnswerStep,
  reviewStep,
  stripResidualFabrications,
  wantsDepthFor,
  buildRevisionBlock,
  buildDesignRevisionBlock,
  deepDiveStep,
  applyVizFallbacks,
  finalizeStep,
  stripUnbackedProposalClaims,
  failedResult,
  isTransient,
  type GeminiContents,
  type Emit,
} from "./pipeline-steps.js";
import type { AnswerContractCoverage, AskOptions, AskResult } from "./ask-service.js";
import { WriteBehindSaver } from "./checkpoint-write-behind.js";
import { customFormulaDisclosure, stripFormulaBoilerplate } from "./derived-query.js";
import { runComposer } from "./composer.js";
import { composerModelFor, type RolesReading } from "./router-roles.js";
import { composeFirstDeterministic, determinismOn, plannerShape, servedModelOf } from "./ask-determinism.js";
import { applySpecEdit, previousComposedCall } from "./spec-edit.js";
import { rolesPlannerBlock, rolesPlannerRecord } from "./planner-roles.js";
import { checkPreviousData, followUpBlock, type FollowUpKind } from "./follow-up.js";
import { alignDriverPopulation } from "./driver-population.js";
import {
  breakdownFindings,
  asksAboutNormality,
  contractWithoutFigures,
  countedAsLine,
  droppedRowFindings,
  inventedThresholdFindings,
  lowVolumeLeadFindings,
  materialConventionLine,
  readingOrder,
  shapeDraftAnswer,
  shapeFinalAnswer,
  superlativeFindings,
} from "./answer-conventions.js";
import { additiveResult, answerTableFactLines, answerTableFor, askedOrder, labelFindings, shapeDraftWithTable, shapeFinalWithTable, winnerFindings, type AnswerTable, type AnswerTableReading } from "./answer-table.js";
import { currentFreshness } from "../../lib/freshness.js";
import { seriesTotalRepair, statedShiftRepair, windowLine, windowRuleCall, windowShift } from "./window-line.js";
import { CODE_LINE_RE, applyOwnerLabels, gokwikReturnsLine, plainGateVerdict, returnsCauseRepair, stripEngineNotes } from "./owner-text.js";
import { derivedFigureFindings, repairDerivedFigures } from "./derived-figures.js";
import { fallbackAnswer, withBreakdownFallback } from "./breakdown-fallback.js";
import { withPeakWindow } from "./peak-window.js";
import { baselineLines, offsetsLine, withBaseline } from "./comparison-side.js";
import { readingLines, yearRuleLines } from "./reading-lines.js";
import { anomalyEvidenceLine, anomalyLabelRepair, checksOf } from "./anomaly-label.js";
import { keepTracedDraft, keepTracedPrior, recheckShipped } from "./shipped-recheck.js";
import { groundedFollowUps, phantomTableRepair, stripUngroundedAdvice, textGuard } from "./answer-guard.js";
import { executedDimensionValues } from "./dimension-values.js";
import { groundedClose, hasActionSentence, withClose } from "./capability-honesty.js";
import { settlingLine } from "./settling-line.js";
import { getCapabilities } from "../../lib/capabilities.js";
import { ASK_ISSUE_CHECK } from "./issue-check-config.js";
import { alreadyReadBoard, mergeBoardReads, readBoards, withBoardReads } from "./board-index.js";
import { buildScorecard, isOverviewQuestion } from "./scorecard.js";
import { labelColumnFirst, layoutAnswer, rankedLabels, shapePyramid, type PyramidHeadline } from "./answer-layout.js";
import { citedDraftCalls } from "./draft-metric-offer.js";
import { withoutDefaultComparison } from "./default-comparison.js";
import { runIssueCheck, turnSkipReason } from "./issue-check.js";
import { ASK_RULEBOOK, correctionBudgetCents, legacyPatchesOn } from "./rulebook-config.js";
import { askedActionClose, closeEvidence, evidenceCloseOn } from "./close-context.js";
import { askedFigureFindings, stateAskedFigures } from "./asked-figure.js";
import { newCallsOnly, requiredCompanions, runRulebook, type CodeLineRebuilder, type RulebookRecord } from "./rulebook.js";


// ── State ─────────────────────────────────────────────────────────────────────

/** The serializable part of AskOptions — everything except the progress callback and thread id. */
export type GraphOptions = Omit<AskOptions, "onEvent" | "threadId">;

const append = <T>(current: T[], next: T[]): T[] => [...current, ...next];

/**
 * Same-call results supersede each other instead of piling up. Without this,
 * a plan-retry's corrected result for the same metric call would sit
 * ALONGSIDE the failed attempt's stale FAILED-status row (append never
 * removes anything) — both would reach the answer prompt, which is
 * confusing even though never wrong (each row is honestly labeled).
 * Keyed on the call's full shape (table/metric/dimension/filters/dateRange),
 * so a retry that asks a differently-shaped call (not just a corrected
 * value) still just adds a new row, same as today. Last write wins.
 */
const upsertByCall = (current: MetricResult[], next: MetricResult[]): MetricResult[] => {
  const byKey = new Map(current.map((r) => [JSON.stringify(r.call), r] as const));
  for (const r of next) byKey.set(JSON.stringify(r.call), r);
  return [...byKey.values()];
};

export const AskGraphState = new StateSchema({
  /** The user's question, verbatim. */
  question: z.string(),
  options: z.custom<GraphOptions>(),

  // loadContext
  storeList: z.string().optional(),
  dataSnapshot: z.string().optional(),
  /** T11 (ASK_UPLOAD_TABLES): the conversation's attached sheets, registered as session tables for this turn. */
  uploadTables: z.array(z.custom<UploadTable>()).optional(),

  // plan
  plan: z.custom<PlannerResult>().optional(),
  /** plan.intent === "rca" || isCausalQuestion(question). */
  causal: z.boolean().default(false),
  /** planQuestion invocations so far this run; routeExecute allows at most MAX_PLAN_ATTEMPTS. */
  planAttempts: z.number().default(0),
  /**
   * Whether the LATEST executeMetrics batch had a plan-level rejection (3-Oct-2026,
   * Ask v2 control-loop fix). routeExecute reads this, not "any plan error in
   * gathered": a first attempt's rejected row stays in `gathered` after a
   * successful replan (a differently-shaped call is a new key), and reading it
   * there sent J3 r3's correct replan to the agent as if it had failed too.
   */
  lastBatchPlanError: z.boolean().default(false),

  // executeMetrics / deepDive — same-call results supersede a stale attempt;
  // a genuinely new call (deep-dive, or a retried plan's differently-shaped
  // call) is added, not lost.
  gathered: new ReducedValue(z.array(z.custom<MetricResult>()).default(() => []), {
    reducer: upsertByCall,
  }),

  // rca — null when RCA ran but found no scannable primary; undefined when not causal.
  investigation: z.custom<Investigation | null>().optional(),

  // anomalyGate / anomalyTriage (ASK_GATE_V2=on) — the evidence table, the
  // triage verdict and the route; null when the gate could not evaluate the
  // primary (RCA runs as before); undefined with the flag off.
  gate: z.custom<GateOutcome | null>().optional(),

  // answer — multimodal contents are rebuilt if missing (attachment bytes are
  // not worth checkpointing; buildContents is idempotent).
  contents: new UntrackedValue(z.custom<GeminiContents>()),
  /** The current answer draft — replaced wholesale by each answer pass. */
  draft: z.custom<AskResult>().optional(),
  /** Answer-call invocations so far; the review gate allows at most 2. */
  passes: z.number().default(0),

  // validate / routeReview
  findings: z.array(z.string()).default(() => []),
  wantsDepth: z.boolean().default(false),
  deepDived: z.boolean().default(false),
  residualFindings: z.array(z.string()).default(() => []),

  // designReview — qualitative critique (readability/duplicates/baseline for
  // board+pulse cards, narrative coherence for RCA), on unless ASK_DESIGN_REVIEW=off.
  // Distinct from `findings` (numeric fact-check against gathered data) — this
  // is subjective judgment a deterministic check can't make.
  designFindings: z.array(z.string()).default(() => []),
  /** True once a design-driven revision pass has run — caps the loop at one, same as passes<=2 does for numeric findings. */
  designRevised: z.boolean().default(() => false),

  // answer, ASK_GATE_V2=on — the localized contract (anomaly-gate.ts): one
  // rewrite when a draft misses it, then the code-built line is prepended.
  localizedRewritten: z.boolean().default(() => false),
  /**
   * Fix 1 (shipped-recheck.ts): the model's own table on the last answer pass (before any code
   * shaping), and the draft before the first rewrite our own checks forced (validator, design
   * review, the localized contract) — finalize's draft-wins re-check reads both.
   */
  recheckBase: z.custom<{ table: Record<string, unknown>[] | null; prior: { answer: string; kind: "validator" | "design" | "localized" } | null } | null>().optional(),
  /** What the gate's answer-side checks did to the draft — merged into result.iterations.stripped by finalize. */
  gateNotes: new ReducedValue(z.array(z.string()).default(() => []), { reducer: append<string> }),

  // telemetry — every LLM call's usage, appended
  usage: new ReducedValue(z.array(z.custom<LlmUsage>()).default(() => []), {
    reducer: append<LlmUsage>,
  }),

  // agent engine (agent-engine.ts) — the tool loop's own state. The evidence
  // it gathers lands in `gathered` above (same reducer, same [dN] ids the
  // answer sees); `investigation` and `plan` are set when it finishes.
  /** The function-calling transcript, model turns verbatim (thought signatures included). Not checkpointed. */
  agentContents: new UntrackedValue(z.custom<Content[]>()),
  /** The tool calls the last agent turn asked for; consumed by agentTools. Not checkpointed. */
  agentPending: new UntrackedValue(z.custom<FunctionCall[]>()),
  /** finish's arguments when it was sent in the same step as the pending calls — the agent node finishes on them without a model turn. */
  agentPendingFinish: new UntrackedValue(z.custom<Record<string, unknown> | undefined>()),
  /** LLM turns taken so far — one of the two budgets. */
  agentTurns: z.number().default(0),
  /** Ask determinism: the model that served the loop's first turn — every later turn is pinned to it (one model per loop). */
  agentModel: z.string().optional(),
  /** Tool calls executed so far — the other budget. */
  agentToolCalls: z.number().default(0),
  /** The one "call a tool" nudge has been spent. */
  agentNudged: z.boolean().default(false),
  agentContract: z.custom<AgentContract>().optional(),
  /** The loop's own per-item coverage from `finish` — the fallback source for AskResult.contract.coverage. */
  agentCoverage: z.array(z.custom<AnswerContractCoverage>()).default(() => []),
  agentStop: z.custom<AgentStop>().optional(),
  /** How the loop was entered: the request header, the recovery route after the planner's calls kept failing (ASK_AGENT_RECOVERY), the router's two-key handoff (ASK_ROUTER), a "why" turn the router sends to the loop from the start (ASK_ROUTER_WHY_AGENT), or a correction of the previous answer (ASK_AGENT_ON_PUSHBACK). */
  agentEntry: z.enum(["header", "recovery", "router", "router-why", "pushback", "gaps", "unavailable"]).optional(),
  /** The first turn's seed for an entry that brings its own (pushback, gaps); unset = the recovery seed, as before. */
  agentSeed: z.string().optional(),
  /**
   * The answer a gaps / unavailable handoff was asked to improve, as validate
   * left it (fix/ask-stream-drop-and-agent-hang, 18-Nov-2026). If the agent's
   * extra pass then fails (a hung or busy model), that answer ships instead
   * of the whole question failing (withHandoffFallback). Cleared once used.
   */
  handoffFallback: z.custom<HandoffFallback | undefined>().optional(),
  /** ASK_AGENT_VERIFY: finish calls the finish guard sent back this run (the first failure only; a later one is accepted with its failing items not established). */
  agentFinishRejected: z.number().default(0),
  /** ASK_AGENT_VERIFY: why the answer check sent the run back to the loop — set once, so routeReview never re-enters twice. */
  agentReentered: z.string().optional(),
  /** The re-entry's budget as absolute limits (turns / tool calls so far + the extra); unset = the loop's own budgets. */
  agentTurnLimit: z.number().optional(),
  agentToolCallLimit: z.number().optional(),
  /** The latest anomaly_check's premise verdict (normal / premise false / anomalous) — the finish guard's causal rule reads it under ASK_AGENT_VERIFY. */
  agentPremise: z.custom<PremiseCheck>().optional(),
  /** propose_card's latest proposal this turn (agent-engine.ts, propose-card.ts) — planFromLedger carries it onto the plan. */
  agentProposal: z.custom<AgentProposal>().optional(),
  /** propose_card attempts that failed this turn — one retry, then the attempt ends. */
  agentProposalFailures: z.number().default(0),
  /** run_custom_query rejections the LOOP itself has had this turn — its own ASK_DERIVED_MAX_REJECTIONS cap, not shared with the planner's (3-Oct-2026). */
  agentDerivedRejections: z.number().default(0),
  /**
   * ASK_BOARD_INDEX (board-index.ts): the BOARD FIGURES READ block — the
   * boards the plan named or the agent's read_board fetched this turn. The
   * answer reads it; the review gate grounds on it as standing context.
   */
  boardReads: z.string().optional(),
  /**
   * ASK_SCORECARD (scorecard.ts): the code-built business scorecard for a
   * question about the business as a whole — its block grounds the answer like
   * the board reads, and its table replaces the model's at finalize. null =
   * tried and none could be built; undefined = not a scorecard question.
   */
  scorecard: z.custom<{ block: string; tableData: Record<string, string>[]; windowLine: string; headline?: PyramidHeadline | null } | null>().optional(),

  // metric composer (ASK_ROLES, composer.ts) — undefined with the flag off.
  /** The composer ran this turn: "composed" (its results are the evidence) or "failed" (the planner takes the turn). At most once per turn. */
  composed: z.enum(["composed", "failed"]).optional(),
  /** Why the composer could not compose — the planner reads it as retry context. */
  composeNote: z.string().optional(),
  /** What the composer did (or the in-code edit of the previous custom formula) — AskResult.route.composer. */
  composerInfo: z.custom<NonNullable<NonNullable<AskResult["route"]>["composer"]>>().optional(),

  // router (ASK_ROUTER=on, router.ts) — every field stays at its default with
  // the flag off, because the router nodes are not in the graph.
  /** The router's label and reason; undefined with the flag off. */
  route: z.custom<RouteDecision>().optional(),
  /** edit_previous AND the code guard passed: the plan is the previous answer's calls, no planner call. */
  skippedPlanner: z.boolean().default(false),
  /** The code guard's verdict on an edit_previous turn (why it failed, or what it checked). */
  skipGuard: z.string().optional(),
  /** Set by the answer node on a skipped turn when its draft must be discarded (the needsNewData self-report). */
  pendingOverturn: z.custom<{ by: SkipOverturn; reason: string }>().optional(),
  /** Who sent a skipped turn back to the planner — at most once per run (skippedPlanner is false afterwards). */
  skipOverturned: z.enum(["answer", "validator"]).optional(),
  overturnReason: z.string().optional(),

  // workflow proposals (ASK_WORKFLOW_PROPOSALS=on, workflow-proposals.ts) —
  // undefined with the flag off.
  /** This turn's proposal decision: node, origin, mode (set by dispatch; recomputed from state where dispatch did not run). */
  proposalTurn: z.custom<WorkflowProposalTurn>().optional(),
  /** The answer a reuse turn re-executed (the tile's stored plan, or the previous answer) — the edit block and the card's source question read it. */
  proposalReuse: z.custom<PreviousAnswer>().optional(),
  /**
   * One entry per call either engine made — agent-engine.ts's tool loop
   * (agentTools below) or the workflow's executeMetrics/rca nodes (15-Sep:
   * previously agentTrace, agent-engine-only; renamed and shared so a
   * workflow run's failures show up here too, not just its stage totals).
   * CallTraceEntry (call-trace.ts) is the shape; AgentTraceEntry is now an
   * alias of it. Attached to the answer as `result.trace` for BOTH engines,
   * and still as `result.agent.trace` (same array) when the agent engine ran.
   */
  trace: new ReducedValue(z.array(z.custom<CallTraceEntry>()).default(() => []), {
    reducer: append<CallTraceEntry>,
  }),

  // finalize
  result: z.custom<AskResult>().optional(),

  // rulebookCheck / rulebookReplan (ASK_RULEBOOK, rulebook.ts) — undefined with the flag off.
  /**
   * replan-pending: the check asked for ONE targeted replan; replanned: the
   * replan's calls ran and the answer is being re-composed (routeReview sends
   * it straight to finalize, then the check runs once more); done.
   * prior/record: the pre-replan answer and its check, the fallback.
   */
  rulebook: z.custom<{ phase: "replan-pending" | "replanned" | "done"; prior?: AskResult; record?: RulebookRecord; missing?: string; rules?: string[]; spentAtCheck?: number; companions?: string[] }>().optional(),
});

export type AskGraphStateT = typeof AskGraphState.State;
type Update = typeof AskGraphState.Update;

// ── Node helpers ──────────────────────────────────────────────────────────────

/** Stage events go out through LangGraph's custom stream (Phase 2); absent writer = silent. */
function emitter(config: LangGraphRunnableConfig): Emit {
  return (stage, detail) => {
    config.writer?.({ stage, detail });
  };
}

/**
 * Per-node retry: same transient predicate, same 400ms·2^n backoff, same 3
 * attempts as a whole-pipeline retry would use — but only the failing node
 * re-runs (a flaky answer call no longer re-plans).
 *
 * fix/ask-request-deadline (16-Sep-2026): a transient error from
 * sendWithPolicy (lib/integrations-gemini-ai/src/policy.ts) is only thrown
 * after every LATER model in the Gemini fallback chain has already been
 * tried for this attempt — so by the time retryOn runs, "every fallback
 * model has been tried" always already holds, and gating here is exactly
 * "checked where a retry would begin." ASK_REQUEST_DEADLINE_MS (config.ts,
 * default 3 min) stops a retry from firing once no node has completed
 * (request-deadline.ts's idleness clock) for that long — the fix for the
 * 391 s prod outage where this same policy re-walked a uniformly-503ing
 * 3-model chain three times with no ceiling over the request. An in-flight
 * call is never touched; this only ever refuses the NEXT attempt.
 *
 * fix/ask-waiting-nudge (16-Sep-2026): a retry that IS about to fire means
 * `sendWithPolicy` already walked the WHOLE fallback chain and every link
 * 503'd for this attempt (see the comment above), so the client's spinner
 * would otherwise sit frozen through the whole next attempt with no visible
 * cause. `modelsTriedBy` reads the chain policy.ts already stamped on the
 * error (errors.ts `tagModelsTried`) so the stage names the models that were
 * actually tried, not a generic "retrying".
 */
const TRANSIENT_RETRY: RetryPolicy = {
  maxAttempts: 3,
  initialInterval: 400,
  backoffFactor: 2,
  jitter: false,
  retryOn: (err) => {
    if (!isTransient(err)) return false;
    if (hasBudgetForRetry()) {
      const tried = modelsTriedBy(err);
      reportAskProgress(
        "retrying",
        tried.length
          ? `every model tried (${tried.join(", ")}) is busy — retrying`
          : "the model is busy — retrying",
      );
      return true;
    }
    logger.warn({ idleMs: idleMs() }, "ask-graph: request idleness budget exhausted — no further retry");
    markDeadlineExceeded(err);
    return false;
  },
};

/**
 * The planner and answer nodes' retry (founder, 5-Oct-2026, batch-1 a07): the
 * same predicate as TRANSIENT_RETRY, but patient — three tries over about
 * 20 s (ASK_PATIENT_RETRY_MS, then three times that), because a Flex 503 on
 * every chain model clears in seconds, not in 400 ms. A call still busy after
 * the chain is re-sent once on the standard tier inside the lib when the
 * question's budget allows (request-deadline.ts escalationAllowed).
 */
export function patientRetryPolicy(initialMs: number = ASK_PATIENT_RETRY_MS): RetryPolicy {
  return { ...TRANSIENT_RETRY, maxAttempts: 3, initialInterval: initialMs, backoffFactor: 3, jitter: false };
}
const PATIENT_RETRY = patientRetryPolicy();

function need<T>(v: T | undefined, what: string): T {
  if (v === undefined) throw new Error(`ask-graph: ${what} missing from state`);
  return v;
}

// ── Nodes ─────────────────────────────────────────────────────────────────────

async function loadContext(state: AskGraphStateT, config: LangGraphRunnableConfig): Promise<Update> {
  const o = state.options;
  const { storeList, dataSnapshot, uploadTables } = await loadContextStep(emitter(config), { userId: o.usageContext?.userId, attachments: o.attachments, history: o.history });
  return { storeList, dataSnapshot, ...(uploadTables?.length ? { uploadTables } : {}) };
}

async function plan(state: AskGraphStateT, config: LangGraphRunnableConfig): Promise<Update> {
  const emit = emitter(config);
  const { question, options } = state;
  const history = options.history ?? [];
  // Durable user memory, thread summary, active context, reference tile —
  // in that order.
  const memoryContext = [options.durableMemory, options.summary, options.activeContext, options.referenceBlock].filter(Boolean).join("\n\n") || undefined;
  // T11: the ATTACHED TABLES block — a context-bearing turn, never plan-cached.
  const uploadBlock = state.uploadTables?.length ? uploadTablesBlock(state.uploadTables) : undefined;
  // On a plan-retry (routeExecute sent us back here), tell the model exactly
  // what it got wrong last time. Derived from state.gathered, not a separate
  // state field — the errors from the failed attempt are already sitting
  // there. Only "plan" errorKind — infra failures never route back here (see
  // routeExecute), so there's nothing useful to report even if one is present.
  // ASK_ROUTER: a skipped edit turn that was overturned (the answer's
  // needsNewData, or the validator's data-missing findings) arrives here with
  // the reason, as retry context — the reused calls could not answer it.
  const retryContext =
    state.planAttempts > 0
      ? state.gathered
          .filter((r) => r.status === "error" && r.errorKind === "plan")
          .map((r) => `- ${r.label}: ${r.reason}`)
          .join("\n") || undefined
      : state.skipOverturned
        ? `- This follow-up was first answered by re-running the previous answer's metric calls, and that could not answer it (${state.skipOverturned}: ${state.overturnReason ?? "it needs new data"}). Plan the calls THIS message needs; keep the previous answer's scope only where the message does not change it.`
        : state.composeNote
          ? `- The metric composer could not build a custom formula for this question (${state.composeNote}). Plan what registered metrics can answer and say plainly what they cannot.`
          : undefined;
  // ASK_ROLES: the shorter prompt, with the router's reading and the knowledge
  // graph's retrieval as its tail (planner-roles.ts). No reading (the router
  // failed or the flag is off) → the legacy prompt, as before.
  const reading = ASK_ROLES ? state.route?.roles : undefined;
  // 4-Oct-2026 (decision 4): a follow-up of the previous answer reads the
  // previous question, the spec that ran and its result (follow-up.ts).
  const followUp = followUpKindOf(state);
  const prevAnswer = state.options.previousAnswer;
  const roles = reading
    ? {
        block: [rolesPlannerBlock(question, reading), followUp && prevAnswer ? followUpBlock(prevAnswer, followUp) : ""].filter(Boolean).join("\n\n"),
        difficulty: reading.difficulty,
        ...(followUp ? { followUpKind: followUp } : {}),
        // Ask determinism: the retrieval the block carries, recorded on the plan's usage row.
        record: rolesPlannerRecord(question, reading),
      }
    : undefined;
  // A tile-edit turn re-executes the tile's stored plan instead of asking
  // the planner to derive calls from a presentational question. First attempt
  // only — if executing the stored calls errors (schema drift since the tile
  // was made), the bounded retry falls through to real planning. With
  // ASK_WORKFLOW_PROPOSALS a tile turn that needs new data ("change it to last
  // 30 days"), and a reused tile plan the escape hatch overturned, plan properly.
  if (options.tilePlan?.metricCalls.length && state.planAttempts === 0 && !state.skipOverturned && workflowProposalFor(state)?.mode !== "plan") {
    emit("planning", "re-executing this tile's stored plan");
    const p = tileEditPlan(options.tilePlan.metricCalls, options.tilePlan.sourceQuestion);
    emit("planned", `tile edit: ${p.metricCalls.length} stored metric call${p.metricCalls.length === 1 ? "" : "s"}`);
    return { plan: p, causal: false, planAttempts: state.planAttempts + 1 };
  }
  // Resolve against the real data model BEFORE writing the answer — see
  // planner.ts for why this isn't folded into one call.
  emit(
    "planning",
    state.planAttempts > 0
      ? `retry ${state.planAttempts}: re-resolving after an execution error`
      : state.skipOverturned
        ? "re-planning: the previous answer's data could not answer this follow-up"
        : "resolving the question against the metric dictionary",
  );
  const first = await planQuestion(
    question,
    history,
    options.destination ?? "none",
    need(state.storeList, "storeList"),
    memoryContext,
    retryContext,
    emit,
    uploadBlock,
    roles,
    options.boardIndex,
  );
  let p: PlannerResult = reading ? { ...first, reading } : first;
  emit(
    "planned",
    `intent: ${p.intent} · ${p.metricCalls.length} metric call${p.metricCalls.length === 1 ? "" : "s"}${p.matchedRegistryId ? ` · pulse match ${p.matchedRegistryId}` : ""}`,
  );
  // ASK_WORKFLOW_PROFILE_TABLE (16-Sep, workflow-profile-table.ts): the FIRST
  // plan of a real planner call only (never a tile edit — that already
  // returned above; never a retry or an overturned skip, which have their
  // own reason to replan already). A code-only gap on THIS plan (not a model
  // opinion) profiles 1-2 real v3 tables and replans ONCE with the result —
  // metadata in the prompt, never evidence. Any failure anywhere in this
  // block (no gap, no candidate table, the data service down, a slow
  // response) falls through to the unprofiled plan `p` already in hand.
  const profileTrace: CallTraceEntry[] = [];
  const profileUsage: LlmUsage[] = [];
  if (ASK_WORKFLOW_PROFILE_TABLE && state.planAttempts === 0 && !state.skipOverturned) {
    try {
      const gap = detectSemanticGap(first);
      const candidates = gap ? pickCandidateTables(question, gap, undeclaredTableNames(), ASK_WORKFLOW_PROFILE_TABLE_MAX_TABLES) : [];
      if (gap && candidates.length) {
        const { block, trace } = await profileForRetry(candidates, 6, ASK_WORKFLOW_PROFILE_TABLE_TIMEOUT_MS, state.planAttempts);
        profileTrace.push(...trace);
        if (block) {
          emit("planning", `profile_table: re-resolving with ${candidates.join(", ")}'s real structure`);
          const p2 = await planQuestion(
            question,
            history,
            options.destination ?? "none",
            need(state.storeList, "storeList"),
            memoryContext,
            retryContextFor(gap, block),
            emit,
            uploadBlock,
            roles,
            options.boardIndex,
          );
          if (p2.usage) profileUsage.push({ ...p2.usage, node: "replan" });
          p = reading ? { ...p2, reading } : p2;
          emit(
            "planned",
            `profile-guided replan: intent ${p.intent} · ${p.metricCalls.length} metric call${p.metricCalls.length === 1 ? "" : "s"}`,
          );
        }
      }
    } catch (err) {
      logger.warn({ err, question }, "ask-graph: workflow profile_table failed — falling through to the unprofiled plan");
    }
  }
  // ASK_VALUE_DISCOVERY (16-Sep, workflow-value-discovery.ts): same guards as
  // profile_table above (first real plan only), runs AFTER it so a
  // profile-guided replan's calls are what gets checked for value gaps. No
  // LLM call either way — a confident single candidate is substituted in
  // code; an ambiguous one drops the affected call(s) and writes a
  // clarifying question the answer reads. hasBudgetForRetry() is also
  // checked (not just try/catch) so a request already out of idle budget
  // skips straight past rather than spending it on lookups that could not
  // possibly still lead to a useful retry — a lookup succeeding is
  // deliberately NOT reported as progress (request-deadline.ts), the same
  // reason a model-fallover stage isn't.
  const valueDiscoveryTrace: CallTraceEntry[] = [];
  if (ASK_VALUE_DISCOVERY && state.planAttempts === 0 && !state.skipOverturned && hasBudgetForRetry()) {
    try {
      const { plan: p2, trace } = await applyValueDiscovery(p, ASK_VALUE_DISCOVERY_MAX_LOOKUPS, ASK_VALUE_DISCOVERY_TIMEOUT_MS, state.planAttempts, question);
      valueDiscoveryTrace.push(...trace);
      if (trace.some((t) => t.ok && t.note?.startsWith("substituted"))) {
        emit("planning", "value discovery: corrected a filter value in the plan");
      }
      if (trace.some((t) => t.note?.startsWith("ambiguous"))) {
        emit("planning", "value discovery: an ambiguous value needs a clarifying question");
      }
      p = p2;
    } catch (err) {
      logger.warn({ err, question }, "ask-graph: workflow value discovery failed — falling through to the plan unchanged");
    }
  }
  // ASK_ROLES (4-Oct-2026, J17 round 2): the drivers read the headline's
  // population and grain — a customer-day split beside order-level drivers
  // becomes order-level, a "products" driver ranks products, a month compares
  // with the whole previous month (driver-population.ts). Code, no LLM.
  const alignTrace: CallTraceEntry[] = [];
  if (ASK_ROLES) {
    const aligned = alignDriverPopulation(p.metricCalls, question);
    if (aligned.notes.length) {
      p = { ...p, metricCalls: aligned.calls };
      emit("planning", `drivers aligned: ${aligned.notes.length} rewrite${aligned.notes.length === 1 ? "" : "s"}`);
      alignTrace.push({ step: Math.max(0, state.planAttempts), tool: "align_drivers", args: clip(aligned.notes.join("; "), 300), ms: 0, ok: true, engine: "graph" });
    }
  }
  // RCA is a first-class planner intent; the phrase heuristic remains as a
  // safety net for planner misses — and, with ASK_ROUTER on, the router's
  // question type "why" is a third key (OR-ed, never replacing the other two;
  // question-type.ts isCausalTurn).
  // ASK_ROLES: the router's "why" label alone sends a turn to the anomaly gate
  // and RCA only when its reading says the question is about a CHANGE — an
  // investigation needs a move to explain. "Which categories lose customers"
  // and "how long to a second order, by category" (J18, J2 on 3-Oct) were
  // labelled why and ran a full RCA on a level. The phrase heuristic and the
  // planner's rca intent still count as before.
  const whyWithoutMove = reading !== undefined && reading.driver !== "change";
  // A follow-up CHECK ("is that right? why is Tuesday so low?") is answered by
  // the planner's check calls and the code's data checks, never an RCA.
  const followUpCheck = followUp === "check" || p.followUp?.action === "check";
  const causal = followUpCheck ? false : isCausalTurn({ question, route: whyWithoutMove ? undefined : state.route, planIntent: p.intent });
  const followUpTrace: CallTraceEntry[] = [];
  if (followUpCheck && prevAnswer && state.planAttempts === 0) {
    try {
      const checked = await checkPreviousData(prevAnswer);
      followUpTrace.push(...checked.trace);
      p = { ...p, followUp: { ...(p.followUp ?? { kind: followUp ?? "check" }), checks: checked.notes } };
      if (checked.notes.length) emit("planning", `follow-up check: ${checked.notes.length} data / value note${checked.notes.length === 1 ? "" : "s"}`);
    } catch (err) {
      logger.warn({ err, question }, "ask-graph: follow-up data check failed — answering from the planner's calls");
    }
  }
  // "replan" mirrors the answer node's "revise" labeling on its second pass
  // — without this, a retry's usage/cost silently folds into the same
  // "plan" bucket as the first (wasted) attempt, with no way to see from
  // telemetry alone that a retry happened. An overturned edit skip is a
  // replan too: an answer was already written on the reused calls.
  const usage = [
    ...(first.usage ? [{ ...first.usage, node: state.planAttempts > 0 || state.skipOverturned ? "replan" : first.usage.node }] : []),
    ...profileUsage,
  ];
  const planTrace = [...profileTrace, ...valueDiscoveryTrace, ...alignTrace, ...followUpTrace];
  return {
    plan: p,
    causal,
    planAttempts: state.planAttempts + 1,
    ...(usage.length ? { usage } : {}),
    ...(planTrace.length ? { trace: planTrace } : {}),
  };
}

/** Trim a one-line trace arg/note to a sane ledger width — same budget agent-engine.ts's own clip() uses. */
function clip(s: string, n: number): string {
  return s.length > n ? `${s.slice(0, n - 1)}…` : s;
}

/**
 * ASK_BOARD_INDEX: the boards the plan named, read alongside the metric calls
 * (board-index.ts readBoards). Once per turn: a plan retry keeps the first read.
 */
async function executeMetricsAndBoards(state: AskGraphStateT, config: LangGraphRunnableConfig): Promise<Update> {
  const slugs = state.plan?.boards ?? [];
  const index = state.options.boardIndex ?? [];
  const wantsBoards = slugs.length > 0 && index.length > 0 && !state.boardReads;
  if (wantsBoards) emitter(config)("executing", `reading ${slugs.length} board${slugs.length === 1 ? "" : "s"}: ${slugs.join(", ")}`);
  const [update, reads] = await Promise.all([
    executeMetrics(state, config),
    wantsBoards ? readBoards(slugs, index, state.options.usageContext?.userId).catch(() => "") : Promise.resolve(""),
  ]);
  return reads ? { ...update, boardReads: reads } : update;
}

async function executeMetrics(state: AskGraphStateT, config: LangGraphRunnableConfig): Promise<Update> {
  const p = need(state.plan, "plan");
  if (!p.metricCalls.length) return {};
  // Execute the planner's resolved metric calls in CODE — deterministic
  // pandas over real CSVs, not model arithmetic. The answer narrates these
  // results; it does not compute its own.
  emitter(config)("executing", `computing ${p.metricCalls.length} metric${p.metricCalls.length === 1 ? "" : "s"} on real data`);
  const t0 = Date.now();
  // A plan value discovery expanded (per-candidate, combined and breakdown
  // calls) gets the larger cap it budgeted against — MAX_CALLS_VALUE_DISCOVERY.
  const expanded = p.metricCalls.some((c) => c.valueDiscoveryCandidate);
  // T11: this turn's upload tables (the valueFrom / rawSpec allowlist) and their owner.
  // `question` turns on the window-year guard (date-context.ts) in the executor.
  const exec = { uploads: state.uploadTables, owner: state.options.usageContext?.userId, question: state.question };
  // Batch-1 (5-Oct-2026): "last N weeks" are 7-day blocks ending on the latest
  // data day, "this month" with under 7 days of data is the last full month
  // (window-line.ts windowRuleCall — the data service resolves both).
  const calls = p.metricCalls.map((c) => windowRuleCall(c, state.question));
  const executed = expanded ? await executeMetricCalls(calls, MAX_CALLS_VALUE_DISCOVERY, exec) : await executeMetricCalls(calls, undefined, exec);
  // ASK_ROLES (5-Oct-2026): a breakdown reaches the answer in the direction the
  // question or the reading asks for (answer-table.ts askedOrder).
  const ordered = ASK_ROLES ? askedOrder(readingOrder(executed, state.question), tableReadingOf(state)) : executed;
  // Batch-3 (f03): a clean plan that goes straight to the answer must hold the breakdown a "which
  // products / categories" question needs; if not, one deterministic query at that grain (breakdown-fallback.ts).
  const clean = !ordered.some((r) => r.status === "error" && r.errorKind === "plan");
  // Batch-4 (s7): "peak week in August" is the 7 days with the highest sum, picked by a stated rule on the
  // month's daily rows, never a window the planner chose (peak-window.ts).
  const peak = ASK_ROLES && clean ? await withPeakWindow({ question: state.question, results: ordered, edge: currentFreshness()?.lastDay ?? null, exec }) : { results: ordered };
  if (peak.note) emitter(config)("executing", peak.note);
  const fb = ASK_ROLES && clean && !p.needsComposer
    ? await withBreakdownFallback({ question: state.question, prior: state.gathered, results: peak.results, edge: currentFreshness()?.lastDay ?? null, exec })
    : { results: peak.results };
  if (fb.note) emitter(config)("executing", fb.note);
  // Batch-4 (j5): a ranked formula that dropped its label's null group gets that group as its baseline (comparison-side.ts).
  const based = ASK_ROLES && clean ? await withBaseline({ results: fb.results, exec }) : { results: fb.results };
  if (based.note) emitter(config)("executing", based.note);
  const results = based.results;
  const batchMs = Date.now() - t0;
  // The [dN] id the answer prompt actually uses (metric-tool.ts's
  // gatheredDataBlock) is this call's index in the FINAL merged `gathered`
  // array — computed here by replaying the same upsert-by-call-shape merge
  // the `gathered` reducer applies, so a retry's call keeps the same id its
  // failed first attempt had (upsertByCall never moves an existing key).
  const merged = upsertByCall(state.gathered, results);
  // Step = the plan-attempt number (0 first plan, 1 the bounded replan) —
  // state.planAttempts was already incremented by the plan node that led here.
  const step = Math.max(0, state.planAttempts - 1);
  const trace: CallTraceEntry[] = results.map((r) => {
    const idx = merged.findIndex((m) => JSON.stringify(m.call) === JSON.stringify(r.call));
    return {
      step,
      tool: "run_metric",
      args: clip(r.label, 200),
      // executeMetricCalls runs every call of one plan attempt in a single
      // Promise.all batch with no per-call timing exposed — this is the
      // batch's total wall time split evenly across its calls, not a real
      // per-call duration (see call-trace.ts's `ms` doc).
      ms: results.length ? Math.round(batchMs / results.length) : batchMs,
      ok: r.status === "ok",
      ...(idx >= 0 ? { evidence: `d${idx}` } : {}),
      ...(r.status !== "ok" ? { note: clip(r.reason ?? r.status, 300) } : {}),
      engine: "graph",
    };
  });
  return { gathered: results, trace, lastBatchPlanError: results.some((r) => r.status === "error" && r.errorKind === "plan") };
}

/** Exactly one bounded retry — the loop decides for itself when it's tried enough. */
const MAX_PLAN_ATTEMPTS = 2;

/**
 * A plan-level execution error (bad filter value, unknown dimension — see
 * MetricResult.errorKind in metric-tool.ts) routes back to planQuestion with
 * the failure as context, instead of letting the answer step narrate around
 * a FAILED line. An infra error (data service down/overloaded) does NOT
 * retry here — a fresh plan can't fix an outage, and burning the one bounded
 * retry on a doomed second attempt would only add latency for nothing.
 */
export function routeExecute(state: AskGraphStateT): "planQuestion" | "rca" | "answer" | "anomalyGate" | "agent" | "proposeCard" | "draftPulse" {
  // The LATEST attempt's rejection only (lastBatchPlanError, set by
  // executeMetrics): an earlier attempt's rejected row stays in `gathered`
  // after a replan succeeds, and must not hand a working plan to the agent.
  const planError = state.lastBatchPlanError;
  // The router's two-key handoff (ASK_ROUTER): the router said needs_new_data
  // AND the executor rejected the FIRST plan — straight to the agent loop,
  // no replan. Either key alone changes nothing: a working plan answers
  // normally, and an unlabelled rejection takes the bounded replan below.
  if (planError && routerHandoff(state)) return "agent";
  // ASK_AGENT_RECOVERY_AFTER=1: the first rejection of a PLANNER plan goes to
  // the agent loop without the replan. The default (2) never takes this line.
  if (planError && firstRejectionToAgent(state)) return "agent";
  if (planError && state.planAttempts < MAX_PLAN_ATTEMPTS) return "planQuestion";
  // The replan is spent and the executor is still rejecting the plan's
  // shape: hand the question to the agent loop (ASK_AGENT_RECOVERY), which
  // sees each rejection and pivots, instead of answering "could not be
  // computed". Plain code decides; the loop starts from the ledger so far.
  if (planError && recoverableByAgent(state)) return "agent";
  // ASK_WORKFLOW_PROPOSALS: a board / pulse turn's proposal is made in code
  // before the answer, from this plan's results. Flag off → exactly today's edge.
  if (!state.causal) return workflowProposalFor(state)?.node ?? "answer";
  // Anomaly gate v2 sits in front of RCA for causal questions when the flag
  // is on; an investigation already on record bypasses it (the rca node
  // returns the record). Flag off → exactly today's edge.
  if (ASK_GATE_V2 && !state.options.investigationOnRecord) return "anomalyGate";
  return "rca";
}

/**
 * Whether a run whose plan the executor keeps rejecting may be handed to the
 * agent loop. Never for a tile's persisted plan (a tile refresh must not be
 * re-planned by a loop) and never when the request already chose the agent
 * (it would not have come through executeMetrics). The flag is the ablation.
 */
function recoverableByAgent(state: AskGraphStateT): boolean {
  if (!ASK_AGENT_RECOVERY) return false;
  if (state.options.engine === "agent") return false;
  if (state.options.tilePlan?.metricCalls.length) return false;
  return true;
}

/**
 * ASK_AGENT_RECOVERY_AFTER=1: the executor rejected the FIRST planner plan →
 * the agent, no replan. A planner plan only (planAttempts 1, not an edit skip's
 * reused calls, which still take the replan), under the recovery route's own
 * limits. Always false at the default (2).
 */
function firstRejectionToAgent(state: AskGraphStateT): boolean {
  return ASK_AGENT_RECOVERY_AFTER === 1 && state.planAttempts === 1 && !state.skippedPlanner && recoverableByAgent(state);
}

/**
 * The router's ROUTING intent (needs_new_data, edit_previous, pushback), when
 * the MODEL gave one (ASK_ROUTER=on; question-type.ts). Always false with the
 * flag off (no router node, no `route` on state) — every decision that reads
 * it is exactly today's then.
 */
function routedAs(state: AskGraphStateT, intent: RoutingIntent): boolean {
  return routerIntent(state.route) === intent;
}

/** The router's QUESTION type (question-type.ts), when the MODEL gave one. Always false with the flag off. */
function routerTypeIs(state: AskGraphStateT, type: QuestionType): boolean {
  return routerQuestionType(state.route) === type;
}

/**
 * ASK_ROUTER_WHY_AGENT: a turn the router labels "why" starts in the agent
 * loop, whose run_investigation carries the same gate and steering as the
 * workflow RCA. Never for a card whose investigation is already on record (the
 * workflow returns that record), nor with attachments (the loop's tool turns do
 * not see them). Tile turns never reach here: the router is not consulted.
 */
function whyToAgent(state: AskGraphStateT): boolean {
  if (!ASK_ROUTER_WHY_AGENT || !routerTypeIs(state, "why")) return false;
  if (followUpKindOf(state)) return false; // a follow-up is the planner's (ASK_ROLES)
  const o = state.options;
  return !o.tilePlan?.metricCalls.length && !o.investigationOnRecord && !o.attachments?.length && o.engine !== "agent";
}

/**
 * ASK_AGENT_ON_PUSHBACK: the router labelled the turn "pushback" (the user
 * corrects the previous answer) AND the code guard holds — there IS a previous
 * answer with executed calls (the route sets previousAnswer only then), not a
 * tile turn, no attachment, not the agent header. The label alone never hands
 * over; without a previous answer the turn plans as before.
 */
function pushbackToAgent(state: AskGraphStateT): boolean {
  if (!ASK_AGENT_ON_PUSHBACK || !routedAs(state, "pushback")) return false;
  if (followUpKindOf(state)) return false; // a follow-up is the planner's (ASK_ROLES)
  const o = state.options;
  return Boolean(o.previousAnswer?.lastMetricCalls.length) && !o.tilePlan?.metricCalls.length && !o.attachments?.length && o.engine !== "agent";
}

/**
 * Why a pushback label did NOT hand the turn to the agent (flag on) — traced,
 * so a declined handoff is never silent (live dev test 15-Sep: a pushback after
 * a failed turn ran on the workflow with no word why). Null when it handed
 * over, or when the flag or the label is absent.
 */
function pushbackDeclineReason(state: AskGraphStateT): string | null {
  if (!ASK_AGENT_ON_PUSHBACK || !routedAs(state, "pushback") || pushbackToAgent(state)) return null;
  const o = state.options;
  const fu = followUpKindOf(state);
  if (fu) return `a ${fu} follow-up — the planner takes it with the previous spec (ASK_ROLES)`;
  if (!o.previousAnswer?.lastMetricCalls.length) return "no previous answer with executed calls";
  if (o.tilePlan?.metricCalls.length) return "a tile turn";
  if (o.attachments?.length) return "the message carries an attachment";
  if (o.engine === "agent") return "the request asked for the agent engine";
  return "the guard declined";
}

/**
 * Key 1 + key 2 of the router's agent handoff: needs_new_data, and the first
 * planner attempt is what the executor just rejected. Enters the loop through
 * the recovery entry, so it obeys the same limits (ASK_AGENT_RECOVERY on,
 * never a tile plan, never a run that already chose the agent).
 */
function routerHandoff(state: AskGraphStateT): boolean {
  return routedAs(state, "needs_new_data") && state.planAttempts === 1 && !state.skippedPlanner && recoverableByAgent(state);
}

// ── Anomaly gate v2 (ASK_GATE_V2=on) ─────────────────────────────────────────

/**
 * The two gate calls degrade to rules on failure (never block the answer),
 * which also means the node's RetryPolicy never sees a transient error —
 * so a Gemini 503 "high demand" (14-Sep, 5 of the first 8 gate calls)
 * would silently turn an LLM-triaged run into a rules-triaged one. Same
 * budget the nodes use: 3 attempts, 400 ms · 2^n, transient errors only.
 */
async function gateLlmCall<T>(label: string, fn: () => Promise<T>): Promise<T> {
  let last: unknown;
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      return await fn();
    } catch (err) {
      last = err;
      if (!isTransient(err) || attempt === 2) throw err;
      logger.info({ label, attempt: attempt + 1 }, "ask-graph: gate LLM call transient failure — retrying");
      await new Promise((r) => setTimeout(r, 400 * 2 ** attempt));
    }
  }
  throw last;
}

const SLICE_SELECT_SCHEMA = {
  type: "object",
  properties: {
    picks: {
      type: "array",
      items: {
        type: "object",
        properties: {
          dimension: { type: "string" },
          reason: { type: "string" },
        },
        required: ["dimension", "reason"],
      },
    },
  },
  required: ["picks"],
};

/**
 * The small LLM call that ranks the code-built candidate pool for THIS
 * question (spec §6.2) — always, declared or not. The pool is its only menu;
 * anything else it names is dropped by resolveSliceDimensions. Failure →
 * empty picks (the pool order stands in), never an error.
 */
async function selectSliceDimensions(
  question: string,
  metric: string,
  profile: MetricProfile,
  pool: SliceCandidate[],
): Promise<{ picks: { dimension: string; reason: string }[]; usage?: LlmUsage }> {
  if (!pool.length) return { picks: [] };
  const [tableKey, metricName] = metric.split(".") as [string, string];
  const prompt = `You are choosing which dimensions to slice a metric by to find where a change is concentrated. Pick up to 3 from the POOL below — only names from the pool, ranked most useful first — each with a one-line reason tied to the question. Prefer dimensions a business owner would act on, with enough values to localise a move but not so many that every slice is noise (cardinality is given when known). Declared dimensions are an input, not a constraint.

QUESTION: ${question}
METRIC: ${metricDescriptions(tableKey, metricName)}
METRIC KIND: ${profile.kind} (${profile.kindReason})
POOL:
${pool.map((c) => `- ${c.dimension} [${c.origin}${c.via ? ` via ${c.via}` : ""}${c.cardinality !== undefined ? `, ~${c.cardinality} values` : ""}]`).join("\n")}`;
  try {
    const response = await gateLlmCall("slice-select", () => ai.models.generateContent({
      model: GEMINI_MODEL,
      contents: [{ role: "user", parts: [{ text: prompt }] }],
      config: {
        responseMimeType: "application/json",
        responseSchema: SLICE_SELECT_SCHEMA,
        thinkingConfig: { thinkingLevel: ThinkingLevel.LOW },
      },
    }));
    const parsed = JSON.parse(response.text ?? "{}") as { picks?: unknown };
    const picks = Array.isArray(parsed.picks)
      ? parsed.picks
          .filter((p): p is { dimension: string; reason?: string } => !!p && typeof p === "object" && typeof (p as { dimension?: unknown }).dimension === "string")
          .slice(0, 3)
          .map((p) => ({ dimension: p.dimension, reason: typeof p.reason === "string" ? p.reason : "" }))
      : [];
    const usage = usageFromResponse("slice-select", GEMINI_MODEL, response);
    return { picks, ...(usage ? { usage } : {}) };
  } catch (err) {
    logger.warn({ err, metric }, "ask-graph: slice selection failed — pool order stands in");
    return { picks: [] };
  }
}

const TRIAGE_SCHEMA = {
  type: "object",
  properties: {
    // "insufficient-evidence" is the abstention (T2b, 27-Sep): the model may
    // decline to judge instead of forcing one of the four verdicts; the code
    // then keeps the rules triage exactly as on the failure path below.
    verdict: { type: "string", enum: ["not-an-anomaly", "localized", "anomaly", "severe", "insufficient-evidence"] },
    investigate: {
      type: "array",
      items: {
        type: "object",
        properties: { dimension: { type: "string" }, key: { type: "string" } },
        required: ["dimension", "key"],
      },
    },
    reason: { type: "string" },
  },
  required: ["verdict", "investigate", "reason"],
};

/**
 * The triage call (spec §7): reads the evidence table, the question and the
 * metric descriptions, decides the verdict and which slices to start at,
 * with a one-line reason citing evidence rows. It cannot produce numbers
 * (the schema has none) and every slice it names must exist in the
 * evidence. Failure → the rules triage already on the outcome. An
 * "insufficient-evidence" verdict (the model declining to judge) takes the
 * SAME path: the rules triage stands, `by` stays "rules", and its reason
 * notes that the model declined — the model's own text is logged, never
 * copied into the verdict, so a declined call can carry no figure.
 */
async function triageWithLlm(question: string, outcome: GateOutcome): Promise<{ triage: GateTriage; usage?: LlmUsage }> {
  const ev = outcome.evidence;
  const [tableKey, metricName] = ev.metric.split(".") as [string, string];
  const prompt = `You are triaging whether a metric's move is worth investigating, from the evidence table below — you learn what the metric means only from its description. Decide ONE verdict:
- "not-an-anomaly": the scope is within its normal range and no slice with material impact moved on its own.
- "localized": the scope is within range but at least one slice with material impact moved against its own baseline (a masked move) — name those slices.
- "anomaly": the scope itself moved beyond its normal range.
- "severe": the scope moved far beyond it (several times the noise band, or extreme statistics).
- "insufficient-evidence": the evidence does not let you judge — the scope row is missing or untested, every row is "insufficient volume" or "below share floor", or the metric's description does not tell you what a move means. Choose this rather than guess; the deterministic rules verdict then stands. Leave "investigate" empty.
Rules: use the statistics as given — flagged rows are significant after adjustment, "insufficient volume" rows are NOT evidence of anything, "below share floor" rows were not tested. You may promote a statistically weak slice whose impact is large, or ignore a significant slice whose impact is negligible; say why. Never invent a number; cite evidence rows in the reason (dimension=key, the deviation). "investigate" lists the slices RCA should start at (at most 3, each from the evidence rows) — empty for "not-an-anomaly".

QUESTION: ${question}
METRIC: ${metricDescriptions(tableKey, metricName)}
${gateBlock(outcome, { maxRows: 24 })}`;
  try {
    const response = await gateLlmCall("anomaly-triage", () => ai.models.generateContent({
      model: GEMINI_MODEL,
      contents: [{ role: "user", parts: [{ text: prompt }] }],
      config: {
        responseMimeType: "application/json",
        responseSchema: TRIAGE_SCHEMA,
        thinkingConfig: { thinkingLevel: ThinkingLevel.LOW },
      },
    }));
    const parsed = JSON.parse(response.text ?? "{}") as { verdict?: unknown; investigate?: unknown; reason?: unknown };
    const usage = usageFromResponse("anomaly-triage", GEMINI_MODEL, response);
    if (parsed.verdict === "insufficient-evidence") {
      // The model declined. Exactly the failure path: the rules triage stands
      // (verdict, slices, by: "rules"); only the reason records the decline.
      // The model's text stays in the log so no number it wrote can reach the
      // answer through the verdict.
      logger.info({ metric: ev.metric, modelReason: typeof parsed.reason === "string" ? parsed.reason.slice(0, 300) : undefined }, "ask-graph: anomaly triage declined (insufficient evidence) — rules verdict stands");
      const triage: GateTriage = { ...outcome.triage, by: "rules", reason: `${outcome.triage.reason} · triage model declined: insufficient evidence` };
      return { triage, ...(usage ? { usage } : {}) };
    }
    const verdicts: GateVerdict[] = ["not-an-anomaly", "localized", "anomaly", "severe"];
    const verdict = verdicts.includes(parsed.verdict as GateVerdict) ? (parsed.verdict as GateVerdict) : outcome.triage.verdict;
    const known = new Set(ev.rows.filter((r) => r.level === "slice" && r.dimension && r.key !== undefined).map((r) => `${r.dimension}=${r.key}`));
    const investigate = Array.isArray(parsed.investigate)
      ? parsed.investigate
          .filter((i): i is { dimension: string; key: string } => !!i && typeof i === "object" && typeof (i as { dimension?: unknown }).dimension === "string" && typeof (i as { key?: unknown }).key === "string")
          .filter((i) => known.has(`${i.dimension}=${i.key}`))
          .slice(0, 3)
      : [];
    const reason = typeof parsed.reason === "string" && parsed.reason.trim() ? parsed.reason.trim() : outcome.triage.reason;
    return { triage: { verdict, investigate, reason, by: "llm" }, ...(usage ? { usage } : {}) };
  } catch (err) {
    logger.warn({ err, metric: ev.metric }, "ask-graph: anomaly triage failed — rules verdict stands");
    return { triage: outcome.triage };
  }
}

/**
 * Node: the gate's evidence for the primary metric — profile, the LLM-ranked
 * slice pool (one small call), the multi-level scan (grouped data-service
 * calls), the rules triage and a provisional route. Null when the plan has
 * no scannable primary or the metric is unknown: the rca node then runs
 * exactly as with the flag off.
 */
async function anomalyGate(state: AskGraphStateT, config: LangGraphRunnableConfig): Promise<Update> {
  const emit = emitter(config);
  const plan = withoutDefaultComparison(need(state.plan, "plan"));
  const [primary] = selectRcaTargets(state.question, plan);
  if (!primary?.metric) return { gate: null };
  const metric = `${primary.table}.${primary.metric}`;
  const table = SEMANTIC_LAYER.tables[primary.table];
  const def = table?.metrics.find((m) => m.name === primary.metric);
  const profile = profileMetric(primary.table, primary.metric);
  if (!def || !profile) return { gate: null };
  emit("gate", `anomaly gate v2: profiling ${def.displayName} (${profile.kind}, ${profile.kindSource})`);
  const usage: LlmUsage[] = [];
  // The slice ranking (an LLM call) and the scope data call run concurrently:
  // evaluateGate starts the scope call first and awaits the picks only when
  // it needs them for the slice calls.
  let picksPromise: Promise<{ dimension: string; reason: string }[]> = Promise.resolve([]);
  if (profile.kind !== "level") {
    const pool = candidateSliceDimensions(primary.table, def.name, state.question);
    emit("gate", `ranking ${pool.length} candidate slice dimensions`);
    picksPromise = selectSliceDimensions(state.question, metric, profile, pool).then((sel) => {
      if (sel.usage) usage.push(sel.usage);
      return sel.picks;
    });
  }
  const priorsPromise = getRcaPriors(metric).then((p) => p.material).catch(() => [] as string[]);
  const override = alwaysInvestigate(state.question, def, plan);
  const priors = await priorsPromise;
  const outcome = await evaluateGate({ question: state.question, primary, picks: picksPromise, priors, policy: ASK_GATE_RCA_POLICY, override, namedDay: plan.namedDay ?? null });
  if (outcome) {
    emit(
      "gate",
      `${outcome.evidence.status === "ok" ? `${outcome.evidence.rows.length} evidence rows across ${outcome.evidence.slices.map((s) => s.dimension).join(", ") || "no slices"} (${outcome.evidence.calls} calls, ${outcome.evidence.ms} ms)` : `gate not applicable: ${outcome.evidence.reason}`}`,
    );
  }
  return { gate: outcome, ...(usage.length ? { usage } : {}) };
}

/**
 * Node: the LLM triage on the evidence, then the route. A "not an anomaly"
 * verdict that routes to answer builds the investigation here (the engine's
 * own not-an-anomaly shape, two headline calls, no scans) so the answer
 * narrates the premise check; everything else leaves it to the rca node.
 */
async function anomalyTriage(state: AskGraphStateT, config: LangGraphRunnableConfig): Promise<Update> {
  const emit = emitter(config);
  const outcome = state.gate;
  if (!outcome) return {};
  const plan = withoutDefaultComparison(need(state.plan, "plan"));
  const def = SEMANTIC_LAYER.tables[outcome.evidence.metric.split(".")[0]!]?.metrics.find((m) => m.name === outcome.evidence.metric.split(".")[1]);
  const override = alwaysInvestigate(state.question, def, plan);
  let next = outcome;
  const usage: LlmUsage[] = [];
  if (outcome.evidence.status === "ok" && needsLlmTriage(outcome)) {
    emit("gate", "triage: reading the evidence");
    const t = await triageWithLlm(state.question, outcome);
    if (t.usage) usage.push(t.usage);
    next = withTriage(outcome, t.triage, { policy: ASK_GATE_RCA_POLICY, override });
  } else if (outcome.evidence.status === "ok") {
    emit("gate", "triage: rules verdict stands (nothing ambiguous in the evidence)");
    next = withTriage(outcome, outcome.triage, { policy: ASK_GATE_RCA_POLICY, override });
  }
  emit("gate", `verdict ${next.triage.verdict} → ${next.route.route} (${next.route.reason})`);
  if (next.route.route === "answer") {
    // The subgraph builds the not-an-anomaly investigation (two headline
    // calls, no scans) so the answer narrates the premise check.
    const out = await invokeRcaGraph({ question: state.question, plan, gate: next, steer: false }, config);
    usage.push(...out.usage);
    return { gate: next, investigation: out.investigation, ...(usage.length ? { usage } : {}) };
  }
  return { gate: next, ...(usage.length ? { usage } : {}) };
}

function routeTriage(state: AskGraphStateT): "answer" | "rca" {
  return state.gate?.route.route === "answer" && state.investigation ? "answer" : "rca";
}

/** run_investigation's args: the metric it ran on, however we can name it before/without a result. */
function investigationArgsOf(plan: PlannerResult, investigation: Investigation | null): string {
  if (investigation) return investigation.primaryMetric;
  const first = plan.metricCalls[0];
  return first ? `${first.table}.${first.metric ?? "raw formula"}` : "(no scannable metric)";
}

async function rca(state: AskGraphStateT, config: LangGraphRunnableConfig): Promise<Update> {
  const p = need(state.plan, "plan");
  const step = Math.max(0, state.planAttempts - 1);
  // An investigation already on record for what the user is looking at (the
  // actions dock hands one over — HANDOFF-actions-across-boards §21.6) IS the
  // evidence: narrate from it rather than spend the engine's budget on the
  // same scans again. The route withholds it when the user asked for a fresh
  // run.
  const onRecord = state.options.investigationOnRecord;
  if (onRecord) {
    emitter(config)("rca", "using the investigation already on record for this item");
    return {
      investigation: onRecord,
      trace: [
        {
          step,
          tool: "run_investigation",
          args: investigationArgsOf(p, onRecord),
          ms: 0,
          ok: true,
          note: "reused the investigation already on record for this item — not a fresh run",
          engine: "graph",
        },
      ],
    };
  }
  // Root-cause questions get the RCA engine BEFORE the answer is written —
  // discovery then verification, all deterministic executor work, as the
  // compiled RCA SUBGRAPH (rca-graph.ts) invoked with this node's config so
  // its steps stream as stages. Null when the plan has no scannable primary
  // metric; the review gate's generic deep-dive is the fallback then. With
  // ASK_RCA_STEER=on the subgraph adds the steered drill-down and its LLM
  // usage lands in state like every other call's. The subgraph emits no
  // trace rows itself: this node appends exactly one run_investigation entry
  // per investigation.
  const t0 = Date.now();
  let out: Awaited<ReturnType<typeof invokeRcaGraph>>;
  try {
    out = await invokeRcaGraph(
      { question: state.question, plan: p, gate: state.gate ?? null, steer: ASK_RCA_STEER },
      config,
    );
  } catch (err) {
    // INTEGRATION: call-trace wants the error text on a failed investigation's
    // row, which means the node has to return one. Transient errors still
    // rethrow so TRANSIENT_RETRY retries the node as before; any other throw
    // now records an ok:false row and falls back to the null-investigation
    // path (the review gate's generic deep-dive) instead of failing the run.
    if (isTransient(err)) throw err;
    logger.warn({ err }, "ask-graph: RCA subgraph failed — continuing without an investigation");
    const trace: CallTraceEntry[] = [
      {
        step,
        tool: "run_investigation",
        args: investigationArgsOf(p, null),
        ms: Date.now() - t0,
        ok: false,
        note: `error: ${err instanceof Error ? err.message : String(err)}${state.gate ? ` — anomaly gate v2: verdict ${state.gate.triage.verdict} → ${state.gate.route.route}` : ""}`,
        engine: "graph",
      },
    ];
    return { investigation: null, trace };
  }
  const trace: CallTraceEntry[] = [
    {
      step,
      tool: "run_investigation",
      args: investigationArgsOf(p, out.investigation),
      ms: Date.now() - t0,
      ok: out.investigation !== null,
      note: investigationNoteOf(out.investigation, state.gate),
      engine: "graph",
    },
  ];
  return { investigation: out.investigation, trace, ...(out.usage.length ? { usage: out.usage } : {}) };
}

// ── Router (ASK_ROUTER=on, router.ts) ────────────────────────────────────────

/**
 * The router's trace row — on EVERY run with the flag on, so "how many turns
 * are edits" is a query over ask_llm_run.trace. args = the label; the note
 * names the question type it carries (question-type.ts), or "type none" for a
 * routing label or a failure — the finish check then uses the code rules.
 */
function routeTrace(route: RouteDecision, ms: number): CallTraceEntry {
  const type = routerQuestionType(route);
  return {
    step: 0,
    tool: "route",
    args: route.label,
    ms,
    ok: route.label !== "unknown" || route.by === "off",
    note: clip(route.by === "llm" ? `router · type ${type ?? "none"}: ${route.reason}` : `router not consulted: ${route.reason}`, 300),
    engine: "graph",
  };
}

/**
 * Node: the router — runs IN PARALLEL with loadContext (both fan out from
 * START and join at dispatch). One flash-lite call; never throws, never
 * blocks the answer: any failure is label "unknown", the normal path. A tile
 * turn (the stored plan runs) and the agent header (the engine is chosen)
 * are not sent to the model — the label could change nothing there.
 */
async function router(state: AskGraphStateT): Promise<Update> {
  const { question, options } = state;
  const t0 = Date.now();
  if (options.tilePlan?.metricCalls.length || options.engine === "agent") {
    const route: RouteDecision = {
      label: "unknown",
      reason: options.engine === "agent" ? "the request asked for the agent engine" : "a tile turn re-executes its stored plan",
      by: "off",
    };
    return { route, trace: [routeTrace(route, 0)] };
  }
  try {
    const out = await classifyRoute(question, options.previousAnswer, undefined, options.attachments);
    return { route: out.decision, trace: [routeTrace(out.decision, Date.now() - t0)], ...(out.usage ? { usage: [out.usage] } : {}) };
  } catch (err) {
    // classifyRoute never throws; this is the belt to its braces.
    const route: RouteDecision = { label: "unknown", reason: `router failed: ${err instanceof Error ? err.message : String(err)}`, by: "llm" };
    return { route, trace: [routeTrace(route, Date.now() - t0)] };
  }
}

/**
 * Node: the join after loadContext and router. On an edit_previous label it
 * runs the code guard (router.ts editGuard) — key 2 — and, when that passes
 * too, sets the plan to the previous answer's own calls, so the run goes
 * straight to executeMetrics (fresh data, no planner call). Otherwise a no-op
 * and routeDispatch takes today's loadContext route.
 */
async function dispatch(state: AskGraphStateT, config: LangGraphRunnableConfig): Promise<Update> {
  const out = withEngineChoice(state, await dispatchTurn(state, config));
  // A pushback the guard declined leaves a row, whatever path the turn takes.
  const why = pushbackDeclineReason(state);
  if (!why) return out;
  const declined: CallTraceEntry = { step: 0, tool: "route_agent", args: "pushback", ms: 0, ok: false, note: `pushback: ${why} — the turn plans as usual`, engine: "graph" };
  return { ...out, trace: [declined, ...((out.trace as CallTraceEntry[] | undefined) ?? [])] };
}

/**
 * Ask determinism: a trace row naming the engine the roles rule chose and what
 * decided it — only when the turn is still headed for the planner / composer
 * choice (no skip, agent, proposal or follow-up already took it).
 */
function withEngineChoice(state: AskGraphStateT, out: Update): Update {
  if (!ASK_ROLES || !determinismOn() || !state.route?.roles) return out;
  const next = { ...state, ...(out as Partial<AskGraphStateT>) } as AskGraphStateT;
  if (next.plan || next.agentEntry || next.skippedPlanner || next.proposalTurn || followUpKindOf(next)) return out;
  const row = engineChoiceTrace(state, composeFirst(next));
  return { ...out, trace: [...((out.trace as CallTraceEntry[] | undefined) ?? []), row] };
}

/** dispatch's decision (the order: why → pushback → workflow proposal → edit_previous; the labels are exclusive, so each reaches its own check). */
async function dispatchTurn(state: AskGraphStateT, config: LangGraphRunnableConfig): Promise<Update> {
  // ASK_ROLES (4-Oct-2026, decision 4): a follow-up of the previous answer
  // (modify / check / recompose) goes to the PLANNER with the previous spec —
  // before the why-agent, pushback and edit-skip routes.
  const fu = followUpKindOf(state);
  if (fu) {
    emitter(config)("planning", `a follow-up of the previous answer (${fu}) — the planner reads the previous spec and its result`);
    return { trace: [{ step: 0, tool: "follow_up", args: fu, ms: 0, ok: true, note: `router labelled a ${fu} follow-up — the planner decides with the previous question, spec and result (ASK_ROLES)`, engine: "graph" }] };
  }
  if (whyToAgent(state)) {
    emitter(config)("agent", "a why-question — the agent loop investigates it");
    return {
      agentEntry: "router-why",
      trace: [{ step: 0, tool: "route_agent", args: "why", ms: 0, ok: true, note: "router labelled a why-question — the agent loop investigates it (ASK_ROUTER_WHY_AGENT)", engine: "graph" }],
    };
  }
  if (pushbackToAgent(state)) {
    emitter(config)("agent", "a correction of the previous answer — the agent loop re-checks it");
    return {
      agentEntry: "pushback",
      agentSeed: pushbackPreamble(state.options.previousAnswer!, state.question),
      trace: [{ step: 0, tool: "route_agent", args: "pushback", ms: 0, ok: true, note: "router labelled a correction of the previous answer — the agent loop re-checks it (ASK_AGENT_ON_PUSHBACK)", engine: "graph" }],
    };
  }
  // ASK_WORKFLOW_PROPOSALS: a board / pulse turn — its proposal node runs after
  // executeMetrics, and a pure command skips the planner (a superset of the
  // edit_previous skip below, with the same escape hatch).
  const wp = workflowProposalFor(state);
  if (wp) return proposalDispatch(state, wp, config);
  // ASK_ROLES: a minor edit of the previous answer's custom formula (a window,
  // a filter, the row count) is applied in code and executed — no composer,
  // no planner (spec-edit.ts). A failed edit leaves a trace row and the turn
  // goes on as usual (the composer or the planner).
  const edited = rolesSpecEdit(state, config);
  if (edited?.plan) return edited;
  if (!routedAs(state, "edit_previous")) return edited ?? {};
  const prev = state.options.previousAnswer;
  const verdict = editGuard(state.question, prev, state.options);
  if (!verdict.pass || !prev) {
    return {
      skipGuard: verdict.reason,
      trace: [{ step: 0, tool: "skip_planner", args: "edit_previous", ms: 0, ok: false, note: clip(`guard failed — ${verdict.reason}; the planner runs`, 300), engine: "graph" }],
    };
  }
  const p = planFromPrevious(prev);
  const n = p.metricCalls.length;
  const emit = emitter(config);
  emit("planning", "an edit of the previous answer — reusing its metric calls");
  emit("planned", `edit: re-running the previous answer's ${n} metric call${n === 1 ? "" : "s"} on fresh data`);
  return {
    plan: p,
    causal: false,
    skippedPlanner: true,
    skipGuard: verdict.reason,
    trace: [{ step: 0, tool: "skip_planner", args: `${n} previous call${n === 1 ? "" : "s"}`, ms: 0, ok: true, note: clip(`edit_previous + guard passed (${verdict.reason}) — planQuestion skipped`, 300), engine: "graph" }],
  };
}

function routeDispatch(state: AskGraphStateT): "planQuestion" | "agent" | "executeMetrics" | "compose" {
  if (state.agentEntry === "router-why" || state.agentEntry === "pushback") return "agent";
  // A structural board edit (ASK_WORKFLOW_PROPOSALS) has an empty plan: nothing
  // to execute, straight on to its proposal node.
  if (state.proposalTurn?.mode === "structural") return "executeMetrics";
  if (state.skippedPlanner) return "executeMetrics";
  // ASK_ROLES: a follow-up (modify / check / recompose) is the planner's.
  if (followUpKindOf(state)) return "planQuestion";
  const engine = routeEngine(state);
  // ASK_ROLES: the router judged no registered metric an exact fit → the
  // metric composer first (it falls back to the planner when it cannot compose).
  if (engine === "planQuestion" && composeFirst(state)) return "compose";
  return engine;
}

// ── Roles (ASK_ROLES=on; router-roles.ts, composer.ts, spec-edit.ts) ─────────

/** The router's reading, when ASK_ROLES is on and the router gave one. */
function rolesReadingOf(state: AskGraphStateT): RolesReading | undefined {
  return ASK_ROLES ? state.route?.roles : undefined;
}

/**
 * The follow-up kind the planner takes (follow-up.ts), or undefined: ASK_ROLES
 * on, the router read a modify / check / recompose follow-up, there IS a
 * previous answer with executed calls, and the turn is not a tile, an
 * attachment or the agent header. A presentation edit the edit_previous skip
 * already serves stays there unless the user is checking a figure.
 */
export function followUpKindOf(state: Pick<AskGraphStateT, "route" | "options">): Exclude<FollowUpKind, "trivial_edit"> | undefined {
  const kind = ASK_ROLES ? state.route?.roles?.followUp : undefined;
  if (!kind || kind === "trivial_edit") return undefined;
  const o = state.options;
  if (!o.previousAnswer?.lastMetricCalls.length || o.tilePlan?.metricCalls.length || o.attachments?.length || o.engine === "agent") return undefined;
  if (state.route?.label === "edit_previous" && kind !== "check") return undefined;
  return kind;
}

/**
 * Whether this turn may go to the metric composer at all: once per turn, never
 * for a tile plan, the agent header, an attachment, a turn another role owns
 * (a why-question's RCA, a board / pulse proposal, an edit skip, a pushback).
 */
export function composeEligible(state: AskGraphStateT): boolean {
  if (!ASK_ROLES || state.composed) return false;
  const o = state.options;
  if (o.tilePlan?.metricCalls.length || o.engine === "agent" || o.attachments?.length) return false;
  if (state.agentEntry || state.proposalTurn || state.skippedPlanner) return false;
  const label = state.route?.label;
  // A follow-up the planner took may hand its formula to the composer (recompose).
  if (followUpKindOf(state)) return label !== "board_edit" && label !== "pulse";
  // A why-question about a CHANGE is the RCA's; one the reading says is about a level is not.
  const rcaWhy = label === "why" && state.route?.roles?.driver === "change";
  return !rcaWhy && label !== "board_edit" && label !== "pulse" && label !== "edit_previous" && label !== "pushback";
}

/**
 * The router read a near / none fit → the composer before the planner. A
 * near fit on a CHANGE driver stays with the planner: "what drove the change"
 * is topKByChange plus the two periods' totals, registered grammar the planner
 * plans well (J17: the composer computed the totals and missed the product
 * drivers; the planner path got all three parts exact).
 */
function composeFirst(state: AskGraphStateT): boolean {
  const r = rolesReadingOf(state);
  if (!r || !composeEligible(state) || followUpKindOf(state)) return false;
  // Ask determinism (7-Oct-2026, ask-determinism.ts): the sampled `driver` no
  // longer picks the engine — J17 ("Our September sales grew…") went planner on
  // driver "change" and composer on "level" from the same prompt. A comparison
  // or why-shaped question is the planner's; the composer goes first only on
  // fit "none". ASK_DETERMINISM=off restores the rule above.
  if (determinismOn()) return composeFirstDeterministic(r, plannerShape({ question: state.question, route: state.route }));
  return r.fit === "none" || (r.fit === "near" && r.driver !== "change");
}

/** The trace row that says which engine the routing rule chose, and why (ASK_ROLES + ASK_DETERMINISM). */
export function engineChoiceTrace(state: Pick<AskGraphStateT, "question" | "route">, compose: boolean): CallTraceEntry {
  const r = state.route?.roles;
  const shape = plannerShape({ question: state.question, route: state.route });
  return {
    step: 0,
    tool: "engine_choice",
    args: compose ? "composer" : "planner",
    ms: 0,
    ok: true,
    note: clip(`fit ${r?.fit ?? "none read"} · ${shape.by}${state.route?.fallback ? ` · router ${state.route.fallback}` : ""} — ${compose ? "the composer goes first (fit none, not comparison/why-shaped)" : "the planner plans it"}`, 300),
    engine: "graph",
  };
}

/** dispatch's spec-edit branch: the router named an edit and the previous answer had one custom formula. */
function rolesSpecEdit(state: AskGraphStateT, config: LangGraphRunnableConfig): Update | null {
  const r = rolesReadingOf(state);
  const prevCall = previousComposedCall(state.options.previousAnswer?.lastMetricCalls);
  if (!r?.edit || !prevCall?.derived || state.options.tilePlan?.metricCalls.length || state.options.attachments?.length) return null;
  const applied = applySpecEdit(prevCall.derived, r.edit);
  if ("error" in applied) {
    return { trace: [{ step: 0, tool: "spec_edit", args: clip(JSON.stringify(r.edit), 200), ms: 0, ok: false, note: clip(`edit not applied in place — ${applied.error}`, 300), engine: "graph" }] };
  }
  const call: MetricCall = { ...prevCall, derived: applied.spec };
  emitter(config)("planning", `an edit of the previous custom formula (${applied.note}) — executing it directly`);
  const p: PlannerResult = {
    intent: "question",
    tables: [],
    metrics: [],
    metricCalls: [call],
    invalidRefs: [],
    closestMetrics: [],
    subQuestions: [],
    matchedRegistryId: null,
    matchReason: `edit of the previous custom formula: ${applied.note}`,
    contract: [],
    reading: r,
  };
  return {
    plan: p,
    causal: false,
    skippedPlanner: true,
    skipGuard: `spec edit: ${applied.note}`,
    composerInfo: { status: "edited", definition: applied.spec.definition, reason: applied.note },
    trace: [{ step: 0, tool: "spec_edit", args: clip(JSON.stringify(r.edit), 200), ms: 0, ok: true, note: clip(`custom formula edited in code (${applied.note}) — composer and planner skipped`, 300), engine: "graph" }],
  };
}

/**
 * Node: the metric composer (composer.ts) — an agent loop over the existing
 * custom-metric machinery, its model chosen by the router's difficulty. Its
 * executed results are the evidence; the plan is built from them, carrying
 * the router's reading. A failed compose hands the turn to the planner.
 */
async function compose(state: AskGraphStateT, config: LangGraphRunnableConfig): Promise<Update> {
  const emit = emitter(config);
  const o = state.options;
  const reading = rolesReadingOf(state);
  const model = composerModelFor(reading?.difficulty);
  const memoryContext = [o.durableMemory, o.summary, o.activeContext].filter(Boolean).join("\n\n") || undefined;
  const prevComposed = previousComposedCall(o.previousAnswer?.lastMetricCalls);
  const note = state.plan?.needsComposer
    ? `the planner found no registered metric that answers it: ${state.plan.needsComposer}`
    : reading?.differs
      ? `the nearest registered metric differs: ${reading.differs}`
      : undefined;
  emit("planning", `the metric composer builds this from the closest registered metric (fit: ${reading?.fit ?? "planner"}, model ${model})`);
  const t0 = Date.now();
  const out = await runComposer({
    question: state.question,
    ...(reading ? { reading } : {}),
    ...(memoryContext ? { memoryContext } : {}),
    ...(prevComposed && (reading?.edit || followUpKindOf(state) === "recompose") ? { previousComposed: prevComposed } : {}),
    ...(note ? { note } : {}),
    model,
    exec: { uploads: state.uploadTables, owner: o.usageContext?.userId, question: state.question },
    emit,
  });
  const head: CallTraceEntry = {
    step: 0,
    tool: "compose",
    args: `${reading?.fit ?? "planner"} fit · ${out.model ?? model}`,
    ms: Date.now() - t0,
    ok: out.status === "composed",
    note: clip(
      `${out.reason}; ${out.turns} turn${out.turns === 1 ? "" : "s"}, ${out.toolCalls} tool call${out.toolCalls === 1 ? "" : "s"}, ${out.rejections} rejected, stop ${out.stop}${out.modelSwitches?.length ? `; whole attempt restarted on ${out.model} after ${out.modelSwitches.map((m) => m.from).join(", ")} failed` : ""}`,
      300,
    ),
    engine: "graph",
  };
  const usage = out.usage.length ? { usage: out.usage } : {};
  const info = { status: out.status, ...(out.mode ? { mode: out.mode } : {}), ...(out.basedOn ? { basedOn: out.basedOn } : {}), ...(out.definition ? { definition: out.definition } : {}), model: out.model ?? model, reason: out.reason };
  if (out.status === "failed") {
    emit("planning", `the composer could not build it (${out.reason}) — the planner takes the question`);
    return { composed: "failed", composeNote: out.reason, composerInfo: info, trace: [head, ...out.trace], ...usage };
  }
  // round 7 (fix7 J20): the composer's contract is a checklist — figures it quotes (a low-volume row "highest") never steer the answer
  const contract = contractWithoutFigures([...out.contract, ...(out.notAvailable ? [`${out.notAvailable} — not computable from the data; say so`] : [])]).slice(0, 8);
  // ASK_ROLES (J20 round 3): a custom formula ordered by a per-X measure the
  // question did not ask for (first-order only) is re-ordered by its reading.
  const ordered = ASK_ROLES ? askedOrder(readingOrder(out.results, state.question), tableReadingOf(state)) : out.results;
  // Batch-3 (f03): a "which products / categories" question the composer answered without that
  // breakdown gets one deterministic query at the grain before the answer (breakdown-fallback.ts).
  const fb = ASK_ROLES
    ? await withBreakdownFallback({ question: state.question, prior: state.gathered, results: ordered, edge: currentFreshness()?.lastDay ?? null, exec: { uploads: state.uploadTables, owner: o.usageContext?.userId } })
    : { results: ordered };
  if (fb.note) emit("planning", fb.note);
  // Batch-4 (j5): the no-code baseline beside "which code brings the best customers" (comparison-side.ts).
  const based = ASK_ROLES ? await withBaseline({ results: fb.results, exec: { uploads: state.uploadTables, owner: o.usageContext?.userId } }) : { results: fb.results };
  if (based.note) emit("planning", based.note);
  const results = based.results;
  const fbTrace: CallTraceEntry[] = fb.call ? [{ step: 0, tool: "run_metric", args: clip(`breakdown fallback: ${fb.note ?? ""}`, 200), ms: 0, ok: true, engine: "graph" }] : [];
  const reused = results.filter((r) => r.call.metric).map((r) => ({ table: r.call.table, metricName: r.call.metric! }));
  const p: PlannerResult = {
    intent: "question",
    tables: [...new Set(results.map((r) => r.call.table))],
    metrics: reused,
    metricCalls: results.map((r) => r.call),
    invalidRefs: [],
    closestMetrics: (reading?.candidates ?? []).map((c) => `${c.table}.${c.metric}`),
    subQuestions: [],
    matchedRegistryId: null,
    matchReason: clip(`metric composer: ${out.mode ?? "composed"}${out.basedOn ? ` from ${out.basedOn}` : ""} — ${out.definition ?? ""}`, 300),
    contract,
    ...(reading ? { reading } : {}),
  };
  emit("planned", `composer: ${out.mode ?? "composed"} · ${results.length} result${results.length === 1 ? "" : "s"}`);
  return {
    composed: "composed",
    composerInfo: info,
    plan: p,
    causal: false,
    planAttempts: Math.max(1, state.planAttempts),
    lastBatchPlanError: false,
    gathered: results,
    trace: [head, ...out.trace, ...fbTrace],
    ...usage,
  };
}

/** What the answer table reads of the turn: the question, and the router's reading of the measure. */
function tableReadingOf(state: AskGraphStateT): AnswerTableReading {
  // the plan's reading first — the one the answer prompt's table was built with (pipeline-steps writeAnswerStep)
  return { question: state.question, measure: (ASK_ROLES ? state.plan?.reading?.measure : undefined) ?? rolesReadingOf(state)?.measure, type: state.route?.label };
}

/** The answer-shaping findings (ASK_ROLES), each marked as repaired in code at finalize. */
function shapingFindings(answer: string, tableData: AskResult["tableData"], question: string, gathered: AskGraphStateT["gathered"], reading?: AnswerTableReading): string[] {
  // ASK_ANSWER_TABLE: the table is built in code, so the table checks have
  // nothing to find; what is left is a low-volume lead and a superlative that
  // does not name the computed winner.
  const built = ASK_ANSWER_TABLE && reading ? answerTableFor(gathered, reading) : null;
  // round 6 (fix6 J20): a formula column whose name claims a total but counts first orders (or the reverse) — relabelled in the table
  const labels = ASK_ANSWER_TABLE ? labelFindings(gathered).map((f) => `${f} (relabelled in code)`) : [];
  if (built) return [...labels, ...[...lowVolumeLeadFindings(answer, gathered), ...winnerFindings(answer, built, gathered)].map((f) => `${f} (repaired in code)`)];
  return [
    ...labels,
    ...[
      ...lowVolumeLeadFindings(answer, gathered),
      ...breakdownFindings(answer, tableData, question, gathered),
      ...droppedRowFindings(answer, tableData, gathered, question),
      ...superlativeFindings(answer, tableData, gathered),
    ].map((f) => `${f} (repaired in code)`),
  ];
}

/** After the composer: its results go to the answer; a failed compose goes to the planner (once), or answers with what the planner had. */
function routeCompose(state: AskGraphStateT): "answer" | "planQuestion" {
  if (state.composed === "composed") return "answer";
  return state.planAttempts === 0 ? "planQuestion" : "answer";
}

/**
 * The routed graph's executeMetrics edge: routeExecute, plus ASK_ROLES's
 * second door to the composer — the planner said no registered metric
 * answers the question as read (needsComposer) and its plan ran clean.
 */
function routeExecuteRouted(state: AskGraphStateT): ReturnType<typeof routeExecute> | "compose" {
  const next = routeExecute(state);
  if (next === "answer" && state.plan?.needsComposer && !state.lastBatchPlanError && composeEligible(state)) return "compose";
  return next;
}

/** The answer's own net on a skipped turn: its draft asked for new data → discard it, plan properly. */
function routeAnswer(state: AskGraphStateT): "validate" | "overturnSkip" {
  return state.skippedPlanner && state.pendingOverturn ? "overturnSkip" : "validate";
}

/** The validator's net on a skipped turn: findings that mean the data is missing (not the wording) → plan properly. */
function validatorOverturn(state: AskGraphStateT): string | null {
  if (!state.skippedPlanner) return null;
  return validatorOverturnReason(state.passes >= 2 ? state.residualFindings : state.findings);
}

/**
 * Node: a skipped turn goes back to the planner — ONCE (skippedPlanner is
 * false afterwards, and only dispatch ever sets it). The draft is discarded;
 * the review state is reset so the planned answer gets the full gate; the
 * reason reaches planQuestion as its retry context. The reused calls' results
 * stay in `gathered` (real, labelled data the new plan may reuse).
 */
async function overturnSkip(state: AskGraphStateT): Promise<Update> {
  const by: SkipOverturn = state.pendingOverturn ? "answer" : "validator";
  const reason = state.pendingOverturn?.reason ?? validatorOverturn(state) ?? "the reused data could not answer this";
  return {
    skippedPlanner: false,
    skipOverturned: by,
    overturnReason: reason,
    passes: 0,
    findings: [],
    wantsDepth: false,
    deepDived: false,
    residualFindings: [],
    designFindings: [],
    designRevised: false,
    localizedRewritten: false,
    recheckBase: null,
    // The reused answer no longer backs this turn (the planner's calls will).
    ...(state.proposalReuse ? { proposalReuse: undefined } : {}),
    trace: [{ step: 0, tool: "skip_overturned", args: by, ms: 0, ok: true, note: clip(reason, 300), engine: "graph" }],
  };
}

// ── Workflow proposals (ASK_WORKFLOW_PROPOSALS=on, workflow-proposals.ts) ────

/**
 * This turn's proposal decision, or undefined (flag off, the agent header, or
 * a turn that is neither a board/pulse label nor a board/tile/pulse-page ask).
 * dispatch records it on state; the plain graph (no dispatch) recomputes it —
 * the same pure function of the question, the label and the options.
 */
function workflowProposalFor(state: AskGraphStateT): WorkflowProposalTurn | undefined {
  if (!ASK_WORKFLOW_PROPOSALS) return undefined;
  if (state.proposalTurn) return state.proposalTurn;
  return decideWorkflowProposal({
    question: state.question,
    ...(state.route?.by === "llm" ? { label: state.route.label } : {}),
    causal: isCausalTurn({ question: state.question, route: state.route }) || routerTypeIs(state, "comparison"),
    options: state.options,
  });
}

/** A structural board edit's plan: no calls — a remove / move needs no data. */
function structuralPlan(): PlannerResult {
  return {
    intent: "board",
    tables: [],
    metrics: [],
    metricCalls: [],
    invalidRefs: [],
    closestMetrics: [],
    subQuestions: [],
    matchedRegistryId: null,
    matchReason: "a structural board edit (remove / move a tile) — no data needed",
    contract: [],
  };
}

/**
 * dispatch's proposal branch. structural → an empty plan, straight to
 * executeMetrics (nothing runs) and the proposal node; reuse → the tile's
 * stored plan or the previous answer's calls, re-executed with no planner
 * (skippedPlanner, so the escape hatch applies as to an edit skip); plan →
 * the normal route to the planner.
 */
function proposalDispatch(state: AskGraphStateT, wp: WorkflowProposalTurn, config: LangGraphRunnableConfig): Update {
  const emit = emitter(config);
  const decided: CallTraceEntry = {
    step: 0,
    tool: "workflow_proposal",
    args: `${wp.node} · ${wp.mode}`,
    ms: 0,
    ok: true,
    note: clip(`${wp.origin} origin — ${wp.reason}`, 300),
    engine: "graph",
  };
  if (wp.mode === "structural") {
    emit("planning", "a board edit that moves or removes a tile — no data needed");
    return { plan: structuralPlan(), causal: false, proposalTurn: wp, trace: [decided] };
  }
  const reuse = wp.mode === "reuse" ? reuseSource(state.options) : undefined;
  if (!reuse) return { proposalTurn: wp, trace: [decided] };
  const p = reuse.from === "tile" ? tileEditPlan(reuse.prev.lastMetricCalls, reuse.prev.question) : planFromPrevious(reuse.prev);
  const n = p.metricCalls.length;
  emit("planning", reuse.from === "tile" ? "an edit of this tile — reusing its stored plan" : "an edit of the previous answer — reusing its metric calls");
  emit("planned", `edit: re-running ${reuse.from === "tile" ? "the tile's" : "the previous answer's"} ${n} metric call${n === 1 ? "" : "s"} on fresh data`);
  return {
    plan: p,
    causal: false,
    skippedPlanner: true,
    skipGuard: wp.reason,
    proposalTurn: wp,
    proposalReuse: reuse.prev,
    trace: [
      decided,
      { step: 0, tool: "skip_planner", args: `${n} ${reuse.from === "tile" ? "tile" : "previous"} call${n === 1 ? "" : "s"}`, ms: 0, ok: true, note: clip(`${wp.node} ${wp.mode} (${wp.reason}) — planQuestion skipped`, 300), engine: "graph" },
    ],
  };
}

/**
 * The originating analytic question on a COMMAND turn — what a card made on it
 * is about: the reused answer's (a tile's stored plan, the previous answer),
 * the tile's own when its stored plan ran, or the previous answer's when the
 * router called the turn an edit / board / pulse command and the message
 * names nothing new. Undefined = the turn's own question.
 */
function cardSourceQuestion(state: AskGraphStateT): string | undefined {
  const o = state.options;
  if (state.proposalReuse) return state.proposalReuse.question;
  if (state.skippedPlanner && o.previousAnswer) return o.previousAnswer.question;
  if (o.tilePlan?.metricCalls.length && state.plan?.matchReason.startsWith("tile edit")) return o.tilePlan.sourceQuestion ?? undefined;
  const prev = o.previousAnswer;
  const command = routerTypeIs(state, "board_edit") || routerTypeIs(state, "pulse") || routedAs(state, "edit_previous");
  if (prev?.question && command && isPureCommand(state.question, prev, routerTypeIs(state, "pulse") ? "draftPulse" : "proposeCard", o).pass) return prev.question;
  return undefined;
}

/** finalizeStep's card question, when the turn is a command (cardSourceQuestion); empty otherwise. */
function cardQuestionOpts(state: AskGraphStateT): { cardQuestion?: string } {
  const q = cardSourceQuestion(state);
  return q ? { cardQuestion: q } : {};
}

/** The proposal onto the plan (finalizeStep writes it onto the result, as for the agent's tools) and its trace row. */
function withProposal(state: AskGraphStateT, p: PlannerResult, proposal: AgentProposal, t0: number): Update {
  const plain = p.intent === "question" || p.intent === "table";
  const intent = plain ? (proposal.kind === "board" ? "board" : "pulse") : p.intent;
  const where =
    proposal.kind === "board"
      ? proposal.boardProposal
        ? `${proposal.boardProposal.action} on ${proposal.boardProposal.boardSlug ?? "(the board picker)"}${proposal.boardProposal.targetTitle ? ` → "${proposal.boardProposal.targetTitle}"` : ""}`
        : proposal.action
      : proposal.pulseProposal
        ? `${proposal.pulseProposal.action} on pulse ${proposal.pulseProposal.pulseId}`
        : `${proposal.action}${proposal.registryId ? ` ${proposal.registryId}` : ""}`;
  return {
    plan: { ...p, intent, proposal },
    trace: [
      {
        step: Math.max(0, state.planAttempts - 1),
        tool: proposal.tool,
        args: proposal.action,
        ms: Date.now() - t0,
        ok: proposal.attachable,
        note: clip(proposal.attachable ? where : `not attachable: ${proposal.errors.join("; ")}`, 300),
        engine: "graph",
      },
    ],
  };
}

/** Node: the workflow's propose_card — the same code the agent's tool runs, arguments built in code (workflow-proposals.ts). */
async function proposeCardNode(state: AskGraphStateT, config: LangGraphRunnableConfig): Promise<Update> {
  const t0 = Date.now();
  const p = need(state.plan, "plan");
  const turn = need(workflowProposalFor(state), "proposal decision");
  emitter(config)("proposing", turn.mode === "structural" ? "proposing the board edit" : "building the card from the gathered results");
  const sourceQuestion = cardSourceQuestion(state);
  const deps = boardDepsForUser(state.options.usageContext?.userId);
  const proposal = await workflowProposeCard({
    question: state.question,
    plan: p,
    gathered: state.gathered,
    turn,
    options: state.options,
    ...(deps ? { deps } : {}),
    ...(state.proposalReuse ? { reuse: state.proposalReuse } : {}),
    ...(sourceQuestion ? { sourceQuestion } : {}),
  });
  return { ...withProposal(state, p, { ...proposal, final: true }, t0), proposalTurn: turn };
}

/** Node: the workflow's draft_pulse — the same code the agent's tool runs. */
async function draftPulseNode(state: AskGraphStateT, config: LangGraphRunnableConfig): Promise<Update> {
  const t0 = Date.now();
  const p = need(state.plan, "plan");
  const turn = need(workflowProposalFor(state), "proposal decision");
  emitter(config)("proposing", "drafting the pulse card from the gathered results");
  const sourceQuestion = cardSourceQuestion(state);
  const deps = boardDepsForUser(state.options.usageContext?.userId);
  const proposal = await workflowDraftPulse({
    question: state.question,
    plan: p,
    gathered: state.gathered,
    turn,
    options: state.options,
    ...(deps ? { deps } : {}),
    ...(state.proposalReuse ? { reuse: state.proposalReuse } : {}),
    ...(sourceQuestion ? { sourceQuestion } : {}),
  });
  return { ...withProposal(state, p, { ...proposal, final: true }, t0), proposalTurn: turn };
}

// ── Agent engine nodes (agent-engine.ts) ─────────────────────────────────────

/**
 * Which engine gathers the evidence. The agent loop is opt-in per request
 * (`options.engine`, from the x-ask-engine header). A tile-edit turn goes
 * to it too when the request asked for the agent (agent write-tools spec
 * §2.2 step 3): the tile's stored plan is seeded as evidence e0… and
 * propose_card re-arranges the tile's figures without an executor call. On
 * the workflow engine a tile turn still takes the planner path (the stored
 * plan re-executes) — unchanged, and a board tile refresh never sends the
 * header. With ASK_ROUTER on, a board_edit label hands the turn to the agent
 * too (boardEditHandoff).
 */
function routeEngine(state: AskGraphStateT): "planQuestion" | "agent" {
  if (state.options.engine === "agent") return "agent";
  if (boardEditHandoff(state)) return "agent";
  return "planQuestion";
}

/**
 * Spec §8, behind ASK_ROUTER: the router said board_edit AND the ask edits a
 * board or tile (the route's editTarget) OR the previous answer carried an
 * attachable card → the agent, which has propose_card. The label alone
 * never hands over (a plain question labelled board_edit plans as before),
 * and a tile turn is never labelled — the router does not consult the model
 * on one — so the edit skip still never takes a tile turn, flag on or off.
 */
function boardEditHandoff(state: AskGraphStateT): boolean {
  // ASK_WORKFLOW_PROPOSALS: the workflow makes the proposal itself (hybrid:
  // the workflow first); the agent stays the fallback, not the board door.
  if (ASK_WORKFLOW_PROPOSALS || !routerTypeIs(state, "board_edit")) return false;
  const kind = state.options.editTarget?.kind;
  return kind === "board" || kind === "tile" || state.options.previousAnswer?.boardCardAttachable === true;
}

type AgentGoto = "agentTools" | "answer" | "agent" | "validate";

/**
 * One LLM turn of the loop. The MODEL names the next node: a tool call goes
 * to agentTools, finish (or the budget, or a second text-only reply) goes to
 * answer, and a text-only reply is nudged once by looping back here. This is
 * the Command-routed node the workflow deliberately never had — the graph
 * declares the three doors (`ends`), the model picks one.
 */
async function agent(state: AskGraphStateT, config: LangGraphRunnableConfig): Promise<Command<unknown, Update, AgentGoto>> {
  const emit = emitter(config);
  // How the loop was entered. Via the header there is no plan yet; via the
  // recovery route (routeExecute) the planner's plan and its rejected calls
  // are already in state, and the loop starts from that ledger.
  // Via the router's two-key handoff (ASK_ROUTER) only the first plan ran.
  // A board_edit handoff (boardEditHandoff) enters before any plan, via the router.
  const agentEntry =
    state.agentEntry ??
    (!state.plan ? (state.options.engine !== "agent" && boardEditHandoff(state) ? "router" : "header") : routerHandoff(state) ? "router" : "recovery");
  // planAttempts: 1 via the header keeps the ledger's "went round once"
  // reading true; via recovery the two planner attempts really happened.
  const planAttempts = Math.max(1, state.planAttempts);
  // finish was sent in the same step as the calls agentTools just ran: the
  // ledger now holds their evidence, so finish on it — no model turn.
  if (state.agentPendingFinish) {
    // The finish guard (ASK_AGENT_VERIFY), as in agentTurn: the calls sent
    // beside finish have landed, so the coverage is checked against the merged
    // ledger. The first failure answers finish with the problems (inside the
    // tool-reply turn the model has not read yet) and the loop takes a turn.
    // The type rule (finish-types.ts) reads the router's label, the data edge a
    // named day resolves against, and the turn's proposal.
    const routeLabel = routeLabelOf(state);
    const dataEdge = ASK_AGENT_VERIFY && state.agentContract && !state.agentContract.causal ? await latestDataDay() : null;
    const check = ASK_AGENT_VERIFY
      ? checkFinishCoverage(state.agentContract, state.agentPendingFinish, state.gathered, state.investigation, {
          premise: state.agentPremise,
          question: state.question,
          ...(routeLabel ? { routeLabel } : {}),
          dataEdge,
          ...(state.agentProposal ? { proposal: state.agentProposal } : {}),
          ...(state.boardReads ? { boardsRead: (state.options.boardIndex ?? []).filter((e) => alreadyReadBoard(state.boardReads, e)).map((e) => e.slug) } : {}),
        })
      : undefined;
    if (check && !check.ok && !state.agentFinishRejected) {
      emit("agent", `finish rejected: ${rejectionSummary(check)} — gathering again`);
      return new Command({
        goto: "agent",
        update: {
          agentContents: answerFinish(state.agentContents ?? [], finishRejectionReply(check)),
          agentPendingFinish: undefined,
          agentFinishRejected: state.agentFinishRejected + 1,
          agentEntry,
          trace: finishTraceRows(state.agentToolCalls, "rejected", check),
        },
      });
    }
    const { plan, causal, coverage } = planFromLedger(
      { question: state.question, options: state.options, ledger: state.gathered, investigation: state.investigation, contract: state.agentContract, proposal: state.agentProposal },
      state.agentPendingFinish,
      "finished",
      check,
    );
    emit("planned", `agent finished: intent ${plan.intent} · ${plan.metricCalls.length} evidence call${plan.metricCalls.length === 1 ? "" : "s"}`);
    // Guard 2: agent-gathered results reach the answer as supporting context, never as causes.
    const supporting = markSupportingEvidence(state.gathered, { causal, investigation: state.investigation });
    return new Command({
      goto: "answer",
      update: {
        agentPendingFinish: undefined,
        agentStop: "finished",
        plan,
        causal,
        planAttempts,
        agentCoverage: coverage,
        agentEntry,
        ...(supporting ? { gathered: supporting } : {}),
        ...(check && !check.ok ? { trace: finishTraceRows(state.agentToolCalls, "accepted", check) } : {}),
      },
    });
  }
  // How many planner attempts the executor rejected: one on the router's
  // handoff and on ASK_AGENT_RECOVERY_AFTER=1's first-rejection route, two on
  // the default recovery route (which always has both attempts behind it).
  const rejectedOnce = agentEntry === "router" || (agentEntry === "recovery" && state.planAttempts < MAX_PLAN_ATTEMPTS);
  // An entry that brings its own seed (pushback) uses it; otherwise the
  // recovery seed, exactly as before.
  const recovery = state.agentContents
    ? undefined
    : (state.agentSeed ??
      (agentEntry !== "header" && agentEntry !== "router-why" ? recoveryPreamble(state.gathered, { attempts: rejectedOnce ? 1 : 2 }) : undefined));
  if (recovery) {
    const okCount = state.gathered.filter((r) => r.status === "ok").length;
    const had = `${okCount} result${okCount === 1 ? "" : "s"} already gathered`;
    emit(
      "agent",
      agentEntry === "pushback"
        ? "the user corrected the previous answer — the agent re-checks it from that answer's calls"
        : agentEntry === "gaps"
          ? `the revised answer still left requested items without evidence — the agent takes over with ${had}`
          : agentEntry === "unavailable"
            ? `the answer marked part of the question not available — the agent tries once more with ${had}`
          : agentEntry === "router"
        ? `the router flagged this as needing data a plan may not cover and the first plan was rejected — the agent takes over with ${had}`
        : rejectedOnce
          ? `the planner's calls were rejected — the agent takes over with ${had} (ASK_AGENT_RECOVERY_AFTER=1)`
          : `the planner's calls were rejected twice — the agent takes over with ${had}`,
    );
  }
  const out = await agentTurn({
    question: state.question,
    options: state.options,
    storeList: need(state.storeList, "storeList"),
    contents: state.agentContents,
    turns: state.agentTurns,
    toolCalls: state.agentToolCalls,
    nudged: state.agentNudged,
    ledger: state.gathered,
    investigation: state.investigation,
    contract: state.agentContract,
    ...(state.agentProposal ? { proposal: state.agentProposal } : {}),
    ...(state.uploadTables?.length ? { uploadTables: state.uploadTables } : {}),
    ...(recovery ? { recovery } : {}),
    // ASK_AGENT_VERIFY: the finish guard's count, and the re-entry's budget.
    ...(ASK_AGENT_VERIFY ? { finishRejected: state.agentFinishRejected } : {}),
    ...(ASK_AGENT_VERIFY && state.agentPremise ? { premise: state.agentPremise } : {}),
    ...(ASK_AGENT_VERIFY && routeLabelOf(state) ? { routeLabel: routeLabelOf(state) } : {}),
    ...(state.agentTurnLimit !== undefined ? { maxTurns: state.agentTurnLimit } : {}),
    ...(state.agentToolCallLimit !== undefined ? { maxToolCalls: state.agentToolCallLimit } : {}),
    // Ask determinism: after the first turn the loop runs on the model that served it, pinned.
    ...(determinismOn() && state.agentModel ? { model: state.agentModel } : {}),
    emit,
  });
  // The turns after the validator re-entry are metered as "agent-reentry",
  // so the ledger shows what the second gathering pass cost.
  const turnUsage = out.usage && state.agentReentered ? { ...out.usage, node: "agent-reentry" } : out.usage;
  const pinModel = determinismOn() && !state.agentModel ? servedModelOf(turnUsage) : undefined;
  const usage = { ...(turnUsage ? { usage: [turnUsage] } : {}), ...(pinModel ? { agentModel: pinModel } : {}) };
  if (out.kind === "rejected") {
    return new Command({
      goto: "agent",
      update: {
        agentContents: out.contents,
        agentTurns: state.agentTurns + 1,
        agentFinishRejected: state.agentFinishRejected + 1,
        agentEntry,
        trace: finishTraceRows(state.agentToolCalls, "rejected", out.check),
        ...usage,
      },
    });
  }
  if (out.kind === "tools") {
    return new Command({
      goto: "agentTools",
      update: {
        agentContents: out.contents,
        agentPending: out.calls,
        agentPendingFinish: out.pendingFinish,
        agentTurns: state.agentTurns + 1,
        agentEntry,
        ...usage,
      },
    });
  }
  if (out.kind === "nudge") {
    return new Command({
      goto: "agent",
      update: { agentContents: out.contents, agentTurns: state.agentTurns + 1, agentNudged: true, agentEntry, ...usage },
    });
  }
  // finish — the answer node reads `plan`, `gathered` and `investigation`
  // exactly as it does after the planner path. Guard 2: on a causal turn the
  // agent's own results are handed over as supporting context, not causes.
  const supporting = markSupportingEvidence(state.gathered, { causal: out.causal, investigation: state.investigation });
  return new Command({
    goto: "answer",
    update: {
      ...(supporting ? { gathered: supporting } : {}),
      agentContents: out.contents,
      agentTurns: state.agentTurns + (out.stop === "budget" ? 0 : 1),
      agentStop: out.stop,
      agentCoverage: out.coverage,
      agentEntry,
      plan: out.plan,
      causal: out.causal,
      planAttempts,
      ...(out.failedCheck ? { trace: finishTraceRows(state.agentToolCalls, "accepted", out.failedCheck) } : {}),
      ...usage,
    },
  });
}

/** The router's label when the model produced one — the type rule reads its question type first (finish-types.ts → question-type.ts). */
function routeLabelOf(state: AskGraphStateT): string | undefined {
  return state.route?.by === "llm" ? state.route.label : undefined;
}

/**
 * The finish guard's trace rows: the `finish` row, plus — when the question
 * type's rule failed — a `finish_check` row naming the type, whether the
 * router or the code rules decided it (question-type.ts), and the reason
 * (args "<type> rejected|accepted", note "<type> · type from router|fallback
 * (<by>): <problems>"), so "which question types get sent back, and why" is a
 * query over ask_llm_run.trace.
 */
function finishTraceRows(step: number, verdict: "rejected" | "accepted", check: FinishCheck): CallTraceEntry[] {
  const t = check.typeCheck;
  if (!t) return [finishTrace(step, verdict, check)];
  return [
    finishTrace(step, verdict, check),
    {
      step,
      tool: "finish_check",
      args: `${t.type} ${verdict}`,
      ms: 0,
      ok: verdict === "accepted",
      note: clip(`${t.type} · type from ${t.source} (${t.by}): ${t.problems.join("; ")}`, 300),
      engine: "agent",
    },
  ];
}

/** The finish guard's trace row (ASK_AGENT_VERIFY): a finish sent back, or a second failing finish accepted with items not established / no investigation. */
function finishTrace(step: number, verdict: "rejected" | "accepted", check: FinishCheck): CallTraceEntry {
  const items = [
    ...check.failing.map((f) => `"${f.item}" ${f.why}`),
    ...(check.noInvestigation ? ["no investigation on a why-question"] : []),
    ...(check.typeCheck ? [`${check.typeCheck.type} check failed`] : []),
  ].join("; ");
  return {
    step,
    tool: "finish",
    args: verdict,
    ms: 0,
    ok: verdict === "accepted",
    note: clip(verdict === "rejected" ? `finish guard sent finish back: ${items}` : `accepted on the second try; not established: ${items}`, 300),
    engine: "agent",
  };
}

/**
 * ASK_AGENT_VERIFY — whether the answer check sends an agent-answered turn
 * back to the loop. Only on a turn the loop answered (agentStop, any entry),
 * only on the FIRST review pass, only when a finding means the data is
 * missing rather than the wording wrong (router.ts dataMissingFindings: an
 * untraceable figure, a per-store attribution nothing computed,
 * [contract:evidence]) — and never twice (agentReentered). The reason, or null.
 */
function agentReentryReason(state: AskGraphStateT): string | null {
  if (!ASK_AGENT_VERIFY || !state.agentStop || state.agentReentered !== undefined || state.passes > 1) return null;
  // The gaps handoff (ASK_AGENT_ON_GAPS) is the one handoff for its turn: the
  // loop it opened is not re-entered on the same kind of finding.
  if (state.agentEntry === "gaps" || state.agentEntry === "unavailable") return null;
  const hits = dataMissingFindings(state.findings);
  if (!hits.length) return null;
  return `${hits.length} finding${hits.length === 1 ? "" : "s"} with no evidence behind ${hits.length === 1 ? "it" : "them"} — ${clip(hits[0]!, 160)}`;
}

/**
 * Node: the validator re-entry (ASK_AGENT_VERIFY). The findings reach the loop
 * as a user-role message (an outstanding finish is answered first), with at
 * most AGENT_REENTRY_TURNS more turns and AGENT_REENTRY_TOOL_CALLS more calls;
 * the review state is reset so the new answer gets the full gate, as
 * overturnSkip does for the router's skip. The draft is discarded by the next
 * answer pass. Reached once per turn (routeReview).
 */
async function agentReentry(state: AskGraphStateT, config: LangGraphRunnableConfig): Promise<Update> {
  const hits = dataMissingFindings(state.findings);
  const reason = agentReentryReason(state) ?? "the answer check found evidence missing";
  emitter(config)("agent", `the answer check found ${hits.length} figure${hits.length === 1 ? "" : "s"} with no evidence — the agent gathers once more`);
  return {
    agentContents: answerFinish(state.agentContents ?? [], REENTRY_FINISH_REPLY, reentryMessage(hits)),
    agentReentered: reason,
    agentTurnLimit: state.agentTurns + AGENT_REENTRY_TURNS,
    agentToolCallLimit: state.agentToolCalls + AGENT_REENTRY_TOOL_CALLS,
    agentPendingFinish: undefined,
    agentNudged: false,
    passes: 0,
    findings: [],
    wantsDepth: false,
    deepDived: false,
    residualFindings: [],
    designFindings: [],
    designRevised: false,
    localizedRewritten: false,
    recheckBase: null,
    trace: [
      {
        step: state.agentToolCalls,
        tool: "agent_reentry",
        args: `${hits.length} finding${hits.length === 1 ? "" : "s"}`,
        ms: 0,
        ok: true,
        note: clip(reason, 300),
        engine: "graph",
      },
    ],
  };
}

/** What a handoff keeps so the answer it was asked to improve can still ship (AskGraphState.handoffFallback). */
export interface HandoffFallback {
  draft: AskResult;
  plan: PlannerResult | undefined;
  causal: boolean;
  passes: number;
  residualFindings: string[];
}

function handoffFallbackOf(state: AskGraphStateT): HandoffFallback | undefined {
  if (!state.draft) return undefined;
  return { draft: state.draft, plan: state.plan, causal: state.causal, passes: state.passes, residualFindings: state.residualFindings };
}

/**
 * The state that puts the handoff's answer back, or null when this failure
 * has nothing to fall back to: no handoff in progress, nothing saved, or the
 * caller cancelled (a cancel stays a cancel). Pure, so it is unit-tested.
 */
export function handoffFallbackUpdate(
  state: Pick<AskGraphStateT, "agentEntry" | "handoffFallback">,
  err: unknown,
): Update | null {
  const fb = state.handoffFallback;
  if (!fb || (state.agentEntry !== "gaps" && state.agentEntry !== "unavailable")) return null;
  if (err instanceof AskAbortedError || (err as { name?: string })?.name === "RequestAbortedError") return null;
  return {
    draft: fb.draft,
    plan: fb.plan,
    causal: fb.causal,
    passes: fb.passes,
    residualFindings: fb.residualFindings,
    findings: [],
    handoffFallback: undefined,
    agentPending: [],
    agentPendingFinish: undefined,
    trace: [{ step: 0, tool: "agent_handoff", args: `${state.agentEntry}:fallback`, ms: 0, ok: false, note: clip(`the agent's extra pass failed (${String((err as Error)?.message ?? err)}); shipped the answer it was asked to improve`, 300), engine: "graph" }],
  };
}

/**
 * The agent and answer nodes after a gaps / unavailable handoff: the pass is
 * an improvement on an answer that already passed the check, so its failure
 * must not cost that answer (prod, 18-Nov-2026: the answer was drafted at
 * 4 s, the agent's third call hung, the question failed at 5 min 43 s). The
 * saved answer goes back to validate (its pass 2 is the residual check only,
 * no model call) and ships from there as it would have with the flag off. No
 * node retry is tried first: a retry could wait out the idleness budget, and
 * there is already an answer to give.
 */
function withHandoffFallback(node: "agent", fn: typeof agent): typeof agent;
function withHandoffFallback(node: "answer", fn: typeof answer): typeof answer;
function withHandoffFallback(node: "agent" | "answer", fn: (state: AskGraphStateT, config: LangGraphRunnableConfig) => Promise<unknown>) {
  return async (state: AskGraphStateT, config: LangGraphRunnableConfig) => {
    try {
      return await fn(state, config);
    } catch (err) {
      const update = handoffFallbackUpdate(state, err);
      if (!update) throw err;
      logger.warn({ err, node, entry: state.agentEntry, question: state.question }, "ask-graph: the handoff's extra pass failed — shipping the answer it was asked to improve");
      emitter(config)("agent", "the extra check could not finish — giving the answer already checked");
      return node === "agent" ? new Command({ goto: "validate", update }) : update;
    }
  };
}

/**
 * ASK_AGENT_ON_GAPS — whether a workflow-answered turn goes to the agent loop
 * after its one revise pass: the RESIDUAL findings (validate's pass 2) still
 * name requested items with no evidence (router.ts gapFindings: untraceable
 * figures, attributions nothing computed, [contract:evidence],
 * [contract:unacknowledged]). Never on a turn the agent already took part in
 * (agentStop / agentEntry — so never twice), never for a tile plan, never when
 * the request chose the agent. The reason, or null.
 */
function gapsHandoffReason(state: AskGraphStateT): string | null {
  if (!ASK_AGENT_ON_GAPS || state.passes < 2 || state.agentStop || state.agentEntry || state.composed === "composed") return null;
  const o = state.options;
  if (o.tilePlan?.metricCalls.length || o.engine === "agent") return null;
  const hits = handoffGapFindings(state.residualFindings);
  if (!hits.length) return null;
  return `${hits.length} requested item${hits.length === 1 ? "" : "s"} still without evidence after the revision — ${clip(hits[0]!, 160)}`;
}

/**
 * Node: the gaps handoff (ASK_AGENT_ON_GAPS). The loop is seeded with the
 * gathered ledger and the missing items (gapsPreamble); the review state is
 * reset so its answer gets the full gate, as agentReentry does. Reached once
 * per turn (gapsHandoffReason).
 */
async function gapsHandoff(state: AskGraphStateT, config: LangGraphRunnableConfig): Promise<Update> {
  const hits = handoffGapFindings(state.residualFindings);
  const reason = gapsHandoffReason(state) ?? "the answer check found requested items without evidence";
  emitter(config)("agent", `${hits.length} requested item${hits.length === 1 ? "" : "s"} still without evidence after the revision — the agent gathers them`);
  return {
    agentEntry: "gaps",
    handoffFallback: handoffFallbackOf(state),
    agentSeed: gapsPreamble(state.gathered, hits, state.plan?.contract ?? []),
    passes: 0,
    findings: [],
    wantsDepth: false,
    deepDived: false,
    residualFindings: [],
    designFindings: [],
    designRevised: false,
    localizedRewritten: false,
    recheckBase: null,
    trace: [{ step: 0, tool: "agent_handoff", args: "gaps", ms: 0, ok: true, note: clip(reason, 300), engine: "graph" }],
  };
}

/**
 * ASK_AGENT_ON_UNAVAILABLE — the items a workflow-answered turn marked
 * not_available in its own contract coverage. Never on a turn the agent took
 * part in (agentStop / agentEntry — so at most one handoff, two attempts in
 * all), never for a tile plan or when the request chose the agent.
 */
export function unavailableItems(state: Pick<AskGraphStateT, "draft" | "agentStop" | "agentEntry" | "options"> & { composed?: AskGraphStateT["composed"] }): { item: string; reason?: string }[] {
  // A turn the metric composer answered (ASK_ROLES) has already tried harder: no second loop.
  if (!ASK_AGENT_ON_UNAVAILABLE || state.agentStop || state.agentEntry || state.composed === "composed") return [];
  const o = state.options;
  if (o.tilePlan?.metricCalls.length || o.engine === "agent") return [];
  return (state.draft?.contract?.coverage ?? [])
    .filter((c) => c.status === "not_available")
    .map((c) => ({ item: c.item, ...(c.reason ? { reason: c.reason } : {}) }));
}

/**
 * Node: the unavailable handoff (ASK_AGENT_ON_UNAVAILABLE) — "try harder
 * before giving up". The loop is seeded with the items, the workflow's
 * reasons and the ledger (unavailablePreamble); the review state is reset so
 * its answer gets the full gate, as gapsHandoff does. Reached once per turn.
 */
async function unavailableHandoff(state: AskGraphStateT, config: LangGraphRunnableConfig): Promise<Update> {
  const items = unavailableItems(state);
  const note = `${items.length} item${items.length === 1 ? "" : "s"} marked not available — ${clip(items[0]?.item ?? "", 120)}${items[0]?.reason ? ` (${clip(items[0].reason, 140)})` : ""}`;
  emitter(config)("agent", `${items.length} requested item${items.length === 1 ? "" : "s"} marked not available — the agent tries once more before saying so`);
  return {
    agentEntry: "unavailable",
    handoffFallback: handoffFallbackOf(state),
    agentSeed: unavailablePreamble(state.gathered, items, state.plan?.contract ?? []),
    passes: 0,
    findings: [],
    wantsDepth: false,
    deepDived: false,
    residualFindings: [],
    designFindings: [],
    designRevised: false,
    localizedRewritten: false,
    recheckBase: null,
    trace: [{ step: 0, tool: "agent_handoff", args: "unavailable", ms: 0, ok: true, note: clip(note, 300), engine: "graph" }],
  };
}

/** Execute the pending tool calls in parallel and hand their replies back as one user turn. */
async function agentTools(state: AskGraphStateT, config: LangGraphRunnableConfig): Promise<Update> {
  const calls = state.agentPending ?? [];
  const run = await runToolCalls(calls, state.agentContents ?? [], {
    question: state.question,
    ledger: state.gathered,
    emit: emitter(config),
    stepBase: state.agentToolCalls,
    // Guard 1: what a set_contract item may trace to (contract-trace.ts).
    grounding: contractGrounding(state.question, state.options, state.agentContents),
    // ASK_GATE_V2: an earlier anomaly_check's outcome, for run_investigation.
    gate: state.gate ?? null,
    // T11: attached tables + owner for run_metric / anomaly_check / profile_table.
    exec: { uploads: state.uploadTables, owner: state.options.usageContext?.userId, question: state.question },
    // propose_card (agent write-tools spec §2): where the ask edits, a tile
    // turn's stored plan as seeded evidence e0…, and the retry budget. A card
    // proposed from a board or tile context lands on a board, whatever the
    // route's destination says (a tile context reads as "pulse" there).
    ...(state.options.editTarget ? { editTarget: state.options.editTarget } : {}),
    ...(seededTileOf(state.options.tilePlan) ? { seeded: seededTileOf(state.options.tilePlan) } : {}),
    destination: state.options.editTarget
      ? state.options.editTarget.kind === "board" || state.options.editTarget.kind === "tile"
        ? "board"
        : "pulse"
      : (state.options.destination ?? "none"),
    proposalFailures: state.agentProposalFailures,
    // The loop's own run_custom_query rejection count (per-engine cap).
    derivedRejections: state.agentDerivedRejections,
    // Board lookups as the requesting user — a private board is invisible otherwise.
    ...(boardDepsForUser(state.options.usageContext?.userId) ? { proposalDeps: boardDepsForUser(state.options.usageContext?.userId) } : {}),
    // ASK_BOARD_INDEX: read_board, limited to the user's boards; what was read already this turn.
    ...(state.options.boardIndex?.length
      ? { boards: { index: state.options.boardIndex, userId: state.options.usageContext?.userId, alreadyRead: state.boardReads ?? "" } }
      : {}),
  });
  return {
    agentContents: run.contents,
    agentPending: [],
    agentToolCalls: state.agentToolCalls + calls.length,
    ...(run.gathered.length ? { gathered: run.gathered } : {}),
    ...(run.investigation !== undefined ? { investigation: run.investigation } : {}),
    ...(run.contract ? { agentContract: run.contract } : {}),
    // The gate outcome lands on state as the workflow's anomalyGate node puts
    // it there, so the answer node's localized contract and fallbacks apply.
    ...(run.gate !== undefined ? { gate: run.gate } : {}),
    // The premise verdict an anomaly_check produced — the finish guard's causal rule (ASK_AGENT_VERIFY) reads it.
    ...(run.premise ? { agentPremise: run.premise } : {}),
    // The RCA subgraph's LLM usage (steered drill-down), metered as the rca node meters it.
    ...(run.usage?.length ? { usage: run.usage } : {}),
    ...(run.proposal ? { agentProposal: run.proposal } : {}),
    ...(run.proposalFailures ? { agentProposalFailures: state.agentProposalFailures + run.proposalFailures } : {}),
    ...(run.derivedRejections ? { agentDerivedRejections: state.agentDerivedRejections + run.derivedRejections } : {}),
    ...(run.boardBlocks?.length ? { boardReads: mergeBoardReads(state.boardReads, run.boardBlocks) } : {}),
    trace: run.trace,
  };
}

/** The prose paragraphs of an answer: everything but the code's own notes (Window:, Convention:, _Data as of …). */
function proseParasOf(text: string): string[] {
  return text.split(/\n{2,}/).map((q) => q.trim()).filter((q) => q && !CODE_LINE_RE.test(q));
}

/** The board reads and the scorecard: what the answer reads and the review grounds on as standing context. */
function readsOf(state: Pick<AskGraphStateT, "boardReads" | "scorecard">): string | undefined {
  const all = [state.boardReads, state.scorecard?.block].filter((b): b is string => Boolean(b?.trim()));
  return all.length ? all.join("\n\n") : undefined;
}

/**
 * ASK_SCORECARD: a question about the business as a whole runs the scorecard
 * (scorecard.ts) once, before the first answer — on the planner path and the
 * agent's alike. Its results join the gathered pool, so every figure the
 * answer quotes from it is a gathered result.
 */
async function answerWithScorecard(state: AskGraphStateT, config: LangGraphRunnableConfig): Promise<Update> {
  // The router reads the scope by meaning; the regex is the fallback when it did not say (router off, timed out, a tile turn).
  const businessWide = state.route?.scope ? state.route.scope === "business" : isOverviewQuestion(state.question);
  if (!ASK_SCORECARD || state.scorecard !== undefined || state.skippedPlanner || state.route?.label === "edit_previous" || !businessWide) return answer(state, config);
  emitter(config)("executing", "building the business scorecard: the latest day vs last week, month to date vs last month, the target pace");
  const exec = { uploads: state.uploadTables, owner: state.options.usageContext?.userId, question: state.question };
  const sc = await buildScorecard(exec).catch((err: unknown) => {
    logger.warn({ err, question: state.question }, "ask: scorecard could not be built — answering without it");
    return null;
  });
  if (!sc) return { ...(await answer({ ...state, scorecard: null }, config)), scorecard: null };
  const scorecard = { block: sc.block, tableData: sc.tableData, windowLine: sc.windowLine, headline: sc.headline };
  const up = await answer({ ...state, gathered: upsertByCall(state.gathered, sc.results), scorecard }, config);
  const own = (up as { gathered?: MetricResult[] }).gathered ?? [];
  return { ...up, gathered: [...sc.results, ...own], scorecard };
}

async function answer(state: AskGraphStateT, config: LangGraphRunnableConfig): Promise<Update> {
  const emit = emitter(config);
  const p = need(state.plan, "plan");
  const { question, options } = state;
  const contents =
    state.contents ?? (await buildContents(options.history ?? [], question, options.attachments ?? []));

  // designReview only ever routes back here (via routeDesignReview) when it
  // found issues and this is the first time — mutually exclusive with the
  // numeric findings/wantsDepth loop, which has already fully resolved by
  // the time designReview ever runs (see routeReview).
  const isDesignRevision = state.designFindings.length > 0 && !state.designRevised;
  const revising = state.passes >= 1;
  const revisionBlock = isDesignRevision
    ? buildDesignRevisionBlock(state.designFindings)
    : revising
      ? buildRevisionBlock(state.findings, state.wantsDepth, p)
      : undefined;
  if (isDesignRevision) {
    emit("revising", `${state.designFindings.length} design issue${state.designFindings.length === 1 ? "" : "s"} — rewriting once`);
  } else if (revising) {
    emit(
      "revising",
      `${state.findings.length || "0"} finding${state.findings.length === 1 ? "" : "s"}${state.deepDived ? " + deep-dive data" : ""} — rewriting once`,
    );
  } else {
    emit("answering", "writing the answer from the gathered numbers");
  }

  // A skipped edit turn (ASK_ROUTER): the answer also gets the edit
  // instruction and the previous answer's own table/chart to reshape — or,
  // on a workflow-proposal reuse of a tile, the tile's stored view.
  const reused = state.skippedPlanner ? (state.proposalReuse ?? options.previousAnswer) : undefined;
  const writeInput = {
    question,
    opts: {
      ...(reused ? { ...options, contextBlock: [options.contextBlock, editAnswerBlock(question, reused)].filter(Boolean).join("\n\n") } : options),
      ...(readsOf(state) ? { boardReads: readsOf(state) } : {}),
    },
    plan: p,
    gathered: state.gathered,
    investigation: state.investigation ?? null,
    contents,
    storeList: need(state.storeList, "storeList"),
    dataSnapshot: need(state.dataSnapshot, "dataSnapshot"),
    revisionBlock,
    uploadTables: state.uploadTables,
    tableReading: tableReadingOf(state),
  };
  const usages: LlmUsage[] = [];
  const gateNotes: string[] = [];
  // The gate's evidence, when it can speak for itself (ASK_GATE_V2=on and the
  // gate evaluated the primary) — the answer-side fallbacks below read it.
  const gate = ASK_GATE_V2 && state.gate?.evidence.status === "ok" ? state.gate : null;
  let result: AskResult;
  let needsNewData: { reason: string } | undefined;
  try {
    const written = await writeAnswerStep(writeInput);
    result = written.result;
    needsNewData = written.needsNewData;
    if (written.usage) usages.push(written.usage);
  } catch (err) {
    // Non-answer fallback (1/2): the answer step failed outright. A transient
    // error still goes to the node's retry policy; anything else, with gate
    // evidence on hand, ships the evidence-built answer instead of the
    // generic failure text (gate-10, 15-Sep).
    const rescue = gate ? evidenceAnswer(gate) : null;
    if (!rescue || isTransient(err)) throw err;
    logger.warn({ question, err }, "ask-service: answer step failed — shipping the gate's evidence-built answer");
    const base = failedResult(question, err);
    delete base.failed;
    delete base.failureReason;
    result = { ...base, answer: rescue, confidence: "medium", sourceFunction: gate!.evidence.metric, intent: p.intent };
    gateNotes.push("answer: built from the gate evidence — the answer step failed");
    // The evidence-built answer made no coverage self-report: the planner's
    // items ride with empty coverage and source "fallback", which finalize
    // keeps (trace is attached there too, as for any draft).
    if (p.contract.length) result.contract = { items: p.contract, coverage: [], source: "fallback" };
  }
  // The router's escape hatch, answer side (ASK_ROUTER): on a skipped edit
  // turn the answer reports when the reused calls cannot answer the message
  // (needsNewData, or the same thing said in prose). The draft is discarded —
  // routeAnswer sends the run to overturnSkip → planQuestion, once.
  if (state.skippedPlanner) {
    const why = answerOverturnReason(needsNewData, result.answer);
    if (why) {
      emit("revising", "the previous answer's data cannot answer this — planning it properly");
      return { contents, pendingOverturn: { by: "answer", reason: why }, ...(usages.length ? { usage: usages } : {}) };
    }
  }
  // Non-answer fallback (2/2): the model returned no prose and the step's
  // own fallback had no visual to read back, so the blanket non-answer went
  // out over a full evidence table. The evidence answers instead.
  if (gate && isNonAnswer(result.answer)) {
    const rescue = evidenceAnswer(gate);
    if (rescue) {
      logger.warn({ question, verdict: gate.triage.verdict }, "ask-service: blanket non-answer over gate evidence — replaced with the evidence-built answer");
      result.answer = rescue;
      if (result.confidence === "low") result.confidence = "medium";
      if (result.sourceFunction === GEMINI_MODEL || result.sourceFunction === "error") result.sourceFunction = gate.evidence.metric;
      gateNotes.push("answer: replaced the blanket non-answer with the gate evidence");
      // Same as above: whatever coverage the blanket draft carried was not about this answer.
      if (p.contract.length) result.contract = { items: p.contract, coverage: [], source: "fallback" };
    }
  }
  // The localized contract: the total is within range AND every flagged
  // slice is named. Checked in code; one rewrite with the list; then the
  // code-built line leads the answer (gate-06, 15-Sep: three flagged stores
  // narrated as a network-wide crash that named none of them).
  // Fix 1: the model's own words and table, before any code shaping or forced rewrite below
  const modelAnswer = result.answer ?? "";
  const modelTable = result.tableData ? result.tableData.map((r) => ({ ...r })) : null;
  let localizedRewritten = state.localizedRewritten;
  // ASK_ROLES (fix5 J17): the localized contract's first sentence is the gate's
  // verdict; on a question that does not ask about normality ("how did
  // September compare with August") it is not the answer, so no rewrite is
  // bought for it and no verdict line is put first (answer-conventions.ts
  // gateLeadRepair moves one the model led with).
  if (gate && gate.triage.verdict === "localized" && (!ASK_ROLES || asksAboutNormality(question))) {
    let check = checkLocalizedAnswer(gate, result.answer, result.supportingData);
    if (!check.ok && !localizedRewritten) {
      localizedRewritten = true;
      const why = `${check.missing.length} flagged slice${check.missing.length === 1 ? "" : "s"} unnamed${check.totalStated ? "" : ", total not stated as normal"}`;
      emit("revising", `localized contract: ${why} — rewriting once`);
      try {
        const rewritten = await writeAnswerStep({
          ...writeInput,
          revisionBlock: [revisionBlock, localizedRevisionBlock(check, gate)].filter(Boolean).join("\n\n"),
        });
        result = rewritten.result;
        if (rewritten.usage) usages.push({ ...rewritten.usage, node: "localized-rewrite" });
        gateNotes.push(`answer: rewritten once for the localized contract (${why})`);
        check = checkLocalizedAnswer(gate, result.answer, result.supportingData);
      } catch (err) {
        if (isTransient(err)) throw err;
        logger.warn({ question, err }, "ask-service: localized rewrite failed — falling through to the code-built line");
      }
    }
    if (!check.ok) {
      const still = `${check.missing.map((s) => s.label).join(", ") || "—"}${check.totalStated ? "" : "; total not stated as normal"}`;
      result.answer = `${localizedContractLine(gate)} ${result.answer}`.trim();
      gateNotes.push(`answer: prepended the code-built localized line (still unnamed: ${still})`);
    }
  }
  // Applied here, right on every fresh draft, not just once in finalize —
  // otherwise a prose→table/chart rescue (e.g. a real per-entity breakdown
  // the model wrote as prose) only lands AFTER routeReview/designReview have
  // already judged the pre-rescue draft's shape, so a card that finalize
  // will make attachable never got a chance to be seen as a design-review
  // candidate. Idempotent — safe to have run again by finalize below.
  // Fix 1: the draft before the first rewrite our own checks forced — a validator / design revision
  // replaces state.draft; the localized contract replaced (or prepended to) this pass's first write
  const forced = (result.answer ?? "") !== modelAnswer;
  applyVizFallbacks(result, state.gathered, state.investigation ?? null, question);
  const prior =
    state.recheckBase?.prior ??
    (forced
      ? { answer: modelAnswer, kind: "localized" as const }
      : (revising || isDesignRevision) && state.draft?.answer
        ? { answer: state.draft.answer, kind: isDesignRevision ? ("design" as const) : ("validator" as const) }
        : null);
  return {
    contents,
    draft: result,
    recheckBase: { table: modelTable ?? state.recheckBase?.table ?? null, prior },
    passes: state.passes + 1,
    localizedRewritten,
    ...(isDesignRevision ? { designRevised: true } : {}),
    ...(usages.length ? { usage: usages } : {}),
    ...(gateNotes.length ? { gateNotes } : {}),
  };
}

async function validate(state: AskGraphStateT, config: LangGraphRunnableConfig): Promise<Update> {
  const draft = need(state.draft, "draft");
  const p = need(state.plan, "plan");
  const ctx = {
    dataSnapshot: need(state.dataSnapshot, "dataSnapshot"),
    storeList: need(state.storeList, "storeList"),
    gathered: state.gathered,
    investigation: state.investigation ?? null,
    cardNumbers: withBoardReads(state.options.cardNumbers, readsOf(state)),
    question: state.question,
  };
  if (state.passes <= 1) {
    // ── Review gate, pass 1: verify the answer, decide whether to re-enter ──
    emitter(config)("review", "review gate: verifying every number against the gathered data");
    const findings = reviewStep(draft, ctx);
    // ASK_ROLES (answer-conventions.ts rule 20e): a minimum base nobody set is a finding.
    if (ASK_ROLES) findings.push(...inventedThresholdFindings(draft.answer ?? "", state.question, p.metricCalls));
    // ASK_ROLES (4-Oct-2026 conventions round): the answer never leads with a
    // row under the minimum volume (J20), and the groups it shows reconcile to
    // the total or the remainder is noted, Uncategorised kept (J2). Repaired
    // in code at finalize when the revision pass still misses.
    // Round 3 (cost): the low-volume lead, breakdown, dropped-row and
    // superlative checks are repaired deterministically in finalize
    // (shapingFindings below records them on the review), so they no longer
    // buy a model revision pass (~1-1.5¢ each on Flex).
    // Decision 3 (4-Oct-2026) asked an answer on a custom formula to state its
    // definition; batch-1 (founder, 5-Oct-2026) moved the definition to the
    // working section only, so it no longer buys a revision pass.
    const wantsDepth = wantsDepthFor(state.causal, p, state.investigation ?? null);
    return { findings, wantsDepth };
  }
  // ── Pass 2: residual check only. Residual findings are logged, never fatal —
  // an imperfect answer with logged findings beats a blocked user.
  const residual = reviewStep(draft, ctx, { allFailedFinding: false });
  const strippedNotes = residual.length ? stripResidualFabrications(draft, residual) : [];
  if (residual.length) {
    logger.warn(
      { question: state.question, residual, stripped: strippedNotes },
      "ask-service: findings remain after revision pass — unbacked figures stripped, shipping with log",
    );
  }
  logger.info(
    { question: state.question, findings: state.findings, deepDived: state.deepDived, residualCount: residual.length },
    "ask-service: revision pass ran",
  );
  draft.iterations = {
    passes: 2,
    corrected: state.findings.length > 0,
    deepDived: state.deepDived,
    findings: state.findings,
    residualFindings: residual,
    ...(strippedNotes.length ? { stripped: strippedNotes } : {}),
  };
  return { draft, residualFindings: residual };
}

/**
 * boardCard only actually exists on `draft` from finalizeStep onward — it's
 * built by buildBoardCardSpec inside finalize (pipeline-steps.ts), which
 * runs AFTER designReview in the graph. Routing/prompt decisions that need
 * to know card-attachability before finalize has run (routeReview,
 * designReview) can't read `state.draft.boardCard` — it's always undefined
 * there. This recomputes the same pure, synchronous verdict finalize will
 * (no LLM, no I/O — cheap to call twice) so those decisions see the real
 * answer instead of silently treating every board/pulse card as a non-candidate.
 */
function previewBoardCard(state: AskGraphStateT): BoardCardVerdict | undefined {
  if (!state.draft || !state.plan) return undefined;
  // A propose_card card IS the card (agent write-tools spec §2.3): routeReview
  // and designReview judge it, not the draft's own table.
  const tool = state.plan.proposal;
  if (tool?.kind === "board" && tool.boardCard) return tool.boardCard;
  return buildBoardCardSpec(state.draft, state.question, state.plan.metricCalls, executedDatasets(state.gathered));
}

/**
 * Not an open agentic loop, deliberately: pass 1 always runs the full
 * pipeline; the gate then picks WHICH layer pass 2 re-enters —
 *   · validator findings only → ANSWER (rewrite with the corrections injected)
 *   · causal question with unexecuted sub-questions → deepDive (EXECUTE
 *     additional calls) and then ANSWER
 * Hard cap: one revision (passes ≤ 2), enforced HERE, never by a node.
 */
function routeReview(
  state: AskGraphStateT,
): "deepDive" | "answer" | "designReview" | "finalize" | "overturnSkip" | "agentReentry" | "gapsHandoff" | "unavailableHandoff" {
  // ASK_RULEBOOK's one targeted replan has re-composed the answer (rulebookReplan → answer → validate
  // pass 2): straight to finalize — no handoff, no design pass; the rulebook re-checks it once there.
  if (state.rulebook?.phase === "replanned") return "finalize";
  // The router's escape hatch, validator side (ASK_ROUTER): on a skipped edit
  // turn, a figure with no source in the reused data means the DATA is
  // missing, not the wording — plan properly instead of rewriting. Never
  // fires with the flag off (skippedPlanner is only set by dispatch).
  if (validatorOverturn(state)) return "overturnSkip";
  // The agent loop's re-entry (ASK_AGENT_VERIFY): on a turn the loop
  // answered, the same data-missing findings send the run back to the loop
  // for more evidence instead of a rewrite. Hard cap: once per turn, first
  // pass only — enforced in agentReentryReason. Never fires with the flag off.
  if (agentReentryReason(state)) return "agentReentry";
  // The gaps handoff (ASK_AGENT_ON_GAPS): after the one revise pass, requested
  // items still without evidence → the agent loop, once. Never fires with the
  // flag off.
  if (gapsHandoffReason(state)) return "gapsHandoff";
  if (state.passes <= 1 && (state.findings.length || state.wantsDepth)) {
    return state.wantsDepth ? "deepDive" : "answer";
  }
  // ASK_AGENT_ON_UNAVAILABLE: the settled workflow answer marks a requested
  // item not available → the agent loop gets one more attempt before that
  // ships. Never fires with the flag off or on a turn the agent took part in.
  if (unavailableItems(state).length) return "unavailableHandoff";
  if (!ASK_DESIGN_REVIEW) return "finalize";
  // designReview only for the answers a human will actually look at as a
  // finished artifact — a board/pulse card that made it to attachable, a
  // causal answer, or a period/entity comparison. That last one exists
  // because a comparison ("last weekend vs the one before") is neither a
  // plain lookup nor "why"-phrased — it gets neither an RCA investigation nor
  // (without this) a design-review pass, yet it's exactly the shape prone to
  // a derived-but-unbacked figure slipping past the numeric gate (confirmed
  // root cause of the 2026-08-27 rca-date-ambiguous fabrication — see
  // isComparisonQuestion). A plain number answer still has nothing to
  // critique, so this stays additive, not a blanket widen.
  // After a design revision the draft used to go round once more for a
  // "cheap confirm-check". It was not cheap: a second review call with 1–6K
  // thinking tokens to return a handful, on exactly the answers that had
  // already cost a revision (lat-wf-span: 2 reviews + 2 revises = 9.6¢,
  // 8-Sep). The revision is the last word now — routeDesignReview already
  // guaranteed the loop could not extend past one revision, so nothing that
  // second pass found could change the answer anyway.
  if (state.designRevised) return "finalize";
  const isDesignCandidate =
    (state.plan?.intent === "board" || state.plan?.intent === "pulse") && previewBoardCard(state)?.attachable;
  // The router's question type "comparison" (ASK_ROUTER) is OR-ed into the heuristic (question-type.ts isComparisonTurn).
  if (isDesignCandidate || state.causal || isComparisonTurn({ question: state.question, route: state.route })) return "designReview";
  return "finalize";
}

/**
 * Mirrors routeReview's hard cap: a genuine design finding gets ONE revision
 * pass (loop back to answer), same "degrade never block" posture otherwise.
 * After that pass, designReview runs once more (a cheap confirm-check on the
 * revised draft — the qualitative judgment can't be verified deterministically
 * the way numeric findings can), and routes straight to finalize regardless
 * of what it finds, so the loop can't extend past one revision.
 */
function routeDesignReview(state: AskGraphStateT): "answer" | "finalize" {
  if (state.designFindings.length && !state.designRevised) return "answer";
  return "finalize";
}

const DESIGN_REVIEW_SCHEMA = {
  type: "object",
  properties: {
    issues: {
      type: "array",
      items: { type: "string" },
      description: "Specific, concrete problems found. Empty array if none.",
    },
  },
  required: ["issues"],
};

/**
 * Qualitative second look — not a numeric fact-check (validate already owns
 * that), a human-eye critique: readable labels, no duplicate rows/tiles, a
 * baseline/comparison point present, coherent structure for a board/pulse
 * card; for a causal answer, whether the narrative actually answers the
 * "why" with evidence rather than restating the drop. Never blocks the
 * answer — same "degrade, never fail" spirit as buildBoardCardSpec: issues
 * are logged onto the result for the eval judge and drop `attachable` on a
 * board/pulse card, they don't throw.
 */
async function designReview(state: AskGraphStateT, config: LangGraphRunnableConfig): Promise<Update> {
  const draft = need(state.draft, "draft");
  const p = need(state.plan, "plan");
  // Same real (not draft.boardCard, which doesn't exist pre-finalize) verdict
  // routeReview used to route here — see previewBoardCard.
  const boardCard = previewBoardCard(state);
  const isDesignCandidate = (p.intent === "board" || p.intent === "pulse") && boardCard?.attachable;
  emitter(config)("review", "design review: checking readability, duplicates, baseline");

  const entityDateCheck =
    "Every number has an entity scope (a specific store/channel/SKU, OR \"network\"/\"all stores\" as an entity in its own right — never truly unscoped) and a date scope (a specific date or range). For each figure tied to a NAMED entity or date in the prose — however it's phrased, not just \"Entity (value)\" — find the matching call in GATHERED that computed THAT figure for THAT exact entity and THAT exact date. A real number that's actually for a different entity, a different date, or a network-wide total dressed up as entity-specific, counts as unsupported — flag it the same as an invented one.";
  const whyQuestions = [
    "Does it actually answer the \"why\" question, or just restate that a drop happened?",
    "Is every claim about what happened or what caused it backed by the evidence below, not asserted?",
    "Any unsupported logical leaps in what it claims HAPPENED or WHY?",
    entityDateCheck,
  ];
  const comparisonQuestions = [
    "Every specific figure (a delta, a %, a \"vs last period\" claim) — is it backed by an actual computation in GATHERED/TABLE/CHART, or just asserted?",
    "Does the comparison itself make sense — same two periods/entities named in the question, not a different pair silently substituted?",
    entityDateCheck,
  ];

  const prompt = isDesignCandidate
    ? `Critique this board/pulse card the way a human viewer would, not a fact-checker — the numbers are already verified.
Check for:
${cardRulesForPrompt()}
- ${entityDateCheck}
List only concrete, specific issues. If it looks good, return an empty issues array.

QUESTION: ${state.question}
ANSWER: ${draft.answer}
CARD: ${JSON.stringify(boardCard)}
GATHERED: ${gatheredDataBlock(state.gathered) ?? "none"}`
    : `Critique this ${state.causal ? "root-cause analysis" : "analytical"} narrative the way a skeptical reader would — a *second* check, not the first: the numeric review gate already verified every individual figure literally APPEARS somewhere in context. What it can't tell is whether a figure that's real elsewhere is actually the output of a computation this turn ran, versus a plausible-looking number reused for a claim nothing here backs.
Check for:
${(state.causal ? whyQuestions : comparisonQuestions).map((q) => `- ${q}`).join("\n")}
Do NOT flag forward-looking suggestions or recommendations ("check ad traffic", "review markdown schedules", "consider clearance pricing") as unsupported — those are actionable next steps, not factual claims, and need no evidence. Only flag a claim about what the data shows or what caused something.
INVESTIGATION is the RCA engine's own scan and can be null (always null for a non-causal comparison — that's expected, not itself an issue) or incomplete even when the answer is well-grounded elsewhere — check GATHERED (the raw metric results this turn actually ran) and TABLE/CHART (the data this turn's own answer shipped with) before calling a claim unsupported.
List only concrete, specific issues. If it holds up, return an empty issues array.

QUESTION: ${state.question}
INVESTIGATION: ${reviewInvestigation(state.investigation)}
GATHERED: ${gatheredDataBlock(state.gathered) ?? "none"}
TABLE: ${JSON.stringify(draft.tableData ?? null)}
CHART: ${JSON.stringify(draft.chartData ?? null)}
ANSWER: ${draft.answer}`;

  try {
    // C8b/C9: per-question context sizes (chars) + a pre-call budget estimate
    // — see node-budget.ts. Measurement only; the prompt above is unchanged.
    const contextSizes = {
      question: state.question.length,
      gathered: (gatheredDataBlock(state.gathered) ?? "none").length,
      answer: draft.answer.length,
      ...(isDesignCandidate
        ? { card: JSON.stringify(boardCard).length }
        : {
            investigation: reviewInvestigation(state.investigation).length,
            table: JSON.stringify(draft.tableData ?? null).length,
            chart: JSON.stringify(draft.chartData ?? null).length,
          }),
    };
    const promptChars = prompt.length;
    const budgetCheck = checkNodeBudget("design-review", promptChars, state.question);

    const response = await ai.models.generateContent({
      model: DESIGN_REVIEW_MODEL,
      contents: [{ role: "user", parts: [{ text: prompt }] }],
      config: {
        responseMimeType: "application/json",
        responseSchema: DESIGN_REVIEW_SCHEMA,
        // thinkingConfig: see config.ts NODE_GEN_CONFIG.designReview —
        // thinkingLevel LOW by default (measured 8-Sep: this call spent
        // 1,010–6,232 thinking tokens to return 9–85 tokens of JSON), NOT
        // thinkingBudget:0 (rejected as INVALID_ARGUMENT by both current
        // models). DESIGN_REVIEW_THINKING=on restores dynamic thinking.
        ...NODE_GEN_CONFIG.designReview,
      },
    });
    const parsed = JSON.parse(response.text ?? "{}") as { issues?: unknown };
    const raw = Array.isArray(parsed.issues) ? parsed.issues.filter((i): i is string => typeof i === "string") : [];
    // A card whose rows carry a real baseline (an Average row, a comparison
    // column — card-rules.ts cardHasBaseline) cannot be refused for "no
    // baseline": code settles that, not the critic. Other findings stand.
    const issues = isDesignCandidate ? dropSatisfiedBaselineFindings(raw, boardCard?.spec?.tableData) : raw;
    const usage = withContextSizes(usageFromResponse("design-review", DESIGN_REVIEW_MODEL, response), {
      contextSizes,
      promptChars,
      estInputTokens: budgetCheck.estInputTokens,
      overBudget: budgetCheck.overBudget,
    });
    // Degrading boardCard.attachable happens in finalize (pipeline-steps.ts),
    // which rebuilds boardCard from scratch after this node runs — setting
    // it here would just get overwritten.
    return { designFindings: issues, ...(usage ? { usage: [usage] } : {}) };
  } catch (err) {
    // Same posture as the rest of the pipeline: a broken quality check is
    // never a reason to withhold an otherwise-good answer.
    logger.warn({ err, question: state.question }, "ask-graph: design review failed — shipping without it");
    return {};
  }
}

/**
 * The investigation as the design review reads it (round 6, r1): the digest
 * (rca-engine.ts investigationDigest) — the gate's full row table cut to the
 * rows an answer can cite; r1's 327k characters became 33k.
 */
export function reviewInvestigation(inv: Investigation | null | undefined): string {
  return JSON.stringify(investigationDigest(inv ?? null));
}

async function deepDive(state: AskGraphStateT): Promise<Update> {
  const { extra, usage } = await deepDiveStep(state.question, need(state.plan, "plan"), state.gathered, { uploads: state.uploadTables, owner: state.options.usageContext?.userId, question: state.question });
  return { gathered: extra, deepDived: extra.length > 0, ...(usage ? { usage: [usage] } : {}) };
}

async function finalize(state: AskGraphStateT): Promise<Update> {
  const result = need(state.draft, "draft");
  /** The draft's own prose, before any repair below — the floor if the repairs strip it all. */
  const draftProse = proseParasOf(result.answer ?? "");
  const p = need(state.plan, "plan");
  const investigation = state.investigation ?? null;
  // Fix 1 (shipped-recheck.ts). Draft-wins applies to FIGURE edits only — a step that recomputes or
  // substitutes figures. A CLAIM edit (a label, a cause, advice, jargon, a verdict, a design-review or
  // rulebook rewrite) is never undone here: judging meaning is the rulebook's job.
  //   - a validator revision (figure findings) that lost a traced sentence gets it back;
  //   - the localized contract (a claim) keeps its verdict sentence, but never displaces a traced lead;
  //   - a design revision (claims) is left as it is.
  const recheckCtx = { gathered: state.gathered, investigation };
  const recheckNotes: string[] = [];
  const prior = state.recheckBase?.prior;
  if (prior && prior.kind !== "design") {
    const kept = keepTracedPrior(prior.answer, result.answer ?? "", recheckCtx, { forcedLead: prior.kind === "localized", restoreLost: prior.kind === "validator" });
    if (kept.restored.length) {
      result.answer = kept.answer;
      recheckNotes.push(...kept.restored.map((r) => `recheck: ${r}`));
    }
  }
  /** A figure edit: the step's output, with any draft sentence whose traced figure it dropped put back. */
  const figureEdit = (step: string, before: string, after: string): string => {
    const wins = keepTracedDraft(before, after, recheckCtx);
    recheckNotes.push(...wins.rejected.map((r) => `recheck: ${step} ${r}`));
    return wins.answer;
  };
  applyVizFallbacks(result, state.gathered, investigation, state.question);
  // ASK_ROLES, J20: the revised answer still leads with a low-volume row → the
  // first qualifying row leads, in code, before the card's headline is cut.
  // Round 3: what the answer-shaping checks found on the answer as written —
  // recorded on the review; every one is repaired below, in code.
  const shaping = ASK_ROLES ? shapingFindings(result.answer ?? "", result.tableData, state.question, state.gathered, tableReadingOf(state)) : [];
  // Batch-3 (a11, f06): a share of a row or a count of empty rows that the executed rows do not give
  // is a review finding — repaired in code below (repairDerivedFigures), so no paid revision pass.
  shaping.push(...derivedFigureFindings(result.answer ?? "", state.gathered, state.investigation));
  // B8 (J14): an asked figure only in the table — recorded here, stated in code at finalize (no paid revision pass).
  if (ASK_ROLES) shaping.push(...askedFigureFindings(state.gathered, result.answer ?? "", rolesReadingOf(state)).map((f) => `${f} (repaired in code)`));
  // Round 4 (fix3 J20): a sentence that crowns a low-volume row is REPLACED,
  // not left standing behind a correct line put first; J20 round 3: the lead
  // row opens on the reading measure; round 2: low-volume rows move below the
  // qualifying ones in the table (answer-conventions.ts shapeDraftAnswer).
  // ASK_ANSWER_TABLE: the built table replaces the model's (answer-table.ts).
  if (ASK_ANSWER_TABLE) shapeDraftWithTable(result as Parameters<typeof shapeDraftWithTable>[0], state.gathered, tableReadingOf(state));
  else if (ASK_ROLES) shapeDraftAnswer(result as Parameters<typeof shapeDraftAnswer>[0], state.gathered);
  // ASK_SCORECARD: the code-built scorecard is the table — one metric per row,
  // the dates in the headers — and a table of different measures has no chart.
  if (state.scorecard) {
    result.tableData = state.scorecard.tableData.map((r) => ({ ...r }));
    result.answerType = "table";
    result.grain = "network-day";
    result.chartData = null;
    result.chartType = null;
    delete result.chartSeries;
    // report blocks win over the flat table on every surface: a scorecard answer has none
    delete result.blocks;
  } else if (ASK_ANSWER_LAYOUT && result.tableData) {
    result.tableData = labelColumnFirst(result.tableData);
  }
  const finalized = finalizeStep(
    result,
    state.question,
    p,
    state.gathered,
    investigation,
    state.usage,
    state.residualFindings,
    state.designFindings,
    { planAttempts: state.planAttempts, passes: state.passes, validatorFindings: [...state.findings, ...shaping] },
    // A command turn's card is about the analytic question it acts on.
    { ...cardQuestionOpts(state), uploadTables: state.uploadTables },
  );
  // What the gate's answer-side checks did (graph answer node) rides in the
  // same log the ship-gate strips use, so a transcript shows every code
  // intervention in one place.
  if (state.gateNotes.length) {
    finalized.iterations = {
      passes: finalized.iterations?.passes ?? state.passes,
      corrected: finalized.iterations?.corrected ?? false,
      deepDived: finalized.iterations?.deepDived ?? state.deepDived,
      findings: finalized.iterations?.findings ?? state.findings,
      residualFindings: finalized.iterations?.residualFindings ?? state.residualFindings,
      stripped: [...(finalized.iterations?.stripped ?? []), ...state.gateNotes],
    };
  }
  // No approval to ask for (live test 15-Sep): on a plain Ask turn — no board,
  // tile or pulse in context, so the route adds no proposal afterwards — prose
  // telling the user to approve a proposal card or confirm an activation goes
  // when the answer carries none.
  if (!state.options.editTarget) {
    const claims = stripUnbackedProposalClaims(finalized);
    if (claims.length) logger.info({ question: state.question, stripped: claims }, "ask-graph: proposal claims with no proposal behind them — removed");
  }
  // Every call either engine made, for the eval readout and the ledger —
  // additive on both engines (15-Sep: previously agent-engine-only).
  finalized.trace = state.trace;
  // The snapshot and store list the answer prompt carried (both engines share
  // the answer node), so a transcript shows where a figure no call fetched
  // came from — AskResult.standingContext.
  if (state.dataSnapshot !== undefined && state.storeList !== undefined) {
    finalized.standingContext = { dataSnapshot: state.dataSnapshot, storeList: state.storeList };
  }
  // The agent loop's account of itself rides on the answer (AskResult.agent):
  // why it stopped and what it called, for the eval's stopping-reason
  // breakdown and the ledger. `agent.trace` is the SAME array as
  // `finalized.trace` above — kept for compatibility with readers that only
  // knew to look under `agent`.
  if (state.agentStop) {
    finalized.agent = {
      stop: state.agentStop,
      turns: state.agentTurns,
      toolCalls: state.agentToolCalls,
      entry: state.agentEntry ?? "header",
      ...(state.agentContract ? { contract: state.agentContract } : {}),
      trace: state.trace,
      // ASK_AGENT_VERIFY only: absent with the flag off, so the shape is today's.
      ...(ASK_AGENT_VERIFY
        ? { verify: { finishRejected: state.agentFinishRejected, ...(state.agentReentered ? { reentered: state.agentReentered } : {}) } }
        : {}),
    };
  }
  // The router's account of itself (ASK_ROUTER=on): label, reason, whether
  // the planner was skipped, the guard's verdict, an overturn. Absent with
  // the flag off (no router node ran, so `route` is undefined).
  // ASK_WORKFLOW_PROPOSALS adds the request's origin (and the proposal node's
  // decision) — with the router off too, where the label is "unknown"/"off".
  if (state.route || ASK_WORKFLOW_PROPOSALS) {
    const route: RouteDecision = state.route ?? { label: "unknown", reason: "the router is off", by: "off" };
    const type = routerQuestionType(route);
    finalized.route = {
      label: route.label,
      ...(type ? { type } : {}),
      reason: route.reason,
      by: route.by,
      skippedPlanner: state.skippedPlanner,
      ...(ASK_WORKFLOW_PROPOSALS ? { origin: proposalOrigin(state.options.editTarget) } : {}),
      ...(state.proposalTurn && state.plan?.proposal ? { proposal: { node: state.proposalTurn.node, mode: state.proposalTurn.mode, reason: state.proposalTurn.reason } } : {}),
      ...(state.skipGuard ? { guard: state.skipGuard } : {}),
      ...(state.skipOverturned ? { skipOverturned: state.skipOverturned } : {}),
      ...(state.overturnReason ? { overturnReason: state.overturnReason } : {}),
      ...(state.agentEntry === "router" || state.agentEntry === "router-why" || state.agentEntry === "pushback" || state.agentEntry === "gaps" || state.agentEntry === "unavailable"
        ? { agentEntry: state.agentEntry }
        : {}),
      ...(route.roles ? { roles: route.roles } : {}),
      ...(state.composerInfo ? { composer: state.composerInfo } : {}),
    };

  }
  // The ANSWER CONTRACT, in one shape for both engines (AskResult.contract).
  // `items` come from the plan — written by the planner on the workflow, by
  // set_contract on the agent loop. `coverage` is the ANSWER call's own
  // self-report (writeAnswerStep already put it on the draft); the agent's
  // `finish` coverage is the FALLBACK, for the runs where the answer call
  // reported nothing — a JSON salvage, or a model that skipped rule 18. Keeps
  // `agent.contract` untouched for the existing eval readouts.
  // An answer the anomaly gate built from its evidence is marked
  // source "fallback" by the answer node (planner's items, empty coverage) —
  // kept as is rather than relabelled "answer" or filled from the agent.
  if (p.contract.length && finalized.contract?.source === "fallback") {
    finalized.contract = { items: p.contract, coverage: [], source: "fallback" };
  } else if (p.contract.length) {
    const fromAnswer = finalized.contract?.coverage ?? [];
    finalized.contract = fromAnswer.length
      ? { items: p.contract, coverage: fromAnswer, source: "answer" }
      : { items: p.contract, coverage: state.agentCoverage, source: state.agentCoverage.length ? "agent" : "answer" };
  }
  // round 7 (fix7 J20): the contract the working section shows carries no figure a model quoted (a low-volume row "highest")
  if (ASK_ROLES && finalized.contract) {
    const c = finalized.contract;
    finalized.contract = { ...c, items: contractWithoutFigures(c.items), coverage: c.coverage.map((x) => ({ ...x, item: contractWithoutFigures([x.item])[0] ?? x.item })) };
  }
  // A requested item the answer marked not_available and still never mentions
  // (after the revise pass and any agent pass): code states it, with the
  // contract's own reason (answer-validator.ts stateUnacknowledgedUnavailable).
  const unavailableLines = stateUnacknowledgedUnavailable(finalized, state.residualFindings);
  if (unavailableLines.length) recheckNotes.push(...unavailableLines.map((l) => `stated in code: ${l}`));
  // Answer-first (17-Sep-2026, ask-value-discovery-answer-first): the two
  // value-discovery disclosures are APPENDED here, deterministically, as the
  // VERY LAST step before the answer leaves the graph — never left to the
  // LLM to remember or reword, the same reason localizedContractLine is
  // code-built in the `answer` node. Deliberately HERE, not in `answer`
  // (tried first, 17-Sep): `answer` runs BEFORE `validate`, so an appended
  // line there is scrutinised by the figure-traceability check same as any
  // model prose — a candidate's list_price in the label is real (from the
  // data service) but not a `state.gathered` METRIC value, so validate
  // flagged it "does not trace" and triggered an expensive, unnecessary
  // ASK_AGENT_ON_GAPS handoff whose own answer never carries this text at
  // all. `finalize` is the single terminal node every path (workflow,
  // revise, agent handoff) converges on before END, so appending here (a)
  // never feeds back into another validate pass and (b) fires regardless of
  // which path produced `finalized` — state.gathered accumulates across the
  // whole run (upsertByCall), so the answer-first tagged results are still
  // there even after an agent handoff added more of its own. Both are
  // no-ops (empty/null) on every ordinary question.
  // 17-Sep review fix: scrub any candidate sku_id the model's own prose
  // still names literally BEFORE appending the table — see
  // redactCandidateIds's doc. A no-op when nothing is tagged.
  finalized.answer = redactCandidateIds(finalized.answer, state.gathered);
  if (finalized.tableData) finalized.tableData = redactCandidateIdsDeep(finalized.tableData, state.gathered);
  if (finalized.chartData) finalized.chartData = redactCandidateIdsDeep(finalized.chartData, state.gathered);
  // Batch-2 (a07): how the engine computed a figure ("via a two-stage rollup … SKU dictionary
  // metric") is working-section material, never the owner's text (owner-text.ts).
  // Batch-3 (f03): the breakdown fallback ran and the draft names none of its rows — the lead is
  // written from the rows in code (breakdown-fallback.ts).
  const edge = currentFreshness()?.lastDay ?? null;
  const fallbackLead = fallbackAnswer(finalized.answer, state.gathered, state.question, edge);
  if (fallbackLead) {
    logger.info({ question: state.question, replaced: finalized.answer }, "ask-graph: the draft named none of the breakdown's rows — lead written from them in code");
    finalized.answer = fallbackLead;
  }
  const notes = stripEngineNotes(finalized.answer);
  if (notes.removed.length) {
    logger.info({ question: state.question, removed: notes.removed }, "ask-graph: engine notes moved out of the answer");
    finalized.answer = notes.answer;
  }
  // Batch-3 (f06): a refund fall across the GoKwik switch is not explained as a business change (owner-text.ts).
  const caps = getCapabilities();
  const causes = returnsCauseRepair(finalized.answer, finalized.followUps ?? [], state.gathered, caps, state.investigation);
  if (causes.removed.length) {
    logger.info({ question: state.question, removed: causes.removed }, "ask-graph: a returns fall across the GoKwik switch explained as a business change — removed");
    finalized.answer = causes.answer;
    finalized.followUps = causes.followUps;
  }
  // Batch-2 (a11, f06, a16): a share over a range of rows, a contributor's share of a change and a
  // busiest-week value are the code's arithmetic, never the model's (derived-figures.ts).
  const derivedFix = repairDerivedFigures(finalized.answer, state.gathered, state.investigation);
  if (derivedFix.fixed.length || derivedFix.removed.length) {
    logger.info({ question: state.question, fixed: derivedFix.fixed, removed: derivedFix.removed }, "ask-graph: derived figures recomputed in code");
    finalized.answer = figureEdit("repairDerivedFigures", finalized.answer, derivedFix.answer);
  }
  // Batch-4 (r1): "anomalous" / "normal range" stand only where an anomaly check in this answer's
  // executed-call record ran on that metric and agrees (anomaly-label.ts) — traced like a number.
  const allChecks = checksOf({ gate: state.gate, investigation: state.investigation });
  const labels = anomalyLabelRepair(finalized.answer, state.gathered, allChecks);
  if (labels.removed.length) {
    logger.info({ question: state.question, removed: labels.removed }, "ask-graph: anomaly labels with no check behind them — removed");
    finalized.answer = labels.answer;
  }
  const skuDisclosure = buildAmbiguousSkuDisclosure(state.gathered);
  if (skuDisclosure) finalized.answer = `${finalized.answer}\n\n${skuDisclosure}`.trim();
  if (p.valueDiscoveryDisclosures?.length) finalized.answer = `${finalized.answer} ${p.valueDiscoveryDisclosures.join(" ")}`.trim();
  // A custom formula (derived-query.ts) is never presented as a verified
  // metric. Batch-1 (founder, 5-Oct-2026, a11): the owner sees ONE short
  // "(custom formula)" tag, put after the answer's first sentence when the
  // answer does not already say it; the definition and the proposed-metric
  // filing are in the working section only, and any boilerplate the model
  // still wrote is taken out here, in code, after the last validate pass.
  // A no-op on every turn without one. (Decision 3's definition line,
  // customDefinitionLine, is no longer added: the working section has it.)
  // Batch-2 (founder, 5-Oct-2026; a10, a11, a12, f03): no tag at all — the working section says it.
  // ASK_RULEBOOK_LEGACY_PATCHES (rulebook-config.ts): this word list is rule internal_jargon.
  if (legacyPatchesOn() && (customFormulaDisclosure(state.gathered, finalized.answer) || /custom formula|proposed metric|verified (?:\w+ )?metric/i.test(finalized.answer))) {
    finalized.answer = stripFormulaBoilerplate(state.gathered, finalized.answer).answer;
  }
  // ONE short line for a convention that moves the figures materially
  // (ex-GST, identified-only, merged categories), brand mode only (conventions.ts).
  if (ASK_ROLES) {
    // 4-Oct-2026 conventions round, code after the last validate pass: a
    // day-gap figure reads "N calendar days" (J2); the groups the answer left
    // out are noted, Uncategorised by name (J2); the reading taken when the
    // question has more than one ("Counted as", J17 / J18).
    // Round 4: the ranked table completed and sorted in code (J18, J2); a
    // false superlative, checked against EVERY group, replaced in its clause
    // and its tile (J2); "finite" where rows divide by zero (J20); a waterfall
    // that disagrees with the answer removed (J17) — answer-conventions.ts
    // shapeFinalAnswer, the same chain the round-4 replay tests run.
    const beforeShaping = finalized.answer;
    const shaped = ASK_ANSWER_TABLE
      ? shapeFinalWithTable(finalized as Parameters<typeof shapeFinalWithTable>[0], tableReadingOf(state), state.gathered)
      : shapeFinalAnswer(finalized as Parameters<typeof shapeFinalAnswer>[0], state.question, state.gathered);
    if (shaped.removed.length) logger.info({ question: state.question, removed: shaped.removed }, "ask-graph: blocks that disagree with the answer — removed");
    // The table's whole-result total (every row, not just the shown ones), for surfaces that headline it.
    const shapedTable = "table" in shaped ? (shaped as { table: AnswerTable | null }).table : null;
    if (shapedTable && typeof shapedTable.facts.total === "number" && Number.isFinite(shapedTable.facts.total)) {
      finalized.tableTotal = { column: shapedTable.measure.header, value: shapedTable.facts.total };
    }
    // the superlative / runner-up repairs substitute rows' figures: a figure edit
    finalized.answer = figureEdit("superlative/runner-up", beforeShaping, finalized.answer);
    const countedAs = countedAsLine(rolesReadingOf(state), state.gathered, finalized.answer);
    if (countedAs) finalized.answer = `${finalized.answer}\n\n${countedAs}`.trim();
  }
  // Batch-1 (5-Oct-2026): a total stated over a time series is the series'
  // total (a18), and every answer that used a window names it, with the
  // comparison window and the reason for any shift (window-line.ts).
  const totals = seriesTotalRepair(finalized.answer, state.gathered, additiveResult);
  if (totals.fixed.length) {
    logger.info({ question: state.question, fixed: totals.fixed }, "ask-graph: a stated total did not match its series — replaced");
    finalized.answer = figureEdit("seriesTotalRepair", finalized.answer, totals.answer);
  }
  // Batch-3 (a17): "this month" read as the last full month says so first, and names the months.
  const shift = windowShift(state.gathered, { question: state.question, edge });
  if (statedShiftRepair(finalized as Parameters<typeof statedShiftRepair>[0], shift)) {
    logger.info({ question: state.question, shift }, "ask-graph: 'this month' shift stated first and the months named");
  }
  // ASK_SCORECARD: the scorecard's windows are its own (the latest day against a week earlier, month to date against the same days last month).
  const windowNote = state.scorecard?.windowLine ?? windowLine(state.gathered, { question: state.question, edge }, finalized.answer);
  if (windowNote) finalized.answer = `${finalized.answer}\n\n${windowNote}`.trim();
  // A window the window-year guard moved to the most recent matching year (date-context.ts) — whatever the flags.
  const yearNote = yearRuleLines(state.gathered, finalized.answer);
  if (yearNote) finalized.answer = `${finalized.answer}\n\n${yearNote}`.trim();
  // Batch-4: the reading taken, from the executed calls — a rule-picked window (s7), a filter that removed
  // nothing (s2), a share with two bases (s4), rows with no window on their own date (s5) — then the
  // comparison side: a ranked formula's baseline (j5) and an RCA's offsets (r1) (reading-lines.ts, comparison-side.ts).
  if (ASK_ROLES) {
    for (const line of readingLines(state.gathered, { question: state.question, storeList: state.storeList, comparison: rolesReadingOf(state)?.comparison }, finalized.answer)) finalized.answer = `${finalized.answer}\n\n${line}`.trim();
    // B8 (J14): the figure the question asks for is in the prose, not only the table (asked-figure.ts) — stated in code when missing.
    const asked = stateAskedFigures(finalized.answer, state.gathered, rolesReadingOf(state));
    if (asked.added.length) {
      logger.info({ question: state.question, added: asked.added }, "ask-graph: the asked figure was only in the table — stated in the prose");
      finalized.answer = asked.answer;
    }
    const baseline = baselineLines(state.gathered, finalized.answer);
    if (baseline) finalized.answer = `${finalized.answer}\n\n${baseline}`.trim();
    const offsets = offsetsLine(state.investigation, finalized.answer);
    if (offsets) finalized.answer = `${finalized.answer}\n\n${offsets}`.trim();
  }
  // Batch-4 (r1): a kept "anomalous" / "normal range" label reads with the check behind it
  const checked = anomalyEvidenceLine(labels.kept, finalized.answer, allChecks);
  if (checked) finalized.answer = `${finalized.answer}\n\n${checked}`.trim();
  const conventionNote = materialConventionLine(state.gathered, finalized.answer);
  if (conventionNote) finalized.answer = `${finalized.answer}\n\n${conventionNote}`.trim();
  // Batch-2 (coordinator, 5-Oct-2026): refunds GoKwik made outside Shopify are said for what they
  // are, and the exporter's "GoKwik tag" label reads "GoKwik" (owner-text.ts). Brand mode only.
  // Batch-3: from the day the exporter says GoKwik refunds start, for windows on or after it.
  const gokwikNote = gokwikReturnsLine(state.gathered, finalized.answer, caps, state.investigation);
  if (gokwikNote) finalized.answer = `${finalized.answer}\n\n${gokwikNote}`.trim();
  // Batch-3: the last guard before send — advice cites only the answer's figures (f08, a16, a17,
  // f06), then mangled text: dangling sentences, leaked notes, duplicate rows, rupee ratios (answer-guard.ts).
  // kn-02: a number inside a dimension value the rows carry ("₹300–₹699" band) is a name, not a cited figure.
  const labelValues = executedDimensionValues(state.gathered, state.investigation);
  const advice = stripUngroundedAdvice(finalized.answer, finalized.tableData, labelValues);
  if (advice.removed.length) {
    finalized.answer = advice.answer;
    if (!hasActionSentence(finalized.answer)) {
      const followUps = groundedFollowUps(finalized.answer, finalized.followUps ?? [], finalized.tableData, labelValues);
      // 5-Oct-2026 (issue check, generic_next_step): a close grounded in the answer's rows or a
      // follow-up question about it (groundedClose), never the old "compare these figures" boilerplate.
      finalized.answer = withClose(finalized.answer, groundedClose({ ...finalized, followUps, investigation: state.investigation ?? null }, caps));
    }
  }
  const guard = textGuard(finalized.answer, finalized.tableData);
  if (guard.removed.length) {
    finalized.answer = guard.answer;
    finalized.tableData = guard.tableData as typeof finalized.tableData;
  }
  // Round 6 (j8): a sentence that refers to a table only stands when the result ships one (answer-guard.ts).
  const phantom = phantomTableRepair(finalized.answer, finalized as Parameters<typeof phantomTableRepair>[1]);
  if (phantom.removed.length) {
    finalized.answer = phantom.answer;
    guard.removed.push(...phantom.removed);
  }
  if (advice.removed.length || guard.removed.length) {
    logger.info({ question: state.question, removed: [...advice.removed, ...guard.removed] }, "ask-graph: answer guard — ungrounded advice and mangled text removed");
  }
  // B8 (J18): the question asked what to do and the executed record supports an action (a lever reading, or the built
  // table's ranked rows), but the answer has none — the code-built close is added (close-context.ts askedActionClose).
  if (evidenceCloseOn() && ASK_ROLES) {
    const asksAction = rolesReadingOf(state)?.asksAction;
    const ev = closeEvidence(state.gathered, state.investigation ?? null, caps, { asksAction, table: ASK_ANSWER_TABLE ? answerTableFor(state.gathered, tableReadingOf(state)) : null });
    const close = askedActionClose(finalized.answer, ev, asksAction, hasActionSentence);
    if (close) finalized.answer = withClose(finalized.answer, close);
  }
  if (caps) applyOwnerLabels(finalized as Parameters<typeof applyOwnerLabels>[0]);
  // 5-Oct-2026 (issue check, internal_jargon): the anomaly gate's verdict in owner words (owner-text.ts). Brand mode only, like the owner labels.
  if (caps) finalized.answer = plainGateVerdict(finalized.answer);
  // 5-Oct-2026: a "still settling" claim carries the brand's own refund-lag share (settling-line.ts; brand mode).
  const settling = await settlingLine(finalized.answer, state.gathered, edge, caps);
  if (settling) finalized.answer = `${finalized.answer}\n\n${settling}`.trim();
  // 9-Oct-2026 (ASK_DATA_INCIDENT_NOTE, off by default): a recorded data incident on the days and tables this
  // turn read gets one code-built "Data note:" line, figures from d2c's register (data-incident-note.ts).
  if (ASK_DATA_INCIDENT_NOTE) {
    const dataNote = await dataIncidentNote(finalized.answer, state.gathered);
    if (dataNote) finalized.answer = `${finalized.answer}\n\n${dataNote}`.trim();
  }
  // Fix 1 (shipped-recheck.ts): code-built lines agree with the executed rows; the shipped figures traced again
  const re = recheckShipped({ ...recheckCtx, answer: finalized.answer, tableData: finalized.tableData, draftTable: state.recheckBase?.table ?? null, question: state.question, edge });
  finalized.answer = re.answer;
  finalized.tableData = re.tableData as typeof finalized.tableData;
  recheckNotes.push(...re.changed.map((c) => `recheck: ${c}`));
  if (recheckNotes.length || re.untraced.length) {
    logger.info({ question: state.question, recheck: recheckNotes, untraced: re.untraced }, "ask-graph: shipped text re-checked");
  }
  if (recheckNotes.length) {
    finalized.iterations = {
      passes: finalized.iterations?.passes ?? state.passes,
      corrected: finalized.iterations?.corrected ?? false,
      deepDived: finalized.iterations?.deepDived ?? state.deepDived,
      findings: finalized.iterations?.findings ?? state.findings,
      residualFindings: finalized.iterations?.residualFindings ?? state.residualFindings,
      stripped: [...(finalized.iterations?.stripped ?? []), ...recheckNotes],
    };
  }
  // ASK_ANSWER_LAYOUT: the pyramid's lines survive the repairs above (answer-layout.ts).
  // A floor under the repairs (20-Nov eval, gb-worry): when they leave no prose at all — only the code's
  // Window/Convention/Data-as-of notes — the draft's prose goes back in front of those notes.
  if (!proseParasOf(finalized.answer).length && draftProse.length) {
    logger.warn({ question: state.question }, "ask-graph: the repairs left no prose — the draft's prose is restored");
    finalized.answer = [...draftProse, ...finalized.answer.split(/\n{2,}/).filter((q) => q.trim())].join("\n\n");
  }
  if (ASK_ANSWER_LAYOUT) finalized.answer = shapePyramid(layoutAnswer(finalized.answer), state.scorecard?.headline, rankedLabels(findBreakdown(state.gathered)));
  // Only a custom formula the answer quotes is offered as a draft metric (draft-metric-offer.ts).
  finalized.draftCandidates = citedDraftCalls(state.gathered, finalized.answer ?? "", finalized.tableData);
  // The column order rides beside the rows: the thread store (jsonb) re-sorts object keys.
  finalized.tableColumns = finalized.tableData?.length ? Array.from(new Set(finalized.tableData.flatMap((r) => Object.keys(r)))) : null;
  // ASK_SCORECARD: the recheck above rebuilds the Window line from every executed call, and the
  // scorecard's own calls read as one muddled window — the scorecard's line states its windows.
  if (state.scorecard) {
    const line = state.scorecard.windowLine;
    const paras = finalized.answer.split(/\n{2,}/);
    finalized.answer = (paras.some((p) => /^Window:/.test(p)) ? paras.map((p) => (/^Window:/.test(p) ? line : p)) : [...paras, line]).join("\n\n");
  }
  return { result: finalized };
}

/**
 * ASK_RULEBOOK on → the rulebook check (it supersedes the issue check: its rules hold every
 * issue). Else ASK_ISSUE_CHECK on → the issue check. Both off → END, exactly the graph before.
 */
function routeFinalize(state: AskGraphStateT): "issueCheck" | "rulebookCheck" | typeof END {
  if (!state.result) return END;
  if (ASK_RULEBOOK !== "off") return "rulebookCheck";
  return ASK_ISSUE_CHECK !== "off" ? "issueCheck" : END;
}

/**
 * The rulebook (ASK_RULEBOOK, rulebook.ts): one Jev request scores the
 * finished answer against every rule of ask-rulebook.v1.json, then routes —
 * shadow records; answer-route flags get ONE revision, re-checked once;
 * planner-route flags (answer+planner) get ONE targeted replan instead
 * (rulebookReplan), after which this node runs once more and keeps the
 * replanned answer or the pre-replan one. Never throws; never loops.
 */
/**
 * Fix 4 (6-Oct-2026): a flagged code-built line is rebuilt from the executed
 * rows for the revised prose — the same builders finalize runs. Null = no
 * builder for that line here (it is kept, or dropped if it still fails).
 */
function codeLineRebuilder(state: AskGraphStateT): CodeLineRebuilder {
  const edge = currentFreshness()?.lastDay ?? null;
  const caps = getCapabilities();
  const one = (l: string | null) => (l ? [l] : []);
  return (prefix, prose, line) => {
    switch (prefix) {
      case "Window:":
        return one(windowLine(state.gathered, { question: state.question, edge }, prose));
      case "Counted as:":
        return ASK_ROLES ? one(countedAsLine(rolesReadingOf(state), state.gathered, prose)) : null;
      case "Read as:": {
        if (!ASK_ROLES) return null;
        const ctx = { question: state.question, storeList: state.storeList, comparison: rolesReadingOf(state)?.comparison };
        // a "Read as:" line another builder made (peak-window) is not this builder's to rebuild
        return readingLines(state.gathered, ctx, "").includes(line) ? readingLines(state.gathered, ctx, prose) : null;
      }
      case "Baseline:": {
        if (!ASK_ROLES) return null;
        const l = baselineLines(state.gathered, prose);
        return l ? l.split(/\n{2,}/) : [];
      }
      case "Offsets:":
        return ASK_ROLES ? one(offsetsLine(state.investigation, prose)) : null;
      case "Convention:":
        return one(materialConventionLine(state.gathered, prose));
      case "Returns:":
        return one(gokwikReturnsLine(state.gathered, prose, caps, state.investigation));
      default:
        return null;
    }
  };
}

async function rulebookCheck(state: AskGraphStateT): Promise<Update> {
  const result = state.result;
  if (!result) return {};
  const clock = requestClock();
  const rb = state.rulebook;
  const phase = rb?.phase === "replanned" ? "after-replan" : "first";
  const spent = Math.max(summarizeUsage(state.usage).estimatedCostCents, clock?.spentCents ?? 0);
  // the table finalize attached, rebuilt the same way, for its FACTS lines
  const builtTable = ASK_ANSWER_TABLE ? answerTableFor(state.gathered, tableReadingOf(state)) : null;
  const out = await runRulebook({
    mode: ASK_RULEBOOK,
    phase,
    prior: phase === "after-replan" && rb?.prior && rb.record ? { result: rb.prior, record: rb.record } : null,
    question: state.question,
    result,
    gathered: state.gathered,
    plan: state.plan ?? null,
    investigation: state.investigation ?? null,
    dataSnapshot: state.dataSnapshot ?? null,
    caps: getCapabilities(),
    edge: currentFreshness()?.lastDay ?? null,
    // fixes 3+5 (close-context.ts): what the executed record supports as a close — a code fact for the advice rules
    closeEvidence: evidenceCloseOn()
      ? (({ kind, basis }) => ({ kind, basis }))(
          closeEvidence(state.gathered, state.investigation ?? null, getCapabilities(), {
            asksAction: rolesReadingOf(state)?.asksAction,
            table: ASK_ANSWER_TABLE ? answerTableFor(state.gathered, tableReadingOf(state)) : null,
          }),
        )
      : null,
    // answer-context audit (6-Oct): the revision reads the thread and the built table's FACTS, as the answer model did
    history: state.options.history ?? [],
    ...(builtTable ? { answerTableFacts: answerTableFactLines(builtTable) } : {}),
    spentCents: spent,
    budgetCents: ASK_QUESTION_BUDGET_CENTS,
    // fix 4: corrections have their own budget; after a replan, what the replan (planner + re-compose) cost counts against it
    correctionBudgetCents: correctionBudgetCents(),
    correctionSpentCents: phase === "after-replan" && typeof rb?.spentAtCheck === "number" ? Math.max(0, spent - rb.spentAtCheck) : 0,
    // round 6: the deadline is an IDLENESS budget — the check reads the time since the last node finished
    clock: clock ? { elapsedMs: clock.elapsedMs, idleMs: clock.idleMs, budgetMs: ASK_REQUEST_DEADLINE_MS } : null,
    turnSkip: turnSkipReason({
      failed: result.failed,
      editTarget: state.options.editTarget,
      tilePlan: state.options.tilePlan,
      destination: state.options.destination,
      proposal: !!state.proposalTurn || !!state.plan?.proposal,
      source: state.options.usageContext?.source,
      gathered: state.gathered,
    }),
  }, { rebuildCodeLine: codeLineRebuilder(state) });
  // A rejected replan ships the pre-replan answer: a copy, with this run's whole spend.
  const next: AskResult = out.result === result ? out.result : { ...out.result };
  const record: RulebookRecord & { first?: RulebookRecord } =
    phase === "after-replan" && rb?.record ? { ...out.record, first: rb.record, ...(rb.companions?.length ? { companions: rb.companions } : {}) } : out.record;
  next.review = {
    ...(next.review ?? { planAttempts: state.planAttempts, passes: state.passes, validatorFindings: [], residualFindings: [], designFindings: [] }),
    rulebook: record,
  };
  if (out.usage.length || next !== result) next.usage = summarizeUsage([...(result.usage?.calls ?? []), ...out.usage]);
  if (out.record.outcome !== "skipped" || out.record.skipped !== "off") {
    logger.info(
      { question: state.question, phase, outcome: out.record.outcome, skipped: out.record.skipped, decision: out.record.decision, flags: out.record.flags.map((f) => `${f.rule}:${f.p}@${f.sentence ?? "-"}:${f.route}`), ms: out.record.ms, cents: out.record.cents },
      "ask-graph: rulebook",
    );
  }
  const rulebook = out.replan
    ? { phase: "replan-pending" as const, prior: next, record: out.record, missing: out.replan.missing, rules: out.replan.rules, spentAtCheck: spent + out.record.cents }
    : { phase: "done" as const };
  return { result: next, rulebook, ...(out.usage.length ? { usage: out.usage } : {}) };
}

function routeRulebook(state: AskGraphStateT): "rulebookReplan" | typeof END {
  return state.rulebook?.phase === "replan-pending" ? "rulebookReplan" : END;
}

/** The replan's added calls cap — it supplies one missing piece, not a new plan. */
const RULEBOOK_REPLAN_MAX_CALLS = 4;
/** Fix 4: the code-built required companions added beside the planner's calls (rulebook.ts requiredCompanions). */
const RULEBOOK_COMPANION_MAX_CALLS = 3;

/**
 * ASK_RULEBOOK=answer+planner: the ONE targeted replan. The planner is told
 * what is missing ("missing: X", from the flagged planner-route rules) and
 * which calls already ran; only calls it adds that did not run are executed.
 * With at least one new result, the answer is re-composed once (a revision
 * pass carrying the missing note) and goes straight to finalize; with none,
 * the pre-replan answer ships unchanged.
 */
async function rulebookReplan(state: AskGraphStateT, config: LangGraphRunnableConfig): Promise<Update> {
  const emit = emitter(config);
  const rb = state.rulebook!;
  const { question, options } = state;
  const unchanged = (why: string): Update => {
    logger.info({ question, why, missing: rb.missing }, "ask-graph: rulebook replan — the pre-replan answer ships");
    const result = state.result ? { ...state.result } : state.result;
    if (result?.review?.rulebook) {
      result.review = { ...result.review, rulebook: { ...result.review.rulebook, outcome: "replan-rejected", replan: { ...(result.review.rulebook.replan ?? {}), accepted: false, why } } };
    }
    return { rulebook: { phase: "done" }, ...(result ? { result } : {}) };
  };
  const p = state.plan;
  if (!p) return unchanged("no plan to extend");
  emit("planning", `rulebook: re-planning for what is ${rb.missing ?? "missing"}`);
  const ran = state.gathered.filter((r) => r.status === "ok").slice(0, 12).map((r) => `- ${r.label}`).join("\n");
  const retryContext = [
    `- The answer was checked against the RULEBOOK and is ${rb.missing ?? "missing a piece the question needs"}.`,
    `- These calls already ran and are KEPT — do NOT plan them again:\n${ran || "- (none)"}`,
    `- Plan ONLY the additional metric calls (at most ${RULEBOOK_REPLAN_MAX_CALLS}) that supply the missing piece.`,
  ].join("\n");
  const memoryContext = [options.durableMemory, options.summary, options.activeContext, options.referenceBlock].filter(Boolean).join("\n\n") || undefined;
  const reading = ASK_ROLES ? state.route?.roles : undefined;
  const roles = reading ? { block: rolesPlannerBlock(question, reading), difficulty: reading.difficulty } : undefined;
  let planned: PlannerResult;
  try {
    planned = await planQuestion(
      question,
      options.history ?? [],
      options.destination ?? "none",
      need(state.storeList, "storeList"),
      memoryContext,
      retryContext,
      emit,
      state.uploadTables?.length ? uploadTablesBlock(state.uploadTables) : undefined,
      roles,
    );
  } catch (err) {
    if (isTransient(err)) logger.warn({ err, question }, "ask-graph: rulebook replan — planner unavailable");
    else logger.warn({ err, question }, "ask-graph: rulebook replan failed");
    return unchanged("the replan failed");
  }
  const usage = planned.usage ? [{ ...planned.usage, node: "rulebook-replan" }] : [];
  const key = (c: MetricCall) => JSON.stringify(c);
  const targeted = newCallsOnly(planned.metricCalls, state.gathered.map((r) => r.call), (c) => windowRuleCall(c, question), RULEBOOK_REPLAN_MAX_CALLS);
  // fix 4 (readout RC5): the companions a missing piece usually needs, built in code from the executed calls' shape
  const companions = requiredCompanions(state.gathered, state.investigation ?? null, additiveResult, RULEBOOK_COMPANION_MAX_CALLS);
  const added = [...targeted, ...newCallsOnly(companions.map((c) => c.call as MetricCall), [...state.gathered.map((r) => r.call), ...targeted], (c) => windowRuleCall(c, question), RULEBOOK_COMPANION_MAX_CALLS)];
  if (companions.length) logger.info({ question, companions: companions.map((c) => c.why) }, "ask-graph: rulebook replan — required companion calls");
  if (!added.length) return { ...unchanged("the replan added no new call"), ...(usage.length ? { usage } : {}) };
  emit("executing", `rulebook: computing ${added.length} added metric${added.length === 1 ? "" : "s"}`);
  const t0 = Date.now();
  const results = await executeMetricCalls(added, undefined, { uploads: state.uploadTables, owner: options.usageContext?.userId });
  const ok = results.filter((r) => r.status === "ok");
  const merged = upsertByCall(state.gathered, results);
  const trace: CallTraceEntry[] = results.map((r) => {
    const idx = merged.findIndex((m) => key(m.call) === key(r.call));
    return {
      step: Math.max(0, state.planAttempts),
      tool: "run_metric",
      args: clip(`rulebook replan: ${r.label}`, 200),
      ms: results.length ? Math.round((Date.now() - t0) / results.length) : 0,
      ok: r.status === "ok",
      ...(idx >= 0 ? { evidence: `d${idx}` } : {}),
      ...(r.status !== "ok" ? { note: clip(r.reason ?? r.status, 300) } : {}),
      engine: "graph",
    };
  });
  if (!ok.length) return { ...unchanged("no added call returned data"), gathered: results, trace, ...(usage.length ? { usage } : {}) };
  const ids = ok.map((r) => `[d${merged.findIndex((m) => key(m.call) === key(r.call))}]`).join(", ");
  return {
    plan: { ...p, metricCalls: [...p.metricCalls, ...ok.map((r) => r.call)] },
    gathered: results,
    trace,
    ...(usage.length ? { usage } : {}),
    // one re-compose: the answer node's revision pass, with the missing note as its finding
    passes: 1,
    // fix 4: the re-compose sees the previous draft, so what was right is kept rather than rewritten from scratch
    findings: [
      `[rulebook] the previous draft was ${rb.missing ?? "missing a piece the question needs"}. The added results ${ids} now hold it — answer the question with them, keep every figure that was right, and follow the RULEBOOK.${
        state.result?.answer ? ` The previous draft, for reference (keep what it got right):\n"""\n${clip(state.result.answer, 3000)}\n"""` : ""
      }`,
    ],
    wantsDepth: false,
    residualFindings: [],
    designFindings: [],
    designRevised: true,
    rulebook: { ...rb, phase: "replanned", ...(companions.length ? { companions: companions.map((c) => c.why) } : {}) },
  };
}

function routeAfterReplan(state: AskGraphStateT): "answer" | typeof END {
  return state.rulebook?.phase === "replanned" ? "answer" : END;
}

/**
 * The per-issue answer check (ASK_ISSUE_CHECK, issue-check.ts): one Jev
 * request after the code finalize step scores the finished answer on each
 * catalogue issue and points at the sentence. shadow records the flags
 * (result.review.issueCheck, the "issue-check" ledger row); drop removes a
 * flagged sentence when that is safe; revise adds one revision pass and one
 * re-check. Skipped on refusal / board / alert / edit turns, past the
 * question's budget, near the deadline and while Jev's breaker is open.
 * Never throws: a failed check ships finalize's answer.
 */
async function issueCheck(state: AskGraphStateT): Promise<Update> {
  const result = state.result;
  if (!result) return {};
  const clock = requestClock();
  const out = await runIssueCheck({
    mode: ASK_ISSUE_CHECK,
    question: state.question,
    result,
    gathered: state.gathered,
    dataSnapshot: state.dataSnapshot ?? null,
    caps: getCapabilities(),
    edge: currentFreshness()?.lastDay ?? null,
    spentCents: Math.max(summarizeUsage(state.usage).estimatedCostCents, clock?.spentCents ?? 0),
    budgetCents: ASK_QUESTION_BUDGET_CENTS,
    // ASK_REQUEST_DEADLINE_MS is the run's idleness budget (round 6): the check
    // reads the time since the last node finished, not the request's total.
    clock: clock ? { elapsedMs: clock.idleMs, budgetMs: ASK_REQUEST_DEADLINE_MS } : null,
    turnSkip: turnSkipReason({
      failed: result.failed,
      editTarget: state.options.editTarget,
      tilePlan: state.options.tilePlan,
      destination: state.options.destination,
      proposal: !!state.proposalTurn || !!state.plan?.proposal,
      source: state.options.usageContext?.source,
      gathered: state.gathered,
    }),
  });
  const next = out.result;
  next.review = {
    ...(next.review ?? { planAttempts: state.planAttempts, passes: state.passes, validatorFindings: [], residualFindings: [], designFindings: [] }),
    issueCheck: out.record,
  };
  if (out.usage.length) next.usage = summarizeUsage([...(result.usage?.calls ?? []), ...out.usage]);
  if (out.record.outcome !== "skipped" || out.record.skipped !== "off") {
    logger.info(
      { question: state.question, outcome: out.record.outcome, skipped: out.record.skipped, flags: out.record.flags.map((f) => `${f.issue}:${f.p}@${f.sentence ?? "-"}:${f.applied}`), ms: out.record.ms, cents: out.record.cents },
      "ask-graph: issue check",
    );
  }
  return { result: next, ...(out.usage.length ? { usage: out.usage } : {}) };
}

// ── Graph ─────────────────────────────────────────────────────────────────────

/**
 * The compiled graph. `router` defaults to ASK_ROUTER. Off: exactly the
 * pre-router graph — no router nodes, every edge as it was. On: the router
 * fans out from START beside loadContext, both join at dispatch, and the
 * edit skip / overturn edges are added (buildRoutedGraph).
 */
export function buildAskGraph(opts: { router?: boolean } = {}) {
  // The routed builder has three more node names in its type; the compiled
  // graph's state, input and output are the same, so it is typed as the plain one.
  return (opts.router ?? ASK_ROUTER) ? (buildRoutedGraph() as unknown as ReturnType<typeof buildPlainGraph>) : buildPlainGraph();
}

/**
 * A node that refuses to START once the caller aborted the run (ask-abort.ts;
 * WhatsApp cancel / correction): the node in flight finishes (its usage is
 * metered), the next one throws AskAbortedError, which is not transient, so
 * no retry fires and the run ends at this node boundary.
 */
function abortable<F extends (...args: never[]) => unknown>(fn: F): F {
  return ((...args: Parameters<F>) => {
    throwIfAskAborted();
    return fn(...args);
  }) as F;
}

/** Every node both graphs share, with the same retry policies. */
function sharedNodes() {
  return new StateGraph(AskGraphState)
    .addNode("loadContext", abortable(loadContext), { retryPolicy: TRANSIENT_RETRY })
    // "planQuestion", not "plan": a node may not share its name with a state key.
    .addNode("planQuestion", abortable(plan), { retryPolicy: PATIENT_RETRY })
    .addNode("executeMetrics", abortable(executeMetricsAndBoards))
    .addNode("rca", abortable(rca), { retryPolicy: TRANSIENT_RETRY })
    // Anomaly gate v2 — reached only when ASK_GATE_V2=on (routeExecute).
    .addNode("anomalyGate", abortable(anomalyGate), { retryPolicy: TRANSIENT_RETRY })
    .addNode("anomalyTriage", abortable(anomalyTriage), { retryPolicy: TRANSIENT_RETRY })
    .addNode("answer", abortable(withHandoffFallback("answer", answerWithScorecard)), { retryPolicy: PATIENT_RETRY })
    .addNode("validate", abortable(validate))
    .addNode("deepDive", abortable(deepDive), { retryPolicy: TRANSIENT_RETRY })
    .addNode("designReview", abortable(designReview), { retryPolicy: TRANSIENT_RETRY })
    .addNode("finalize", abortable(finalize))
    .addNode("issueCheck", abortable(issueCheck))
    .addNode("rulebookCheck", abortable(rulebookCheck))
    .addNode("rulebookReplan", abortable(rulebookReplan))
    // The agent engine: `agent` routes itself with a Command to one of its
    // declared ends; `agentTools` always returns to it.
    .addNode("agent", abortable(withHandoffFallback("agent", agent)), { retryPolicy: TRANSIENT_RETRY, ends: ["agentTools", "answer", "agent", "validate"] })
    .addNode("agentTools", abortable(agentTools))
    // ASK_AGENT_VERIFY's validator re-entry — reached only with the flag on (routeReview).
    .addNode("agentReentry", abortable(agentReentry))
    // ASK_AGENT_ON_GAPS's handoff after the revise pass — reached only with the flag on (routeReview).
    .addNode("gapsHandoff", abortable(gapsHandoff))
    // ASK_AGENT_ON_UNAVAILABLE's handoff for a not-available answer — reached only with the flag on (routeReview).
    .addNode("unavailableHandoff", abortable(unavailableHandoff))
    // ASK_WORKFLOW_PROPOSALS's proposal nodes — reached only with the flag on (routeExecute).
    .addNode("proposeCard", abortable(proposeCardNode), { retryPolicy: TRANSIENT_RETRY })
    .addNode("draftPulse", abortable(draftPulseNode), { retryPolicy: TRANSIENT_RETRY });
}

/**
 * ASK_ROUTER=on. START fans out to loadContext AND router; both join at
 * dispatch (a waiting edge), which routes to planQuestion / agent as
 * loadContext did, or straight to executeMetrics on an edit skip. The
 * escape hatch adds answer -.-> overturnSkip and validate -.-> overturnSkip,
 * and overturnSkip --> planQuestion. The rest is the plain graph's edges.
 */
function buildRoutedGraph() {
  return sharedNodes()
    // No retry policy: classifyRoute retries its own transient errors and never throws.
    .addNode("router", abortable(router))
    .addNode("dispatch", abortable(dispatch))
    .addNode("overturnSkip", abortable(overturnSkip))
    // ASK_ROLES's metric composer — reached only with the flag on (routeDispatch / routeExecuteRouted).
    .addNode("compose", abortable(compose), { retryPolicy: TRANSIENT_RETRY })
    .addEdge(START, "loadContext")
    .addEdge(START, "router")
    .addEdge(["loadContext", "router"], "dispatch")
    .addConditionalEdges("dispatch", routeDispatch, ["planQuestion", "agent", "executeMetrics", "compose"])
    .addConditionalEdges("compose", routeCompose, ["answer", "planQuestion"])
    .addEdge("overturnSkip", "planQuestion")
    .addEdge("agentTools", "agent")
    .addEdge("planQuestion", "executeMetrics")
    .addConditionalEdges("executeMetrics", routeExecuteRouted, ["planQuestion", "rca", "answer", "anomalyGate", "agent", "proposeCard", "draftPulse", "compose"])
    .addEdge("proposeCard", "answer")
    .addEdge("draftPulse", "answer")
    .addEdge("anomalyGate", "anomalyTriage")
    .addConditionalEdges("anomalyTriage", routeTriage, ["answer", "rca"])
    .addEdge("rca", "answer")
    .addConditionalEdges("answer", routeAnswer, ["validate", "overturnSkip"])
    .addConditionalEdges("validate", routeReview, ["deepDive", "answer", "designReview", "finalize", "overturnSkip", "agentReentry", "gapsHandoff", "unavailableHandoff"])
    .addEdge("agentReentry", "agent")
    .addEdge("gapsHandoff", "agent")
    .addEdge("unavailableHandoff", "agent")
    .addEdge("deepDive", "answer")
    .addConditionalEdges("designReview", routeDesignReview, ["answer", "finalize"])
    .addConditionalEdges("finalize", routeFinalize, ["issueCheck", "rulebookCheck", END])
    .addEdge("issueCheck", END)
    .addConditionalEdges("rulebookCheck", routeRulebook, ["rulebookReplan", END])
    .addConditionalEdges("rulebookReplan", routeAfterReplan, ["answer", END]);
}

/** ASK_ROUTER off (the default): the graph exactly as it was before the router. */
function buildPlainGraph() {
  return new StateGraph(AskGraphState)
    .addNode("loadContext", abortable(loadContext), { retryPolicy: TRANSIENT_RETRY })
    // "planQuestion", not "plan": a node may not share its name with a state key.
    .addNode("planQuestion", abortable(plan), { retryPolicy: PATIENT_RETRY })
    .addNode("executeMetrics", abortable(executeMetricsAndBoards))
    .addNode("rca", abortable(rca), { retryPolicy: TRANSIENT_RETRY })
    // Anomaly gate v2 — reached only when ASK_GATE_V2=on (routeExecute).
    .addNode("anomalyGate", abortable(anomalyGate), { retryPolicy: TRANSIENT_RETRY })
    .addNode("anomalyTriage", abortable(anomalyTriage), { retryPolicy: TRANSIENT_RETRY })
    .addNode("answer", abortable(withHandoffFallback("answer", answerWithScorecard)), { retryPolicy: PATIENT_RETRY })
    .addNode("validate", abortable(validate))
    .addNode("deepDive", abortable(deepDive), { retryPolicy: TRANSIENT_RETRY })
    .addNode("designReview", abortable(designReview), { retryPolicy: TRANSIENT_RETRY })
    .addNode("finalize", abortable(finalize))
    .addNode("issueCheck", abortable(issueCheck))
    .addNode("rulebookCheck", abortable(rulebookCheck))
    .addNode("rulebookReplan", abortable(rulebookReplan))
    // The agent engine: `agent` routes itself with a Command to one of its
    // declared ends; `agentTools` always returns to it.
    .addNode("agent", abortable(withHandoffFallback("agent", agent)), { retryPolicy: TRANSIENT_RETRY, ends: ["agentTools", "answer", "agent", "validate"] })
    .addNode("agentTools", abortable(agentTools))
    // ASK_AGENT_VERIFY's validator re-entry — reached only with the flag on (routeReview).
    .addNode("agentReentry", abortable(agentReentry))
    // ASK_AGENT_ON_GAPS's handoff after the revise pass — reached only with the flag on (routeReview).
    .addNode("gapsHandoff", abortable(gapsHandoff))
    // ASK_AGENT_ON_UNAVAILABLE's handoff for a not-available answer — reached only with the flag on (routeReview).
    .addNode("unavailableHandoff", abortable(unavailableHandoff))
    // ASK_WORKFLOW_PROPOSALS's proposal nodes — reached only with the flag on (routeExecute).
    .addNode("proposeCard", abortable(proposeCardNode), { retryPolicy: TRANSIENT_RETRY })
    .addNode("draftPulse", abortable(draftPulseNode), { retryPolicy: TRANSIENT_RETRY })
    .addEdge(START, "loadContext")
    .addConditionalEdges("loadContext", routeEngine, ["planQuestion", "agent"])
    .addEdge("agentTools", "agent")
    .addEdge("planQuestion", "executeMetrics")
    .addConditionalEdges("executeMetrics", routeExecute, ["planQuestion", "rca", "answer", "anomalyGate", "agent", "proposeCard", "draftPulse"])
    .addEdge("proposeCard", "answer")
    .addEdge("draftPulse", "answer")
    .addEdge("anomalyGate", "anomalyTriage")
    .addConditionalEdges("anomalyTriage", routeTriage, ["answer", "rca"])
    .addEdge("rca", "answer")
    .addEdge("answer", "validate")
    .addConditionalEdges("validate", routeReview, ["deepDive", "answer", "designReview", "finalize", "agentReentry", "gapsHandoff", "unavailableHandoff"])
    .addEdge("agentReentry", "agent")
    .addEdge("gapsHandoff", "agent")
    .addEdge("unavailableHandoff", "agent")
    .addEdge("deepDive", "answer")
    .addConditionalEdges("designReview", routeDesignReview, ["answer", "finalize"])
    .addConditionalEdges("finalize", routeFinalize, ["issueCheck", "rulebookCheck", END])
    .addEdge("issueCheck", END)
    .addConditionalEdges("rulebookCheck", routeRulebook, ["rulebookReplan", END])
    .addConditionalEdges("rulebookReplan", routeAfterReplan, ["answer", END]);
}

// ── Checkpointer (Phase 3) ────────────────────────────────────────────────────

/**
 * ASK_CHECKPOINTER=postgres persists every step's state to the existing Neon
 * DB (tables created by setup() on first use; swept by the retention sweep
 * below). thread_id is per RUN,
 * namespaced by the conversation thread ("<threadId>/<uuid>") — the
 * conversation store stays the product's history surface; the checkpointer
 * adds crash-resume + step replay for debugging, and is the substrate for
 * interrupt()-based approval (Phase 4). Callers without a thread id run
 * un-checkpointed. Unset/other = in-memory only (no persistence).
 */
const CHECKPOINT_SCHEMA = "ask_graph";
/** Runs older than this are swept from the checkpoint tables (Neon storage is not free). */
const RETENTION_DAYS = Number(process.env.ASK_CHECKPOINT_RETENTION_DAYS ?? 14);
const SWEEP_INTERVAL_MS = 24 * 60 * 60 * 1000;

/**
 * LangGraph checkpoint ids are UUIDv6 (time-ordered): the first 60 bits are
 * a 100-ns count since 1582-10-15. Decode to epoch ms — no created_at column
 * exists on the saver's tables, so this is how old a run is.
 */
export function checkpointIdToMs(id: string): number | null {
  const hex = id.replace(/-/g, "");
  if (hex.length !== 32 || hex[12] !== "6") return null;
  const ticks = BigInt(`0x${hex.slice(0, 12)}${hex.slice(13, 16)}`);
  return Number(ticks / 10000n) - 12219292800000;
}

/**
 * Retention sweep: delete every run (thread) whose LAST checkpoint is older
 * than RETENTION_DAYS, through the saver's own deleteThread (all three
 * tables). Best-effort; failures are logged, never thrown.
 */
async function pruneOldRuns(
  saver: { deleteThread(threadId: string): Promise<void> },
  pool: { query(sql: string): Promise<{ rows: { thread_id: string; last: string }[] }> },
): Promise<void> {
  try {
    const cutoff = Date.now() - RETENTION_DAYS * 24 * 60 * 60 * 1000;
    const { rows } = await pool.query(
      `select thread_id, max(checkpoint_id) as last from ${CHECKPOINT_SCHEMA}.checkpoints group by thread_id`,
    );
    const stale = rows.filter((r) => {
      const ms = checkpointIdToMs(r.last);
      return ms !== null && ms < cutoff;
    });
    for (const r of stale) await saver.deleteThread(r.thread_id);
    if (stale.length) logger.info({ pruned: stale.length, retentionDays: RETENTION_DAYS }, "ask-graph: pruned old checkpoint runs");
  } catch (err) {
    logger.warn({ err }, "ask-graph: checkpoint retention sweep failed (will retry next interval)");
  }
}

let checkpointerPromise: Promise<WriteBehindSaver | null> | null = null;
function getCheckpointer(): Promise<WriteBehindSaver | null> {
  if (checkpointerPromise) return checkpointerPromise;
  checkpointerPromise = (async () => {
    if (process.env.ASK_CHECKPOINTER !== "postgres") return null;
    try {
      // Reuse the app's pg pool (Neon connection limits) rather than opening a second one.
      const [{ PostgresSaver }, { pool }] = await Promise.all([
        import("@langchain/langgraph-checkpoint-postgres"),
        import("@workspace/db"),
      ]);
      const pg = new PostgresSaver(pool, undefined, { schema: CHECKPOINT_SCHEMA });
      await pg.setup();
      // Write-behind: the graph reads/writes memory; Neon is written in the
      // background (the bench showed synchronous checkpoint writes cost ~+3 s/question).
      const saver = new WriteBehindSaver(pg, (err) => logger.warn({ err }, "ask-graph: background checkpoint write failed"));
      logger.info({ schema: CHECKPOINT_SCHEMA, retentionDays: RETENTION_DAYS }, "ask-graph: Postgres checkpointer ready (write-behind)");
      void pruneOldRuns(pg, pool);
      const timer = setInterval(() => void pruneOldRuns(pg, pool), SWEEP_INTERVAL_MS);
      timer.unref();
      return saver;
    } catch (err) {
      logger.error({ err }, "ask-graph: checkpointer setup failed — running without checkpoints");
      return null;
    }
  })();
  return checkpointerPromise;
}

type Compiled = ReturnType<ReturnType<typeof buildAskGraph>["compile"]>;
let plainGraph: Compiled | null = null;
let checkpointedGraph: Compiled | null = null;

async function getGraph(wantCheckpoints: boolean): Promise<{ graph: Compiled; checkpointed: boolean }> {
  if (wantCheckpoints) {
    const saver = await getCheckpointer();
    if (saver) {
      checkpointedGraph ??= buildAskGraph().compile({ checkpointer: saver });
      return { graph: checkpointedGraph, checkpointed: true };
    }
  }
  plainGraph ??= buildAskGraph().compile();
  return { graph: plainGraph, checkpointed: false };
}

/** Test hook: drop compiled graphs so a test can re-mock nodes' dependencies. */
export function resetAskGraphForTests(): void {
  plainGraph = null;
  checkpointedGraph = null;
  checkpointerPromise = null;
}

// ── Entry points ──────────────────────────────────────────────────────────────

/**
 * Drain one graph stream: bridge stage events to onEvent, return finalize's
 * result with per-node wall-clock timing attached (each "updates" chunk marks
 * a node's completion; the gap since the previous one is that node's time).
 */
async function drain(
  stream: AsyncIterable<[string, unknown]>,
  onEvent?: (stage: string, detail?: string) => void,
  engine: "graph" | "agent" = "graph",
  /** Filled with every completed node's usage rows (an aborted run's ledger reads it). */
  completedUsage?: LlmUsage[],
): Promise<AskResult | undefined> {
  let result: AskResult | undefined;
  const t0 = Date.now();
  let mark = t0;
  const stages: Record<string, number> = {};
  // "updates" gives each node's returned patch; the finalize patch carries
  // the result. "custom" carries the stage events written by the nodes.
  for await (const [mode, chunk] of stream) {
    if (mode === "custom") {
      const ev = chunk as { stage: string; detail?: string };
      onEvent?.(ev.stage, ev.detail);
    } else {
      const now = Date.now();
      // A node only ever reaches an "updates" chunk by RESOLVING — LangGraph
      // never emits one for a mid-retry attempt — so this is exactly the
      // "a node completed" progress signal request-deadline.ts's idleness
      // clock wants (see TRANSIENT_RETRY's comment for why stage events
      // aren't used instead).
      markProgress(now);
      const patches = chunk as Record<string, Update | undefined>;
      if (completedUsage) {
        for (const patch of Object.values(patches)) {
          const u = (patch as { usage?: unknown } | undefined)?.usage;
          if (Array.isArray(u)) completedUsage.push(...(u as LlmUsage[]));
        }
      }
      for (const node of Object.keys(patches)) {
        // The second answer pass shows up as "revise", the plan-retry loop's
        // second planQuestion/executeMetrics pass as "replan"/"reexecute" —
        // same reasoning each time: fold a repeat visit into the first
        // pass's bucket and a wasted-then-fixed run's timing is
        // indistinguishable from a normal one.
        const key =
          node === "answer" && stages["answer"] !== undefined
            ? "revise"
            : node === "planQuestion" && stages["planQuestion"] !== undefined
              ? "replan"
              : node === "executeMetrics" && stages["executeMetrics"] !== undefined
                ? "reexecute"
                : node;
        stages[key] = (stages[key] ?? 0) + (now - mark);
      }
      mark = now;
      if (patches["finalize"]?.result) result = patches["finalize"].result as AskResult;
      // ASK_ISSUE_CHECK: the check's node returns the answer it checked (and may have changed).
      if (patches["issueCheck"]?.result) result = patches["issueCheck"].result as AskResult;
      // ASK_RULEBOOK: the rulebook's node returns the answer it checked (revised, or the pre-replan one).
      if (patches["rulebookCheck"]?.result) result = patches["rulebookCheck"].result as AskResult;
      if (patches["rulebookReplan"]?.result) result = patches["rulebookReplan"].result as AskResult;
      // WhatsApp cancel / correction: stop at this node boundary (leaving the
      // loop closes the stream, so no further node starts).
    }
  }
  if (result) result.timing = { engine, totalMs: Date.now() - t0, stages };
  return result;
}

/**
 * The agent loop is two nodes per step, so its super-step count grows with
 * the budget; the default recursion limit of 25 would end a long-but-legal
 * run. Sized from the budgets: 2 super-steps per turn plus the answer path.
 */
const AGENT_RECURSION_LIMIT = 2 * Number(process.env.ASK_AGENT_MAX_TURNS ?? 10) + 24;
/**
 * ASK_AGENT_VERIFY's headroom on top: the re-entry node and its extra turns
 * (two super-steps each), a rejected finish's extra step, and a second
 * answer → validate → review round.
 */
const AGENT_VERIFY_HEADROOM = 2 * AGENT_REENTRY_TURNS + 10;
/**
 * ASK_AGENT_ON_GAPS's headroom: a whole workflow pass (plan, execute, answer,
 * validate, revise, validate) runs BEFORE the loop, then the handoff node.
 */
const AGENT_GAPS_HEADROOM = 12;

/**
 * The recursion limit a run needs. The recovery route can enter the loop from
 * a graph run too, so the loop-sized limit applies whenever the loop is
 * reachable. The router adds a super-step (the join) and, on an overturned
 * edit skip, a whole second plan → answer → validate pass, so it gets the
 * same headroom.
 */
function recursionConfig(engine: "graph" | "agent"): { recursionLimit?: number } {
  const base: { recursionLimit?: number } =
    engine === "agent" || ASK_AGENT_RECOVERY || ASK_ROUTER || ASK_AGENT_ON_GAPS
      ? { recursionLimit: AGENT_RECURSION_LIMIT + (ASK_AGENT_VERIFY ? AGENT_VERIFY_HEADROOM : 0) + (ASK_AGENT_ON_GAPS ? AGENT_GAPS_HEADROOM : 0) }
      : {};
  // ASK_RULEBOOK's checks and its one replan → answer → validate → finalize → re-check round.
  return ASK_RULEBOOK !== "off" ? { recursionLimit: (base.recursionLimit ?? 25) + RULEBOOK_HEADROOM } : base;
}

/** rulebookCheck, rulebookReplan, answer, validate, finalize, rulebookCheck — and slack. */
const RULEBOOK_HEADROOM = 8;

/**
 * Whether `runId` can be resumed — POST /api/ask/resume asks BEFORE it opens
 * its stream, so "nothing to resume" is a plain 404 / 409 the client falls
 * back on, not an error event mid-stream. `question` is the run's own
 * question (graph state), so the route can refuse a run that belongs to an
 * earlier turn. Throws only when the checkpoint store itself is unreachable.
 */
export type ResumeStatus =
  | { status: "resumable" | "finished"; question: string | null }
  | { status: "no-checkpointer" | "no-checkpoint"; question: null };
export async function resumeStatus(runId: string): Promise<ResumeStatus> {
  const { graph, checkpointed } = await getGraph(true);
  if (!checkpointed) return { status: "no-checkpointer", question: null };
  const snapshot = await graph.getState({ configurable: { thread_id: runId } });
  const question = typeof snapshot.values?.question === "string" ? snapshot.values.question : null;
  if (snapshot.values?.result) return { status: "finished", question };
  if (!snapshot.next?.length) return { status: "no-checkpoint", question: null };
  return { status: "resumable", question };
}

/**
 * Phase 3 — resume a checkpointed run that died mid-way (process restart,
 * upstream outage past the retry budget): LangGraph re-enters at the first
 * node that has no checkpoint, with every completed node's state intact —
 * so a run that crashed in `answer` does NOT re-plan or re-execute metrics.
 * Never throws. Nothing to resume resolves to the failed fallback with
 * `failureReason` "resume-unavailable" (no checkpointer) or "no-checkpoint"
 * (no checkpoint for `runId`) and no runId; a resumed run that fails AGAIN
 * keeps its runId — its checkpoint is still there, one node further on.
 */
export async function resumeAskGraph(
  runId: string,
  onEvent?: (stage: string, detail?: string) => void,
): Promise<AskResult> {
  let question = "(resumed run)";
  const observed: ObservedUsage = { rows: [], atProgress: 0 };
  let resumeGraph: Awaited<ReturnType<typeof getGraph>>["graph"] | undefined;
  let metered = 0;
  try {
    const { graph, checkpointed } = await getGraph(true);
    resumeGraph = graph;
    if (!checkpointed) return { ...failedResult(question, new Error("ask-graph: no checkpointer configured")), failureReason: "resume-unavailable" };
    const config = { configurable: { thread_id: runId } };
    const snapshot = await graph.getState(config);
    if (typeof snapshot.values?.question === "string") question = snapshot.values.question;
    if (snapshot.values?.result) return snapshot.values.result as AskResult;
    if (!snapshot.next?.length) {
      return { ...failedResult(question, new Error(`ask-graph: no resumable checkpoint for run ${runId}`)), failureReason: "no-checkpoint" };
    }
    const engine = (snapshot.values?.options as GraphOptions | undefined)?.engine === "agent" ? "agent" : "graph";
    // Round 6: the failed attempt's run row metered the calls in this checkpoint (failedAttemptUsage)
    metered = Array.isArray(snapshot.values?.usage) ? (snapshot.values.usage as LlmUsage[]).length : 0;
    // `null` input = continue from the checkpoint, don't start over. Same
    // idleness budget as a fresh run (fix/ask-request-deadline) — a resumed
    // run that hits the same exhausted fallback chain again should not wait
    // out a second full multi-minute retry cycle either.
    const result = await withRequestDeadline(
      ASK_REQUEST_DEADLINE_MS,
      async () => drain(await graph.stream(null, { ...config, ...recursionConfig(engine), streamMode: ["updates", "custom"] }), onEvent, engine),
      onEvent,
      observed,
    );
    if (!result) throw new Error("ask-graph: resumed run ended without a result");
    result.runId = runId;
    // Round 6: the failed attempt's run row carries the calls made before it failed
    // (failedAttemptUsage), so the resumed answer meters only the calls made after the checkpoint.
    const calls = result.usage?.calls ?? [];
    if (metered && calls.length >= metered) result.usage = summarizeUsage(calls.slice(metered));
    return result;
  } catch (err) {
    // deadlineWasExceeded is diagnostic only here — it never changes what
    // happens next. release() below (like runAskGraph's) only ever evicts the
    // write-behind saver's in-memory copy; Postgres already has this
    // attempt's writes, so a deadline-exceeded resume is exactly as resumable
    // again as any other failed resume (see the "resumed run that fails
    // AGAIN keeps its runId" case, graph-resume.test.ts).
    logger.error({ err, runId, engine: "graph", deadlineExceeded: deadlineWasExceeded(err) }, "ask-service: resume failed");
    return withObservedUsage({ ...failedResult(question, err), runId }, await failedAttemptUsage(resumeGraph, runId, observed, metered));
  } finally {
    void getCheckpointer()
      .then((s) => s?.release(runId))
      .catch((err) => logger.warn({ err, runId }, "ask-graph: checkpoint release failed"));
  }
}

/**
 * Round 6: a failed attempt carries the usage of the calls it made, so the
 * ledger records its spend instead of 0¢ (a failed AskResult had no
 * usage.calls). Without a checkpoint: every Gemini response the policy
 * observed in the attempt. With one (the run can be resumed): the nodes that
 * finished, from the checkpoint's own usage (less the `metered` rows a
 * previous attempt's row already holds), plus the responses of the node in
 * flight — the resume then meters only what runs after the checkpoint. With
 * none at all the ledger marks the attempt "spend unknown"
 * (llm-usage-ledger.ts withSpendNote).
 */
export async function failedAttemptUsage(
  graph: { getState: (config: { configurable: { thread_id: string } }) => Promise<{ values?: Record<string, unknown> }> } | undefined,
  runId: string | undefined,
  observed: ObservedUsage,
  metered = 0,
): Promise<LlmUsage[]> {
  if (!graph || !runId) return observed.rows;
  let completed: LlmUsage[] = [];
  try {
    const snap = await graph.getState({ configurable: { thread_id: runId } });
    completed = Array.isArray(snap.values?.usage) ? (snap.values!.usage as LlmUsage[]) : [];
  } catch (err) {
    logger.warn({ err, runId }, "ask-graph: failed attempt's checkpoint usage unreadable — in-flight usage only");
  }
  return [...completed.slice(metered), ...observed.rows.slice(observed.atProgress)];
}

export function withObservedUsage(failed: AskResult, observed: LlmUsage[]): AskResult {
  if (!observed.length || failed.usage?.calls?.length) return failed;
  return { ...failed, usage: summarizeUsage(observed) };
}

/**
 * Run the graph for one question: resolves to an AskResult, never throws
 * (failures become the failed fallback), stage events reach `opts.onEvent`
 * in order as each node runs.
 */
export async function runAskGraph(question: string, opts: AskOptions = {}): Promise<AskResult> {
  // `signal` is the caller's abort, never graph state (it would be checkpointed).
  const { onEvent, threadId, signal, ...options } = opts;
  const runId = threadId ? `${threadId}/${randomUUID()}` : undefined;
  let checkpointed = false;
  const observed: ObservedUsage = { rows: [], atProgress: 0 };
  const completedUsage: LlmUsage[] = [];
  let runGraph: Awaited<ReturnType<typeof getGraph>>["graph"] | undefined;
  try {
    const got = await getGraph(Boolean(runId));
    checkpointed = got.checkpointed;
    runGraph = got.graph;
    const engine = options.engine === "agent" ? "agent" : "graph";
    const config = {
      ...(checkpointed && runId ? { configurable: { thread_id: runId } } : {}),
      ...recursionConfig(engine),
    };
    const input = { question, options };

    // fix/ask-request-deadline: the idleness budget every node's RetryPolicy
    // (TRANSIENT_RETRY) checks before starting another attempt. Wraps the
    // whole stream so it's in scope for every node and every retry backoff
    // sleep, never just the first attempt — including every turn of the
    // agent loop (the "agent" node shares TRANSIENT_RETRY too, and each turn
    // is its own node visit, so markProgress() in drain() resets the idle
    // clock on every turn that actually completes, same as a workflow node).
    throwIfAskAborted(signal);
    const result = await withAskAbort(signal, () =>
      withRequestDeadline(
        ASK_REQUEST_DEADLINE_MS,
        async () =>
          drain(
            await got.graph.stream(input, { ...config, streamMode: ["updates", "custom"] }),
            onEvent,
            engine,
            completedUsage,
          ),
        onEvent,
        observed,
      ),
    );
    if (!result) throw new Error("ask-graph: graph ended without a result");
    if (checkpointed && runId) result.runId = runId;
    return result;
  } catch (err) {
    if (signal?.aborted) {
      // The caller aborted (WhatsApp cancel / correction): not an error. The
      // calls made so far are carried so the ledger records the partial spend
      // with status "cancelled" (llm-usage-ledger.ts).
      logger.info({ question: question.slice(0, 160), engine: "graph" }, "ask-graph: run aborted by the caller");
      // Completed nodes' usage from the stream itself, plus the Gemini responses
      // observed after the last completed node (a call that was in flight).
      const usage = [...completedUsage, ...observed.rows.slice(observed.atProgress)];
      const cancelled = withObservedUsage({ ...failedResult(question, err), answer: "Cancelled by the user.", failureReason: ASK_CANCELLED }, usage);
      if (checkpointed && runId) cancelled.runId = runId;
      return cancelled;
    }
    logger.error({ err, question, engine: "graph", deadlineExceeded: deadlineWasExceeded(err) }, "ask-service: LLM error");
    // A checkpointed run that died keeps its checkpoints (release below only
    // drops the in-memory copy once the Postgres writes land), so the failure
    // carries its runId: Retry resumes it at the node that failed
    // (POST /api/ask/resume) instead of starting over. True whether the node
    // failed outright or the request's idleness budget refused it a further
    // retry — nothing here treats those two differently.
    const failed = withObservedUsage(failedResult(question, err), await failedAttemptUsage(checkpointed ? runGraph : undefined, checkpointed ? runId : undefined, observed));
    if (checkpointed && runId) failed.runId = runId;
    return failed;
  } finally {
    // Let the background checkpoint writes land, then drop the run from
    // memory (Postgres stays the durable copy either way — see
    // checkpoint-write-behind.ts's release()).
    if (runId) {
      void getCheckpointer()
        .then((s) => s?.release(runId))
        .catch((err) => logger.warn({ err, runId }, "ask-graph: checkpoint release failed"));
    }
  }
}
