/**
 * Dimension values are text, not figures (founder, 5-Oct-2026, Munim Ask
 * kn-02 on PilotStore: "Why did orders drop in the first week of September?").
 *
 * The investigation's top contributor was price_band = "300-699". Every draft
 * wrote it as "the ₹300–₹699 price band", the validator read "₹699" as an
 * amount that traced to nothing, two revision passes and an agent hand-off
 * later (25.59¢) the sentence carrying the Jigsaw Puzzle finding was stripped.
 * The same holds for any bucket, band or range label ("<300", "1000+",
 * "31–60 days") and for a product whose name carries a number
 * ("Bottle (710 ml)").
 *
 * The allow-source is the executed evidence itself, not a list of label
 * shapes: every string value of a gathered row, and every key the RCA
 * investigation named (contributors, drill cells, hypotheses, steered steps,
 * gate slices). Where the answer repeats one of those values, the numbers
 * inside it are part of a name, and the figure checks skip them. A value
 * that is only a number ("1234") is not a label and is never used. Pure.
 */
import type { Investigation } from "./rca-engine.js";

type Row = Record<string, unknown>;

/** Every string value the executed rows and the investigation carry. */
export function executedDimensionValues(
  gathered: readonly { status?: string; series?: Row[] | null }[] | null | undefined,
  investigation?: Investigation | null,
): string[] {
  const out = new Set<string>();
  const add = (v: unknown) => {
    if (typeof v === "string" && v.trim()) out.add(v.trim());
  };
  for (const r of gathered ?? []) {
    if (r.status !== undefined && r.status !== "ok") continue;
    for (const row of r.series ?? []) for (const [k, v] of Object.entries(row)) if (!k.startsWith("_")) add(v);
  }
  const fromInvestigation = (inv: Investigation) => {
    for (const d of inv.dimensionsScanned ?? []) for (const c of d.topContributors ?? []) add(c.key);
    for (const s of inv.segmentScans ?? []) for (const c of s.topCells ?? []) for (const v of Object.values(c.keys ?? {})) add(v);
    for (const h of inv.hypotheses ?? []) {
      add(h.contributorKey);
      for (const seg of h.segment ?? []) add(seg.value);
    }
    for (const st of inv.steps ?? []) {
      add(st.finding.topKey);
      for (const row of st.finding.rows ?? []) add(row.key);
    }
    for (const row of inv.gate?.evidence?.rows ?? []) add(row.key);
    for (const sec of inv.secondaries ?? []) fromInvestigation(sec);
  };
  if (investigation) fromInvestigation(investigation);
  return [...out];
}

/**
 * The text folded to compare labels: lower case, no "₹", no thousands commas,
 * every dash "-", whitespace collapsed and dropped around a dash, and "to"
 * between two numbers read as a dash ("₹300 to ₹699" = "300-699"). `at[i]` is
 * the original index of normalised character i.
 */
function fold(text: string): { s: string; at: number[] } {
  let s = "";
  const at: number[] = [];
  const push = (c: string, i: number) => {
    s += c;
    at.push(i);
  };
  for (let i = 0; i < text.length; i++) {
    const c = text[i]!;
    if (c === "₹") continue;
    if (c === "," && /\d/.test(text[i - 1] ?? "") && /^\d{3}(?!\d)/.test(text.slice(i + 1))) continue;
    if (/[–—−‐‑]/.test(c) || c === "-") {
      if (s.endsWith(" ")) {
        s = s.slice(0, -1);
        at.pop();
      }
      push("-", i);
      while (/\s/.test(text[i + 1] ?? "")) i++;
      continue;
    }
    if (/\s/.test(c)) {
      // "300 to 699": a range written out
      const to = /^\s+to\s+₹?\s*(?=\d)/i.exec(text.slice(i));
      if (to && /\d$/.test(s)) {
        push("-", i);
        i += to[0].length - 1;
        continue;
      }
      if (!s.endsWith(" ") && s.length) push(" ", i);
      continue;
    }
    push(c.toLowerCase(), i);
  }
  return { s, at };
}

const ALNUM = /[\p{L}\p{N}]/u;

/**
 * Where the text repeats a dimension value that has a number in it: spans in
 * the ORIGINAL text, [start, end). Only a whole-word match counts ("300-699"
 * inside "1300-6990" does not).
 */
export function dimensionValueSpans(text: string, values: Iterable<string>): [number, number][] {
  if (!text) return [];
  const t = fold(text);
  const spans: [number, number][] = [];
  const seen = new Set<string>();
  for (const v of values) {
    const nv = fold(v).s.trim();
    if (seen.has(nv)) continue;
    seen.add(nv);
    // only a label with a number in it matters to a figure check; a bare number is a value, not a label
    if (nv.length < 2 || !/\d/.test(nv) || /^[\d.]+$/.test(nv)) continue;
    for (let from = 0; ; ) {
      const k = t.s.indexOf(nv, from);
      if (k < 0) break;
      from = k + 1;
      const end = k + nv.length;
      const before = t.s[k - 1] ?? "";
      const after = t.s[end] ?? "";
      if ((before && ALNUM.test(before) && ALNUM.test(nv[0]!)) || (after && ALNUM.test(after) && ALNUM.test(nv.at(-1)!))) continue;
      // a number continuing past the label is a different number ("300-699" in "300-6990.5")
      if (/\d/.test(after) || /\d/.test(before)) continue;
      spans.push([t.at[k]!, t.at[end - 1]! + 1]);
    }
  }
  return spans;
}

/** The text with every repeated dimension value blanked to spaces (offsets kept). */
export function maskDimensionValues(text: string, values: Iterable<string>): string {
  const spans = dimensionValueSpans(text, values);
  if (!spans.length) return text;
  let out = text;
  for (const [a, b] of spans) out = out.slice(0, a) + " ".repeat(b - a) + out.slice(b);
  return out;
}

/**
 * True when the figure `token` found at offset `at` is a number inside a
 * repeated dimension value: its first digit lies in a span (the "₹" before
 * "300" in "₹300–₹699" is outside the folded label, the digits are inside).
 */
export function figureInsideLabel(spans: [number, number][], token: string, at: number): boolean {
  if (!spans.length) return false;
  const d = token.search(/\d/);
  const pos = at + (d < 0 ? 0 : d);
  return spans.some(([a, b]) => pos >= a && pos < b);
}
