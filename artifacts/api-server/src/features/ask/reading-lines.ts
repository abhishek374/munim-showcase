/**
 * "Read as:" — the reading an answer took, said from the executed calls
 * (founder, 5-Oct-2026, Munim Ask batch-4 on PilotStore, data to 1 Oct 2026).
 *
 * A vague term or a filter is resolved by an assumption somewhere in the plan;
 * the owner must see which. These lines are built from what RAN — a filter's
 * value against the column's known values, two executed breakdowns of one
 * split, the dates on the rows, the window a rule picked — never from the
 * question's words:
 *
 *   - a filter that removed nothing (s2: "web channel" became store_id = web,
 *     the brand's only store, so ₹456 is every order) — noOpFilterLine;
 *   - a share with two bases ran (s4: repeat share of sales 8.0% and of
 *     customers 5.8%) but the answer gives one — bothSharesLine;
 *   - rows that carry an entity's own date (a product's launch date) with no
 *     window on it (s5: "newly launched" read as every launch, April to
 *     September) — entityDateLine;
 *   - a window a rule chose (s7: the peak week is the 7 days with the highest
 *     net sales — peak-window.ts writes it on the result) — windowRuleLines;
 *   - B8 (7-Oct-2026): a week the data's last day cuts (s1: "week ending
 *     3 Oct" with data to 1 Oct) — partialWeekLine; a column's declared
 *     reading (J11: a launch date is the title's first sale in the data we have) — definitionReadingLine;
 *     the comparison a metric made beside the one the router read (J9) —
 *     comparisonReadingLine.
 *
 * Each is one code-built paragraph, appended by finalize after the window
 * line, and skipped when the answer already says it. Pure; no LLM, no I/O.
 */
import { SEMANTIC_LAYER } from "./semantic-layer/schema.js";
import { filterValuesFor } from "./column-values.js";
import { dayText, rangeText } from "./window-line.js";
import type { MetricResult } from "./metric-tool.js";

type Result = Pick<MetricResult, "call" | "status" | "value" | "series" | "window" | "distinctTotal"> & { windowRule?: string; yearRule?: string; weekReadings?: MetricResult["weekReadings"]; partialWeeks?: MetricResult["partialWeeks"] };

const TIME = /(^|_)(date|day|week|week_7d|week_ending|month|period|year|hour)$/i;
const num = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) ? v : null);
const listWords = (xs: string[]) => (xs.length > 1 ? `${xs.slice(0, -1).join(", ")} and ${xs.at(-1)}` : (xs[0] ?? ""));

/** ₹4.15L / ₹67.1K / ₹456 — the short rupee form the answers use. */
export function rupeesShort(v: number): string {
  const a = Math.abs(v);
  const sign = v < 0 ? "−" : "";
  if (a >= 1e7) return `${sign}₹${(a / 1e7).toFixed(2)}Cr`;
  if (a >= 1e5) return `${sign}₹${(a / 1e5).toFixed(2)}L`;
  if (a >= 1e3) return `${sign}₹${(a / 1e3).toFixed(1)}K`;
  return `${sign}₹${Math.round(a).toLocaleString("en-IN")}`;
}

function metricDef(r: Pick<MetricResult, "call">) {
  return r.call.metric ? SEMANTIC_LAYER.tables[r.call.table]?.metrics.find((m) => m.name === r.call.metric) : undefined;
}

const isRupees = (r: Pick<MetricResult, "call">) => /₹|inr/i.test(metricDef(r)?.unit ?? "") || /\(₹\)/.test(metricDef(r)?.displayName ?? "");

/** "Identified-Customer Sales" — a metric's display name without its unit. */
const measureName = (r: Pick<MetricResult, "call">) => (metricDef(r)?.displayName ?? r.call.metric ?? "the figure").replace(/\s*\([^)]*\)\s*$/, "");

// ── a filter that removed nothing ────────────────────────────────────────────

/** The store ids the loaded store list names ("Online store (store_id: web; online)"). */
export function storeIds(storeList: string | undefined): string[] {
  return [...(storeList ?? "").matchAll(/store_id:\s*([^;)\s]+)/g)].map((m) => m[1]!);
}

const columnNoun = (column: string) => column.replace(/_(id|name|code)$/, "").replace(/_/g, " ");

/**
 * s2: an `eq` / `in` filter whose values are every value the column holds
 * (the store list for store_id, the column's known values otherwise) keeps
 * every row — the figure is the whole business's, and the answer says so.
 */
export function noOpFilterLine(gathered: Result[], ctx: { storeList?: string }, answer = ""): string | null {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const r of gathered) {
    if (r.status !== "ok") continue;
    for (const f of r.call.filters ?? []) {
      if (f.op !== "eq" && f.op !== "in") continue;
      const values = (Array.isArray(f.value) ? f.value : [f.value]).map(String);
      const t = SEMANTIC_LAYER.tables[r.call.table];
      const known = f.column === "store_id" ? storeIds(ctx.storeList) : t ? (filterValuesFor(t, f.column)?.values ?? []) : [];
      if (!known.length || !known.every((k) => values.includes(String(k)))) continue;
      const key = `${f.column}=${values.join(",")}`;
      if (seen.has(key)) continue;
      seen.add(key);
      const noun = columnNoun(f.column);
      const quoted = listWords(values.map((v) => `'${v}'`));
      out.push(
        known.length === 1
          ? `${quoted} is the only ${noun} in the data, so filtering to it removed nothing — the figure covers everything in the window`
          : `${quoted} are every ${noun} in the data, so filtering to them removed nothing — the figure covers everything in the window`,
      );
    }
  }
  if (!out.length) return null;
  const line = `Read as: ${out.join("; ")}.`;
  return answer.includes(line) ? null : line;
}

// ── one split, two bases ─────────────────────────────────────────────────────

interface Split {
  r: Result;
  dim: string;
  rows: { label: string; value: number; share: number }[];
  total: number;
}

/**
 * Retest-b9 s2: a share of the total is only meaningful for a measure whose
 * groups add up to it — a registered SUM, COUNT or COUNT_DISTINCT (whose share
 * is over the distinct total). An average, a median, a max or a ratio has no
 * total to be a share of ("Draft Orders is 19.4% of average order value").
 */
function additiveMeasure(r: Result): boolean {
  const spec = metricDef(r)?.spec as { kind?: string; aggregation?: string } | undefined;
  return spec?.kind === "simple" && ["SUM", "COUNT", "COUNT_DISTINCT"].includes(spec.aggregation ?? "");
}

function splitOf(r: Result): Split | null {
  if (r.status !== "ok" || !r.series || r.series.length < 2 || r.call.derived) return null;
  if (!additiveMeasure(r)) return null;
  const dims = (r.call.dimension ?? []).filter((d) => !TIME.test(d));
  if (dims.length !== 1 || (r.call.dimension ?? []).length !== 1) return null;
  const dim = dims[0]!;
  const rows = r.series.map((row) => ({ label: String(row[dim] ?? ""), value: num(row["value"]), pct: num(row["share_of_distinct_pct"]) }));
  if (rows.some((x) => !x.label || x.value === null)) return null;
  const sum = rows.reduce((a, x) => a + x.value!, 0);
  if (sum <= 0) return null;
  // a count of distinct entities: its share is over the distinct total the data service reports
  const total = rows.every((x) => x.pct !== null) && num(r.distinctTotal) !== null ? r.distinctTotal! : sum;
  return { r, dim, total, rows: rows.map((x) => ({ label: x.label, value: x.value!, share: x.pct ?? (100 * x.value!) / total })) };
}

const statedPercents = (answer: string) => [...answer.matchAll(/(\d+(?:\.\d+)?)\s?%/g)].map((m) => Number(m[1]));
const states = (pcts: number[], share: number) => pcts.some((p) => Math.abs(p - share) < 0.06 || Math.abs(p - Math.round(share)) < 1e-9);

/**
 * s4: two executed breakdowns of the same split over the same window (sales
 * and customers by customer type) — when the answer states a row's share of
 * one and not of the other, the line gives both, each with its own base.
 */
export function bothSharesLine(gathered: Result[], answer: string, question: string): string | null {
  const splits = gathered.map(splitOf).filter((s): s is Split => !!s);
  const pcts = statedPercents(answer);
  for (let i = 0; i < splits.length; i++) {
    for (let j = i + 1; j < splits.length; j++) {
      const a = splits[i]!;
      const b = splits[j]!;
      if (a.dim !== b.dim || JSON.stringify(a.r.call.dateRange ?? null) !== JSON.stringify(b.r.call.dateRange ?? null) || a.r.call.metric === b.r.call.metric) continue;
      const labels = new Set(a.rows.map((x) => x.label.toLowerCase()));
      if (b.rows.length !== a.rows.length || !b.rows.every((x) => labels.has(x.label.toLowerCase()))) continue;
      const aSaid = a.rows.some((x) => states(pcts, x.share));
      const bSaid = b.rows.some((x) => states(pcts, x.share));
      if (aSaid === bSaid) continue;
      // the row: the one the question names, else the one the answer names first, else the
      // largest. It used to fall back to the SMALLEST share, which on a 327-product split quoted
      // "Shoe Charm - Astronaut is 0.0% … (₹40 of ₹19.97L)" under a top-products answer (24-Nov-2026 dev).
      const at = (text: string, x: { label: string }) =>
        text.toLowerCase().search(new RegExp(`(?<![a-z])${x.label.toLowerCase().replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?![a-z])`));
      const inAnswer = a.rows
        .map((x) => ({ x, pos: at(answer, x) }))
        .filter((h) => h.pos >= 0)
        .sort((h, k) => h.pos - k.pos || k.x.label.length - h.x.label.length);
      const pick = a.rows.find((x) => at(question, x) >= 0) ?? inAnswer[0]?.x ?? [...a.rows].sort((x, y) => y.share - x.share)[0]!;
      const other = b.rows.find((x) => x.label.toLowerCase() === pick.label.toLowerCase())!;
      // a share that reads 0.0% on both bases says nothing
      if (pick.share.toFixed(1) === "0.0" && other.share.toFixed(1) === "0.0") continue;
      const part = (s: Split, x: { value: number; share: number }) =>
        `${x.share.toFixed(1)}% of ${measureName(s.r).toLowerCase()} (${isRupees(s.r) ? `${rupeesShort(x.value)} of ${rupeesShort(s.total)}` : `${Math.round(x.value).toLocaleString("en-IN")} of ${Math.round(s.total).toLocaleString("en-IN")}`})`;
      return `Read as: two shares — ${pick.label} is ${part(a, pick)} and ${part(b, other)}.`;
    }
  }
  return null;
}

// ── rows dated by the entity's own date ──────────────────────────────────────

/** Tables whose rows are entities with their own date axis ("one row per product …; product_launch_date is the date axis"). */
function entityDateColumns(): Map<string, string> {
  const out = new Map<string, string>();
  for (const t of Object.values(SEMANTIC_LAYER.tables)) {
    if (t.dateColumn && /^one row per /i.test(t.grain ?? "") && new RegExp(`\\b${t.dateColumn}\\b.*date axis`, "i").test(t.grain ?? "")) out.set(t.dateColumn, t.name);
  }
  return out;
}

/** True when the call puts no window on `column` (no dateRange, no step filter on it). */
function unwindowed(r: Result, column: string): boolean {
  if (r.call.dateRange) return false;
  const steps = (r.call.derived?.query as { steps?: { dateRange?: unknown; where?: { column?: string }[] }[] } | undefined)?.steps ?? [];
  return !steps.some((s) => s.dateRange || (s.where ?? []).some((w) => w?.column === column));
}

/**
 * s5: rows that carry an entity's own date (a product's launch date) when no
 * window was put on that date — the line says the range the rows span, so
 * "newly launched" is never silently "every launch".
 */
export function entityDateLine(gathered: Result[], answer = ""): string | null {
  const cols = entityDateColumns();
  let best: { col: string; dates: string[] } | null = null;
  for (const r of gathered) {
    if (r.status !== "ok" || !r.series?.length) continue;
    for (const [col] of cols) {
      const dates = r.series.map((row) => row[col]).filter((v): v is string => typeof v === "string" && /^\d{4}-\d{2}-\d{2}/.test(v)).map((v) => v.slice(0, 10)).sort();
      if (dates.length < 2 || !unwindowed(r, col)) continue;
      if ((Date.parse(dates.at(-1)!) - Date.parse(dates[0]!)) / 86_400_000 < 28) continue;
      // the widest such result is the one the answer's list reads
      if (!best || dates.length > best.dates.length) best = { col, dates };
    }
  }
  if (!best) return null;
  const line = `Read as: no window was put on the ${best.col.replace(/_/g, " ")} — the ${best.dates.length} rows run from ${dayText(best.dates[0]!)} to ${dayText(best.dates.at(-1)!)}.`;
  return answer.includes(line) ? null : line;
}

// ── a window a rule chose ────────────────────────────────────────────────────

/** s7: the rule peak-window.ts applied, as it wrote it on the result. */
export function windowRuleLines(gathered: Result[], answer = ""): string | null {
  const rules = [...new Set(gathered.map((r) => r.windowRule).filter((x): x is string => !!x))].filter((x) => !answer.includes(x));
  return rules.length ? rules.join("\n\n") : null;
}

/** The year the window-year guard read (date-context.ts) — added by finalize whatever the flags, as the guard runs whatever the flags. */
export function yearRuleLines(gathered: Pick<Result, "yearRule">[], answer = ""): string | null {
  const rules = [...new Set(gathered.map((r) => r.yearRule).filter((x): x is string => !!x))].filter((x) => !answer.includes(x));
  return rules.length ? rules.join("\n\n") : null;
}

// ── a week, read two ways ────────────────────────────────────────────────────

const WEEK_WORDS = /\b(?:this|last|past|previous|prior)\s+week\b|\bweek\s+(?:before|earlier)\b|\bweek[- ]on[- ]week\b|\bwow\b/i;
const THIS_WEEK = /\bthis week\b/i;

/**
 * Fix 2 (6-Oct-2026, PilotStore Ask r1 / s1): "last week" and "this week" have two
 * readings — the rolling 7 days ending on the latest data day (what the plan
 * ran) and the calendar week, Monday to Sunday. The data service computes the
 * calendar windows beside a rolling-7-day scalar (date_window.week_readings);
 * this line says which reading the answer used and gives the other from those
 * executed figures:
 *   "this week": the week so far (Mon – latest day, n of 7 days) against last
 *   full week, said not to be like for like;
 *   "last week": the last full Mon–Sun week against the one before, with the change.
 * Nothing when the question names no week, or the two readings are the same days.
 */
export function weekReadingLine(gathered: Result[], question: string, answer = ""): string | null {
  if (!WEEK_WORDS.test(question)) return null;
  const r = gathered.find((x) => x.status === "ok" && x.weekReadings?.length && x.window?.start && x.window?.end);
  if (!r) return null;
  const get = (k: string) => r.weekReadings!.find((w) => w.reading === k && typeof w.value === "number");
  const wtd = get("week_to_date");
  const full = get("last_full_week");
  const before = get("week_before_last");
  const fmt = (v: number) => (isRupees(r) ? rupeesShort(v) : Math.round(v).toLocaleString("en-IN"));
  const w = r.window!;
  if (full && full.start === w.start && full.end === w.end) return null; // the latest day is a Sunday: both readings agree
  const twin = gathered.find(
    (x) => x !== r && x.status === "ok" && x.window?.start && x.call.metric === r.call.metric && x.call.table === r.call.table &&
      JSON.stringify(x.call.filters ?? []) === JSON.stringify(r.call.filters ?? []) && !(x.call.dimension ?? []).length &&
      x.call.dateRange?.lastNDays === 7 && ((x.call.dateRange?.offsetDays ?? 0) === 7 || (x.call.dateRange?.offsetPeriods ?? 0) === 1),
  );
  const name = measureName(r);
  const rolling = `the last 7 days, ${rangeText(w.start!, w.end!)}${twin ? `, against the 7 days before, ${rangeText(twin.window!.start!, twin.window!.end!)}` : ""}`;
  const pct = (a: number, b: number) => (b > 0 ? ` (${a >= b ? "+" : "−"}${(Math.abs(a - b) / b * 100).toFixed(1)}%)` : "");
  let calendar: string | null = null;
  if (THIS_WEEK.test(question) && wtd && full) {
    calendar = `this week so far, ${rangeText(wtd.start, wtd.end)} (${wtd.days} of 7 days), is ${fmt(wtd.value!)} against ${fmt(full.value!)} for last week, ${rangeText(full.start, full.end)} — not like for like until the week is complete`;
  } else if (full && before) {
    calendar = `last week, ${rangeText(full.start, full.end)}, is ${fmt(full.value!)} against ${fmt(before.value!)} for ${rangeText(before.start, before.end)}${pct(full.value!, before.value!)}`;
  }
  if (!calendar) return null;
  const line = `Read as: the week here is ${rolling}. As calendar weeks (Monday to Sunday), ${name} for ${calendar}.`;
  return answer.includes(line) ? null : line;
}

// ── B8 (7-Oct-2026): a column's declared reading (J11) ──────────────────────

/** Every string a value holds, deep (a derived query's step fields). */
function stringsIn(v: unknown, out: Set<string> = new Set()): Set<string> {
  if (typeof v === "string") out.add(v);
  else if (Array.isArray(v)) v.forEach((x) => stringsIn(x, out));
  else if (v && typeof v === "object") Object.values(v).forEach((x) => stringsIn(x, out));
  return out;
}

/** The columns with a declared reading (ColumnDef.readAs) one executed call used: its dimensions, filters, row keys, a windowed date column, and a custom formula's steps. */
function readAsColumnsOf(r: Result): { table: string; column: string; readAs: string }[] {
  const out: { table: string; column: string; readAs: string }[] = [];
  const add = (table: string, used: Set<string>, windowed: boolean) => {
    const t = SEMANTIC_LAYER.tables[table];
    for (const c of t?.columns ?? []) {
      if (!c.readAs) continue;
      if (used.has(c.name) || (windowed && t!.dateColumn === c.name)) out.push({ table, column: c.name, readAs: c.readAs });
    }
  };
  const rowKeys = new Set(Object.keys(r.series?.[0] ?? {}));
  const steps = (r.call.derived?.query as { steps?: { from?: string; dateRange?: unknown }[] } | undefined)?.steps;
  if (steps?.length) {
    for (const s of steps) if (s.from) add(s.from, new Set([...stringsIn(s), ...rowKeys]), !!s.dateRange);
  } else {
    const used = new Set([...(r.call.dimension ?? []), ...(r.call.filters ?? []).map((f) => f.column), ...rowKeys]);
    add(r.call.table, used, !!r.call.dateRange);
  }
  return out;
}

/**
 * J11: a column whose everyday word has two readings declares the one the
 * data takes (ColumnDef.readAs — a launch date is the first SALE, not the
 * listing date). When an executed call used it, the answer says that reading:
 * one line from the definition, never from the answer's words.
 */
export function definitionReadingLine(gathered: Result[], answer = ""): string | null {
  const readings: string[] = [];
  for (const r of gathered) {
    if (r.status !== "ok") continue;
    for (const c of readAsColumnsOf(r)) if (!readings.includes(c.readAs)) readings.push(c.readAs);
  }
  const fresh = readings.filter((x) => !answer.includes(x));
  return fresh.length ? `Read as: ${fresh.join("; ")}.` : null;
}

// ── B8: the comparison a metric makes, beside the one asked (J9) ────────────

const wordSet = (s: string) => new Set(s.toLowerCase().split(/[^a-z0-9]+/).filter((w) => w.length > 1));
const sameWords = (a: string, b: string) => {
  const x = wordSet(a);
  const y = wordSet(b);
  return x.size === y.size && [...x].every((w) => y.has(w));
};

/**
 * J9: a registered metric that compares two sides declares them
 * (MetricDef.comparison — "orders with {anchor} against orders without
 * {anchor}"). When the router's reading names the comparison the question
 * asks and an executed metric compared declared sides, the line states both,
 * so a different comparison (with vs without Socks, for socks-only vs socks +
 * DIY kit) is never silent. Whether the two MEAN the same is not judged here
 * (Jev rule comparison_mismatch); only an identical wording is left unsaid.
 */
export function comparisonReadingLine(gathered: Result[], asked: string | undefined, answer = ""): string | null {
  for (const r of gathered) {
    if (r.status !== "ok") continue;
    const def = metricDef(r);
    if (!def?.comparison) continue;
    const made = comparisonMade(def.comparison, r.call.filters ?? []);
    if (!made) continue;
    // Retest-b9 J9: a comparison whose sides depend on the call ({partner}: aov_basket_mix ran "Socks only vs
    // Socks + anything else" with no partner, "Socks only vs Socks + DIY kit" with one) is stated whatever the
    // router read; a fixed comparison (aov_with_category) only beside an asked one (B8)
    const varies = /\{partner(?:\|[^}]*)?\}/.test(def.comparison);
    if (!asked?.trim() && !varies) continue;
    if (asked?.trim() && sameWords(made, asked)) return null;
    // a display name with placeholders ("Order Value: X Alone vs X with Y") is not the owner's words
    const head = /\b[XY]\b/.test(measureName(r)) ? `the comparison made is ${made}` : `${measureName(r)} compares ${made}`;
    const line = asked?.trim() ? `Read as: ${head}; the comparison asked was ${asked.trim().replace(/[.;]+$/, "")}.` : `Read as: ${head}.`;
    return answer.includes(line) ? null : line;
  }
  return null;
}

/**
 * The comparison a call made, from the metric's declared template: `{anchor}`
 * is the first eq filter that is not a partner, `{partner|words}` the eq filter
 * on a with_* column (the partner), else the words after the bar. Null when the
 * template needs an anchor and the call has none.
 */
function comparisonMade(template: string, filters: NonNullable<Result["call"]["filters"]>): string | null {
  const eq = filters.filter((f) => f.op === "eq" && typeof f.value === "string");
  const anchor = eq.find((f) => !/^with_/.test(f.column))?.value as string | undefined;
  const partner = eq.find((f) => /^with_/.test(f.column))?.value as string | undefined;
  if (/\{anchor\}/.test(template) && !anchor) return null;
  return template.replace(/\{anchor\}/g, anchor ?? "").replace(/\{partner(?:\|([^}]*))?\}/g, (_m, alt: string | undefined) => partner ?? alt ?? "the partner");
}

// ── B8: a week cut by the data's last day ───────────────────────────────────

/**
 * Week labels: a week bucket the data's last day (or a window's first day)
 * cuts is labelled by its last day ON RECORD and marked partial by the
 * executor (metric-tool.ts clampPartialWeeks writes result.partialWeeks);
 * the line says which weeks are partial and how many of their 7 days they hold.
 */
export function partialWeekLine(gathered: Result[], answer = ""): string | null {
  const seen = new Map<string, string>();
  for (const r of gathered) {
    for (const w of r.partialWeeks ?? []) {
      const k = `${w.start}|${w.end}`;
      if (!seen.has(k)) seen.set(k, `the week of ${rangeText(w.start, w.end)} is partial, ${w.days} of 7 days${w.cutBy === "data" ? `, as the data ends on ${dayText(w.end)}` : ", as the window starts mid-week"}`);
    }
  }
  if (!seen.size) return null;
  const line = `Read as: ${[...seen.values()].join("; ")}.`;
  return answer.includes(line) ? null : line;
}

/** The reading lines for one answer, in order; [] when none applies. `comparison` is the router reading's asked comparison (B8). */
export function readingLines(gathered: Result[], ctx: { question: string; storeList?: string; comparison?: string }, answer: string): string[] {
  return [
    windowRuleLines(gathered, answer),
    weekReadingLine(gathered, ctx.question, answer),
    partialWeekLine(gathered, answer),
    noOpFilterLine(gathered, ctx, answer),
    bothSharesLine(gathered, answer, ctx.question),
    entityDateLine(gathered, answer),
    definitionReadingLine(gathered, answer),
    comparisonReadingLine(gathered, ctx.comparison, answer),
  ].filter((x): x is string => !!x);
}
