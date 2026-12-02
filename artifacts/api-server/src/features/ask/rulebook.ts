/**
 * The Ask rulebook check and router (ASK_RULEBOOK, rulebook-config.ts;
 * founder design, 5-Oct-2026). The next stage after issue-check.ts: every
 * rule the code used to enforce by patching text is one prompt-level rule in
 * ask-rulebook.v1.json, given to the answer model as instructions AND to
 * TypeSafe Jev as a checklist. Numbers, rows and windows stay in code
 * (derived-figures, window-line, answer-table, peak-window, breakdown
 * fallback, comparison side, reading lines, settling line, the GoKwik returns
 * line and the figure validator); code-built lines are locked.
 *
 * After finalize, ONE Jev request (split into rule batches only when Jev's
 * 64k input limit needs it) reads:
 *   question        the user's question
 *   plan            a compact plan: intent, reading, the planned calls
 *   tool_calls      the executed calls, each with its window, its value or
 *                   its first rows, and its id [dN]
 *   executed_results the table / chart / supporting summary the answer was written from
 *   answer_sentences the answer as S1…Sn (code-built lines and tables are one unit each)
 *   locked_lines    the ids of the code-built units — never revised
 *   brand_context   the latest data day, the data the brand has and lacks (capabilities.json)
 * and answers, per rule, P(broken) and which sentence (or the table) breaks it.
 *
 * The router (fix 4, 6-Oct-2026 — bounded: one replan, at most two revisions):
 *   - planner-route rules flagged (answer+planner): ONE targeted replan,
 *     "missing: X", plus code-built required companion calls
 *     (requiredCompanions). graph.ts executes only the calls that did not run,
 *     re-composes the answer with them, and this check runs once more (phase
 *     "after-replan"): the replanned answer ships when the rules it targeted
 *     no longer fire; else the pre-replan answer. Answer-route flags left on
 *     whichever ships go to the revision rounds below.
 *   - answer-route rules flagged (answer, answer+planner): a WHOLE-ANSWER
 *     revision (every unit, every flag with its evidence, the executed facts
 *     with the investigation digest) returning edits by unit id. Code screens
 *     each edit (figures, locked lines); Jev's re-check judges meaning; each
 *     edit is kept or undone on its own (judgeEdits) — never "fewer rules
 *     overall". A flag on a code-built line rebuilds the line from the rows
 *     (RulebookDeps.rebuildCodeLine), and drops it if it still fails. One
 *     retry round when answer-route flags remain. Then the safe drops
 *     (issue-check.ts dropSafety) for drop-class rules still flagged.
 *   - Corrections spend from ASK_CORRECTION_BUDGET_CENTS (default 3¢), not
 *     the question's budget.
 *   - shadow: every rule's probability, route and what the router WOULD do
 *     is recorded (result.review.rulebook, the "rulebook-check" ledger row);
 *     the answer is unchanged.
 * Skips (the answer ships as finalize built it): refusal / board / alert /
 * edit turns, near the request deadline, Jev's breaker open or no
 * TYPESAFE_API_KEY. The Jev check itself (~0.05¢) is exempt from every
 * budget (round 6: r1 at 18.97¢ skipped it); a revision or replan counts
 * against ASK_CORRECTION_BUDGET_CENTS, each with its own estimate and
 * deadline margin. "Near the deadline" reads the time left of the
 * request's IDLENESS budget (ASK_REQUEST_DEADLINE_MS: no node has finished
 * for that long), not the total elapsed time — round 6 skipped every Flex
 * answer over ~175 s. The check runs only when the rest of that budget covers
 * its own worst case (the Jev timeout), so it never takes an answer past the
 * point where the client gives up.
 */
import { ai } from "@workspace/integrations-gemini-ai";
import type { BrandCapabilities } from "@workspace/board-grammar";
import { logger } from "../../lib/logger.js";
import { GEMINI_MODEL } from "./config.js";
import { askJev, JEV_RULEBOOK_TIMEOUT_MS, jevUnavailableReason, type JevAnswer, type JevQuestion } from "./jev-client.js";
import { summarizeUsage, usageFromResponse, type LlmUsage } from "./llm-usage.js";
import { groundedClose, hasActionSentence, isActionSentence, withClose } from "./capability-honesty.js";
import {
  answerUnits,
  brandContext,
  dropSafety,
  executedSummary,
  codeLinePrefix,
  figuresIn,
  numberedSentences,
  withoutUnits,
  type AnswerUnit,
  type IssueScore,
} from "./issue-check.js";
import { ASK_RULEBOOK_REVISE_MODEL, MAX_REVISION_ROUNDS, RULEBOOK, correctionBudgetCents, rulesFor, type Rule, type RuleRoute, type Rulebook, type RulebookMode } from "./rulebook-config.js";
import type { AskResult } from "./ask-service.js";
import type { MetricResult } from "./metric-tool.js";
import type { Contributor, Investigation, LeverReading } from "./rca-engine.js";
import type { EventReading } from "./rca-events.js";
import { COLUMN_VALUES } from "./semantic-layer/column-values.generated.js";
import { SEMANTIC_LAYER } from "./semantic-layer/schema.js";

// ── What Jev reads ───────────────────────────────────────────────────────────

/** The plan, compactly: intent, the reading and the planned calls. */
export interface PlanLike {
  intent?: string;
  metricCalls?: MetricResult["call"][];
  reading?: unknown;
  contract?: string[];
}

const clip = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);
const cell = (v: unknown) => (typeof v === "number" && !Number.isInteger(v) ? Math.round(v * 100) / 100 : typeof v === "string" ? clip(v, 80) : v);

function callShape(c: MetricResult["call"]): Record<string, unknown> {
  const o = c as unknown as Record<string, unknown>;
  const out: Record<string, unknown> = { table: o.table };
  for (const k of ["metric", "dimension", "dateRange", "filters", "having", "topK", "limit", "sort"]) {
    if (o[k] !== undefined && o[k] !== null && !(Array.isArray(o[k]) && !(o[k] as unknown[]).length)) out[k] = o[k];
  }
  if (!out.metric && o.spec) out.metric = "custom formula";
  return out;
}

export function compactPlan(plan: PlanLike | undefined | null): Record<string, unknown> {
  if (!plan) return { note: "no plan (the agent loop or a reused answer)" };
  const out: Record<string, unknown> = { intent: plan.intent ?? "answer" };
  if (plan.reading && typeof plan.reading === "object") {
    const r = plan.reading as Record<string, unknown>;
    out.reading = Object.fromEntries(
      ["measure", "grain", "entity", "window", "comparison", "driver", "base", "order", "conventions"]
        .filter((k) => r[k] !== undefined && r[k] !== null && r[k] !== "")
        .map((k) => [k, typeof r[k] === "string" ? clip(r[k] as string, 160) : r[k]]),
    );
  }
  const calls = plan.metricCalls ?? [];
  out.calls = calls.slice(0, 8).map(callShape);
  if (calls.length > 8) out.more_calls = calls.length - 8;
  if (plan.contract?.length) out.must_cover = plan.contract.slice(0, 8).map((c) => clip(c, 120));
  return out;
}

/** The executed calls, compactly: [dN], label, window, status, value or first rows. */
export function compactToolCalls(gathered: MetricResult[], rowsPerCall = 6, maxCalls = 10): Record<string, unknown>[] {
  return gathered.slice(0, maxCalls).map((r, i) => {
    const o: Record<string, unknown> = { id: `d${i}`, metric: clip(r.label, 160) };
    if (r.window?.start) o.window = `${r.window.start} → ${r.window.end ?? r.window.start}`;
    if (r.compareWindow?.start) o.compare_window = `${r.compareWindow.start} → ${r.compareWindow.end ?? r.compareWindow.start}`;
    if (r.status !== "ok") {
      o.status = r.status;
      if (r.reason) o.reason = clip(String(r.reason), 140);
      return o;
    }
    if (Array.isArray(r.series)) {
      o.row_count = r.series.length;
      o.rows = r.series.slice(0, rowsPerCall).map((row) => Object.fromEntries(Object.entries(row).slice(0, 8).map(([k, v]) => [k, cell(v)])));
    } else o.value = cell(r.value ?? null);
    if (typeof r.change === "number") o.change = cell(r.change);
    if (typeof r.changePct === "number") o.change_pct = cell(r.changePct);
    if (r.comparedTo) o.compared_to = clip(r.comparedTo, 100);
    return o;
  });
}

/** The ids of the locked (code-built) units. */
export function lockedIds(paras: AnswerUnit[][]): string[] {
  return paras.flat().filter((u) => u.id && u.locked).map((u) => u.id!);
}

// ── The investigation, compactly, and the checks code can make on it ────────

type InvestigationLike = Pick<Investigation, "window" | "totalDelta" | "dimensionsScanned"> &
  Partial<Pick<Investigation, "hypotheses" | "outcome" | "changePoint" | "dimensionProfile" | "gate" | "levers" | "anomalyCheck" | "events" | "rcaReason">> & {
    secondaries?: InvestigationLike[];
  };

/** An RCA investigation for Jev: the window, the total, each scanned dimension's top contributors and note, the top hypotheses, and the RCA evidence the six RCA rules read (level change, dimension profile, one level down, size / timing tags, the gate's verdict and regime). */
export function compactInvestigation(inv: InvestigationLike | null | undefined): Record<string, unknown> | undefined {
  if (!inv) return undefined;
  const regime = inv.gate?.evidence?.regime;
  const skipped = (inv.dimensionProfile ?? []).filter((e) => e.skipped);
  return {
    window: inv.window,
    total: inv.totalDelta,
    ...(inv.outcome ? { outcome: inv.outcome } : {}),
    ...(inv.gate?.triage?.verdict ? { gate_verdict: inv.gate.triage.verdict } : {}),
    ...(regime ? { regime: { level_changed: regime.start, level_before: cell(regime.levelBefore), level_after: cell(regime.levelAfter), days_since: regime.days, too_recent: !regime.applied } } : {}),
    ...(inv.changePoint
      ? { change_point: { start: inv.changePoint.start, end: inv.changePoint.end, level_before: cell(inv.changePoint.levelBefore), level_after: cell(inv.changePoint.levelAfter), position: inv.changePoint.position } }
      : {}),
    ...(skipped.length ? { dimension_profile: skipped.slice(0, 8).map((e) => ({ dimension: e.dimension, not_scanned: clip(e.skipped!, 120), ...(e.topValue ? { top_value: e.topValue } : {}) })) } : {}),
    dimensions: (inv.dimensionsScanned ?? []).slice(0, 12).map((d) => ({
      dimension: d.dimension,
      ...(d.note ? { note: clip(d.note, 160) } : {}),
      ...(d.inside ? { one_level_down_inside: { dimension: d.inside.dimension, key: d.inside.key, prior: d.inside.prior, current: d.inside.current } } : {}),
      top: (d.topContributors ?? []).slice(0, 3).map((c) => {
        const x = c as unknown as Record<string, unknown>;
        return {
          key: x.key,
          current: x.current,
          prior: x.prior,
          delta: x.delta,
          share_of_change: cell(x.shareOfDelta),
          ...(typeof x.support === "number" ? { share_of_total: cell(x.support) } : {}),
          ...(typeof x.ownRatio === "number" && typeof x.restRatio === "number" ? { moved: `${x.ownRatio}x vs ${x.restRatio}x for the rest` } : {}),
        };
      }),
    })),
    hypotheses: (inv.hypotheses ?? []).slice(0, 3).map((h) => ({
      statement: clip(h.statement, 200),
      verdict: h.verification?.verdict ?? "untested",
      ...(h.sizeOnly ? { tag: "its size, not its behaviour — not a cause" } : h.timing ? { tag: "timing only — not a cause" } : {}),
    })),
    ...(inv.events?.length
      ? {
          event_effects: inv.events.slice(0, 6).map((e) => ({
            name: e.name,
            verdict: e.verdict,
            ...(typeof e.relativeEffectPct === "number" ? { relative_effect_pct: e.relativeEffectPct } : {}),
            ...(typeof e.bandPct === "number" ? { band_pct: e.bandPct } : {}),
            ...(e.confidence ? { confidence: e.confidence } : {}),
            ...(e.reason ? { reason: clip(e.reason, 120) } : {}),
          })),
        }
      : {}),
    ...(inv.levers?.length
      ? {
          levers: inv.levers.slice(0, 4).map((l) => ({
            member: `${l.member.dimension}="${l.member.key}"`,
            reading: l.reading,
            volume: l.volume,
            price: l.price ?? "not on record",
            demand: l.demand ? { by: l.demand.by, all_stopped: l.demand.allStopped, fell_most: l.demand.fellMost ?? null, rows: l.demand.rows.slice(0, 6) } : "not on record",
            stock: l.stock === undefined ? "not on record" : l.stock,
            sessions: l.sessions ?? "not on record",
          })),
        }
      : {}),
  };
}

export interface CodeFinding {
  rule: string;
  /** The answer sentence that breaks it. */
  sentence: string | null;
  evidence: string;
  /**
   * The finding judges MEANING through a word list (a causal connective, a
   * hedge, "new product" wording) rather than a number, a table or a
   * code-built line. Founder principle (6-Oct-2026) and the Jev-vs-code eval
   * (d2c `Claude outputs/jev-vs-code/readout.md`): Jev decides these rules;
   * the finding is a hint in the record, it does not force the rule to fire.
   */
  semantic?: boolean;
}

/**
 * Rules whose code findings are word-list judgements of meaning (jev-vs-code
 * per-check.csv rows 16-18, 21-24, 26-27): Jev's score decides them. The
 * numeric and structural findings (event % / ₹ comparisons, level change,
 * one level down, lever figures, table names) still force their rule.
 */
export const SEMANTIC_CODE_RULES = new Set([
  "occasion_cause_unmeasured",
  "event_no_causal_claim",
  "lever_reading_agrees",
  "lever_advice_follows_reading",
  "lever_not_on_record",
  "size_or_timing_not_cause",
  "non_discriminating_split",
]);

const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
/** The text names this value as a whole word or phrase ("Bottle" is not in "Bottles-and-more"; "True" is not in "construed"). */
const mentions = (text: string, key: string) =>
  key.length >= 3 && new RegExp(`(?<![\\p{L}\\p{N}])${escapeRe(key)}(?:e?s)?(?![\\p{L}\\p{N}])`, "iu").test(text); // a plural ("Jigsaw Puzzles") is the same name

/** The sentence places the change IN a value (driven by, came through, concentrated in): a driver claim, not a share stated as a fact. */
const DRIVER_CLAIM =
  /\b(?:driven|drove|drive[sn]?|driving|driver|concentrated|concentrat\w+|almost entirely|entirely|mostly|largely|mainly|primarily|chiefly|came (?:from|through)|through|via|led by|accounted for|accounts? for|accounting for|due to|because|caused|behind|explain\w*|attributable)\b/i;
/** The sentence names a value as the CAUSE (the size / timing rule: "concentrated in" a large value is still where, not why). */
const CAUSE_CLAIM =
  /\b(?:driven|drove|drive[sn]?|driving|driver|led by|due to|because|caused|causing|cause|behind|explain\w*|attributable|attributed|thanks to|owing to|as a result of|fuell?ed by|hurt by|dragged (?:down )?by|stem\w* from|triggered)\b/i;

const MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];

/** The text gives this ISO date: "2026-07-09", "9 Jul", "July 9", "9th July". */
function mentionsDate(text: string, iso: string): boolean {
  if (text.includes(iso)) return true;
  const m = /^\d{4}-(\d{2})-(\d{2})$/.exec(iso);
  if (!m) return false;
  const day = String(Number(m[2]));
  const mon = MONTHS[Number(m[1]) - 1]!;
  const t = text.toLowerCase();
  return new RegExp(`\\b${day}(?:st|nd|rd|th)?\\s+(?:and\\s+\\d{1,2}(?:st|nd|rd|th)?\\s+|to\\s+\\d{1,2}(?:st|nd|rd|th)?\\s+|[–-]\\s*\\d{1,2}\\s+)?${mon}`).test(t) ||
    new RegExp(`\\b${mon}[a-z]*\\.?\\s+${day}(?!\\d)`).test(t);
}

/** Every number the text shows, at its own scale ("₹7.7K" → 7700, "46,298" → 46298). */
function numbersIn(text: string): number[] {
  const out: number[] = [];
  for (const m of text.matchAll(/(\d[\d,]*(?:\.\d+)?)\s*(Cr|L|K|k)?(?![\d])/g)) {
    const n = Number(m[1]!.replace(/,/g, ""));
    const u = m[2] ? ({ Cr: 1e7, L: 1e5, K: 1e3, k: 1e3 } as Record<string, number>)[m[2]]! : 1;
    if (Number.isFinite(n)) out.push(n * u);
  }
  return out;
}

/** A daily level as the answer may round it: within 5% (or 1 unit). */
const showsLevel = (text: string, level: number) => numbersIn(text).some((n) => Math.abs(n - level) <= Math.max(1, Math.abs(level) * 0.05));

/**
 * Checks the executed rows and the investigation's fields settle without Jev
 * (RCA kn-01 / kn-02, 5-Oct-2026); Jev's score stays the backstop:
 *   non_discriminating_split — a value that cannot discriminate, named as
 *     where the change came from (DRIVER_CLAIM) in an unlocked sentence: a
 *     split value holding at least 90% of the total whose share of the change
 *     is within 10 points of that share; the top value of a scan the engine
 *     notes "no discriminating power"; the top value of a dimension the
 *     dimension profile did not scan. Its share stated as a fact is fine;
 *   driver_one_level_down — a scan opened one level down (DimensionScan.inside,
 *     or a "<finer> inside <dimension>=<value>" scan whose top item carries at
 *     least half the change), with the answer naming the parent value but not
 *     the member that carried its move;
 *   level_change_first — a located change point (Investigation.changePoint)
 *     whose date and before / after daily levels are not in the first sentence;
 *   size_or_timing_not_cause — a hypothesis tagged sizeOnly or timing whose
 *     key an unlocked sentence names as a cause (CAUSE_CLAIM), unless the same
 *     key is also a cause-eligible hypothesis.
 */
export function codeFindings(inv: InvestigationLike | null | undefined, paras: AnswerUnit[][]): CodeFinding[] {
  // an occasion given as the cause needs no investigation to be checked: without one, nothing measured it
  const occasion = [...occasionFindings(inv, paras), ...eventFindings(inv, paras)];
  if (!inv?.dimensionsScanned?.length && !inv?.changePoint && !inv?.hypotheses?.length && !inv?.dimensionProfile?.length && !inv?.levers?.length) return occasion;
  const units = paras.flat().filter((u) => u.id && !u.locked);
  const prose = units.map((u) => u.text).join(" ");
  const out: CodeFinding[] = [];
  const nonDiscriminating = (key: string, evidence: string) => {
    const u = units.find((v) => mentions(v.text, key) && DRIVER_CLAIM.test(v.text));
    if (u && !out.some((f) => f.rule === "non_discriminating_split" && f.sentence === u.id)) out.push({ rule: "non_discriminating_split", sentence: u.id, evidence });
  };
  // the primary investigation and those of the other metrics a compound question named
  const all: InvestigationLike[] = [inv, ...(inv.secondaries ?? [])];
  for (const d of all.flatMap((x) => x.dimensionsScanned ?? [])) {
    for (const c of d.topContributors ?? []) {
      const x = c as unknown as { key: string; support?: number; shareOfDelta?: number | null };
      if (typeof x.support !== "number" || typeof x.shareOfDelta !== "number") continue;
      if (x.support < 0.9 || Math.abs(x.shareOfDelta - x.support) > 0.1) continue;
      nonDiscriminating(String(x.key), `${d.dimension}="${x.key}" holds ${Math.round(x.support * 100)}% of the total and ${Math.round(x.shareOfDelta * 100)}% of the change`);
    }
    const top0 = d.topContributors?.[0];
    if (d.note && /no discriminating power/i.test(d.note) && top0) nonDiscriminating(String(top0.key), `${d.dimension}: ${d.note}`);

    // one level down: the engine's own "inside" record first, else the dimension's name
    const named = /^(.+?) inside (\w+)="([^"]+)"/.exec(d.dimension);
    const parent = d.inside?.key ?? named?.[3];
    const parentDelta = d.inside ? d.inside.current - d.inside.prior : null;
    const carried = d.inside
      ? (d.topContributors ?? []).find((c) => parentDelta !== null && c.delta * parentDelta > 0)
      : (d.topContributors?.[0] as Contributor | undefined);
    const enough = d.inside ? true : typeof carried?.shareOfDelta === "number" && carried.shareOfDelta >= 0.5;
    if (parent && carried && enough && mentions(prose, parent) && !mentions(prose, String(carried.key))) {
      const u = units.find((v) => mentions(v.text, parent)) ?? null;
      const share = typeof carried.shareOfDelta === "number" ? ` (${Math.round(Math.abs(carried.shareOfDelta) * 100)}% of its change)` : "";
      out.push({ rule: "driver_one_level_down", sentence: u?.id ?? null, evidence: `inside ${d.inside?.dimension ?? named?.[2]}="${parent}", ${carried.key} went ${carried.prior} → ${carried.current}${share}` });
    }
  }
  for (const e of all.flatMap((x) => x.dimensionProfile ?? [])) {
    // a yes / no flag's value ("True") is not a name the answer can use
    if (e.skipped && e.topValue && !/^(?:true|false)$/i.test(e.topValue)) nonDiscriminating(e.topValue, `${e.dimension} was not scanned — ${e.skipped}`);
  }

  const cp = inv.changePoint;
  if (cp && units.length) {
    const first = units[0]!;
    const dated = mentionsDate(first.text, cp.start) || mentionsDate(first.text, cp.end);
    const levels = showsLevel(first.text, cp.levelBefore) && showsLevel(first.text, cp.levelAfter);
    if (!dated || !levels) {
      const when = cp.start === cp.end ? cp.start : `${cp.start} to ${cp.end}`;
      out.push({ rule: "level_change_first", sentence: first.id, evidence: `LEVEL CHANGE ${when}: about ${Math.round(cp.levelBefore)} → ${Math.round(cp.levelAfter)} a day; the first sentence gives ${[dated ? null : "no date", levels ? null : "not both daily levels"].filter(Boolean).join(" and ")}` });
    }
  }

  const hyps = all.flatMap((x) => x.hypotheses ?? []);
  const eligible = new Set(hyps.filter((h) => !h.sizeOnly && !h.timing && h.verification?.verdict === "supported").map((h) => h.contributorKey.toLowerCase()));
  for (const h of hyps) {
    if (!h.sizeOnly && !h.timing) continue;
    const key = h.contributorKey;
    if (eligible.has(key.toLowerCase())) continue;
    const u = units.find((v) => mentions(v.text, key) && CAUSE_CLAIM.test(v.text));
    if (u && !out.some((f) => f.rule === "size_or_timing_not_cause" && f.sentence === u.id)) {
      out.push({ rule: "size_or_timing_not_cause", sentence: u.id, evidence: `${h.dimension}="${key}" is ${h.sizeOnly ? "its size, not its behaviour (moved with the rest)" : "timing only"} — not cause-eligible` });
    }
  }
  for (const x of all) out.push(...leverFindings(x.levers, units));
  return [...out, ...occasion];
}

// ── An occasion given as the cause (occasion_cause_unmeasured) ───────────────

/** The occasion calendar's names: dim_occasion (names and codes, as words), dim_date's codes, and the gate's declared calendar labels. */
function occasionNames(inv: InvestigationLike | null | undefined): string[] {
  const words = (v: string) => v.replace(/_/g, " ").trim();
  const names = new Set<string>();
  for (const col of ["dim_occasion.occasion_name", "dim_occasion.occasion_code", "dim_date.occasion_code"]) for (const v of COLUMN_VALUES[col] ?? []) names.add(words(v));
  const cal = inv?.gate?.evidence?.calendar;
  for (const d of [...(cal?.window ?? []), ...(cal?.comparison ?? [])]) if (d.label) names.add(words(d.label));
  // a name split on "/" ("Maha Navami / Ayudha Puja") is two names
  // a bare code word that is also an everyday word ("independence") is not a name the check can trust
  return [...names].flatMap((n) => n.split(/\s*\/\s*/)).filter((n) => n.length >= 4 && !/^independence$/i.test(n));
}

/** Wording that makes the occasion the reason: the causal markers, plus "following / after / post-<occasion> normalisation". */
const OCCASION_CAUSE = new RegExp(`${CAUSE_CLAIM.source}|\\b(?:following|in the wake of|after|post-|normali[sz]\\w*|hangover|on the back of|amid|reflect\\w*)`, "i");

/**
 * The investigation measured an occasion's effect in this brand's data: the
 * festival-aware baseline shift (anomalyCheck.festivalBaselineShiftPct), or
 * a supported, cause-eligible hypothesis / steered step on an occasion
 * dimension. Then naming the occasion as a reason is grounded.
 */
function occasionMeasured(inv: InvestigationLike | null | undefined): boolean {
  if (!inv) return false;
  const all: InvestigationLike[] = [inv, ...(inv.secondaries ?? [])];
  return all.some(
    (x) =>
      typeof x.anomalyCheck?.festivalBaselineShiftPct === "number" ||
      typeof x.gate?.anomalyCheck?.festivalBaselineShiftPct === "number" ||
      (x.hypotheses ?? []).some((h) => /occasion|festival/i.test(h.dimension) && !h.timing && !h.sizeOnly && h.verification?.verdict === "supported"),
  );
}

/** occasion_cause_unmeasured: a sentence pairing a calendar occasion with causal wording, when nothing measured an occasion's effect. Any gate verdict. */
export function occasionFindings(inv: InvestigationLike | null | undefined, paras: AnswerUnit[][]): CodeFinding[] {
  if (occasionMeasured(inv)) return [];
  const names = occasionNames(inv);
  const events = eventsOf(inv);
  const out: CodeFinding[] = [];
  for (const u of paras.flat().filter((x) => x.id && !x.locked)) {
    // an event the investigation measured: a lift / drop grounds the reason; no effect / cannot tell is eventFindings' to flag
    if (events.some((e) => namesEvent(u.text, e))) continue;
    const name = names.find((n) => mentions(u.text, n));
    if (!name || !OCCASION_CAUSE.test(u.text)) continue;
    out.push({ rule: "occasion_cause_unmeasured", sentence: u.id, evidence: `"${name}" is given as a reason; no occasion effect was measured in this brand's data` });
  }
  return out;
}

// ── EVENT EFFECTS (ASK_RCA_EVENTS, RCA session; the field may be absent) ─────

/** Every event reading of the investigation and its secondaries. */
function eventsOf(inv: InvestigationLike | null | undefined): EventReading[] {
  if (!inv) return [];
  return [inv, ...(inv.secondaries ?? [])].flatMap((x) => x.events ?? []);
}

/**
 * The text names this event: its name, its name without a trailing year or
 * "from <date>" ("Deepavali 2025" → "Deepavali", "GoKwik checkout from 5 Aug"
 * → "GoKwik checkout"), or its first word when that is a proper name of
 * five letters or more ("GoKwik").
 */
function namesEvent(text: string, e: EventReading): boolean {
  const base = e.name.replace(/\s*\((?:[^)]*)\)\s*$/, "").replace(/\s+(?:from|since|on|in)\s+.*$/i, "").replace(/\s+(?:19|20)\d\d$/, "").trim();
  const first = base.split(/\s+/)[0] ?? "";
  return mentions(text, e.name) || mentions(text, base) || (first.length >= 5 && /^[A-Z]/.test(first) && first !== base && mentions(text, first));
}

const UNMEASURED: EventReading["verdict"][] = ["no-measurable-effect", "cannot-tell"];

/** Causal wording an event reading never supports: one series, no control group. */
const EVENT_CAUSAL = /\b(?:caused|caus(?:es|ing)|drove|drives|driven by|driving|led to|leads? to|resulted in|results? in|because of|due to|thanks to|responsible for)\b/i;
/** The answer presents a move as a lift / gain. */
const LIFT_WORDING = /\b(?:lift(?:ed|s)?|uplift|boost(?:ed|s)?|increas(?:e|ed|es)|rose|grew|added|raised|jump(?:ed)?|surg(?:e|ed)|spik(?:e|ed)|gain(?:ed)?)\b/i;
/** …unless the same sentence says it was inside the band. */
const INSIDE_BAND = /\bno measurable effect\b|\binside\b|\bwithin\b|\bnormal variation\b|\bnot (?:a |any )?(?:measurable )?(?:lift|effect)\b|\bdid ?n[o']t\b|\bno (?:lift|effect)\b/i;
const INDICATIVE = /\b(?:indicative|tentative|directional|small (?:base|numbers|volume)|few (?:orders|sales)|low volume|rough|treat (?:it|this) with care)\b/i;

/** How the answer says each verdict in words. */
const VERDICT_WORDING: Record<EventReading["verdict"], RegExp> = {
  "no-measurable-effect": /\bno measurable (?:effect|change|lift|difference)\b|\bwithin (?:the |its |a )?normal (?:variation|range)\b|\binside (?:the |its |a )?(?:±\s?[\d.]+%\s)?(?:normal )?(?:band|variation|range)\b/i,
  "cannot-tell": /\bcan(?:not|'t|not yet) (?:tell|say|be measured)\b|\btoo (?:small|noisy|few|thin)\b|\bnot enough\b/i,
  lift: /\babove (?:what|expected|expectation)\b|\bhigher than (?:expected|predicted)\b/i,
  drop: /\bbelow (?:what|expected|expectation)\b|\blower than (?:expected|predicted)\b/i,
};

/** The sentence states the event's measured effect (its relativeEffectPct, or the range total's), within display rounding. */
function statesEffect(text: string, e: EventReading): boolean {
  const effects = [e.relativeEffectPct, e.rangeEffect?.relativeEffectPct].filter((n): n is number => typeof n === "number");
  return percentsIn(text).some((p) => effects.some((a) => Math.abs(Math.abs(a) - p.v) <= p.slack));
}

/** Percentages stated in a sentence, unsigned, with their display slack. */
function percentsIn(text: string): { v: number; slack: number; token: string }[] {
  return [...text.matchAll(/[+−-]?\s?(\d+(?:\.(\d+))?)\s?%/g)].map((m) => ({
    v: Number(m[1]),
    slack: 0.5 * Math.pow(10, -(m[2]?.length ?? 0)) + 1e-9,
    token: m[0].trim(),
  }));
}

/** Rupee amounts a sentence states, at their own scale, with the display slack ("₹5.58L" → 558000 ± 500). */
function rupeesIn(text: string): { v: number; slack: number; token: string }[] {
  const scale: Record<string, number> = { Cr: 1e7, crore: 1e7, L: 1e5, lakh: 1e5, K: 1e3, k: 1e3 };
  return [...text.matchAll(/[−-]?\s?₹\s?(\d[\d,]*(?:\.(\d+))?)\s?(Cr|crore|L|lakh|K|k)?(?![A-Za-z])/g)].map((m) => {
    const unit = m[3] ? scale[m[3]]! : 1;
    return { v: Number(m[1]!.replace(/,/g, "")) * unit, slack: 0.5 * Math.pow(10, -(m[2]?.length ?? 0)) * unit + 1e-9, token: m[0].trim() };
  });
}

/**
 * The amounts an event reading holds (fix 4, ev-05): actual, expected and the
 * effect, for the counted days, the whole range and the days after the peak,
 * and the reference level a day. A rupee amount stated in a sentence about the
 * event must be one of these (within display rounding, or 0.5%) — a figure
 * against another baseline (the planner's weekday baseline) is not the event's.
 */
function eventAmounts(e: EventReading): number[] {
  return [e.actual, e.expected, e.absoluteEffect, e.rangeEffect?.actual, e.rangeEffect?.expected, e.rangeEffect?.absoluteEffect, e.postEffect?.actual, e.postEffect?.expected, e.postEffect?.absoluteEffect, e.referencePerDay].filter(
    (n): n is number => typeof n === "number" && Number.isFinite(n),
  );
}

/**
 * The event-effect rules, from Investigation.events (Jev stays the backstop):
 *   occasion_cause_unmeasured — an event read no-measurable-effect or
 *     cannot-tell, named with causal wording (see occasionFindings);
 *   event_effect_figure — a percentage stated with the event that is not its
 *     relativeEffectPct (or its band, range or after-peak figure), within
 *     display rounding; a rupee amount stated with the event that is not one
 *     of the reading's amounts (eventAmounts; ev-05: "a baseline variance of
 *     ₹2.91L" against the planner's weekday baseline, when the reading was
 *     −₹12.9K); or an effect inside its band presented as a lift;
 *   event_no_causal_claim — "caused / drove / led to" wording about any event;
 *     an indicative reading cited without saying so.
 */
export function eventFindings(inv: InvestigationLike | null | undefined, paras: AnswerUnit[][]): CodeFinding[] {
  const events = eventsOf(inv);
  if (!events.length) return [];
  const units = paras.flat().filter((u) => u.id && !u.locked);
  const out: CodeFinding[] = [];
  const push = (rule: string, sentence: string | null, evidence: string) => {
    if (!out.some((f) => f.rule === rule && f.sentence === sentence && !f.semantic)) out.push({ rule, sentence, evidence });
  };
  const verdictWords = (e: EventReading) =>
    `${e.verdict}${typeof e.relativeEffectPct === "number" ? ` (${e.relativeEffectPct > 0 ? "+" : ""}${e.relativeEffectPct}%${typeof e.bandPct === "number" ? `, band ±${e.bandPct}%` : ""})` : ""}`;
  // event_reading_first: an event question leads with the reading, not a planner before / after
  const asked = events.filter((e) => e.asked);
  const lead = asked.length ? asked : inv?.rcaReason === "event" ? events.slice(0, 1) : [];
  const first = units[0];
  if (first && lead.length && !lead.some((e) => namesEvent(first.text, e) && (VERDICT_WORDING[e.verdict].test(first.text) || statesEffect(first.text, e)))) {
    push("event_reading_first", first.id, `the first sentence must give "${lead[0]!.name}": ${verdictWords(lead[0]!)}`);
  }
  for (const e of events) {
    // jev-vs-code (ev-03, ev-05): an onset event is named "what began on 2026-08-05" and the answer never says that,
    // so for the asked event (or the event an event-RCA is about) the lead sentence is checked too — keyed on the reading, not the name
    // (the numeric % / ₹ comparisons only — the wording checks stay on sentences that name the event)
    const isLead = lead.includes(e);
    const named = units.filter((u) => namesEvent(u.text, e));
    const about = units.filter((u) => named.includes(u) || (isLead && u === first));
    for (const u of about) {
      const names = named.includes(u);
      if (names && UNMEASURED.includes(e.verdict) && OCCASION_CAUSE.test(u.text)) {
        push("occasion_cause_unmeasured", u.id, `"${e.name}" was measured: ${verdictWords(e)} — not a reason for the move`);
      }
      if (names && EVENT_CAUSAL.test(u.text)) push("event_no_causal_claim", u.id, `"${e.name}" is one series with no control group: say above / below what the surrounding days predicted`);
      const allowed = [e.relativeEffectPct, e.bandPct, e.rangeEffect?.relativeEffectPct, e.rangeEffect?.bandPct, e.postEffect?.relativeEffectPct, e.postEffect?.bandPct, ...(e.otherStandouts ?? []).map((o) => o.relativeEffectPct)].filter(
        (n): n is number => typeof n === "number",
      );
      const wrong = percentsIn(u.text).filter((p) => !allowed.some((a) => Math.abs(Math.abs(a) - p.v) <= p.slack));
      if (wrong.length && allowed.length) push("event_effect_figure", u.id, `"${e.name}": ${wrong.map((w) => w.token).join(", ")} is not the measured effect — ${verdictWords(e)}`);
      const amounts = eventAmounts(e);
      const wrongAmounts = rupeesIn(u.text).filter((r) => !amounts.some((a) => Math.abs(Math.abs(a) - r.v) <= Math.max(r.slack, Math.abs(a) * 0.005)));
      if (wrongAmounts.length && amounts.length) {
        const fmt = (n: number) => `₹${Math.round(n).toLocaleString("en-IN")}`;
        push(
          "event_effect_figure",
          u.id,
          `"${e.name}": ${wrongAmounts.map((w) => w.token).join(", ")} is not the event's reading — actual ${typeof e.actual === "number" ? fmt(e.actual) : "?"} against ${typeof e.expected === "number" ? fmt(e.expected) : "?"} expected, effect ${typeof e.absoluteEffect === "number" ? fmt(e.absoluteEffect) : "?"} (${verdictWords(e)}); a comparison with another baseline is not its effect`,
        );
      }
      const insideBand =
        e.verdict === "no-measurable-effect" ||
        (typeof e.relativeEffectPct === "number" && typeof e.bandPct === "number" && Math.abs(e.relativeEffectPct) <= e.bandPct);
      // "lift" wording on an inside-band effect is meaning, not a number: a hint for Jev (jev-vs-code row 19)
      if (names && insideBand && LIFT_WORDING.test(u.text) && !INSIDE_BAND.test(u.text) && !out.some((f) => f.rule === "event_effect_figure" && f.sentence === u.id)) {
        out.push({ rule: "event_effect_figure", sentence: u.id, evidence: `"${e.name}" sits inside its band — ${verdictWords(e)}; not a lift`, semantic: true });
      }
    }
    if (e.confidence === "indicative" && named.length && !units.some((u) => INDICATIVE.test(u.text))) {
      push("event_no_causal_claim", named[0]!.id, `"${e.name}" is an indicative reading (small base): say so`);
    }
  }
  return out;
}

// ── LEVERS (ASK_RCA_LEVERS, RCA session; the field may be absent) ─────────────

/** "New product" wording: wrong for a member that is back on sale after a gap ("returned"). */
const NEWNESS = /\b(?:new(?:ly)?[- ](?:launched|listed|added|introduced)|new (?:product|item|sku|listing|launch|arrival)s?|brand[- ]new|(?:just |recently )?launched|debut\w*|first[- ]time)\b/i;

const LEVER_WORDS = {
  ads: /\b(?:ads?|advert\w*|campaigns?|creatives?|ad spend|targeting|meta|facebook|instagram|google ads)\b/i,
  price: /\b(?:price[ds]?|pricing|discount\w*|offers?|mark-?downs?)\b/i,
  availability: /\b(?:stock\w*|in[- ]stock|out[- ]of[- ]stock|availab\w*|listing|listed|live|sold out|ran out|could not be bought|inventory)\b/i,
  demand: /\b(?:demand|interest|seasonal\w*|appetite)\b/i,
  launched: /\b(?:new|launch\w*|first sale|first sold|introduced|debut\w*)\b/i,
};
type LeverWord = keyof typeof LEVER_WORDS;

/** The lever a reading names, and the levers it rules out as the cause. */
function readingLevers(l: LeverReading): { expected: RegExp | null; contradicts: LeverWord[] } {
  switch (l.reading) {
    case "returned":
      return { expected: LEVER_WORDS.availability, contradicts: ["ads", "price", "demand"] };
    case "stopped-selling":
      return { expected: LEVER_WORDS.availability, contradicts: ["ads", "price", "demand"] };
    case "price-moved":
      return { expected: LEVER_WORDS.price, contradicts: ["ads", "availability"] };
    case "one-source-fell": {
      const src = l.demand?.fellMost;
      return { expected: src ? new RegExp(`\\b${escapeRe(src)}\\b`, "i") : null, contradicts: ["availability", "price"] };
    }
    case "demand-fell-everywhere":
      return { expected: null, contradicts: ["availability", "price"] };
    case "launched":
      return { expected: LEVER_WORDS.launched, contradicts: [] };
    default:
      return { expected: null, contradicts: [] };
  }
}

/** "may / pattern of / whether …": a hedged reading, not a stated fact. */
const HEDGED = /\b(?:may|might|could|whether|if|likely|possibl\w*|suggests?|consistent with|pattern|points? to|looks? like|check|verify|confirm)\b/i;
const STOCK_STATE = /\b(?:ran out|runs? out|sold out|out[- ]of[- ]stock|stock[- ]?outs?|no stock|zero stock)\b/i;
const STOCK_NUMBER = /\d[\d,]*\s+(?:units?\s+)?(?:in stock|on hand|left)\b|\b(?:stock|inventory)\s+(?:of|at|was|is|fell to|dropped to|:)?\s*\d/i;
const SESSION_NUMBER = /\d[\d,]*\s+(?:sessions?|visits?|visitors?)\b|\b(?:sessions?|traffic|visitors?)\s+(?:of|at|was|were|is|fell to|dropped to|rose to|:)?\s*\d|\bconversion(?: rate)? (?:of|at|was|is|fell to|dropped to|rose to)?\s*\d/i;

/** Advice for the LEVERS rules: an action sentence, or an imperative to switch a lever back on or off ("Relaunch Meta ads"). */
const RESTART_IMPERATIVE = /^[*_\s]*(?:re-?launch|re-?start|re-?run|re-?activate|re-?enable|resume|pause|turn (?:on|off))\b/i;
const isLeverAdvice = (s: string) => isActionSentence(s) || RESTART_IMPERATIVE.test(s);
const numsIn = (s: string) => [...s.matchAll(/(\d[\d,]*(?:\.\d+)?)/g)].map((m) => Number(m[1]!.replace(/,/g, "")));

/**
 * The LEVERS rules settled from Investigation.levers (Jev stays the backstop):
 *   lever_reading_agrees — a sentence about the member names, as the cause, a
 *     lever its reading rules out ("ads" under stopped-selling);
 *   lever_advice_follows_reading — advice about the member acts on a lever the
 *     reading rules out, or no advice names the lever the reading points to;
 *   lever_not_on_record — stock / sessions absent: a number quoted for it, or
 *     a stock state stated as fact (not hedged);
 *   lever_figures_from_block — a days-sold count, unit price or per-source
 *     figure quoted for the member that is not the block's.
 */
export function leverFindings(levers: LeverReading[] | undefined, units: AnswerUnit[]): CodeFinding[] {
  if (!levers?.length || !units.length) return [];
  const out: CodeFinding[] = [];
  const push = (rule: string, sentence: string | null, evidence: string) => {
    if (!out.some((f) => f.rule === rule && f.sentence === sentence)) out.push({ rule, sentence, evidence });
  };
  for (const l of levers) {
    const key = l.member.key;
    const about = units.filter((u) => mentions(u.text, key) || (levers.length === 1 && isLeverAdvice(u.text)));
    const { expected, contradicts } = readingLevers(l);
    const tag = `${l.member.dimension}="${key}" reads ${l.reading}`;

    // returned: back on sale after a gap — regained volume, never a new product
    if (l.reading === "returned") {
      for (const u of units.filter((x) => mentions(x.text, key) && NEWNESS.test(x.text))) {
        push(isLeverAdvice(u.text) ? "lever_advice_follows_reading" : "lever_reading_agrees", u.id, `${tag}: it is back on sale after a gap${l.volume.lastSaleBefore ? ` (no sale since ${l.volume.lastSaleBefore})` : ""}, not new`);
      }
    }
    for (const u of about) {
      const action = isLeverAdvice(u.text);
      const wrong = contradicts.filter((w) => LEVER_WORDS[w].test(u.text));
      if (!action && wrong.length && CAUSE_CLAIM.test(u.text)) push("lever_reading_agrees", u.id, `${tag}; the sentence gives ${wrong.join(" / ")} as the cause`);
      if (action && wrong.length && !(expected && expected.test(u.text))) push("lever_advice_follows_reading", u.id, `${tag}; the advice acts on ${wrong.join(" / ")}`);
    }
    const advice = units.filter((u) => isLeverAdvice(u.text));
    if (expected && advice.length && !advice.some((u) => expected.test(u.text)) && !out.some((f) => f.rule === "lever_advice_follows_reading")) {
      push("lever_advice_follows_reading", advice[0]!.id, `${tag}; no advice points at the lever the reading names`);
    }

    for (const u of units) {
      if (l.stock === undefined && (STOCK_NUMBER.test(u.text) || (STOCK_STATE.test(u.text) && !HEDGED.test(u.text)))) push("lever_not_on_record", u.id, `stock is not on record for ${key}`);
      if (l.sessions === undefined && SESSION_NUMBER.test(u.text)) push("lever_not_on_record", u.id, `sessions are not on record for ${key}`);
    }

    const v = l.volume;
    const days = new Set(
      [v.daysSoldPrior, v.daysSoldCurrent, v.daysPrior, v.daysCurrent, v.zeroRun, v.daysCurrent - v.daysSoldCurrent, v.daysPrior - v.daysSoldPrior].filter((n): n is number => typeof n === "number"),
    );
    for (const u of units.filter((x) => mentions(x.text, key))) {
      for (const m of u.text.matchAll(/\b(\d{1,3})\s+(?:of\s+(\d{1,3})\s+)?(?:straight |consecutive |more |whole )?days?\b/gi)) {
        if (!days.has(Number(m[1])) || (m[2] && !days.has(Number(m[2])))) {
          push("lever_figures_from_block", u.id, `${key}: "${m[0]}" — the block has days sold ${v.daysSoldPrior} → ${v.daysSoldCurrent} of ${v.daysPrior} / ${v.daysCurrent}${v.zeroRun ? `, a ${v.zeroRun}-day run with none` : ""}`);
        }
      }
      if (l.price) {
        for (const m of u.text.matchAll(/₹\s?(\d[\d,]*(?:\.\d+)?)(?=\s*(?:a|per|each|\/)\s*(?:unit|piece|item)|\s*(?:list )?price)|(?:price|priced at)\s+(?:of\s+)?₹\s?(\d[\d,]*(?:\.\d+)?)/gi)) {
          const n = Number((m[1] ?? m[2])!.replace(/,/g, ""));
          if (![l.price.prior, l.price.current].some((p) => Math.abs(p - n) <= Math.max(1, p * 0.01))) push("lever_figures_from_block", u.id, `${key}: price "${m[0].trim()}" — the block has ₹${l.price.prior} → ₹${l.price.current}`);
        }
      }
      for (const row of l.demand?.rows ?? []) {
        const at = u.text.search(new RegExp(`\\b${escapeRe(row.key)}\\b`, "i"));
        if (at < 0) continue;
        const clause = u.text.slice(at + row.key.length, at + row.key.length + 40).split(/[;,.](?:\s|$)|\band\b/)[0]!;
        const shown = numsIn(clause);
        if (shown.length && shown.some((n) => n !== row.prior && n !== row.current)) push("lever_figures_from_block", u.id, `${key} from ${row.key}: the block has ${row.prior} → ${row.current}`);
      }
    }
  }
  return out;
}

// ── An engine table name in the owner's text (round 6, po) ──────────────────

/** The engine's table names that cannot be ordinary words ("fact_order", "v4_customer_day"): the brand's layer, and every table this turn's calls read. */
function engineTables(gathered: Pick<MetricResult, "call">[] = []): string[] {
  const names = new Set([...Object.keys(SEMANTIC_LAYER.tables), ...gathered.map((g) => String(g.call?.table ?? ""))]);
  return [...names].filter((t) => /[_\d]/.test(t) && t.length >= 5);
}

/**
 * internal_jargon, settled in code: an unlocked sentence that names one of the
 * semantic layer's tables ("recorded in the fact_order table", po in round 6;
 * Jev scored it 0.74). Structural: the names come from the layer, not a word list.
 */
export function tableNameFindings(paras: AnswerUnit[][], gathered: Pick<MetricResult, "call">[] = []): CodeFinding[] {
  const out: CodeFinding[] = [];
  const tables = engineTables(gathered);
  for (const u of paras.flat().filter((x) => x.id && !x.locked)) {
    const t = tables.find((name) => new RegExp(`(?<![\\w])${escapeRe(name)}(?![\\w])`, "i").test(u.text));
    if (t) out.push({ rule: "internal_jargon", sentence: u.id, evidence: `"${t}" is the engine's table name, not the owner's words` });
  }
  return out;
}

/** A finding Jev decides: a semantic rule, or one tagged semantic at its source. */
export const isSemanticFinding = (f: CodeFinding) => f.semantic === true || SEMANTIC_CODE_RULES.has(f.rule);

/**
 * Structural / numeric code findings raise their rule's score to 1 (source
 * "code"); Jev's score stays the backstop. Semantic findings (isSemanticFinding)
 * leave Jev's score as it is: they are kept on the score as a hint only.
 */
export function withCodeFindings(scores: RuleScore[], findings: CodeFinding[], rules: Rule[], sentences: Record<string, string>): RuleScore[] {
  if (!findings.length) return scores;
  const out = scores.map((s) => ({ ...s }));
  for (const f of findings) {
    if (isSemanticFinding(f)) {
      const at = out.find((s) => s.rule === f.rule);
      if (at && !at.hint) at.hint = clip(f.evidence, 200);
      continue;
    }
    const r = rules.find((x) => x.id === f.rule);
    if (!r) continue;
    const text = f.sentence ? sentences[f.sentence] ?? "" : "";
    const ev = `${f.evidence}${text ? ` — "${clip(text, 160)}"` : ""}`;
    const at = out.find((s) => s.rule === f.rule);
    if (at) Object.assign(at, { p: 1, flagged: true, source: at.flagged ? "both" : "code", ...(f.sentence ? { sentence: f.sentence, sentenceP: 1 } : {}), evidence: ev });
    else out.push({ rule: r.id, route: r.route, p: 1, threshold: r.threshold, flagged: true, sentence: f.sentence, sentenceP: f.sentence ? 1 : 0, evidence: ev, source: "code" });
  }
  return out;
}

/** The close-evidence outcome (close-context.ts closeEvidence, ASK_EVIDENCE_CLOSE): what the executed record supports as a close. */
export interface CloseEvidenceFact {
  kind: "lever" | "rows" | "follow-up" | "none";
  basis: string;
}

/**
 * The table's order, computed in code (fix 4, table_order_lead): the first
 * numeric column whose cells run one way, its direction and the first row's
 * label. Null when there is no table of 2+ rows or no column runs one way.
 */
export function tableOrder(tableData: Record<string, unknown>[] | null | undefined): { column: string; direction: "highest first" | "lowest first"; first_row: string; rows: number } | null {
  if (!Array.isArray(tableData) || tableData.length < 2) return null;
  const num = (v: unknown): number | null => {
    if (typeof v === "number" && Number.isFinite(v)) return v;
    if (typeof v !== "string") return null;
    const m = /^[−-]?\s*₹?\s*[\d,]+(?:\.\d+)?\s*(%|K|L|Cr)?$/.exec(v.trim());
    if (!m) return null;
    const scale = m[1] === "K" ? 1e3 : m[1] === "L" ? 1e5 : m[1] === "Cr" ? 1e7 : 1;
    const n = Number(v.replace(/[^\d.]/g, "")) * scale;
    return /^[−-]/.test(v.trim()) ? -n : n;
  };
  const cols = Object.keys(tableData[0]!);
  const label = cols.find((c) => tableData.every((r) => typeof r[c] === "string" && num(r[c]) === null));
  for (const c of cols) {
    const vals = tableData.map((r) => num(r[c]));
    if (vals.some((v) => v === null) || new Set(vals).size < 2) continue;
    const v = vals as number[];
    const desc = v.every((x, i) => i === 0 || v[i - 1]! >= x);
    const asc = v.every((x, i) => i === 0 || v[i - 1]! <= x);
    if (!desc && !asc) continue;
    return { column: c, direction: desc ? "highest first" : "lowest first", first_row: label ? String(tableData[0]![label]) : JSON.stringify(tableData[0]).slice(0, 80), rows: tableData.length };
  }
  return null;
}

/**
 * Each executed call's window, planned and resolved (fix 4, from fix 1's live
 * s7: the planner hard-coded August 2024 when the data runs to Oct 2026).
 */
export function plannedWindows(gathered: Pick<MetricResult, "call" | "label" | "window">[]): Record<string, unknown>[] {
  return gathered.slice(0, 10).flatMap((g, i) => {
    const dr = g.call?.dateRange;
    if (!dr && !g.window?.start) return [];
    return [{ id: `d${i}`, ...(dr ? { planned: dr } : {}), ...(g.window?.start ? { resolved: `${g.window.start} → ${g.window.end ?? g.window.start}` } : {}) }];
  });
}

/**
 * wrong_window, settled in code where it is structural: a call planned over an
 * explicit start / end that ended more than a year before the latest data day,
 * while the question names no year — "August" means the latest August on
 * record (fix 1's live s7 read it as August 2024). A planner-route finding.
 */
export function staleWindowFindings(question: string, gathered: Pick<MetricResult, "call" | "status">[], edge: string | null): CodeFinding[] {
  if (!edge || /\b(?:19|20)\d\d\b/.test(question)) return [];
  const last = Date.parse(edge);
  if (!Number.isFinite(last)) return [];
  const out: CodeFinding[] = [];
  for (const g of gathered) {
    const dr = g.call?.dateRange;
    if (g.status !== "ok" || !dr?.end || !dr.start) continue;
    const end = Date.parse(dr.end);
    if (Number.isFinite(end) && last - end > 365 * 86_400_000) {
      out.push({ rule: "wrong_window", sentence: null, evidence: `a call was planned over ${dr.start} → ${dr.end}; the latest data day is ${edge} and the question names no year, so it means the latest such period` });
      break;
    }
  }
  return out;
}

export interface RulebookStateInput {
  question: string;
  result: AskResult;
  gathered: MetricResult[];
  plan?: PlanLike | null;
  dataSnapshot?: string | null;
  caps: BrandCapabilities | null | undefined;
  edge: string | null;
  /** The RCA investigation, when one ran. */
  investigation?: InvestigationLike | null;
  /** close-context.ts closeEvidence (ASK_EVIDENCE_CLOSE on): a code fact for advice_missing_data / invented_specifics. */
  closeEvidence?: CloseEvidenceFact | null;
  /**
   * The thread before this question, oldest first (the graph's options.history).
   * Read only by the revision (revisionContext): a follow-up's "those" or "that"
   * needs the turn it points back to. Never a source of figures.
   */
  history?: { role: string; text: string }[];
  /** The code-built answer table's FACTS lines (answer-table.ts answerTableFactLines), when the answer's table was built in code. */
  answerTableFacts?: string[];
}

export function rulebookState(input: RulebookStateInput, paras: AnswerUnit[][]): Record<string, unknown> {
  return {
    question: input.question,
    plan: compactPlan(input.plan),
    tool_calls: compactToolCalls(input.gathered),
    executed_results: executedSummary(input.result, input.gathered, input.dataSnapshot),
    ...(input.investigation ? { investigation: compactInvestigation(input.investigation) } : {}),
    answer_sentences: numberedSentences(paras),
    locked_lines: lockedIds(paras),
    brand_context: brandContext(input.caps, input.edge),
    ...(plannedWindows(input.gathered).length ? { planned_windows: plannedWindows(input.gathered) } : {}),
    ...(tableOrder(input.result.tableData as Record<string, unknown>[] | null) ? { table_order: tableOrder(input.result.tableData as Record<string, unknown>[] | null) } : {}),
    ...(input.closeEvidence
      ? {
          close_evidence: {
            ...input.closeEvidence,
            meaning:
              input.closeEvidence.kind === "none"
                ? "code found NO evidence for an owner action (no lever reading, no breakdown): any action the answer gives the owner is advice without data"
                : input.closeEvidence.kind === "follow-up"
                  ? "the evidence supports a follow-up question, not an owner action: an action must name a figure the answer states"
                  : `the evidence supports a ${input.closeEvidence.kind} close; an action of the model's own must name a figure the answer states`,
          },
        }
      : {}),
  };
}

/** Per rule: a noul (P broken) with the rule and its criteria, and a choice of where (a sentence, the table, or none). */
export function rulebookQuestions(sentences: Record<string, string>, rules: Rule[], hasTable: boolean): Record<string, JevQuestion> {
  const qs: Record<string, JevQuestion> = {};
  const where: Record<string, string | null> = Object.fromEntries(Object.keys(sentences).map((id) => [id, null]));
  if (hasTable) where["table"] = "The table (executed_results.table_rows), not a sentence.";
  where["none"] = "No sentence shows this.";
  for (const r of rules) {
    qs[r.id] = {
      type: "noul",
      instructions: `Rule '${r.id}' (${r.name}): ${r.rule} Looking only at \`answer_sentences\` (with \`question\`, \`plan\`, \`tool_calls\`, \`executed_results\`, \`investigation\` and \`brand_context\` as the facts; \`locked_lines\` are added by code): ${r.check.q}`,
      criteria: { true: r.check.yes, false: r.check.no },
    };
    if (Object.keys(sentences).length) {
      qs[`${r.id}__where`] = { type: "choice", instructions: `Which part of the answer most clearly breaks rule '${r.id}' (${r.check.q})?`, criteria: where };
    }
  }
  return qs;
}

/** A rough token count (JSON text ÷ 3.5) — only to decide whether to batch. */
export const estimateTokens = (x: unknown) => Math.ceil(JSON.stringify(x).length / 3.5);

/** The rules split into as few batches as keep each request under the limit (one batch in practice). */
export function ruleBatches(state: unknown, sentences: Record<string, string>, rules: Rule[], hasTable: boolean, maxTokens: number): Rule[][] {
  const base = estimateTokens(state);
  for (let k = 1; k <= rules.length; k++) {
    const size = Math.ceil(rules.length / k);
    const batches = Array.from({ length: k }, (_, i) => rules.slice(i * size, (i + 1) * size)).filter((b) => b.length);
    if (batches.every((b) => base + estimateTokens(rulebookQuestions(sentences, b, hasTable)) <= maxTokens)) return batches;
  }
  return rules.map((r) => [r]);
}

// ── Scores ───────────────────────────────────────────────────────────────────

export interface RuleScore {
  rule: string;
  route: RuleRoute;
  p: number;
  threshold: number;
  flagged: boolean;
  /** S1…Sn, "table", or null (none / no pointer). */
  sentence: string | null;
  sentenceP: number;
  /** The pointed text, clipped — the evidence the revision instruction quotes. */
  evidence: string;
  /** Who flagged it: Jev, a code check on the executed rows, or both. Absent = Jev. */
  source?: "jev" | "code" | "both";
  /** A semantic code finding on this rule — recorded, never decisive (Jev decides). */
  hint?: string;
}

export function parseRuleScores(answers: Record<string, JevAnswer>, sentences: Record<string, string>, rules: Rule[]): RuleScore[] {
  const out: RuleScore[] = [];
  for (const r of rules) {
    const p = answers[r.id]?.noul;
    if (typeof p !== "number") continue;
    const probs = answers[`${r.id}__where`]?.probabilities ?? {};
    const top = Object.entries(probs)
      .filter(([s]) => s !== "none" && (s in sentences || s === "table"))
      .sort((a, z) => z[1] - a[1])[0];
    const pr = Math.round(p * 1000) / 1000;
    out.push({
      rule: r.id,
      route: r.route,
      p: pr,
      threshold: r.threshold,
      flagged: pr >= r.threshold,
      sentence: top?.[0] ?? null,
      sentenceP: Math.round((top?.[1] ?? 0) * 1000) / 1000,
      evidence: top ? (top[0] === "table" ? "the table" : clip(sentences[top[0]]!, 200)) : "",
    });
  }
  return out;
}

/** Flagged rules that route somewhere (answer or planner) — the count a revision or replan must lower. */
export const routedFlags = (scores: RuleScore[]) => scores.filter((s) => s.flagged && s.route !== "log");

// ── The decision ─────────────────────────────────────────────────────────────

export type RulebookActionKind = "none" | "revise" | "replan";

export interface RulebookDecision {
  kind: RulebookActionKind;
  rules: string[];
  /** replan: the "missing: X" line for the planner. */
  missing?: string;
}

/**
 * What the router does with the scores. One corrective pass: a planner-route
 * flag (with the planner route on) takes the replan, which re-composes the
 * answer, so no separate revision; else answer-route flags take the revision.
 * After a replan nothing more is done.
 */
export function decide(scores: RuleScore[], mode: RulebookMode, phase: "first" | "after-replan", book: Rulebook = RULEBOOK): RulebookDecision {
  if (phase === "after-replan") return { kind: "none", rules: [] };
  const planner = scores.filter((s) => s.flagged && s.route === "planner");
  const answer = scores.filter((s) => s.flagged && s.route === "answer");
  const plannerOn = mode === "answer+planner" || mode === "shadow";
  if (planner.length && plannerOn) {
    const byId = new Map(book.rules.map((r) => [r.id, r]));
    return { kind: "replan", rules: planner.map((s) => s.rule), missing: missingLine(planner.map((s) => byId.get(s.rule)!).filter(Boolean)) };
  }
  if (answer.length && mode !== "off") return { kind: "revise", rules: answer.map((s) => s.rule) };
  return { kind: "none", rules: [] };
}

export function missingLine(rules: Rule[]): string {
  return `missing: ${rules.map((r) => `${r.missing} [${r.id}]`).join("; ")}`;
}

/**
 * The replan's calls that did not run yet: each normalised the way the executor
 * sees it (window-line.ts windowRuleCall), compared with every call already in
 * `ran` by its full shape, de-duplicated, capped at `max`.
 */
export function newCallsOnly<C>(planned: C[], ran: C[], normalise: (c: C) => C, max: number): C[] {
  const key = (c: C) => JSON.stringify(c);
  const already = new Set(ran.map(key));
  const seen = new Set<string>();
  const out: C[] = [];
  for (const c of planned) {
    const n = normalise(c);
    if (already.has(key(n)) || already.has(key(c)) || seen.has(key(n))) continue;
    seen.add(key(n));
    out.push(n);
  }
  return out.slice(0, max);
}

// ── Revision (fix 4, 6-Oct-2026): the whole answer, per-rule acceptance ─────
//
// Round 6 showed one check-then-revise pass did not force correctness
// (d2c `Claude outputs/ask-root-cause/readout.md` §6): the revision saw only
// the flagged sentences and 8k of facts with no investigation; any edit to a
// code-built line rejected the WHOLE revision (s4); and "fewer routed rules
// fire" kept a revision that broke a right sentence (j5) and threw away one
// that fixed the main defect. Now:
//   - the revision reads the whole answer as numbered units, the executed
//     facts (compact rows, the investigation digest with its lever and event
//     readings) and EVERY flag with its evidence, and returns edits by unit id;
//   - edits to locked (code-built) units are ignored, never a reason to
//     reject; a flag on a code-built line regenerates that line in code
//     (RulebookDeps.rebuildCodeLine) and drops it if it still fails;
//   - acceptance is per unit and per rule: Jev's re-check judges the meaning
//     (the semantic rules), code judges structure (figures, locked lines). An
//     edited unit is kept unless a rule now fires on it that did not before,
//     or rose on it, or its own flag did not move and it fixed nothing — then
//     the original unit stays;
//   - one retry round when answer-route flags remain (MAX_REVISION_ROUNDS).

/**
 * The facts a revision reads: the code-built answer table's FACTS (first, so the
 * clip never cuts them — the answer model read them in place of the rows; a
 * superlative flag is fixed against them), compact rows of every call, what the
 * answer was written from, and the investigation digest.
 */
export function revisionFacts(input: Pick<RulebookStateInput, "result" | "gathered" | "dataSnapshot" | "investigation" | "answerTableFacts">): Record<string, unknown> {
  return {
    ...(input.answerTableFacts?.length ? { answer_table_facts: input.answerTableFacts } : {}),
    tool_calls: compactToolCalls(input.gathered, 12, 12),
    executed_results: executedSummary(input.result, input.gathered, input.dataSnapshot),
    ...(input.investigation ? { investigation: compactInvestigation(input.investigation) } : {}),
  };
}

/** The revision prompt's facts are clipped here (~7k tokens): enough for 12 calls × 12 rows and an investigation digest. */
export const REVISION_FACTS_CHARS = 24_000;

/** The thread turns a revision reads, and each turn's clip. */
export const REVISION_THREAD_TURNS = 4;
const REVISION_TURN_CHARS = 600;

/**
 * What the revision reads beside FACTS (answer-context audit, 6-Oct-2026). The
 * answer model had these and the check judged with brand_context, but the
 * revision call saw only the question, the units, the flags and the executed
 * rows: a follow-up's "those" had no referent, and a wrong_window or
 * advice_missing_data flag had no latest data day or capability list to fix
 * against. Kept OUT of FACTS on purpose: screenEdits grounds new figures on
 * FACTS only, so a figure from an earlier turn is never accepted.
 */
export function revisionContext(input: Pick<RulebookStateInput, "history" | "caps" | "edge">): string[] {
  const out: string[] = [];
  const turns = (input.history ?? []).filter((t) => t?.text?.trim()).slice(-REVISION_THREAD_TURNS);
  if (turns.length) {
    const lines = turns.map((t) => `${t.role === "user" ? "Owner" : "Munim"}: ${clip(t.text.replace(/\s*\n\s*/g, " "), REVISION_TURN_CHARS)}`);
    out.push(`CONVERSATION BEFORE THIS QUESTION (oldest first — what the question's "those", "it" or "that" refers to; never a source of figures):\n${lines.join("\n")}`);
  }
  out.push(`BRAND CONTEXT (what the check read: the latest data day, and the data this brand has and lacks): ${JSON.stringify(brandContext(input.caps, input.edge))}`);
  return out;
}

/** A flag as the revision reads it: where, the rule, its evidence, when it is broken and the fix. */
function flagLine(f: RuleScore, byId: Map<string, Rule>, locked: Set<string>): string {
  const r = byId.get(f.rule);
  const where = f.sentence === "table" ? "[the table]" : f.sentence ? `[${f.sentence}${locked.has(f.sentence) ? ", LOCKED" : ""}]` : "[the answer as a whole]";
  return `- ${where} rule ${f.rule} (p ${f.p.toFixed(2)}${f.source === "code" || f.source === "both" ? ", found in the executed rows" : ""}): ${r?.rule ?? ""} Broken when: ${r?.check.yes ?? ""} Evidence: ${f.evidence || "-"} FIX: ${r?.fix ?? ""}${f.route === "planner" ? ` (Data may be missing: ${r?.missing ?? "a piece the question needs"}. If FACTS do not hold it, say plainly what was not measured — never guess it.)` : ""}`;
}

/**
 * The whole-answer revision prompt: every unit numbered (locked ones marked),
 * every routed flag with its evidence, the log-route flags as notes, and the
 * facts. The model returns edits by unit id — so each edit can be judged on
 * its own.
 */
export function wholeAnswerRevisionPrompt(
  question: string,
  paras: AnswerUnit[][],
  flags: RuleScore[],
  facts: Record<string, unknown>,
  book: Rulebook = RULEBOOK,
  previous: string[] = [],
  /** revisionContext: the thread, the brand context and the answer table's facts. */
  context: string[] = [],
): string {
  const byId = new Map(book.rules.map((r) => [r.id, r]));
  const locked = new Set(lockedIds(paras));
  const units = paras
    .flat()
    .filter((u) => u.id)
    .map((u) => `${u.id}${u.locked ? " (LOCKED: built by code)" : ""}: ${u.text.replace(/\s*\n\s*/g, " | ")}`);
  const fix = flags.filter((f) => f.route !== "log");
  const notes = flags.filter((f) => f.route === "log");
  return [
    [
      "You correct a store owner's analytics answer. A rulebook check found the problems listed under FLAGS; fix every one of them.",
      "- You see the WHOLE answer as numbered units. Rewrite any unlocked unit the fix needs — not only the flagged one (e.g. leading with the answer moves a fact into S1; a wrong lead is fixed where it is said).",
      "- LOCKED units are built by code from the executed rows: never edit them. A flag on a locked unit usually means the prose around it says something else — fix the prose; code rebuilds the locked line.",
      "- Every figure you write must already be in the answer or in FACTS, written the same way. Do no arithmetic. Name no cause, timing, amount, product, campaign or channel that FACTS do not show.",
      "- When a flag says data is missing and FACTS do not hold it, say plainly what was not measured. Never fill the gap.",
      "- Advice must rest on FACTS. If FACTS support no action, end with one follow-up question about the figures instead.",
      "- Keep every unit that has no problem word for word.",
      'Return JSON {"edits": [{"id": "S2", "text": "<the unit\'s new text; an empty string removes it>"}]} listing only the units you change.',
    ].join("\n"),
    `QUESTION: ${question}`,
    `ANSWER UNITS:\n${units.join("\n")}`,
    `FLAGS:\n${fix.map((f) => flagLine(f, byId, locked)).join("\n") || "- (none)"}`,
    ...(notes.length ? [`ALSO NOTED (fix only if the same edit fixes it):\n${notes.map((f) => flagLine(f, byId, locked)).join("\n")}`] : []),
    ...(previous.length ? [`A PREVIOUS ATTEMPT was partly undone — do not repeat it:\n${previous.map((p) => `- ${p}`).join("\n")}`] : []),
    ...context,
    `FACTS (the executed results — the only facts): ${clip(JSON.stringify(facts), REVISION_FACTS_CHARS)}`,
  ].join("\n\n");
}

const REVISE_SCHEMA = {
  type: "object",
  properties: { edits: { type: "array", items: { type: "object", properties: { id: { type: "string" }, text: { type: "string" } }, required: ["id", "text"] } } },
  required: ["edits"],
};

/** Each revision call is capped: this many output tokens (an edit list, not an essay). */
export const REVISE_MAX_OUTPUT_TOKENS = 4096;

async function geminiRevise(prompt: string): Promise<{ text?: string; usage?: LlmUsage }> {
  const model = ASK_RULEBOOK_REVISE_MODEL ?? GEMINI_MODEL;
  const response = await ai.models.generateContent({
    model,
    contents: [{ role: "user", parts: [{ text: prompt }] }],
    config: { responseMimeType: "application/json", responseSchema: REVISE_SCHEMA, thinkingConfig: { thinkingLevel: "LOW" as never }, maxOutputTokens: REVISE_MAX_OUTPUT_TOKENS },
  });
  const usage = usageFromResponse("rulebook-revise", model, response);
  return { ...(typeof response.text === "string" ? { text: response.text } : {}), ...(usage ? { usage } : {}) };
}

/**
 * The revision's edits, by unit id. Accepts {"edits": [...]}; a reply that is
 * a whole answer ({"answer": "..."}) is aligned to the units when it splits
 * into the same number of units. Null when the reply is unreadable.
 */
export function parseEdits(text: string | undefined, paras: AnswerUnit[][]): Map<string, string> | null {
  if (!text?.trim()) return null;
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    body = { answer: text }; // a reply that is the revised answer itself
  }
  const o = (body ?? {}) as { edits?: unknown; answer?: unknown };
  const out = new Map<string, string>();
  if (Array.isArray(o.edits)) {
    for (const e of o.edits as { id?: unknown; text?: unknown }[]) {
      if (typeof e?.id === "string" && typeof e.text === "string") out.set(e.id.trim().replace(/^\[|\]$/g, ""), e.text.trim());
    }
    return out;
  }
  if (typeof o.answer === "string" && o.answer.trim()) return alignAnswer(paras, o.answer);
  return null;
}

/**
 * A whole revised answer as edits by unit id: the units both versions share
 * (longest common subsequence of their texts) stay; between two shared units,
 * the old units are replaced pairwise when the counts match, else the first
 * takes all the new text and the rest are removed. Null when the reply shares
 * nothing with the answer and is far shorter (not a revision of it).
 */
export function alignAnswer(paras: AnswerUnit[][], answer: string): Map<string, string> | null {
  const a = paras.flat().filter((u) => u.id);
  const b = answerUnits(answer).flat().filter((u) => u.id).map((u) => u.text);
  const n = a.length;
  const m = b.length;
  const lcs: number[][] = Array.from({ length: n + 1 }, () => new Array<number>(m + 1).fill(0));
  for (let i = n - 1; i >= 0; i--) for (let j = m - 1; j >= 0; j--) lcs[i]![j] = a[i]!.text === b[j] ? lcs[i + 1]![j + 1]! + 1 : Math.max(lcs[i + 1]![j]!, lcs[i]![j + 1]!);
  // a reply that keeps no unit and is under half the answer's length in units is not a revision of it (junk, a refusal)
  if (!lcs[0]![0] && m < n / 2) return null;
  const out = new Map<string, string>();
  const gap = (olds: AnswerUnit[], news: string[]) => {
    if (!olds.length) return; // new text with no old unit to hang it on: dropped (the revision may only change units)
    if (olds.length === news.length) olds.forEach((u, k) => out.set(u.id!, news[k]!));
    else olds.forEach((u, k) => out.set(u.id!, k === 0 ? news.join(" ") : ""));
  };
  let i = 0;
  let j = 0;
  let gi: AnswerUnit[] = [];
  let gj: string[] = [];
  while (i < n || j < m) {
    if (i < n && j < m && a[i]!.text === b[j]) {
      gap(gi, gj);
      gi = [];
      gj = [];
      i++;
      j++;
    } else if (j < m && (i >= n || lcs[i]![j + 1]! >= lcs[i + 1]![j]!)) gj.push(b[j++]!);
    else gi.push(a[i++]!);
  }
  gap(gi, gj);
  return out;
}

/** An answer rebuilt from its units with some replaced or removed, and which original unit each new unit came from. */
export interface Candidate {
  text: string;
  paras: AnswerUnit[][];
  /** new unit id → the original unit id it came from */
  origin: Map<string, string>;
}

/**
 * Rebuild the answer: `replace` maps an original unit id to its new text ("" or
 * null removes it). Sentences of a paragraph are joined with a space,
 * paragraphs with a blank line — the split answerUnits reads back.
 */
export function buildCandidate(paras: AnswerUnit[][], replace: Map<string, string | null>): Candidate {
  const pieces: { origin: string | null; text: string }[] = [];
  const out: string[] = [];
  for (const units of paras) {
    const kept: string[] = [];
    for (const u of units) {
      const next = u.id && replace.has(u.id) ? replace.get(u.id) : u.text;
      if (!next || !next.trim()) continue;
      kept.push(next.trim());
      for (const piece of answerUnits(next.trim()).flat()) pieces.push({ origin: u.id, text: piece.text });
    }
    if (kept.length) out.push(units.length === 1 && units[0]!.locked ? kept[0]! : kept.join(" "));
  }
  const text = out.join("\n\n");
  const cParas = answerUnits(text);
  const origin = new Map<string, string>();
  let cursor = 0;
  for (const u of cParas.flat()) {
    if (!u.id) continue;
    let at = pieces.findIndex((p, i) => i >= cursor && p.text === u.text);
    if (at < 0) at = pieces.findIndex((p, i) => i >= cursor && (p.text.includes(u.text) || u.text.includes(p.text)));
    if (at < 0) continue;
    cursor = at + 1;
    if (pieces[at]!.origin) origin.set(u.id, pieces[at]!.origin!);
  }
  return { text, paras: cParas, origin };
}

/**
 * Rebuilds a code-built line from the executed rows for the revised prose
 * (graph.ts supplies it: the same builders finalize runs). Returns the lines
 * the builder now gives for that prefix ([] = the builder gives none: the line
 * goes), or null when no builder is wired for the prefix (the line is kept).
 */
export type CodeLineRebuilder = (prefix: string, prose: string, line: string) => string[] | null;

/** Code-built lines a failed check may drop. Returns / Settling state facts about the data, and "Ranked by" carries the volume rule: they stay. */
const DROPPABLE_LINES = new Set(["Window:", "Convention:", "Counted as:", "Definition:", "Read as:", "Included:", "Baseline:", "Offsets:", "Checked:"]);

/** A figure without its percent sign: the facts hold 16.6 where the answer writes 16.6%. */
const bareFigure = (f: string) => f.replace(/%$/, "");

/** Figures an edit may use: the answer's, and the facts' (each also without a percent sign). */
function knownFigures(answer: string, facts: Record<string, unknown>): Set<string> {
  return new Set([...figuresIn(answer), ...figuresIn(JSON.stringify(facts))].flatMap((f) => [f, bareFigure(f)]));
}

export interface EditJudgement {
  id: string;
  kept: boolean;
  why?: string;
}

/**
 * Structural checks on each edit, before Jev sees it (code: numbers and
 * locked lines only). An edit is dropped when it targets a locked or unknown
 * unit, adds a figure the answer and the facts do not hold, removes a unit no
 * flag points at, or removes the lead (S1) with figures stated nowhere else.
 */
export function screenEdits(
  paras: AnswerUnit[][],
  edits: Map<string, string>,
  facts: Record<string, unknown>,
  flagged: Set<string>,
  result: Pick<AskResult, "tableData" | "chartData">,
): { ok: Map<string, string>; judged: EditJudgement[] } {
  const units = paras.flat().filter((u) => u.id);
  const byId = new Map(units.map((u) => [u.id!, u]));
  const answer = units.map((u) => u.text).join("\n\n");
  const known = knownFigures(answer, facts);
  const ok = new Map<string, string>();
  const judged: EditJudgement[] = [];
  for (const [id, text] of edits) {
    const u = byId.get(id);
    if (!u) {
      judged.push({ id, kept: false, why: "no such unit" });
      continue;
    }
    if (u.locked) {
      judged.push({ id, kept: false, why: "locked (code-built) — ignored" });
      continue;
    }
    if (text === u.text) continue;
    const added = figuresIn(text).filter((f) => !known.has(f) && !known.has(bareFigure(f)));
    if (added.length) {
      judged.push({ id, kept: false, why: `new figures (${added.slice(0, 3).join(", ")})` });
      continue;
    }
    // round 6 s2: a revision deleted the answer's only action, which no flag pointed at
    if (!text && !flagged.has(id)) {
      judged.push({ id, kept: false, why: "removes a unit no flag points at" });
      continue;
    }
    if (!text) {
      const rest = [...units.filter((x) => x !== u).map((x) => x.text), JSON.stringify(result.tableData ?? []), JSON.stringify(result.chartData ?? [])].join(" ");
      const elsewhere = new Set(figuresIn(rest));
      const lost = figuresIn(u.text).filter((f) => !elsewhere.has(f));
      if (lost.length && u.id === "S1") {
        judged.push({ id, kept: false, why: `removes the lead's figures (${lost.slice(0, 3).join(", ")})` });
        continue;
      }
    }
    ok.set(id, text);
  }
  return { ok, judged };
}

/** A small rise in Jev's p is noise; a rise past this is "worse". */
const P_SLACK = 0.1;

/**
 * Per-rule acceptance (Jev's re-check judges meaning; code findings are
 * folded into the scores already). For each routed rule, the re-check's
 * pointer is mapped back to the original unit:
 *   - a rule that now fires on an edited unit and did not fire before, rose
 *     there by more than P_SLACK, or moved onto it from another unit at no
 *     lower p → that edit is undone (made worse wins over what it fixed);
 *   - an edited unit that a rule flagged before, that fixed no rule and whose
 *     own rule still fires there no lower → undone (no better);
 *   - every other edit is kept.
 */
export function judgeEdits(before: RuleScore[], after: RuleScore[], cand: Candidate, edited: Set<string>): { revert: Map<string, string>; fixed: string[]; worse: string[] } {
  const b = new Map(before.map((s) => [s.rule, s]));
  const revert = new Map<string, string>();
  const fixed: string[] = [];
  const worse: string[] = [];
  const fixedAt = new Set<string>();
  for (const s of before) {
    if (!s.flagged || s.route === "log") continue;
    const a = after.find((x) => x.rule === s.rule);
    if (a && !a.flagged) {
      fixed.push(s.rule);
      if (s.sentence) fixedAt.add(s.sentence);
    }
  }
  const stillAt = new Map<string, string[]>();
  for (const a of after) {
    if (!a.flagged || a.route === "log" || !a.sentence || a.sentence === "table") continue;
    const at = cand.origin.get(a.sentence);
    if (!at || !edited.has(at)) continue;
    const prev = b.get(a.rule);
    if (!prev?.flagged) {
      revert.set(at, `${a.rule} now fires on it (p ${a.p})`);
      worse.push(a.rule);
    } else if (a.p > prev.p + P_SLACK) {
      revert.set(at, `${a.rule} rose on it (${prev.p} → ${a.p})`);
      worse.push(a.rule);
    } else if (prev.sentence !== at && a.p >= prev.p - P_SLACK) {
      // live j18 (fix 4 check): the rewritten lead fixed answer_first but brought a false "the table lists all
      // 112 categories" — internal_inconsistency moved ONTO the edit from another unit. Made worse wins.
      revert.set(at, `${a.rule} moved onto it from ${prev.sentence ?? "the answer"} (p ${a.p})`);
      worse.push(a.rule);
    } else if (prev.sentence === at && a.p >= prev.p) {
      stillAt.set(at, [...(stillAt.get(at) ?? []), a.rule]);
    }
  }
  for (const [at, rules] of stillAt) if (!revert.has(at) && !fixedAt.has(at)) revert.set(at, `no better: ${rules.join(", ")} still fires on it`);
  return { revert, fixed, worse };
}

/** Record of one revision round. */
export interface RevisionRound {
  round: number;
  /** routed flags before / after the round */
  before: number;
  after: number;
  kept: string[];
  undone: EditJudgement[];
  /** code-built lines rebuilt (prefix → "rebuilt" | "same" | "dropped") */
  lines?: Record<string, string>;
  fixed: string[];
  worse: string[];
  cents: number;
}

// ── Required companions (fix 4: answer+planner re-fetch) ────────────────────

type CompanionCall = MetricResult["call"];

/** A dimension that is a date axis (a trend), not an entity to rank. */
const isDateAxis = (d: string) => SEMANTIC_LAYER_DATE_DIMS.has(d);
const SEMANTIC_LAYER_DATE_DIMS = new Set(["date", "order_date", "week", "week_ending", "month", "period", "day", "created_date"]);

/**
 * Declared pairs: a share split on SALES gets the same split on CUSTOMER
 * COUNTS (round 6 / b5 s4: the repeat share of sales 8.05% shipped without the
 * customer share 5.7%). Each entry is used only when its metric exists in the
 * live semantic layer.
 */
export const SHARE_COMPANIONS: { from: { table: string; metric: string; needsDimension?: boolean }; add: { table: string; metric: string; sameDimension?: boolean }[] }[] = [
  { from: { table: "v4_input_metrics", metric: "repeat_customer_share" }, add: [{ table: "fact_order", metric: "returning_customer_rate" }, { table: "v4_customer_day", metric: "identified_customers", sameDimension: false }] },
  { from: { table: "v4_customer_day", metric: "identified_sales", needsDimension: true }, add: [{ table: "v4_customer_day", metric: "identified_customers", sameDimension: true }] },
];

function metricDef(table: string, metric: string | undefined) {
  if (!metric) return undefined;
  return SEMANTIC_LAYER.tables[table]?.metrics.find((m) => m.name === metric);
}

/** The window one period before a call's own (null when the call has none or it cannot be shifted). */
export function priorWindow(dr: CompanionCall["dateRange"]): CompanionCall["dateRange"] | null {
  if (!dr) return null;
  if (dr.offsetDays || dr.offsetMonths || dr.offsetPeriods || dr.mtd) return null;
  if (dr.lastNDays) return { ...dr, offsetDays: dr.lastNDays };
  if (dr.calendarMonths) return { ...dr, offsetMonths: dr.calendarMonths };
  if (dr.start && dr.end) {
    const days = Math.round((Date.parse(dr.end) - Date.parse(dr.start)) / 86_400_000) + 1;
    return days > 0 ? { ...dr, offsetDays: days } : null;
  }
  return null;
}

/**
 * The code-built "required companion" calls a replan adds beside the
 * planner's targeted ones (readout RC5). Structural, from the executed calls'
 * shape and the semantic layer — never from the question's wording:
 *   - baseline: a ranked breakdown of a non-additive measure (a rate, a share,
 *     an average) gets the same call with no dimension — the store-wide figure
 *     the "best X" is judged against;
 *   - share: a split on sales gets its declared customer-count companion
 *     (SHARE_COMPANIONS);
 *   - offsets: with an RCA investigation, every windowed call with no
 *     prior-window twin gets one, and the primary metric is broken down by the
 *     dimension holding the largest move against the total, over both windows.
 * Calls that already ran are left out; at most `max`.
 */
export function requiredCompanions(
  gathered: Pick<MetricResult, "call" | "status" | "series" | "value" | "label">[],
  investigation: InvestigationLike | null | undefined,
  isAdditive: (r: Pick<MetricResult, "call" | "status" | "series" | "value" | "label">) => boolean,
  max = 3,
  exists: (table: string, metric: string) => boolean = (t, m) => !!metricDef(t, m),
): { call: CompanionCall; why: string }[] {
  const ran = new Set(gathered.map((g) => JSON.stringify(g.call)));
  const out: { call: CompanionCall; why: string }[] = [];
  const add = (call: CompanionCall, why: string) => {
    const k = JSON.stringify(call);
    if (ran.has(k) || out.some((o) => JSON.stringify(o.call) === k)) return;
    out.push({ call, why });
  };
  const ok = gathered.filter((g) => g.status === "ok" && g.call && g.call.table !== "derived" && g.call.metric);
  for (const g of ok) {
    const dims = (g.call.dimension ?? []).filter((d) => !isDateAxis(d));
    if (dims.length && Array.isArray(g.series) && g.series.length > 1 && !isAdditive(g)) {
      const { dimension: _d, topKByChange: _t, includeZeros: _z, populationFilters: _p, ...rest } = g.call;
      add(rest as CompanionCall, `baseline: ${g.call.table}.${g.call.metric} across all ${dims.join(", ")} (the store-wide figure a ranked rate is judged against)`);
    }
    for (const pair of SHARE_COMPANIONS) {
      if (pair.from.table !== g.call.table || pair.from.metric !== g.call.metric) continue;
      if (pair.from.needsDimension && !(g.call.dimension ?? []).length) continue;
      for (const c of pair.add) {
        if (!exists(c.table, c.metric)) continue;
        const call: CompanionCall = { table: c.table, metric: c.metric, ...(g.call.dateRange ? { dateRange: g.call.dateRange } : {}), ...(c.sameDimension && g.call.dimension ? { dimension: g.call.dimension } : {}) };
        add(call, `share: ${c.table}.${c.metric} beside ${g.call.table}.${g.call.metric} (the customer-count reading of a sales share)`);
      }
    }
  }
  if (investigation?.totalDelta) {
    for (const g of ok) {
      const prior = priorWindow(g.call.dateRange);
      if (!prior) continue;
      const hasTwin = gathered.some((x) => x.call?.table === g.call.table && x.call?.metric === g.call.metric && JSON.stringify(x.call.dimension ?? []) === JSON.stringify(g.call.dimension ?? []) && JSON.stringify(x.call.dateRange) === JSON.stringify(prior));
      if (!hasTwin) add({ ...g.call, dateRange: prior }, `offsets: ${g.call.table}.${g.call.metric} over the prior window`);
    }
    const total = investigation.totalDelta.delta;
    const primary = ok.find((g) => !(g.call.dimension ?? []).length && g.call.dateRange && priorWindow(g.call.dateRange));
    if (primary && Number.isFinite(total) && total !== 0) {
      let best: { dim: string; size: number } | null = null;
      for (const d of investigation.dimensionsScanned ?? []) {
        if (/ inside /.test(d.dimension)) continue;
        for (const c of d.topContributors ?? []) {
          if (Math.sign(c.delta) === Math.sign(total)) continue;
          if (!best || Math.abs(c.delta) > best.size) best = { dim: d.dimension, size: Math.abs(c.delta) };
        }
      }
      const table = SEMANTIC_LAYER.tables[primary.call.table];
      if (best && (!table || table.dimensions.includes(best.dim))) {
        const by = { ...primary.call, dimension: [best.dim] };
        add(by, `offsets: ${primary.call.metric} by ${best.dim} (what moved against the total), this window`);
        add({ ...by, dateRange: priorWindow(primary.call.dateRange)! }, `offsets: ${primary.call.metric} by ${best.dim}, the prior window`);
      }
    }
  }
  return out.slice(0, max);
}

// ── Safe drops ───────────────────────────────────────────────────────────────

/** Remove the flagged sentences of drop-class rules where issue-check.ts dropSafety holds. */
export function applySafeDrops(
  result: AskResult,
  flags: RuleScore[],
  caps: BrandCapabilities | null | undefined,
  book: Rulebook = RULEBOOK,
  /** The investigation's lever readings: a definite one is the replacement close (capability-honesty.ts leverClose). */
  levers?: LeverReading[],
): { result: AskResult; dropped: string[] } {
  const byId = new Map(book.rules.map((r) => [r.id, r]));
  const paras = answerUnits(result.answer);
  const removed = new Set<string>();
  const dropped: string[] = [];
  for (const f of flags) {
    const r = byId.get(f.rule);
    if (!r || f.route !== "answer" || !f.sentence || f.sentence === "table") continue;
    if (removed.has(f.sentence)) continue;
    const s: IssueScore = { issue: f.rule, p: f.p, threshold: f.threshold, action: r.drop ? "drop" : "revise", sentence: f.sentence, sentenceP: f.sentenceP, text: f.evidence };
    if (dropSafety(s, paras, result, book.pointerMin).safe) {
      removed.add(f.sentence);
      dropped.push(f.rule);
    }
  }
  if (!removed.size) return { result, dropped };
  const out: AskResult = { ...result, answer: withoutUnits(result.answer, paras, removed) };
  const ADVICE = new Set(["advice_missing_data", "invented_specifics", "generic_next_step"]);
  const droppedAction = dropped.some((d) => ADVICE.has(d)) || paras.flat().some((u) => u.id && removed.has(u.id) && isActionSentence(u.text));
  if (droppedAction && !hasActionSentence(out.answer)) {
    const close = groundedClose({ ...out, ...(levers?.length ? { levers } : {}) }, caps);
    if (close && !paras.flat().some((u) => u.id && removed.has(u.id) && u.text === close)) out.answer = withClose(out.answer, close);
  }
  return { result: out, dropped };
}

// ── Skips ────────────────────────────────────────────────────────────────────

export interface RulebookInput extends RulebookStateInput {
  mode: RulebookMode;
  /** "first" after the first finalize; "after-replan" after the replanned answer's finalize. */
  phase: "first" | "after-replan";
  /** after-replan: the pre-replan answer and its record, to compare against and to fall back to. */
  prior?: { result: AskResult; record: RulebookRecord } | null;
  /** The question's spend so far and ASK_QUESTION_BUDGET_CENTS — recorded; corrections do not draw on it (fix 4). */
  spentCents: number;
  budgetCents: number;
  /** ASK_CORRECTION_BUDGET_CENTS (rulebook-config.ts correctionBudgetCents): the corrections' own budget. Absent → the config's. */
  correctionBudgetCents?: number;
  /** What corrections already spent this question before this run (after a replan: the replan's planner and re-compose). */
  correctionSpentCents?: number;
  /**
   * The request's clock. `idleMs` = time since the last graph node finished
   * (what ASK_REQUEST_DEADLINE_MS, `budgetMs`, measures); absent → `elapsedMs`
   * stands in for it (callers that only know the total).
   */
  clock: { elapsedMs: number; budgetMs: number; idleMs?: number } | null;
  turnSkip: string | null;
}

/** What is left of the idleness budget now: the clock's reading, less the time this run has spent since it was read. */
export function remainingMs(clock: RulebookInput["clock"], sinceMs = 0): number {
  if (!clock) return Number.POSITIVE_INFINITY;
  return clock.budgetMs - (clock.idleMs ?? clock.elapsedMs) - sinceMs;
}

/**
 * Why the check cannot run, or null. No budget test: the check is exempt
 * (correctionSkip holds the budget). The deadline test needs the rest of the
 * idleness budget to cover the check's worst case — its margin or the Jev
 * timeout, whichever is longer.
 */
export function rulebookSkip(input: RulebookInput, book: Rulebook, jevReady: () => string | null, jevTimeoutMs: number = JEV_RULEBOOK_TIMEOUT_MS): string | null {
  if (input.mode === "off") return "off";
  if (input.turnSkip) return input.turnSkip;
  if (!input.result.answer?.trim()) return "empty answer";
  if (remainingMs(input.clock) < Math.max(book.deadlineMarginMs.check, jevTimeoutMs)) return "near the deadline";
  return jevReady();
}

/**
 * Why a correction (a revision round or the replan) cannot run, or null.
 * `spent` = what corrections have spent so far (never the question's main
 * spend: ASK_CORRECTION_BUDGET_CENTS is their own budget, fix 4).
 * `sinceMs` = time this run already took.
 */
export function correctionSkip(kind: "revise" | "replan", input: RulebookInput, spent: number, book: Rulebook, sinceMs = 0): string | null {
  const est = kind === "revise" ? book.reviseEstimateCents : book.replanEstimateCents;
  const budget = input.correctionBudgetCents ?? correctionBudgetCents();
  if (spent + est > budget) return `correction budget (${spent.toFixed(2)}¢ + ~${est}¢ > ${budget}¢)`;
  const margin = kind === "revise" ? book.deadlineMarginMs.revise : book.deadlineMarginMs.replan;
  if (remainingMs(input.clock, sinceMs) < margin) return "near the deadline";
  return null;
}

// ── The record ───────────────────────────────────────────────────────────────

export interface RulebookRecord {
  version: string;
  mode: RulebookMode;
  phase: "first" | "after-replan";
  outcome:
    | "skipped"
    | "clean"
    | "flagged" // shadow, or a log-only flag: answer unchanged
    | "revised"
    | "revise-rejected"
    | "revise-skipped"
    | "replan" // a replan was requested; the graph runs it
    | "replan-skipped"
    | "replan-kept"
    | "replan-rejected"
    | "failed";
  skipped?: string;
  /** Every rule's probability, route and pointer — for threshold tuning. */
  scores?: Record<string, { p: number; route: RuleRoute; flagged: boolean; s?: string | null }>;
  flags: RuleScore[];
  /** The router's decision (in shadow: what it WOULD have done). */
  decision?: RulebookDecision;
  /** What was done: revise / replan / drops — absent in shadow. */
  action?: string;
  dropped?: string[];
  revision?: { accepted: boolean; why?: string; before?: number; after?: number; recheck?: Record<string, number>; rounds?: RevisionRound[]; skipped?: string };
  /** Code-built lines a failed rule removed after the revision rounds. */
  droppedLines?: string[];
  /** The replan's code-built companion calls (answer+planner). */
  companions?: string[];
  /** What corrections cost this run (revisions + re-checks), cents — against ASK_CORRECTION_BUDGET_CENTS. */
  correctionCents?: number;
  replan?: { accepted?: boolean; why?: string; missing?: string; before?: number; after?: number };
  /** Jev requests this phase made (batches + re-check). */
  jevRequests: number;
  /** Which checker answered each scoring in order ("jev" | "fallback"), and why Jev did not, when it did not. */
  checkers?: ("jev" | "fallback")[];
  jevFailure?: string;
  /** Why no checker could judge (Jev and the fallback both failed): the answer ships unchanged. */
  checkFailure?: string;
  ms: number;
  cents: number;
}

const centsOf = (rows: LlmUsage[]) => summarizeUsage(rows).estimatedCostCents;

export interface RulebookDeps {
  ask?: typeof askJev;
  revise?: (prompt: string) => Promise<{ text?: string; usage?: LlmUsage }>;
  book?: Rulebook;
  /** The checker when Jev fails (default: one flash-lite call); null = no fallback. */
  fallbackCheck?: FallbackChecker | null;
  /** Rebuilds a flagged code-built line from the executed rows (graph.ts); absent → flagged lines are kept, or dropped if they still fail. */
  rebuildCodeLine?: CodeLineRebuilder;
  /** The Jev request's timeout (JEV_RULEBOOK_TIMEOUT_MS). */
  jevTimeoutMs?: number;
}

export interface RulebookOutcome {
  result: AskResult;
  record: RulebookRecord;
  usage: LlmUsage[];
  /** Set when the graph should run the one targeted replan. */
  replan?: { missing: string; rules: string[] };
}

/** One Jev pass over the rules (batched if needed). Null when Jev made no call; `failed` when it failed. */
// ── The fallback checker (founder, 6-Oct-2026: Jev is the checker; a failed Jev request falls back) ──

/** The fallback's model: flash-lite, structured output. */
export const RULEBOOK_FALLBACK_MODEL = process.env.ASK_RULEBOOK_FALLBACK_MODEL?.trim() || "gemini-3.5-flash-lite";
/**
 * Flash-lite answers yes / no, not a graded probability: a "broken" verdict maps
 * to FALLBACK_P_YES (above every rule's threshold, 0.25–0.9), "not broken" to
 * FALLBACK_P_NO (below every one), so the router reads it exactly as a Jev score.
 */
export const FALLBACK_P_YES = 0.95;
export const FALLBACK_P_NO = 0.05;
/** The fallback's prompt is clipped here so one call stays near 0.2¢ (≈5k input tokens at flash-lite prices). */
export const FALLBACK_PROMPT_CHARS = 17_000;
export const FALLBACK_MAX_OUTPUT_TOKENS = 1024;

/** A checker reply in Jev's own shape (JevReply): the router does not care which checker answered. */
export type CheckerReply = { answers: Record<string, JevAnswer>; usage: LlmUsage } | { answers?: undefined; usage?: LlmUsage; error: string };
export type FallbackChecker = (prompt: string, node: string) => Promise<CheckerReply>;

export const FALLBACK_SCHEMA = {
  type: "object",
  properties: {
    broken: {
      type: "array",
      description: "Only the rules the answer breaks. A rule not listed is not broken.",
      items: {
        type: "object",
        properties: {
          rule: { type: "string" },
          unit: { type: "string", description: "S1…Sn, 'table', or 'none'" },
          evidence: { type: "string", description: "at most 20 words" },
        },
        required: ["rule", "unit"],
      },
    },
  },
  required: ["broken"],
};

/**
 * The fallback prompt: the same inputs Jev reads (the question, the numbered
 * units with locked lines marked, compact facts, the rule definitions), clipped.
 */
export function fallbackPrompt(state: Record<string, unknown>, rules: Rule[], hasTable: boolean): string {
  const units = (state.answer_sentences ?? {}) as Record<string, string>;
  const locked = new Set((state.locked_lines ?? []) as string[]);
  const ruleLines = rules.map((r) => `- ${r.id}: ${r.check.q} BROKEN when: ${clip(r.check.yes, 160)}`);
  const facts = Object.fromEntries(Object.entries(state).filter(([k]) => !["answer_sentences", "locked_lines", "question"].includes(k)));
  const head = [
    "You check a store owner's analytics answer against a RULEBOOK. For each rule, decide whether the answer breaks it, judging only from the FACTS.",
    `List ONLY the broken rules, each with the unit that breaks it (S1…Sn${hasTable ? ", 'table'" : ""}, or 'none') and at most 20 words of evidence. LOCKED units are added by code.`,
    `QUESTION: ${String(state.question ?? "")}`,
    `ANSWER UNITS:\n${Object.entries(units).map(([id, t]) => `${id}${locked.has(id) ? " (LOCKED)" : ""}: ${clip(t, 400)}`).join("\n")}`,
    `RULES:\n${ruleLines.join("\n")}`,
  ].join("\n\n");
  return `${head}\n\nFACTS: ${clip(JSON.stringify(facts), Math.max(2000, FALLBACK_PROMPT_CHARS - head.length))}`;
}

/** The fallback's reply as Jev answers: noul = FALLBACK_P_YES / NO, the pointer as a choice. */
export function fallbackAnswers(body: unknown, rules: Rule[], sentences: Record<string, string>): Record<string, JevAnswer> | null {
  const list = (body as { broken?: unknown })?.broken;
  if (!Array.isArray(list)) return null;
  const broken = new Map<string, string>();
  for (const b of list as { rule?: unknown; unit?: unknown }[]) {
    if (typeof b?.rule === "string") broken.set(b.rule.trim(), typeof b.unit === "string" ? b.unit.trim().replace(/^\[|\]$/g, "") : "none");
  }
  const out: Record<string, JevAnswer> = {};
  for (const r of rules) {
    const at = broken.get(r.id);
    out[r.id] = { noul: at !== undefined ? FALLBACK_P_YES : FALLBACK_P_NO };
    out[`${r.id}__where`] = { probabilities: at && (at in sentences || at === "table") ? { [at]: 1, none: 0 } : { none: 1 } };
  }
  return out;
}

/** The default fallback: one flash-lite call with the structured output. Never throws. */
async function geminiFallbackCheck(prompt: string, node: string): Promise<CheckerReply> {
  try {
    const response = await ai.models.generateContent({
      model: RULEBOOK_FALLBACK_MODEL,
      contents: [{ role: "user", parts: [{ text: prompt }] }],
      config: { responseMimeType: "application/json", responseSchema: FALLBACK_SCHEMA, temperature: 0, maxOutputTokens: FALLBACK_MAX_OUTPUT_TOKENS },
    });
    const usage = usageFromResponse(node, RULEBOOK_FALLBACK_MODEL, response);
    let body: unknown;
    try {
      body = JSON.parse(response.text ?? "");
    } catch {
      return { error: "unparseable fallback reply", ...(usage ? { usage } : {}) };
    }
    // the parse to Jev answers happens in score(), which knows the rules and units
    return { answers: { __fallback_body: { choice: JSON.stringify(body) } }, usage: usage! };
  } catch (err) {
    return { error: clip(String((err as Error)?.message ?? err), 160) };
  }
}

async function score(
  ask: typeof askJev,
  state: Record<string, unknown>,
  sentences: Record<string, string>,
  rules: Rule[],
  hasTable: boolean,
  book: Rulebook,
  node: string,
  usage: LlmUsage[],
  timeoutMs: number = JEV_RULEBOOK_TIMEOUT_MS,
  fallback: FallbackChecker | null = geminiFallbackCheck,
): Promise<{ scores: RuleScore[]; requests: number; checker: "jev" | "fallback"; jevFailure?: string; fallbackCents?: number } | { failed: string }> {
  const batches = ruleBatches(state, sentences, rules, hasTable, book.maxRequestTokens);
  const answers: Record<string, JevAnswer> = {};
  let requests = 0;
  let jevFailure: string | undefined;
  for (const batch of batches) {
    let reply: Awaited<ReturnType<typeof askJev>>;
    try {
      reply = await ask(state, rulebookQuestions(sentences, batch, hasTable), node, { timeoutMs });
    } catch (err) {
      reply = undefined;
      jevFailure = `jev threw: ${clip(String((err as Error)?.message ?? err), 120)}`;
    }
    if (!reply) {
      jevFailure ??= jevUnavailableReason() ?? "jev unavailable (no key or breaker open)";
      break;
    }
    requests++;
    usage.push(reply.usage);
    if (!reply.answers) {
      jevFailure = "jev request failed (timeout or HTTP error)";
      break;
    }
    Object.assign(answers, reply.answers);
  }
  if (!jevFailure) return { scores: parseRuleScores(answers, sentences, rules), requests, checker: "jev" };

  // Jev failed: the same check, once, on flash-lite (founder, 6-Oct-2026). Never blocks the answer.
  if (!fallback) return { failed: jevFailure };
  const fbNode = `${node}-fallback`;
  const reply = await fallback(fallbackPrompt(state, rules, hasTable), fbNode).catch((err: unknown) => ({ error: clip(String((err as Error)?.message ?? err), 160) }) as CheckerReply);
  if (reply.usage) usage.push({ ...reply.usage, node: fbNode });
  const fallbackCents = reply.usage ? centsOf([reply.usage]) : 0;
  if (!reply.answers) return { failed: `${jevFailure}; fallback failed: ${"error" in reply ? reply.error : "no reply"}` };
  let parsed: Record<string, JevAnswer> | null = null;
  const raw = reply.answers.__fallback_body?.choice;
  if (typeof raw === "string") {
    try {
      parsed = fallbackAnswers(JSON.parse(raw), rules, sentences);
    } catch {
      parsed = null;
    }
  } else parsed = Object.keys(reply.answers).some((k) => rules.some((r) => r.id === k)) ? reply.answers : null; // an injected checker that already speaks Jev's shape
  if (!parsed) return { failed: `${jevFailure}; fallback failed: unparseable fallback reply` };
  return { scores: parseRuleScores(parsed, sentences, rules), requests, checker: "fallback", jevFailure, fallbackCents };
}

/** Full scores rebuilt from a record (the pre-replan answer's), so a rejected replan's fallback can still be corrected. */
export function scoresFromRecord(rec: RulebookRecord | undefined, book: Rulebook = RULEBOOK): RuleScore[] {
  if (!rec) return [];
  if (!rec.scores) return rec.flags;
  const flags = new Map(rec.flags.map((f) => [f.rule, f]));
  const byId = new Map(book.rules.map((r) => [r.id, r]));
  return Object.entries(rec.scores).map(
    ([rule, v]) => flags.get(rule) ?? { rule, route: v.route, p: v.p, threshold: byId.get(rule)?.threshold ?? 0.5, flagged: v.flagged, sentence: v.s ?? null, sentenceP: 0, evidence: "" },
  );
}

/** The answer's prose: every paragraph that is not a code-built line or the data-as-of note (what the line builders read). */
const proseOf = (text: string) =>
  text
    .split(/\n{2,}/)
    .filter((p) => {
      const pre = codeLinePrefix(p);
      return !(pre && pre !== "Ranked by") && !/^_?Data as of/.test(p.trim());
    })
    .join("\n\n");

/**
 * Run the rulebook on a finished answer. Never throws. In shadow mode the
 * returned result is the input object, untouched.
 */
export async function runRulebook(input: RulebookInput, deps: RulebookDeps = {}): Promise<RulebookOutcome> {
  const book = deps.book ?? RULEBOOK;
  const ask = deps.ask ?? askJev;
  const t0 = Date.now();
  const usage: LlmUsage[] = [];
  let jevRequests = 0;
  const checkers: ("jev" | "fallback")[] = [];
  let jevFailure: string | undefined;
  let lastCheckFailure: string | undefined;
  const done = (record: Omit<RulebookRecord, "version" | "mode" | "phase" | "ms" | "cents" | "jevRequests">, result: AskResult = input.result, replan?: RulebookOutcome["replan"]): RulebookOutcome => ({
    result,
    usage,
    record: {
      version: book.version,
      mode: input.mode,
      phase: input.phase,
      ...record,
      jevRequests,
      ...(checkers.length ? { checkers: [...checkers] } : {}),
      ...(jevFailure ? { jevFailure } : {}),
      ms: Date.now() - t0,
      cents: centsOf(usage),
    },
    ...(replan ? { replan } : {}),
  });
  // after a replan the pre-replan answer is the fallback whenever the check cannot judge
  const fallback = input.phase === "after-replan" && input.prior ? input.prior.result : input.result;
  const jevTimeoutMs = deps.jevTimeoutMs ?? JEV_RULEBOOK_TIMEOUT_MS;
  // Jev's availability no longer skips the check: score() falls back to flash-lite (founder, 6-Oct-2026)
  const skip = rulebookSkip(input, book, () => null, jevTimeoutMs);
  if (skip) return done({ outcome: "skipped", skipped: skip, flags: [], ...(input.phase === "after-replan" ? { replan: { accepted: false, why: `re-check skipped: ${skip}` } } : {}) }, fallback);

  try {
    const rules = rulesFor(book, !!input.caps);
    let checkFallbackCents = 0;
    const fallbackCheck = deps.fallbackCheck === undefined ? geminiFallbackCheck : deps.fallbackCheck;
    /** The scores for an answer (Jev, else the flash-lite fallback), with the code findings folded in. "failed" when neither could judge. */
    const scoreAnswer = async (result: AskResult, node: string): Promise<{ scores: RuleScore[]; paras: AnswerUnit[][] } | "failed"> => {
      const paras = answerUnits(result.answer);
      const sentences = numberedSentences(paras);
      const state = rulebookState({ ...input, result }, paras);
      const hasTable = Array.isArray(result.tableData) && result.tableData.length > 0;
      const r = await score(ask, state, sentences, rules, hasTable, book, node, usage, jevTimeoutMs, fallbackCheck);
      if ("failed" in r) {
        lastCheckFailure = r.failed;
        return "failed";
      }
      checkers.push(r.checker);
      if (r.jevFailure) jevFailure = r.jevFailure;
      checkFallbackCents += r.fallbackCents ?? 0;
      jevRequests += r.requests;
      return {
        scores: withCodeFindings(r.scores, [...codeFindings(input.investigation, paras), ...tableNameFindings(paras, input.gathered), ...staleWindowFindings(input.question, input.gathered, input.edge)], rules, sentences),
        paras,
      };
    };

    const first = await scoreAnswer(input.result, input.phase === "first" ? "rulebook-check" : "rulebook-recheck");
    // Jev and the fallback both failed: the answer ships unchanged, the failure recorded — never blocked
    if (first === "failed") return done({ outcome: "failed", flags: [], checkFailure: lastCheckFailure }, fallback);
    const firstFallbackCents = checkFallbackCents;
    const scores = first.scores;
    const flags = scores.filter((s) => s.flagged);
    const scoreMap = Object.fromEntries(scores.map((s) => [s.rule, { p: s.p, route: s.route, flagged: s.flagged, ...(s.sentence ? { s: s.sentence } : {}) }]));
    const decision = decide(scores, input.mode, input.phase, book);
    // the ledger row carries the scores and the decision (ask_llm_usage.thought_summary)
    const tag = (extra: Record<string, unknown>) => {
      const row = usage.find((u) => /^rulebook-(?:re)?check(?:-fallback)?$/.test(u.node));
      if (row) row.thoughtSummary = JSON.stringify({ v: book.version, mode: input.mode, phase: input.phase, decision, flags: flags.map((f) => ({ r: f.rule, p: f.p, s: f.sentence, route: f.route, ...(f.source ? { by: f.source } : {}) })), scores: Object.fromEntries(scores.map((s) => [s.rule, s.p])), ...extra }).slice(0, 4000);
    };
    const correcting = input.mode === "answer" || input.mode === "answer+planner";

    // ── after the replan: keep the replanned answer when the rules it targeted no longer fire ──
    // (per rule, fix 4: answer-route flags the re-composed answer still has go to the revision rounds)
    let base = input.result;
    let baseScores = scores;
    let replanRecord: RulebookRecord["replan"] | undefined;
    let outcome: RulebookRecord["outcome"] | undefined;
    if (input.phase === "after-replan") {
      const priorRecord = input.prior?.record;
      const targeted = priorRecord?.decision?.rules ?? [];
      const before = priorRecord ? priorRecord.flags.filter((f) => f.route !== "log").length : Number.POSITIVE_INFINITY;
      const after = routedFlags(scores).length;
      const stillTargeted = flags.filter((f) => targeted.includes(f.rule)).map((f) => f.rule);
      const accepted = !stillTargeted.length;
      replanRecord = { accepted, ...(accepted ? {} : { why: `still flagged: ${stillTargeted.join(", ")}` }), before, after };
      outcome = accepted ? "replan-kept" : "replan-rejected";
      if (!accepted) {
        base = fallback;
        baseScores = scoresFromRecord(priorRecord, book);
      }
      tag({ replanAccepted: accepted });
      if (!correcting || !baseScores.some((f) => f.flagged && f.route === "answer")) {
        return done({ outcome, scores: scoreMap, flags, decision, replan: replanRecord }, base);
      }
    } else {
      if (!flags.length) {
        tag({});
        return done({ outcome: "clean", scores: scoreMap, flags: [], decision });
      }
      if (input.mode === "shadow" || decision.kind === "none") {
        tag({});
        return done({ outcome: "flagged", scores: scoreMap, flags, decision });
      }
      // ── planner route: one targeted replan (the graph runs it, with the companion calls) ──
      if (decision.kind === "replan") {
        const why = correctionSkip("replan", input, input.correctionSpentCents ?? 0, book, Date.now() - t0);
        if (!why) {
          tag({ action: "replan" });
          return done({ outcome: "replan", scores: scoreMap, flags, decision, action: "replan", replan: { missing: decision.missing } }, input.result, { missing: decision.missing!, rules: decision.rules });
        }
        // the replan cannot run: the answer-route flags still get their revision rounds
        if (!flags.some((f) => f.route === "answer")) {
          tag({ action: "none", replanSkipped: why });
          return done({ outcome: "replan-skipped", skipped: why, scores: scoreMap, flags, decision });
        }
        decision.kind = "revise";
        decision.rules = flags.filter((f) => f.route === "answer").map((f) => f.rule);
        delete decision.missing;
      }
    }

    // ── answer route: whole-answer revision rounds, accepted per rule (at most MAX_REVISION_ROUNDS) ──
    const revise = deps.revise ?? geminiRevise;
    const correctionStart = centsOf(usage); // the Jev check itself is exempt from every budget
    // the fallback check counts against the correction budget (it runs even when that budget is spent: it is the check)
    const correctionSpent = () => (input.correctionSpentCents ?? 0) + centsOf(usage) - correctionStart + firstFallbackCents;
    const facts = revisionFacts({ ...input, result: base });
    const context = revisionContext(input);
    const beforeCount = routedFlags(baseScores).length;
    let cur = base;
    let curScores = baseScores;
    let curParas = answerUnits(base.answer);
    const rounds: RevisionRound[] = [];
    let previous: string[] = [];
    let anyKept = false;
    let stopped: string | undefined;
    for (let round = 1; round <= MAX_REVISION_ROUNDS; round++) {
      const fixable = curScores.filter((f) => f.flagged && f.route === "answer");
      if (!fixable.length) break;
      const why = correctionSkip("revise", input, correctionSpent(), book, Date.now() - t0);
      if (why) {
        stopped = why;
        break;
      }
      const roundStart = centsOf(usage);
      const beforeRound = routedFlags(curScores).length;
      const record = (r: Partial<RevisionRound>): RevisionRound => ({ round, before: beforeRound, after: beforeRound, kept: [], undone: [], fixed: [], worse: [], cents: Math.round((centsOf(usage) - roundStart) * 1000) / 1000, ...r });
      let reply: { text?: string; usage?: LlmUsage };
      try {
        reply = await revise(wholeAnswerRevisionPrompt(input.question, curParas, curScores.filter((f) => f.flagged), facts, book, previous, context));
      } catch (err) {
        // Round 6 (s1): a revision call that fails (a Gemini 503) keeps the flags; the retry round may still run,
        // else what was kept so far ships with the safe drops
        stopped = `revision call failed: ${clip(String((err as Error)?.message ?? err), 160)}`;
        logger.warn({ err, question: input.question, round }, "rulebook: a revision call failed");
        rounds.push(record({ undone: [{ id: "-", kept: false, why: stopped }] }));
        continue;
      }
      if (reply?.usage) usage.push(reply.usage);
      stopped = undefined;
      const edits = parseEdits(reply?.text, curParas);
      if (!edits) {
        rounds.push(record({ undone: [{ id: "-", kept: false, why: "unreadable reply" }] }));
        previous = ["the reply was not the JSON asked for"];
        continue;
      }
      const flaggedIds = new Set(curScores.filter((f) => f.flagged && f.sentence).map((f) => f.sentence!));
      const screened = screenEdits(curParas, edits, facts, flaggedIds, cur);
      const replace = new Map<string, string | null>(screened.ok);

      // code-built lines a routed flag points at: rebuilt from the executed rows for the revised prose
      const lines: Record<string, string> = {};
      const byUnit = new Map(curParas.flat().filter((u) => u.id).map((u) => [u.id!, u]));
      const lockedFlagged = [...new Set(curScores.filter((f) => f.flagged && f.route !== "log" && f.sentence && byUnit.get(f.sentence)?.locked).map((f) => f.sentence!))];
      if (lockedFlagged.length && deps.rebuildCodeLine) {
        const draft = buildCandidate(curParas, replace).text;
        const prose = proseOf(draft);
        for (const id of lockedFlagged) {
          const u = byUnit.get(id)!;
          const prefix = codeLinePrefix(u.text);
          if (!prefix) continue;
          let rebuilt: string[] | null = null;
          try {
            rebuilt = deps.rebuildCodeLine(prefix, prose, u.text);
          } catch (err) {
            logger.warn({ err, prefix }, "rulebook: rebuilding a code-built line failed — kept");
          }
          if (rebuilt === null) {
            lines[prefix] = "kept (no builder)";
            continue;
          }
          if (rebuilt.includes(u.text)) {
            lines[prefix] = "same";
            continue;
          }
          const next = rebuilt.filter((l) => !draft.includes(l)).join("\n\n");
          replace.set(id, next || null);
          lines[prefix] = next ? "rebuilt" : "dropped (the rows give no such line now)";
        }
      }
      const edited = new Set(screened.ok.keys());
      if (!replace.size) {
        rounds.push(record({ undone: screened.judged, ...(Object.keys(lines).length ? { lines } : {}) }));
        previous = screened.judged.map((j) => `${j.id}: ${j.why}`);
        continue;
      }
      const cand = buildCandidate(curParas, replace);
      const again = await scoreAnswer({ ...cur, answer: cand.text }, "rulebook-recheck");
      if (again === "failed") {
        stopped = "re-check unavailable";
        rounds.push(record({ undone: [...screened.judged, ...[...edited].map((id) => ({ id, kept: false, why: "re-check unavailable" }))] }));
        break;
      }
      const judged = judgeEdits(curScores, again.scores, cand, edited);
      let nextText = cand.text;
      let nextScores = again.scores;
      if (judged.revert.size) {
        const keep = new Map([...replace].filter(([id]) => !judged.revert.has(id)));
        if (!keep.size) {
          nextText = cur.answer;
          nextScores = curScores;
        } else {
          const merged = buildCandidate(curParas, keep);
          nextText = merged.text;
          const rescored = await scoreAnswer({ ...cur, answer: merged.text }, "rulebook-recheck");
          nextScores = rescored !== "failed" ? rescored.scores : again.scores;
        }
      }
      const kept = [...edited].filter((id) => !judged.revert.has(id));
      const undone = [...screened.judged, ...[...judged.revert].map(([id, why]) => ({ id, kept: false, why }))];
      anyKept = anyKept || nextText !== cur.answer;
      rounds.push(record({ after: routedFlags(nextScores).length, kept, undone, fixed: judged.fixed, worse: judged.worse, ...(Object.keys(lines).length ? { lines } : {}), cents: Math.round((centsOf(usage) - roundStart) * 1000) / 1000 }));
      previous = undone.map((j) => `${j.id}: ${j.why}`);
      cur = { ...cur, answer: nextText };
      curScores = nextScores;
      curParas = answerUnits(nextText);
    }

    // code-built lines a routed rule still fails on after the rounds: dropped (never Returns / Settling / Ranked by)
    const droppedLines: string[] = [];
    if (rounds.length) {
      const units = new Map(curParas.flat().filter((u) => u.id).map((u) => [u.id!, u]));
      const gone = new Set<string>();
      for (const f of curScores) {
        if (!f.flagged || f.route !== "answer" || !f.sentence) continue;
        const u = units.get(f.sentence);
        const pre = u?.locked ? codeLinePrefix(u.text) : null;
        if (!u || !pre || !DROPPABLE_LINES.has(pre) || gone.has(u.id!)) continue;
        gone.add(u.id!);
        droppedLines.push(`${pre} (${f.rule} ${f.p})`);
      }
      if (gone.size) {
        cur = { ...cur, answer: withoutUnits(cur.answer, curParas, gone) };
        curParas = answerUnits(cur.answer);
        curScores = curScores.filter((f) => !(f.sentence && gone.has(f.sentence)));
        anyKept = true;
      }
    }
    // drop-class rules still flagged: the safe drops, as before
    const drops = applySafeDrops(cur, curScores.filter((f) => f.flagged && f.route === "answer"), input.caps, book, input.investigation?.levers);
    const correctionCents = Math.round((correctionSpent() - (input.correctionSpentCents ?? 0)) * 1000) / 1000;
    const last = rounds.at(-1);
    const recheck = Object.fromEntries(curScores.map((s) => [s.rule, s.p]));
    const revision = {
      accepted: anyKept,
      ...(anyKept ? {} : { why: stopped ?? (last?.undone.map((u) => u.why).filter(Boolean).slice(0, 3).join("; ") || "nothing kept") }),
      before: beforeCount,
      after: routedFlags(curScores).length,
      ...(rounds.length ? { recheck, rounds } : {}),
      ...(stopped ? { skipped: stopped } : {}),
    };
    tag({ action: "revise", revisionAccepted: anyKept, rounds: rounds.length, ...(stopped ? { reviseSkipped: stopped } : {}) });
    const finalOutcome: RulebookRecord["outcome"] = outcome ?? (anyKept ? "revised" : rounds.length ? "revise-rejected" : "revise-skipped");
    return done(
      {
        outcome: finalOutcome,
        ...(stopped && !rounds.length ? { skipped: stopped } : {}),
        scores: scoreMap,
        flags,
        decision,
        action: rounds.length ? "revise" : "drops",
        revision,
        ...(replanRecord ? { replan: replanRecord } : {}),
        ...(drops.dropped.length ? { dropped: drops.dropped } : {}),
        ...(droppedLines.length ? { droppedLines } : {}),
        correctionCents,
      },
      drops.result,
    );
  } catch (err) {
    logger.warn({ err, question: input.question }, "rulebook: failed — the answer ships as finalize built it");
    return done({ outcome: "failed", flags: [] }, fallback);
  }
}
