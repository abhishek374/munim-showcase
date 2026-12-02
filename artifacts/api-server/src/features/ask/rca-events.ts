/**
 * Dated events in an investigation (.agents/specs/rca-augmented-analytics.md §4,
 * ASK_RCA_EVENTS): what a festival, a launch or any other dated change did to
 * the metric, measured by the data service against the days around it
 * (POST /data/event-effect). This file is the pure part — reading an event
 * out of a question, and printing a measured one into the evidence block.
 *
 * One series, no control group: a reading says the metric ran above, below or
 * inside what the surrounding days predict. It never says the event caused it.
 */
import { COLUMN_VALUES } from "./semantic-layer/column-values-source.js";
import { COLUMN_VALUES as GENERATED_VALUES } from "./semantic-layer/column-values.generated.js";

/** The event a question asks about. */
export type AskedEvent =
  | { kind: "occasion"; name: string; year?: number; lastYear?: boolean }
  | { kind: "onset"; day: number; month: number; year?: number; label: string };

/** One event as the data service measured it (POST /data/event-effect). */
export interface EventEffect {
  days: number;
  actual: number;
  expected: number;
  absoluteEffect: number;
  relativeEffectPct: number | null;
  bandPct: number | null;
  verdict: EventReading["verdict"];
}

export interface EventReading {
  name: string;
  kind: "onset" | "window" | "occasion";
  /** The question asked about this event (as against one that merely falls near the window). */
  asked: boolean;
  verdict: "lift" | "drop" | "no-measurable-effect" | "cannot-tell";
  /** Why nothing could be measured, or why only the range total was. */
  reason?: string;
  event?: { start: string; end: string; peak?: string };
  /** The effect on the days that count: the whole run for an onset or a window, the days that stood out for an occasion. */
  days?: number;
  actual?: number;
  expected?: number;
  absoluteEffect?: number;
  relativeEffectPct?: number | null;
  bandPct?: number | null;
  /** An occasion: the run of days that stood out (null = none did). leadDays = days from its first day to the peak. */
  effectiveWindow?: { start: string; end: string; days: number; leadDays: number | null } | null;
  /** An occasion: the total over the calendar's whole search range. */
  rangeEffect?: EventEffect;
  /** An occasion: the days after the peak. */
  postEffect?: EventEffect | null;
  /** An occasion: days that stood out but are not counted as its effect. daysBeforePeak < 0 = after it. */
  otherStandouts?: { start: string; end: string; direction: "above" | "below"; relativeEffectPct: number | null; daysBeforePeak: number | null }[];
  reference?: { days: number; from: string | null; to: string | null };
  referencePerDay?: number;
  baseline?: string;
  confidence?: "firm" | "indicative";
  /** What else happened near it: other occasions, a level shift, a level that differs before and after. */
  confounders?: string[];
  /** An onset whose date coincides with a located level shift. */
  ownStep?: { start: string; end: string; ratio: number | null };
}

const MONTHS: Record<string, number> = {
  jan: 1, january: 1, feb: 2, february: 2, mar: 3, march: 3, apr: 4, april: 4, may: 5, jun: 6, june: 6, jul: 7, july: 7,
  aug: 8, august: 8, sep: 9, sept: 9, september: 9, oct: 10, october: 10, nov: 11, november: 11, dec: 12, december: 12,
};
const MONTH_RE = "(jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|jun(?:e)?|jul(?:y)?|aug(?:ust)?|sep(?:t(?:ember)?)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)";

/** The question asks what something DID — not merely for a figure on some dates. */
const EFFECT =
  /\b(?:effects?|impact(?:ed)?|affect(?:ed)?|lift(?:ed)?|uplift|boost(?:ed)?|help(?:ed)?|hurt|add(?:ed)?\s+to|difference|what\s+happened\s+to|what\s+did\b.*\bdo\b|(?:do|did|does)\s+(?:for|to)\b|did\b.*\b(?:work|change|move|increase|decrease|improve|raise|reduce|grow|drop|fall)\b|has\b.*\b(?:worked|helped|changed|improved|hurt|lifted)\b)/i;
/** Something began on a date. */
const BEGAN = /\b(?:launch\w*|start\w*|introduc\w*|went\s+live|go(?:ing|es)?\s+live|switch\w*|roll(?:ed|ing)?\s+out|added|adding|enabl\w*|turn(?:ed|ing)?\s+on|moved\s+to|chang(?:e|ed|ing)|rais(?:e|ed|ing)|increas(?:e|ed|ing)|cut(?:ting)?|since|after)\b/i;

/** Code words that are also everyday words: only the full name counts for these. */
const EVERYDAY = new Set(["independence", "navami", "ganesh", "valentines", "new year"]);
/** What owners call an occasion, when the calendar calls it something else. */
const ALIASES: Record<string, string> = { rakhi: "raksha_bandhan", rakshabandhan: "raksha_bandhan", xmas: "christmas", diwali: "diwali", deepawali: "diwali", dasara: "dussehra", dussehra: "dussehra", pongal: "sankranti" };

const plain = (s: string): string => s.toLowerCase().replace(/[’']/g, "").replace(/[^a-z0-9]+/g, " ").trim();

/** The occasion names a question may use: this brand's calendar, the standard retail calendar, and the aliases. */
export function occasionVocabulary(): { phrase: string; name: string }[] {
  const out = new Map<string, string>();
  const add = (phrase: string, name: string) => {
    const p = plain(phrase);
    if (p && !out.has(p)) out.set(p, name);
  };
  for (const source of [COLUMN_VALUES, GENERATED_VALUES]) {
    for (const name of source["dim_occasion.occasion_name"] ?? []) for (const part of name.split("/")) add(part, name);
    for (const code of source["dim_occasion.occasion_code"] ?? []) if (!EVERYDAY.has(plain(code.replace(/_/g, " ")))) add(code.replace(/_/g, " "), code);
  }
  for (const [alias, code] of Object.entries(ALIASES)) add(alias, code);
  return [...out.entries()].map(([phrase, name]) => ({ phrase, name })).sort((a, b) => b.phrase.length - a.phrase.length);
}

/**
 * The event a question asks the effect of, read in code (the same posture as
 * alwaysInvestigate): a named occasion from the calendar, or something that
 * began on a date the question gives. Null when the question is not about an
 * event's effect — a figure "during Diwali week" is an ordinary lookup.
 */
export function eventInQuestion(question: string, vocabulary: { phrase: string; name: string }[] = occasionVocabulary()): AskedEvent | null {
  const q = question.trim();
  if (!EFFECT.test(q)) return null;
  const flat = ` ${plain(q)} `;
  const year = Number(/\b(20\d\d)\b/.exec(q)?.[1] ?? NaN);
  const hit = vocabulary.find((v) => flat.includes(` ${v.phrase} `));
  if (hit) return { kind: "occasion", name: hit.name, ...(Number.isFinite(year) ? { year } : {}), ...(/\blast\s+year\b/i.test(q) ? { lastYear: true } : {}) };
  // A "why" question is about a window (the events near it are measured anyway);
  // two dates are a period, not something that began.
  if (/^\s*why\b/i.test(q) || !BEGAN.test(q)) return null;
  const dates = q.match(new RegExp(`\\b20\\d\\d-\\d{2}-\\d{2}\\b|\\b\\d{1,2}(?:st|nd|rd|th)?\\s+(?:of\\s+)?${MONTH_RE}\\b|\\b${MONTH_RE}\\s+\\d{1,2}(?:st|nd|rd|th)?\\b`, "gi")) ?? [];
  if (dates.length !== 1) return null;
  const iso =/\b(20\d\d)-(\d{2})-(\d{2})\b/.exec(q);
  if (iso) return { kind: "onset", day: Number(iso[3]), month: Number(iso[2]), year: Number(iso[1]), label: iso[0] };
  const dm = new RegExp(`\\b(\\d{1,2})(?:st|nd|rd|th)?\\s+(?:of\\s+)?${MONTH_RE}\\b(?:,?\\s+(20\\d\\d))?`, "i").exec(q);
  const md = dm ? null : new RegExp(`\\b${MONTH_RE}\\s+(\\d{1,2})(?:st|nd|rd|th)?\\b(?:,?\\s+(20\\d\\d))?`, "i").exec(q);
  const day = Number(dm?.[1] ?? md?.[2] ?? NaN);
  const month = MONTHS[(dm?.[2] ?? md?.[1] ?? "").toLowerCase()];
  if (!month || !(day >= 1 && day <= 31)) return null;
  const y = Number(dm?.[3] ?? md?.[3] ?? NaN);
  return { kind: "onset", day, month, ...(Number.isFinite(y) ? { year: y } : {}), label: (dm ?? md)![0] };
}

// plain digits, as every other evidence line prints them (the answer's figures are checked against these)
const n = (v: number): string => (Math.abs(v) >= 100 ? String(Math.round(v)) : String(Number(v.toFixed(2))));
const signed = (v: number | null | undefined): string => (v === null || v === undefined ? "n/a" : `${v > 0 ? "+" : ""}${v}%`);
const span = (a: string, b: string): string => (a === b ? a : `${a} to ${b}`);
const VERDICT: Record<EventReading["verdict"], string> = { lift: "ABOVE EXPECTED", drop: "BELOW EXPECTED", "no-measurable-effect": "NO MEASURABLE EFFECT", "cannot-tell": "CANNOT TELL" };

/**
 * The measured events as evidence lines: what was measured, against what, the
 * verdict, and what else was near it. Facts and the computed reading only —
 * how an answer may word them is the rulebook's business.
 */
export function eventLines(readings: EventReading[], metric: string): string[] {
  if (!readings.length) return [];
  const out: string[] = [
    ``,
    `EVENT EFFECTS on ${metric} — each event measured against the days around it, on this one series with no control group (so: above, below or inside what was expected; not proof of cause):`,
  ];
  for (const r of [...readings].sort((a, b) => Number(b.asked) - Number(a.asked))) {
    const head = `- ${r.name}${r.event ? ` (${r.kind === "onset" ? `from ${r.event.start}` : r.kind === "occasion" && r.event.peak ? `peak ${r.event.peak}, searched ${span(r.event.start, r.event.end)}` : span(r.event.start, r.event.end)})` : ""}${r.asked ? " — the event the question asks about" : " — falls near the window"}: ${VERDICT[r.verdict]}`;
    if (r.actual === undefined || r.expected === undefined) {
      out.push(`${head}${r.reason ? ` — ${r.reason}` : ""}.`);
      if (r.confounders?.length) out.push(`  - also near it: ${r.confounders.join("; ")}`);
      continue;
    }
    const band = r.bandPct !== null && r.bandPct !== undefined ? `; anything inside ±${r.bandPct}% is normal day-to-day variation here` : "";
    const fig = `${n(r.actual)} against ${n(r.expected)} expected (${signed(r.relativeEffectPct)}${r.absoluteEffect !== undefined ? `, ${r.absoluteEffect > 0 ? "+" : ""}${n(r.absoluteEffect)}` : ""}${band})`;
    if (r.kind === "occasion") {
      const ew = r.effectiveWindow;
      const lead = ew?.leadDays;
      out.push(
        ew
          ? `${head} on ${span(ew.start, ew.end)} (${ew.days} day${ew.days === 1 ? "" : "s"}${lead === null || lead === undefined ? "" : lead > 0 ? `, starting ${lead} day${lead === 1 ? "" : "s"} before the peak` : lead === 0 ? ", on the peak" : `, ${-lead} day${lead === -1 ? "" : "s"} after the peak`}): ${fig}.`
          : `${head} — ${r.verdict === "lift" || r.verdict === "drop" ? "across the searched range as a whole, no single day standing out" : "no day in the searched range stood out"}${r.reason ? ` (${r.reason})` : ""}.`,
      );
      if (r.rangeEffect) out.push(`  - the whole searched range (${r.rangeEffect.days} days): ${n(r.rangeEffect.actual)} against ${n(r.rangeEffect.expected)} expected (${signed(r.rangeEffect.relativeEffectPct)}; band ±${r.rangeEffect.bandPct}%)`);
      if (r.postEffect) out.push(`  - the ${r.postEffect.days} day${r.postEffect.days === 1 ? "" : "s"} after the peak: ${n(r.postEffect.actual)} against ${n(r.postEffect.expected)} expected (${signed(r.postEffect.relativeEffectPct)}; band ±${r.postEffect.bandPct}%)`);
      for (const o of r.otherStandouts ?? []) {
        const off = o.daysBeforePeak;
        out.push(`  - not counted as its effect: ${o.direction} expected on ${span(o.start, o.end)} (${signed(o.relativeEffectPct)}), ${off === null ? "" : off > 0 ? `${off} day${off === 1 ? "" : "s"} before the peak` : off === 0 ? "on the peak" : `${-off} day${off === -1 ? "" : "s"} after the peak`}`);
      }
    } else {
      out.push(`${head} over ${r.days} day${r.days === 1 ? "" : "s"}: ${fig}.`);
    }
    if (r.reference?.days) {
      out.push(`  - expected from: ${r.reference.days} reference day${r.reference.days === 1 ? "" : "s"} (${r.reference.from} to ${r.reference.to})${r.referencePerDay !== undefined ? `, ${n(r.referencePerDay)} a day` : ""}${r.baseline ? `, ${r.baseline} baseline` : ""}; confidence ${r.confidence ?? "indicative"}`);
    }
    if (r.ownStep) out.push(`  - the metric's level changed on ${span(r.ownStep.start, r.ownStep.end)}${r.ownStep.ratio ? ` (×${Number(r.ownStep.ratio.toFixed(2))})` : ""}, the event's own date`);
    if (r.confounders?.length) out.push(`  - also near it: ${r.confounders.join("; ")}`);
  }
  return out;
}
