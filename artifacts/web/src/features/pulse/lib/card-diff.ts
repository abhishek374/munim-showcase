/**
 * Row/column diff between a pulse card's current answer and the modified
 * answer Munim proposes — the source of the proposal card's "Rows 8 → 7 ·
 * Remove · Add" lines and of the struck/NEW tags on the previewed card.
 *
 * Computed client-side because the server returns the COMPLETE modified
 * card, not a diff (docs/design/pulse-studio/OPEN-QUESTIONS.md). Rows key by
 * their first column (the label column in every table Munim draws); columns
 * by name. Pure and dependency-free so it is unit-tested directly.
 */
export type TableRow = Record<string, unknown>

export interface CardDiff {
  /** Column names in display order: current columns first, then new ones. */
  columns: string[]
  removedColumns: string[]
  addedColumns: string[]
  /** Merged rows in display order: current rows (kept or removed) then added. */
  rows: { key: string; status: "kept" | "removed" | "added"; values: TableRow }[]
  removedRows: string[]
  addedRows: string[]
  before: number
  after: number
  /** True when the row set or the column set changed — the "structural" chip. */
  structural: boolean
  /**
   * True when the diff can be trusted: both sides are tables and at least one
   * row key matched. Otherwise the proposal shows "Card recomputed — compare
   * on the preview" and no rows/remove/add block — never a wrong diff
   * (OPEN-QUESTIONS §7, design 2-Sep).
   */
  confident: boolean
}

function tableOf(answer: unknown): TableRow[] {
  const a = answer as { tableData?: unknown } | null | undefined
  return Array.isArray(a?.tableData) ? (a!.tableData as TableRow[]).filter((r) => r && typeof r === "object") : []
}

function columnsOf(rows: TableRow[]): string[] {
  const seen: string[] = []
  for (const r of rows) for (const k of Object.keys(r)) if (!seen.includes(k)) seen.push(k)
  return seen
}

export function rowKey(row: TableRow, columns: string[]): string {
  const first = columns[0]
  const v = first ? row[first] : undefined
  return v == null ? JSON.stringify(row) : String(v).trim().toLowerCase()
}

/** Diff two answers (each `{ tableData?: Record<string, unknown>[] }`). */
export function diffCardAnswers(current: unknown, proposed: unknown): CardDiff {
  const before = tableOf(current)
  const after = tableOf(proposed)
  const beforeCols = columnsOf(before)
  const afterCols = columnsOf(after)
  const removedColumns = beforeCols.filter((c) => !afterCols.includes(c))
  const addedColumns = afterCols.filter((c) => !beforeCols.includes(c))
  const columns = [...beforeCols, ...addedColumns]

  const afterByKey = new Map(after.map((r) => [rowKey(r, afterCols), r] as const))
  const beforeKeys = new Set(before.map((r) => rowKey(r, beforeCols)))

  const rows: CardDiff["rows"] = []
  const removedRows: string[] = []
  const addedRows: string[] = []
  for (const r of before) {
    const key = rowKey(r, beforeCols)
    const next = afterByKey.get(key)
    if (next) rows.push({ key, status: "kept", values: next })
    else {
      rows.push({ key, status: "removed", values: r })
      removedRows.push(labelOf(r, beforeCols))
    }
  }
  for (const r of after) {
    const key = rowKey(r, afterCols)
    if (!beforeKeys.has(key)) {
      rows.push({ key, status: "added", values: r })
      addedRows.push(labelOf(r, afterCols))
    }
  }
  return {
    columns,
    removedColumns,
    addedColumns,
    rows,
    removedRows,
    addedRows,
    before: before.length,
    after: after.length,
    structural: removedRows.length > 0 || addedRows.length > 0 || removedColumns.length > 0 || addedColumns.length > 0,
    confident: before.length > 0 && after.length > 0 && rows.some((r) => r.status === "kept"),
  }
}

function labelOf(row: TableRow, columns: string[]): string {
  const first = columns[0]
  const v = first ? row[first] : undefined
  return v == null ? "(row)" : String(v)
}
