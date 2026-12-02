/**
 * Config · Metric Dictionary.
 *
 * The curated metrics boards read from. Source of truth for WHAT a metric
 * computes is the semantic layer (features/ask/semantic-layer/schema.ts) —
 * not metrics-registry.ts, which is the R1–R7 report registry, a different
 * concept. The curation layer itself (label, description, domain, owner,
 * visibility) lives in Postgres (metric_dictionary_entry) as of the
 * metric-dictionary-governance work — editable here, versioned in
 * metric_dictionary_changelog. The formula/spec stays code-only and no chat
 * or screen can write it directly — "Request a change" on a row's pencil (9-
 * Sep) files the ask on the SAME changelog table instead (action=
 * 'change_requested'), where an admin picks it up; Ask Munim points users
 * here rather than pretending it filed anything itself.
 */
import { useEffect, useMemo, useRef, useState } from "react"
import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query"
import { useLocation } from "wouter"
import { Pencil, Plus, History, ArrowLeft, ChevronRight, LayoutGrid, Radio, Clock, Bell, Search } from "lucide-react"
import { toast } from "sonner"
import { Skeleton } from "@/components/ui/skeleton"
import { Badge } from "@/components/ui/badge"
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogDescription,
  DialogFooter,
} from "@/components/ui/dialog"
import { Input } from "@/components/ui/input"
import { Textarea } from "@/components/ui/textarea"
import { Label } from "@/components/ui/label"
import {
  Select,
  SelectTrigger,
  SelectValue,
  SelectContent,
  SelectItem,
} from "@/components/ui/select"
import { MunimGlyph } from "@/components/MunimGlyph"
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip"
import { EditChatPanel, type EditChatPanelHandle } from "@/features/ask/components/EditChatPanel"
import { AskMunimPill } from "@/features/ask/components/AskMunimPill"
import type { MsgContext } from "@/features/ask"
import { Sheet, SheetContent, SheetHeader, SheetTitle } from "@/components/ui/sheet"
import { useAuth } from "@/features/auth"
import { SuggestedFromAsk } from "@/features/boards/components/SuggestedFromAsk"
import { DraftMetrics, useOpenDraftCount } from "@/features/boards/components/DraftMetrics"

const BASE = import.meta.env.BASE_URL.replace(/\/$/, "")

const DOMAIN_LABEL: Record<string, string> = {
  product: "Product",
  inventory: "Inventory",
  sales: "Sales",
  website: "Website",
  marketing: "Marketing",
  ops: "Ops",
  uncategorized: "Uncategorized",
}

interface DictionaryMetric {
  id: string
  name: string
  table: string
  label: string
  grain: string
  definition: string
  formula: string
  unit: string
  baselineRule: string
  /** Real + virtual dimensions the metric splits/filters by — shown on the
   *  row itself; there is no separate dimensions tab by design. */
  dimensions: string[]
  domain: string
  ownerLabel: string | null
  ownerUserId: string | null
  status: "active" | "hidden" | "archived"
  broken: boolean
  /** L0 = a business outcome, L1 = a driver of one, reference = context;
   *  null = the semantic layer has not tiered it yet. */
  tier: MetricTier | null
  /** Declared usage — tile by tile, card by card (metric-context.ts). */
  usage: MetricUsageDto
  usedByBoards: number
  /** The one open change-request against this row, if any — null on every
   *  other row, which is why the pending icon only shows on a few. */
  openRequest: OpenMetricRequest | null
}

export interface OpenMetricRequest {
  id: string
  note: string | null
  changedBy: string | null
  createdAt: string
  lastNudgedAt: string | null
}

export type MetricTier = "L0" | "L1" | "reference"
export interface MetricUsageDto {
  boards: { slug: string; title: string; tiles: { key: string; title: string }[] }[]
  pulses: { id: string; name: string; status: string; cards: string[]; reportTypes: string[] }[]
}

const TIER_ORDER: Record<string, number> = { L0: 0, L1: 1, reference: 2 }
const TIER_LABEL: Record<MetricTier, string> = { L0: "L0 · outcome", L1: "L1 · driver", reference: "Reference" }

/** "2 boards · 1 pulse" — or null when nothing reads the metric. */
export function usageSummary(u: MetricUsageDto): string | null {
  const parts: string[] = []
  if (u.boards.length) parts.push(`${u.boards.length} board${u.boards.length === 1 ? "" : "s"}`)
  if (u.pulses.length) parts.push(`${u.pulses.length} pulse${u.pulses.length === 1 ? "" : "s"}`)
  return parts.length ? parts.join(" · ") : null
}

interface HistoryEntry {
  id: string
  action: string
  before: Record<string, unknown> | null
  after: Record<string, unknown>
  changedBy: string | null
  note: string | null
  createdAt: string
}

interface LineageNode {
  table: string
  name: string
  label: string
  tier: "L0" | "L1" | "reference" | undefined
  kind: "component" | "influence"
  direction: "same" | "inverse"
  relationship: string
}

interface LineageResponse {
  metric: { table: string; name: string; label: string }
  explainedBy: LineageNode[]
  explains: LineageNode[]
  usedIn: MetricUsageDto
}

async function fetchJson<T>(url: string, init?: RequestInit): Promise<T> {
  const r = await fetch(url, { credentials: "include", ...init })
  if (!r.ok) throw new Error(await r.text().catch(() => String(r.status)))
  return r.json()
}

/** What "+ New metric" seeds the composer with — creating a metric writes to
 *  the code-defined semantic layer, so it is an ask, not a form. */
export const NEW_METRIC_SEED = "Add a new metric to the dictionary: "

/** The dictionary opens on what is actually in use — 81 of 259 metrics on
 *  5-Oct — because a 259-row list read like a dump, not an app (Abhishek,
 *  5-Oct). "All" is one click away, and a search always looks at everything. */
type Scope = "in-use" | "all"
/** Domain sections show this many rows before "Show all N". */
const SECTION_PREVIEW = 6
const ANY = "any"
const NOWHERE = "nowhere"

/** Many generated definitions just repeat the label ("Drop Sell-Through (%)");
 *  the row's second line then says what a row of it is instead. */
function rowSubtitle(m: DictionaryMetric): string {
  const norm = (t: string) => t.toLowerCase().replace(/[^a-z0-9]/g, "")
  return norm(m.definition) && norm(m.definition) !== norm(m.label) ? m.definition : m.grain
}

function inUse(m: DictionaryMetric): boolean {
  return m.usage.boards.length + m.usage.pulses.length > 0
}

/** Outcomes, then drivers, then reference, then the untiered tail; in-use
 *  before unused inside a tier — the order a reader wants a dictionary in. */
function compareMetrics(a: DictionaryMetric, b: DictionaryMetric): number {
  return (
    (a.tier ? TIER_ORDER[a.tier] : 3) - (b.tier ? TIER_ORDER[b.tier] : 3) ||
    Number(inUse(b)) - Number(inUse(a)) ||
    a.label.localeCompare(b.label)
  )
}

export default function Metrics() {
  const [scope, setScope] = useState<Scope>("in-use")
  // Drafts: metrics saved from Ask on the user's say-so, awaiting an admin.
  const [showDrafts, setShowDrafts] = useState(false)
  const openDrafts = useOpenDraftCount()
  const [domainFilter, setDomainFilter] = useState<string>("all")
  const [tierFilter, setTierFilter] = useState<"all" | MetricTier | "untiered">("all")
  // ANY = no filter, NOWHERE = on no board or pulse, "board:<slug>" / "pulse:<name>".
  const [usedOn, setUsedOn] = useState<string>(ANY)
  const [search, setSearch] = useState("")
  const [editing, setEditing] = useState<DictionaryMetric | null>(null)
  // The Ask Munim dock — the board page's Studio posture: the page reflows
  // beside a right rail, the launcher pill is the closed state, and a row's
  // glyph opens the dock scoped to that metric (null = whole dictionary).
  const [dockOpen, setDockOpen] = useState(false)
  const [asking, setAsking] = useState<DictionaryMetric | null>(null)
  const [lineageFor, setLineageFor] = useState<DictionaryMetric | null>(null)
  // "+ New metric" opens the dock AND seeds the composer. The dock mounts on
  // open, so the seed waits in a ref until its handle exists (the pulse
  // studio's pattern) — the same click on an already-open dock seeds at once.
  const handleRef = useRef<EditChatPanelHandle | null>(null)
  const pendingSeedRef = useRef<string | null>(null)
  const [openNonce, setOpenNonce] = useState(0)
  useEffect(() => {
    if (!dockOpen) return
    const seed = pendingSeedRef.current
    const h = handleRef.current
    if (!seed || !h) return
    pendingSeedRef.current = null
    h.seedComposer(seed)
  }, [dockOpen, openNonce])

  const { data, isLoading, isError } = useQuery<{ metrics: DictionaryMetric[]; domains: string[] }>({
    queryKey: ["metric-dictionary"],
    queryFn: () => fetchJson(`${BASE}/api/semantic-layer/dictionary`),
  })

  const metrics = useMemo(() => [...(data?.metrics ?? [])].sort(compareMetrics), [data?.metrics])
  const inUseCount = metrics.filter(inUse).length
  // Nothing in use yet (a fresh tenant) — "In use" would be an empty page.
  const effectiveScope: Scope = !isLoading && inUseCount === 0 ? "all" : scope

  // The "Used on" choices come from the metrics' own declared usage, so the
  // list is exactly the boards and pulses that read a dictionary metric.
  const surfaces = useMemo(() => {
    const boards = new Map<string, string>()
    // Pulses by NAME: several pulses share a name (a draft beside its live
    // copy), and two identical menu entries read as a bug.
    const pulses = new Map<string, string>()
    for (const m of metrics) {
      for (const b of m.usage.boards) boards.set(b.slug, b.title)
      for (const p of m.usage.pulses) pulses.set(p.name, p.name)
    }
    const byName = (a: [string, string], b: [string, string]) => a[1].localeCompare(b[1])
    return { boards: [...boards].sort(byName), pulses: [...pulses].sort(byName) }
  }, [metrics])

  const q = search.trim().toLowerCase()
  // A search always looks at every metric — "I can't find it" should never
  // be because the page opened on "In use".
  const searching = q.length > 0
  // "On no board or pulse" asks about exactly the metrics "In use" hides, so
  // it looks at everything too — otherwise the pair always shows zero.
  const scopeApplies = !searching && usedOn !== NOWHERE
  const matchesUsedOn = (m: DictionaryMetric) => {
    if (usedOn === ANY) return true
    if (usedOn === NOWHERE) return !inUse(m)
    const [kind, id] = [usedOn.slice(0, usedOn.indexOf(":")), usedOn.slice(usedOn.indexOf(":") + 1)]
    return kind === "board" ? m.usage.boards.some((b) => b.slug === id) : m.usage.pulses.some((p) => p.name === id)
  }
  const base = metrics.filter(
    (m) =>
      (!scopeApplies || effectiveScope === "all" || inUse(m)) &&
      (tierFilter === "all" || (tierFilter === "untiered" ? m.tier === null : m.tier === tierFilter)) &&
      matchesUsedOn(m) &&
      (!q ||
        m.label.toLowerCase().includes(q) ||
        m.name.toLowerCase().includes(q) ||
        m.table.toLowerCase().includes(q) ||
        m.definition.toLowerCase().includes(q) ||
        (m.ownerLabel ?? "").toLowerCase().includes(q)),
  )
  // Domain tabs count what the other filters leave, so a tab never promises
  // rows it cannot show.
  const domainCounts = useMemo(() => {
    const c = new Map<string, number>()
    for (const m of base) c.set(m.domain, (c.get(m.domain) ?? 0) + 1)
    return c
  }, [base])
  // Biggest domain first; Uncategorized always last — it is the to-do pile.
  const domainOrder = Array.from(new Set(metrics.map((m) => m.domain))).sort(
    (a, b) =>
      Number(a === "uncategorized") - Number(b === "uncategorized") ||
      (domainCounts.get(b) ?? 0) - (domainCounts.get(a) ?? 0) ||
      a.localeCompare(b),
  )
  const filtered = domainFilter === "all" ? base : base.filter((m) => m.domain === domainFilter)
  const sections = domainOrder
    .map((d) => ({ domain: d, rows: filtered.filter((m) => m.domain === d) }))
    .filter((s) => s.rows.length > 0)
  const filtersOn = tierFilter !== "all" || usedOn !== ANY || domainFilter !== "all" || searching

  const askAbout = (m: DictionaryMetric | null, seed?: string) => {
    if (seed) pendingSeedRef.current = seed
    setAsking(m)
    setDockOpen(true)
    setOpenNonce((n) => n + 1)
  }
  const clearFilters = () => {
    setTierFilter("all")
    setUsedOn(ANY)
    setDomainFilter("all")
    setSearch("")
  }

  return (
    <>
      {/* Studio frame — the board page's DockFrame: content on the left,
          Ask Munim docked on the right as a rail the page REFLOWS beside,
          never an overlay (small screens keep the dock's own fixed overlay). */}
      <div className="flex items-start">
        <div className="flex-1 min-w-0" style={{ transition: "padding .28s ease" }}>
          <div className="px-6 md:px-8 py-7 pb-16 max-w-[1080px] mx-auto w-full animate-rise">
            <div className="flex items-end justify-between gap-4 flex-wrap">
              <div>
                <span className="kicker">Config · semantic layer</span>
                {/* Matches the Pulses page and BoardHeader — page titles are one
                    size across the app. */}
                <h1
                  className="mt-3 font-semibold"
                  style={{ fontSize: "clamp(21px, 2vw, 27px)", lineHeight: 1.15, letterSpacing: "-0.02em" }}
                >
                  Metric Dictionary
                </h1>
                <p className="mt-2 text-sm max-w-[620px]" style={{ color: "var(--mut)" }}>
                  Every number Munim reports, defined once. Open a metric for its formula, what drives it and
                  where it is used.
                </p>
              </div>
              <button
                // Creating a metric means writing to the semantic layer, which is
                // still code-defined — an ask in the dock, in place. It used to
                // navigate to /ask, which landed on whatever thread was last
                // active and left the dictionary (Abhishek, 6-Sep).
                onClick={() => askAbout(null, NEW_METRIC_SEED)}
                data-testid="new-metric"
                // ml-auto: same right-hand seat as "+ New pulse" even when the
                // header wraps beside the open dock — without it the wrapped
                // button slid to the left under the intro text.
                className="ml-auto flex items-center gap-2 rounded-[10px] px-4 py-2 text-[13px] font-medium"
                style={{ background: "var(--acc)", color: "#fff" }}
              >
                <Plus className="w-3.5 h-3.5" />
                New metric
              </button>
            </div>

            {/* Toolbar: what to look at (scope), find (search), narrow (used on, level). */}
            <div className="mt-6 flex flex-wrap items-center gap-2" data-testid="dictionary-filters">
              <div
                className="inline-flex rounded-[10px] border p-0.5"
                style={{ borderColor: "var(--rule2)", background: "var(--surface)" }}
                role="group"
                aria-label="Which metrics"
              >
                {(
                  [
                    ["in-use", "In use", inUseCount],
                    ["all", "All", metrics.length],
                  ] as const
                ).map(([key, label, n]) => {
                  const on = !showDrafts && effectiveScope === key && scopeApplies
                  return (
                    <button
                      key={key}
                      type="button"
                      onClick={() => {
                        setShowDrafts(false)
                        setScope(key)
                      }}
                      aria-pressed={on}
                      data-testid={`scope-${key}`}
                      className="rounded-[8px] px-3 py-1 text-[12.5px] font-medium transition-colors"
                      style={{ background: on ? "var(--ink)" : "transparent", color: on ? "var(--surface)" : "var(--mut)" }}
                    >
                      {label} {!isLoading && <span className="num opacity-70">{n}</span>}
                    </button>
                  )
                })}
                <button
                  type="button"
                  onClick={() => setShowDrafts(true)}
                  aria-pressed={showDrafts}
                  data-testid="scope-drafts"
                  className="rounded-[8px] px-3 py-1 text-[12.5px] font-medium transition-colors"
                  style={{ background: showDrafts ? "var(--ink)" : "transparent", color: showDrafts ? "var(--surface)" : "var(--mut)" }}
                >
                  Drafts {openDrafts !== null && <span className="num opacity-70">{openDrafts}</span>}
                </button>
              </div>
              <div className="relative flex-1 min-w-[200px]">
                <Search
                  className="absolute left-2.5 top-1/2 -translate-y-1/2 w-3.5 h-3.5"
                  style={{ color: "var(--mut2)" }}
                />
                <Input
                  value={search}
                  onChange={(e) => setSearch(e.target.value)}
                  placeholder={
                    showDrafts ? "Search drafts — name, formula or table" : `Search all ${metrics.length || ""} metrics — name, definition, table or owner`
                  }
                  aria-label="Search metrics"
                  className="h-8 pl-8 text-[12.5px]"
                />
              </div>
              {!showDrafts && (
              <>
              <Select value={usedOn} onValueChange={setUsedOn}>
                <SelectTrigger className="h-8 w-auto min-w-[150px] text-[12.5px]" aria-label="Used on" data-testid="used-on">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value={ANY}>Used anywhere</SelectItem>
                  <SelectItem value={NOWHERE}>On no board or pulse</SelectItem>
                  {surfaces.boards.map(([slug, title]) => (
                    <SelectItem key={slug} value={`board:${slug}`}>
                      Board · {title}
                    </SelectItem>
                  ))}
                  {surfaces.pulses.map(([id, name]) => (
                    <SelectItem key={id} value={`pulse:${id}`}>
                      Pulse · {name}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
              <Select value={tierFilter} onValueChange={(v) => setTierFilter(v as typeof tierFilter)}>
                <SelectTrigger className="h-8 w-auto min-w-[120px] text-[12.5px]" aria-label="Level" data-testid="level">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="all">Any level</SelectItem>
                  <SelectItem value="L0">{TIER_LABEL.L0}</SelectItem>
                  <SelectItem value="L1">{TIER_LABEL.L1}</SelectItem>
                  <SelectItem value="reference">{TIER_LABEL.reference}</SelectItem>
                  <SelectItem value="untiered">Untiered</SelectItem>
                </SelectContent>
              </Select>
              </>
              )}
            </div>

            {showDrafts ? (
              <div className="mt-5 space-y-4">
                <DraftMetrics search={search} />
                {/* Formulas Ask keeps composing that nobody saved yet. */}
                <SuggestedFromAsk />
              </div>
            ) : (
            <>

            {/* Domain tabs — counts follow the other filters. */}
            {domainOrder.length > 1 && (
              <div
                className="mt-4 flex flex-wrap items-center gap-x-1 border-b"
                style={{ borderColor: "var(--rule)" }}
                role="tablist"
                aria-label="Domain"
              >
                {[["all", base.length] as const, ...domainOrder.map((d) => [d, domainCounts.get(d) ?? 0] as const)]
                  .filter(([d, n]) => d === "all" || n > 0 || domainFilter === d)
                  .map(([d, n]) => {
                    const on = domainFilter === d
                    return (
                      <button
                        key={d}
                        type="button"
                        role="tab"
                        aria-selected={on}
                        onClick={() => setDomainFilter(d)}
                        className="-mb-px whitespace-nowrap border-b-2 px-2.5 py-2 text-[12.5px] font-medium transition-colors"
                        style={{ borderColor: on ? "var(--acc)" : "transparent", color: on ? "var(--ink)" : "var(--mut)" }}
                      >
                        {d === "all" ? "All domains" : (DOMAIN_LABEL[d] ?? d)}{" "}
                        <span className="num text-[11px]" style={{ color: "var(--mut2)" }}>
                          {n}
                        </span>
                      </button>
                    )
                  })}
              </div>
            )}

            {metrics.length > 0 && (
              <p className="mt-3 text-[12px]" style={{ color: "var(--mut2)" }} data-testid="dictionary-summary">
                {searching
                  ? `${filtered.length} of ${metrics.length} metrics match “${search.trim()}”`
                  : scopeApplies && effectiveScope === "in-use"
                    ? filtersOn
                      ? `${filtered.length} of ${inUseCount} metrics in use`
                      : `${inUseCount} metrics on a board or pulse · ${metrics.length - inUseCount} more not used anywhere yet`
                    : `${filtered.length} of ${metrics.length} metrics`}
                {filtersOn && (
                  <>
                    {" · "}
                    <button type="button" onClick={clearFilters} className="underline underline-offset-2">
                      Clear filters
                    </button>
                  </>
                )}
              </p>
            )}

            <div className="mt-3 space-y-4">
              {isLoading ? (
                <div className="space-y-2.5">
                  {Array.from({ length: 9 }).map((_, i) => (
                    <Skeleton key={i} className="h-9 w-full" />
                  ))}
                </div>
              ) : isError && !data ? (
                <p className="text-[13px]" style={{ color: "var(--mut)" }}>
                  Couldn&rsquo;t load the dictionary.
                </p>
              ) : sections.length === 0 ? (
                <p className="py-6 text-[13px]" style={{ color: "var(--mut)" }}>
                  No metrics match {searching ? `“${search.trim()}”` : "these filters"}.{" "}
                  <button type="button" onClick={clearFilters} className="underline underline-offset-2">
                    Clear filters
                  </button>
                  {effectiveScope === "in-use" && scopeApplies && (
                    <>
                      {" or "}
                      <button type="button" onClick={() => setScope("all")} className="underline underline-offset-2">
                        show all {metrics.length}
                      </button>
                    </>
                  )}
                </p>
              ) : (
                sections.map((s) => (
                  <MetricSection
                    // Re-collapse when the filters change what the section holds.
                    key={`${s.domain}|${domainFilter}|${effectiveScope}|${q}|${tierFilter}|${usedOn}`}
                    title={DOMAIN_LABEL[s.domain] ?? s.domain}
                    rows={s.rows}
                    // One domain picked, or a search: show everything that matched.
                    expanded={domainFilter !== "all" || searching}
                    activeAskId={dockOpen ? (asking?.id ?? null) : null}
                    onOpen={setLineageFor}
                    onEdit={setEditing}
                    onAsk={askAbout}
                  />
                ))
              )}
            </div>
            {/* The rawSpec promotion queue (T5): formulas Ask composed that no
                metric names, each a one-click pre-filled request. Renders
                nothing when there is nothing to suggest. */}
            <SuggestedFromAsk />
            </>
            )}

          </div>
        </div>
        <MetricAskPanel
          metric={asking}
          handleRef={handleRef}
          open={dockOpen}
          onOpenChange={(v) => {
            setDockOpen(v)
            if (!v) setAsking(null)
          }}
          onWiden={() => setAsking(null)}
        />
      </div>
      {!dockOpen && (
        <AskMunimPill onClick={() => askAbout(null)} ariaLabel="Ask Munim about the metric dictionary" />
      )}

      {editing && <EditMetricDialog metric={editing} onClose={() => setEditing(null)} />}
      {lineageFor && (
        <LineageSheet
          metric={lineageFor}
          allMetrics={metrics}
          onSelectMetric={setLineageFor}
          onClose={() => setLineageFor(null)}
        />
      )}
    </>
  )
}

/** One domain's metrics as a card of one-line rows. The row opens the detail
 *  sheet (formula, splits, owner, lineage, where used); the pencil and the
 *  Munim glyph do their own thing. */
function MetricSection({
  title,
  rows,
  expanded: startExpanded,
  activeAskId,
  onOpen,
  onEdit,
  onAsk,
}: {
  title: string
  rows: DictionaryMetric[]
  expanded: boolean
  /** The metric the open dock is scoped to — its glyph paints accented. */
  activeAskId: string | null
  onOpen: (m: DictionaryMetric) => void
  onEdit: (m: DictionaryMetric) => void
  onAsk: (m: DictionaryMetric) => void
}) {
  const [expanded, setExpanded] = useState(startExpanded)
  const shown = expanded ? rows : rows.slice(0, SECTION_PREVIEW)
  const iconBtn =
    "flex items-center justify-center w-[26px] h-[26px] rounded-[9px] border opacity-60 group-hover:opacity-100 focus-visible:opacity-100 transition-opacity"
  return (
    <section
      className="rounded-[14px] border overflow-hidden"
      style={{ background: "var(--surface)", borderColor: "var(--rule)", boxShadow: "var(--shadow-sm)" }}
      data-testid="metric-section"
      aria-label={title}
    >
      <header className="flex items-baseline gap-2 px-4 pt-3 pb-2">
        <h2 className="text-[13px] font-semibold">{title}</h2>
        <span className="num text-[11px]" style={{ color: "var(--mut2)" }}>
          {rows.length}
        </span>
      </header>
      <ul>
        {shown.map((m) => {
          const active = activeAskId === m.id
          const usedBy = usageSummary(m.usage)
          return (
            <li
              key={m.id}
              className="group flex items-center gap-3 border-t px-4 py-2 cursor-pointer hover:bg-[var(--hov)] transition-colors"
              style={{ borderColor: "var(--rule)" }}
              onClick={() => onOpen(m)}
              data-testid="metric-row"
            >
              <span className="w-[34px] shrink-0">
                <TierBadge tier={m.tier} />
              </span>
              <span className="min-w-0 flex-1 flex flex-col">
                <span className="flex items-center gap-1.5 min-w-0">
                  <button
                    type="button"
                    onClick={(e) => {
                      e.stopPropagation()
                      onOpen(m)
                    }}
                    aria-label={`Open details for ${m.label}`}
                    data-testid="metric-open"
                    className="truncate text-left text-[13.5px] font-medium hover:underline underline-offset-2"
                  >
                    {m.label}
                  </button>
                  {m.broken && (
                    <Badge variant="destructive" className="text-[10px] py-0 shrink-0">
                      Needs review
                    </Badge>
                  )}
                  {m.openRequest && (
                    <Tooltip>
                      <TooltipTrigger asChild>
                        <button
                          type="button"
                          onClick={(e) => {
                            e.stopPropagation()
                            onEdit(m)
                          }}
                          aria-label={`Change requested for ${m.label}`}
                          className="inline-flex shrink-0 items-center justify-center rounded-full"
                          style={{ color: "var(--acc)" }}
                        >
                          <Clock className="w-3.5 h-3.5" />
                        </button>
                      </TooltipTrigger>
                      <TooltipContent>Change requested — {m.openRequest.note ?? "no note"}</TooltipContent>
                    </Tooltip>
                  )}
                </span>
                <span
                  className="block truncate text-[12px]"
                  style={{ color: "var(--mut)" }}
                  title={rowSubtitle(m)}
                  data-testid="metric-definition"
                >
                  {rowSubtitle(m)}
                </span>
              </span>
              <span
                className="hidden sm:block shrink-0 text-right text-[11.5px] w-[120px] truncate"
                style={{ color: usedBy ? "var(--mut)" : "var(--mut2)" }}
                data-testid="used-in"
                title={
                  usedBy
                    ? [...m.usage.boards.map((b) => b.title), ...m.usage.pulses.map((p) => p.name)].join(", ")
                    : undefined
                }
              >
                {usedBy ?? "Not used yet"}
              </span>
              <span className="inline-flex shrink-0 items-center gap-1.5">
                <Tooltip>
                  <TooltipTrigger asChild>
                    <button
                      onClick={(e) => {
                        e.stopPropagation()
                        onEdit(m)
                      }}
                      aria-label={`Edit ${m.label}`}
                      className={iconBtn}
                      style={{ borderColor: "var(--rule)", color: "var(--mut2)" }}
                    >
                      <Pencil className="w-3 h-3" />
                    </button>
                  </TooltipTrigger>
                  <TooltipContent>Edit label, domain, owner, visibility</TooltipContent>
                </Tooltip>
                <Tooltip>
                  <TooltipTrigger asChild>
                    <button
                      onClick={(e) => {
                        e.stopPropagation()
                        onAsk(m)
                      }}
                      aria-label={`Ask Munim about ${m.label}`}
                      aria-pressed={active}
                      className={iconBtn}
                      style={{
                        borderColor: active ? "var(--acc)" : "var(--rule)",
                        color: active ? "var(--acc)" : "var(--mut2)",
                        background: active ? "color-mix(in srgb, var(--acc) 8%, transparent)" : undefined,
                        opacity: active ? 1 : undefined,
                      }}
                    >
                      <MunimGlyph size={13} />
                    </button>
                  </TooltipTrigger>
                  <TooltipContent>Ask Munim what this metric means and where it's used</TooltipContent>
                </Tooltip>
              </span>
            </li>
          )
        })}
      </ul>
      {rows.length > SECTION_PREVIEW && (
        <button
          type="button"
          onClick={() => setExpanded((v) => !v)}
          className="w-full border-t px-4 py-2 text-left text-[12px] font-medium hover:bg-[var(--hov)]"
          style={{ borderColor: "var(--rule)", color: "var(--acc)" }}
          data-testid="section-toggle"
        >
          {expanded ? "Show fewer" : `Show all ${rows.length}`}
        </button>
      )}
    </section>
  )
}

const TIER_BADGE: Record<string, { bg: string; fg: string }> = {
  L0: { bg: "var(--ink)", fg: "var(--surface)" },
  L1: { bg: "var(--hov)", fg: "var(--mut)" },
}

function TierBadge({ tier }: { tier: MetricTier | null }) {
  if (!tier) {
    return (
      <span className="text-[11px]" style={{ color: "var(--mut2)" }} data-testid="tier-badge" data-tier="none">
        —
      </span>
    )
  }
  const style = TIER_BADGE[tier] ?? { bg: "transparent", fg: "var(--mut)" }
  return (
    <span
      className="inline-block text-[10px] font-semibold rounded-[5px] px-1.5 py-0.5 whitespace-nowrap"
      style={{ background: style.bg, color: style.fg, border: tier === "reference" ? "1px solid var(--rule2)" : undefined }}
      title={TIER_LABEL[tier]}
      data-testid="tier-badge"
      data-tier={tier}
    >
      {tier === "reference" ? "ref" : tier}
    </span>
  )
}

function DomainChip({
  active,
  onClick,
  children,
}: {
  active: boolean
  onClick: () => void
  children: React.ReactNode
}) {
  return (
    <button
      onClick={onClick}
      className="rounded-full border px-3 py-1 text-[12px] font-medium transition-colors"
      style={{
        background: active ? "var(--acc)" : "transparent",
        borderColor: active ? "var(--acc)" : "var(--rule2)",
        color: active ? "#fff" : "var(--mut)",
      }}
    >
      {children}
    </button>
  )
}

function EditMetricDialog({ metric, onClose }: { metric: DictionaryMetric; onClose: () => void }) {
  const qc = useQueryClient()
  const { user } = useAuth()
  const [label, setLabel] = useState(metric.label)
  const [domain, setDomain] = useState(metric.domain)
  const [ownerLabel, setOwnerLabel] = useState(metric.ownerLabel ?? "")
  const [descriptionOverride, setDescriptionOverride] = useState("")
  const [showHistory, setShowHistory] = useState(false)
  const [openRequest, setOpenRequest] = useState(metric.openRequest)
  const [requestNote, setRequestNote] = useState("")
  const [resolution, setResolution] = useState<"in_progress" | "resolved" | "no_action">("in_progress")
  const [resolutionNote, setResolutionNote] = useState("")

  const fileRequest = useMutation({
    mutationFn: () =>
      fetchJson<{ request: OpenMetricRequest }>(`${BASE}/api/semantic-layer/dictionary/${metric.id}/requests`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ note: requestNote.trim() }),
      }),
    onSuccess: ({ request }) => {
      setOpenRequest(request)
      setRequestNote("")
      qc.invalidateQueries({ queryKey: ["metric-dictionary"] })
      toast("Change request filed")
    },
    onError: () => toast("Couldn't file that request"),
  })

  const nudge = useMutation({
    mutationFn: () =>
      fetchJson<{ request: OpenMetricRequest }>(
        `${BASE}/api/semantic-layer/dictionary/${metric.id}/requests/${openRequest?.id}/nudge`,
        { method: "POST" },
      ),
    onSuccess: ({ request }) => {
      setOpenRequest(request)
      toast("Nudged")
    },
    onError: () => toast("Couldn't nudge that request"),
  })

  const resolveRequest = useMutation({
    mutationFn: () =>
      fetchJson<{ request: OpenMetricRequest & { status: string } }>(
        `${BASE}/api/semantic-layer/dictionary/${metric.id}/requests/${openRequest?.id}`,
        {
          method: "PATCH",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ status: resolution, resolutionNote: resolutionNote.trim() || undefined }),
        },
      ),
    onSuccess: ({ request }) => {
      qc.invalidateQueries({ queryKey: ["metric-dictionary"] })
      qc.invalidateQueries({ queryKey: ["metric-dictionary", metric.id, "history"] })
      if (request.status === "in_progress") {
        setOpenRequest(request)
        toast("Marked in progress")
      } else {
        setOpenRequest(null)
        setResolutionNote("")
        toast(request.status === "resolved" ? "Request resolved" : "Closed — no action")
      }
    },
    onError: () => toast("Couldn't update that request"),
  })

  const history = useQuery<{ history: HistoryEntry[] }>({
    queryKey: ["metric-dictionary", metric.id, "history"],
    queryFn: () => fetchJson(`${BASE}/api/semantic-layer/dictionary/${metric.id}/history`),
    enabled: showHistory,
  })

  const save = useMutation({
    mutationFn: (body: Record<string, unknown>) =>
      fetchJson(`${BASE}/api/semantic-layer/dictionary/${metric.id}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      }),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ["metric-dictionary"] })
      toast(`Saved “${label}”`)
      onClose()
    },
    onError: () => toast("Couldn't save that change"),
  })

  function commit(extra: Record<string, unknown> = {}) {
    const body: Record<string, unknown> = { ...extra }
    if (label !== metric.label) body.label = label
    if (domain !== metric.domain) body.domain = domain
    if (ownerLabel !== (metric.ownerLabel ?? "")) body.ownerLabel = ownerLabel || null
    if (descriptionOverride.trim()) body.descriptionOverride = descriptionOverride.trim()
    if (Object.keys(body).length === 0) return onClose()
    save.mutate(body)
  }

  const isArchived = metric.status === "archived"
  const isHidden = metric.status === "hidden"

  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent className="sm:max-w-[480px]">
        <DialogHeader>
          <DialogTitle>Edit “{metric.label}”</DialogTitle>
          <DialogDescription>
            {metric.table}.{metric.name} · {usageSummary(metric.usage) ?? "no board or pulse"} follow{metric.usage.boards.length + metric.usage.pulses.length === 1 ? "s" : ""}
            this formula
          </DialogDescription>
        </DialogHeader>

        <div className="grid gap-4">
          <div className="grid gap-1.5">
            <Label htmlFor="md-label">Label</Label>
            <Input id="md-label" value={label} onChange={(e) => setLabel(e.target.value)} />
          </div>

          <div className="grid gap-1.5">
            <Label htmlFor="md-domain">Domain</Label>
            <Select value={domain} onValueChange={setDomain}>
              <SelectTrigger id="md-domain">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {Object.entries(DOMAIN_LABEL).map(([key, l]) => (
                  <SelectItem key={key} value={key}>
                    {l}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>

          <div className="grid gap-1.5">
            <Label htmlFor="md-owner">Owner</Label>
            <Input
              id="md-owner"
              placeholder="Name, team, or contact — who to ask about this metric"
              value={ownerLabel}
              onChange={(e) => setOwnerLabel(e.target.value)}
            />
          </div>

          <div className="grid gap-1.5">
            <Label htmlFor="md-desc">Description override</Label>
            <Textarea
              id="md-desc"
              placeholder={metric.definition}
              value={descriptionOverride}
              onChange={(e) => setDescriptionOverride(e.target.value)}
              rows={2}
            />
            <p className="text-[11px]" style={{ color: "var(--mut2)" }}>
              Leave blank to keep the semantic layer's own description shown above as a placeholder.
            </p>
          </div>

          <div className="rounded-[10px] border p-3" style={{ borderColor: "var(--rule)" }}>
            {!openRequest ? (
              <div className="grid gap-1.5">
                <Label htmlFor="md-request" className="flex items-center gap-1.5">
                  <Clock className="w-3.5 h-3.5" style={{ color: "var(--mut2)" }} />
                  Request a change
                </Label>
                <Textarea
                  id="md-request"
                  placeholder="This formula should also account for…"
                  value={requestNote}
                  onChange={(e) => setRequestNote(e.target.value)}
                  rows={2}
                />
                <p className="text-[11px]" style={{ color: "var(--mut2)" }}>
                  The formula itself is code — this logs the ask on this metric's own record for the admin
                  team to pick up, not an edit you can make here.
                </p>
                <div className="flex justify-end">
                  <button
                    type="button"
                    disabled={!requestNote.trim() || fileRequest.isPending}
                    onClick={() => fileRequest.mutate()}
                    className="rounded-[8px] border px-2.5 py-1.5 text-[12px] disabled:opacity-50"
                    style={{ borderColor: "var(--rule2)", color: "var(--ink)" }}
                  >
                    {fileRequest.isPending ? "Filing…" : "File request"}
                  </button>
                </div>
              </div>
            ) : (
              <div className="grid gap-2">
                <div className="flex items-center gap-1.5 text-[12px] font-medium" style={{ color: "var(--acc)" }}>
                  <Clock className="w-3.5 h-3.5" />
                  Change requested {new Date(openRequest.createdAt).toLocaleDateString()}
                  {openRequest.changedBy === user?.id ? " · by you" : ""}
                </div>
                {openRequest.note && (
                  <p className="text-[12px]" style={{ color: "var(--mut)" }}>
                    {openRequest.note}
                  </p>
                )}
                <div className="flex items-center justify-between">
                  <p className="text-[11px]" style={{ color: "var(--mut2)" }}>
                    {openRequest.lastNudgedAt
                      ? `Last nudged ${new Date(openRequest.lastNudgedAt).toLocaleDateString()}`
                      : "Not nudged yet"}
                  </p>
                  <button
                    type="button"
                    disabled={nudge.isPending}
                    onClick={() => nudge.mutate()}
                    className="flex items-center gap-1 rounded-[8px] border px-2 py-1 text-[11.5px] disabled:opacity-50"
                    style={{ borderColor: "var(--rule2)", color: "var(--mut)" }}
                  >
                    <Bell className="w-3 h-3" />
                    {nudge.isPending ? "Nudging…" : "Nudge"}
                  </button>
                </div>

                {user?.isAdmin && (
                  <div className="grid gap-1.5 pt-2 border-t" style={{ borderColor: "var(--rule)" }}>
                    <Label htmlFor="md-resolution" className="text-[11.5px]">
                      Resolve (admin)
                    </Label>
                    <div className="flex items-center gap-2">
                      <Select value={resolution} onValueChange={(v) => setResolution(v as typeof resolution)}>
                        <SelectTrigger id="md-resolution" className="h-8 text-[12px]">
                          <SelectValue />
                        </SelectTrigger>
                        <SelectContent>
                          <SelectItem value="in_progress">In progress</SelectItem>
                          <SelectItem value="resolved">Resolved</SelectItem>
                          <SelectItem value="no_action">No action</SelectItem>
                        </SelectContent>
                      </Select>
                      <button
                        type="button"
                        disabled={resolveRequest.isPending}
                        onClick={() => resolveRequest.mutate()}
                        className="rounded-[8px] px-2.5 py-1.5 text-[12px] font-medium disabled:opacity-60 whitespace-nowrap"
                        style={{ background: "var(--acc)", color: "#fff" }}
                      >
                        {resolveRequest.isPending ? "Updating…" : "Update"}
                      </button>
                    </div>
                    <Input
                      placeholder="Remarks (optional)"
                      value={resolutionNote}
                      onChange={(e) => setResolutionNote(e.target.value)}
                      className="h-8 text-[12px]"
                    />
                  </div>
                )}
              </div>
            )}
          </div>

          <div className="flex items-center justify-between pt-1 border-t" style={{ borderColor: "var(--rule)" }}>
            <button
              type="button"
              onClick={() => setShowHistory((v) => !v)}
              className="flex items-center gap-1.5 text-[12px] pt-3"
              style={{ color: "var(--mut)" }}
            >
              <History className="w-3.5 h-3.5" />
              {showHistory ? "Hide history" : "Show history"}
            </button>
            <div className="flex items-center gap-2 pt-3">
              {!isHidden && !isArchived && (
                <button
                  type="button"
                  onClick={() => commit({ status: "hidden" })}
                  className="text-[12px] rounded-[8px] border px-2.5 py-1.5"
                  style={{ borderColor: "var(--rule2)", color: "var(--mut)" }}
                >
                  Hide
                </button>
              )}
              {isHidden && (
                <button
                  type="button"
                  onClick={() => commit({ status: "active" })}
                  className="text-[12px] rounded-[8px] border px-2.5 py-1.5"
                  style={{ borderColor: "var(--rule2)", color: "var(--mut)" }}
                >
                  Unhide
                </button>
              )}
              {!isArchived && (
                <button
                  type="button"
                  onClick={() => commit({ status: "archived" })}
                  className="text-[12px] rounded-[8px] border px-2.5 py-1.5"
                  style={{ borderColor: "var(--rule2)", color: "#b3261e" }}
                >
                  Archive
                </button>
              )}
            </div>
          </div>

          {showHistory && (
            <div className="rounded-[10px] border p-3 max-h-[180px] overflow-y-auto" style={{ borderColor: "var(--rule)" }}>
              {history.isLoading ? (
                <p className="text-[12px]" style={{ color: "var(--mut2)" }}>
                  Loading…
                </p>
              ) : history.isError ? (
                <p className="text-[12px]" style={{ color: "#b3261e" }}>
                  Couldn&rsquo;t load history —{" "}
                  <button type="button" onClick={() => history.refetch()} className="underline">
                    retry
                  </button>
                </p>
              ) : !history.data?.history.length ? (
                <p className="text-[12px]" style={{ color: "var(--mut2)" }}>
                  No changes logged yet.
                </p>
              ) : (
                <ul className="space-y-2">
                  {history.data.history.map((h) => (
                    <li key={h.id} className="text-[11.5px]" style={{ color: "var(--mut)" }}>
                      <span className="font-medium" style={{ color: "var(--ink)" }}>
                        {h.action}
                      </span>{" "}
                      · {new Date(h.createdAt).toLocaleString()}
                      {h.note && <div className="text-[11px] mt-0.5">{h.note}</div>}
                    </li>
                  ))}
                </ul>
              )}
            </div>
          )}
        </div>

        <DialogFooter>
          <button
            type="button"
            onClick={onClose}
            className="rounded-[9px] border px-3.5 py-2 text-[12.5px]"
            style={{ borderColor: "var(--rule2)", color: "var(--ink)" }}
          >
            Cancel
          </button>
          <button
            type="button"
            onClick={() => commit()}
            disabled={save.isPending}
            className="rounded-[9px] px-3.5 py-2 text-[12.5px] font-medium disabled:opacity-60"
            style={{ background: "var(--acc)", color: "#fff" }}
          >
            {save.isPending ? "Saving…" : "Save"}
          </button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}

/**
 * Ask Munim about the dictionary, docked — the SAME Studio posture as the
 * board and pulse docks (EditChatPanel variant "dock" + AskMunimPill), not the
 * slide-over sheet this page used to open, which covered the table and had no
 * bottom-right launcher (Abhishek, 6-Sep). One thread for the dictionary
 * (like one per board); the "In context" chip narrows to a metric when a
 * row's glyph opened it and widens back with the dotted link.
 *
 * People come here to UNDERSTAND a metric — definition and usage — so the
 * chips and hints ask exactly that, in the same three-question shape for
 * both contexts. No proposal/approve lane: a formula only ever changes
 * through code review, so this is Q&A and explanation only. The server
 * reads the "metric" / "metric-dictionary" kinds in metric-context.ts.
 */
const DICTIONARY_CHIPS = [
  "Which metric should I use for revenue?",
  "Which metrics have no owner?",
  "Which metrics are on no board?",
] as const
const DICTIONARY_HINTS = [
  "Ask about any metric — what it means, how it's computed, where it's used…",
  '"Which boards use net sales?"',
  '"What is the difference between net and gross sales?"',
] as const
export const METRIC_CHIPS = ["How is it computed?", "Where is it used?", "Why did it move this week?"] as const

function MetricAskPanel({
  metric,
  handleRef,
  open,
  onOpenChange,
  onWiden,
}: {
  /** Null = whole dictionary in context. */
  metric: DictionaryMetric | null
  handleRef: React.MutableRefObject<EditChatPanelHandle | null>
  open: boolean
  onOpenChange: (v: boolean) => void
  onWiden: () => void
}) {
  const context: MsgContext = metric
    ? { kind: "metric", ref: `${metric.table}.${metric.name}`, label: metric.label }
    : { kind: "metric-dictionary", ref: "dictionary", label: "Metric Dictionary" }
  const lower = metric?.label.toLowerCase()
  return (
    <EditChatPanel
      variant="dock"
      context={context}
      contextLabel={metric?.label ?? "Whole dictionary"}
      onWidenContext={metric ? onWiden : undefined}
      widenLabel="whole dictionary"
      hints={metric ? [`Ask about ${lower} — how it's computed, where it's used, why it moved…`] : DICTIONARY_HINTS}
      promptChips={metric ? METRIC_CHIPS : DICTIONARY_CHIPS}
      historyRef="metric-dictionary"
      threadKey="metric-dictionary-thread"
      title="Ask Munim"
      description="Ask what a metric means, how it's computed and where it's used. A formula edit still goes through code review, never straight from chat."
      emptyHint={
        metric ? (
          <>
            Munim can see {metric.label}&rsquo;s definition, formula, drivers and every board and pulse that
            uses it. Ask what it means or why it moved — the formula itself only changes through code review.
          </>
        ) : (
          <>
            Munim can see every curated metric — definition, formula, owner and where it&rsquo;s used. Ask which
            metric fits a question, or use a row&rsquo;s Munim glyph to focus on one.
          </>
        )
      }
      open={open}
      onOpenChange={onOpenChange}
      handleRef={handleRef}
      proposalSlot={() => null}
    />
  )
}

/**
 * The metric detail sheet, opened by clicking a row: definition, formula,
 * splits and owner up top, then lineage — causal upstream/downstream from DriverEdge
 * (schema.ts's resolveLineage) plus consumption (boards + pulses that
 * actually use it). A row is click-through only when its target also has a
 * curated dictionary entry — most driver-tree metrics don't (only 9 of ~100
 * metrics are curated), so those render as plain rows, still informative,
 * just not a place to re-center from.
 */
function LineageSheet({
  metric,
  allMetrics,
  onSelectMetric,
  onClose,
}: {
  metric: DictionaryMetric
  allMetrics: DictionaryMetric[]
  onSelectMetric: (m: DictionaryMetric) => void
  onClose: () => void
}) {
  const [, navigate] = useLocation()
  const { data, isLoading, isError, refetch } = useQuery<LineageResponse>({
    queryKey: ["metric-dictionary", metric.id, "lineage"],
    queryFn: () => fetchJson(`${BASE}/api/semantic-layer/dictionary/${metric.id}/lineage`),
  })

  const byTableName = useMemo(() => {
    const map = new Map<string, DictionaryMetric>()
    for (const m of allMetrics) map.set(`${m.table}.${m.name}`, m)
    return map
  }, [allMetrics])

  function go(slug: string) {
    onClose()
    navigate(`/boards/${slug}`)
  }
  function goPulse(id: string) {
    onClose()
    navigate(`/pulse?open=${id}`)
  }

  function Row({ node }: { node: LineageNode }) {
    const target = byTableName.get(`${node.table}.${node.name}`)
    // A "component" edge means the target IS part of this metric's own
    // formula (net_sales = bills × avg_bill_value) — always reads as
    // structural regardless of tier. An "influence" edge shows the target's
    // own tier instead, matching the badge every other tier-aware view uses.
    const style = node.kind === "component" ? { bg: "var(--ink)", fg: "var(--surface)" } : (node.tier ? TIER_BADGE[node.tier] : undefined) ?? TIER_BADGE.L1
    const inner = (
      <>
        <div className="flex-1 min-w-0">
          <div className="text-[13px] font-medium">{node.label}</div>
          <div className="text-[11px] mt-0.5" style={{ color: "var(--mut)" }}>
            {node.relationship}
          </div>
        </div>
        <span
          className="text-[9.5px] font-semibold rounded-[5px] px-1.5 py-0.5 shrink-0"
          style={{ background: style.bg, color: style.fg }}
        >
          {node.kind}
        </span>
        {target && <ChevronRight className="w-3 h-3 shrink-0" style={{ color: "var(--rule2)" }} />}
      </>
    )
    return target ? (
      <button
        onClick={() => onSelectMetric(target)}
        className="w-full text-left flex items-center gap-2.5 py-2.5 pr-6 pl-[46px] hover:bg-[var(--hov)] transition-colors"
      >
        {inner}
      </button>
    ) : (
      <div className="flex items-center gap-2.5 py-2.5 pr-6 pl-[46px]">{inner}</div>
    )
  }

  function SectionHeader({ label, count }: { label: string; count: number }) {
    return (
      <div className="px-6 pt-4 pb-1.5 flex items-center gap-2">
        <ChevronRight className="w-3 h-3 rotate-90" style={{ color: "var(--mut2)" }} />
        <span
          className="text-[11px] font-semibold uppercase"
          style={{ letterSpacing: "0.06em", color: "var(--mut2)" }}
        >
          {label}
        </span>
        <span className="num text-[10.5px]" style={{ color: "var(--rule2)" }}>
          {count}
        </span>
      </div>
    )
  }

  return (
    <Sheet open onOpenChange={(v) => !v && onClose()}>
      <SheetContent side="right" className="w-full sm:max-w-[440px] flex flex-col p-0 gap-0" style={{ background: "var(--bg)" }}>
        <SheetHeader className="px-4 py-3 border-b" style={{ borderColor: "var(--rule)", background: "var(--surface)" }}>
          <SheetTitle className="text-[14px] flex items-center gap-2">
            <ArrowLeft className="w-3.5 h-3.5" style={{ color: "var(--mut)" }} />
            <span className="flex-1 min-w-0">
              <span className="block">{metric.label}</span>
              <span className="num block text-[10.5px] font-normal mt-0.5" style={{ color: "var(--mut2)" }}>
                {metric.table}.{metric.name}
              </span>
            </span>
            <TierBadge tier={metric.tier} />
          </SheetTitle>
        </SheetHeader>

        <div className="flex-1 overflow-y-auto pb-6">
          {/* What the table row no longer carries — read straight off the
              dictionary row, so it shows before the lineage call returns. */}
          <div className="px-6 pt-4 pb-3 border-b space-y-3" style={{ borderColor: "var(--rule)" }} data-testid="metric-detail">
            {rowSubtitle(metric) === metric.definition && (
              <p className="text-[13px]" style={{ color: "var(--ink)" }}>
                {metric.definition}
              </p>
            )}
            <div>
              <div className="text-[10px] font-semibold uppercase mb-1" style={{ letterSpacing: "0.05em", color: "var(--mut2)" }}>
                Formula
              </div>
              <span
                className="num block whitespace-pre-wrap text-[11.5px]"
                style={{ color: "var(--acc)", lineHeight: 1.4, overflowWrap: "anywhere" }}
                data-testid="formula-text"
              >
                {metric.formula}
              </span>
            </div>
            <dl className="grid grid-cols-[88px_1fr] gap-x-3 gap-y-1.5 text-[12px]">
              {(
                [
                  ["Grain", metric.grain],
                  ["Unit", metric.unit],
                  ["Splits by", metric.dimensions.join(", ")],
                  ["Domain", DOMAIN_LABEL[metric.domain] ?? metric.domain],
                  ["Owner", metric.ownerLabel ?? "No owner set"],
                  ["Baseline", metric.baselineRule],
                ] as const
              )
                .filter(([, v]) => v)
                .map(([k, v]) => (
                  <div key={k} className="contents">
                    <dt style={{ color: "var(--mut2)" }}>{k}</dt>
                    <dd style={{ color: "var(--mut)" }}>{v}</dd>
                  </div>
                ))}
            </dl>
          </div>
          {isLoading ? (
            <div className="p-6 space-y-2.5">
              {Array.from({ length: 5 }).map((_, i) => (
                <Skeleton key={i} className="h-9 w-full" />
              ))}
            </div>
          ) : isError || !data ? (
            <p className="p-6 text-[13px]" style={{ color: "var(--mut)" }}>
              Couldn&rsquo;t load lineage for this metric —{" "}
              <button type="button" onClick={() => refetch()} className="underline" data-testid="lineage-retry">
                retry
              </button>
              . (A local API restart mid-click looks exactly like this.)
            </p>
          ) : (
            <>
              <div className="pb-1 mb-1 border-b" style={{ borderColor: "var(--rule)" }}>
                <SectionHeader label="Used in" count={data.usedIn.boards.length + data.usedIn.pulses.length} />
                {data.usedIn.boards.length === 0 && data.usedIn.pulses.length === 0 ? (
                  <p className="text-[12px] pl-[46px] pr-6" style={{ color: "var(--mut2)" }}>
                    Not on any board or pulse yet.
                  </p>
                ) : (
                  <div className="pl-[46px] pr-6 pb-2">
                    {data.usedIn.boards.length > 0 && (
                      <>
                        <div
                          className="text-[10px] font-semibold uppercase mb-1.5"
                          style={{ letterSpacing: "0.05em", color: "var(--rule2)" }}
                        >
                          Boards
                        </div>
                        {data.usedIn.boards.map((b) => (
                          <button
                            key={b.slug}
                            onClick={() => go(b.slug)}
                            className="w-full text-left flex items-start gap-2 py-2 px-1.5 rounded-[8px] hover:bg-[var(--hov)] transition-colors"
                          >
                            <LayoutGrid className="w-3.5 h-3.5 shrink-0 mt-0.5" style={{ color: "var(--acc)" }} />
                            <span className="min-w-0">
                              <span className="block text-[13px] font-medium">{b.title}</span>
                              <span className="block text-[11px]" style={{ color: "var(--mut)" }}>
                                {b.tiles.map((t) => t.title).join(" · ")}
                              </span>
                            </span>
                          </button>
                        ))}
                      </>
                    )}
                    {data.usedIn.pulses.length > 0 && (
                      <>
                        <div
                          className="text-[10px] font-semibold uppercase mb-1.5 mt-2.5"
                          style={{ letterSpacing: "0.05em", color: "var(--rule2)" }}
                        >
                          Pulses
                        </div>
                        {data.usedIn.pulses.map((p) => (
                          <button
                            key={p.id}
                            onClick={() => goPulse(p.id)}
                            className="w-full text-left flex items-start gap-2 py-2 px-1.5 rounded-[8px] hover:bg-[var(--hov)] transition-colors"
                          >
                            <Radio className="w-3.5 h-3.5 shrink-0 mt-0.5" style={{ color: "var(--acc)" }} />
                            <span className="min-w-0">
                              <span className="block text-[13px] font-medium">
                                {p.name}
                                {p.status === "draft" && (
                                  <span className="ml-1.5 text-[10px] font-normal" style={{ color: "var(--mut2)" }}>
                                    draft
                                  </span>
                                )}
                              </span>
                              <span className="block text-[11px]" style={{ color: "var(--mut)" }}>
                                {p.cards.join(" · ")}
                              </span>
                            </span>
                          </button>
                        ))}
                      </>
                    )}
                  </div>
                )}
              </div>
              <SectionHeader label="Explained by" count={data.explainedBy.length} />
              {data.explainedBy.length === 0 ? (
                <p className="text-[12px] pl-[46px] pr-6" style={{ color: "var(--mut2)" }}>
                  No declared drivers — this metric is a plain aggregation.
                </p>
              ) : (
                data.explainedBy.map((n) => <Row key={`eb-${n.table}.${n.name}`} node={n} />)
              )}

              <SectionHeader label="Explains" count={data.explains.length} />
              {data.explains.length === 0 ? (
                <p className="text-[12px] pl-[46px] pr-6" style={{ color: "var(--mut2)" }}>
                  Nothing in the driver tree names this metric as a cause.
                </p>
              ) : (
                data.explains.map((n) => <Row key={`ex-${n.table}.${n.name}`} node={n} />)
              )}

            </>
          )}
        </div>
      </SheetContent>
    </Sheet>
  )
}
