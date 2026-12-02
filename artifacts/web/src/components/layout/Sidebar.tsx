import * as React from "react"
import { Link, useLocation } from "wouter"
import { cn } from "@/lib/utils"
import {
  Settings,
  X,
  Search,
  Plus,
  PanelLeftClose,
  MoreHorizontal,
  Pin,
  PinOff,
  Activity,
  Tag,
  MessageSquare,
  LogOut,
  ChevronDown,
  Trash2,
  RotateCcw,
  ExternalLink,
  Download,
} from "lucide-react"
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu"
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog"
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/components/ui/collapsible"
import { OPEN_EVENT } from "@/components/BoardBrowser"
import { MunimLogo } from "@/components/MunimLogo"
import { MunimGlyph } from "@/components/MunimGlyph"
import { useAuth } from "@/context/AuthContext"
import { BrandSwitcher } from "@/features/auth"
import { useBoards, useDeleteBoard, usePinBoard, type BoardSummary } from "@/features/boards/api"
import { useAllBoardActions, ACTION_PROVIDER_SLUGS } from "@/features/actions/providers"
import { toast } from "sonner"
import { TOUR_REPLAY_EVENT } from "@/features/onboarding/events"
import { usePresetQuestions, firstPreset } from "@/features/ask/presets"
import { controlPlaneLink, useControlPlaneUrl } from "@/lib/brand"
import { isDemoMode } from "@/lib/demo-mode"
import { detectPlatform, INSTALL_STEPS, useInstall, type Platform } from "@/lib/install"
import { useCapabilities, visibleConfigItems } from "@/features/boards/capabilities"

/** Board the tour's step 5 points at — Sales Deep Dive, slug kept as
 *  network-pulse (see SalesBoard.tsx's own note on why). */
const TOUR_SALES_SLUG = "network-pulse"

// Config sub-items. Delivery Log is its own screen in v2, and there is no
// Subscriptions entry — pulses own "who receives what". WhatsApp Setup folds
// into Channels rather than standing alone.
const CONFIG_ITEMS = [
  { href: "/pulse", label: "Pulses" },
  { href: "/config/delivery-log", label: "Delivery Log" },
  { href: "/metrics", label: "Metric Dictionary" },
  { href: "/targets", label: "Targets" },
  { href: "/channels", label: "Channels" },
]

/** Question that seeds the conversational board-creation flow (legacy; a brand's comes from its presets). */
const NEW_BOARD_QUESTION =
  "Build me a board showing gift-hamper sell-through by store for this festive season"

interface SidebarProps {
  /** Mobile drawer open state. */
  isOpen: boolean
  onClose: () => void
  /** Desktop collapse — hides the rail entirely; the top bar hamburger restores it. */
  collapsed: boolean
  onToggleCollapse: () => void
}

// ── Board row ─────────────────────────────────────────────────────────────────

function BoardRow({
  board,
  active,
  onNavigate,
}: {
  board: BoardSummary
  active: boolean
  onNavigate: () => void
}) {
  const [menuOpen, setMenuOpen] = React.useState(false)
  const [confirmDelete, setConfirmDelete] = React.useState(false)
  const [location, navigate] = useLocation()
  const pin = usePinBoard()
  const deleteBoard = useDeleteBoard()
  // Dedupe-and-open-existing removed on Abhishek's call (2026-08-25):
  // "Create a pulse" always starts a NEW pulse (still confirm-gated on /pulse).

  function askAbout() {
    navigate(
      `/ask?ctx=board&ref=${encodeURIComponent(board.slug)}&label=${encodeURIComponent(board.title)}`,
    )
    onNavigate()
  }

  return (
    <div
      data-tour={board.slug === TOUR_SALES_SLUG ? "sidebar-sales" : undefined}
      className={cn(
        "group flex items-center gap-2 rounded-[9px] pl-2.5 pr-1 py-[9px] cursor-pointer transition-colors",
        active && "bg-[var(--hov)]",
      )}
      style={{ background: active ? "var(--hov)" : undefined }}
      onMouseEnter={(e) => {
        if (!active) e.currentTarget.style.background = "var(--hov)"
      }}
      onMouseLeave={(e) => {
        if (!active) e.currentTarget.style.background = ""
      }}
    >
      <Link href={`/boards/${board.slug}`} className="flex items-center gap-2 flex-1 min-w-0">
        <span onClick={onNavigate} className="flex items-center gap-2 flex-1 min-w-0">
          <span
            className="text-[13px] truncate"
            style={{ color: active ? "var(--ink)" : "var(--mut)" }}
          >
            {board.title}
          </span>
        </span>
      </Link>

      {/* Pin, inline — "Actions across boards" is scoped to pinned boards, so
          what is pinned has to be visible and changeable without opening a
          menu. Brand red when pinned; muted and tilted when not, so the two
          states read at a glance rather than by icon shape alone. The same
          action stays in the ⋯ menu, which is where it is discoverable. */}
      <button
        aria-label={board.isPinned ? `Unpin ${board.title}` : `Pin ${board.title}`}
        title={board.isPinned ? "Unpin board" : "Pin board"}
        onClick={(e) => {
          e.stopPropagation()
          e.preventDefault()
          pin.mutate({ slug: board.slug, pinned: !board.isPinned })
        }}
        className={cn(
          "shrink-0 rounded-md p-1 transition-opacity",
          !board.isPinned && "opacity-0 group-hover:opacity-100 focus-visible:opacity-100",
        )}
        style={{
          color: board.isPinned ? "var(--acc)" : "var(--mut2)",
          transform: board.isPinned ? undefined : "rotate(35deg)",
        }}
      >
        <Pin className="w-3.5 h-3.5" />
      </button>

      <DropdownMenu open={menuOpen} onOpenChange={setMenuOpen}>
        <DropdownMenuTrigger asChild>
          <button
            aria-label={`Actions for ${board.title}`}
            className={cn(
              "shrink-0 rounded-md p-1 opacity-0 group-hover:opacity-100 focus-visible:opacity-100 transition-opacity",
              menuOpen && "opacity-100",
            )}
            style={{ color: "var(--mut2)" }}
            onClick={(e) => e.stopPropagation()}
          >
            <MoreHorizontal className="w-3.5 h-3.5" />
          </button>
        </DropdownMenuTrigger>
        {/* Board actions live here, not on the board page — moved in design review */}
        <DropdownMenuContent align="start" className="w-52">
          <DropdownMenuItem
            onClick={() =>
              pin.mutate(
                { slug: board.slug, pinned: !board.isPinned },
                {
                  onSuccess: () =>
                    toast(board.isPinned ? `Unpinned ${board.title}` : `Pinned ${board.title}`),
                },
              )
            }
          >
            {board.isPinned ? (
              <>
                <PinOff className="w-3.5 h-3.5" /> Unpin
              </>
            ) : (
              <>
                <Pin className="w-3.5 h-3.5" /> Pin
              </>
            )}
          </DropdownMenuItem>
          <DropdownMenuItem
            onClick={() => {
              navigate(`/pulse?from=board&ref=${encodeURIComponent(board.slug)}`)
              onNavigate()
            }}
          >
            <Activity className="w-3.5 h-3.5" />
            Create a pulse
          </DropdownMenuItem>
          <DropdownMenuItem onClick={askAbout}>
            <MunimGlyph size={14} /> Ask Munim
          </DropdownMenuItem>
          <DropdownMenuItem
            onClick={() => {
              navigate(`/boards/${board.slug}?settings=function`)
              onNavigate()
            }}
          >
            <Tag className="w-3.5 h-3.5" /> Edit function label
          </DropdownMenuItem>
          <DropdownMenuItem
            onClick={() =>
              // Surfaced as a menu action only — the comment thread UI is not
              // designed yet (open question in the handoff: boards, tiles, or both).
              toast("Comments aren't built yet", {
                description: "The thread UI is still being designed.",
              })
            }
          >
            <MessageSquare className="w-3.5 h-3.5" /> Comment
          </DropdownMenuItem>
          {!board.isSystem && (
            <DropdownMenuItem onClick={() => setConfirmDelete(true)}>
              <Trash2 className="w-3.5 h-3.5" /> Delete board
            </DropdownMenuItem>
          )}
        </DropdownMenuContent>
      </DropdownMenu>

      <AlertDialog open={confirmDelete} onOpenChange={setConfirmDelete}>
        <AlertDialogContent
          className="sm:max-w-[440px]"
          style={{ background: "var(--surface)", borderColor: "var(--rule)" }}
        >
          <AlertDialogHeader>
            <AlertDialogTitle className="text-base">Delete “{board.title}”?</AlertDialogTitle>
            <AlertDialogDescription style={{ color: "var(--mut)" }}>
              The board and its tiles are removed for everyone. Answers the tiles came from stay
              in their conversations.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel
              style={{ borderColor: "var(--rule2)", background: "transparent", color: "var(--ink)" }}
            >
              Cancel
            </AlertDialogCancel>
            <AlertDialogAction
              disabled={deleteBoard.isPending}
              style={{ background: "var(--acc)", color: "#fff" }}
              onClick={() =>
                deleteBoard.mutate(
                  { slug: board.slug },
                  {
                    onSuccess: () => {
                      toast(`Deleted ${board.title}`)
                      if (location === `/boards/${board.slug}` || location === `/boards/${board.id}`) {
                        navigate("/ask")
                      }
                    },
                    onError: () => toast("Couldn't delete that board"),
                  },
                )
              }
            >
              {deleteBoard.isPending ? "Deleting…" : "Delete board"}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  )
}

// ── Actions across boards ─────────────────────────────────────────────────────

/**
 * The first row of the BOARDS section — the cross-board roll-up, with a count
 * of everything outside its normal range on the user's pinned boards.
 *
 * Its own component so the provider hooks it needs sit in a leaf that only
 * renders the badge, rather than in `Sidebar` where every board row would
 * re-render whenever one of those queries settles.
 */
function ActionsRow({ active, onNavigate }: { active: boolean; onNavigate: () => void }) {
  const { data } = useBoards()
  const byBoard = useAllBoardActions()

  // Opt-out, not pinned-only: every board contributes unless muted, so the
  // badge counts what the pane will actually show. Pinning must not decide
  // whether you are told a board is broken.
  const boards = data?.boards ?? []
  const listening = new Set(boards.filter((b) => !b.isActionsMuted).map((b) => b.slug))
  const count = ACTION_PROVIDER_SLUGS.filter((s) => listening.has(s)).reduce(
    (n, s) => n + byBoard[s].items.length,
    0,
  )

  return (
    <Link href="/boards/actions">
      <div
        data-tour="sidebar-actions"
        onClick={onNavigate}
        className="flex items-center gap-2 rounded-[9px] px-2.5 py-[9px] cursor-pointer transition-colors"
        style={{ background: active ? "var(--hov)" : undefined }}
        onMouseEnter={(e) => {
          if (!active) e.currentTarget.style.background = "var(--hov)"
        }}
        onMouseLeave={(e) => {
          if (!active) e.currentTarget.style.background = ""
        }}
      >
        <span className="flex-1 min-w-0 truncate text-[13px] font-semibold" style={{ color: "var(--acc)" }}>
          Actions across boards
        </span>
        {count > 0 && (
          <span
            className="num shrink-0"
            style={{
              fontSize: 10,
              fontWeight: 600,
              color: "#fff",
              background: "var(--acc)",
              padding: "1px 7px",
              borderRadius: 999,
            }}
          >
            {count}
          </span>
        )}
      </div>
    </Link>
  )
}

// ── Sidebar ───────────────────────────────────────────────────────────────────

/** True at >= 768px, kept in sync so the drawer transform can be explicit. */
function useIsDesktop(): boolean {
  const [isDesktop, setIsDesktop] = React.useState(
    () => typeof window !== "undefined" && window.matchMedia("(min-width: 768px)").matches,
  )
  React.useEffect(() => {
    const mq = window.matchMedia("(min-width: 768px)")
    const on = () => setIsDesktop(mq.matches)
    mq.addEventListener("change", on)
    return () => mq.removeEventListener("change", on)
  }, [])
  return isDesktop
}

export function Sidebar({ isOpen, onClose, collapsed, onToggleCollapse }: SidebarProps) {
  const [location, navigate] = useLocation()
  const { data, isLoading } = useBoards()
  const [boardsOpen, setBoardsOpen] = React.useState(true)
  const isDesktop = useIsDesktop()
  const newBoardQuestion = firstPreset(usePresetQuestions(), "newBoard", NEW_BOARD_QUESTION)

  const boards = data?.boards ?? []
  const pinned = boards.filter((b) => b.isPinned)
  // Until anything is pinned, show every board rather than an empty rail.
  const shown = pinned.length > 0 ? pinned : boards

  // Config pages the brand's data can back (no Targets without targets data).
  const configItems = visibleConfigItems(CONFIG_ITEMS, useCapabilities())

  const isAsk = location.startsWith("/ask")
  const isDigest = location.startsWith("/digest")
  const isConfig =
    location.startsWith("/config") ||
    CONFIG_ITEMS.some((c) => location === c.href || location.startsWith(c.href + "/"))
  // Config starts collapsed so the boards get the room (founder, 18-Nov-2026),
  // and opens by itself on a Config page so the current page stays visible.
  const [configOpen, setConfigOpen] = React.useState(isConfig)
  React.useEffect(() => {
    if (isConfig) setConfigOpen(true)
  }, [isConfig])

  if (collapsed) return null

  return (
    <aside
      data-tour="sidebar"
      data-no-print
      className={cn(
        "w-[252px] flex flex-col shrink-0 border-r",
        "fixed inset-y-0 left-0 z-50 h-full transition-transform duration-200 ease-in-out",
        // Phone drawer (founder, 18-Nov-2026): the whole drawer is ONE scroll
        // area and a swipe never passes through to the board behind it
        // (overscroll-contain). On desktop the board list keeps its own scroller.
        "overflow-y-auto overscroll-contain md:overflow-visible",
        "md:sticky md:top-0 md:h-screen md:z-auto md:transition-none",
      )}
      style={{
        background: "var(--panel)",
        borderColor: "var(--rule)",
        // Driven inline rather than with -translate-x-full / md:translate-x-0.
        // Those two utilities fight each other here and the unprefixed one lost,
        // leaving the drawer sitting on top of the content at 375px. An explicit
        // value plus a matchMedia check is unambiguous.
        transform: isDesktop || isOpen ? "translateX(0)" : "translateX(-100%)",
      }}
    >
      {/* ── Brand block; collapse control sits at the RIGHT edge ─────────── */}
      <div className="flex items-center gap-[11px] px-5 pt-5 pb-4">
        <MunimLogo size={32} showWordmark />
        <button
          onClick={onToggleCollapse}
          title="Collapse sidebar"
          aria-label="Collapse sidebar"
          className="hidden md:flex ml-auto shrink-0 items-center justify-center w-[26px] h-[26px] rounded-[9px] border transition-colors"
          style={{ borderColor: "var(--rule2)", color: "var(--ink)" }}
        >
          <PanelLeftClose className="w-4 h-4" strokeWidth={2.25} />
        </button>
        <button
          onClick={onClose}
          className="md:hidden ml-auto p-1.5 rounded"
          style={{ color: "var(--mut2)" }}
          aria-label="Close menu"
        >
          <X className="w-4 h-4" />
        </button>
      </div>

      {/* ── Ask Munim card ───────────────────────────────────────────────── */}
      <div className="px-3 pb-1">
        <Link href="/ask">
          <div
            onClick={onClose}
            className="flex items-center gap-2.5 rounded-xl border px-3 py-2.5 cursor-pointer transition-colors"
            style={{
              borderColor: isAsk ? "var(--acc)" : "var(--rule)",
              background: isAsk ? "var(--acc-soft)" : "var(--surface)",
              color: isAsk ? "var(--acc)" : "var(--ink)",
            }}
          >
            <MunimGlyph size={19} />
            <span className="flex-1 min-w-0">
              <span className="block text-sm font-semibold">Ask Munim</span>
              <span
                className="block text-[11px] truncate"
                style={{ color: isAsk ? "var(--acc)" : "var(--mut2)" }}
              >
                Your AI business analyst
              </span>
            </span>
          </div>
        </Link>
      </div>

      {/* ── Pulse Digest ─────────────────────────────────────────────────── */}
      <div className="px-3 pb-1">
        <Link href="/digest">
          <div
            data-tour="sidebar-digest"
            onClick={onClose}
            className="flex items-center gap-2.5 cursor-pointer transition-colors"
            style={{
              borderRadius: 10,
              padding: "9px 12px",
              margin: "0 0",
              background: isDigest ? "var(--surface)" : undefined,
              border: isDigest ? "1px solid var(--rule2)" : "1px solid transparent",
              boxShadow: isDigest ? "var(--shadow-sm)" : undefined,
            }}
            onMouseEnter={(e) => {
              if (!isDigest) e.currentTarget.style.background = "var(--hov)"
            }}
            onMouseLeave={(e) => {
              if (!isDigest) e.currentTarget.style.background = ""
            }}
          >
            <Activity className="w-4 h-4 shrink-0" style={{ opacity: 0.85 }} />
            <span className="flex-1 text-[13px] font-medium" style={{ color: "var(--ink)" }}>
              Pulse Digest
            </span>
          </div>
        </Link>
      </div>

      {/* ── Boards ───────────────────────────────────────────────────────── */}
      <Collapsible open={boardsOpen} onOpenChange={setBoardsOpen} className="flex flex-col md:flex-1 md:min-h-0">
        {/* The chevron collapses the list; the word BOARDS opens the actions
            view. Two jobs, so only the chevron is the Collapsible's trigger —
            wrapping the whole row in one would make "open the roll-up" and
            "hide the list" the same click. */}
        <div className="flex items-baseline justify-between px-[22px] pt-3.5 pb-1.5 select-none">
            <span
              className="flex items-center gap-1 text-[11px] font-semibold tracking-[0.05em]"
              style={{ color: "var(--mut2)" }}
            >
              <CollapsibleTrigger asChild>
                <button
                  aria-label={boardsOpen ? "Collapse board list" : "Expand board list"}
                  className="flex items-center"
                  style={{ color: "var(--mut2)" }}
                >
                  <ChevronDown
                    className="w-3 h-3 transition-transform"
                    style={{ transform: boardsOpen ? "rotate(0deg)" : "rotate(-90deg)" }}
                  />
                </button>
              </CollapsibleTrigger>
              <button
                onClick={() => {
                  navigate("/boards/actions")
                  onClose()
                }}
                title="Actions across boards"
                className="tracking-[0.05em] cursor-pointer"
                style={{ color: "var(--mut2)" }}
              >
                BOARDS
              </button>
            </span>
            <span className="flex items-center gap-2">
              <button
                onClick={(e) => {
                  e.stopPropagation()
                  window.dispatchEvent(new CustomEvent(OPEN_EVENT))
                }}
                title="Search boards"
                aria-label="Search boards"
                style={{ color: "var(--mut2)" }}
              >
                <Search className="w-3 h-3" />
              </button>
              <button
                className="num text-[10px]"
                onClick={(e) => {
                  e.stopPropagation()
                  window.dispatchEvent(new CustomEvent(OPEN_EVENT))
                }}
                title="Browse boards"
                aria-label="Browse boards"
                style={{ color: "var(--mut2)" }}
              >
                {isLoading ? "…" : `${data?.pinnedCount ?? 0} pinned of ${data?.totalCount ?? 0}`}
              </button>
            </span>
          </div>

        <CollapsibleContent className="md:flex-1 md:min-h-0 flex flex-col">
          {/* Phones: the list takes its natural height and the drawer scrolls.
              It used to be the only part allowed to shrink, so under an
              always-open Config it squeezed to about one row. */}
          <nav className="px-3 md:overflow-y-auto md:overscroll-contain md:flex-1 md:min-h-0">
            {/* First row of the section, above the board list — the roll-up of
                every pinned board's exceptions. */}
            <ActionsRow active={location === "/boards/actions"} onNavigate={onClose} />

            {isLoading ? (
              <p className="text-xs px-2.5 py-2" style={{ color: "var(--mut2)" }}>
                Loading…
              </p>
            ) : shown.length === 0 ? (
              <p className="text-xs px-2.5 py-2" style={{ color: "var(--mut2)" }}>
                No boards yet.
              </p>
            ) : (
              shown.map((b) => (
                <BoardRow
                  key={b.id}
                  board={b}
                  active={location === `/boards/${b.slug}` || location === `/boards/${b.id}`}
                  onNavigate={onClose}
                />
              ))
            )}

            {/* Replaces the old "All boards ⌘K" entry — board creation is
                conversational now, so this opens Ask with a seeded question.
                Phrased as an action ("Add a new board"), not a noun: sitting at the
                bottom of a list of board names, "New board" read like the name of
                another board. */}
            <button
              onClick={() => {
                navigate(
                  `/ask?ctx=new-board&label=${encodeURIComponent("New board")}&q=${encodeURIComponent(newBoardQuestion)}`,
                )
                onClose()
              }}
              className="w-full flex items-center gap-2.5 rounded-[9px] px-2.5 py-[9px] mt-0.5 text-[13px] transition-colors"
              style={{ color: "var(--acc)" }}
              onMouseEnter={(e) => (e.currentTarget.style.background = "var(--hov)")}
              onMouseLeave={(e) => (e.currentTarget.style.background = "")}
            >
              <Plus className="w-3.5 h-3.5 shrink-0" />
              Add a new board
            </button>
          </nav>
        </CollapsibleContent>
      </Collapsible>

      {/* ── Config ───────────────────────────────────────────────────────── */}
      <Collapsible
        open={configOpen}
        onOpenChange={setConfigOpen}
        className="mt-auto p-3 border-t"
        style={{ borderColor: "var(--rule)" }}
      >
        {/* As with BOARDS: the word opens the page, only the chevron folds the list. */}
        <div className="flex items-center gap-1">
          <div className="flex-1 min-w-0">
          <Link href="/config">
            <div
              onClick={onClose}
              className="flex items-center gap-2.5 rounded-[9px] px-2.5 py-[9px] cursor-pointer transition-colors"
              style={{ color: isConfig ? "var(--ink)" : "var(--mut)" }}
              onMouseEnter={(e) => (e.currentTarget.style.background = "var(--hov)")}
              onMouseLeave={(e) => (e.currentTarget.style.background = "")}
            >
              <Settings className="w-3.5 h-3.5 shrink-0 opacity-80" />
              <span className="text-[13px] font-semibold flex-1">Config</span>
            </div>
          </Link>
          </div>
          <CollapsibleTrigger asChild>
            <button
              aria-label={configOpen ? "Collapse config list" : "Expand config list"}
              className="shrink-0 flex items-center justify-center w-8 h-8 rounded-[9px]"
              style={{ color: "var(--mut2)" }}
            >
              <ChevronDown
                className="w-3.5 h-3.5 transition-transform"
                style={{ transform: configOpen ? "rotate(0deg)" : "rotate(-90deg)" }}
              />
            </button>
          </CollapsibleTrigger>
        </div>
        <CollapsibleContent>
        {configItems.map((c) => {
          const active = location === c.href || location.startsWith(c.href + "/")
          return (
            <Link key={c.href} href={c.href}>
              <div
                onClick={onClose}
                className="rounded-[9px] pl-[30px] pr-2.5 py-[7px] cursor-pointer transition-colors"
                style={{
                  color: active ? "var(--acc)" : "var(--mut)",
                  background: active ? "var(--acc-soft)" : undefined,
                }}
                onMouseEnter={(e) => {
                  if (!active) e.currentTarget.style.background = "var(--hov)"
                }}
                onMouseLeave={(e) => {
                  if (!active) e.currentTarget.style.background = ""
                }}
              >
                <span className="text-[13px]">{c.label}</span>
              </div>
            </Link>
          )
        })}
        <ControlPlaneLinks onNavigate={onClose} />
        </CollapsibleContent>
      </Collapsible>

      <SidebarFooter />
    </aside>
  )
}

/**
 * The way back to the d2c control plane — Business profile and Sources live
 * there, not in Munim (founder, 5-Oct: a brand user who arrived by SSO had no
 * link back). Rendered as the last Config sub-items, marked ↗ because they
 * open the store settings app in a new tab. Only a brand user sees them
 * (GET /api/brand `controlPlaneUrl`); legacy and the demo never do.
 */
export const CONTROL_PLANE_ITEMS = [
  { page: "profile" as const, label: "Business profile" },
  { page: "sources" as const, label: "Sources" },
  // With Munim as the one installed app (20-Nov), every store setting is reachable from here.
  { page: "whatsapp" as const, label: "WhatsApp" },
  { page: "settings" as const, label: "Settings" },
]

export function ControlPlaneLinks({ onNavigate }: { onNavigate?: () => void }) {
  const origin = useControlPlaneUrl()
  if (!origin) return null
  return (
    <div data-testid="control-plane-links">
      {CONTROL_PLANE_ITEMS.map((l) => (
        <a
          key={l.page}
          href={controlPlaneLink(origin, l.page)}
          target="_blank"
          rel="noopener noreferrer"
          title="Opens store settings in a new tab"
          onClick={onNavigate}
          className="flex items-center gap-1.5 rounded-[9px] pl-[30px] pr-2.5 py-[7px] transition-colors"
          style={{ color: "var(--mut)" }}
          onMouseEnter={(e) => (e.currentTarget.style.background = "var(--hov)")}
          onMouseLeave={(e) => (e.currentTarget.style.background = "")}
        >
          <span className="text-[13px]">{l.label}</span>
          <ExternalLink aria-hidden className="w-3 h-3 shrink-0 opacity-60" />
        </a>
      ))}
    </div>
  )
}

/**
 * "Install the app" (founder, 20-Nov): Munim is the one installed app. The browser's own
 * prompt where it has one (Chrome, Edge); elsewhere a tap shows this browser's steps. Hidden
 * inside the installed app and in the demo.
 */
export function InstallAppItem() {
  const [platform] = React.useState(detectPlatform)
  const { install, installed } = useInstall()
  const [steps, setSteps] = React.useState(false)
  if (installed || platform === "installed" || isDemoMode()) return null
  return (
    <div className="mb-2.5" data-testid="install-app">
      <button
        onClick={() => (install ? void install() : setSteps(!steps))}
        aria-expanded={install ? undefined : steps}
        className="flex w-full items-center gap-2 rounded-[9px] px-2.5 py-[7px] text-[13px] transition-colors"
        style={{ color: "var(--ink)", border: "1px dashed var(--rule2)" }}
        onMouseEnter={(e) => (e.currentTarget.style.background = "var(--hov)")}
        onMouseLeave={(e) => (e.currentTarget.style.background = "")}
      >
        <Download className="w-3.5 h-3.5 shrink-0" aria-hidden />
        <span>Install the app</span>
      </button>
      {steps && !install && (
        <p className="mt-1.5 px-1 text-[11px] leading-snug" style={{ color: "var(--mut)" }}>
          {INSTALL_STEPS[platform as Exclude<Platform, "installed">]}
        </p>
      )}
    </div>
  )
}

function SidebarFooter() {
  const { user, logout } = useAuth()
  if (!user) return null

  return (
    <div className="px-5 pb-4 pt-3 border-t" style={{ borderColor: "var(--rule)" }}>
      <InstallAppItem />
      <div className="text-[10px] truncate mb-1.5" style={{ color: "var(--mut2)" }}>
        {user.email}
      </div>
      <BrandSwitcher />
      <button
        onClick={() => window.dispatchEvent(new CustomEvent(TOUR_REPLAY_EVENT))}
        className="flex items-center gap-2 text-[11px] transition-colors mb-1.5"
        style={{ color: "var(--mut2)" }}
      >
        <RotateCcw className="w-3 h-3" />
        <span>Replay the app tour</span>
      </button>
      <button
        onClick={() => logout()}
        className="flex items-center gap-2 text-[11px] transition-colors"
        style={{ color: "var(--mut2)" }}
      >
        <LogOut className="w-3 h-3" />
        <span>Sign out</span>
      </button>
    </div>
  )
}
