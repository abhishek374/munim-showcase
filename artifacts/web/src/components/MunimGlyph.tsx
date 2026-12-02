import { cn } from "@/lib/utils"

interface MunimGlyphProps {
  /** Square size in px. Default 19 — the sidebar Ask-card size. */
  size?: number
  className?: string
  title?: string
}

/**
 * The Munim agent glyph — a coin above a pot of wealth (Kuber-inspired).
 *
 * Single-colour and drawn in `currentColor` so it inherits from whatever it
 * sits in. This appears everywhere Munim "speaks": the sidebar Ask entry, ask
 * icons on boards/tiles/pulses, Munim's Read, the pulse composer and the
 * WhatsApp preview avatar. One glyph, used consistently.
 *
 * Replaces the previous sunrise mark, which the design handoff rules out
 * explicitly ("no sunrise or flower icons anywhere").
 */
export function MunimGlyph({ size = 19, className, title }: MunimGlyphProps) {
  return (
    <svg
      viewBox="0 0 64 64"
      width={size}
      height={size}
      className={cn("shrink-0", className)}
      role={title ? "img" : "presentation"}
      aria-label={title}
      aria-hidden={title ? undefined : true}
      style={{ display: "block" }}
    >
      {/* Coin */}
      <circle cx="32" cy="15.5" r="6" fill="none" stroke="currentColor" strokeWidth="3.4" />
      {/* Pot rim */}
      <path d="M18 27.5h28" stroke="currentColor" strokeWidth="4" strokeLinecap="round" />
      {/* Pot body */}
      <path
        d="M21 33.5h22l-3 17.5a4 4 0 0 1-3.9 3h-8.2a4 4 0 0 1-3.9-3z"
        fill="currentColor"
      />
    </svg>
  )
}
