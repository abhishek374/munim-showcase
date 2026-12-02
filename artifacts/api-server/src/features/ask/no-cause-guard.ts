/**
 * The no-cause guard — a code-level ship gate for a "not an anomaly" verdict.
 *
 * When the anomaly gate has said the premise does not hold (the answer
 * path) or RCA ran only under the deviation policy ("within normal range,
 * but here is what moved"), the prose may DESCRIBE what moved but may not
 * ATTRIBUTE the move to a cause. The judged 14-Sep bank found three
 * deviation answers doing exactly that ("thanks to peak Friendship Day
 * sales", "a natural post-festive normalization following the surge", "the
 * sharp dip vs last week is due to that prior Saturday being a peak
 * pre-festival shopping day") — every one a plausible story for a move the
 * gate had measured as noise.
 *
 * Same posture as stripUnattachableOffers / stripResidualFabrications: pure,
 * sentence-level, deterministic, mutates the result, returns what it
 * removed for result.iterations.stripped. A sentence carrying a causal
 * marker is dropped whole unless the marker starts a trailing clause that
 * can be cut cleanly (", driven by …" / " thanks to …" → the clause goes,
 * the fact stays). Verdict sentences (the ones that say the move is
 * normal / within range / not an anomaly) are never touched, and the answer
 * is never emptied — when every sentence would go, the first stays.
 *
 * A calendar fact is allowed as CONTEXT ("the comparison Saturday was the
 * Friendship Day peak") only when the evidence carries it — that is why
 * the gate now reports the occasion for both windows — but "because of the
 * festival" is still a cause, and goes.
 */
import type { AskResult } from "./ask-service.js";
import type { Investigation } from "./rca-engine.js";
import { localizedSlices, answerNamesSlice, normalVerdictLine, thinScopeCaveat, isThinScope, scopeDenominator, TOTAL_NORMAL_RE } from "./anomaly-gate.js";

/** Markers that introduce an attribution. Word-boundaried, case-insensitive. */
const CAUSAL_MARKERS = [
  "driven (?:entirely |largely |mainly |mostly |primarily )?by",
  "due to",
  "thanks to",
  "because(?: of)?",
  "owing to",
  "as a result of",
  "on the back of",
  "attributable to",
  "attributed to",
  "caused by",
  "the (?:primary |main |key |sole )?(?:driver|cause|reason)(?: of| for| behind| was| is)",
  "reflect(?:s|ing|ed)",
  "explain(?:s|ed|ing)(?: the| this| why)",
  "normali[sz]ation following",
  "following the",
  "(?:in|as) response to",
  "led by",
  "fuell?ed by",
  "boosted by",
  "helped by",
  "hurt by",
  "dragged (?:down )?by",
  "stem(?:s|med|ming) from",
  "trigger(?:s|ed) by",
];
const MARKER_RE = new RegExp(`\\b(?:${CAUSAL_MARKERS.join("|")})\\b`, "i");
/** A marker that opens a trailing clause we can cut without losing the fact. */
const TRAILING_RE = new RegExp(`(,?\\s+(?:—\\s*)?(?:driven (?:entirely |largely |mainly |mostly |primarily )?by|due to|thanks to|because of|owing to|as a result of|on the back of|attributable to|led by|fuell?ed by|boosted by|helped by|hurt by|dragged (?:down )?by|reflecting|following the)\\b.*)$`, "i");
/** Sentences that state the verdict itself — never removed. */
const VERDICT_RE = /\b(within (?:its |the |a )?normal|normal (?:trading )?range|not (?:an )?anomal\w*|no anomaly|noise band|did not (?:crash|spike|drop|fall|surge)|not unusual|within range|insufficient volume|too few|too small)\b/i;

/**
 * A calendar occasion offered AS the reason, without a causal marker. Judged
 * 15-Sep (gate-02): "The window included the Friendship Day peak on August 2,
 * with Candles & Fragrance … recording the highest category volumes" answered
 * "why is it doing so well" with the festival, and no marker fired. The
 * shapes below are the ones that make an occasion the explanation — a window
 * that "included" it, a "post-festival drop", the "conclusion of the peak", a
 * "natural post-festive normalisation", "as the festival ended". Stating the
 * fact alone ("August 2 was Friendship Day", "the comparison Saturday was the
 * Friendship Day peak") matches none of them and stays.
 */
const OCCASION = "(?:festival|festive|fest|holiday|occasion|peak(?:[- ]day)?|rakhi|raksha bandhan|diwali|christmas|onam|pongal|eid|dussehra|navratri|ganesh chaturthi|independence day|republic day|new year|valentine'?s?(?: day)?|mother'?s? day|father'?s? day|friendship day|payday|weekend|long weekend|sale (?:day|week|event)|season)";
const CALENDAR_REASON_PATTERNS = [
  // "the window included the Friendship Day peak", "this period coincided with Rakhi"
  `(?:the |this |that |its |the comparison |the prior |the previous |the current )?(?:window|week|period|day|days|fortnight|month|comparison|baseline|stretch|span|range)\\s+(?:also\\s+|still\\s+)?(?:included|includes|including|contained|contains|covered|covers|captured|captures|coincided with|coincides with|overlapped|overlaps|fell on|falls on|landed on|lands on|straddled|straddles|caught|carried)\\b`,
  // "post-festival drop", "post-Rakhi lull", "the post-event phase"
  `\\bpost-?\\s?(?:${OCCASION}|event)\\b`,
  // "after the festival week", "once the peak passed", "since the holiday"
  `\\b(?:after|since|once|now that)\\s+(?:the |that |this )?${OCCASION}\\b`,
  // "the conclusion of the Friendship Day peak", "the end of the festive week", "the tail of the season"
  `\\b(?:conclusion|end|ending|passing|tail|aftermath|wake|absence|lack|return)\\s+of\\s+(?:the |that |this |a |any )?(?:[A-Z][a-z]+ )?${OCCASION}\\b`,
  // "natural post-festive normalisation", "expected seasonal dip", "typical weekend lift"
  `\\b(?:natural|expected|typical|usual|normal|seasonal|customary)\\s+(?:post-?\\s?\\w+\\s+)?(?:drop|dip|decline|fall|slump|slowdown|softening|cool-?down|come-?down|hangover|lull|correction|normali[sz]ation|surge|lift|uplift|bump|spike|rush)\\b`,
  // "festival effect", "peak-day demand", "holiday rush", "weekend footfall"
  `\\b${OCCASION}\\s+(?:effect|impact|lift|boost|bump|hangover|surge|demand|shopping|rush|pull|tailwind|headwind|momentum|traffic|footfall|buying|spend(?:ing)?|uplift|comedown|slump)\\b`,
  // "as the festival ended", "when the peak faded"
  `\\b(?:as|when|after|once)\\s+(?:the |that |this )?${OCCASION}\\s+(?:ended|passed|wound down|faded|concluded|wrapped|tapered|subsided|eased|rolled off|dropped off|was over)\\b`,
  // "no festival this week", "without a peak day", "with no occasion"
  `\\b(?:no|without (?:a |any )?|with no )${OCCASION}\\b`,
];
const CALENDAR_REASON_RE = new RegExp(`(?:${CALENDAR_REASON_PATTERNS.join("|")})`, "i");
/** A calendar clause that opens after a comma or dash, or with "as/after/with" — cut cleanly, the fact stays. */
const CALENDAR_TRAILING_RE = new RegExp(`(,?\\s+(?:—\\s*)?(?:as|after|with|since|once|now that|given(?: that)?|amid)\\s+(?:the |that |this |a )?(?:[A-Za-z'-]+\\s+){0,4}${OCCASION}\\b.*)$`, "i");

export interface NoCauseStrip {
  field: "answer" | "supportingData";
  sentence: string;
  action: "dropped" | "trimmed";
  /** Which rule fired — a causal marker or a calendar occasion offered as the reason. */
  kind: "causal" | "calendar";
}

/**
 * How the guard applies: "normal" — the gate said the move is within range
 * (the answer path, or RCA under the deviation policy), so no sentence may
 * attribute a cause; "localized" — the total is within range and only the
 * flagged slices are anomalous, so sentences about the flagged slices may
 * narrate freely while sentences about the scope or total (the ones naming
 * no flagged slice) are held to the normal rule (gate-07, final pass: the
 * CCAvenue total, itself normal on 30 attempts, got a confident causal
 * story). Null when the guard does not apply.
 */
export type NoCauseGuardMode = "normal" | "localized" | null;
export function noCauseGuardMode(investigation: Investigation | null | undefined): NoCauseGuardMode {
  if (!investigation?.gate) return null;
  if (investigation.outcome === "not-an-anomaly" || investigation.rcaReason === "deviation") return "normal";
  if (investigation.gate.triage?.verdict === "localized") return "localized";
  return null;
}

/** True when the guard applies to this investigation. */
export function noCauseGuardApplies(investigation: Investigation | null | undefined): boolean {
  return noCauseGuardMode(investigation) !== null;
}

/** A clause opener left dangling once the marker clause after it is cut
 *  ("…last week (2026-08-01), with failed sessions | led by OTP timeouts").
 *  The comma-led form goes first and takes the WHOLE trailing clause; the
 *  bare form finds the rightmost opener that fits in six words, which on
 *  15-Sep (threeway, Hgs gate-05) was the "and" inside ", while store-specific
 *  footfall and conversion metrics could not be isolated | due to …" — it
 *  shipped "…(-3.6%), while store-specific footfall." */
const COMMA_CLAUSE_TAIL_RE = /,\s+(?:with|and|as|amid|while|whereas|alongside|plus|though|although|but)\s+[^,;()]*$/i;
const DANGLING_TAIL_RE = /,?\s+(?:with|and|as|amid|while|alongside|plus)\s+(?:[^\s,;.]+\s*){1,6}$/i;
/**
 * What a cut may not end on: a copula, however many adverbs follow it
 * (threeway Hgd gate-10: "…(-61.5%) was directly | driven by …" shipped as
 * "…was directly."), or a word that only opens what comes next.
 */
const INCOMPLETE_TAIL_RE =
  /\s(?:(?:is|was|were|are|be|been|being|remains?|remained|stays?|stayed|came|comes|looks?|looked|seems?|seemed|appears?|appeared)(?:\s+\w+ly)*|and|or|but|while|with|as|amid|the|a|an|of|to|from|by|for|in|on|at|than|that|which|who|whose|because|since|also|not)$/i;

/** A cut that closes the sentence: nothing left open, no bracket left unmatched. */
function readsComplete(s: string): boolean {
  if (INCOMPLETE_TAIL_RE.test(s)) return false;
  return (s.match(/\(/g)?.length ?? 0) === (s.match(/\)/g)?.length ?? 0);
}

function scrubText(text: string, field: NoCauseStrip["field"], strips: NoCauseStrip[], leaveAlone?: (sentence: string) => boolean, allowEmpty = false): string {
  const sentences = text.split(/(?<=[.!?])\s+/);
  const kept: string[] = [];
  for (const sentence of sentences) {
    if (VERDICT_RE.test(sentence) || leaveAlone?.(sentence)) {
      kept.push(sentence);
      continue;
    }
    const kind: NoCauseStrip["kind"] | null = MARKER_RE.test(sentence) ? "causal" : CALENDAR_REASON_RE.test(sentence) ? "calendar" : null;
    if (!kind) {
      kept.push(sentence);
      continue;
    }
    // Cut the trailing clause. When the cut leaves a bare copula ("X's sales
    // decline after the festival week was | driven entirely by …") the head
    // is a noun phrase, not a sentence — "Koramangala's sales decline after
    // the festival week." shipped as a fragment on 15-Sep — so the whole
    // sentence goes instead. A calendar clause is cut the same way; a
    // sentence whose head is the occasion itself ("The window included …")
    // has no fact to keep and goes whole.
    const rawCut = sentence.replace(kind === "causal" ? TRAILING_RE : CALENDAR_TRAILING_RE, "").trim();
    // A cut that lands right after a clause opener leaves it dangling
    // (", with failed sessions") — drop the opener's whole clause too when a
    // sentence remains.
    let tidied = rawCut;
    if (rawCut !== sentence.trim()) {
      const commaCut = rawCut.replace(COMMA_CLAUSE_TAIL_RE, "");
      tidied = (commaCut !== rawCut ? commaCut : rawCut.replace(DANGLING_TAIL_RE, "")).trim();
    }
    const cut = tidied.split(/\s+/).length >= 4 ? tidied : rawCut;
    const trimmed = readsComplete(cut) ? cut : "";
    // A clean trailing cut keeps the fact when what is left still reads as
    // a sentence (a subject and a number, at least a few words) and neither
    // rule fires on it.
    if (trimmed && trimmed !== sentence.trim() && trimmed.split(/\s+/).length >= 4 && !MARKER_RE.test(trimmed) && !CALENDAR_REASON_RE.test(trimmed)) {
      const closed = /[.!?]$/.test(trimmed) ? trimmed : `${trimmed}.`;
      kept.push(closed);
      strips.push({ field, sentence: sentence.trim(), action: "trimmed", kind });
      continue;
    }
    strips.push({ field, sentence: sentence.trim(), action: "dropped", kind });
  }
  if (!kept.length && sentences.length && !allowEmpty) {
    // Never empty the field: the first sentence stays, flagged as kept.
    const first = sentences[0]!;
    const idx = strips.findIndex((s) => s.field === field && s.sentence === first.trim());
    if (idx >= 0) strips.splice(idx, 1);
    return first;
  }
  return kept.join(" ");
}

/**
 * The same two rules (a causal marker, a calendar occasion offered as the
 * reason) over ONE free-text field, for a caller that has no AskResult — the
 * pulse/digest narration verifier (features/pulse/narration-verify.ts, T3 of
 * .agents/specs/tds-reading-2026-09-27-plan.md). `leaveAlone` exempts a
 * sentence (the digest passes "names a driver row"); `allowEmpty` lets every
 * sentence go, since a digest `why` may honestly be empty where an Ask answer
 * may not. Pure; the strips are returned, not logged.
 */
export function scrubCausalText(
  text: string,
  opts: { leaveAlone?: (sentence: string) => boolean; allowEmpty?: boolean } = {},
): { text: string; strips: NoCauseStrip[] } {
  const strips: NoCauseStrip[] = [];
  if (!text.trim()) return { text, strips };
  const out = scrubText(text, "answer", strips, opts.leaveAlone, opts.allowEmpty ?? false);
  return { text: out, strips };
}

/**
 * Mutates `result`; returns the log lines for result.iterations.stripped.
 * No-op when the guard does not apply.
 */
export function stripCausalAttributions(result: AskResult, investigation: Investigation | null | undefined): string[] {
  const mode = noCauseGuardMode(investigation);
  if (!mode) return [];
  const gate = investigation!.gate!;
  // Localized: sentences that name a flagged slice are the investigation's
  // own story and stay; every other sentence is about the scope or total.
  const slices = mode === "localized" ? localizedSlices(gate) : [];
  const leaveAlone = slices.length ? (sentence: string) => slices.some((sl) => answerNamesSlice(sentence, sl)) : undefined;
  const strips: NoCauseStrip[] = [];
  result.answer = scrubText(result.answer, "answer", strips, leaveAlone);
  if (result.supportingData) result.supportingData = scrubText(result.supportingData, "supportingData", strips, leaveAlone) || null;
  const verdictWord = mode === "localized" ? "a localized verdict (scope sentence)" : "a not-an-anomaly verdict";
  const notes = strips.map(
    (s) =>
      `${s.field}: ${s.action} ${s.kind === "calendar" ? "calendar-as-reason" : "causal attribution"} after ${verdictWord} "${s.sentence.length > 160 ? `${s.sentence.slice(0, 157)}…` : s.sentence}"`,
  );
  if (mode === "normal") {
    // gate-05 (final pass): the strip left "Koramangala's sales dropped from
    // ₹1.26Cr to ₹78.4L" and nothing that said the move was normal. The
    // reader must still get the verdict — from the evidence, in code.
    if (!VERDICT_RE.test(result.answer) && !TOTAL_NORMAL_RE.test(result.answer)) {
      const line = normalVerdictLine(gate);
      if (line) {
        result.answer = `${line} ${result.answer}`.trim();
        notes.push("answer: prepended the code-built verdict line — no sentence said the move was within the normal range");
      }
    }
  } else if (isThinScope(gate) && !THIN_SCOPE_RE.test(result.answer)) {
    // gate-07 (final pass): the scope itself sat on 30 attempts and was
    // narrated with confidence. The flagged slices carry their own caveats;
    // the total gets one too.
    const caveat = thinScopeCaveat(gate);
    if (caveat) {
      result.answer = `${result.answer.trim()} ${caveat}`;
      notes.push(`answer: appended the thin-scope caveat (${scopeDenominator(gate)} in the denominator, under ${2 * gate.evidence.profile.minDenominator})`);
    }
  }
  return notes;
}

/** The answer already caveats the total's volume (not a slice's). */
const THIN_SCOPE_RE =
  /\b(?:overall|total|the scope|in all|altogether|the whole|network-wide|across the board)\b[^.]*?\b(?:thin|low[- ]volume|small sample|too few|few attempts|only \d+|not enough|insufficient|caution)\b|\b(?:thin|low[- ]volume|small sample|too few|only \d+|not enough|insufficient)\b[^.]*?\b(?:overall|total|the scope|in all|altogether)\b/i;
