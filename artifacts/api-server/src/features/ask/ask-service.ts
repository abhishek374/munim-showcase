/**
 * Shared ask service — single source of truth for BI question answering.
 *
 * Both the HTTP /api/ask route and the WhatsApp inbound handler call this
 * module so both surfaces always return identical answers for the same prompt.
 * Backed by Gemini 2.5 Flash with a retail-context system prompt.
 *
 * This module owns the public TYPES and the `askQuestion` entry point, which
 * runs the LangGraph engine (graph.ts) — a StateGraph whose nodes wrap the
 * step functions in pipeline-steps.ts. Prompts, executor, validator and RCA
 * math live in pipeline-steps.ts / their own modules and are shared with the
 * graph's nodes byte-for-byte.
 *
 * (A hand-rolled "legacy" orchestrator and an ASK_ENGINE env switch existed
 * here through the LangGraph migration — .agents/specs/ask-langgraph-migration.md
 * — as the rollback path while the graph engine bedded in. Removed once the
 * graph engine was the only one in use; pipeline-steps.ts is unchanged.)
 */

import { loadBoardIndex, type BoardIndexEntry } from "./board-index.js";
import { ASK_ANSWER_LAYOUT, ASK_BOARD_INDEX } from "./config.js";
import { layoutAnswer } from "./answer-layout.js";
import type { RolesReading } from "./router-roles.js";
import type { AskCard } from "./card-contract.js";
import type { MetricCall } from "./metric-tool.js";
import type { ConversationTurn, Destination } from "./planner.js";
import type { BoardCardVerdict } from "./board-card-contract.js";
import type { BoardTargetSuggestion } from "./card-proposals.js";
import type { Investigation } from "./rca-engine.js";
import type { AttachmentMeta } from "./conversation-store.js";
import type { UsageSummary } from "./llm-usage.js";
import { randomUUID } from "node:crypto";
import { recordAskUsage } from "./llm-usage-ledger.js";
import type { AskReportBlock } from "./report-mode.js";
import type { AskAnswerCard, VisualChartType } from "./visual-answer.js";
import type { AskWorkingEntry } from "./working-detail.js";
import type { AgentContract, AgentStop, AgentTraceEntry } from "./agent-engine.js";
import type { CallTraceEntry } from "./call-trace.js";
import type { PreviousAnswer, RouteLabel } from "./router.js";
import type { QuestionType } from "./question-type.js";
import type { EditTarget, StoredTileAnswer } from "./propose-card.js";
import type { ReportDraft } from "./semantic-layer/metrics-registry.js";
import { resumeAskGraph, runAskGraph } from "./graph.js";
import { withRawSpecUseContext, type RawSpecUseContext } from "./rawspec-gap-ledger.js";
import { applyDataAsOf } from "./data-as-of.js";
import { getBrand } from "../../lib/brand-profile.js";
import { getCapabilities } from "../../lib/capabilities.js";
import { applyCapabilityHonesty } from "./capability-honesty.js";
import type { IssueCheckRecord } from "./issue-check.js";
import type { RulebookRecord } from "./rulebook.js";
import type { Freshness } from "../../lib/freshness.js";
// data-version.ts directly: the feature index pulls the DB schema in at import
import { fetchDataVersion } from "../materializations/data-version.js";

/**
 * Who a turn's ad-hoc formulas are recorded against (the rawSpec promotion
 * queue, rawspec-gap-ledger.ts): the question and the user, and "tile" for a
 * board tile refresh. The agent loop re-labels its own calls "agent".
 */
function rawSpecScope(question: string, usage: AskOptions["usageContext"]): RawSpecUseContext {
  return { source: usage?.source === "board-tile" ? "tile" : "workflow", question, userId: usage?.userId ?? null };
}

/**
 * A proposed board edit — computed in code after the answer, approved by the
 * user in the UI, executed through the ordinary board REST endpoints. The
 * model never mutates a board and never claims to.
 */
export interface BoardEditProposal {
  action: "replace" | "add" | "remove" | "move";
  /**
   * The board in context. null only for a propose_card "add" on a plain Ask
   * turn with no board context: the client opens the board picker, whose
   * first option creates a new board with the card (Decision 1, 15-Sep). The
   * tool proposes the card, never the board.
   */
  boardSlug: string | null;
  /** board_card row id for replace / remove / move. */
  targetCardId: string | null;
  targetTitle: string | null;
  /** Where a "move" goes. */
  direction?: "up" | "down" | "top" | "bottom";
  /** Token-overlap score with the target that drove the replace decision. */
  similarity: number | null;
  reason: string;
  /**
   * Plain-Ask "add" only (boardSlug null): the boards this card most likely
   * belongs on, best first, with the reason the answer's strip prints —
   * suggestBoardTargets, as the requesting user. The user still picks.
   */
  candidates?: BoardTargetSuggestion[];
}

/**
 * The agent's draft_pulse proposal when no pulse is in context (Decision 2,
 * 15-Sep): accepting it creates a DRAFT pulse — POST /pulses with
 * { status: "draft", cards: [card] }. Nothing is created before that.
 */
export interface PulseDraft {
  /** The one report-spec shape the drawer, the Studio and chat share. */
  spec: ReportDraft;
  /** R1…R9 when a registered report covers the ask (the card is that report). */
  registryId: string | null;
  reportType: string | null;
  /** The card the draft pulse is created with. */
  card: { title: string; kind: "report" | "answer"; reportType?: string | null; cardSpec?: unknown };
}

/** One row's worth of what a proposal was — ask_llm_run.proposal. */
export interface ProposalRecord {
  tool: "propose_card" | "draft_pulse" | "route";
  action: string;
  attachable: boolean;
  errors: string[];
}

/**
 * Phase D twin of BoardEditProposal for pulses. Pulse cards can ONLY be
 * registered report types (the WhatsApp renderer draws from a fixed
 * registry), so a proposal exists only when the planner matched one; the
 * app's approval adds or swaps the registry card through the ordinary pulse
 * endpoints. Computed in code; the model never mutates a pulse.
 */
export interface PulseEditProposal {
  action: "add_card" | "replace_card" | "already_present";
  pulseId: string;
  reportType: string;
  reportName: string;
  /** pulse card id when action is replace_card or already_present. */
  targetCardId: string | null;
  targetTitle: string | null;
  reason: string;
}

// ── Active-context block (structured continuity for follow-ups) ───────────────

// Row/point caps by recency: the most recent answer keeps the original full
// budget; each answer further back decays hard so total prompt growth stays
// bounded (~150-200 extra tokens for the two older entries, measured against
// the ~5,700-6,200 token fixed scaffolding — see
// .agents/specs/CURRENT_STATE.md §2) instead of scaling linearly with however
// many big tables happen to be in the window.
const ROW_CAPS_BY_RECENCY = [40, 15, 6];
/** How many trailing munim answers buildActiveContextBlock will consider. */
export const ACTIVE_CONTEXT_MAX_ANSWERS = ROW_CAPS_BY_RECENCY.length;

/**
 * Build the lines for a single stored answer at a given recency (0 = most
 * recent). Split out of buildActiveContextBlock so the same per-answer logic
 * — and the same row cap — applies whether there is one answer in scope or
 * several; only the cap and the section label vary by recency.
 */
function buildAnswerLines(answer: unknown, rowCap: number): string[] {
  if (!answer || typeof answer !== "object") return [];
  const a = answer as Record<string, unknown>;
  const lines: string[] = [];

  // The executed scope FIRST, ahead of the model's own free-text recap below
  // — this is what actually ran (plan.metricCalls, threaded through
  // unconditionally in finalizeStep), not the answer LLM's paraphrase of it.
  // A terse follow-up ("what about last week?") should narrow/replace only
  // the piece the question mentions and inherit everything else from here —
  // the model does that narrowing, this just gives it a ground-truth base
  // instead of asking it to re-derive scope from prose.
  if (Array.isArray(a["lastMetricCalls"]) && a["lastMetricCalls"].length > 0) {
    const calls = a["lastMetricCalls"] as Record<string, unknown>[];
    const describe = (c: Record<string, unknown>): string => {
      const table = typeof c["table"] === "string" ? c["table"] : "?";
      const metric = typeof c["metric"] === "string" ? c["metric"] : "?";
      const dim = Array.isArray(c["dimension"]) && c["dimension"].length ? ` by ${(c["dimension"] as unknown[]).join(",")}` : "";
      const filters = Array.isArray(c["filters"]) && c["filters"].length ? ` where ${JSON.stringify(c["filters"])}` : "";
      const dr = c["dateRange"] && typeof c["dateRange"] === "object" ? ` over ${JSON.stringify(c["dateRange"])}` : "";
      return `${table}.${metric}${dim}${filters}${dr}`;
    };
    lines.push(
      `EXECUTED these metric calls (the real scope — reuse unless this question changes it):\n` +
        calls.map((c) => `  - ${describe(c)}`).join("\n"),
    );
  }

  const working = a["working"];
  if (working && typeof working === "object") {
    const w = working as Record<string, unknown>;
    if (typeof w["metricName"] === "string" && w["metricName"] !== "n/a") {
      lines.push(`Metric discussed: ${w["metricName"]}`);
    }
    if (typeof w["dateRange"] === "string" && w["dateRange"] !== "n/a") {
      lines.push(`Date range: ${w["dateRange"]}`);
    }
    if (typeof w["filters"] === "string" && w["filters"] !== "none") {
      lines.push(`Filters/scope: ${w["filters"]}`);
    }
  }
  if (typeof a["matchedReportName"] === "string") {
    lines.push(`Matched pulse report: ${a["matchedReportName"]}`);
  }

  // The prior fields summarize the answer's PROSE. They say nothing about a
  // table/chart it rendered — and conversation history (toContents) only
  // carries the prose `answer` string too, never tableData/chartData, even
  // though the full result (this function's `answer` argument) is exactly
  // what's persisted per turn. Concretely: a board question got an 11-row
  // store table, then a later question in the same thread — "which stores
  // were those?" — was told the breakdown "is not itemized," because nothing
  // fed the table itself back in. Capped (more aggressively the further back
  // this answer is, via `rowCap`) so one huge table — or several across the
  // window — can't blow out every later turn's prompt.
  if (Array.isArray(a["tableData"]) && a["tableData"].length > 0) {
    const rows = a["tableData"] as Record<string, unknown>[];
    if (rowCap <= 0) {
      // Aggressive tier: no rows, just prove the table existed and name its
      // columns, so the model knows to say "I have that, ask again" instead
      // of "that breakdown isn't itemized" — the exact failure mode this
      // whole block exists to prevent, even when we won't spend tokens
      // reprinting rows that far back.
      const cols = rows[0] ? Object.keys(rows[0]).join(", ") : "?";
      lines.push(`Table shown to the user (${rows.length} rows, columns: ${cols}) — rows not repeated here; re-run if the user asks for them again.`);
    } else {
      const shown = rows.slice(0, rowCap).map((r) => JSON.stringify(r)).join("\n");
      const truncated = rows.length > rowCap ? `\n(+${rows.length - rowCap} more rows not shown)` : "";
      lines.push(
        `Table shown to the user (${rows.length} rows) — these are the EXACT rows already ` +
          `displayed; reference them directly, never claim this breakdown "isn't available" or ` +
          `"isn't itemized":\n${shown}${truncated}`,
      );
    }
  }
  if (Array.isArray(a["chartData"]) && a["chartData"].length > 0) {
    const points = a["chartData"] as Record<string, unknown>[];
    if (rowCap <= 0) {
      lines.push(`Chart shown to the user (${points.length} points) — points not repeated here; re-run if the user asks for them again.`);
    } else {
      const shown = points
        .slice(0, rowCap)
        .map((p) => `${String(p["label"])}: ${String(p["value"])}`)
        .join(", ");
      const truncated = points.length > rowCap ? ` (+${points.length - rowCap} more points not shown)` : "";
      lines.push(`Chart shown to the user (${points.length} points): ${shown}${truncated}`);
    }
  }

  return lines;
}

/**
 * Structured continuity from the last few stored answers in this thread —
 * the metric/date-range/filters each resolved, any matched pulse report, and
 * (with decaying detail) the table/chart each rendered.
 *
 * Raw verbatim history (see toContents) carries the conversation's PROSE,
 * but a follow-up like "what about Indiranagar?" needs the model to know
 * WHICH metric/date-range "what about" refers to without re-deriving it by
 * re-reading prose every turn — same reason a real analyst keeps a running
 * note of "what we're looking at" instead of re-reading the whole chat log
 * to figure out context each time.
 *
 * `answers` must be ordered MOST RECENT FIRST (index 0 = the immediately
 * preceding answer). Only the first ACTIVE_CONTEXT_MAX_ANSWERS entries are
 * used — callers may pass more and they're ignored, so trimming is optional.
 * Each entry is the raw stored jsonb value (untyped on purpose — this reads
 * persisted records, not fresh model responses, so it's parsed defensively
 * rather than assumed to match AskResult).
 *
 * This widens what used to be "the most recent answer only" to also cover
 * "what about the six stores from two questions ago" — a follow-up whose
 * referent is still within the verbatim history window but isn't the latest
 * turn. The most recent answer keeps its original full detail (unchanged
 * behavior for the common "break that down" case immediately after an
 * answer); older answers get a hard row-cap decay so this stays a bounded
 * addition, not a linear-growth one — see ROW_CAPS_BY_RECENCY above.
 *
 * `buildAnswerLines` is also reused as-is by `buildReplyToBlock` below, for
 * an explicitly-targeted older message rather than a recency-ordered window
 * — same rendering, different selection/labeling.
 */
export function buildActiveContextBlock(answers: unknown[] | unknown): string | undefined {
  // Back-compat: a single answer value (the pre-widening call shape) is
  // treated as a one-element list so existing callers don't need to change
  // in lockstep with this signature.
  const list = Array.isArray(answers) ? answers : [answers];
  const sections: string[] = [];

  list.slice(0, ROW_CAPS_BY_RECENCY.length).forEach((answer, i) => {
    const lines = buildAnswerLines(answer, ROW_CAPS_BY_RECENCY[i]!);
    if (!lines.length) return;
    const label = i === 0 ? "most recent answer" : `${i + 1} questions back`;
    sections.push(`[${label}]\n${lines.join("\n")}`);
  });

  if (!sections.length) return undefined;
  const header =
    sections.length > 1
      ? "ACTIVE CONTEXT (from recent answers in this thread, most recent first)"
      : "ACTIVE CONTEXT (from the most recent answer in this thread)";
  return `${header}\n${sections.join("\n\n")}`;
}

/**
 * A4 (reply-to-older-message, .agents/specs/whatsapp-ask-munim-plan-2026-09-04.md
 * §3.4): the user explicitly targeted an OLDER message via the web's "Reply"
 * affordance or a WhatsApp quoted reply — reuse buildAnswerLines' rendering
 * (the same table/chart data, same metric-call ground truth used for the
 * most-recent-answer tier of buildActiveContextBlock) but label it as the
 * reply target and place it AHEAD of activeContext so the model is told
 * this question is about THIS message, not the most recent answer in the
 * thread. Uses the top (least-decayed) row cap — an explicitly targeted
 * message earns full detail regardless of how far back it actually sits;
 * recency-based decay only applies to buildActiveContextBlock's own window.
 * `targetQuestion` is the user's original question for that turn (for
 * readability); `targetAnswer` is the stored Munim answer that followed it —
 * the same shape buildActiveContextBlock reads (StoredMessage.answer).
 */
export function buildReplyToBlock(targetQuestion: string | undefined, targetAnswer: unknown): string | undefined {
  const lines = buildAnswerLines(targetAnswer, ROW_CAPS_BY_RECENCY[0]!);
  if (!lines.length) return undefined;
  const askedLine = targetQuestion ? `The user originally asked: "${targetQuestion}"\n` : "";
  return (
    `REPLIED-TO MESSAGE (the user is explicitly following up on THIS older message, ` +
    `not the most recent answer in the thread)\n${askedLine}${lines.join("\n")}`
  );
}

// ── Public types ──────────────────────────────────────────────────────────────

export interface AskWorking {
  metricName: string;
  dateRange: string;
  filters: string;
  joinPath: string;
}

export interface AskMetricRef {
  table: string;
  metricName: string;
  displayLabel: string;
}

export interface AskReportSpec {
  name: string;
  shortDescription: string;
  grain: string;
  scheduleDescription: string;
  triggerRule: string;
  fireCondition: string;
  cadence: "daily" | "weekly" | "exception" | "bi-weekly" | "post-event";
  vizType: "line" | "bar" | "stat_card" | "table";
  metrics: AskMetricRef[];
  /**
   * Component-vocabulary emission (Phase B). When the user is producing a board
   * tile and a registered component fits, the model names it here and fills its
   * `slots`; `buildBoardCardSpec` validates them against the component registry.
   * Valid → the tile draws through the generic renderer; invalid/absent → the
   * table/chart fallback. Optional so ordinary answers never carry them.
   */
  component?: string;
  slots?: Record<string, unknown>;
}

export interface AskChartPoint {
  label: string;
  value: number;
  /** One entry per chartSeries name, values[0] === value. Absent on a one-series chart. */
  values?: number[];
}

export interface AskReview {
  /** Planner calls made this run (state.planAttempts). */
  planAttempts: number;
  /** Answer passes this run (state.passes: 1 or 2). */
  passes: number;
  /** The validator's findings that triggered a revision (empty when none). */
  validatorFindings: string[];
  /** Findings still standing after the final pass. */
  residualFindings: string[];
  /** The design review's findings, when it ran. */
  designFindings: string[];
  /** ASK_ISSUE_CHECK (issue-check.ts): the per-issue check's flags and what it did. Absent with the flag off. */
  issueCheck?: IssueCheckRecord;
  /** ASK_RULEBOOK (rulebook.ts): per-rule probabilities, the router's decision and what it did. After a replan, `first` is the pre-replan check. Absent with the flag off. */
  rulebook?: RulebookRecord & { first?: RulebookRecord };
}

/**
 * One contract item's self-report — "did the answer actually contain this?".
 *
 * The same shape both engines produce: the agent loop's `finish` coverage
 * (agent-engine.ts AGENT_TOOLS) and the workflow answer call's `coverage`
 * key (pipeline-steps.ts rule 18). `evidence` names the gathered result(s)
 * that cover the item — the `[dN]` ids of the GATHERED REAL DATA block, the
 * agent's `eN` evidence ids, or the figure itself. `reason` is why an item
 * could not be established; the answer must say so in its own prose too
 * (answer-validator.ts enforces that).
 */
export interface AnswerContractCoverage {
  item: string;
  status: "covered" | "not_available";
  evidence?: string;
  reason?: string;
}

export interface AskResult {
  answer: string;
  confidence: "high" | "medium" | "low";
  sourceFunction: string;
  grain: string;
  supportingData: string | null;
  answerType: "prose" | "table" | "chart";
  chartType: VisualChartType;
  /**
   * Series names, first = the primary measure — set alongside a multi-series
   * chartData (2+ series, every point's `values` the same length). Optional,
   * like `blocks` below: absent (not null) on every one-series answer, so old
   * stored messages and code that never sets it are untouched.
   */
  chartSeries?: string[] | null;
  tableData: Record<string, string | number>[] | null;
  /**
   * The table's column order (20-Nov-2026). A stored answer is jsonb, and jsonb
   * sorts object keys (shortest first), so a row's own key order does not survive
   * the thread store — the renderer reads the order from here.
   */
  tableColumns?: string[] | null;
  /**
   * The executor's total of the answer table's measure over EVERY row of the
   * result (answer-table.ts facts.total — shown rows and the remainder), set
   * only when the measure adds up. The table itself shows the top rows plus a
   * remainder line, so a total cannot be read back off it. Read by the
   * WhatsApp answer image's stats strip. Absent on older stored answers.
   */
  tableTotal?: { column: string; value: number } | null;
  chartData: AskChartPoint[] | null;
  /**
   * Report mode (answer-stage gate, report-mode.ts): when the executed
   * results carried enough material (≥2 promotion signals), the answer is a
   * multi-view mini-report — stats bands, charts, tables and short notes in
   * reading order. Server-validated: structurally checked and chart values
   * grounded against executed numbers; invalid blocks never reach the app.
   * Absent (not empty) on ordinary answers, so old stored messages and
   * surfaces that don't render blocks are untouched — answerType/chartData/
   * tableData are still filled as the fallback view.
   */
  blocks?: AskReportBlock[];
  /**
   * A user-enumerated card SET ("two pulse cards: 1)… 2)…") — one entry per
   * requested card, each a self-contained mini-answer (name, prose, stats,
   * table, chart). Present only when the user explicitly enumerated cards
   * AND at least two survived structural validation (visual-answer.ts's
   * normalizeAnswerCards). The flat answer/tableData still carry the
   * combined view, so surfaces that ignore this field lose nothing.
   */
  cards?: AskAnswerCard[];
  /**
   * The working drawer's rows (working-detail.ts): the code's account of what
   * actually ran — one entry per distinct metric with the semantic layer's
   * definition, real table, applied conditions and the resolved window.
   * Unlike `working` (the model's free-text recap), this cannot drift from
   * the executed calls. Empty array when nothing executed.
   */
  workingDetail?: AskWorkingEntry[];
  working: AskWorking;
  spec: AskReportSpec;
  /** The card contract — title / headline / baseline / suggestions; see card-contract.ts. */
  card?: AskCard;
  /**
   * The planner's executed calls for THIS turn — set unconditionally in
   * finalizeStep from plan.metricCalls (L1: multi-turn scope memory).
   * Deliberately separate from boardCard.spec.metricCalls, which is only
   * populated when the answer is attachable (table/chart) — prose-only
   * RCA/causal answers, the turns most likely to need follow-up scope
   * memory, would otherwise silently lose continuity. Read by
   * buildActiveContextBlock to tell the next turn's planner/answer calls
   * exactly which metric/dimension/filters/dateRange were actually run,
   * instead of relying on the model's own free-text `working.filters` recap.
   */
  lastMetricCalls?: MetricCall[];
  /** Set by the /ask route (draft-metric-offer.ts) when this answer ran a
   *  formula no metric covers: the draft a "yes, save it" files. Never set
   *  by the model; persisted with the answer so the next turn can read it. */
  draftMetricOffer?: import("./draft-metric-offer.js").DraftMetricOffer;
  /**
   * The custom formulas this answer states a figure of (draft-metric-offer.ts
   * citedDraftCalls) — the only ones the route offers to save. Absent = all
   * of lastMetricCalls, as before.
   */
  draftCandidates?: import("./metric-tool.js").MetricCall[];
  /**
   * Registry id (e.g. "R6") the planner matched this question to, when the
   * caller signalled a "pulse" destination and an existing registered report
   * type actually fits. Null when there's no destination, no match, or the
   * planner call itself failed — the frontend must treat null as "can't
   * attach this as a pulse card yet", never fall back to `spec`, which is
   * unvalidated LLM output that isn't guaranteed to render.
   */
  /**
   * The planner's classified intent ("question" | "rca" | "board" | "pulse" |
   * "table") for this question. Additive/optional — surfaced for the 8c
   * consistency check (typed board-intent resolution) and eval tooling; the
   * app itself doesn't need it. Absent on the top-level error fallback,
   * which returns before a plan exists.
   */
  intent?: string;
  matchedRegistryId: string | null;
  /**
   * The reportType CODE (e.g. "R6_DROP_PERFORMANCE") a pulse card actually
   * needs — translated from matchedRegistryId via report-meta.ts so the
   * frontend never has to duplicate that mapping. This is what
   * useAddPulseCard expects. Null under the same conditions as
   * matchedRegistryId.
   */
  matchedReportType: string | null;
  /** Display name of the matched report, for confirmation UI ("Attach 'Drop Performance' to..."). */
  matchedReportName: string | null;
  /**
   * True when the gathered data is a real per-entity breakdown (e.g. all 11
   * stores' values for one metric), computed from the executed metric calls
   * — not inferred client-side from tableData shape. Drives the "add as one
   * combined card vs. N separate cards" choice in the pulse-creation UI.
   * entityDimension is the breakdown column (e.g. "store"); entityCount is
   * the row count. Both null/0 when multiEntity is false.
   */
  multiEntity: boolean;
  entityDimension: string | null;
  entityCount: number;
  /** If the planner judged this a multi-part question, the parts it identified. */
  subQuestions: string[];
  /**
   * Questions this specific answer makes worth asking next.
   *
   * Returned by the same call that produced the answer rather than by a second
   * request — the model has just read the data and written the reply, so it is
   * the cheapest possible moment to ask what follows from it. Empty when the
   * model omits them; the client falls back to its context-based starters.
   */
  followUps: string[];
  /**
   * True when no answer was produced — the model or the Data Service failed.
   *
   * `answer` still carries a human-readable apology, because the WhatsApp
   * handler has to send *something* back to a group. The HTTP route branches on
   * this instead: a failure is not persisted as a Munim reply and is not
   * returned as a 200. Without this flag the UI cannot tell "the model said
   * this" from "the model died", which is how an error message ended up in
   * conversation history offering to be pinned to a board.
   */
  failed?: boolean;
  /** Short machine-ish reason, for the client's error state. Never shown raw. */
  failureReason?: string;
  /**
   * Brand freshness (d2c contract §1): set when the answer's window reaches
   * time the data does not cover yet; the answer then ends with `note`.
   * Absent in legacy mode and for windows in the settled past (data-as-of.ts).
   */
  dataAsOf?: (Freshness & { note: string }) | null;
  /**
   * Present only when the review gate ran a revision pass — observability
   * for the verify-and-correct loop (what the validator flagged, whether a
   * deep-dive added metric calls, what remained after the rewrite). Additive
   * and optional: the app ignores it; the eval framework reads it.
   */
  iterations?: {
    passes: number;
    corrected: boolean;
    deepDived: boolean;
    findings: string[];
    residualFindings: string[];
    /** What the code-level ship-gate removed AFTER the revision pass — each
     * entry names the field and the unbacked figure (see
     * stripResidualFabrications). Empty/absent when nothing was stripped. */
    stripped?: string[];
  };
  /**
   * The board-card emission contract verdict: attachable=true carries the
   * exact validated BoardCardSpec the app can persist one-click; false
   * carries why, for the composer-prefill fallback. Computed for every
   * answer — any answer may be pinned to a board.
   */
  boardCard?: BoardCardVerdict;
  /**
   * Present when the question was asked in a BOARD editing context and the
   * answer is attachable: the proposed placement, computed in code (routes/
   * ask.ts), never by the model. REPLACE-FIRST: the proposal targets the
   * existing ask-added tile the new answer is a variation of (token-overlap
   * similarity ≥ threshold); otherwise it proposes adding a new tile.
   * NOTHING mutates until the user approves in the UI — approval calls the
   * ordinary board REST endpoints.
   */
  boardProposal?: BoardEditProposal;
  /**
   * What the ledger logs about the proposal this answer carried
   * (ask_llm_run.proposal): the agent's propose_card, or the route's own
   * code-computed proposal ("route"). Absent when there was none.
   */
  proposalRecord?: ProposalRecord;
  /**
   * The ledger id of this answer attempt (ask_llm_run.ask_id), set by
   * askQuestion. The client sends it back on the write that accepts a
   * proposal, which sets ask_llm_run.proposal_accepted.
   */
  askId?: string;
  /** Phase D twin for pulse-editing contexts — see PulseEditProposal. */
  pulseProposal?: PulseEditProposal;
  /** The agent's draft_pulse on a turn with no pulse in context — see PulseDraft. */
  pulseDraft?: PulseDraft;
  /**
   * Present on root-cause questions where the RCA engine ran: the full
   * discovery + verification state (dimensions scanned, materiality,
   * ranked/tested hypotheses, budgets) — the user can see the approach and
   * redirect it ("check SKU mix"); the eval reads it too.
   */
  investigation?: Investigation;
  /**
   * Existing boards/pulses that already cover this answer's ground — set by
   * the ROUTE (needs the session user; the WhatsApp path has none), not by
   * askQuestion. Frontend renders deep-dive chips: /boards/<slug> and
   * /pulse?open=<id>.
   */
  related?: {
    boards: { slug: string; title: string; reason: string }[];
    pulses: { id: string; name: string; reason: string }[];
  };
  /**
   * Token usage of every LLM call this answer took (planner, answer,
   * revision, deep-dive) with an indicative cost — telemetry for the
   * cost-per-query benchmark. Additive; the app ignores it. Absent on the
   * top-level failure fallback.
   */
  usage?: UsageSummary;
  /**
   * What the pipeline did on the way to this answer — attempts, passes and
   * the findings that caused a revision — for the spend ledger's run row
   * (llm-usage-ledger.ts). Telemetry: the app ignores it.
   */
  review?: AskReview;
  /**
   * Graph-engine run identifier (the checkpointer thread_id for this run) —
   * what a later approve/resume step references. Set on a FAILED run too
   * (its checkpoints survive; POST /api/ask/resume continues it). Absent when no checkpointer
   * is configured.
   */
  runId?: string;
  /**
   * Wall-clock telemetry for this answer: total ms and per-node ms. Additive;
   * for the latency benchmark. Absent on the failure fallback. `engine` is
   * always "graph" — kept (not a bare totalMs/stages shape) because the LLM
   * spend ledger (llm-usage-ledger.ts, askLlmRun/askLlmUsage.engine columns)
   * reads it into a persisted DB column; removing the field would silently
   * null out that column.
   */
  timing?: { engine: "graph" | "agent"; totalMs: number; stages: Record<string, number> };
  /**
   * Every call either engine made on the way to this answer — one entry per
   * `run_metric`/`run_investigation`/etc. call, with its one-line args, wall
   * time, ok/fail, the evidence id it landed at (when any), and — on a
   * failure — the reason text (`note`), which is why `docs/features/ask.md`'s
   * eval readout (compare-engines.mjs) can say WHY a step failed on either
   * engine. Populated by agent-engine.ts's tool loop (`agentTools`) on the
   * agent engine and by graph.ts's `executeMetrics`/`rca` nodes on the
   * workflow engine (15-Sep — previously agent-engine-only, under
   * `agent.trace`). Additive; the app ignores it, the eval and the
   * `ask_llm_run.trace` ledger column read it. Persisted verbatim to that
   * ledger column by llm-usage-ledger.ts.
   */
  trace?: CallTraceEntry[];
  /**
   * The standing context the answer prompt carried on this turn, text exactly
   * as the prompt had it: the live data snapshot (pipeline-steps.ts
   * buildDataSnapshot — network headline, stores above / below baseline, the
   * daily series, store comparison, inventory, drops) and the store list with
   * each store's flat planning baseline (stores.ts). The answer may state
   * these figures with no metric call in the turn and the validator grounds
   * them (the broad pool), so whoever reads a transcript needs them to tell a
   * snapshot fact from an invented one — ctrl-01 and abs-05 in
   * eval/ask-munim/runs/2026-09-27-pr89 were judged fabricated without it.
   * Not a trace row: readers and tests assert the trace's exact rows, and the
   * ledger stores the trace verbatim. Additive; the app ignores it, the eval
   * reads it. The writes that store an answer drop it (standing-context.ts).
   */
  standingContext?: { dataSnapshot: string; storeList: string };
  /**
   * Present when the AGENT engine gathered the evidence (agent-engine.ts):
   * why the loop stopped, how many turns and tool calls it took, the contract
   * it wrote first, and the tool trace. `agent.trace` is the SAME array as
   * the top-level `trace` above — kept for callers that only know to look
   * here. Additive; the app ignores it, the eval reads the stop reason and
   * the trace.
   */
  agent?: {
    stop: AgentStop;
    turns: number;
    toolCalls: number;
    /**
     * "header" = the request asked for the loop; "recovery" = the workflow's plan kept failing and routeExecute handed
     * over (ASK_AGENT_RECOVERY); "router" = the router labelled the question needs_new_data AND the executor rejected
     * the first plan, so it went straight to the loop without the replan (ASK_ROUTER); "router-why" = a why-question
     * the router sent to the loop from the start (ASK_ROUTER_WHY_AGENT); "pushback" = the router labelled a correction
     * of the previous answer and the loop re-checked it (ASK_AGENT_ON_PUSHBACK); "gaps" = the workflow's revised answer
     * still left requested items without evidence and the loop gathered them (ASK_AGENT_ON_GAPS); "unavailable" = the
     * workflow answer marked items not available and the loop got one more attempt (ASK_AGENT_ON_UNAVAILABLE).
     */
    entry: "header" | "recovery" | "router" | "router-why" | "pushback" | "gaps" | "unavailable";
    contract?: AgentContract;
    trace: AgentTraceEntry[];
    /**
     * ASK_AGENT_VERIFY=on only (absent with the flag off): how often the finish
     * guard sent finish back (0 or 1 — a second failing finish is accepted with
     * its failing items not established), and, when the answer check found
     * data missing and the run went back to the loop once, its reason.
     */
    verify?: { finishRejected: number; reentered?: string };
  };
  /**
   * The router step (ASK_ROUTER=on, router.ts): its label and one-line reason,
   * whether the planner was skipped (edit_previous AND the code guard passed),
   * the guard's verdict when it ran, who overturned a skip and why (the
   * answer's needsNewData self-report, or the validator's data-missing
   * findings — the planner then ran once, and skippedPlanner is false), and
   * "router" when the two-key agent handoff fired. Absent with the flag off.
   * Telemetry: the app ignores it; the eval reads it, and the router's trace
   * entry (tool "route") carries the label into ask_llm_run.trace on every run.
   */
  route?: {
    label: RouteLabel;
    /** The question type the label names (question-type.ts), when the MODEL gave a type label — absent for a routing label (needs_new_data, edit_previous, pushback), "unknown", or a turn not sent to the router. */
    type?: QuestionType;
    reason: string;
    by: "llm" | "off";
    /** True when the answer that shipped came from the previous answer's re-executed calls, no planner call. */
    skippedPlanner: boolean;
    guard?: string;
    skipOverturned?: "answer" | "validator";
    overturnReason?: string;
    agentEntry?: "router" | "router-why" | "pushback" | "gaps" | "unavailable";
    /**
     * ASK_WORKFLOW_PROPOSALS only (absent with the flag off): where the request
     * came from — a board page, a tile dock, a pulse page / card dock, or plain
     * Ask — which decides where the client shows a proposal.
     */
    origin?: "board" | "tile" | "pulse" | "plain";
    /** ASK_WORKFLOW_PROPOSALS: the workflow's proposal node, when one ran — which, and how its data was found. */
    proposal?: { node: "proposeCard" | "draftPulse"; mode: "structural" | "reuse" | "plan"; reason: string };
    /** ASK_ROLES: the router's reading, registered fit and difficulty (router-roles.ts). */
    roles?: RolesReading;
    /** ASK_ROLES: what the metric composer did, when it ran (composer.ts) — or the custom-formula edit applied in code (spec-edit.ts). */
    composer?: { status: "composed" | "failed" | "edited"; mode?: "reuse" | "modify" | "create"; basedOn?: string; definition?: string; model?: string; reason: string };
  };
  /**
   * The ANSWER CONTRACT (15-Sep): the 3–8 checkable items a complete answer to
   * this question had to contain, and what the answer says it did with each.
   *
   * `items` come from the planner's `contract` on the workflow engine and from
   * the agent loop's `set_contract` on the agent engine — one shape either way,
   * attached in the graph's finalize node. `coverage` is the ANSWER call's own
   * self-report when it made one (`source: "answer"`); on the agent engine it
   * falls back to the `finish` call's coverage (`source: "agent"`) when the
   * answer call reported nothing. `source: "fallback"` marks an answer the
   * anomaly gate built from its own evidence (the answer step failed or
   * returned a blanket non-answer): the planner's items, empty coverage. Absent
   * when the plan carried no contract —
   * an older plan, a tile refresh, a registry-matched pulse ask — so every
   * pre-contract caller behaves exactly as before.
   *
   * Additive telemetry: the app ignores it; the validator checks it (see
   * answer-validator.ts) and the eval bank counts it.
   */
  contract?: {
    items: string[];
    coverage: AnswerContractCoverage[];
    source?: "answer" | "agent" | "fallback";
  };
}

// ── Core function — called by both the HTTP route and WhatsApp handler ─────────


export interface AskOptions {
  /**
   * What the user is looking at, already resolved to prose by the caller
   * (a pulse and its cards, a board and its tiles). Resolution lives in the
   * route rather than here so this module keeps no dependency on the pulse or
   * board stores.
   */
  contextBlock?: string;
  /**
   * A tile-edit turn's stored executable plan (boardCard.spec.metricCalls of
   * the tile in context). When present the engines SKIP the LLM planner and
   * re-execute these calls — same path as the tile's refresh button — so the
   * answer reshapes real executed numbers rather than transcribing context.
   */
  tilePlan?: {
    sourceQuestion?: string | null;
    metricCalls: MetricCall[];
    /** The tile's title and stored rendered answer — what the agent's
     *  propose_card re-arranges for a pure presentation edit (no executor
     *  call). Unused by the workflow engine, which re-executes metricCalls. */
    title?: string | null;
    answer?: StoredTileAnswer | null;
  };
  /**
   * The board or tile this ask edits (the route sets it from a board / tile
   * context). Read only by the agent engine's propose_card tool, to resolve
   * a proposal's target; the workflow engine's proposals are computed by the
   * route after the answer, as before.
   */
  editTarget?: EditTarget;
  /** Reference-tile block (reference-tile.ts): the NAMED tile's structure,
   * injected into the planner so metric calls can fill it. Also folded into
   * contextBlock by the route for the answer model. */
  referenceBlock?: string;
  /**
   * CARD NUMBERS block (card-numbers.ts) for a card-scoped ask — the rendered
   * figures of the pulse card / board tile the user opened the chat from.
   * The route already folds `block` into contextBlock for the prompt; this
   * copy is for the review gate: the block's figures are legitimate context
   * the model may quote, so they ground the numeric gate's broad pool like
   * dataSnapshot does. `isSubject` (the ref NAMES the card, so the card IS
   * what the ask is about) also grounds the narrow this-turn pool — a
   * percentage or per-store figure read straight off the card must not be
   * flagged as untraceable.
   */
  cardNumbers?: { block: string; isSubject: boolean };
  /**
   * ASK_BOARD_INDEX (board-index.ts): the boards this user can see. Loaded by
   * askQuestion for every caller when absent (tests may inject one). The
   * planner and the agent loop read the rendered index; a board read is
   * limited to these slugs.
   */
  boardIndex?: BoardIndexEntry[];
  /**
   * Internal (graph state → answer step): this turn's board reads, the
   * BOARD FIGURES READ block. Never set by a caller.
   */
  boardReads?: string;
  /**
   * The engine's stored output for the item in context (actions ledger). When
   * set and the question is causal, the answer narrates from it and no new
   * investigation runs — the record is the shared context (HANDOFF §21.6).
   */
  investigationOnRecord?: Investigation | null;
  /**
   * Prior turns in this thread, oldest first. Without this a follow-up
   * question ("what about Indiranagar?") reached the model with zero memory
   * of what "this" referred to — each question was answered in total
   * isolation even though the conversation was persisted.
   */
  history?: ConversationTurn[];
  /** Where this answer is headed, so the planner knows what output shape to resolve toward. */
  destination?: Destination;
  /** Structured "what we were just looking at" — see buildActiveContextBlock. */
  activeContext?: string;
  /**
   * The previous Munim answer in the thread, parsed (router.ts
   * previousAnswerFrom) — the same stored record activeContext is rendered
   * from. Read only by the router step (ASK_ROUTER=on): the router sees what
   * was shown, and an edit of it may re-execute its lastMetricCalls instead
   * of re-planning. The route sets it only with the flag on and only when
   * that answer is the thread's last message.
   */
  previousAnswer?: PreviousAnswer;
  /**
   * Files attached to THIS question (already uploaded to object storage and
   * validated by the route). Images reach Gemini inline; spreadsheets are
   * parsed to text. Prior turns' attachments ride on `history`.
   */
  attachments?: AttachmentMeta[];
  /** Rolling summary of everything before the verbatim history window, if the thread has grown past it. */
  summary?: string;
  /**
   * Durable cross-thread memory about the USER (persona-memory.ts): role,
   * the stores/topics they keep asking about, stated preferences, and what
   * their last few conversations were for. The slot the WhatsApp plan
   * reserved as AssembledContext.durableMemoryBlock (§3.1 / §7.1). Rendered
   * with its own "disambiguate, never narrow" instruction; absent = no memory.
   */
  durableMemory?: string;
  /**
   * Live progress callback — every real pipeline stage (planning, metric
   * execution, RCA scans, answer writing, review gate) plus the planner's
   * Gemini thought summary. The SSE route streams these to the client's
   * loader; absent = silent, zero overhead.
   */
  onEvent?: (stage: string, detail?: string) => void;
  /**
   * Conversation thread id (graph engine): namespaces this run's checkpoints
   * so a run can be replayed/resumed per thread. Optional — callers without
   * a thread (WhatsApp, tile refresh) run un-checkpointed.
   */
  threadId?: string;
  /**
   * Who is asking, for the LLM spend ledger (llm-usage-ledger.ts): the
   * caller's label and, when known, the user. Absent = recorded as
   * source "unknown"; the answer itself is unaffected either way.
   */
  usageContext?: { source: string; userId?: string };
  /**
   * Which engine gathers the evidence. "graph" (default) is the workflow:
   * one planner call, one execution, RCA by rule. "agent" is the bounded
   * tool loop (agent-engine.ts): the model reads the table index, opens
   * tables, runs metrics one call at a time and decides the next step itself
   * until it calls finish or hits its budget. Both write, verify and shape
   * the answer through the same nodes. The HTTP route sets it from the
   * `x-ask-engine` request header; the ledger stamps it on every run row.
   */
  engine?: "graph" | "agent";
  /**
   * The caller's abort (ask-abort.ts; WhatsApp cancel / correction). Once it
   * fires no new Gemini or Jev call is sent and the graph stops at the next
   * node boundary; the call in flight finishes and is metered. The result is
   * failed with failureReason "cancelled", recorded as such in the ledger.
   */
  signal?: AbortSignal;
}

/**
 * Run the graph engine for one question. Every caller (HTTP route, WhatsApp
 * inbound, board tile refresh) comes through here, so this is also the one
 * place an answer's cost is written to the LLM spend ledger.
 */
export async function askQuestion(
  question: string,
  opts: AskOptions = {},
): Promise<AskResult> {
  const ctx = {
    // The ledger row's id, minted here so the answer can carry it (the approve
    // writes send it back to set ask_llm_run.proposal_accepted).
    askId: randomUUID(),
    source: opts.usageContext?.source ?? "unknown",
    ...(opts.usageContext?.userId ? { userId: opts.usageContext.userId } : {}),
    ...(opts.threadId ? { threadId: opts.threadId } : {}),
  };
  // ASK_BOARD_INDEX (board-index.ts): the board list is part of the agent, not
  // of one surface — the web route, both WhatsApp handlers and the eval all
  // come through here, so it is loaded here (founder, 19-Nov-2026: "the agent
  // should be the same for Ask or WhatsApp, only the output format changes").
  // A board-tile refresh re-runs one tile's own question and reads no boards.
  if (ASK_BOARD_INDEX && opts.boardIndex === undefined && ctx.source !== "board-tile") {
    const boardIndex = await loadBoardIndex(opts.usageContext?.userId);
    if (boardIndex.length) opts = { ...opts, boardIndex };
  }
  let result: AskResult;
  try {
    result = await withRawSpecUseContext(rawSpecScope(question, opts.usageContext), () => runAskGraph(question, opts));
  } catch (err) {
    // An attempt that threw (the 429 credit cap, a data-service outage) is
    // still a turn the thread had, and may have spent tokens before it died:
    // a run row with status "error" and the reason, then the same throw.
    void recordAskUsage(question, null, ctx, err);
    throw err;
  }
  // The spend ledger — every caller (HTTP route, board tile, WhatsApp, eval)
  // comes through here, so this is the one place an answer's cost is written
  // down. Not awaited: a ledger write must never delay or fail an answer.
  result.askId = ctx.askId;
  void recordAskUsage(question, result, ctx);
  return withDataAsOf(result);
}

/**
 * State the as-of time when the answer's window touches unsynced time
 * (data-as-of.ts). The freshness comes with the data version (cached ~30 s);
 * a data service that cannot say leaves the answer as it is.
 */
async function withDataAsOf(result: AskResult): Promise<AskResult> {
  const out = await withDataAsOfInner(result);
  // ASK_ANSWER_LAYOUT: the last step before any surface sees the answer. The issue check and the
  // honesty pass after finalize rejoin sentences with spaces; the pyramid's lines are restored here.
  if (ASK_ANSWER_LAYOUT && typeof out.answer === "string") out.answer = layoutAnswer(out.answer);
  return out;
}

async function withDataAsOfInner(result: AskResult): Promise<AskResult> {
  if (!getBrand()) return result; // legacy: no freshness, no extra call
  // Capability honesty (capability-honesty.ts): no closing action on data the
  // brand lacks, and no "network" for a one-online-store brand — in code,
  // on every caller's answer (web, WhatsApp, tiles).
  const honesty = applyCapabilityHonesty(result, getCapabilities());
  if (honesty.length) {
    result.iterations = {
      passes: result.iterations?.passes ?? 1,
      corrected: result.iterations?.corrected ?? false,
      deepDived: result.iterations?.deepDived ?? false,
      findings: result.iterations?.findings ?? [],
      residualFindings: result.iterations?.residualFindings ?? [],
      stripped: [...(result.iterations?.stripped ?? []), ...honesty],
    };
  }
  await fetchDataVersion().catch(() => null);
  return applyDataAsOf(result);
}

/** Resume outcomes where nothing ran, so there is nothing to meter. */
const NOTHING_RESUMED = new Set(["no-checkpoint", "resume-unavailable"]);

/**
 * Resume a failed graph run from its checkpoint (POST /api/ask/resume): the
 * graph re-enters at the node that failed with every earlier node's state
 * intact, so the planner and executor do not run again. The ledger write is
 * askQuestion's, so a resumed answer is metered like any other. Round 6: the
 * failed attempt's own run row carries the nodes that ran before the failure
 * (graph.ts failedAttemptUsage), so the resumed answer's usage holds only the
 * calls made after the checkpoint — nothing is counted twice. `question` is the run's question, for the ledger row.
 */
export async function resumeAsk(
  runId: string,
  question: string,
  opts: Pick<AskOptions, "onEvent" | "usageContext" | "threadId"> = {},
): Promise<AskResult> {
  const ctx = {
    askId: randomUUID(),
    source: opts.usageContext?.source ?? "unknown",
    ...(opts.usageContext?.userId ? { userId: opts.usageContext.userId } : {}),
    ...(opts.threadId ? { threadId: opts.threadId } : {}),
  };
  const result = await withRawSpecUseContext(rawSpecScope(question, opts.usageContext), () => resumeAskGraph(runId, opts.onEvent));
  if (result.failed && NOTHING_RESUMED.has(result.failureReason ?? "")) return result;
  result.askId = ctx.askId;
  void recordAskUsage(question, result, ctx);
  return withDataAsOf(result);
}
