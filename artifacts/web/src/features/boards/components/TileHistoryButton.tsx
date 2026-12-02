/**
 * A tile's last five edits — who, when, what — derived from the board's
 * version log (same source as the board-level history, so they never
 * disagree). Read-only: restoring is a board-level act and lives in the
 * "spec vN" chip.
 */
import { useState } from "react"
import { History } from "lucide-react"
import { useCardHistory, type CardHistoryEntry } from "@/features/boards/api"

const CHANGE_LABEL: Record<CardHistoryEntry["change"], string> = {
  added: "Added",
  renamed: "Renamed",
  edited: "Edited",
  moved: "Moved",
  removed: "Removed",
}

function when(iso: string): string {
  const d = new Date(iso)
  return Number.isNaN(d.getTime()) ? "" : d.toLocaleString("en-IN", { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" })
}

export function TileHistoryButton({ slug, cardId }: { slug: string; cardId: string }) {
  const [open, setOpen] = useState(false)
  const { data, isLoading } = useCardHistory(slug, cardId, open)
  return (
    <span className="relative inline-block">
      <button
        aria-label="Tile history"
        title="Last five edits of this tile"
        data-testid="tile-history"
        onClick={() => setOpen((v) => !v)}
        className="rounded-[6px] p-1 transition-colors"
        style={{ color: open ? "var(--acc)" : "var(--mut2)" }}
        onMouseEnter={(e) => (e.currentTarget.style.background = "var(--hov)")}
        onMouseLeave={(e) => (e.currentTarget.style.background = "")}
      >
        <History className="w-3.5 h-3.5" />
      </button>
      {open && (
        <div
          className="absolute right-0 z-40 mt-1.5 w-[300px] rounded-[12px] border shadow-lg overflow-hidden"
          style={{ borderColor: "var(--rule2)", background: "var(--surface)" }}
          data-testid="tile-history-list"
        >
          <div className="px-3 py-2 text-[11px] font-semibold border-b" style={{ borderColor: "var(--rule)", color: "var(--mut2)" }}>
            Tile history — last five edits
          </div>
          {isLoading && (
            <div className="px-3 py-3 text-[12px]" style={{ color: "var(--mut2)" }}>Loading…</div>
          )}
          {(data?.history ?? []).map((h) => (
            <div key={h.version} className="px-3 py-2 border-t text-[12px] flex items-start gap-2" style={{ borderColor: "var(--rule)" }}>
              <span className="shrink-0 font-medium" style={{ fontVariantNumeric: "tabular-nums" }}>v{h.version}</span>
              <span className="flex-1 min-w-0">
                <span className="block truncate" title={h.label}>
                  <span className="font-medium">{CHANGE_LABEL[h.change]}</span>
                  {h.label ? ` · ${h.label}` : ""}
                </span>
                <span className="block text-[11px]" style={{ color: "var(--mut2)" }}>
                  {[h.createdByEmail, when(h.createdAt)].filter(Boolean).join(" · ")}
                </span>
              </span>
            </div>
          ))}
          {data && data.history.length === 0 && (
            <div className="px-3 py-3 text-[12px]" style={{ color: "var(--mut2)" }}>
              No edits recorded for this tile yet.
            </div>
          )}
        </div>
      )}
    </span>
  )
}
