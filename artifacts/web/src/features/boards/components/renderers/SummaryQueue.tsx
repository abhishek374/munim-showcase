/**
 * SummaryQueue — the ONE generic renderer for the `summary_queue` component:
 * a board's "what needs you today" block, its cross-tile issues ranked by
 * impact, each optionally single-tap resolvable.
 *
 * The renderer owns the reusable machinery — the empty state, the collapse-to-N
 * "Show more", and (when enabled) the single-tap resolve state — while each
 * tile supplies its exact item row via `renderItem`, receiving `resolved` +
 * `toggle` for the row it draws. That keeps inv-summary (resolve + collapse)
 * and prod-exceptions (static list) byte-identical to their bespoke versions
 * while sharing one engine.
 *
 * FOLLOW-UP (founder ruling, locked 2026-08-20): single-tap resolve is THE
 * summary_queue model, and prod-exceptions should converge onto it (gain
 * resolve + collapse) — a deliberate design change deferred out of this
 * byte-identical pass. Resolve is also session-only today; the ruling's
 * persistence (item id + timestamp, trigger-gated regen) is future work.
 */
import { useState, type ReactNode } from "react"

interface RenderItemCtx {
  index: number
  /** True when this item has been single-tap resolved (only if `resolvable`). */
  resolved: boolean
  /** Toggle this item's resolved state (session-only). */
  toggle: () => void
}

interface SummaryQueueProps<Item> {
  items: Item[]
  /** Shown when there are no items. */
  emptyText: string
  /** Optional class on the list wrapper (inv-summary uses "pb-1"). */
  wrapperClassName?: string
  /** If set, collapse to N items with a "Show more · X more" toggle. */
  collapseAt?: number
  /** Enable single-tap resolve (the row reads `resolved`/`toggle` from ctx). */
  resolvable?: boolean
  /** The tile's exact item row — returns a keyed element. */
  renderItem: (item: Item, ctx: RenderItemCtx) => ReactNode
}

export function SummaryQueue<Item>({
  items,
  emptyText,
  wrapperClassName,
  collapseAt,
  resolvable,
  renderItem,
}: SummaryQueueProps<Item>) {
  const [expanded, setExpanded] = useState(false)
  // Session-only: resolving an item dims + strikes it; nothing persists yet.
  const [resolved, setResolved] = useState<Set<number>>(new Set())

  if (items.length === 0) {
    return (
      <div className="px-4 md:px-5 pb-4 text-[13px]" style={{ color: "var(--mut)" }}>
        {emptyText}
      </div>
    )
  }

  const toggle = (i: number) =>
    setResolved((prev) => {
      const next = new Set(prev)
      next.has(i) ? next.delete(i) : next.add(i)
      return next
    })

  const visible = collapseAt != null && !expanded ? items.slice(0, collapseAt) : items

  return (
    <div className={wrapperClassName}>
      {visible.map((it, i) =>
        renderItem(it, { index: i, resolved: resolvable ? resolved.has(i) : false, toggle: () => toggle(i) }),
      )}
      {collapseAt != null && items.length > collapseAt && (
        <button
          onClick={() => setExpanded((v) => !v)}
          className="text-[11.5px] font-medium px-4 md:px-5 py-2.5"
          style={{ color: "var(--acc)" }}
          data-no-print
        >
          {expanded ? "− show fewer" : `Show more · ${items.length - collapseAt} more`}
        </button>
      )}
    </div>
  )
}
