/**
 * Rebuild an answer card's ORIGINAL multi-column table from re-executed
 * metric calls (tracker row 238, 2026-08-30).
 *
 * The old fresh path flattened everything to label/value — one metric column
 * — so a "Store | Frozen Capital | Freeable by Transfer" card lost its third
 * column the moment it refreshed. Here each breakdown result sharing the
 * join dimension becomes one column, rows join on the dimension value, and
 * the original snapshot's column headers are reused when they still line up.
 *
 * Pure on purpose (no imports): the executor runs elsewhere and hands plain
 * shapes in, so this logic is testable without a network or a database.
 */

/**
 * How a column's values are denominated — resolved by the caller from the
 * metric's own semantic-layer `unit` (e.g. "INR", "₹/sqft", "%"), NOT guessed
 * from words in the metric's name here. A name-keyword regex used to live in
 * this module and missed anything whose metric name didn't happen to contain
 * one of a handful of words — first `frozen_capital`/`transfer_freeable`
 * (2026-08-30), then `target` (2026-09-01): both are genuinely ₹-denominated
 * metrics that a keyword list will always be one word behind. Same story for
 * "%" metrics: `vs_target` shipped raw "37.045" (2026-09-02) because the
 * column had no percentage case at all, only currency-or-plain. The semantic
 * layer already declares the unit per metric; ask it instead of re-guessing.
 */
export type ColumnFormat = "currency" | "percent" | "plain";

/** One re-executed breakdown, already reduced to plain rows. */
export interface BreakdownColumn {
  /** The metric identifier, for header fallback. */
  metric: string;
  format: ColumnFormat;
  /** dimension value → numeric value, in the executor's row order. */
  values: { label: string; value: number }[];
  /** The call's window in relative words ("Yesterday", "Last 7 days") —
   *  see relativeWindowLabel. Null for a fixed-date window. */
  window?: string | null;
  /** Days the window spans, unshifted windows only — the widest one orders
   *  the rows. Null for a shifted or fixed window. */
  spanDays?: number | null;
}

/** The subset of a metric call's dateRange this module reads. */
export interface RelativeRange {
  lastNDays?: number;
  offsetDays?: number;
  offsetPeriods?: number;
  mtd?: boolean;
  calendarMonths?: number;
  offsetMonths?: number;
  start?: string;
  end?: string;
}

/**
 * A column header that stays true on every refresh (founder, 24-Nov-2026: a
 * card refreshed daily kept "17 – 23 Nov 2026" over newer figures). The data
 * date goes in the card's one as-of line instead. Null for fixed dates, whose
 * header may name them.
 */
export function relativeWindowLabel(dr: RelativeRange | null | undefined): string | null {
  if (!dr || dr.start || dr.end) return null;
  if (dr.mtd) return "Month to date";
  if (dr.calendarMonths) {
    if (dr.calendarMonths === 1) return dr.offsetMonths ? `${dr.offsetMonths + 1} months ago` : "Last month";
    return dr.offsetMonths ? null : `Last ${dr.calendarMonths} months`;
  }
  const n = dr.lastNDays;
  if (!n) return null;
  const shift = (dr.offsetDays ?? 0) + (dr.offsetPeriods ?? 0) * n;
  if (!shift) return n === 1 ? "Yesterday" : `Last ${n} days`;
  if (n === 1 && shift === 7) return "Same day last week";
  if (n === 1 && shift === 1) return "Day before";
  if (shift === n) return `Previous ${n} days`;
  return `${n === 1 ? "Day" : `${n} days`}, ${shift} days earlier`;
}

/** Days an unshifted relative window spans; null otherwise. */
export function windowSpanDays(dr: RelativeRange | null | undefined): number | null {
  if (!dr || dr.start || dr.end || dr.offsetDays || dr.offsetPeriods || dr.offsetMonths) return null;
  if (dr.lastNDays) return dr.lastNDays;
  if (dr.calendarMonths) return dr.calendarMonths * 30;
  return null;
}

export interface JoinedTable {
  columns: string[];
  /** Display-formatted cells, one row per entity, sorted by the first value
   *  column descending — the order the original answers ship in. */
  rows: Record<string, string>[];
}

/** ₹1.42Cr / ₹21.3L / ₹458 — the house formatting ladder. */
export function inrCompact(n: number): string {
  const abs = Math.abs(n);
  if (abs >= 1_00_00_000) return `₹${(n / 1_00_00_000).toFixed(2)}Cr`;
  if (abs >= 1_00_000) return `₹${(n / 1_00_000).toFixed(1)}L`;
  if (abs >= 1_000) return `₹${(n / 1_000).toFixed(1)}K`;
  return `₹${Math.round(n).toLocaleString("en-IN")}`;
}

/** "37.0%" — 1 decimal, no sign. This is an achievement ratio (MTD ÷
 *  target × 100), not a delta, so it never carries the +/− that pulse cards'
 *  `pct()` uses for vs-forecast swings. */
export function formatPercent(n: number): string {
  return `${n.toFixed(1)}%`;
}

function formatCell(n: number, format: ColumnFormat): string {
  switch (format) {
    case "currency":
      return inrCompact(n);
    case "percent":
      return formatPercent(n);
    case "plain":
      return n.toLocaleString("en-IN");
  }
}

/** "store_id" → "Store"; "category" → "Category". Header of last resort. */
function prettyHeader(name: string): string {
  const base = name.replace(/_id$/, "").replace(/_/g, " ");
  return base.charAt(0).toUpperCase() + base.slice(1);
}

/**
 * Join breakdown columns into the original table shape.
 *
 * `originalColumns` are the snapshot tableData's headers ([entity, m1, m2…]);
 * they are reused VERBATIM when their count still matches the re-executed
 * columns — the card must keep reading like the card — and fall back to
 * prettified metric names when the recipe and the snapshot have drifted.
 * Returns null when there is nothing to join.
 */
export function joinBreakdownColumns(
  dimension: string,
  breakdowns: BreakdownColumn[],
  originalColumns: string[],
): JoinedTable | null {
  const usable = breakdowns.filter((b) => b.values.length > 0);
  if (!usable.length) return null;

  const headersAlign = originalColumns.length === usable.length + 1;
  const entityHeader = headersAlign ? originalColumns[0]! : prettyHeader(dimension);
  // Columns over relative windows are named by the window, never by the dates
  // the answer was first made on (those went stale on refresh). One metric
  // over several windows reads "Yesterday | Last 7 days"; several metrics
  // keep their name before the window.
  const windowed = usable.some((b) => b.window);
  const oneMetric = new Set(usable.map((b) => b.metric)).size === 1;
  const used = new Set<string>([entityHeader]);
  const valueHeaders = usable.map((b, i) => {
    let h: string;
    if (windowed && b.window) h = oneMetric ? b.window : `${prettyHeader(b.metric)} · ${b.window}`;
    else h = headersAlign && !windowed ? originalColumns[i + 1]! : prettyHeader(b.metric);
    // Two columns under one header would overwrite each other's cells.
    let unique = h;
    for (let k = 2; used.has(unique); k++) unique = `${h} (${k})`;
    used.add(unique);
    return unique;
  });

  // Rows come from, and sort by, the WIDEST unshifted window when there is
  // one (founder, 24-Nov: the category card is read by its last 7 days, and a
  // category with no sale yesterday must still be listed); else the first
  // column. Other columns fill in per entity and show "—" where the re-run
  // had no row, never a fabricated zero.
  let primary = 0;
  usable.forEach((b, i) => {
    if ((b.spanDays ?? 0) > (usable[primary]!.spanDays ?? 0)) primary = i;
  });
  const ordered = [...usable[primary]!.values].sort((a, b) => b.value - a.value);
  const lookups = usable.map((b) => new Map(b.values.map((v) => [v.label, v.value])));

  const rows = ordered.map((entity) => {
    const row: Record<string, string> = { [entityHeader]: entity.label };
    usable.forEach((b, i) => {
      const v = lookups[i]!.get(entity.label);
      row[valueHeaders[i]!] = v == null ? "—" : formatCell(v, b.format);
    });
    return row;
  });

  return { columns: [entityHeader, ...valueHeaders], rows };
}

/**
 * Deterministic 1–2 line note when the narration model is unavailable —
 * real numbers from the joined table, never blocked on Gemini.
 */
export function fallbackAnswerNote(table: JoinedTable, dateLabel: string): string {
  const [entityHeader, firstValue] = [table.columns[0]!, table.columns[1]];
  const top = table.rows[0];
  if (!top || !firstValue) return `${table.rows.length} rows as of ${dateLabel}.`;
  return (
    `${top[entityHeader]} leads ${firstValue.toLowerCase()} at ${top[firstValue]} ` +
    `across ${table.rows.length} ${entityHeader.toLowerCase()}s. As of ${dateLabel}.`
  );
}


const DAY_MS = 86_400_000;

/**
 * Make a saved recipe keep meaning what it meant (24-Nov-2026: Munim saved
 * "yesterday" as {start: 23 Nov, end: 23 Nov} beside {lastNDays: 1}, so the
 * card carried a duplicate column that would stay stuck on 23 Nov forever).
 *
 * A fixed window ENDING on the card's own data date (`lastDay`, the day its
 * numbers ran to when it was made) is the asker's "latest N days" written as
 * dates: it becomes {lastNDays: N}, any offset kept. A fixed window ending on
 * another date is a real fixed period and stays. Identical calls then
 * collapse into one.
 */
export function relativizeCalls<T extends { dateRange?: object | null }>(calls: T[], lastDay: string | null | undefined): T[] {
  const day = typeof lastDay === "string" && /^\d{4}-\d{2}-\d{2}$/.test(lastDay) ? lastDay : null;
  const out: T[] = [];
  const seen = new Set<string>();
  for (const call of calls) {
    let next = call;
    const dr = (call.dateRange ?? null) as (RelativeRange & Record<string, unknown>) | null;
    if (day && dr && typeof dr.start === "string" && dr.end === day && !dr.lastNDays) {
      const n = Math.round((Date.parse(day) - Date.parse(dr.start)) / DAY_MS) + 1;
      if (Number.isFinite(n) && n >= 1) {
        const { start: _s, end: _e, ...rest } = dr;
        next = { ...call, dateRange: { ...rest, lastNDays: n } } as T;
      }
    }
    const key = JSON.stringify(next);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(next);
  }
  return out;
}
