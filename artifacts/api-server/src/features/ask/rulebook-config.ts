/**
 * The Ask rulebook's flags, its loader and its prompt block (5-Oct-2026,
 * founder design; rulebook.ts runs the check and the router).
 *
 * ONE file, ask-rulebook.v1.json, is both the answer model's instructions
 * (rulebookPromptBlock, in the static part of the answer system prompt) and
 * Jev's checklist (rulebook.ts rulebookQuestions) — the prompt and the
 * checker read the same rule objects, so they cannot drift.
 *
 * Flags (kept OUT of config.ts on purpose: another workstream owns that file
 * this week; graph.ts and pipeline-steps.ts import them from here):
 *
 *   ASK_RULEBOOK = off | shadow | answer | answer+planner   (any other value: off)
 *     off            the node is not visited; the prompt is byte-identical to before.
 *     shadow (dev)   one Jev check after finalize; per-rule probability, route
 *                    and what the router WOULD do go on result.review.rulebook
 *                    and the "rulebook-check" ledger row; the answer and the
 *                    prompt are unchanged.
 *     answer         the rulebook joins the answer prompt; flagged answer-route
 *                    rules get a whole-answer revision, accepted per rule and
 *                    re-checked, with one retry round (MAX_REVISION_ROUNDS).
 *     answer+planner as answer, and flagged planner-route rules first get ONE
 *                    targeted replan ("missing: X" plus code-built companion
 *                    calls); the answer-route flags left after it get the
 *                    revision rounds. Bounded: 1 replan + 2 revisions, never a loop.
 *   ASK_CORRECTION_BUDGET_CENTS (default 3) — the corrections' own budget.
 *   ASK_RULEBOOK_PROMPT = on | off   overrides whether the rulebook joins the
 *                    answer prompt (default: on for answer / answer+planner).
 *   ASK_RULEBOOK_LEGACY_PATCHES = on | off (default on) — the word-list
 *                    patches the rulebook replaces (legacyPatchesOn below).
 *                    Read per call, so an eval arm or a test can switch it.
 *
 * Prod: unset (off). Dev: shadow (fly.intelligence-dev.toml).
 */
import rulebookJson from "./ask-rulebook.v1.json";

export type RulebookMode = "off" | "shadow" | "answer" | "answer+planner";

export function parseRulebookMode(raw: string | undefined): RulebookMode {
  const v = (raw ?? "").trim().toLowerCase().replace(/\s+/g, "");
  if (v === "shadow" || v === "answer") return v;
  if (v === "answer+planner" || v === "answer,planner" || v === "planner") return "answer+planner";
  return "off";
}

export const ASK_RULEBOOK: RulebookMode = parseRulebookMode(process.env.ASK_RULEBOOK);

/** The revision call's model. Unset = GEMINI_MODEL, the answer's own model. */
export const ASK_RULEBOOK_REVISE_MODEL = process.env.ASK_RULEBOOK_REVISE_MODEL?.trim() || undefined;

/**
 * ASK_CORRECTION_BUDGET_CENTS (fix 4, 6-Oct-2026; default 3): the rulebook's
 * corrections — the targeted replan, up to two revision rounds and their Jev
 * re-checks — spend from their OWN budget, never from
 * ASK_QUESTION_BUDGET_CENTS, so a question that used its main budget (round 6
 * r1 at 18.97¢) still gets corrected. Read per call (tests and eval arms set it).
 */
export function correctionBudgetCents(): number {
  const raw = (process.env.ASK_CORRECTION_BUDGET_CENTS ?? "").trim();
  const n = Number(raw);
  return raw && Number.isFinite(n) && n >= 0 ? n : 3;
}

/** At most this many revision calls per question: the first, and one retry when answer-route flags remain. Never more. */
export const MAX_REVISION_ROUNDS = 2;

/** Whether the rulebook joins the answer prompt (read per call: tests and eval arms switch it). */
export function rulebookInPrompt(mode: RulebookMode = parseRulebookMode(process.env.ASK_RULEBOOK)): boolean {
  const o = (process.env.ASK_RULEBOOK_PROMPT ?? "").trim().toLowerCase();
  if (o === "on") return true;
  if (o === "off") return false;
  return mode === "answer" || mode === "answer+planner";
}

/**
 * The legacy word-list patches (owner-text.ts, capability-honesty.ts,
 * answer-guard.ts, answer-conventions.ts, derived-query.ts boilerplate) — on
 * unless ASK_RULEBOOK_LEGACY_PATCHES=off. Read per call. Each list names the
 * rule id that replaces it in a comment beside its gate.
 */
export function legacyPatchesOn(): boolean {
  return (process.env.ASK_RULEBOOK_LEGACY_PATCHES ?? "").trim().toLowerCase() !== "off";
}

// ── The rulebook ─────────────────────────────────────────────────────────────

export type RuleRoute = "answer" | "planner" | "log";
export type RuleModes = "brand" | "demo" | "both";

export interface Rule {
  id: string;
  /** The catalogue's issue number (catalogue.md), for the 18 catalogue issues. */
  catalogue?: number;
  name: string;
  /** The plain-language rule — what the answer prompt says. */
  rule: string;
  why: string;
  good: string;
  bad: string;
  /** Jev's yes/no question and criteria. */
  check: { q: string; yes: string; no: string };
  /** The fix, as the revision instruction states it. */
  fix: string;
  /** Planner-route rules: what the replan is told is missing. */
  missing?: string;
  route: RuleRoute;
  /** A flagged sentence may be removed when the revision is rejected or skipped. */
  drop: boolean;
  threshold: number;
  thresholdBasis: { method: string; positives: number; n: number };
  modes: RuleModes;
  practice?: string;
  /** Whether the rule joins the answer prompt. */
  prompt: boolean;
}

export interface Rulebook {
  version: string;
  about?: string;
  pointerMin: number;
  reviseEstimateCents: number;
  replanEstimateCents: number;
  deadlineMarginMs: { check: number; revise: number; replan: number };
  /** Above this estimated size a Jev request is split into rule batches (Jev's limit is 64k). */
  maxRequestTokens: number;
  rules: Rule[];
}

const ROUTES = new Set(["answer", "planner", "log"]);
const MODES = new Set(["brand", "demo", "both"]);

/** The rulebook's problems, or [] when it is sound. */
export function validateRulebook(book: unknown): string[] {
  const errs: string[] = [];
  const b = book as Partial<Rulebook> | null;
  if (!b || typeof b !== "object") return ["not an object"];
  if (typeof b.version !== "string" || !b.version) errs.push("version missing");
  for (const k of ["pointerMin", "reviseEstimateCents", "replanEstimateCents", "maxRequestTokens"] as const) {
    if (typeof b[k] !== "number" || !Number.isFinite(b[k])) errs.push(`${k} missing`);
  }
  const m = b.deadlineMarginMs;
  if (!m || ["check", "revise", "replan"].some((k) => typeof (m as Record<string, unknown>)[k] !== "number")) errs.push("deadlineMarginMs incomplete");
  if (!Array.isArray(b.rules) || !b.rules.length) return [...errs, "no rules"];
  const seen = new Set<string>();
  for (const [i, r] of b.rules.entries()) {
    const at = `rules[${i}]${r?.id ? ` (${r.id})` : ""}`;
    if (!r || typeof r !== "object") {
      errs.push(`${at}: not an object`);
      continue;
    }
    if (!/^[a-z][a-z0-9_]*$/.test(r.id ?? "")) errs.push(`${at}: bad id`);
    if (seen.has(r.id)) errs.push(`${at}: duplicate id`);
    seen.add(r.id);
    for (const k of ["name", "rule", "why", "good", "bad", "fix"] as const) if (typeof r[k] !== "string" || !r[k].trim()) errs.push(`${at}: ${k} missing`);
    if (!r.check || ["q", "yes", "no"].some((k) => typeof (r.check as Record<string, unknown>)[k] !== "string")) errs.push(`${at}: check incomplete`);
    if (!ROUTES.has(r.route)) errs.push(`${at}: route must be answer | planner | log`);
    if (r.route === "planner" && !r.missing) errs.push(`${at}: a planner rule needs 'missing'`);
    if (!MODES.has(r.modes)) errs.push(`${at}: modes must be brand | demo | both`);
    if (typeof r.threshold !== "number" || r.threshold <= 0 || r.threshold >= 1) errs.push(`${at}: threshold must be in (0, 1)`);
    if (!r.thresholdBasis || typeof r.thresholdBasis.method !== "string") errs.push(`${at}: thresholdBasis missing`);
    else if (r.thresholdBasis.positives < 5 && r.threshold !== 0.5) errs.push(`${at}: under 5 positives keeps the 0.5 default`);
    if (typeof r.drop !== "boolean" || typeof r.prompt !== "boolean") errs.push(`${at}: drop / prompt must be booleans`);
  }
  return errs;
}

/** Load and validate; a broken rulebook is a startup error, never a silent no-op. */
export function loadRulebook(book: unknown = rulebookJson): Rulebook {
  const errs = validateRulebook(book);
  if (errs.length) throw new Error(`ask-rulebook: invalid rulebook — ${errs.slice(0, 5).join("; ")}`);
  return book as Rulebook;
}

export const RULEBOOK: Rulebook = loadRulebook();

/** The rules that apply in brand mode (a brand with capabilities.json) or demo mode. */
export function rulesFor(book: Rulebook, brand: boolean): Rule[] {
  return book.rules.filter((r) => r.modes === "both" || r.modes === (brand ? "brand" : "demo"));
}

/**
 * The rulebook as answer-prompt instructions: one line per rule with its bad
 * and good example. Static per version and mode (brand / demo), so it sits in
 * the cacheable prefix of the system prompt.
 */
export function rulebookPromptBlock(brand: boolean, book: Rulebook = RULEBOOK): string {
  const lines = rulesFor(book, brand)
    .filter((r) => r.prompt)
    .map((r) => `- [${r.id}] ${r.rule} Bad: "${r.bad}" Good: "${r.good}"`);
  return [
    `RULEBOOK (${book.version}) — every answer is checked against these rules after it is written; the check names the rule id. Paragraphs starting "Window:", "Convention:", "Counted as:", "Returns:", "Settling:", "Baseline:", "Offsets:", "Checked:" are added by code after you write — never write them yourself.`,
    ...lines,
  ].join("\n");
}
