/**
 * Pulse Studio frame — the pulse page's `DockFrame` (Board.tsx): config on
 * the left, the digest preview in the middle, Ask Munim docked on the right
 * as a rail the page REFLOWS beside, never an overlay (design ruling; small
 * screens keep the dock's own fixed overlay).
 *
 * Closed: today's two-column grid under the 1100px cap plus the launcher
 * pill. Open: the cap drops and the grid becomes a flex row — config 330px ·
 * collapse chevron · preview flex-1 · dock. Config collapses to a 54px rail
 * when the preview needs room; it is never hidden outright.
 */
import type { ReactNode } from "react"
import { ChevronLeft, ChevronRight } from "lucide-react"
import { AskMunimPill } from "@/features/ask/components/AskMunimPill"
import type { PulseStudio } from "../studio"

export function PulseStudioFrame({
  studio,
  pulseLabel,
  cardCount,
  waCurrent,
  config,
  preview,
  dock,
}: {
  studio: PulseStudio
  pulseLabel: string
  cardCount: number
  /** Green WA square on the rail — the phone layout is what WhatsApp sends. */
  waCurrent: boolean
  config: ReactNode
  preview: ReactNode
  dock: ReactNode
}) {
  if (!studio.dockOpen) {
    return (
      <>
        <div
          className="grid grid-cols-1 lg:grid-cols-2 gap-8 px-6 md:px-8 py-7 pb-16 max-w-[1100px] mx-auto w-full animate-rise"
          data-testid="pulse-studio-closed"
        >
          {config}
          {preview}
        </div>
        <AskMunimPill onClick={() => studio.open({ kind: "pulse" })} ariaLabel={`Ask Munim about ${pulseLabel}`} />
      </>
    )
  }

  const collapsed = studio.configCollapsed
  return (
    <div className="flex items-start w-full" data-testid="pulse-studio-open">
      <div
        className="flex-1 min-w-0 flex flex-col lg:flex-row items-start gap-4"
        style={{ padding: "22px 20px 60px 26px", transition: "padding .28s ease" }}
      >
        {collapsed && (
          <aside
            data-testid="pulse-config-rail"
            className="hidden lg:flex flex-col items-center gap-3 shrink-0 rounded-[12px] border py-2"
            style={{ width: 54, borderColor: "var(--rule)", background: "var(--surface)" }}
          >
            <button
              onClick={studio.toggleCollapsed}
              aria-label="Show config"
              title="Show config"
              className="flex items-center justify-center rounded-[8px]"
              style={{ width: 30, height: 30, color: "var(--mut)" }}
              onMouseEnter={(e) => (e.currentTarget.style.background = "var(--hov)")}
              onMouseLeave={(e) => (e.currentTarget.style.background = "")}
            >
              <ChevronRight className="w-4 h-4" />
            </button>
            <span
              className="text-[10.5px] font-semibold whitespace-nowrap"
              style={{ writingMode: "vertical-rl", color: "var(--mut2)" }}
            >
              Config · {cardCount} card{cardCount === 1 ? "" : "s"}
            </span>
            <span
              className="text-[10px] font-semibold rounded-full px-1.5 py-0.5"
              style={{ color: "var(--acc)", background: "color-mix(in srgb, var(--acc) 9%, transparent)" }}
            >
              Pulse
            </span>
            <span
              data-testid="rail-wa-square"
              data-current={waCurrent ? "1" : "0"}
              title={waCurrent ? "WhatsApp sends the phone layout" : "WhatsApp sends the digest view"}
              className="text-[8px] font-semibold rounded-[5px] px-[5px] py-[3px]"
              style={{ color: "#fff", background: waCurrent ? "#128c5e" : "var(--mut2)" }}
            >
              WA
            </span>
          </aside>
        )}
        <div
          className={`${collapsed ? "lg:hidden" : ""} w-full lg:w-[330px] shrink-0`}
          style={{ transition: "width .28s ease" }}
          data-testid="pulse-config-column"
        >
          {config}
        </div>
        <button
          onClick={studio.toggleCollapsed}
          aria-label={collapsed ? "Show config" : "Collapse config"}
          title={
            studio.autoCollapsed
              ? "Config collapsed for space"
              : collapsed
                ? "Show config"
                : "Collapse config — make the preview bigger"
          }
          data-testid="pulse-config-chevron"
          className="hidden lg:flex items-center justify-center shrink-0 rounded-[8px] border self-start mt-1"
          style={{ width: 22, height: 44, borderColor: "var(--rule2)", background: "var(--surface)", color: "var(--mut)" }}
        >
          {collapsed ? <ChevronRight className="w-3.5 h-3.5" /> : <ChevronLeft className="w-3.5 h-3.5" />}
        </button>
        <div className="flex-1 min-w-0 w-full">{preview}</div>
      </div>
      {dock}
    </div>
  )
}
