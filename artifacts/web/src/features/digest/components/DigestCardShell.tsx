/**
 * The digest card's chrome — glyph, title, meta line, and the one colour rule:
 * the FIRST card of a pulse anchors it in red (--acc), every following card
 * stays in ink so sibling cards read as one ordered set.
 *
 * Extracted so the digest board and the pulse editor's "Pulse Digest View"
 * pane draw the SAME frame (single-source rule): a card seen at create time
 * must look like the card the digest will show, chrome included — otherwise
 * "approve what you see" is a lie by omission.
 *
 * Pulse Studio (2-Sep) adds the optional editing chrome the pulse page uses
 * and the digest page never passes: the header's Munim glyph (opens the dock
 * with this card in context), the PREVIEW / UPDATED badge, the preview /
 * applied / ghost border tones and the in-context ring.
 */
import type { ReactNode } from "react"
import { MunimGlyph } from "@/components/MunimGlyph"

export type DigestCardTone = "preview" | "applied" | "ghost"

const TONE_BORDER: Record<DigestCardTone, string> = {
  preview: "1px solid rgba(154,98,18,.5)",
  applied: "1px solid rgba(31,107,79,.4)",
  ghost: "2px dashed rgba(154,98,18,.5)",
}

export function DigestCardShell({
  first,
  title,
  meta,
  actions,
  children,
  onAsk,
  askLabel,
  tone,
  badge,
  ring,
  id,
}: {
  /** First card of its pulse — paints the header red; the rest ink. */
  first: boolean
  title: string
  /** "by 16:00 · worst-first · 2 of 2" — whatever parts exist, pre-joined. */
  meta?: string | null
  /** Header-right slot: the digest board's card menu. */
  actions?: ReactNode
  children: ReactNode
  /** Pulse Studio: the 26px header glyph — opens the dock with this card in context. */
  onAsk?: () => void
  askLabel?: string
  /** Pulse Studio: border tone while a proposal previews / after it applied / ghost card. */
  tone?: DigestCardTone | null
  /** Pulse Studio: header badge text ("Preview · not in the digest", "Updated · v3"). */
  badge?: { text: ReactNode; tone: "preview" | "applied" } | null
  /** Pulse Studio: 2px accent ring when this card is the dock's context. */
  ring?: boolean
  id?: string
}) {
  return (
    <div
      id={id}
      data-testid="digest-card-shell"
      data-tone={tone ?? undefined}
      className="rounded-xl overflow-hidden flex flex-col"
      style={{
        background: tone === "ghost" ? "rgba(154,98,18,.04)" : "var(--surface)",
        border: tone ? TONE_BORDER[tone] : "1px solid var(--rule)",
        boxShadow: ring ? "0 0 0 2px rgba(179,39,27,.35)" : undefined,
        transition: "box-shadow .2s ease, border-color .2s ease",
      }}
    >
      {/* flex-wrap + a title floor: a long badge ("PREVIEW · NOT IN THE
          DIGEST") wraps under the title in a narrow pane instead of
          squeezing the title into a one-word column (live test, 2-Sep). */}
      <div
        className="flex flex-wrap items-start gap-x-3 gap-y-2 px-4 py-3 relative"
        style={{ background: first ? "var(--acc)" : "var(--ink)" }}
      >
        <span
          className="rounded-md flex items-center justify-center shrink-0"
          style={{ width: 30, height: 30, background: "rgba(255,255,255,.16)" }}
        >
          <MunimGlyph size={17} />
        </span>

        <div className="min-w-[160px] flex-1">
          <div className="text-[14.5px] font-semibold leading-tight" style={{ color: "#fff" }}>
            {title}
          </div>
          {meta && (
            <div className="num text-[11.5px] mt-[3px]" style={{ color: "rgba(255,255,255,.72)" }}>
              {meta}
            </div>
          )}
        </div>

        {badge && (
          <span
            data-testid="digest-card-badge"
            className="self-center shrink-0 rounded-full px-2 py-[3px] text-[10px] font-semibold uppercase"
            style={{
              letterSpacing: ".06em",
              background: badge.tone === "preview" ? "#f2d9a4" : "rgba(0,0,0,.22)",
              color: badge.tone === "preview" ? "#3a2c07" : "#eafff4",
            }}
          >
            {badge.text}
          </span>
        )}

        {onAsk && (
          <button
            onClick={onAsk}
            aria-label={askLabel ?? `Refine the digest card ${title} with Munim`}
            title="Refine this card with Munim"
            data-testid="digest-card-ask"
            className="self-center shrink-0 flex items-center justify-center rounded-full border"
            style={{
              width: 26,
              height: 26,
              borderColor: "rgba(255,255,255,.35)",
              background: "rgba(255,255,255,.1)",
              color: "#fff",
            }}
            onMouseEnter={(e) => (e.currentTarget.style.background = "rgba(255,255,255,.25)")}
            onMouseLeave={(e) => (e.currentTarget.style.background = "rgba(255,255,255,.1)")}
          >
            <MunimGlyph size={13} />
          </button>
        )}

        {actions}
      </div>

      {/* Wide cards (the snapshot table runs to twelve columns) scroll inside
          their own card rather than pushing the page sideways. */}
      <div className="p-4 overflow-x-auto">{children}</div>
    </div>
  )
}
