/**
 * Underscore-prefixed row keys are presentation decorations attached by the
 * server (api-server answer-decorations.ts) — e.g. "_image", a SKU's catalogue
 * thumbnail. They are never data: no surface may render them as columns,
 * chart them, sum them, or export them. This module is the one place that
 * knows the convention.
 */

export function isDecorationKey(key: string): boolean {
  return key.startsWith("_")
}

/** The renderable data columns of a row set — decoration keys removed. */
export function dataColumns(columns: string[]): string[] {
  return columns.filter((c) => !isDecorationKey(c))
}

/** The row's image decoration, when it carries a usable one. https only —
 *  the URL comes from our own dimension tables, but a plain-text field must
 *  still never become a mixed-content or javascript: fetch. */
export function rowImage(row: Record<string, unknown>): string | null {
  const v = row["_image"]
  return typeof v === "string" && /^https:\/\//i.test(v) ? v : null
}

/** Whether any row in a table carries an image decoration. */
export function hasImages(rows: Record<string, unknown>[]): boolean {
  return rows.some((row) => rowImage(row) !== null)
}
