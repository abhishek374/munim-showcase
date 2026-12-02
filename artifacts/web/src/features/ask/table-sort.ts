/**
 * Column sorting for every table Munim draws — the answer DataTable (Ask
 * tiles, chat, pulse previews) and the board grammar's DataTable (spec-authored
 * tiles) both run on the rules here, so the two families cannot drift.
 *
 * Semantics (Abhishek, 5-Sep; BOARD-DESIGN-GUIDELINES §16):
 *  - The DEFAULT order is the engine's own row order — usually the ranking
 *    the question asked for (biggest store first, worst margin first). It
 *    is never stored; "reset" just drops the override.
 *  - A header click cycles: sort → reverse → back to default. A number
 *    column sorts largest-first on the first click, a text column A→Z.
 *  - Summary rows (Total, Average, Overall, Others, Target…) are not peers
 *    of the rows they summarise: a sort pins them at the bottom, in their
 *    own order, with a divider above. See summaryDetector for how one is
 *    recognised — by label, and failing that by being the sum of the rest.
 *  - The override is remembered per person, per browser, per tile
 *    (localStorage keyed by user id — same scoping rationale as
 *    onboarding/tour-flag.ts: there is no user-preferences column and adding
 *    one is not worth it for a sort). It never changes what anyone else sees.
 *  - If the remembered column no longer exists (tile refreshed with a
 *    different shape) the override is ignored and the table falls back to
 *    engine order.
 */

export type SortDir = "asc" | "desc"

export interface TableSort {
  column: string
  dir: SortDir
}

export type ColumnKind = "number" | "text"

/** "₹48.02L" → 4802000, "1,627" → 1627, "40.4 days" → 40.4, "36.8%" → 36.8.
 *  Anything with structure beyond number + unit ("₹1.2K/sqft") returns null.
 *  (Moved here from AnswerVisual so the chart derivation and the sort share
 *  one reading of a cell.) */
export function parseCellNumber(v: unknown): number | null {
  if (typeof v === "number") return Number.isFinite(v) ? v : null
  if (typeof v !== "string") return null
  // "−₹71.0k" is how `inr` prints a negative (a minus before the symbol).
  const m = /^([−-]?)₹?\s*(-?[\d,]+(?:\.\d+)?)\s*(Cr|L|K)?\s*(?:%|days?|units?|SKUs?|bills?|stores?)?$/i.exec(v.trim())
  if (!m) return null
  const n = (m[1] ? -1 : 1) * Number(m[2]!.replace(/,/g, ""))
  if (!Number.isFinite(n)) return null
  const suffix = m[3]?.toUpperCase()
  return n * (suffix === "CR" ? 1e7 : suffix === "L" ? 1e5 : suffix === "K" ? 1e3 : 1)
}

/**
 * Sort-only reading of a formatted cell — deliberately more permissive than
 * parseCellNumber (which also decides chart shapes and must stay strict):
 *  - "▲12%" is 12, "▼3%" is -3 (the arrow carries the sign of a change);
 *  - "+3.2%" and "−3.2%" (unicode minus, as `pct` prints) are ±3.2;
 *  - "−₹1.2L" (as `inr` prints a negative) and "₹-1.2L" are -120000; "₹9.4k" is 9400;
 *  - a trailing unit word is ignored: "9d", "40.4 days", "12 bills", "2.1×".
 * Anything else — "—", "55–65", "≤ 8%", "Jayanagar" — is null.
 */
export function sortCellNumber(v: unknown): number | null {
  if (typeof v === "number") return Number.isFinite(v) ? v : null
  if (typeof v !== "string") return null
  let t = v.trim().replace(/−/g, "-").replace(/,/g, "")
  if (!t) return null
  let arrow = 0
  if (t.startsWith("▲")) {
    arrow = 1
    t = t.slice(1).trim()
  } else if (t.startsWith("▼")) {
    arrow = -1
    t = t.slice(1).trim()
  }
  const m = /^([+-]?)\s*₹?\s*([+-]?)(\d+(?:\.\d+)?)\s*(Cr|L|K)?\s*(?:%|×|x|d|days?|h|hrs?|min|units?|SKUs?|bills?|stores?|pairs?|pcs|rows?)?$/i.exec(t)
  if (!m) return null
  const neg = m[1] === "-" || m[2] === "-"
  const suffix = m[4]?.toUpperCase()
  // toPrecision(15) shaves the binary noise off 18.6 × 1e5 (1860000.0000000002).
  let n = Number((Number(m[3]) * (suffix === "CR" ? 1e7 : suffix === "L" ? 1e5 : suffix === "K" ? 1e3 : 1)).toPrecision(15))
  if (!Number.isFinite(n)) return null
  n = neg ? -n : n
  return arrow ? arrow * Math.abs(n) : n
}

export function isBlankCell(v: unknown): boolean {
  return v == null || (typeof v === "string" && (v.trim() === "" || v.trim() === "—" || v.trim() === "-"))
}

/** Numeric when at least half of the non-blank values (first 50) parse as
 *  numbers — "₹8.1L" counts, "Jayanagar" does not. */
export function kindOfValues(values: unknown[]): ColumnKind {
  const cells = values.slice(0, 50).filter((v) => !isBlankCell(v))
  if (!cells.length) return "text"
  const numeric = cells.filter((v) => sortCellNumber(v) !== null).length
  return numeric * 2 >= cells.length ? "number" : "text"
}

export function columnKind(rows: Record<string, unknown>[], column: string): ColumnKind {
  return kindOfValues(rows.map((r) => r[column]))
}

/** First click on a number column puts the biggest on top; on a text column,
 *  A→Z. The second click reverses; the third returns to the engine's order. */
export function nextTableSort(current: TableSort | null, column: string, kind: ColumnKind): TableSort | null {
  const first: SortDir = kind === "number" ? "desc" : "asc"
  if (!current || current.column !== column) return { column, dir: first }
  if (current.dir === first) return { column, dir: first === "asc" ? "desc" : "asc" }
  return null
}

/** Human label for the footer: "largest first" / "A to Z" etc. */
export function sortDirLabel(dir: SortDir, kind: ColumnKind): string {
  if (kind === "number") return dir === "desc" ? "largest first" : "smallest first"
  return dir === "asc" ? "A to Z" : "Z to A"
}

// ── Summary rows ─────────────────────────────────────────────────────────────

/**
 * Words that mark a row as a summary of the others rather than a peer. Whole
 * words only, so "Totalgaon Road" is a store and "Grand Total" is not; the
 * second group must be the entire label ("All", "Others", "Target"), because
 * "all" and "rest" inside a real name mean nothing.
 */
const SUMMARY_WORD = /\b(total|totals|subtotal|sub-total|average|avg|mean|median|overall|whole|combined|aggregate)\b/i
const SUMMARY_WHOLE = /^(all|all stores|all skus|network|others?|rest|remaining|everything else|target|targets|benchmark|goal)$/i

/** The column that names each row: the first mostly-text column, falling
 *  back to the first column at all. Not always the first key — a table can
 *  lead with a rank or a date. */
export function labelColumnOf(rows: Record<string, unknown>[]): string | undefined {
  if (!rows.length) return undefined
  const columns = Object.keys(rows[0]!).filter((k) => !k.startsWith("_"))
  return columns.find((c) => columnKind(rows, c) === "text") ?? columns[0]
}

export function isSummaryLabel(v: unknown): boolean {
  if (typeof v !== "string") return false
  const t = v.trim()
  return SUMMARY_WORD.test(t) || SUMMARY_WHOLE.test(t)
}

/**
 * Structural total detection: a value that equals the sum of every OTHER
 * value (within 1.5%) is a total row whatever it is called — "FY25-26",
 * "L12M", "Online net sales" — because a peer row is never, in practice, the
 * sum of all its peers. The tolerance is loose enough to survive the cells'
 * display rounding (`inr` prints ₹3.2L, not ₹3,21,900). Needs at least three
 * numbers and a non-zero remainder. Averages are NOT detected structurally (a
 * real row can sit at the mean by chance), so an average row must be
 * labelled.
 */
function structuralTotals(nums: (number | null)[]): boolean[] {
  const present = nums.filter((n): n is number => n !== null)
  if (present.length < 3) return nums.map(() => false)
  const sum = present.reduce((a, b) => a + b, 0)
  return nums.map((v) => {
    if (v === null) return false
    const others = sum - v
    return others !== 0 && Math.abs(v - others) <= Math.abs(others) * 0.015
  })
}

/** Builds the "is this a summary row?" test for one table + sort column. */
export function summaryDetector(
  rows: Record<string, unknown>[],
  sortColumn?: string,
  kind: ColumnKind = "text",
): (row: Record<string, unknown>) => boolean {
  const labelColumn = labelColumnOf(rows)
  const flags = summaryFlags(
    rows.map((r) => (sortColumn ? r[sortColumn] : undefined)),
    rows.map((r) => (labelColumn ? r[labelColumn] : undefined)),
    kind,
  )
  const byRow = new Map(rows.map((r, i) => [r, flags[i]!]))
  return (row) => byRow.get(row) ?? false
}

/** One flag per row: summary by label, or by being the structural total in
 *  the sorted number column. */
export function summaryFlags(values: unknown[], labels: unknown[], kind: ColumnKind): boolean[] {
  const byLabel = labels.map((l) => isSummaryLabel(l))
  if (kind !== "number") return byLabel
  const nums = values.map((v, i) => (byLabel[i] ? null : sortCellNumber(v)))
  const byStructure = structuralTotals(nums)
  return byLabel.map((b, i) => b || byStructure[i]!)
}

const collator = new Intl.Collator("en-IN", { numeric: true, sensitivity: "base" })

export interface SortOrder {
  /** Indexes into the input, in display order. */
  order: number[]
  /** Position in `order` where the pinned summary rows begin; -1 if none. */
  summaryFrom: number
}

/**
 * The one comparator both table families use. Stable; blanks and
 * unparseable cells sink to the bottom in BOTH directions so "—" never tops
 * a largest-first list; summary rows sink below even those, in their own
 * order.
 */
export function sortOrder(values: unknown[], labels: unknown[], dir: SortDir, kind: ColumnKind): SortOrder {
  const sign = dir === "asc" ? 1 : -1
  const summary = summaryFlags(values, labels, kind)
  const keyed = values.map((raw, index) => {
    const num = kind === "number" ? sortCellNumber(raw) : null
    const missing = kind === "number" ? num === null : isBlankCell(raw)
    return { index, num, text: raw == null ? "" : String(raw), missing, summary: summary[index]! }
  })
  keyed.sort((a, b) => {
    if (a.summary !== b.summary) return a.summary ? 1 : -1
    if (a.summary) return a.index - b.index
    if (a.missing !== b.missing) return a.missing ? 1 : -1
    if (!a.missing) {
      const cmp = kind === "number" ? (a.num as number) - (b.num as number) : collator.compare(a.text, b.text)
      if (cmp !== 0) return cmp * sign
    }
    return a.index - b.index
  })
  const summaryFrom = keyed.findIndex((k) => k.summary)
  return { order: keyed.map((k) => k.index), summaryFrom }
}

/** Record-shaped rows (the answer table): sort by a named column. */
export function sortRows<T extends Record<string, unknown>>(rows: T[], sort: TableSort | null, kind: ColumnKind): T[] {
  if (!sort) return rows
  const labelColumn = labelColumnOf(rows)
  const { order } = sortOrder(
    rows.map((r) => r[sort.column]),
    rows.map((r) => (labelColumn ? r[labelColumn] : undefined)),
    sort.dir,
    kind,
  )
  return order.map((i) => rows[i]!)
}

// ── Per-person memory ────────────────────────────────────────────────────────

export function tableSortStorageKey(userId: string, boardSlug: string, cardId: string): string {
  return `munim-table-sort:${userId}:${boardSlug}:${cardId}`
}

export function readTableSort(storageKey: string): TableSort | null {
  try {
    const raw = window.localStorage.getItem(storageKey)
    if (!raw) return null
    const parsed = JSON.parse(raw) as Partial<TableSort>
    if (typeof parsed.column !== "string" || (parsed.dir !== "asc" && parsed.dir !== "desc")) return null
    return { column: parsed.column, dir: parsed.dir }
  } catch {
    // Private browsing / restricted storage / corrupt JSON — engine order.
    return null
  }
}

export function writeTableSort(storageKey: string, sort: TableSort | null): void {
  try {
    if (sort) window.localStorage.setItem(storageKey, JSON.stringify(sort))
    else window.localStorage.removeItem(storageKey)
  } catch {
    // Nothing to fall back to — the sort just won't persist this run.
  }
}
