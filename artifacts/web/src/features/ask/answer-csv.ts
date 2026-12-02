/**
 * CSV export of an answer's full dataset.
 *
 * The card shows at most 20 table rows; the answer itself often carries far
 * more. This serialises everything the answer actually holds — following the
 * same precedence the visuals use (report blocks win, else the flat
 * chart/table) — so "download the data" means the data, not the preview.
 *
 * Values are written raw (no ₹, no en-IN grouping, no Cr/L/K): a CSV is for
 * Excel/Sheets to compute over, and formatted strings break that. The house
 * number rule is a display rule; it stops at the card.
 */
import type { AskAnswer, AskChartPoint, AskReportBlock } from "./api"
import { dataColumns } from "./table-decorations"

interface CsvSection {
  title?: string
  columns: string[]
  rows: Record<string, unknown>[]
}

/** RFC-4180 escaping: quote when the value contains a comma, quote, or newline. */
function csvCell(value: unknown): string {
  if (value == null) return ""
  let text: string
  if (typeof value === "number") text = Number.isFinite(value) ? String(value) : ""
  else if (typeof value === "boolean") text = value ? "true" : "false"
  else if (typeof value === "string") text = value
  else {
    try {
      text = JSON.stringify(value)
    } catch {
      text = String(value)
    }
  }
  return /[",\r\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text
}

/** Union of keys across rows, in first-seen order — same rule DataTable renders by. */
function columnsOf(rows: Record<string, unknown>[]): string[] {
  const seen = new Set<string>()
  for (const row of rows) for (const key of Object.keys(row)) seen.add(key)
  // Decoration keys ("_image", …) are presentation, not data — an export
  // must match the table the user read, not leak internal fields.
  return dataColumns(Array.from(seen))
}

function tableSection(title: string | undefined, rows: Record<string, unknown>[]): CsvSection | null {
  const clean = rows.filter(
    (row): row is Record<string, unknown> => row !== null && typeof row === "object" && !Array.isArray(row),
  )
  if (!clean.length) return null
  return { title, columns: columnsOf(clean), rows: clean }
}

/**
 * A chart's points as a CSV section. One "label,value" column pair when the
 * chart is (or degrades to) a single series — exactly the old shape, so an
 * old card's export doesn't change. 2+ series (`seriesNames`, first = the
 * primary measure) get one column per series, named after it, so "download
 * the data" on a two-line comparison chart hands back both lines.
 */
function pointsSection(
  title: string | undefined,
  data: AskChartPoint[] | undefined,
  seriesNames?: string[] | null,
): CsvSection | null {
  const rows = (data ?? []).filter(
    (p) => p != null && typeof p.label === "string" && typeof p.value === "number" && Number.isFinite(p.value),
  )
  if (!rows.length) return null
  const names = seriesNames && seriesNames.length > 1 ? seriesNames : null
  if (!names) {
    return { title, columns: ["label", "value"], rows: rows.map((p) => ({ label: p.label, value: p.value })) }
  }
  return {
    title,
    columns: ["label", ...names],
    rows: rows.map((p) => {
      const row: Record<string, unknown> = { label: p.label }
      names.forEach((name, i) => {
        row[name] = i === 0 ? (p.values?.[0] ?? p.value) : (p.values?.[i] ?? "")
      })
      return row
    }),
  }
}

function blockSections(blocks: AskReportBlock[]): CsvSection[] {
  const sections: CsvSection[] = []
  for (const block of blocks) {
    if (block == null || typeof block !== "object") continue
    if (block.kind === "table") {
      const s = tableSection(block.title, block.rows ?? [])
      if (s) sections.push(s)
    } else if (block.kind === "chart") {
      const s = pointsSection(block.title, block.data)
      if (s) sections.push(s)
    } else if (block.kind === "waterfall") {
      const steps = (block.steps ?? []).filter((st) => st && typeof st.label === "string")
      if (steps.length) {
        sections.push({
          title: block.title,
          columns: ["label", "value", "kind"],
          rows: steps.map((st) => ({ label: st.label, value: st.value, kind: st.kind })),
        })
      }
    }
  }
  return sections
}

function slugOf(text: string): string {
  return text
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 48)
}

/**
 * One table's rows as a complete CSV document (BOM + header + every row).
 * Used by the inline "Download all rows" CTA next to a rendered table; the
 * card-menu export of the whole answer goes through answerCsv below.
 */
export function tableCsv(rows: Record<string, unknown>[]): string | null {
  const section = tableSection(undefined, rows)
  if (!section) return null
  const lines = [section.columns.map(csvCell).join(",")]
  for (const row of section.rows) lines.push(section.columns.map((c) => csvCell(row[c])).join(","))
  return "﻿" + lines.join("\r\n") + "\r\n"
}

/**
 * Every dataset the answer carries, or null when there is nothing tabular to
 * export (a prose-only answer). One dataset → a plain CSV. Several → titled
 * sections separated by a blank line, which Excel and Sheets both open as one
 * readable sheet.
 */
export function answerCsv(
  answer: AskAnswer,
  question?: string,
): { filename: string; content: string } | null {
  const blocks = Array.isArray(answer.blocks)
    ? answer.blocks.filter((b): b is AskReportBlock => b !== null && typeof b === "object" && "kind" in b)
    : []

  let sections: CsvSection[]
  if (blocks.length) {
    sections = blockSections(blocks)
  } else {
    sections = []
    const table = tableSection(undefined, (answer.tableData as Record<string, unknown>[]) ?? [])
    if (table) sections.push(table)
    else {
      const chart = pointsSection(undefined, answer.chartData ?? undefined, answer.chartSeries)
      if (chart) sections.push(chart)
    }
  }
  if (!sections.length) return null

  const lines: string[] = []
  for (const section of sections) {
    if (sections.length > 1 && section.title) lines.push(csvCell(section.title))
    lines.push(section.columns.map(csvCell).join(","))
    for (const row of section.rows) lines.push(section.columns.map((c) => csvCell(row[c])).join(","))
    lines.push("")
  }
  while (lines.length && lines[lines.length - 1] === "") lines.pop()

  const name = answer.matchedReportName ?? question ?? ""
  const slug = slugOf(name)
  return {
    filename: slug ? `munim-${slug}.csv` : "munim-data.csv",
    // BOM so Excel reads UTF-8 (₹ in store names survives); CRLF per RFC 4180.
    content: "﻿" + lines.join("\r\n") + "\r\n",
  }
}
