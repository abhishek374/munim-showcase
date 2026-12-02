/**
 * Root and symptoms on the client — pure (T4, tds-reading-2026-09-27-plan).
 *
 * The server stamps `cluster` on a row when ACTIONS_CLUSTER=on (never by
 * wording — a shared verified target or a declared lineage edge, see
 * api-server features/actions/cluster.ts). The list shows one root with its
 * children folded beneath it; a child whose root is NOT in the list (another
 * board's row, a muted board, a tile scoped to one board) stays an ordinary
 * row, so nothing is ever hidden without the row that explains it in view.
 *
 * The cluster line is added HERE and nowhere else, and only to a root with
 * its children in view and to those children: a row shown alone never says
 * "part of: …" about a root the reader cannot see.
 */
import type { BoardActionItem } from "./types"

export interface ClusteredRow {
  item: BoardActionItem
  /** Symptoms folded under this root — empty for a single or a child. */
  children: BoardActionItem[]
}

const withLine = (it: BoardActionItem): BoardActionItem =>
  it.cluster ? { ...it, body: `${it.body.replace(/\s+$/, "")} ${clusterLine(it.cluster)}.` } : it

export function groupByCluster(items: BoardActionItem[]): ClusteredRow[] {
  const roots = new Map<string, ClusteredRow>()
  for (const it of items) {
    if (it.cluster?.role === "root" && !roots.has(it.cluster.rootKey)) roots.set(it.cluster.rootKey, { item: it, children: [] })
  }
  const out: ClusteredRow[] = []
  for (const it of items) {
    const root = it.cluster?.role === "child" ? roots.get(it.cluster.rootKey) : undefined
    if (root && root.item !== it) {
      root.children.push(withLine(it))
      continue
    }
    out.push(roots.get(it.cluster?.rootKey ?? "")?.item === it ? roots.get(it.cluster!.rootKey)! : { item: it, children: [] })
  }
  for (const row of out) if (row.children.length) row.item = withLine(row.item)
  return out
}

/** The body line the server would have appended — mirrored for rows the client bodies (with-insights.ts). */
export function clusterLine(cluster: NonNullable<BoardActionItem["cluster"]>): string {
  return cluster.role === "child" ? `part of: ${cluster.label}` : cluster.label
}
