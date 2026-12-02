/**
 * StatBand — the ONE generic renderer for the `stat_band` component.
 *
 * A board's headline KPIs: 3–4 big numbers, each carrying its own baseline
 * comparison, shown as a bare strip above the tiles (frame: "strip" — no
 * TileCard shell, no Ask/pulse icons). Every card is the same shape: a muted
 * label, the 29px value, a comparison line, and an optional foot. The bespoke
 * inventory + product stat bands were the identical `stat()` helper inlined
 * twice; this is that helper, once.
 *
 * The number/colour grammar stays with the caller (each KPI's tone comes from
 * its own baseline — a target, a band, a last-70 average — never fabricated;
 * see the registry's baseline rule), so the renderer just lays the cards out.
 */
import type { ReactNode } from "react"

export interface StatCard {
  /** Muted label above the value. */
  label: ReactNode
  /** The 29px headline number, pre-formatted to the ₹/digit-budget grammar. */
  value: ReactNode
  /** The comparison line (a delta vs expected, a target read…). */
  change: ReactNode
  /** Colour of the comparison line (a verdict past its baseline, else muted). */
  changeTone: string
  /** Optional foot — the baseline in words, or a supporting split. */
  foot?: ReactNode
  /** Colour of the value itself when it is a verdict past its threshold. */
  valueTone?: string
}

export function StatBand({ cards }: { cards: StatCard[] }) {
  return (
    <div className="grid gap-2.5" style={{ gridTemplateColumns: "repeat(auto-fit, minmax(min(166px, calc(50% - 5px)), 1fr))" }} data-print-keep>
      {cards.map((c, i) => (
        <div
          key={i}
          className="rounded-[12px] border px-3.5 py-2.5"
          style={{ background: "var(--surface)", borderColor: "var(--rule)", boxShadow: "var(--shadow-sm)" }}
        >
          <div className="text-[11px] leading-tight" style={{ color: "var(--mut2)" }}>{c.label}</div>
          <div className="num font-semibold mt-1" style={{ fontSize: 29, letterSpacing: "-0.02em", lineHeight: 1.05, color: c.valueTone }}>
            {c.value}
          </div>
          <div className="text-[12px] mt-0.5" style={{ color: c.changeTone }}>{c.change}</div>
          {c.foot && <div className="text-[10.5px] mt-0.5 leading-tight" style={{ color: "var(--mut2)" }}>{c.foot}</div>}
        </div>
      ))}
    </div>
  )
}
