import * as React from "react"
import { useLocation } from "wouter"
import { Dialog, DialogContent, DialogTitle } from "@/components/ui/dialog"
import { Search, Pin } from "lucide-react"
import { cn } from "@/lib/utils"
import { MunimGlyph } from "@/components/MunimGlyph"
import { useBoards, usePinBoard, boardSubtitle, sectionLabel, SECTIONS } from "@/features/boards/api"
import { toast } from "sonner"
import { useBrandCopyConditions } from "@/features/boards/capabilities"

/** Fired by the sidebar search icon; ⌘K is handled here. */
export const OPEN_EVENT = "munim:open-board-browser"

type Filter = { kind: "all" } | { kind: "section"; value: string } | { kind: "generated" }

/** The filter row; `noStores` names the trading section "Sales" (sectionLabel). */
function filtersFor(noStores: boolean): { label: string; f: Filter }[] {
  return [
    { label: "All teams", f: { kind: "all" } },
    ...SECTIONS.map((s) => ({ label: sectionLabel(s.key, noStores), f: { kind: "section" as const, value: s.key } })),
    { label: "Generated", f: { kind: "generated" } },
  ]
}

function sameFilter(a: Filter, b: Filter) {
  if (a.kind !== b.kind) return false
  return a.kind === "section" && b.kind === "section" ? a.value === b.value : true
}

/**
 * Board browser — ⌘K from anywhere.
 *
 * The shortcut still works but is deliberately not advertised in the UI; the
 * hint text was removed in design review as noise.
 */
export function BoardBrowser() {
  // An online-only brand has no stores to search for.
  const { noStores } = useBrandCopyConditions()
  const [open, setOpen] = React.useState(false)
  const [query, setQuery] = React.useState("")
  const [filter, setFilter] = React.useState<Filter>({ kind: "all" })
  const [, navigate] = useLocation()
  const { data } = useBoards()
  const pin = usePinBoard()

  React.useEffect(() => {
    function onKey(e: KeyboardEvent) {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "k") {
        e.preventDefault()
        setOpen((v) => !v)
      }
    }
    function onOpen() {
      setOpen(true)
    }
    window.addEventListener("keydown", onKey)
    window.addEventListener(OPEN_EVENT, onOpen)
    return () => {
      window.removeEventListener("keydown", onKey)
      window.removeEventListener(OPEN_EVENT, onOpen)
    }
  }, [])

  // Reset the query each time it opens; keep the team filter sticky within a session.
  React.useEffect(() => {
    if (open) setQuery("")
  }, [open])

  const all = data?.boards ?? []
  const results = React.useMemo(() => {
    const q = query.trim().toLowerCase()
    return all.filter((b) => {
      if (filter.kind === "section" && b.section !== filter.value) return false
      if (filter.kind === "generated" && b.source !== "generated") return false
      if (!q) return true
      return (
        b.title.toLowerCase().includes(q) ||
        b.description.toLowerCase().includes(q) ||
        sectionLabel(b.section, noStores).toLowerCase().includes(q)
      )
    })
  }, [all, query, filter, noStores])

  function go(slug: string) {
    navigate(`/boards/${slug}`)
    setOpen(false)
  }

  function askInstead() {
    navigate(`/ask?q=${encodeURIComponent(query)}`)
    setOpen(false)
  }

  return (
    <Dialog open={open} onOpenChange={setOpen}>
      <DialogContent
        className="p-0 gap-0 overflow-hidden sm:max-w-[720px]"
        style={{ background: "var(--surface)", borderColor: "var(--rule)" }}
      >
        <DialogTitle className="sr-only">Search boards</DialogTitle>

        {/* Search */}
        <div
          className="flex items-center gap-2.5 px-4 py-3 border-b"
          style={{ borderColor: "var(--rule)" }}
        >
          <Search className="w-4 h-4 shrink-0" style={{ color: "var(--mut2)" }} />
          <input
            autoFocus
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder={noStores ? "Search boards and metrics" : "Search boards, metrics, stores"}
            className="flex-1 bg-transparent outline-none text-[14.5px]"
            style={{ color: "var(--ink)" }}
          />
        </div>

        {/* Team filter + live count */}
        <div
          className="flex items-center gap-1.5 px-4 py-2.5 border-b flex-wrap"
          style={{ borderColor: "var(--rule)" }}
        >
          {filtersFor(noStores).map(({ label, f }) => {
            const active = sameFilter(f, filter)
            return (
              <button
                key={label}
                onClick={() => setFilter(f)}
                className="rounded-full px-2.5 py-1 text-[11.5px] font-medium border transition-colors"
                style={{
                  borderColor: active ? "var(--acc)" : "var(--rule2)",
                  background: active ? "var(--acc-soft)" : "transparent",
                  color: active ? "var(--acc)" : "var(--mut)",
                }}
              >
                {label}
              </button>
            )
          })}
          <span className="num ml-auto text-[10.5px]" style={{ color: "var(--mut2)" }}>
            {results.length} of {data?.totalCount ?? 0}
          </span>
        </div>

        {/* Results */}
        <div className="max-h-[420px] overflow-y-auto">
          {results.length === 0 ? (
            <button
              onClick={askInstead}
              className="w-full text-left flex items-start gap-3 px-4 py-3.5"
              style={{ background: "var(--acc-soft)", color: "var(--acc)" }}
            >
              <MunimGlyph size={16} className="mt-0.5" />
              <span className="text-[13.5px] leading-relaxed">
                No board matches — ask Munim
                {query.trim() ? ` “${query.trim()}”` : ""} instead
              </span>
            </button>
          ) : (
            results.map((b) => (
              <div
                key={b.id}
                className="flex items-center gap-3 px-4 py-2.5 border-b cursor-pointer transition-colors"
                style={{ borderColor: "var(--rule)" }}
                onClick={() => go(b.slug)}
                onMouseEnter={(e) => (e.currentTarget.style.background = "var(--hov)")}
                onMouseLeave={(e) => (e.currentTarget.style.background = "")}
              >
                <button
                  aria-label={b.isPinned ? `Unpin ${b.title}` : `Pin ${b.title}`}
                  onClick={(e) => {
                    e.stopPropagation()
                    pin.mutate(
                      { slug: b.slug, pinned: !b.isPinned },
                      {
                        onSuccess: () =>
                          toast(b.isPinned ? `Unpinned ${b.title}` : `Pinned ${b.title}`),
                      },
                    )
                  }}
                  className="shrink-0"
                  style={{ color: b.isPinned ? "var(--acc)" : "var(--mut2)" }}
                >
                  <Pin className={cn("w-3.5 h-3.5", b.isPinned && "fill-current")} />
                </button>

                <span className="flex-1 min-w-0">
                  <span className="block text-[13.5px] font-medium truncate">{b.title}</span>
                  <span className="block text-[11px]" style={{ color: "var(--mut2)" }}>
                    {boardSubtitle(b, noStores)}
                  </span>
                </span>

                <span
                  className="shrink-0 rounded-full px-2 py-0.5 text-[10.5px]"
                  style={{ background: "var(--hov)", color: "var(--mut)" }}
                >
                  {sectionLabel(b.section, noStores)}
                </span>
              </div>
            ))
          )}
        </div>
      </DialogContent>
    </Dialog>
  )
}
