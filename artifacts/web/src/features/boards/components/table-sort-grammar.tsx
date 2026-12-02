/**
 * Header-click sorting for the board grammar's tables (BOARD-DESIGN-GUIDELINES
 * §16). The rules — click cycle, numeric parsing of formatted cells, summary
 * rows pinned under a divider, per-person memory — live in
 * `features/ask/table-sort.ts` and are shared with the answer table; this file
 * is the React half that lets a spec-authored tile inherit them with no work.
 *
 * How a tile gets sorting for free: its rows are opaque `<tr>` elements built
 * by the tile (`renderRow`, or a `body` node), so the grammar reads each cell's
 * TEXT out of the React element tree — the same "₹18.6L" / "+3.2%" / "9d" the
 * reader sees — and sorts on that. A `MetricCell` contributes its `main`, a
 * `SkuCell` its `name`. No accessor to write, no column config to keep in step
 * with the cells.
 *
 * Two entry points:
 *  - `DataTable` (BoardChrome) sorts a FLAT table on its own: it plans over its
 *    thead/tbody children and bails, leaving the table untouched, when the body
 *    is not a plain list of rows.
 *  - Grouped renderers (`SectionedTable`, `FacetedTable`, `RankedActionList`)
 *    sort inside each group with `useGrammarSort` + `orderRendered`, and pass
 *    `sortable={false}` to DataTable so nothing sorts twice.
 *
 * Memory: `TileCard` provides a `TileSortScope` (user id + tile ref); a table
 * inside it remembers its sort under `munim-table-sort:<user>:<tileRef>:<hash
 * of header labels>` — the hash makes two tables in one tile distinct and
 * forgets the sort when the columns change. Outside a tile (Metrics page) the
 * sort works but is not remembered.
 */
import {
  Children,
  Fragment,
  cloneElement,
  createContext,
  isValidElement,
  useContext,
  useState,
  type ReactElement,
  type ReactNode,
} from "react"
import { ArrowDown, ArrowUp, ArrowUpDown } from "lucide-react"
import {
  kindOfValues,
  nextTableSort,
  readTableSort,
  sortCellNumber,
  sortDirLabel,
  sortOrder,
  writeTableSort,
  type ColumnKind,
  type TableSort,
} from "@/features/ask/table-sort"

// ── Scope (per-person memory) ────────────────────────────────────────────────

export interface TileSortScopeValue {
  userId: string | null
  tileRef: string
}

export const TileSortScopeContext = createContext<TileSortScopeValue | null>(null)

/** Wraps a tile's body; TileCard does this so every table inside remembers. */
export function TileSortScope({ value, children }: { value: TileSortScopeValue; children: ReactNode }) {
  return <TileSortScopeContext.Provider value={value}>{children}</TileSortScopeContext.Provider>
}

function hashLabels(labels: string[]): string {
  // djb2 — short, stable, good enough to tell two tables in one tile apart.
  let h = 5381
  const s = labels.join("|")
  for (let i = 0; i < s.length; i++) h = ((h << 5) + h + s.charCodeAt(i)) | 0
  return (h >>> 0).toString(36)
}

export function grammarStorageKey(scope: TileSortScopeValue | null, labels: string[]): string | undefined {
  if (!scope?.userId || !labels.length) return undefined
  return `munim-table-sort:${scope.userId}:${scope.tileRef}:${hashLabels(labels)}`
}

// ── Reading cells out of React elements ──────────────────────────────────────

/** Expand Fragments and arrays into a flat list of children. */
export function flattenChildren(node: ReactNode): ReactNode[] {
  const out: ReactNode[] = []
  Children.forEach(node, (child) => {
    if (isValidElement(child) && child.type === Fragment) {
      out.push(...flattenChildren((child.props as { children?: ReactNode }).children))
    } else if (child != null && typeof child !== "boolean") {
      out.push(child)
    }
  })
  return out
}

const PUNCT_LEAF = /^[+\-−·•×]$/

/** The visible text runs inside a node, in reading order. Knows the cell
 *  primitives: a MetricCell's `main` (then `sub`), a SkuCell's `name`. */
export function leafTexts(node: ReactNode, out: string[] = []): string[] {
  if (node == null || typeof node === "boolean") return out
  if (typeof node === "string" || typeof node === "number") {
    const s = String(node).trim()
    if (s && !PUNCT_LEAF.test(s)) out.push(s)
    return out
  }
  if (Array.isArray(node)) {
    node.forEach((n) => leafTexts(n, out))
    return out
  }
  if (isValidElement(node)) {
    const p = node.props as Record<string, unknown>
    if (typeof p.main === "string" || typeof p.main === "number") {
      out.push(String(p.main).trim())
      leafTexts(p.sub as ReactNode, out)
      return out
    }
    if (p.name !== undefined && p.children === undefined) {
      leafTexts(p.name as ReactNode, out)
      leafTexts(p.subtitle as ReactNode, out)
      return out
    }
    leafTexts(p.children as ReactNode, out)
  }
  return out
}

/** The header text of a <th>/<Th> element. */
export function headerLabel(cell: ReactNode): string {
  return leafTexts(isValidElement(cell) ? (cell.props as { children?: ReactNode }).children : cell).join(" ")
}

/** What a cell sorts on: for a number column, the first text run that reads
 *  as a number (the MetricCell main, not its "vs baseline" sub-line); for a
 *  text column, all its text. */
export function cellSortValue(leaves: string[], kind: ColumnKind): unknown {
  if (kind === "number") {
    for (const leaf of leaves) {
      const n = sortCellNumber(leaf)
      if (n !== null) return n
    }
    return null
  }
  return leaves.join(" ")
}

/**
 * Marks a row component as a PLAIN row: a hook-free function that returns one
 * <tr>/<Tr>. The grammar may then call it directly to read its cells, so a
 * tile that draws `renderRow={(r) => <SkuRow r={r} />}` sorts like one that
 * returns a bare <Tr>. Never mark a component that uses hooks — it would run
 * inside the table's render and corrupt the hook order.
 */
export function markPlainRow<C extends (props: never) => ReactNode>(component: C): C {
  return Object.assign(component, { plainRow: true as const })
}

function isPlainRowComponent(type: unknown): type is (props: unknown) => ReactNode {
  return typeof type === "function" && (type as { plainRow?: boolean }).plainRow === true
}

/** Per-column text runs for one rendered row (`<tr>` element). Null when the
 *  row is not a plain data row (wrong cell count, a colSpan cell, not a tr). */
export function rowLeaves(row: ReactNode, columnCount: number, rowTypes: unknown[]): string[][] | null {
  if (!isValidElement(row)) return null
  if (isPlainRowComponent(row.type)) return rowLeaves(row.type(row.props), columnCount, rowTypes)
  if (row.type !== "tr" && !rowTypes.includes(row.type)) return null
  const cells = flattenChildren((row.props as { children?: ReactNode }).children)
  if (cells.length !== columnCount) return null
  const leaves: string[][] = []
  for (const cell of cells) {
    if (!isValidElement(cell)) return null
    const p = cell.props as Record<string, unknown>
    if (p.colSpan != null && Number(p.colSpan) > 1) return null
    leaves.push(leafTexts(p.children as ReactNode))
  }
  return leaves
}

// ── Sort state ───────────────────────────────────────────────────────────────

export interface GrammarSort {
  labels: string[]
  sort: TableSort | null
  /** Index of the sorted column in `labels`, -1 when none (or the remembered
   *  column is gone). */
  activeIndex: number
  cycle: (index: number, kind: ColumnKind) => void
  reset: () => void
}

/** State + memory for one table. Call unconditionally; an empty `labels`
 *  list is a table that cannot sort. */
export function useGrammarSort(labels: string[]): GrammarSort {
  const scope = useContext(TileSortScopeContext)
  const storageKey = grammarStorageKey(scope, labels)
  const [state, setState] = useState<{ key: string | undefined; sort: TableSort | null }>(() => ({
    key: storageKey,
    sort: storageKey ? readTableSort(storageKey) : null,
  }))
  // The table's columns changed under us (a control switched the shape):
  // re-read the memory for the new shape rather than carrying the old sort.
  const sort = state.key === storageKey ? state.sort : storageKey ? readTableSort(storageKey) : null
  const activeIndex = sort ? labels.indexOf(sort.column) : -1
  const apply = (next: TableSort | null) => {
    setState({ key: storageKey, sort: next })
    if (storageKey) writeTableSort(storageKey, next)
  }
  return {
    labels,
    sort: activeIndex >= 0 ? sort : null,
    activeIndex,
    cycle: (index, kind) => {
      const label = labels[index]
      if (label == null) return
      apply(nextTableSort(activeIndex >= 0 ? sort : null, label, kind))
    },
    reset: () => apply(null),
  }
}

// ── Ordering opaque rows ─────────────────────────────────────────────────────

export interface OrderedGroup<T> {
  items: T[]
  /** Per item: the original index in the group's input. */
  originalIndex: number[]
  /** Position in `items` where the pinned summary rows begin; -1 if none. */
  summaryFrom: number
}

/**
 * Column kinds across every row of a table, from their text runs — computed
 * once over all groups so the header's first-click direction is the same
 * whichever section a value sits in.
 */
export function columnKinds(allLeaves: string[][][], columnCount: number): ColumnKind[] {
  return Array.from({ length: columnCount }, (_, c) =>
    kindOfValues(allLeaves.map((row) => cellSortValue(row[c] ?? [], "number") ?? row[c]?.join(" ") ?? null)),
  )
}

/** The label column: the first text column, else the first. */
export function labelIndexOf(kinds: ColumnKind[]): number {
  const i = kinds.indexOf("text")
  return i >= 0 ? i : 0
}

/** Order one group of items by their extracted cells. `leaves[i]` may be null
 *  for an item whose row is not a plain data row — such an item keeps its
 *  place relative to the others by being treated as blank. */
export function orderGroup<T>(
  items: T[],
  leaves: (string[][] | null)[],
  g: GrammarSort,
  kinds: ColumnKind[],
): OrderedGroup<T> {
  if (!g.sort || g.activeIndex < 0) {
    return { items, originalIndex: items.map((_, i) => i), summaryFrom: -1 }
  }
  const c = g.activeIndex
  const kind = kinds[c] ?? "text"
  const li = labelIndexOf(kinds)
  const values = leaves.map((row) => (row ? cellSortValue(row[c] ?? [], kind) : null))
  const labels = leaves.map((row) => (row ? row[li]?.join(" ") : ""))
  const { order, summaryFrom } = sortOrder(values, labels, g.sort.dir, kind)
  return { items: order.map((i) => items[i]!), originalIndex: order, summaryFrom }
}

// ── Chrome ───────────────────────────────────────────────────────────────────

/** Clone the tile's header cells with a sort button inside each sortable one.
 *  A <Th> gets `sort` (it paints aria-sort + the active colour); a raw <th>
 *  gets aria-sort directly. */
export function sortableHead(head: ReactNode, g: GrammarSort, kinds: ColumnKind[], sortableCols: boolean[]): ReactNode[] {
  const cells = flattenChildren(head)
  // A one-column list has nothing to sort against; leave its header plain.
  if (g.labels.length < 2) return cells
  return cells.map((cell, i) => {
    if (!isValidElement(cell) || !sortableCols[i]) return cell
    const el = cell as ReactElement<Record<string, unknown>>
    const active = g.activeIndex === i && g.sort
    const dir = active ? g.sort!.dir : null
    const kind = kinds[i] ?? "text"
    const next = nextTableSort(active ? g.sort : null, g.labels[i] ?? "", kind)
    const title = next ? `Sort by ${g.labels[i]}, ${sortDirLabel(next.dir, kind)}` : "Back to default order"
    const button = (
      <button
        type="button"
        onClick={() => g.cycle(i, kind)}
        aria-label={`Sort by ${g.labels[i]}`}
        title={title}
        className="group inline-flex items-center gap-1 hover:opacity-70"
        style={{ color: "inherit", font: "inherit", textAlign: "inherit" }}
        data-testid="sort-header"
      >
        {el.props.children as ReactNode}
        {dir ? (
          dir === "desc" ? <ArrowDown size={11} /> : <ArrowUp size={11} />
        ) : (
          <ArrowUpDown size={11} className="opacity-0 group-hover:opacity-40" data-no-print />
        )}
      </button>
    )
    const sortProp = dir === "asc" ? "ascending" : dir === "desc" ? "descending" : "none"
    return typeof el.type === "string"
      ? cloneElement(el, { "aria-sort": sortProp, key: el.key ?? i }, button)
      : cloneElement(el, { sort: sortProp, key: el.key ?? i }, button)
  })
}

/** The heavier rule above the pinned summary rows. */
export function SummaryDividerRow({ colSpan }: { colSpan: number }) {
  return (
    <tr aria-hidden="true" data-summary-divider="true">
      <td colSpan={colSpan} style={{ padding: 0, borderTop: "2px solid var(--mut2)" }} />
    </tr>
  )
}

/** The footer that names the active sort and offers the way back. */
export function SortFooter({ colSpan, g, kinds }: { colSpan: number; g: GrammarSort; kinds: ColumnKind[] }) {
  if (!g.sort || g.activeIndex < 0) return null
  return (
    <tfoot data-no-print>
      <tr>
        <td
          colSpan={colSpan}
          className="px-2.5 py-1.5 text-[11px]"
          style={{ color: "var(--mut2)", borderTop: "1px solid var(--rule)" }}
          data-testid="table-sort-note"
        >
          Sorted by {g.sort.column}, {sortDirLabel(g.sort.dir, kinds[g.activeIndex] ?? "text")}
          {" · "}
          <button
            type="button"
            onClick={g.reset}
            className="font-medium underline underline-offset-2"
            style={{ color: "var(--acc)" }}
            data-testid="reset-sort"
          >
            Reset to default order
          </button>
        </td>
      </tr>
    </tfoot>
  )
}

/**
 * The flat-table plan DataTable runs: read the header row and the body rows;
 * null when the body is not a plain list of data rows (a grouped renderer
 * owns those). `rowTypes` lists the row components that render a single
 * <tr> (BoardChrome's Tr) besides the intrinsic one.
 */
export interface FlatPlan {
  headRow: ReactElement<{ children?: ReactNode }>
  headCells: ReactNode[]
  labels: string[]
  rows: ReactNode[]
  leaves: (string[][] | null)[]
  kinds: ColumnKind[]
  sortableCols: boolean[]
}

export function planFlatTable(thead: ReactNode, tbody: ReactNode, rowTypes: unknown[]): FlatPlan | null {
  if (!isValidElement(thead) || !isValidElement(tbody)) return null
  const headRows = flattenChildren((thead.props as { children?: ReactNode }).children)
  const headRow = headRows[0]
  if (headRows.length !== 1 || !isValidElement(headRow)) return null
  const headCells = flattenChildren((headRow.props as { children?: ReactNode }).children)
  if (headCells.length < 2 || !headCells.every((c) => isValidElement(c))) return null
  const labels = headCells.map(headerLabel)
  // Fragments are opened (a `body` handed over as <>{rows}</> is one list),
  // but every leaf must then be a plain data row: a row + drill-panel pair
  // fails on the panel's colSpan cell, a multi-row component on its type, and
  // the table is left exactly as drawn.
  const rows = flattenChildren((tbody.props as { children?: ReactNode }).children)
  if (rows.length < 2) return null
  const leaves = rows.map((r) => rowLeaves(r, headCells.length, rowTypes))
  if (leaves.some((l) => l === null)) return null
  const kinds = columnKinds(leaves as string[][][], headCells.length)
  const sortableCols = headCells.map((_, c) => (leaves as string[][][]).some((row) => (row[c]?.length ?? 0) > 0))
  return { headRow: headRow as ReactElement<{ children?: ReactNode }>, headCells, labels, rows, leaves, kinds, sortableCols }
}
