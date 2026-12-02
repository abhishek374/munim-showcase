/**
 * Board and pulse proposals in the WORKFLOW (ASK_WORKFLOW_PROPOSALS=on,
 * 15-Sep). The architecture is hybrid — the workflow first, the agent as
 * fallback — so most board and pulse turns never reach the agent's
 * propose_card / draft_pulse tools. This module lets the workflow make the
 * same proposal in code: it decides WHEN a turn gets one and HOW its data is
 * found, then builds the tool arguments the model would have written and hands
 * them to the SAME functions (propose-card.ts proposeCard, draft-pulse.ts
 * draftPulse), so card-rules, buildBoardCardSpec, the placement scoring and
 * design review are one implementation for both engines. Pure apart from those
 * calls (their board/pulse lookups and the draft's preview call are injectable).
 *
 *   decideWorkflowProposal — the node (proposeCard | draftPulse), the origin
 *     (board / tile / pulse / plain, from the request's context) and the mode:
 *       structural: remove / move a tile — no data at all;
 *       reuse:      a presentation-only or "add this to my board" / "send me
 *                   this every morning" turn — the tile's stored plan or the
 *                   previous answer's calls, re-executed, no planner (the
 *                   router's editGuard on the message with its pin / schedule
 *                   phrasing removed);
 *       plan:       anything that needs new data — the planner runs first.
 *   workflowProposeCard / workflowDraftPulse — the args, from the question,
 *     the plan's results in the ledger and the reused answer, then the tool.
 */
import type { GraphOptions } from "./graph.js";
import type { executeMetricCalls, MetricResult } from "./metric-tool.js";
import type { PlannerResult } from "./planner.js";
import { editGuard, type PreviousAnswer, type RouteLabel } from "./router.js";
import { chartAsked, TITLE_MAX } from "./card-rules.js";
import type { VisualChartType } from "./visual-answer.js";
import { structuralIntent, type CardProposalsDeps } from "./card-proposals.js";
import { buildProposedCard, proposeCard, type BoardToolProposal } from "./propose-card.js";
import { draftPulse, type PulseToolProposal } from "./draft-pulse.js";
import { ENTITY_LABELS, titleCase, windowLabelOf } from "./breakdown-shape.js";
import { SEMANTIC_LAYER } from "./semantic-layer/schema.js";
import { METRICS_REGISTRY, type Cadence } from "./semantic-layer/metrics-registry.js";

export type ProposalOrigin = "board" | "tile" | "pulse" | "plain";
export type ProposalNode = "proposeCard" | "draftPulse";
export type ProposalMode = "structural" | "reuse" | "plan";

/** This turn's proposal decision — on graph state and, for telemetry, AskResult.route.proposal. */
export interface WorkflowProposalTurn {
  node: ProposalNode;
  origin: ProposalOrigin;
  mode: ProposalMode;
  /** Where a reuse turn's calls come from: the tile's stored plan or the previous answer. */
  reuseFrom?: "tile" | "previous";
  /** Why this mode (the guard's verdict, or what was missing). */
  reason: string;
}

type ProposalOptions = Pick<GraphOptions, "editTarget" | "tilePlan" | "previousAnswer" | "attachments" | "referenceBlock" | "engine" | "destination">;

/** Where the request came from — the UI's context kinds (routes/ask.ts sets editTarget from them). */
export function proposalOrigin(editTarget: GraphOptions["editTarget"]): ProposalOrigin {
  switch (editTarget?.kind) {
    case "board":
      return "board";
    case "tile":
      return "tile";
    case "pulse":
    case "pulse-card":
      return "pulse";
    default:
      return "plain";
  }
}

/**
 * A delivery ask in words: send / deliver / schedule / subscribe / alert, a
 * cadence phrase, "add this to the pulse". A bare "pulse" or "weekly" does not
 * count — "what's in this pulse?" and "weekly sales" are questions.
 */
export const PULSE_ASK_RE =
  /\b(?:send|deliver|schedul\w*|subscrib\w*|remind\s+me|alert\s+me|notify\s+me|(?:every|each)\s+(?:morning|evening|day|week|weekday|monday|tuesday|wednesday|thursday|friday|saturday|sunday)|add\s+(?:this|it|that)\s+to\s+(?:the|this|my)\s+pulse|as\s+a\s+(?:new\s+)?pulse)\b/i;

/** The pin / add-to-board phrasing — removed before the edit guard reads the message. */
const BOARD_PHRASES: RegExp[] = [
  /\b(?:add|pin|save|put|attach|keep)\s+(?:this|it|that|these|them)\b(?:\s+as\s+a\s+(?:new\s+)?(?:tile|card))?(?:\s+(?:to|on|onto|in)\s+(?:the|this|my|a|our)\s+(?:new\s+)?board)?/gi,
  /\b(?:as|into)\s+a\s+(?:new\s+)?(?:tile|card)\b/gi,
  /\b(?:to|on|onto)\s+(?:the|this|my|our|a)\s+(?:new\s+)?board\b/gi,
];

/** The delivery phrasing — a cadence is when a pulse sends, not a data window. */
const PULSE_PHRASES: RegExp[] = [
  /\b(?:send|deliver|share|message)\s+(?:me\s+)?(?:this|it|that|these)?(?:\s+to\s+me)?/gi,
  /\b(?:schedule|subscribe)\s*(?:me\s+)?(?:to\s+)?(?:this|it|that)?/gi,
  /\b(?:every|each)\s+(?:morning|evening|night|day|week|weekday|monday|tuesday|wednesday|thursday|friday|saturday|sunday)\b/gi,
  /\b(?:daily|weekly|fortnightly|bi-?weekly)\b/gi,
  /\b(?:at|by|around)\s+\d{1,2}(?::\d{2})?\s*(?:am|pm)?\b/gi,
  /\bin\s+the\s+(?:morning|evening)\b/gi,
  /\b(?:on|over|via)\s+whatsapp\b/gi,
  /\b(?:add\s+(?:this|it|that)\s+)?(?:as\s+a|to\s+(?:the|this|my))\s+(?:new\s+)?pulse\b/gi,
];

/** The message with its proposal phrasing removed — what is left must be covered by the reused answer. */
export function stripProposalPhrasing(question: string, node: ProposalNode): string {
  let s = question;
  for (const re of node === "draftPulse" ? [...BOARD_PHRASES, ...PULSE_PHRASES] : BOARD_PHRASES) s = s.replace(re, " ");
  return s.replace(/[^\p{L}\p{N}'’&%₹\s-]+/gu, " ").replace(/\s+/g, " ").trim();
}

/** A tile turn's stored plan and figures, read as a previous answer — so the router's guard and edit block apply to it unchanged. */
export function tilePrevious(t: NonNullable<GraphOptions["tilePlan"]>): PreviousAnswer {
  const a = t.answer;
  const answerType = a?.answerType === "table" || a?.answerType === "chart" || a?.answerType === "prose" ? a.answerType : undefined;
  return {
    ...(t.sourceQuestion ? { question: t.sourceQuestion } : {}),
    lastMetricCalls: t.metricCalls,
    intent: "board",
    ...(answerType ? { answerType } : {}),
    ...(a?.chartType ? { chartType: a.chartType } : {}),
    tableData: a?.tableData ?? null,
    chartData: a?.chartData ?? null,
  };
}

/** What a reuse turn would re-execute: the tile's stored plan first (the tile is the subject), else the previous answer. */
export function reuseSource(o: Pick<GraphOptions, "tilePlan" | "previousAnswer">): { from: "tile" | "previous"; prev: PreviousAnswer } | undefined {
  if (o.tilePlan?.metricCalls.length) return { from: "tile", prev: tilePrevious(o.tilePlan) };
  if (o.previousAnswer?.lastMetricCalls.length) return { from: "previous", prev: o.previousAnswer };
  return undefined;
}

/** Remove / move a tile — never a column or row edit. */
export function isStructuralEdit(question: string): boolean {
  if (/\b(?:column|row)s?\b/i.test(question)) return false;
  const { wantsRemove, wantsMove } = structuralIntent(question);
  return wantsRemove || wantsMove;
}

/**
 * The message is only a command on the reused answer: with its pin / schedule
 * phrasing removed, the router's edit guard passes (no new metric, value,
 * entity or window). The guard runs without the tile / card-scope refusals —
 * here the tile's stored plan IS the previous answer.
 */
export function isPureCommand(question: string, prev: PreviousAnswer, node: ProposalNode, o: Pick<GraphOptions, "attachments" | "referenceBlock"> = {}): { pass: boolean; reason: string } {
  return editGuard(stripProposalPhrasing(question, node), prev, {
    ...(o.attachments ? { attachments: o.attachments } : {}),
    ...(o.referenceBlock ? { referenceBlock: o.referenceBlock } : {}),
  });
}

/**
 * Whether this turn gets a workflow proposal, which node, and how its data is
 * found. Undefined = no proposal node (the route's heuristics, as before).
 *   node: the router's board_edit → proposeCard, pulse → draftPulse; else the
 *   context: a board or tile page → proposeCard; a pulse page → draftPulse
 *   only for a delivery ask (PULSE_ASK_RE).
 *   mode: structural (a remove / move on a board or tile) · reuse (a tile plan
 *   or previous answer to re-run, and the message is a pure command on it —
 *   never a why/comparison turn) · plan.
 */
export function decideWorkflowProposal(input: {
  question: string;
  /** The router's label when the MODEL gave one; undefined with the router off or not consulted. */
  label?: RouteLabel;
  /** A why / comparison turn (label or phrase heuristic): the planner decides its data. */
  causal: boolean;
  options: ProposalOptions;
}): WorkflowProposalTurn | undefined {
  const o = input.options;
  if (o.engine === "agent") return undefined;
  const origin = proposalOrigin(o.editTarget);
  const node: ProposalNode | undefined =
    input.label === "board_edit"
      ? "proposeCard"
      : input.label === "pulse"
        ? "draftPulse"
        : origin === "board" || origin === "tile"
          ? "proposeCard"
          : origin === "pulse" && PULSE_ASK_RE.test(input.question)
            ? "draftPulse"
            : undefined;
  if (!node) return undefined;
  if (node === "proposeCard" && (origin === "board" || origin === "tile") && isStructuralEdit(input.question)) {
    return { node, origin, mode: "structural", reason: "a remove / move of a tile — no data needed" };
  }
  const reuse = reuseSource(o);
  if (!reuse) return { node, origin, mode: "plan", reason: "nothing to reuse: no tile plan and no previous answer" };
  if (input.causal || input.label === "why" || input.label === "comparison" || input.label === "needs_new_data") {
    return { node, origin, mode: "plan", reason: "a why / comparison / new-data turn — the planner decides its calls" };
  }
  const v = isPureCommand(input.question, reuse.prev, node, o);
  return v.pass ? { node, origin, mode: "reuse", reuseFrom: reuse.from, reason: v.reason } : { node, origin, mode: "plan", reason: v.reason };
}

// ── The tool arguments ───────────────────────────────────────────────────────

/** The ledger ids (eN = the result's index in `gathered`) of THIS plan's successful results — breakdowns if any, else single numbers: a card is one shape. */
export function planEvidence(gathered: MetricResult[], plan: PlannerResult): { ids: string[]; results: MetricResult[] } {
  const keys = new Set(plan.metricCalls.map((c) => JSON.stringify(c)));
  const hits = gathered.map((r, i) => ({ r, i })).filter(({ r }) => r.status === "ok" && keys.has(JSON.stringify(r.call)));
  const series = hits.filter(({ r }) => Array.isArray(r.series));
  const pick = series.length ? series : hits;
  return { ids: pick.map(({ i }) => `e${i}`), results: pick.map(({ r }) => r) };
}

/** The view the message asks for: a chart (any of the five types) only in chartAsked's words, a table, or one number. */
export function vizAskOf(question: string): { answerType: "chart" | "table" | "number"; chartType?: VisualChartType } | undefined {
  if (chartAsked(question)) {
    let chartType: VisualChartType | undefined;
    if (/\bstacked\s*area\b|\barea\s*chart\b/i.test(question)) chartType = "stacked_area";
    else if (/\bstacked\b/i.test(question)) chartType = "stacked_bar";
    else if (/\bhorizontal\s*bar|\bhbar\b/i.test(question)) chartType = "hbar";
    else if (/\bbars?\b/i.test(question)) chartType = "bar";
    else if (/\bline\b|\btrend/i.test(question)) chartType = "line";
    return { answerType: "chart", ...(chartType ? { chartType } : {}) };
  }
  if (/\btable\b/i.test(question)) return { answerType: "table" };
  if (/\b(?:kpi|single\s+(?:number|figure)|stat\s+card|one\s+number)\b/i.test(question)) return { answerType: "number" };
  return undefined;
}

const RENAME_RES: RegExp[] = [
  /\b(?:rename|retitle|call|name|title)\s+(?:it|this|that|the\s+(?:tile|card|chart|table))\s+(?:to\s+|as\s+)?["“'‘]([^"”'’]{2,60})["”'’]/i,
  /\b(?:rename|retitle)\s+(?:it|this|that|the\s+(?:tile|card|chart|table))\s+(?:to|as)\s+([^.!?"“”]{2,50}?)\s*[.!?]?\s*$/i,
];

/** A title the message gives ("rename it to 'Store sales · week'"). */
export function titleFromQuestion(question: string): string | undefined {
  for (const re of RENAME_RES) {
    const m = re.exec(question);
    if (m?.[1]?.trim()) return m[1].trim();
  }
  return undefined;
}

const DATE_DIM = /^(?:date|day|trading_date|dt|week|month)$/i;

/** A code-built NAME for a card from its first result: "Net Sales by Store · last 7 days", within the title cap. */
export function codeTitleOf(results: MetricResult[]): string | undefined {
  const r = results[0];
  if (!r?.call.metric) return undefined;
  const def = SEMANTIC_LAYER.tables[r.call.table]?.metrics.find((m) => m.name === r.call.metric);
  const base = (def?.displayName ?? titleCase(r.call.metric)).replace(/\s*\([^)]*\)\s*/g, " ").trim();
  const dims = (r.call.dimension ?? []).filter((d) => !DATE_DIM.test(d)).map((d) => ENTITY_LABELS[d] ?? titleCase(d));
  let title = dims.length ? `${base} by ${dims.join(" & ")}` : base;
  const w = windowLabelOf(r.call.dateRange);
  if (w && `${title} · ${w}`.length <= TITLE_MAX) title = `${title} · ${w}`;
  return title.length <= TITLE_MAX ? title : title.slice(0, TITLE_MAX).trim();
}

/** A pulse cadence from the message; daily unless it says otherwise. */
export function cadenceOf(question: string): Cadence {
  if (/\b(?:fortnightly|bi-?weekly|every\s+(?:other|two|2)\s+weeks?)\b/i.test(question)) return "bi-weekly";
  if (/\b(?:weekly|every\s+week|each\s+week|once\s+a\s+week|every\s+(?:monday|tuesday|wednesday|thursday|friday|saturday|sunday))\b/i.test(question)) return "weekly";
  return "daily";
}

/** "every morning at 9" → "Every morning at 9", for the draft's schedule line. */
export function scheduleOf(question: string): string | undefined {
  const m = /\b(?:every|each)\s+(?:morning|evening|day|week|weekday|monday|tuesday|wednesday|thursday|friday|saturday|sunday)(?:\s+(?:at|by)\s+\d{1,2}(?::\d{2})?\s*(?:am|pm)?)?/i.exec(question);
  return m ? `${m[0][0]!.toUpperCase()}${m[0].slice(1)}` : undefined;
}

/** A structural edit's target, named in the message ("remove the stock cover tile" → "stock cover"). */
export function structuralTargetOf(question: string): string | undefined {
  const t = question
    .replace(/\b(?:remove|delete|drop|get\s+rid\s+of|move|reorder|put|the|this|that|my|tile|card|board|from|to|up|down|top|bottom|first|last|end|please|it|a|an|of|on)\b/gi, " ")
    .replace(/[^\p{L}\p{N}'’&\s-]+/gu, " ")
    .replace(/\s+/g, " ")
    .trim();
  return t || undefined;
}

export interface WorkflowProposalContext {
  question: string;
  plan: PlannerResult;
  gathered: MetricResult[];
  turn: WorkflowProposalTurn;
  options: Pick<GraphOptions, "editTarget" | "tilePlan" | "destination">;
  /** The answer a reuse turn re-ran (the tile's plan or the previous answer). */
  reuse?: PreviousAnswer;
  /** The card's source question on a command turn — the originating analytic question. */
  sourceQuestion?: string;
  deps?: CardProposalsDeps;
  execute?: typeof executeMetricCalls;
}

function destinationOf(o: WorkflowProposalContext["options"]): "board" | "pulse" | "none" {
  if (o.editTarget) return o.editTarget.kind === "board" || o.editTarget.kind === "tile" ? "board" : "pulse";
  return o.destination ?? "none";
}

/**
 * propose_card's arguments, built in code, then propose_card itself. A
 * structural edit names its target (the tile in context, or by title on a
 * board); an add/replace cites this plan's results, asks for the view the
 * message asked for (or keeps the reused chart), keeps the tile's title unless
 * the message renames it, and carries the comparison its evidence has. A pure
 * dry run (buildProposedCard, no I/O) fills a missing title with the code
 * title and drops a kept chart the chart-ask rule refuses back to the table.
 */
export async function workflowProposeCard(ctx: WorkflowProposalContext): Promise<BoardToolProposal> {
  const { question, turn, options: o } = ctx;
  const onTile = o.editTarget?.kind === "tile";
  const base = {
    question,
    ledger: ctx.gathered,
    ...(o.editTarget ? { editTarget: o.editTarget } : {}),
    destination: destinationOf(o),
    ...(ctx.deps ? { deps: ctx.deps } : {}),
    ...(ctx.sourceQuestion ? { sourceQuestion: ctx.sourceQuestion } : {}),
  };
  if (turn.mode === "structural") {
    const { wantsRemove, dir } = structuralIntent(question);
    const target = onTile ? undefined : structuralTargetOf(question);
    return proposeCard({ action: wantsRemove ? "remove" : "move", ...(dir ? { direction: dir } : {}), ...(target ? { target: { title: target } } : {}) }, base);
  }
  const { ids, results } = planEvidence(ctx.gathered, ctx.plan);
  const asked = vizAskOf(question);
  const keepChart = !asked && turn.mode === "reuse" && ctx.reuse?.answerType === "chart";
  const spec: Record<string, unknown> = {
    evidence: ids,
    ...(asked
      ? { answerType: asked.answerType, ...(asked.chartType ? { chartType: asked.chartType } : {}) }
      : keepChart
        ? { answerType: "chart", ...(ctx.reuse?.chartType ? { chartType: ctx.reuse.chartType } : {}) }
        : {}),
  };
  // A presentation edit keeps the tile's name; a data change ("last 30 days")
  // gets the code title of its new results, unless the message renames it.
  const named = titleFromQuestion(question) ?? (onTile && turn.mode === "reuse" ? (o.tilePlan?.title ?? o.editTarget?.label ?? undefined) : undefined);
  if (named) spec["title"] = named;
  // A tile or a board in context: replace, and the placement scoring decides
  // replace-vs-add on a board; a plain Ask turn proposes the CARD (Decision 1).
  // The baseline is not named here: propose-card supplies one in code (an
  // average row) when the card has none, and checks it is really there.
  const action = turn.origin === "tile" || turn.origin === "board" ? "replace" : "add";
  const full = { ...base, ...(keepChart && ctx.reuse?.question ? { vizQuestion: `${ctx.reuse.question} — ${question}` } : {}) };
  if (ids.length) {
    const dry = buildProposedCard(action, spec, full).verdict;
    if (!dry.attachable) {
      if (dry.errors.some((e) => /spec\.title is required/.test(e))) {
        const t = codeTitleOf(results);
        if (t) spec["title"] = t;
      }
      if (keepChart && dry.errors.some((e) => /did not ask for a chart/.test(e))) {
        delete spec["answerType"];
        delete spec["chartType"];
      }
    }
  }
  return proposeCard({ action, spec }, spec["answerType"] === "chart" ? full : base);
}

/**
 * draft_pulse's arguments, built in code, then draft_pulse itself: the
 * registered report the planner matched (with a pulse in context, the Phase D
 * placement), else a draft from this plan's dictionary metrics — a table
 * unless the message asked for a chart, one number as a stat card — previewed
 * from the results already gathered (never a fresh call when there are some).
 */
export async function workflowDraftPulse(ctx: WorkflowProposalContext): Promise<PulseToolProposal> {
  const { question, plan, options: o } = ctx;
  const draftCtx = {
    question,
    ledger: ctx.gathered,
    ...(o.editTarget ? { editTarget: o.editTarget } : {}),
    ...(ctx.deps ? { deps: ctx.deps } : {}),
    ...(ctx.execute ? { execute: ctx.execute } : {}),
    ...(ctx.sourceQuestion ? { sourceQuestion: ctx.sourceQuestion } : {}),
  };
  const registryId = plan.matchedRegistryId && plan.matchedRegistryId in METRICS_REGISTRY ? plan.matchedRegistryId : undefined;
  if (registryId) return draftPulse({ registryId }, draftCtx);
  const { ids, results } = planEvidence(ctx.gathered, plan);
  const seen = new Set<string>();
  const metrics = results
    .filter((r) => r.call.metric)
    .map((r) => ({ table: r.call.table, metricName: r.call.metric! }))
    .filter((m) => (seen.has(`${m.table}.${m.metricName}`) ? false : (seen.add(`${m.table}.${m.metricName}`), true)));
  const oneNumber = results.length === 1 && !Array.isArray(results[0]!.series);
  const dated = results.some((r) => r.series?.some((row) => Object.keys(row).some((k) => DATE_DIM.test(k))));
  // Pulse images stay table-only (docs/PULSE-GUIDELINES.md) — a "stacked bar"
  // or "area chart" ask still counts as asking for a chart (chartAsked, not
  // the bare CHART_ASK_RE), but the pulse's own vizType has only line/bar to
  // map onto, the nearest of the two.
  const vizType = chartAsked(question) ? (dated ? "line" : "bar") : oneNumber ? "stat_card" : "table";
  const schedule = scheduleOf(question);
  return draftPulse(
    {
      name: titleFromQuestion(question) ?? codeTitleOf(results) ?? "Ask Munim card",
      cadence: cadenceOf(question),
      vizType,
      metrics,
      ...(schedule ? { scheduleDescription: schedule } : {}),
      ...(ids.length ? { previewEvidence: ids } : {}),
    },
    draftCtx,
  );
}
