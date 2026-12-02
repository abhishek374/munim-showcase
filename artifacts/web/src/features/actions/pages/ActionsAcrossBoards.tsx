/**
 * Actions across boards — HANDOFF-actions-across-boards.md.
 *
 * The in-app roll-up of every "what needs you today" item across the user's
 * boards. Not a pulse: nothing here is scheduled or sent on a cadence (§6). It
 * renders in the main pane, never a modal.
 *
 * SCOPE IS OPT-OUT. Every board contributes; muting removes one. The handoff
 * scoped this to PINNED boards, which Abhishek overruled (2026-08-25) for a
 * good reason: pinning is a sidebar-tidiness decision, and letting it decide
 * whether you are told a board is broken means tidying the rail silently turns
 * off an alert. Muted boards stay listed in the footer — a surface whose whole
 * promise is "if it isn't here, nothing is wrong" must not hide its own gaps.
 *
 * Ordering (§5) is severity band first, rupee impact within the band. The board
 * is NOT the grouping: items get scanned individually and each carries its own
 * board chip, so grouping by board would bury an act-today stock-out under a
 * worth-knowing forecast note from a board that happened to sort first.
 *
 * Layout (founder, 20-Nov-2026 — the owner's brief, brief.ts): a verdict card
 * with a count per section, tappable to bring that section into focus; then
 * Act today, Needs a look, Plan ahead, On track and Done; then what this
 * read could not cover. Each item is the same <ActionItem> (its "why", Ask,
 * WhatsApp, flag and review open from it), with a done tick in front.
 *
 * One real-world thing is one action (§18.3): when two boards' rules each
 * notice the same SKU, the insight ledger holds them as one row, and this
 * pane shows the higher-ranked item once with the other named on it — never a
 * second row for the same frozen SKU.
 */
import { useEffect, useRef, useState, type ReactNode } from "react"
import { Check, Flag, VolumeX } from "lucide-react"
import { toast } from "sonner"
import { useV3TradingDay } from "@/features/analytics/api-v3"
import { useBoards, useMuteBoardActions } from "@/features/boards/api"
import { inr } from "@/features/boards/components/BoardChrome"
import { dateLabel } from "@/features/boards/lib/windows"
import { ActionItem } from "../components/ActionItem"
import { ClusterChildren } from "../components/ActionCluster"
import { ActionsDockFrame } from "../components/ActionsAskDock"
import { useActionsSummary, useMarkDone, useRecentlyDone } from "../ledger-api"
import type { ClusteredRow } from "../cluster-view"
import { ageTag, buildBrief, doneEntries, verdictLine, type BriefSectionKey, type DoneEntry } from "../brief"
import { useFlaggedCount } from "../flag-store"
import { useAllBoardActions, ACTION_PROVIDER_SLUGS, hasActionProvider } from "../providers"
import { collapseSharedRows } from "../providers/with-insights"
import { compareActions, type BoardActionItem } from "../types"

/**
 * How long one slow board may hold the whole pane on "Reading your boards…".
 * After this the items that HAVE arrived are shown and the slow board is
 * named as still reading. Observed 4-Sep: one board's /api/v3 query returning
 * 503 (and, with TanStack's retries, not settling for a while) left the pane
 * blank even though the other three boards had answered.
 */
const PATIENCE_MS = 8_000

type FocusKey = BriefSectionKey | "on_track"

const SECTION: Record<FocusKey, { label: string; color: string }> = {
  act_today: { label: "Act today", color: "var(--neg)" },
  needs_look: { label: "Needs a look", color: "var(--warn)" },
  plan_ahead: { label: "Plan ahead", color: "var(--mut)" },
  on_track: { label: "On track", color: "var(--pos)" },
}

const FOCUS_ORDER: FocusKey[] = ["act_today", "needs_look", "plan_ahead", "on_track"]

export default function ActionsAcrossBoards() {
  const { data: boardsData, isLoading: boardsLoading } = useBoards()
  const byBoard = useAllBoardActions()
  const net = useV3TradingDay("network")
  const mute = useMuteBoardActions()
  const summaryQ = useActionsSummary()
  const overall = summaryQ.data?.overall?.status === "ok" ? summaryQ.data.overall : null

  // Once this flips, a pending provider no longer blocks the pane.
  const [patient, setPatient] = useState(true)
  useEffect(() => {
    const t = setTimeout(() => setPatient(false), PATIENCE_MS)
    return () => clearTimeout(t)
  }, [])

  // A tapped count brings its section into focus (the others fade); tapping it again clears.
  const [focus, setFocus] = useState<FocusKey | null>(null)
  const sectionRefs = useRef<Partial<Record<FocusKey, HTMLElement | null>>>({})
  function pick(key: FocusKey) {
    const next = focus === key ? null : key
    setFocus(next)
    if (next) sectionRefs.current[next]?.scrollIntoView?.({ behavior: "smooth", block: "start" })
  }

  const boards = boardsData?.boards ?? []
  const muted = boards.filter((b) => b.isActionsMuted)
  const listening = new Set(boards.filter((b) => !b.isActionsMuted).map((b) => b.slug))

  // Boards that both have an exception feed and are not muted.
  const contributing = ACTION_PROVIDER_SLUGS.filter((s) => listening.has(s))
  // Boards in scope that have no feed yet. Shown by name rather than dropped —
  // "nothing from Customers" must not be indistinguishable from "Customers is
  // fine". The per-tile exception rules that would fix this are parked.
  const silent = boards.filter((b) => !b.isActionsMuted && !hasActionProvider(b.slug))
  // Boards the summary pass found no figures on — named in the footer, never "on track".
  const noFigures = (summaryQ.data?.boards ?? []).filter((b) => b.status === "no_figures" && listening.has(b.slug))

  // Not memoised on purpose: the number of contributing boards changes as the
  // boards query resolves, and a deps array whose LENGTH varies between renders
  // is a React error. This sorts a handful of items — the queries behind them
  // are the expensive part, and TanStack already caches those.
  const items: BoardActionItem[] = collapseSharedRows(
    contributing.flatMap((slug) => byBoard[slug].items).sort(compareActions),
  )
  const brief = buildBrief(items, overall, new Set(noFigures.map((b) => b.title)))
  const doneQ = useRecentlyDone(contributing)
  const done = doneEntries(doneQ.data?.rows ?? [])

  const flaggedCount = useFlaggedCount(items)
  const titleOf = (slug: string) => boards.find((b) => b.slug === slug)?.title ?? slug
  // A board whose query failed is not a loading board: it must not hold the
  // pane, and it must be named — "nothing from Web Flow" and "Web Flow is
  // fine" have to stay distinguishable.
  const failed = contributing.filter((s) => byBoard[s].isError)
  const pending = contributing.filter((s) => byBoard[s].isLoading && !byBoard[s].isError)
  const isLoading = boardsLoading || (patient && pending.length > 0)
  const businessDate = net.data?.latest
  const openCount = brief.act_today.length + brief.needs_look.length + brief.plan_ahead.length

  // The onboarding tour spotlights the very first row this pane renders,
  // whichever section it lands in. Keyed the same composite way as the row's
  // own React key, since a plain item id is not unique across boards/tiles.
  const firstRow = (brief.act_today[0] ?? brief.needs_look[0] ?? brief.plan_ahead[0])?.item
  const tourRowKey = firstRow ? rowKeyOf(firstRow) : null

  function unmute(slug: string, title: string) {
    mute.mutate(
      { slug, muted: false },
      { onSuccess: () => toast(`${title} is back in Actions across boards`) },
    )
  }

  const sectionProps = (key: FocusKey) => ({
    ref: (el: HTMLElement | null) => {
      sectionRefs.current[key] = el
    },
    "data-testid": `brief-${key}`,
    style: {
      opacity: focus && focus !== key ? 0.35 : 1,
      transition: "opacity .2s",
      borderRadius: 14,
      scrollMarginTop: 16,
      ...(focus === key ? { background: "var(--surface)", boxShadow: "0 0 0 1.5px var(--acc)", padding: 12, margin: "0 -6px" } : {}),
    },
  })

  const counts: Record<FocusKey, number> = {
    act_today: brief.act_today.length,
    needs_look: brief.needs_look.length,
    plan_ahead: brief.plan_ahead.length,
    on_track: brief.onTrack.length,
  }

  return (
    <ActionsDockFrame>
      <div className="px-4 md:px-8 py-5 md:py-6 max-w-[1280px] mx-auto w-full">
        <div className="max-w-[760px] mx-auto w-full flex flex-col gap-5">
          {/* ── Header ───────────────────────────────────────────────────── */}
          <header className="flex flex-col gap-1">
            <div className="num text-[11px] uppercase tracking-[0.04em]" style={{ color: "var(--mut2)" }}>
              {businessDate ? `${dateLabel(businessDate)} · ` : ""}
              {listening.size} board{listening.size === 1 ? "" : "s"} · {openCount} item{openCount === 1 ? "" : "s"}
            </div>
            <div className="flex items-baseline gap-3 flex-wrap">
              <h1 className="text-[21px] font-bold leading-tight" style={{ color: "var(--ink)" }}>
                Actions across boards
              </h1>
              {flaggedCount > 0 && (
                <span
                  className="num inline-flex items-center gap-1 text-[10.5px] rounded-full px-2 py-[2px]"
                  style={{ background: "rgba(154,98,18,.13)", color: "var(--warn)" }}
                >
                  <Flag className="w-[10px] h-[10px]" /> {flaggedCount} flagged
                </span>
              )}
            </div>
          </header>

          {isLoading ? (
            <div className="text-[13px]" style={{ color: "var(--mut)" }}>
              Reading your boards…
            </div>
          ) : (
            <>
              {/* ── Verdict card ─────────────────────────────────────────── */}
              <section
                className="rounded-[14px] border p-4 flex flex-col gap-3.5"
                style={{ background: "var(--surface)", borderColor: "var(--rule)", color: "var(--ink)" }}
                data-testid="brief-verdict"
              >
                <div className="flex flex-col gap-1.5">
                  <p className="text-[15px] font-semibold leading-snug">
                    {contributing.length === 0
                      ? "No board in scope states exceptions yet."
                      : openCount === 0 && (failed.length > 0 || pending.length > 0)
                        ? "Nothing yet from the boards that have answered."
                        : verdictLine(brief)}
                  </p>
                  {overall?.headline && (
                    <p className="text-[12.5px] leading-relaxed" style={{ color: "var(--mut)" }}>
                      {overall.headline}
                    </p>
                  )}
                </div>
                <div className="grid grid-cols-4 gap-1.5">
                  {FOCUS_ORDER.map((key) => (
                    <CountTile key={key} label={SECTION[key].label} count={counts[key]} sectionKey={key} active={focus === key} onPick={pick} />
                  ))}
                </div>
              </section>

              {(["act_today", "needs_look"] as const).map((key) =>
                brief[key].length > 0 ? (
                  <section key={key} {...sectionProps(key)}>
                    <SectionHead sectionKey={key} count={brief[key].length} right="₹ at stake" />
                    <div className="flex flex-col gap-2.5 mt-2.5">
                      {brief[key].map((row) => (
                        <div
                          key={rowKeyOf(row.item)}
                          className="rounded-[12px] border p-3.5"
                          style={{ background: "var(--surface)", borderColor: "var(--rule)" }}
                        >
                          <BriefRow row={row} tourRowKey={tourRowKey} />
                        </div>
                      ))}
                    </div>
                  </section>
                ) : null,
              )}

              {brief.plan_ahead.length > 0 && (
                <section {...sectionProps("plan_ahead")}>
                  <SectionHead sectionKey="plan_ahead" count={brief.plan_ahead.length} />
                  <div className="flex flex-col">
                    {brief.plan_ahead.map((row) => (
                      <div key={rowKeyOf(row.item)} className="py-3 border-b last:border-b-0" style={{ borderColor: "var(--rule)" }}>
                        <BriefRow row={row} tourRowKey={tourRowKey} />
                      </div>
                    ))}
                  </div>
                </section>
              )}

              {brief.onTrack.length > 0 && (
                <section {...sectionProps("on_track")}>
                  <SectionHead sectionKey="on_track" count={brief.onTrack.length} />
                  <div className="flex flex-col gap-1.5 mt-2">
                    {brief.onTrack.map((p, i) => (
                      <div
                        key={`${p.about}|${i}`}
                        className="flex items-start gap-2.5 rounded-[10px] px-3 py-2.5"
                        style={{ background: "color-mix(in srgb, var(--pos) 9%, transparent)" }}
                      >
                        <Check className="w-4 h-4 mt-[2px] shrink-0" style={{ color: "var(--pos)" }} strokeWidth={2.5} />
                        <div className="min-w-0 text-[12.5px] leading-relaxed" style={{ color: "var(--ink)" }}>
                          <span className="font-semibold">{p.about}</span>
                          <span style={{ color: "var(--mut)" }}> · {p.text}</span>
                        </div>
                      </div>
                    ))}
                  </div>
                </section>
              )}

              {openCount === 0 && brief.onTrack.length === 0 && contributing.length > 0 && failed.length === 0 && pending.length === 0 && (
                <div className="text-[13px]" style={{ color: "var(--mut)" }}>
                  Nothing is outside its normal range today.
                </div>
              )}

              {done.length > 0 && <DoneList entries={done} />}

              {/* ── What this read could not cover ───────────────────────── */}
              <footer
                className="text-[11.5px] leading-relaxed border-t border-dashed pt-2.5 flex flex-col gap-1"
                style={{ borderColor: "var(--rule2)", color: "var(--mut2)" }}
              >
                {failed.length > 0 && (
                  <div style={{ color: "var(--warn)" }}>
                    Couldn&rsquo;t read: {failed.map(titleOf).join(", ")} — its items are missing from this list, not
                    absent from the board.
                  </div>
                )}
                {pending.length > 0 && <div>Still reading {pending.map(titleOf).join(", ")}…</div>}
                {noFigures.length > 0 && <div>Not read: {noFigures.map((b) => b.title).join(", ")} — no figures yet.</div>}
                {silent.length > 0 && (
                  <div>
                    No exception rule yet on {silent.map((b) => b.title).join(", ")} — those boards are in scope but
                    have nothing to contribute until their tiles declare one.
                  </div>
                )}
                {muted.length > 0 && (
                  <div>
                    <VolumeX className="w-[11px] h-[11px] inline-block mr-1 -mt-[2px]" />
                    {muted.length} board{muted.length === 1 ? "" : "s"} muted —{" "}
                    {muted.map((b, i) => (
                      <span key={b.slug}>
                        {i > 0 && ", "}
                        <button
                          onClick={() => unmute(b.slug, b.title)}
                          className="underline underline-offset-2"
                          style={{ color: "var(--acc)" }}
                          title={`Unmute ${b.title}`}
                        >
                          {b.title}
                        </button>
                      </span>
                    ))}
                  </div>
                )}
                {overall && <Note>The summary line was written after the last sync from every tile with figures.</Note>}
              </footer>
            </>
          )}
        </div>
      </div>
    </ActionsDockFrame>
  )
}

const rowKeyOf = (it: BoardActionItem) => `${it.boardSlug}|${it.sourceTileKey}|${it.id}`

function Note({ children }: { children: ReactNode }) {
  return <div>{children}</div>
}

function CountTile({
  label,
  count,
  sectionKey,
  active,
  onPick,
}: {
  label: string
  count: number
  sectionKey: FocusKey
  active: boolean
  onPick: (key: FocusKey) => void
}) {
  const empty = count === 0
  return (
    <button
      type="button"
      disabled={empty}
      aria-pressed={active}
      onClick={() => onPick(sectionKey)}
      className="rounded-[8px] px-1 py-2 text-center transition-colors"
      style={{
        background: active ? "var(--acc-soft)" : "var(--panel)",
        boxShadow: active ? "inset 0 0 0 1.5px var(--acc)" : undefined,
        cursor: empty ? "default" : "pointer",
        opacity: empty ? 0.6 : 1,
      }}
    >
      <div className="num text-[20px] font-semibold leading-none" style={{ color: empty ? "var(--mut2)" : SECTION[sectionKey].color }}>
        {count}
      </div>
      <div className="text-[10.5px] mt-1 leading-tight" style={{ color: "var(--mut)" }}>
        {label}
      </div>
    </button>
  )
}

function SectionHead({ sectionKey, count, right }: { sectionKey: FocusKey; count: number; right?: string }) {
  return (
    <div className="flex items-baseline justify-between border-b pb-1.5" style={{ borderColor: "var(--rule2)" }}>
      <h2 className="text-[12px] font-bold uppercase tracking-[0.07em]" style={{ color: SECTION[sectionKey].color }}>
        {SECTION[sectionKey].label} · {count}
      </h2>
      {right && (
        <span className="num text-[10.5px]" style={{ color: "var(--mut2)" }}>
          {right}
        </span>
      )}
    </div>
  )
}

const TAG_STYLE = {
  new: { background: "color-mix(in srgb, var(--acc) 14%, transparent)", color: "var(--acc)" },
  open: { background: "rgba(154,98,18,.13)", color: "var(--warn)" },
  back: { background: "color-mix(in srgb, var(--neg) 13%, transparent)", color: "var(--neg)" },
} as const

/** One item: done tick, then the shared card (collapsed body clamped to two lines), folded symptoms under it. */
function BriefRow({ row, tourRowKey }: { row: ClusteredRow; tourRowKey: string | null }) {
  const { item, children } = row
  const tag = ageTag(item)
  const key = rowKeyOf(item)
  return (
    <div className="flex flex-col gap-2">
      <ActionItem
        item={item}
        bar={false}
        clampBody
        leading={<DoneBox item={item} />}
        amount={item.impactRupees > 0 ? inr(item.impactRupees) : undefined}
        tags={
          tag ? (
            <span className="num rounded-full px-2 py-[1px] text-[9.5px]" style={TAG_STYLE[tag.tone]}>
              {tag.label}
            </span>
          ) : undefined
        }
        tourTarget={key === tourRowKey ? "first-action-item" : undefined}
      />
      {children.length > 0 && <ClusterChildren>{children}</ClusterChildren>}
    </div>
  )
}

/** The done tick. Saved on the server (the ledger row), so it holds on every device and for every user. */
function DoneBox({ item }: { item: BoardActionItem }) {
  const mark = useMarkDone()
  const canMark = Boolean(item.insight)
  const vars = { boardSlug: item.boardSlug, itemId: item.id }
  return (
    <input
      type="checkbox"
      aria-label={`Mark done: ${item.title}`}
      title={canMark ? "Mark done" : "Munim has not logged this item yet — it can be marked done after the next sync"}
      disabled={!canMark || mark.isPending}
      checked={mark.isPending || mark.isSuccess}
      onClick={(e) => e.stopPropagation()}
      onChange={() =>
        mark.mutate(
          { ...vars, done: true },
          {
            onSuccess: () =>
              toast("Marked done", {
                description: "It moves to Done. If it is still off in 3 days it comes back here.",
                action: { label: "Undo", onClick: () => mark.mutate({ ...vars, done: false }) },
              }),
            onError: (err) => toast(err instanceof Error ? err.message : "Could not save that"),
          },
        )
      }
      className="shrink-0 mt-[2px] cursor-pointer disabled:cursor-default"
      style={{ width: 20, height: 20, accentColor: "var(--acc)" }}
    />
  )
}

const OUTCOME = {
  recovered: { label: "Recovered", color: "var(--pos)" },
  still_off: { label: "Still off · watching", color: "var(--warn)" },
  done: { label: "Marked done", color: "var(--mut2)" },
} as const

function DoneList({ entries }: { entries: DoneEntry[] }) {
  const [open, setOpen] = useState(false)
  const mark = useMarkDone()
  return (
    <section data-testid="brief-done">
      <button
        type="button"
        aria-expanded={open}
        onClick={() => setOpen((v) => !v)}
        className="w-full flex items-baseline justify-between border-b pb-1.5"
        style={{ borderColor: "var(--rule2)" }}
      >
        <span className="text-[12px] font-bold uppercase tracking-[0.07em]" style={{ color: "var(--mut)" }}>
          Done · {entries.length}
        </span>
        <span className="text-[11.5px]" style={{ color: "var(--acc)" }}>
          {open ? "Hide" : "Show"}
        </span>
      </button>
      {open && (
        <div className="flex flex-col">
          {entries.map((e) => (
            <div key={e.key} className="flex items-center gap-2.5 py-2.5 border-b" style={{ borderColor: "var(--rule)" }}>
              <Check className="w-4 h-4 shrink-0" style={{ color: "var(--mut2)" }} strokeWidth={2.5} />
              <div className="min-w-0 flex-1 text-[12.5px]" style={{ color: "var(--mut)" }}>
                <span className="line-through">{e.title}</span> · {e.doneOn}
              </div>
              <span className="num text-[10.5px] shrink-0" style={{ color: OUTCOME[e.outcome].color }}>
                {OUTCOME[e.outcome].label}
              </span>
              {e.outcome !== "recovered" && (
                <button
                  type="button"
                  className="text-[11px] underline underline-offset-2 shrink-0"
                  style={{ color: "var(--acc)" }}
                  onClick={() => mark.mutate({ boardSlug: e.boardSlug, itemId: e.itemId, done: false })}
                >
                  Undo
                </button>
              )}
            </div>
          ))}
        </div>
      )}
    </section>
  )
}
