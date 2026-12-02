import { ReactNode, useEffect, useState } from "react"
import { useLocation } from "wouter"
import { Menu, Moon, Sun } from "lucide-react"
import { Sidebar } from "./Sidebar"
import { BoardBrowser } from "@/components/BoardBrowser"
import { useTheme } from "@/context/ThemeContext"
import { useBoards } from "@/features/boards/api"
import { TourRoot } from "@/features/onboarding/TourRoot"
import { TOUR_OPEN_SIDEBAR_EVENT } from "@/features/onboarding/events"
import { ActionsAskSheet } from "@/features/actions/components/ActionsAskDock"
import { usePrintResize } from "@/hooks/use-print-resize"
import { DemoGuestBanner } from "@/features/demo/components/GuestChrome"

const CONFIG_CRUMBS: Record<string, string> = {
  "/config": "Config",
  "/config/delivery-log": "Config · Delivery Log",
  "/pulse": "Config · Pulses",
  "/metrics": "Config · Metric Dictionary",
  "/targets": "Config · Targets",
  "/channels": "Config · Channels",
}

/** Breadcrumb text for the top bar, e.g. "Boards · Network Pulse". */
function useCrumb(): string {
  const [location] = useLocation()
  const { data } = useBoards()

  if (location.startsWith("/ask")) return "Ask Munim"
  if (location.startsWith("/boards/")) {
    const key = location.split("/")[2] ?? ""
    const b = data?.boards.find((x) => x.slug === key || x.id === key)
    return b ? `Boards · ${b.title}` : "Boards"
  }
  return CONFIG_CRUMBS[location] ?? ""
}

const SIDEBAR_COLLAPSED_KEY = "munim.sidebar.collapsed"

/** The left menu starts open; the user's last collapse choice wins (founder, 5-Oct). */
export function readSidebarCollapsed(): boolean {
  try {
    return window.localStorage.getItem(SIDEBAR_COLLAPSED_KEY) === "true"
  } catch {
    return false
  }
}

function writeSidebarCollapsed(value: boolean) {
  try {
    window.localStorage.setItem(SIDEBAR_COLLAPSED_KEY, String(value))
  } catch {
    /* private mode: the menu simply starts open next time */
  }
}

export function AppLayout({ children }: { children: ReactNode }) {
  const [drawerOpen, setDrawerOpen] = useState(false)
  // Desktop rail: open by default; a collapse (or re-open) is remembered.
  const [collapsed, setCollapsed] = useState(readSidebarCollapsed)
  useEffect(() => writeSidebarCollapsed(collapsed), [collapsed])
  const { theme, toggleTheme } = useTheme()
  const crumb = useCrumb()

  // The tour opens the drawer/rail itself for a sidebar-hosted step, by
  // calling exactly this handler — never a reimplementation of "how the
  // drawer opens." Same event-bus pattern as BoardBrowser's OPEN_EVENT.
  useEffect(() => {
    function onTourOpenSidebar() {
      setCollapsed(false)
      setDrawerOpen(true)
    }
    window.addEventListener(TOUR_OPEN_SIDEBAR_EVENT, onTourOpenSidebar)
    return () => window.removeEventListener(TOUR_OPEN_SIDEBAR_EVENT, onTourOpenSidebar)
  }, [])

  // Charts re-measure for the print width — see use-print-resize.ts.
  usePrintResize()

  return (
    <ActionsAskSheet>
    <div
      className="flex min-h-screen w-full"
      style={{ background: "var(--bg)", color: "var(--ink)" }}
      // Print (16-Sep-2026): index.css flattens this flex shell to block flow
      // for @media print. Nested flex containers fragment badly in Chromium —
      // the first printed board reserved every page and painted almost none.
      data-print-root
    >
      {drawerOpen && (
        <div
          className="fixed inset-0 z-40 bg-black/60 md:hidden touch-none"
          onClick={() => setDrawerOpen(false)}
          data-no-print
        />
      )}

      <Sidebar
        isOpen={drawerOpen}
        onClose={() => setDrawerOpen(false)}
        collapsed={collapsed}
        onToggleCollapse={() => setCollapsed(true)}
      />

      <div
        // The phone drawer is open: the board behind it does not scroll
        // (founder, 18-Nov-2026: swiping the drawer moved the board instead).
        // h-dvh, not h-screen (20-Nov-2026): on a phone 100vh is taller than
        // the visible area while the address bar shows, so the bottom of
        // every page sat under the browser chrome. overflow-x-clip: nothing
        // inside may widen the page — only a table scrolls sideways, inside
        // its own box (BOARD-DESIGN-GUIDELINES §9).
        className={`flex-1 flex flex-col min-w-0 h-screen h-dvh overflow-x-clip ${drawerOpen ? "overflow-y-hidden md:overflow-y-auto" : "overflow-y-auto"}`}
        style={{ ["--topbar-h" as string]: "54px" }}
        // Print (16-Sep-2026): this pane's h-screen + overflow-y-auto is what
        // lets the app scroll under a fixed top bar on screen — exactly what
        // clips a board to one viewport-height page when printed, since the
        // browser only paints what a scrollable box currently shows. index.css
        // un-sets height/overflow on this attribute for @media print so the
        // whole board flows onto as many print pages as it needs.
        data-print-scroll-pane
      >
        {/* ── Top bar ─────────────────────────────────────────────────── */}
        {/* Fixed height on purpose: the board dock offsets its sticky rail by
            --topbar-h so its composer isn't cut off below the fold (31-Aug).
            Keep the two in sync via the variable, never a copied number. */}
        {/* Visitor demo (a guest from /demo/enter): "Demo · sample data". Nothing for real users. */}
        <DemoGuestBanner />
        <header
          className="sticky top-0 z-30 h-[var(--topbar-h)] flex items-center gap-3.5 px-4 md:px-8 border-b backdrop-blur-md"
          style={{ background: "var(--topbar)", borderColor: "var(--rule)" }}
          data-no-print
        >
          {/* Hamburger: mobile always, desktop only when the rail is collapsed */}
          <button
            onClick={() => (collapsed ? setCollapsed(false) : setDrawerOpen(true))}
            aria-label="Show sidebar"
            title="Show sidebar"
            className={`items-center justify-center w-10 h-10 md:w-8 md:h-8 rounded-[10px] border shrink-0 ${
              collapsed ? "flex" : "flex md:hidden"
            }`}
            style={{ borderColor: "var(--rule2)", color: "var(--ink)" }}
          >
            <Menu className="w-5 h-5 md:w-4 md:h-4" strokeWidth={2.25} />
          </button>

          <span className="text-[12.5px] truncate" style={{ color: "var(--mut)" }}>
            {crumb}
          </span>

          {/* No search control here.
              Board search is context-specific, not global, so it lives with the
              BOARDS section in the sidebar (and ⌘K still opens it from
              anywhere). A second trigger in the top bar duplicated that one
              interaction on every page — including Ask, where the priority is
              the conversation, its history and the composer, not another
              unrelated search affordance. */}

          {/* Open / Collapsed used to sit here, beside the theme toggle, which
              made it read as an app-wide setting. It moved into the board's
              "⋯" menu, then was removed altogether (16-Sep-2026): each grouped
              tile's own ± toggles do the job next to what they drive. The
              theme toggle stays: that one really is app-wide. */}

          <button
            onClick={toggleTheme}
            aria-label="Toggle dark mode"
            title="Toggle dark mode"
            className="ml-auto flex items-center justify-center w-10 h-10 md:w-[33px] md:h-[33px] rounded-[10px] border shrink-0"
            style={{ borderColor: "var(--rule2)", color: "var(--mut)" }}
          >
            {theme === "light" ? (
              <Moon className="w-[15px] h-[15px]" />
            ) : (
              <Sun className="w-[15px] h-[15px]" />
            )}
          </button>
        </header>

        {/* min-h-0 bounds <main> to viewport-minus-header so screens with
            their own scroll panes (Ask: history rail + conversation) actually
            engage them instead of falling through to this column's scroller.
            Pages without inner scrollers still overflow main and scroll the
            column exactly as before — nothing clips. */}
        <main className="flex-1 flex flex-col min-w-0 min-h-0">{children}</main>
      </div>

      <BoardBrowser />
      <TourRoot />
    </div>
    </ActionsAskSheet>
  )
}
