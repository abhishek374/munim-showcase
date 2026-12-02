/**
 * The pulse card shape standard, enforced in code at the card boundary
 * (Abhishek, 3-Sep): a pulse card is exactly what was asked — ONE visual.
 * Default a table; a single number is one tile; a chart ONLY when the
 * question asked for one. The model is told the same (answer prompt rule
 * 15, design review) — this is the deterministic belt-and-braces, applied
 * when a pulse card renders, never to the chat answer it came from.
 *
 * What it does to an answer:
 *  - chart not asked for → chart blocks dropped; a top-level "chart" answer
 *    renders as its table (chartData stays, so "View as chart" still works);
 *  - a table present → stat bands (top-level `stats`, "stats" blocks) dropped,
 *    a second table dropped; the FIRST table is the card;
 *  - nothing else touched (notes, waterfall evidence, the prose).
 */
import type { AskAnswer, AskReportBlock } from "@/features/ask/api"
// CHART_ASK_RE / chartAskedFor moved to @workspace/board-grammar (P1 of the
// agent write-tools spec, .agents/specs/agent-write-tools.md §4) so the
// api-server's card-rules.ts and this render-time gate share ONE pattern —
// imported (for use below) and re-exported here so no import site on the
// web had to change.
import { CHART_ASK_RE, chartAskedFor } from "@workspace/board-grammar"
export { CHART_ASK_RE, chartAskedFor }

function isBlock(b: unknown): b is AskReportBlock {
  return b !== null && typeof b === "object" && typeof (b as { kind?: unknown }).kind === "string"
}

export function shapeForPulseCard(a: AskAnswer, question: string | null | undefined): AskAnswer {
  const wantsChart = chartAskedFor(question)
  const blocks = Array.isArray(a.blocks) ? a.blocks.filter(isBlock) : null
  const hasTopTable = Array.isArray(a.tableData) && a.tableData.length > 0
  const hasBlockTable = !!blocks?.some((b) => b.kind === "table")
  const hasTable = hasTopTable || hasBlockTable

  const out: AskAnswer = { ...a }

  if (blocks) {
    let firstTableKept = false
    out.blocks = blocks.filter((b) => {
      if (b.kind === "chart") return wantsChart
      if (b.kind === "stats") return !hasTable
      if (b.kind === "table") {
        if (hasTopTable || firstTableKept) return false
        firstTableKept = true
        return true
      }
      return true
    })
  }

  if (!wantsChart && a.answerType === "chart") {
    out.answerType = hasTable ? "table" : "prose"
    out.chartType = undefined
  }

  if (hasTable && Array.isArray(a.stats) && a.stats.length > 0) out.stats = undefined

  return out
}
