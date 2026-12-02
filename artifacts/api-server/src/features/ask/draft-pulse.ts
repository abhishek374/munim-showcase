/**
 * draft_pulse — the agent engine's second write tool, in code
 * (`.agents/specs/agent-write-tools.md` §3, Decision 2 of 15-Sep).
 *
 * The model drafts ONE pulse card; code decides whether it is a real one:
 *   · registry path — a registered report (R1…R9) FULLY covers the ask: with a
 *     pulse in context the existing Phase D placement (computePulseProposal);
 *     otherwise a draft whose card IS that report;
 *   · draft path — every metric must be a dictionary metric that is
 *     computable on the data service (a pulse cannot carry one that is not),
 *     vizType obeys the pulse card shape standard (card-rules.ts: a table
 *     unless the question asked for a chart; stat_card is one number), and the
 *     spec passes validateNewTile — the gate the drawer's Accept runs.
 * The preview is REAL: the card's numbers come from evidence the loop already
 * gathered (previewEvidence), or from ONE executeMetricCalls call for the
 * latest window. Never random. A failed preview call is the data service not
 * backing the metric, so the draft is refused rather than shown empty.
 *
 * Nothing is created here. The result is a proposal: on the Ask page the
 * user opens it and accepts it, which creates a DRAFT pulse (POST /pulses,
 * status "draft", cards[]) — Decision 2.
 */
import type { PulseDraft, PulseEditProposal } from "./ask-service.js";
import { executeMetricCalls, type MetricCall, type MetricResult } from "./metric-tool.js";
import { METRICS_REGISTRY, type Cadence, type MetricRef, type ReportDraft, type VizType } from "./semantic-layer/metrics-registry.js";
import { SEMANTIC_LAYER, isComputable } from "./semantic-layer/schema.js";
import { reportTypeForRegistryId } from "../pulse/report-meta.js";
import { validateNewTile } from "../pulse/report-draft.js";
import { chartAsked, titleError } from "./card-rules.js";
import type { VisualChartType } from "./visual-answer.js";
import { computePulseProposal, type CardProposalsDeps } from "./card-proposals.js";
import { cardFromResults, parseEvidenceId, type EditTarget, type SeededTile } from "./propose-card.js";
import { parsePulseCardRef } from "./pulse-card-ref.js";

export type DraftAction = "create_draft" | "add_card" | "replace_card" | "already_present";

export interface PulseToolProposal {
  kind: "pulseDraft";
  tool: "draft_pulse";
  action: DraftAction;
  attachable: boolean;
  errors: string[];
  /** A failed draft the model may no longer retry. */
  final: boolean;
  /** The registered report the draft uses, when one covers the ask. */
  registryId: string | null;
  /** No pulse in context: the draft the user can create (AskResult.pulseDraft). */
  draft?: PulseDraft;
  /** A registered report with a pulse in context: the Phase D placement. */
  pulseProposal?: PulseEditProposal;
}

export interface DraftContext {
  question: string;
  ledger: MetricResult[];
  seeded?: SeededTile;
  editTarget?: EditTarget;
  deps?: CardProposalsDeps;
  /** The one preview call — a seam for tests; defaults to the executor. */
  execute?: typeof executeMetricCalls;
  /** The card's question (cardSpec.question); defaults to `question`. On a command turn it is the originating analytic question. */
  sourceQuestion?: string;
}

const CADENCES: readonly Cadence[] = ["daily", "weekly", "bi-weekly", "exception", "post-event"];
const VIZ_TYPES: readonly VizType[] = ["table", "stat_card", "line", "bar"];

const SCHEDULE_DEFAULT: Record<Cadence, string> = {
  daily: "Every morning, for the day before",
  weekly: "Every Monday morning, for the week before",
  "bi-weekly": "Every other Monday morning",
  exception: "Only when the trigger rule fires",
  "post-event": "After each event closes",
};

const str = (v: unknown): string | undefined => (typeof v === "string" && v.trim() ? v.trim() : undefined);

// ── Metrics ───────────────────────────────────────────────────────────────────

/** A metric a pulse card can carry: a dictionary metric the data service computes. */
export function metricBackingError(m: { table: string; metricName: string }): string | null {
  const t = SEMANTIC_LAYER.tables[m.table];
  if (!t || t.hidden) return `${m.table} is not a table in the semantic layer`;
  const def = t.metrics.find((x) => x.name === m.metricName);
  if (!def) return `${m.table}.${m.metricName} is not a dictionary metric — describe_table / search_metrics name the real ones`;
  if (!isComputable(def)) {
    const needs = (def as { unblockedBy?: string }).unblockedBy;
    return `${m.table}.${m.metricName} is not computable on the data service${needs ? ` (needs ${needs})` : ""} — a pulse card cannot carry it`;
  }
  return null;
}

function displayNameOf(m: { table: string; metricName: string }): string {
  return SEMANTIC_LAYER.tables[m.table]?.metrics.find((x) => x.name === m.metricName)?.displayName ?? m.metricName;
}

function metricsArg(raw: unknown): MetricRef[] {
  if (!Array.isArray(raw)) return [];
  return raw
    .map((x) => (x && typeof x === "object" ? (x as Record<string, unknown>) : {}))
    .map((x) => ({ table: str(x["table"]) ?? "", metricName: str(x["metricName"]) ?? "", displayLabel: str(x["displayLabel"]) ?? "" }))
    .filter((m) => m.table && m.metricName)
    .map((m) => ({ ...m, displayLabel: m.displayLabel || displayNameOf(m) }));
}

type Filter = NonNullable<MetricCall["filters"]>[number];

function filtersArg(raw: unknown): Filter[] {
  return Array.isArray(raw) ? (raw.filter((f) => f && typeof f === "object" && typeof (f as { column?: unknown }).column === "string") as Filter[]) : [];
}

const filterText = (f: Filter): string => `${f.column} ${f.op ?? "eq"} ${Array.isArray(f.value) ? f.value.join(", ") : String(f.value ?? "")}`.trim();

const HHMM_RE = /^(?:[01]\d|2[0-3]):[0-5]\d$/;

/**
 * The send time an ask names — "every morning at 9" → "09:00", "at 7:30 pm" →
 * "19:30", "6pm" → "18:00"; "at 8 in the evening" is PM. Undefined when it
 * names none (the pulse then keeps its default). Live test 15-Sep: "every
 * morning at 9" became 07:30 because the draft kept the time only as prose.
 */
export function sendTimeOf(text: string | null | undefined): string | undefined {
  if (!text) return undefined;
  const m =
    /\b(?:at|by|around)\s+(\d{1,2})(?:[:.](\d{2}))?\s*(a\.?m\.?|p\.?m\.?)?(?![\d%])/i.exec(text) ??
    /\b(\d{1,2})(?:[:.](\d{2}))?\s*(a\.?m\.?|p\.?m\.?)(?![a-z])/i.exec(text);
  if (!m) return undefined;
  let h = Number(m[1]);
  const min = m[2] ? Number(m[2]) : 0;
  const ap = m[3]?.toLowerCase().replace(/\./g, "");
  if (ap === "pm" && h < 12) h += 12;
  if (ap === "am" && h === 12) h = 0;
  if (!ap && h < 12 && /\b(?:evening|night)\b/i.test(text)) h += 12;
  if (h > 23 || min > 59) return undefined;
  return `${String(h).padStart(2, "0")}:${String(min).padStart(2, "0")}`;
}

/** The latest window for the card's cadence. */
function windowFor(cadence: Cadence): MetricCall["dateRange"] {
  return { lastNDays: cadence === "weekly" ? 7 : cadence === "bi-weekly" ? 14 : 1 };
}

// ── The shape standard for a pulse card ──────────────────────────────────────

/** Table unless the question asked for a chart; stat_card is ONE number. */
export function vizTypeError(vizType: VizType, question: string, metricCount: number, breakdown: boolean): string | null {
  if ((vizType === "line" || vizType === "bar") && !chartAsked(question)) {
    return `vizType "${vizType}" but the question did not ask for a chart/graph/trend — a pulse card is a table unless a chart was asked for`;
  }
  if (vizType === "stat_card" && (metricCount !== 1 || breakdown)) {
    return `vizType "stat_card" is one number; this card has ${metricCount} metric${metricCount === 1 ? "" : "s"}${breakdown ? " broken down" : ""} — use "table"`;
  }
  return null;
}

// ── The preview ───────────────────────────────────────────────────────────────

interface Preview {
  answerType: "table" | "chart";
  chartType: VisualChartType;
  /** Series names — always null here: vizType only ever asks previewFrom for a one-series line/bar. */
  chartSeries: string[] | null;
  tableData: Record<string, string | number>[] | null;
  chartData: { label: string; value: number; values?: number[] }[] | null;
  /** The drawer's PreviewChart shape for this vizType. */
  previewData: unknown;
  calls: MetricCall[];
}

function previewFrom(results: MetricResult[], vizType: VizType): { preview?: Preview; errors: string[] } {
  // A stat card previews as its label → value map; its card data is one
  // number when there is one, else the measure table (a registered report or
  // the drawer's pattern may carry several KPIs; the tool's own draft path has
  // already refused a multi-metric stat_card through vizTypeError).
  const oneNumber = results.length === 1 && !Array.isArray(results[0]!.series);
  const answerType = vizType === "stat_card" ? (oneNumber ? "number" : "table") : vizType === "line" || vizType === "bar" ? "chart" : "table";
  const built = cardFromResults(results, { answerType, ...(vizType === "line" || vizType === "bar" ? { chartType: vizType } : {}) });
  if (!built.card) return { errors: built.errors };
  const c = built.card;
  const previewData =
    vizType === "stat_card"
      ? Object.fromEntries(results.filter((r) => typeof r.value === "number").map((r) => [r.label, r.value as number]))
      : vizType === "line"
        ? (c.chartData ?? []).map((p) => ({ date: p.label, value: p.value }))
        : vizType === "bar"
          ? (c.chartData ?? []).map((p) => ({ label: p.label, value: p.value }))
          : c.tableData;
  return {
    preview: { answerType: c.answerType, chartType: c.chartType, chartSeries: c.chartSeries, tableData: c.tableData, chartData: c.chartData, previewData, calls: c.metricCalls },
    errors: built.errors,
  };
}

/** previewEvidence ids → the ledger's ok results (tile-seeded ids are not results). */
function evidenceResults(ids: string[], ctx: DraftContext): { results: MetricResult[]; errors: string[] } {
  const n = ctx.seeded?.calls.length ?? 0;
  const results: MetricResult[] = [];
  const errors: string[] = [];
  for (const id of ids) {
    const k = parseEvidenceId(id);
    const r = k === null || k < n ? undefined : ctx.ledger[k - n];
    if (!r) errors.push(`${id} is not a result in the evidence ledger — cite ids run_metric returned, or omit previewEvidence`);
    else if (r.status !== "ok") errors.push(`${id} did not succeed (${r.status}${r.reason ? `: ${r.reason}` : ""})`);
    else results.push(r);
  }
  return { results, errors };
}

/**
 * The preview for a spec: ONE executor call over its metrics for the latest
 * window — the drawer's regex route uses this too (routes/pulse-agent.ts), so
 * no preview anywhere is invented. Null when nothing came back.
 */
export async function draftPreviewData(spec: Pick<ReportDraft, "metrics" | "cadence" | "vizType">, execute: typeof executeMetricCalls = executeMetricCalls): Promise<unknown> {
  const calls = spec.metrics.map((m) => ({ table: m.table, metric: m.metricName, dateRange: windowFor(spec.cadence) }) as MetricCall);
  if (!calls.length) return null;
  const results = (await execute(calls)).filter((r) => r.status === "ok");
  if (!results.length) return null;
  return previewFrom(results, spec.vizType).preview?.previewData ?? null;
}

// ── The tool ──────────────────────────────────────────────────────────────────

function pulseTargetOf(t: EditTarget | undefined): { pulseId: string; cardId: string | null } | null {
  if (t?.kind === "pulse") return { pulseId: t.ref, cardId: null };
  if (t?.kind === "pulse-card") {
    const p = parsePulseCardRef(t.ref);
    return p ? { pulseId: p.pulseId, cardId: p.cardId } : null;
  }
  return null;
}

function fail(errors: string[], registryId: string | null = null): PulseToolProposal {
  return { kind: "pulseDraft", tool: "draft_pulse", action: "create_draft", attachable: false, errors, final: false, registryId };
}

/** draft_pulse in code. `final` is set by the caller (runTool). */
export async function draftPulse(args: Record<string, unknown>, ctx: DraftContext): Promise<PulseToolProposal> {
  const execute = ctx.execute ?? executeMetricCalls;
  const evidenceIds = Array.isArray(args["previewEvidence"]) ? (args["previewEvidence"] as unknown[]).map(String) : [];
  const reason = str(args["reason"]);
  // The send time: the tool's HH:MM, else what the ask or the schedule line names.
  const rawTime = str(args["sendTime"]);
  const sendTime = (rawTime && HHMM_RE.test(rawTime) ? rawTime : undefined) ?? sendTimeOf(ctx.question) ?? sendTimeOf(str(args["scheduleDescription"]));

  // ── The registry path ──
  const registryId = str(args["registryId"]);
  if (registryId) {
    const reg = METRICS_REGISTRY[registryId];
    const reportType = reg ? reportTypeForRegistryId(registryId) : null;
    if (!reg || !reportType) {
      return fail([`registryId "${registryId}" is not a registered report — the registered ones are ${Object.keys(METRICS_REGISTRY).join(", ")}; omit registryId to draft from dictionary metrics`]);
    }
    const target = pulseTargetOf(ctx.editTarget);
    if (target) {
      const pp = await computePulseProposal(target.pulseId, reportType, reg.name, ctx.question, target.cardId, ctx.deps);
      if (!pp) return fail(["could not read the pulse in context"], registryId);
      return { kind: "pulseDraft", tool: "draft_pulse", action: pp.action, attachable: true, errors: [], final: false, registryId, pulseProposal: pp };
    }
    // The preview for a registered report is best-effort: the report renders
    // itself on delivery, and some of its figures are not dictionary calls.
    let previewData: unknown = null;
    if (evidenceIds.length) {
      const ev = evidenceResults(evidenceIds, ctx);
      previewData = ev.results.length ? (previewFrom(ev.results, reg.vizType).preview?.previewData ?? null) : null;
    } else {
      previewData = await draftPreviewData(reg, execute).catch(() => null);
    }
    const { id: _id, status: _status, priorityOrder: _order, ...rest } = reg;
    const spec: ReportDraft = { ...rest, registryId, previewData, ...(sendTime ? { sendTime } : {}), ...(reason ? { agentReasoning: reason } : {}) };
    return {
      kind: "pulseDraft",
      tool: "draft_pulse",
      action: "create_draft",
      attachable: true,
      errors: [],
      final: false,
      registryId,
      draft: { spec, registryId, reportType, card: { title: reg.name, kind: "report", reportType } },
    };
  }

  // ── The draft path ──
  const errors: string[] = [];
  const name = str(args["name"]);
  const tErr = name ? titleError(name) : "name is required — a NAME for the card, ≤50 characters";
  if (tErr) errors.push(tErr.replace(/^title/, "name"));
  const cadence = CADENCES.find((c) => c === args["cadence"]);
  if (!cadence) errors.push(`cadence must be one of ${CADENCES.join(", ")}`);
  const vizType = VIZ_TYPES.find((v) => v === args["vizType"]);
  if (!vizType) errors.push(`vizType must be one of ${VIZ_TYPES.join(", ")}`);
  const metrics = metricsArg(args["metrics"]);
  if (!metrics.length) errors.push("metrics must name at least one dictionary metric ({ table, metricName })");
  for (const m of metrics) {
    const e = metricBackingError(m);
    if (e) errors.push(e);
  }
  const filters = filtersArg(args["filters"]);
  if (cadence === "exception" && !str(args["triggerRule"])) errors.push("an exception pulse needs a triggerRule — when it fires");
  if (errors.length || !name || !cadence || !vizType) return fail(errors);

  // The preview: evidence the loop already gathered, or ONE executor call.
  let results: MetricResult[];
  if (evidenceIds.length) {
    const ev = evidenceResults(evidenceIds, ctx);
    if (ev.errors.length) return fail(ev.errors);
    results = ev.results;
  } else {
    const calls = metrics.map((m) => ({ table: m.table, metric: m.metricName, ...(filters.length ? { filters } : {}), dateRange: windowFor(cadence) }) as MetricCall);
    const out = await execute(calls);
    const bad = out.filter((r) => r.status !== "ok");
    if (bad.length) {
      return fail(bad.map((r) => `the data service did not back ${r.call.table}.${r.call.metric ?? "?"}: ${r.reason ?? r.status}`));
    }
    results = out;
  }
  const breakdown = results.some((r) => Array.isArray(r.series));
  const vErr = vizTypeError(vizType, ctx.question, metrics.length, breakdown);
  if (vErr) return fail([vErr]);
  const shaped = previewFrom(results, vizType);
  if (!shaped.preview) return fail(shaped.errors);
  if (shaped.errors.length) return fail(shaped.errors);
  const p = shaped.preview;

  const shortDescription = str(args["shortDescription"]) ?? name;
  const spec: ReportDraft = {
    name,
    shortDescription,
    cadence,
    scheduleDescription: str(args["scheduleDescription"]) ?? SCHEDULE_DEFAULT[cadence],
    ...(sendTime ? { sendTime } : {}),
    triggerRule: str(args["triggerRule"]) ?? "Always sends",
    fireCondition: str(args["fireCondition"]) ?? (cadence === "exception" ? str(args["triggerRule"])! : "Always"),
    metrics,
    vizType,
    grain: str(args["grain"]) ?? SEMANTIC_LAYER.tables[metrics[0]!.table]?.grain ?? "network-day",
    agentGenerated: true,
    pendingSchedule: true,
    filters: filters.map(filterText),
    previewData: p.previewData,
    registryId: null,
    metricCalls: p.calls,
    ...(reason ? { agentReasoning: reason } : {}),
  };
  // The drawer's Accept gate, run here so nothing reaches the user that the
  // gate would refuse.
  const gate = validateNewTile(spec);
  if (!gate.valid) return fail([gate.error]);

  // The card the draft pulse is created with: an answer card, the same shape
  // Ask's own "Create a pulse from this" saves — refreshable from its calls.
  const card = {
    title: name,
    kind: "answer" as const,
    cardSpec: {
      kind: "answer",
      question: ctx.sourceQuestion ?? ctx.question,
      answer: {
        answer: shortDescription,
        answerType: p.answerType,
        chartType: p.chartType,
        chartSeries: p.chartSeries,
        tableData: p.tableData,
        chartData: p.chartData,
        lastMetricCalls: p.calls,
        preferredViz: p.answerType === "chart" ? "chart" : "table",
        spec: { name, shortDescription, cadence, vizType, grain: spec.grain, metrics },
      },
      entityRow: null,
    },
  };
  return {
    kind: "pulseDraft",
    tool: "draft_pulse",
    action: "create_draft",
    attachable: true,
    errors: [],
    final: false,
    registryId: null,
    draft: { spec, registryId: null, reportType: null, card },
  };
}

/** The tool's reply to the model — compact. */
export function draftReply(p: PulseToolProposal, attempt: { final: boolean }): Record<string, unknown> {
  if (p.attachable) {
    const d = p.draft;
    return {
      attachable: true,
      proposal: p.pulseProposal
        ? { action: p.pulseProposal.action, pulse: p.pulseProposal.pulseId, report: p.pulseProposal.reportName }
        : { action: "create_draft", name: d?.spec.name, cadence: d?.spec.cadence, vizType: d?.spec.vizType, card: d?.card.kind, ...(d?.registryId ? { registryId: d.registryId } : {}) },
      note: "The app previews this with real numbers and the user accepts or edits it — you never create or schedule a pulse, and the answer must not say one was created. finish next.",
    };
  }
  return {
    attachable: false,
    errors: p.errors,
    hint: attempt.final
      ? "Do not call draft_pulse again this turn. finish now; the answer will say what could not be drafted."
      : "Fix the draft from the errors and call draft_pulse once more — this is the last retry.",
  };
}
