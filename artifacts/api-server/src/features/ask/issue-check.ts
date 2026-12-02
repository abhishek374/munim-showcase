/**
 * The per-issue answer check (ASK_ISSUE_CHECK, issue-check-config.ts;
 * 5-Oct-2026). Runs once, after finalize, on the finished answer.
 *
 * Why: a single yes/no "is this answer good" gate has no signal (AUC
 * 0.65–0.71, 4-Oct), but asking TypeSafe Jev about each issue separately does
 * (d2c `Claude outputs/ask-issue-checker/readout.md`): AUC ≥ 0.93 on jargon,
 * data-less advice, invented specifics, generic next step, unsupported cause,
 * source-change cause, unsupported settling and non-answer, with a sentence
 * pointer right ~85% of the time, at 0.033¢ and ~0.45 s per answer. Numbers,
 * rows and windows stay in code (Jev cannot do arithmetic).
 *
 * One Jev request per answer:
 *   state     = the question, the answer split into numbered sentences
 *               (S1…Sn; code-built lines and tables are one locked unit each),
 *               a compact summary of the executed results, and the brand's
 *               context (latest data day, the data it has and lacks)
 *   questions = per issue in issue-check.v1.json: a "noul" (P present) with the
 *               catalogue's yes / no criteria, and a "choice" over the sentence
 *               ids plus "none" (where it is)
 *
 * Then, by mode:
 *   shadow  record every flag (issue, probability, sentence) — change nothing
 *   drop    remove a flagged sentence only when dropSafety holds: p ≥ the
 *           issue's threshold, the pointer is confident (≥ pointerMin), it is
 *           not S1, it is not a code-built line, and every figure it holds is
 *           also stated elsewhere in the answer (no figure is lost). A close
 *           that goes is replaced by groundedClose.
 *   revise  drop, then ONE revision pass (a Gemini call listing the flagged
 *           sentences with their issue, probability and evidence) for the
 *           flags a drop cannot fix, re-checked ONCE by Jev on those issues;
 *           accepted only when none is left above its threshold and no new
 *           figure appeared — else the dropped answer ships. Never a loop.
 *
 * Skipped (recorded, the answer ships as finalize built it): refusal /
 * capability, board, alert and edit turns; past ASK_QUESTION_BUDGET_CENTS;
 * within deadlineMarginMs of ASK_REQUEST_DEADLINE_MS; Jev's breaker open or
 * no TYPESAFE_API_KEY. A revision is skipped on its own budget / deadline
 * margins (the drops still apply).
 *
 * Ledger: an "issue-check" usage row per Jev call (its thoughtSummary column
 * holds the flags as JSON, so ask_llm_usage carries them), "issue-revise" for
 * the revision and "issue-recheck" for the re-check; "issue-check-failed"
 * zero-token rows when Jev fails (jev-client.ts breaker). The full record is
 * result.review.issueCheck.
 *
 * 5-Oct-2026: superseded by the rulebook (ask-rulebook.v1.json, rulebook.ts,
 * ASK_RULEBOOK); with ASK_RULEBOOK on this node is not visited. Each list below
 * now sits behind ASK_RULEBOOK_LEGACY_PATCHES (default on), with its rule id
 * beside the gate, so an eval can compare patches on vs off.
 *
 * TODO — the word lists this check is meant to retire. They STAY until shadow
 * data has set the thresholds (readout §8); each line names the issue that
 * replaces it:
 *   - capability-honesty.ts unsupportedTopics regexes (stock / sessions /
 *     margin / stores / ads), ACTION_VERBS / ACTION_LABEL in
 *     stripUnsupportedActions and filterUnsupportedFollowUps → advice_missing_data
 *   - owner-text.ts ENGINE_WORDS, IDENTIFIER, FETCH_NOTE, NOTE_JOIN
 *     (stripEngineNotes) → internal_jargon
 *   - answer-guard.ts LEAKED → internal_jargon
 *   - answer-conventions.ts GATE_VERDICT / ASKS_NORMALITY (gateLeadRepair) → internal_jargon
 *   - derived-query.ts stripFormulaBoilerplate (FILED_CLAUSE, NOT_VERIFIED,
 *     NOTE_SENTENCE, withoutFormulaTag) → internal_jargon
 *   - answer-guard.ts BENEFIT_ADVICE, PROMISE (stripUngroundedAdvice) → invented_specifics
 *   - answer-guard.ts PLUMBING → generic_next_step (keep the numeric part of
 *     stripUngroundedAdvice: figures in advice must be shown — a number check)
 *   - owner-text.ts CAUSAL / FALL / WHY_FALL (returnsCauseRepair) → rca_source_change
 *     (keep gokwikReturnsLine: it states a fact from data)
 *   - answer-conventions.ts CAUSE (unsupportedCauseRepair) → unsupported_cause
 *   - NOT yet: answer-guard.ts DANGLING_END, answer-conventions.ts
 *     DANGLING_ADVERB / COPULA_END → mangled_text (Jev 0.75 AUC; logged only)
 */
import { ai } from "@workspace/integrations-gemini-ai";
import type { BrandCapabilities } from "@workspace/board-grammar";
import { logger } from "../../lib/logger.js";
import { GEMINI_MODEL } from "./config.js";
import { askJev, jevUnavailableReason, type JevAnswer, type JevQuestion } from "./jev-client.js";
import { summarizeUsage, usageFromResponse, type LlmUsage } from "./llm-usage.js";
import { describeCapabilities, groundedClose, hasActionSentence, isActionSentence, withClose } from "./capability-honesty.js";
import { ASK_ISSUE_CHECK_REVISE_MODEL, ISSUE_DEFINITIONS, type IssueCheckDefinitions, type IssueCheckMode, type IssueDefinition } from "./issue-check-config.js";
import type { AskResult } from "./ask-service.js";
import type { MetricResult } from "./metric-tool.js";

// ── The answer as numbered units ─────────────────────────────────────────────

/** Code-built lines (window, convention, counted-as, definition, returns): one locked unit each. */
export const CODE_LINE = /^(?:Data note:|Window:|Convention:|Counted as:|Definition:|Returns:|Settling:|Read as:|Included:|Baseline:|Offsets:|Checked:)/;
/**
 * A code-built SENTENCE inside a prose paragraph (answer-table.ts readingLine,
 * appended to the lead paragraph): locked like a code-built line. Round 6 j5:
 * an unlocked "Ranked by …" line was rewritten by a revision ("slowest first"
 * became "fastest first"). Fix 4, 6-Oct-2026.
 */
const CODE_SENTENCE = /^Ranked by /;

/** The code-built line's prefix ("Window:", "Ranked by"), or null for prose. */
export function codeLinePrefix(text: string): string | null {
  const t = text.trim();
  const m = CODE_LINE.exec(t);
  if (m) return m[0];
  return CODE_SENTENCE.test(t) ? "Ranked by" : null;
}
const SENTENCE_SPLIT = /(?<=[.!?])\s+(?=[A-Z0-9₹"“(*_'•])/;

export interface AnswerUnit {
  /** S1…Sn, or null for text Jev never sees (the data-as-of note). */
  id: string | null;
  text: string;
  /** Code-built lines, lists and tables: never dropped or revised. */
  locked: boolean;
}

/** The answer as paragraphs of units — the same split the probe measured (probe.py sentences()). */
export function answerUnits(answer: string): AnswerUnit[][] {
  let n = 0;
  const id = () => `S${++n}`;
  return answer
    .split(/\n{2,}/)
    .map((para) => para.trim())
    .filter(Boolean)
    .map((p): AnswerUnit[] => {
      if (/^_?Data as of/.test(p)) return [{ id: null, text: p, locked: true }];
      if (CODE_LINE.test(p) || /\n\s*[-*|]/.test(p) || /^\s*[-*|]/.test(p)) return [{ id: id(), text: p, locked: true }];
      return p
        .split(SENTENCE_SPLIT)
        .map((s) => s.trim())
        .filter(Boolean)
        .map((s) => ({ id: id(), text: s, locked: CODE_SENTENCE.test(s) }));
    });
}

/** S1…Sn → text, as Jev reads it (multi-line units joined with " | "). */
export function numberedSentences(paras: AnswerUnit[][]): Record<string, string> {
  const out: Record<string, string> = {};
  for (const u of paras.flat()) if (u.id) out[u.id] = u.text.replace(/\s*\n\s*/g, " | ");
  return out;
}

/** The answer rebuilt without the removed unit ids (unchanged text when nothing is removed). */
export function withoutUnits(answer: string, paras: AnswerUnit[][], removed: Set<string>): string {
  if (!removed.size) return answer;
  return paras
    .map((units) => units.filter((u) => !u.id || !removed.has(u.id)).map((u) => u.text).join(" "))
    .filter((p) => p.trim())
    .join("\n\n");
}

// ── Figures ──────────────────────────────────────────────────────────────────

/** A figure as written ("₹24.2K", "23.0%", "1,486", "10 days" → "10"); a bare year is not one. */
const FIGURE_RE = /₹?\s?(?<![\d.])\d[\d,]*(?:\.\d+)?\s?(?:%|K\b|L\b|Cr\b|k\b|lakh\b|crore\b)?/g;

export function figuresIn(text: string): string[] {
  const out: string[] = [];
  for (const m of text.matchAll(FIGURE_RE)) {
    const raw = m[0].replace(/[₹,\s]/g, "").toLowerCase();
    if (/^(?:19|20)\d\d$/.test(raw)) continue;
    out.push(raw);
  }
  return out;
}

// ── What Jev reads ───────────────────────────────────────────────────────────

const cell = (v: unknown) => (typeof v === "number" && !Number.isInteger(v) ? Math.round(v * 100) / 100 : v);

function compactRows(rows: Record<string, unknown>[] | null | undefined, n: number): Record<string, unknown>[] | undefined {
  if (!Array.isArray(rows) || !rows.length) return undefined;
  const out = rows.slice(0, n).map((r) => Object.fromEntries(Object.entries(r).map(([k, v]) => [k, cell(v)])));
  if (rows.length > n) out.push({ "…": `${rows.length - n} more rows not shown here` });
  return out;
}

/** A compact summary of the executed results — up to 14 table rows, 12 chart points, each call's result and window. */
export function executedSummary(
  result: Pick<AskResult, "tableData" | "chartData" | "supportingData">,
  gathered: Pick<MetricResult, "label" | "status" | "value" | "series" | "window" | "reason">[],
  dataSnapshot?: string | null,
): Record<string, unknown> {
  const calls = gathered.slice(0, 8).map((r) => ({
    metric: r.label,
    ...(r.window?.start ? { window: `${r.window.start} → ${r.window.end ?? r.window.start}` } : {}),
    result:
      r.status !== "ok"
        ? `${r.status}${r.reason ? `: ${String(r.reason).slice(0, 120)}` : ""}`
        : Array.isArray(r.series)
          ? `${r.series.length} rows`
          : r.value ?? null,
  }));
  const out: Record<string, unknown> = {
    table_rows: compactRows(result.tableData as Record<string, unknown>[] | null, 14),
    table_row_count: Array.isArray(result.tableData) ? result.tableData.length : 0,
    chart_points: compactRows(result.chartData as unknown as Record<string, unknown>[] | null, 12),
    supporting: result.supportingData ?? undefined,
    metric_calls: calls.length ? calls : undefined,
    store_snapshot: dataSnapshot ? dataSnapshot.slice(0, 900) : undefined,
  };
  return Object.fromEntries(Object.entries(out).filter(([, v]) => v !== undefined && v !== 0 && !(Array.isArray(v) && !v.length)));
}

/** The brand's context: its latest data day and the data it has and lacks (capabilities.json). */
export function brandContext(caps: BrandCapabilities | null | undefined, edge: string | null): Record<string, string> {
  const view = describeCapabilities(caps);
  return {
    latest_data_day: edge ?? "unknown",
    data_the_brand_has: view ? view.can.join("; ") || "none listed" : "the store's sales, products, customers and stock data",
    data_the_brand_does_NOT_have: view ? view.cannot.join("; ") || "none" : "none listed",
    code_lines: "Paragraphs starting 'Window:', 'Convention:', 'Counted as:', 'Returns:', 'Settling:' are added by code after the answer is written.",
  };
}

/** The Jev request: a noul and a sentence choice per issue. */
export function issueCheckQuestions(sentences: Record<string, string>, defs: Record<string, IssueDefinition>): Record<string, JevQuestion> {
  const qs: Record<string, JevQuestion> = {};
  const where: Record<string, string | null> = Object.fromEntries(Object.keys(sentences).map((id) => [id, null]));
  where["none"] = "No sentence shows this issue.";
  for (const [k, d] of Object.entries(defs)) {
    qs[k] = {
      type: "noul",
      instructions: `Issue '${d.name}'. Looking only at \`answer_sentences\` (with \`question\`, \`executed_results\` and \`brand_context\` as the facts): ${d.q}`,
      criteria: { true: d.yes, false: d.no },
    };
    if (Object.keys(sentences).length) {
      qs[`${k}__where`] = { type: "choice", instructions: `Which sentence of \`answer_sentences\` most clearly shows the issue '${d.name}' (${d.q})?`, criteria: where };
    }
  }
  return qs;
}

// ── Flags ────────────────────────────────────────────────────────────────────

export interface IssueScore {
  issue: string;
  /** P(present). */
  p: number;
  threshold: number;
  action: IssueDefinition["action"];
  /** The sentence Jev points at (null = "none" or no pointer). */
  sentence: string | null;
  sentenceP: number;
  text: string;
}

export function parseIssueScores(answers: Record<string, JevAnswer>, sentences: Record<string, string>, defs: Record<string, IssueDefinition>): IssueScore[] {
  const out: IssueScore[] = [];
  for (const [k, d] of Object.entries(defs)) {
    const p = answers[k]?.noul;
    if (typeof p !== "number") continue;
    const probs = answers[`${k}__where`]?.probabilities ?? {};
    const top = Object.entries(probs)
      .filter(([s]) => s !== "none" && s in sentences)
      .sort((a, z) => z[1] - a[1])[0];
    out.push({
      issue: k,
      p: Math.round(p * 1000) / 1000,
      threshold: d.threshold,
      action: d.action,
      sentence: top?.[0] ?? null,
      sentenceP: Math.round((top?.[1] ?? 0) * 1000) / 1000,
      text: top ? sentences[top[0]]! : "",
    });
  }
  return out;
}

export const flagged = (s: IssueScore) => s.p >= s.threshold;

/**
 * Whether a flagged sentence can simply go: a drop-class issue, a confident
 * pointer, not S1, not a code-built line, and no figure that the rest of the
 * answer (prose, table, chart) does not also state.
 */
export function dropSafety(
  s: IssueScore,
  paras: AnswerUnit[][],
  result: Pick<AskResult, "tableData" | "chartData">,
  pointerMin: number,
): { safe: true } | { safe: false; why: string } {
  if (s.action !== "drop") return { safe: false, why: `${s.action} issue` };
  if (!s.sentence) return { safe: false, why: "no sentence pointer" };
  if (s.sentenceP < pointerMin) return { safe: false, why: `pointer ${s.sentenceP} < ${pointerMin}` };
  if (s.sentence === "S1") return { safe: false, why: "first sentence" };
  const units = paras.flat();
  const unit = units.find((u) => u.id === s.sentence);
  if (!unit) return { safe: false, why: "sentence not found" };
  if (unit.locked) return { safe: false, why: "code-built line" };
  const rest = [
    ...units.filter((u) => u !== unit).map((u) => u.text),
    JSON.stringify(result.tableData ?? []),
    JSON.stringify(result.chartData ?? []),
  ].join(" ");
  const elsewhere = new Set(figuresIn(rest));
  const lost = figuresIn(unit.text).filter((f) => !elsewhere.has(f));
  if (lost.length) return { safe: false, why: `holds a figure stated nowhere else (${lost.slice(0, 3).join(", ")})` };
  return { safe: true };
}

// ── Revision ─────────────────────────────────────────────────────────────────

/** The one revision instruction: only the flagged sentences, with their evidence; every other sentence and figure kept. */
export function revisionPrompt(question: string, answer: string, flags: IssueScore[], summary: Record<string, unknown>, defs: Record<string, IssueDefinition>): string {
  const lines = flags.map((f) => {
    const d = defs[f.issue]!;
    const where = f.sentence ? `[${f.sentence}] "${f.text}"` : "[the answer as a whole]";
    return `- ${where} — issue ${f.issue} (${d.name}, p ${f.p.toFixed(2)}): ${d.yes} FIX: ${d.fix}`;
  });
  return [
    "You revise a store owner's analytics answer. Revise ONLY the sentences listed below, for the issue named on each. Keep every other sentence word for word, keep every figure exactly as written, add no new figure, and keep every paragraph that starts with 'Window:', 'Convention:', 'Counted as:', 'Definition:', 'Returns:', 'Settling:' or '_Data as of' exactly as it is. Give no cause, timing or amount the executed results do not show. Return JSON {\"answer\": \"<the full revised answer>\"}.",
    `QUESTION: ${question}`,
    `ANSWER:\n${answer}`,
    `REVISE THESE:\n${lines.join("\n")}`,
    `EXECUTED RESULTS (the only facts): ${JSON.stringify(summary).slice(0, 6000)}`,
  ].join("\n\n");
}

const codeParas = (text: string) => text.split(/\n{2,}/).map((p) => p.trim()).filter((p) => CODE_LINE.test(p) || /^_?Data as of/.test(p));

/** A revision is taken only when it keeps the code-built lines and adds no figure that was not there or in the results. */
export function revisionAcceptable(before: string, after: string | undefined, summary: Record<string, unknown>): { ok: true } | { ok: false; why: string } {
  if (!after || !after.trim()) return { ok: false, why: "empty revision" };
  if (after.length > before.length * 1.5 + 200) return { ok: false, why: "revision much longer than the answer" };
  const a = codeParas(before);
  const b = codeParas(after);
  if (a.length !== b.length || a.some((p, i) => p !== b[i])) return { ok: false, why: "code-built lines changed" };
  const known = new Set([...figuresIn(before), ...figuresIn(JSON.stringify(summary))]);
  const added = figuresIn(after).filter((f) => !known.has(f));
  if (added.length) return { ok: false, why: `new figures (${added.slice(0, 3).join(", ")})` };
  return { ok: true };
}

const REVISE_SCHEMA = { type: "object", properties: { answer: { type: "string" } }, required: ["answer"] };

/** The default revision call: the answer's model, low thinking, JSON out. */
async function geminiRevise(prompt: string): Promise<{ text?: string; usage?: LlmUsage }> {
  const model = ASK_ISSUE_CHECK_REVISE_MODEL ?? GEMINI_MODEL;
  const response = await ai.models.generateContent({
    model,
    contents: [{ role: "user", parts: [{ text: prompt }] }],
    config: { responseMimeType: "application/json", responseSchema: REVISE_SCHEMA, thinkingConfig: { thinkingLevel: "LOW" as never }, maxOutputTokens: 8192 },
  });
  const usage = usageFromResponse("issue-revise", model, response);
  let text: string | undefined;
  try {
    text = (JSON.parse(response.text ?? "{}") as { answer?: unknown }).answer as string | undefined;
  } catch {
    text = undefined;
  }
  return { ...(typeof text === "string" ? { text } : {}), ...(usage ? { usage } : {}) };
}

// ── Skips ────────────────────────────────────────────────────────────────────

/** Turns the check never reads: refusals / capability answers, board, alert and edit turns. */
export function turnSkipReason(t: {
  failed?: boolean;
  editTarget?: unknown;
  tilePlan?: unknown;
  destination?: string;
  proposal?: boolean;
  source?: string;
  gathered: Pick<MetricResult, "status">[];
}): string | null {
  if (t.failed) return "failed answer";
  if (t.editTarget || t.tilePlan) return "edit turn";
  if (t.destination === "board" || t.proposal || t.source === "board-tile") return "board turn";
  if (t.destination === "pulse" || /^(?:pulse|digest|alert)/.test(t.source ?? "")) return "alert turn";
  if (!t.gathered.some((r) => r.status === "ok")) return "refusal or capability answer";
  return null;
}

// ── The check ────────────────────────────────────────────────────────────────

export interface IssueCheckFlag {
  issue: string;
  p: number;
  sentence: string | null;
  sentenceP: number;
  text: string;
  /** What the check did with it. */
  applied: "logged" | "dropped" | "revised" | "kept";
  why?: string;
}

export interface IssueCheckRecord {
  version: string;
  mode: IssueCheckMode;
  /** flagged = issues above threshold, answer unchanged (shadow, or nothing safe to drop). */
  outcome: "skipped" | "clean" | "flagged" | "dropped" | "revised" | "revise-rejected" | "failed";
  skipped?: string;
  /** Every issue's probability, for threshold tuning. */
  scores?: Record<string, number>;
  flags: IssueCheckFlag[];
  revision?: { accepted: boolean; why?: string; recheck?: Record<string, number>; skipped?: string };
  ms: number;
  cents: number;
}

export interface IssueCheckInput {
  mode: IssueCheckMode;
  question: string;
  result: AskResult;
  gathered: MetricResult[];
  dataSnapshot?: string | null;
  caps: BrandCapabilities | null | undefined;
  edge: string | null;
  /** The question's LLM spend so far, cents. */
  spentCents: number;
  budgetCents: number;
  /** Request wall time so far and the request's deadline, ms; null outside a request. */
  clock: { elapsedMs: number; budgetMs: number } | null;
  /** A turn the check does not read (turnSkipReason), or null. */
  turnSkip: string | null;
}

export interface IssueCheckDeps {
  ask?: typeof askJev;
  revise?: (prompt: string) => Promise<{ text?: string; usage?: LlmUsage }>;
  defs?: IssueCheckDefinitions;
}

/** Why the check does not run at all, or null. */
export function issueCheckSkip(input: IssueCheckInput, defs: IssueCheckDefinitions = ISSUE_DEFINITIONS, jevReady: () => string | null = jevUnavailableReason): string | null {
  if (input.mode === "off") return "off";
  if (input.turnSkip) return input.turnSkip;
  if (!input.result.answer?.trim()) return "empty answer";
  if (input.spentCents >= input.budgetCents) return `budget (${input.spentCents.toFixed(2)}¢ ≥ ${input.budgetCents}¢)`;
  if (input.clock && input.clock.budgetMs - input.clock.elapsedMs < defs.deadlineMarginMs.check) return "near the deadline";
  return jevReady();
}

/** Why the revision pass does not run, or null. */
function reviseSkip(input: IssueCheckInput, spent: number, defs: IssueCheckDefinitions): string | null {
  if (spent + defs.reviseEstimateCents > input.budgetCents) return `budget (${spent.toFixed(2)}¢ + ~${defs.reviseEstimateCents}¢ > ${input.budgetCents}¢)`;
  if (input.clock && input.clock.budgetMs - input.clock.elapsedMs < defs.deadlineMarginMs.revise) return "near the deadline";
  return null;
}

const centsOf = (rows: LlmUsage[]) => summarizeUsage(rows).estimatedCostCents;

/**
 * Run the check on a finished answer. Never throws. Returns the (possibly
 * changed) result, the record for result.review.issueCheck and the usage rows
 * to add to the ledger. In shadow mode `result` is the input object, untouched.
 */
export async function runIssueCheck(input: IssueCheckInput, deps: IssueCheckDeps = {}): Promise<{ result: AskResult; record: IssueCheckRecord; usage: LlmUsage[] }> {
  const defs = deps.defs ?? ISSUE_DEFINITIONS;
  const ask = deps.ask ?? askJev;
  const t0 = Date.now();
  const usage: LlmUsage[] = [];
  const done = (record: Omit<IssueCheckRecord, "version" | "mode" | "ms" | "cents">, result: AskResult = input.result) => ({
    result,
    usage,
    record: { version: defs.version, mode: input.mode, ...record, ms: Date.now() - t0, cents: centsOf(usage) },
  });
  // An injected client (tests) answers for its own availability.
  const skip = issueCheckSkip(input, defs, deps.ask ? () => null : jevUnavailableReason);
  if (skip) return done({ outcome: "skipped", skipped: skip, flags: [] });

  try {
    const answer = input.result.answer;
    const paras = answerUnits(answer);
    const sentences = numberedSentences(paras);
    const summary = executedSummary(input.result, input.gathered, input.dataSnapshot);
    const state = { question: input.question, answer_sentences: sentences, executed_results: summary, brand_context: brandContext(input.caps, input.edge) };
    const reply = await ask(state, issueCheckQuestions(sentences, defs.issues), "issue-check");
    if (!reply) return done({ outcome: "skipped", skipped: jevUnavailableReason() ?? "jev unavailable", flags: [] });
    if (!reply.answers) {
      usage.push(reply.usage);
      return done({ outcome: "failed", flags: [] });
    }
    const scores = parseIssueScores(reply.answers, sentences, defs.issues);
    const hits = scores.filter(flagged);
    const scoreMap = Object.fromEntries(scores.map((s) => [s.issue, s.p]));
    usage.push({ ...reply.usage, thoughtSummary: JSON.stringify({ v: defs.version, mode: input.mode, flags: hits.map((h) => ({ issue: h.issue, p: h.p, s: h.sentence, sp: h.sentenceP })), scores: scoreMap }).slice(0, 4000) });
    if (!hits.length) return done({ outcome: "clean", scores: scoreMap, flags: [] });

    const toFlag = (h: IssueScore, applied: IssueCheckFlag["applied"], why?: string): IssueCheckFlag => ({
      issue: h.issue,
      p: h.p,
      sentence: h.sentence,
      sentenceP: h.sentenceP,
      text: h.text,
      applied,
      ...(why ? { why } : {}),
    });
    if (input.mode === "shadow") return done({ outcome: "flagged", scores: scoreMap, flags: hits.map((h) => toFlag(h, "logged")) });

    // drop (and revise): every safe drop first.
    const removed = new Set<string>();
    const flags: IssueCheckFlag[] = [];
    const toRevise: IssueScore[] = [];
    for (const h of hits) {
      if (h.action === "log") {
        flags.push(toFlag(h, "logged"));
        continue;
      }
      if (h.sentence && removed.has(h.sentence)) {
        flags.push(toFlag(h, "dropped", "same sentence"));
        continue;
      }
      const safety = dropSafety(h, paras, input.result, defs.pointerMin);
      if (safety.safe) {
        removed.add(h.sentence!);
        flags.push(toFlag(h, "dropped"));
      } else {
        toRevise.push(h);
        flags.push(toFlag(h, "kept", safety.why));
      }
    }
    const result: AskResult = { ...input.result };
    if (removed.size) {
      // an advice issue's sentence, or any sentence that told the owner to act
      const ADVICE = new Set(["advice_missing_data", "invented_specifics", "generic_next_step"]);
      const droppedAction =
        hits.some((h) => ADVICE.has(h.issue) && h.sentence && removed.has(h.sentence)) ||
        paras.flat().some((u) => u.id && removed.has(u.id) && isActionSentence(u.text));
      result.answer = withoutUnits(answer, paras, removed);
      if (droppedAction && !hasActionSentence(result.answer)) {
        const close = groundedClose(result, input.caps);
        if (close && !paras.flat().some((u) => u.id && removed.has(u.id) && u.text === close)) result.answer = withClose(result.answer, close);
      }
    }
    if (input.mode !== "revise" || !toRevise.length) {
      return done({ outcome: removed.size ? "dropped" : "flagged", scores: scoreMap, flags }, removed.size ? result : input.result);
    }

    // revise: ONE pass for what a drop could not fix, then ONE re-check.
    const why = reviseSkip(input, input.spentCents + centsOf(usage), defs);
    if (why) return done({ outcome: removed.size ? "dropped" : "flagged", scores: scoreMap, flags, revision: { accepted: false, skipped: why } }, removed.size ? result : input.result);
    const stillThere = toRevise.filter((h) => !h.sentence || !removed.has(h.sentence));
    const revised = await (deps.revise ?? geminiRevise)(revisionPrompt(input.question, result.answer, stillThere, summary, defs.issues));
    if (revised.usage) usage.push(revised.usage);
    const acceptable = revisionAcceptable(result.answer, revised.text, summary);
    if (!acceptable.ok) {
      return done({ outcome: "revise-rejected", scores: scoreMap, flags, revision: { accepted: false, why: acceptable.why } }, removed.size ? result : input.result);
    }
    const rParas = answerUnits(revised.text!);
    const rSentences = numberedSentences(rParas);
    const recheckDefs = Object.fromEntries(stillThere.map((h) => [h.issue, defs.issues[h.issue]!]));
    const again = await ask({ ...state, answer_sentences: rSentences }, issueCheckQuestions(rSentences, recheckDefs), "issue-recheck");
    if (again) usage.push(again.usage);
    if (!again?.answers) {
      return done({ outcome: "revise-rejected", scores: scoreMap, flags, revision: { accepted: false, why: "re-check unavailable" } }, removed.size ? result : input.result);
    }
    const rescored = parseIssueScores(again.answers, rSentences, recheckDefs);
    const recheck = Object.fromEntries(rescored.map((s) => [s.issue, s.p]));
    const left = rescored.filter(flagged);
    if (left.length || rescored.length < stillThere.length) {
      return done(
        { outcome: "revise-rejected", scores: scoreMap, flags, revision: { accepted: false, why: left.length ? `still flagged: ${left.map((l) => l.issue).join(", ")}` : "re-check incomplete", recheck } },
        removed.size ? result : input.result,
      );
    }
    for (const f of flags) if (f.applied === "kept" && stillThere.some((h) => h.issue === f.issue)) f.applied = "revised";
    return done({ outcome: "revised", scores: scoreMap, flags, revision: { accepted: true, recheck } }, { ...result, answer: revised.text! });
  } catch (err) {
    logger.warn({ err, question: input.question }, "issue-check: failed — the answer ships as finalize built it");
    return done({ outcome: "failed", flags: [] });
  }
}
