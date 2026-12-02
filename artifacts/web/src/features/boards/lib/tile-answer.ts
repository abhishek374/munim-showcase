/** A saved Ask answer must have one authoritative board presentation. */
export type BoardTileVizType = "table" | "chart" | "kpi"

export interface BoardTileAnswerData {
  answerType?: string
  /** One entry per chartSeries name (2+ series); values[0] === value. */
  chartData?: { label: string; value: number; values?: number[] | null }[]
  /** Series names when chartData carries 2+ series — see AskAnswer.chartSeries.
   *  Not read by this module (viz selection only cares about chartData/
   *  tableData presence) but declared so callers can spread an AskAnswer
   *  through without TypeScript dropping the field. */
  chartSeries?: string[] | null
  tableData?: Record<string, unknown>[]
}

function hasChartData(answer: BoardTileAnswerData): boolean {
  return Array.isArray(answer.chartData) && answer.chartData.length > 0
}

function hasTableData(answer: BoardTileAnswerData): boolean {
  return Array.isArray(answer.tableData) && answer.tableData.length > 0
}

/**
 * Select one durable board view. The Ask response's declared answer type wins
 * when it has matching data; older responses fall back to their available data.
 */
export function resolveBoardTileViz(answer: BoardTileAnswerData): BoardTileVizType {
  if (answer.answerType === "chart" && hasChartData(answer)) return "chart"
  if (answer.answerType === "table" && hasTableData(answer)) return "table"
  if (hasChartData(answer) && !hasTableData(answer)) return "chart"
  if (hasTableData(answer)) return "table"
  if (hasChartData(answer)) return "chart"
  return "kpi"
}

/** Keep only the data set needed by the selected presentation. */
export function normalizeBoardTileAnswer<T extends BoardTileAnswerData>(
  answer: T,
  vizType: BoardTileVizType,
): T {
  if (vizType === "chart") {
    return { ...answer, answerType: "chart", chartData: answer.chartData ?? [], tableData: [] }
  }
  if (vizType === "table") {
    return { ...answer, answerType: "table", chartData: [], tableData: answer.tableData ?? [] }
  }
  return { ...answer, chartData: [], tableData: [] }
}

/** The same data requirement enforced by the board update API. */
export function canRenderBoardTile(answer: unknown, vizType: BoardTileVizType): boolean {
  if (!answer || typeof answer !== "object") return false
  const data = answer as BoardTileAnswerData
  if (vizType === "chart") return hasChartData(data)
  if (vizType === "table") return hasTableData(data)
  return true
}