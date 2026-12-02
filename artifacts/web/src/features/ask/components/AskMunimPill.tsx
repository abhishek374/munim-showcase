/**
 * The Studio launcher pill — the dock's closed state, bottom-right of any
 * page that hosts an Ask Munim dock (boards, pulses). One component so the
 * two hosts cannot drift (design ruling: "same pill as Board.tsx").
 */
import { MunimGlyph } from "@/components/MunimGlyph"

export function AskMunimPill({ onClick, ariaLabel }: { onClick: () => void; ariaLabel: string }) {
  return (
    <button
      onClick={onClick}
      aria-label={ariaLabel}
      data-testid="ask-munim-pill"
      data-no-print
      // Phone (20-Nov-2026): a 44px round glyph, not a 150px pill — the pill
      // sat over table rows, totals and text on every screen. md+: unchanged.
      className="fixed bottom-4 right-4 md:bottom-5 md:right-5 z-40 flex items-center justify-center gap-2 rounded-full border w-11 h-11 md:w-auto md:h-auto md:px-4 md:py-2.5 text-[13px] font-medium shadow-lg"
      style={{ background: "var(--surface)", borderColor: "var(--rule2)", color: "var(--ink)" }}
    >
      <MunimGlyph size={16} />
      <span className="max-md:sr-only">Ask Munim</span>
    </button>
  )
}
