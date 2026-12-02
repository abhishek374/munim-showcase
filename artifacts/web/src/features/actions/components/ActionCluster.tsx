/**
 * ClusterChildren — the fold under a root row (T4).
 *
 * One small mono toggle in the panel's own register ("+7 more, same cause"),
 * and the children drawn with the SAME <ActionItem> beneath it when open.
 * No other visual change: a root row looks like any row; its symptoms are
 * one click away, never a second list. The toggle stops propagation so
 * opening the fold never expands the root card.
 */
import * as React from "react"
import { ActionItem } from "./ActionItem"
import type { BoardActionItem } from "../types"

export function ClusterChildren({ children, showBoardChip = true }: { children: BoardActionItem[]; showBoardChip?: boolean }) {
  const [open, setOpen] = React.useState(false)
  const n = children.length
  if (n === 0) return null
  return (
    <div className="ml-[17px]" data-testid="cluster-children">
      <button
        type="button"
        aria-expanded={open}
        className="num text-[11px] underline underline-offset-2"
        style={{ color: "var(--acc)" }}
        onClick={(e) => {
          e.stopPropagation()
          setOpen((v) => !v)
        }}
      >
        {open ? `Hide ${n} more` : `+${n} more, same cause`}
      </button>
      {open && (
        <div className="flex flex-col gap-3.5 mt-2.5 pl-3" style={{ borderLeft: "1px dotted var(--rule2)" }}>
          {children.map((child) => (
            <ActionItem key={`${child.boardSlug}|${child.sourceTileKey}|${child.id}`} item={child} showBoardChip={showBoardChip} />
          ))}
        </div>
      )}
    </div>
  )
}
