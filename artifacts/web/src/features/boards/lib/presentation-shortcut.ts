/**
 * Decision 3 (Abhishek, 15-Sep; .agents/specs/agent-write-tools.md §9): an
 * EXACT presentation toggle the tile already supports — table / chart / kpi,
 * and "make it a bar chart" / "line chart" — is handled by the dock before
 * Ask, through the tile's own PATCH (the write its view toggle makes), and
 * logged server-side. The agent's propose_card then only sees edits that
 * need judgement.
 *
 * Tight on purpose: the WHOLE message must be the toggle — a verb, "it" /
 * "this", a preposition and an article at most. "Make it a bar chart of
 * weekly sales" or "show sales as a chart" do not match and go to Ask.
 *
 * ask-chart-types (15-Sep-2026): the phrase set grew to name the other three
 * shapes — "stacked bar", "horizontal bar", "area chart" — alongside the
 * original bar/line.
 */
import type { ChartKind } from "@/features/ask/api"

export interface PresentationShortcut {
  vizType: "table" | "chart" | "kpi"
  chartType?: ChartKind
  /** The normalized message, for the server log. */
  phrase: string
}

const VIEWS: Record<string, Omit<PresentationShortcut, "phrase">> = {
  table: { vizType: "table" },
  chart: { vizType: "chart" },
  graph: { vizType: "chart" },
  "bar chart": { vizType: "chart", chartType: "bar" },
  "bar graph": { vizType: "chart", chartType: "bar" },
  "line chart": { vizType: "chart", chartType: "line" },
  "line graph": { vizType: "chart", chartType: "line" },
  "stacked bar": { vizType: "chart", chartType: "stacked_bar" },
  "stacked bar chart": { vizType: "chart", chartType: "stacked_bar" },
  "horizontal bar": { vizType: "chart", chartType: "hbar" },
  "horizontal bar chart": { vizType: "chart", chartType: "hbar" },
  "area chart": { vizType: "chart", chartType: "stacked_area" },
  "stacked area": { vizType: "chart", chartType: "stacked_area" },
  kpi: { vizType: "kpi" },
}

const SHORTCUT_RE =
  /^(?:(?:please )?(?:make|turn|switch|change|show|display|view) (?:(?:it|this|this tile|the tile) )?(?:(?:into|to|as) )?|as )?(?:an? )?(table|chart|graph|bar chart|bar graph|line chart|line graph|stacked bar chart|stacked bar|horizontal bar chart|horizontal bar|area chart|stacked area|kpi)(?: (?:view|instead))?(?:,? please)?[.!]?$/i

export function presentationShortcut(message: string): PresentationShortcut | null {
  const phrase = message.trim().replace(/\s+/g, " ")
  const m = SHORTCUT_RE.exec(phrase)
  if (!m) return null
  const view = VIEWS[m[1]!.toLowerCase()]
  return view ? { ...view, phrase: phrase.slice(0, 40) } : null
}

const CHART_TYPE_LABEL: Record<ChartKind, string> = {
  line: "line chart",
  bar: "bar chart",
  hbar: "horizontal bar chart",
  stacked_bar: "stacked bar chart",
  stacked_area: "area chart",
}

/** The dock's reply after a shortcut applied — says it went straight to the tile, and how to undo. */
export function shortcutReply(s: PresentationShortcut, tileLabel: string): string {
  const label = s.chartType ? CHART_TYPE_LABEL[s.chartType] : null
  const view = label ? `a${/^[aeiou]/i.test(label) ? "n" : ""} ${label}` : s.vizType === "kpi" ? "the KPI view" : s.vizType === "chart" ? "a chart" : "a table"
  return `Switched “${tileLabel}” to ${view} — the tile's own view toggle, applied directly (no Ask needed). Say “undo that” to go back.`
}
