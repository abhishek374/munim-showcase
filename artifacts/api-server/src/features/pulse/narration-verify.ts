/**
 * Narration verifier for the three places Gemini writes prose that reaches a
 * WhatsApp send or a digest card WITHOUT passing through Ask's answer
 * validator: digest-service.ts `narrateCard`, answer-card.ts
 * `narrateAnswerNote`, wa-adapt.ts `sanitize`. Each of them prompts the model
 * "do not invent, adjust, or restate any number" — a prompt makes the model
 * wrong less often, not unable to be wrong. This module is the check the
 * prompt cannot be (T3 of .agents/specs/tds-reading-2026-09-27-plan.md; the
 * rule is Etio's: a slot that fails to bind aborts the render, it is never
 * skipped).
 *
 * Pure: strings in, verdicts out. The call sites decide what a failure costs,
 * and every one of them already has a deterministic fallback
 * (fallbackNarration, fallbackAnswerNote, fallbackSpec) — so the worst case
 * of a verifier finding is the prose Munim shipped before the model was
 * asked at all.
 *
 * Number extraction and rounding tolerance are the answer validator's own
 * (`extractNumbers`, `displayTolerance`), so "₹2.4L" against a driver row's
 * "₹2,41,300" grounds here exactly as it does in an Ask answer, and the
 * lowercase-k card shorthand ("₹4.5k") reads at its real magnitude.
 *
 * PULSE_NARRATION_VERIFY=off disables every check (the call sites read
 * `narrationVerifyEnabled()`); default on — it can only replace model prose
 * with the deterministic fallback, never invent or drop a number.
 */
import { displayTolerance, extractNumbers } from "../ask/answer-validator.js";
import { scrubCausalText } from "../ask/no-cause-guard.js";

export function narrationVerifyEnabled(): boolean {
  return (process.env.PULSE_NARRATION_VERIFY ?? "on").trim().toLowerCase() !== "off";
}

/** One figure the model stated, with the token it stated it as. */
export interface StatedFigure {
  token: string;
  value: number;
}

export interface UnbackedFigure extends StatedFigure {
  field: string;
}

/**
 * The token shapes `extractNumbers` recognises, as separate matches so each
 * value keeps the text it was displayed as (displayTolerance needs it).
 */
const TOKEN_RE =
  /₹\s*[\d,]+(?:\.\d+)?\s*(?:Cr|L|K|k)?|[\d,]+(?:\.\d+)?\s*%|(?<![\d.,₹])\d{1,3}(?:,\d{3})+(?:\.\d+)?(?![\d%])|(?<![\d.,₹])\d{4,}(?:\.\d+)?(?![\d%])|(?<![\d.,₹])\d{1,3}\.\d{3,}(?![\d%])/g;

/** The figures a piece of prose states, in the validator's own reading (years are not figures). */
export function statedFigures(text: string): StatedFigure[] {
  const out: StatedFigure[] = [];
  for (const m of text.matchAll(TOKEN_RE)) {
    const token = m[0];
    const [value] = extractNumbers(token);
    if (value !== undefined) out.push({ token, value });
  }
  return out;
}

/** Every number the model was GIVEN — the pool a stated figure must match. */
export function allowedFigures(sources: ReadonlyArray<string | null | undefined>): number[] {
  const out: number[] = [];
  for (const s of sources) if (s) out.push(...extractNumbers(s));
  return out;
}

/**
 * A stated figure is backed when some given figure lies within the rounding
 * tolerance of the precision it was DISPLAYED at ("₹2.4L" covers
 * 2,35,000–2,45,000; "4.2%" ±0.05), or is its ×100 fraction↔percent twin
 * (a ratio given raw as 0.042 backs "4.2%"). Sign is ignored — the extractor
 * is unsigned and a delta may be quoted either way round.
 */
export function isBacked(figure: StatedFigure, allowed: ReadonlyArray<number>): boolean {
  const v = Math.abs(figure.value);
  const tol = displayTolerance(figure.token, figure.value);
  return allowed.some((g) => {
    const a = Math.abs(g);
    return Math.abs(v - a) <= tol || (a < 1 && Math.abs(v - a * 100) <= tol);
  });
}

/**
 * Check every field of a narration against the figures the prompt carried.
 * Returns the figures that bind to nothing; an empty list means the prose
 * may ship.
 */
export function unbackedFigures(
  fields: Readonly<Record<string, string | null | undefined>>,
  sources: ReadonlyArray<string | null | undefined>,
): UnbackedFigure[] {
  const allowed = allowedFigures(sources);
  const out: UnbackedFigure[] = [];
  for (const [field, text] of Object.entries(fields)) {
    if (!text) continue;
    for (const f of statedFigures(text)) if (!isBacked(f, allowed)) out.push({ field, ...f });
  }
  return out;
}

/** "why: ₹2.9L, driverSummary: 14%" — the log line naming what was rejected (Etio: name the figure). */
export function describeUnbacked(unbacked: ReadonlyArray<UnbackedFigure>): string {
  return unbacked.map((u) => `${u.field}: ${u.token.trim()}`).join(", ");
}

/**
 * The digest card's `why` is prompted "grounded ONLY in the driver rows
 * given — no invented causes". A driver row is a label, a value and a
 * delta; it is never a festival, and it is never a cause the rows do not
 * name. So: a sentence offering a calendar occasion as the reason goes; a
 * sentence with a causal marker stays only when it names one of the driver
 * labels ("driven by HSR and Whitefield" is the rows themselves), otherwise
 * its trailing clause is cut and the fact kept, or the sentence goes. The
 * field may end up empty — the deterministic fallback's `why` is empty too.
 */
export function groundWhy(why: string, driverLabels: ReadonlyArray<string>): { text: string; dropped: string[] } {
  const labels = driverLabels.map((l) => l.trim().toLowerCase()).filter((l) => l.length >= 3);
  const namesDriver = (sentence: string): boolean => {
    const s = sentence.toLowerCase();
    return labels.some((l) => s.includes(l));
  };
  const { text, strips } = scrubCausalText(why, { leaveAlone: namesDriver, allowEmpty: true });
  return { text: text.trim(), dropped: strips.map((s) => s.sentence) };
}

// ── WhatsApp adaptation: exact-value slots ───────────────────────────────────

export interface LabelValue {
  label: string;
  value: string;
}

/**
 * A hero or secondary VALUE is a slot, not prose: it must equal one of the
 * given display strings byte for byte (after trimming). Anything else — a
 * re-rounded "₹2.4L" for a given "₹2,41,300", a recomputed total — falls
 * back to the value the caller names.
 */
export function exactBackedValue(candidate: unknown, given: ReadonlyArray<string>, fallback: string): string {
  if (typeof candidate !== "string") return fallback;
  const c = candidate.trim();
  if (!c) return fallback;
  return given.some((g) => g.trim() === c) ? c : fallback;
}

export interface DriverFigure extends LabelValue {
  delta?: string | null;
}

export interface HeadlineFigure extends LabelValue {
  deltaPrior?: string | null;
  deltaTarget?: string | null;
}

export interface BackedHero {
  label: string;
  value: string;
  deltaText: string | undefined;
  /** The given figure the hero resolved to; "none" = the draft's headline shipped whole. */
  boundTo: "headline" | "driver" | "none";
  /** True when the delta is the given row's own, not the model's text. */
  deltaGiven: boolean;
  /** What was replaced, for the log; empty when the model's hero shipped as written. */
  changes: string[];
}

/**
 * The hero is ONE row — label, value and delta travel together. Checking the
 * value alone and falling back to the headline value left a driver's label
 * and delta over the network figure ("HSR Layout · ₹18.6L · -12.4%": a wrong
 * number, where the unchecked "₹2.4L" was only a re-rounded one). So the hero
 * is first resolved to the given row it names, in this order:
 *
 *   1. its label is exactly a driver row's label        → that row
 *   2. its value is exactly a given display string      → the row(s) showing it
 *   3. its value, read as a figure, binds to a given value within the
 *      precision it was displayed at (the label was shortened and the number
 *      re-typed: "HSR · ₹2.4L" for "HSR Layout · ₹2,41,300") → the row(s) it binds to
 *   4. nothing binds                                    → the draft's headline,
 *      whole: its label, its value, its delta
 *
 * Steps 2 and 3 can match several rows — two stores both showing "₹2.9L"
 * (27-Sep Part D run: "JP Nagar GP · ₹2.9L · +36.2%" took Jayanagar's +33.3%
 * because Jayanagar came first). The tie is broken by the hero's own label
 * (it contains, or is contained in, exactly one row's label), then by its
 * delta (it binds to exactly one row's delta). A tie that stays a tie keeps
 * the value only when every tied row shows the same string, and then keeps
 * the model's delta only when it binds to one of them; tied rows showing
 * different strings ship the headline whole.
 *
 * The value that ships is always the resolved row's own display string. The
 * delta ships as the model wrote it only when every figure in it binds to
 * that SAME row's delta; otherwise the row's own delta replaces it. A driver
 * row that restates the headline figure ("ROI" under an ROI card) owns the
 * headline's deltas too.
 */
export function backedHero(
  candidate: { label?: unknown; value?: unknown; deltaText?: unknown },
  headline: HeadlineFigure,
  drivers: ReadonlyArray<DriverFigure>,
): BackedHero {
  type Row = HeadlineFigure | DriverFigure;
  const label = typeof candidate.label === "string" ? candidate.label.trim() : "";
  const value = typeof candidate.value === "string" ? candidate.value.trim() : "";
  const delta = typeof candidate.deltaText === "string" && candidate.deltaText.trim() ? candidate.deltaText.trim() : undefined;
  const headlineValue = headline.value.trim();
  const headlineDeltas = [headline.deltaPrior, headline.deltaTarget];
  const rows: Row[] = [headline, ...drivers];
  const deltasOf = (r: Row): Array<string | null | undefined> =>
    r === headline
      ? headlineDeltas
      : [(r as DriverFigure).delta, ...(r.value.trim() === headlineValue ? headlineDeltas : [])];
  const ownDeltaOf = (r: Row): string | undefined => deltasOf(r).find((d) => d?.trim())?.trim() || undefined;
  const deltaBinds = (pool: Array<string | null | undefined>): boolean =>
    !delta || unbackedFigures({ deltaText: delta }, pool).length === 0;

  const lower = label.toLowerCase();
  let tied: Row[] = lower ? drivers.filter((d) => d.label.trim().toLowerCase() === lower).slice(0, 1) : [];
  if (!tied.length) tied = value ? rows.filter((r) => r.value.trim() === value) : [headline];
  if (!tied.length) {
    const [figure, ...rest] = statedFigures(value);
    if (figure && !rest.length) tied = rows.filter((r) => isBacked(figure, allowedFigures([r.value])));
  }
  if (tied.length > 1 && lower.length >= 3) {
    const byLabel = tied.filter((r) => {
      const l = r.label.trim().toLowerCase();
      return l.length >= 3 && (lower.includes(l) || l.includes(lower));
    });
    if (byLabel.length) tied = byLabel;
  }
  if (tied.length > 1 && delta && statedFigures(delta).length) {
    const byDelta = tied.filter((r) => deltaBinds(deltasOf(r)));
    if (byDelta.length) tied = byDelta;
  }

  const changes: string[] = [];
  const shown = new Set(tied.map((r) => r.value.trim()));
  if (shown.size !== 1) {
    changes.push(
      `hero ${label || "(no label)"}: ${value || "(no value)"} binds to ${tied.length ? "rows showing different values" : "no given row"} → headline`,
    );
    return {
      label: headline.label,
      value: headlineValue,
      deltaText: headline.deltaPrior?.trim() || undefined,
      boundTo: "none",
      deltaGiven: true,
      changes,
    };
  }

  const given = tied[0]!.value.trim();
  const boundTo: BackedHero["boundTo"] = tied.includes(headline) ? "headline" : "driver";
  if (value && value !== given) changes.push(`hero value ${value} → ${given}`);
  // One row: its own delta stands in for a delta that does not bind. Several
  // rows showing the same value: there is no "own" delta to fall back to.
  const ownDelta = tied.length === 1 ? ownDeltaOf(tied[0]!) : undefined;
  const bound = deltaBinds(tied.flatMap(deltasOf));
  if (!bound) changes.push(`hero delta ${delta} → ${ownDelta ?? "(none)"}`);
  return {
    label: label || tied[0]!.label.trim(),
    value: given,
    deltaText: bound ? delta : ownDelta,
    boundTo,
    deltaGiven: !bound,
    changes,
  };
}

/**
 * Secondary figures: keep an item whose value is exactly one of the given
 * values, or states no number at all ("n/a" for "n/a (all recipients
 * identified)" — there is nothing to misstate, and the given string would
 * only be cut at the tile's width); when its LABEL names a driver row,
 * substitute that row's real value (the model chose the right row and
 * re-typed the number); when its first figure binds to exactly one given
 * display string, substitute that string ("₹28.5L (+13.8%)" → "₹28.5L");
 * otherwise drop it. Order preserved, `max` kept.
 */
export function backedSecondary(
  items: ReadonlyArray<LabelValue>,
  drivers: ReadonlyArray<LabelValue>,
  extraValues: ReadonlyArray<string>,
  max = 3,
): { kept: LabelValue[]; corrected: string[]; dropped: string[] } {
  const given = [...drivers.map((d) => d.value.trim()), ...extraValues.map((v) => v.trim())];
  const kept: LabelValue[] = [];
  const corrected: string[] = [];
  const dropped: string[] = [];
  for (const item of items) {
    if (kept.length >= max) break;
    const value = item.value.trim();
    if (given.includes(value) || (value && !/\d/.test(value))) {
      kept.push({ label: item.label, value });
      continue;
    }
    const byLabel = drivers.find((d) => d.label.trim().toLowerCase() === item.label.trim().toLowerCase());
    if (byLabel) {
      kept.push({ label: item.label, value: byLabel.value.trim() });
      corrected.push(`${item.label}: ${value} → ${byLabel.value.trim()}`);
      continue;
    }
    const [figure] = statedFigures(value);
    const bound = figure ? [...new Set(given)].filter((g) => isBacked(figure, allowedFigures([g]))) : [];
    if (bound.length === 1) {
      kept.push({ label: item.label, value: bound[0]! });
      corrected.push(`${item.label}: ${value} → ${bound[0]!}`);
      continue;
    }
    dropped.push(`${item.label}: ${value}`);
  }
  return { kept, corrected, dropped };
}
