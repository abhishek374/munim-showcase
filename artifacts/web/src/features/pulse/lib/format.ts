// Format yesterday's date as "Sat, 8 Aug" — the morning brief reports yesterday's data
export function formatBriefingDate(): string {
  const d = new Date()
  d.setDate(d.getDate() - 1)
  return d.toLocaleDateString("en-IN", { weekday: "short", day: "numeric", month: "short" })
}

// pct may be null when the Data Service has no 4-week same-weekday baseline
// for the store/date (date gap). Render a neutral "no baseline" state instead
// of pretending the trend is flat.
export function trendArrow(pct: number | null | undefined) {
  if (pct == null) return "–"
  return pct >= 0 ? "▲" : "▼"
}

export function trendColor(pct: number | null | undefined) {
  if (pct == null) return "#8696A0" // WhatsApp muted grey
  return pct >= 0 ? "#25D366" : "#FF6B6B"
}

export function absPct(pct: number | null | undefined) {
  if (pct == null) return "–"
  return Math.abs(pct).toFixed(1)
}

/** Full trend fragment, e.g. "▲ 2.3% vs usual Saturday" or "no baseline yet". */
export function trendText(pct: number | null | undefined, weekday: string): string {
  if (pct == null) return `no ${weekday} baseline yet`
  return `${trendArrow(pct)} ${absPct(pct)}% vs usual ${weekday}`
}
