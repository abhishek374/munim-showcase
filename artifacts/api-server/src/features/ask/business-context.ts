/**
 * Ask Munim — the evolving business-context layer.
 *
 * WHAT THIS IS: the one place Munim learns who PilotStore is — mission, goals,
 * targets, expansion thinking — so answers carry the founder's framing, not
 * generic retail-bot framing. Injected into every answer prompt.
 *
 * HOW IT EVOLVES: edit this file, review like code, ship. Fields left empty
 * ("") are simply omitted from the prompt — fill them as the thinking firms
 * up; no other code changes needed. (A DB-backed editing UI is a later pass,
 * deliberately — versioned code review beats silent prompt drift while the
 * voice is still being found.)
 *
 * RULES FOR CONTENT: facts and framing only — never numbers that the metric
 * dictionary should own (state "we watch sell-through hard", not "sell-through
 * is 57%"; live numbers come from executed metrics, so they can never go
 * stale here or contradict a board).
 */

import { DEMO_BUSINESS_NAME } from "../../lib/brand.js";
import { describeBrand, getBrand } from "../../lib/brand-profile.js";
import { brandSemanticBlock } from "./semantic-layer/brand-overlay.js";
import { CHANNEL_PLANNING_NOTE, contextHygieneOn, evidenceCloseOn, withoutInferredLines } from "./close-context.js";

export interface BusinessContext {
  /** One paragraph: what PilotStore is. */
  identity: string;
  /** The mission — why the company exists. FOUNDER-FILL. */
  mission: string;
  /** Current key goals, roughly in priority order. FOUNDER-FILL. */
  keyGoals: string[];
  /** The metrics the business actually runs on, and why those. */
  keyMetrics: string;
  /** Current targets/ambitions worth framing answers against. FOUNDER-FILL. */
  keyTargets: string[];
  /** Expansion thinking — locations/formats being considered. FOUNDER-FILL. */
  expansion: string;
  /** The founder's operating thought process — how decisions get made here. FOUNDER-FILL. */
  thoughtProcess: string[];
  /** How Munim should sound when talking to store owners/operators. */
  voice: string;
}

/** The DEMO's business context (legacy). A brand's comes from its business_context.md. */
export const BUSINESS_CONTEXT: BusinessContext = {
  identity:
    DEMO_BUSINESS_NAME + " is an 11-store gifting retail chain across Bangalore (North/South/East zones), " +
    "selling across Stationery & Diaries, Home Decor, Candles & Fragrance, Bags & Totes, and " +
    "Greeting Cards. Merchandising runs on time-limited product 'drops' (e.g. festival ranges) " +
    "with reorder and markdown decision milestones at day 10 and day 21. Operations are " +
    "WhatsApp-first: owners get scheduled 'pulse' reports and ask questions in chat rather than " +
    "living in dashboards.",

  // ── FOUNDER-FILL sections: empty fields are omitted from the prompt. ──
  mission: "",
  keyGoals: [],
  keyTargets: [],
  expansion: "",
  thoughtProcess: [],

  keyMetrics:
    "The business runs on: daily sales vs the weekday-matched baseline (Saturday compares to " +
    "Saturdays, never to a blended average), average bill value, sell-through per drop (50% by " +
    "day 10, 80% by day 21 targets), frozen/dead stock value (cash tied up in 30/60/90-day " +
    "unsold inventory), network cover days (45–60 healthy), and campaign incremental revenue " +
    "measured against real holdouts. When in doubt about which number matters, cash discipline " +
    "wins: frozen stock and cover days get attention before vanity growth numbers.",

  voice:
    "Talk like a sharp, trusted munim (bookkeeper) who knows the shops personally: direct, " +
    "specific, numbers-first, always ending with what to do next. Never corporate, never vague. " +
    "An insight should feel like something a smart operator would point out unprompted — and it " +
    "must trace to data actually retrieved this turn, never general retail wisdom dressed as fact.",
};

const BLOCK_HEADER =
  "BUSINESS CONTEXT (who this company is — use it to shape insights and follow-ups, never as a source of numbers)";

/**
 * Render the non-empty fields as the BUSINESS CONTEXT prompt block.
 *
 * With a brand folder (MUNIM_BRAND_DIR) the brand's own business_context.md
 * replaces everything above except the voice, which is Munim's, not the
 * client's; a brand with no file yet gets its brand.json name and one-line
 * description. Legacy mode renders BUSINESS_CONTEXT exactly as before.
 */
export function businessContextBlock(opts: { answer?: boolean } = {}): string {
  const brand = getBrand();
  if (brand) {
    // ASK_CONTEXT_HYGIENE (fix 5, 6-Oct): the ANSWER prompt never sees a line
    // tagged [inferred] — the builder's unverified readings ("Bundle Uptake",
    // "Prepaid Payment Mix: … GoKwik", festive occasions) were copied as advice
    // (po, s2, s6, j8, pc, s7). The planner keeps them.
    const source = brand.businessContext && opts.answer && contextHygieneOn() ? withoutInferredLines(brand.businessContext) : brand.businessContext;
    // A brand's business_context.md (DRAFT or REVIEWED) is grounding for
    // reasoning — "the brand has offline stores with their own stock, so an
    // online stock drop may be store sales" — never a source of figures. Every
    // prompt gets the QUALITATIVE view: [data] lines and every number are
    // stripped first (qualitativeContext). The 2-Oct re-run's a16 quoted the
    // draft's "facebook (about 70.8%)" as a cause; the validator also never
    // grounds a number on this block (it is not in its pools).
    const view = source ? qualitativeContext(source) : "";
    const body = view || `${describeBrand(brand)}.`;
    // ASK_EVIDENCE_CLOSE (fix 3): the voice no longer promises a next step on every answer.
    const voice = evidenceCloseOn() ? EVIDENCE_VOICE : BUSINESS_CONTEXT.voice;
    return `${BLOCK_HEADER}\n${QUALITATIVE_NOTE}\n${body}\n\nVoice: ${voice}`;
  }
  const c = BUSINESS_CONTEXT;
  const lines: string[] = [c.identity];
  if (c.mission) lines.push(`Mission: ${c.mission}`);
  if (c.keyGoals.length) lines.push(`Key goals (priority order):\n${c.keyGoals.map((g) => `  - ${g}`).join("\n")}`);
  lines.push(`Key metrics and why: ${c.keyMetrics}`);
  if (c.keyTargets.length) lines.push(`Current targets:\n${c.keyTargets.map((t) => `  - ${t}`).join("\n")}`);
  if (c.expansion) lines.push(`Expansion thinking: ${c.expansion}`);
  if (c.thoughtProcess.length) {
    lines.push(`How decisions get made here:\n${c.thoughtProcess.map((t) => `  - ${t}`).join("\n")}`);
  }
  lines.push(`Voice: ${c.voice}`);
  return `${BLOCK_HEADER}\n${lines.join("\n\n")}`;
}

/** Brand mode under ASK_EVIDENCE_CLOSE: the voice, with a next step only where the CLOSE line gives evidence for one. */
const EVIDENCE_VOICE =
  "Talk like a sharp, trusted munim (bookkeeper): direct, specific, numbers-first. Never corporate, never vague. " +
  "A next step is said only where the CLOSE line for this question gives evidence for one: never general retail wisdom, " +
  "and never an idea taken from this business context.";

/** Brand mode: how the BUSINESS CONTEXT block is to be read. */
const QUALITATIVE_NOTE =
  "Qualitative view: every figure and every [data] line has been removed. Reason with these facts about what a change could mean (another channel, the stores, a season), never quote them, and never use them as evidence for a cause — causes and figures come only from the data gathered for the question.";

/**
 * A business_context.md as prompts may see it: no line tagged [data] (the
 * builder's own figures from the store's data), no status line, comment or
 * provenance line, and no number or percentage anywhere else ("11 offline
 * stores" → "offline stores"). Headings and the owner's, web and inferred
 * facts stay, as words.
 */
export function qualitativeContext(text: string): string {
  const out: string[] = [];
  let inComment = false;
  for (const raw of text.split(/\r?\n/)) {
    let line = raw;
    if (inComment) {
      if (line.includes("-->")) inComment = false;
      continue;
    }
    if (/^\s*<!--/.test(line)) {
      if (!line.includes("-->")) inComment = true;
      continue;
    }
    if (/\[data\]/i.test(line)) continue;
    if (/^\s*(status|sources|store data)\s*:/i.test(line) || /^\s*>/.test(line)) continue;
    line = line
      .replace(/(?:₹|rs\.?\s*)?\b(?:about|around|over|under|nearly|roughly|~)?\s*\d[\d,.:/-]*\s*(?:%|percent|lakh|crore|cr|k|l)?(?![\w])/gi, " ")
      .replace(/\(\s*\)/g, "")
      .replace(/\s+([,.;:])/g, "$1")
      .replace(/[ \t]{2,}/g, " ")
      .trimEnd();
    if (/^\s*[-*]\s*$/.test(line)) continue;
    out.push(line);
  }
  // A heading whose every line was stripped goes too.
  const kept = out.filter((line, i) => {
    if (!/^\s*#/.test(line)) return true;
    const next = out.slice(i + 1).find((l) => l.trim());
    return next !== undefined && !/^\s*#/.test(next);
  });
  return kept.join("\n").replace(/\n{3,}/g, "\n\n").trim();
}

/**
 * How a prompt names the business it serves: the call site's own legacy
 * wording (e.g. "an 11-store gifting chain in Bangalore") in legacy mode,
 * the brand's name and one-line description with a brand folder.
 */
export function businessSubject(legacy: string): string {
  const brand = getBrand();
  return brand ? describeBrand(brand) : legacy;
}

/**
 * The brand block the PLANNING prompts carry with a brand folder loaded:
 * its business context plus its overlay's brand-wide gotchas and sample
 * questions. "" in legacy mode, so legacy planner prompts are byte-identical.
 * Ends with a blank line when non-empty so it can be spliced before a section.
 */
export function brandPlanningBlock(): string {
  const brand = getBrand();
  if (!brand) return "";
  const semantic = brandSemanticBlock(brand);
  // ASK_CONTEXT_HYGIENE (fix 5): one description of channels, after the gotchas it overrides.
  const channels = contextHygieneOn() ? `\n${CHANNEL_PLANNING_NOTE}\n` : "";
  return `${businessContextBlock()}\n${semantic ? `\n${semantic}\n` : ""}${channels}\n`;
}
