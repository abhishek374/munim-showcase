/**
 * Answer decorations — presentation attributes that ride from the data
 * service's dimension tables onto answer tables, without ever passing through
 * the model.
 *
 * The data service attaches underscore-prefixed fields to grouped metric rows
 * (its _DIM_DECORATIONS registry — today "_image" from dim_sku.image_path;
 * the mechanism is attribute-agnostic). The answer model, however, authors
 * tableData itself and never transcribes them — and MUST not, since a mangled
 * URL is worse than none. So after the review gates, finalizeStep re-attaches
 * them here deterministically: index every executed series row's decorations
 * by that row's own dimension values, then match answer-table rows back by
 * cell value. A row that matches nothing is left alone; when any row in a
 * table matches, every row gains the key (empty string on a miss) so the
 * table's key set stays uniform — the answer validator's format contract and
 * the tile renderer both reject ragged rows.
 *
 * Underscore keys are the whole contract: anything downstream (chart
 * derivation, CSV export, column headers) must skip keys starting with "_".
 */
import type { MetricResult } from "./metric-tool.js";
import type { AskResult } from "./ask-service.js";

type Row = Record<string, string | number>;

/** value-of-a-dimension → its decoration fields, from the executed series. */
export function decorationIndex(gathered: MetricResult[]): Map<string, Record<string, string>> {
  const idx = new Map<string, Record<string, string>>();
  for (const r of gathered) {
    if (r.status !== "ok" || !r.series?.length) continue;
    for (const row of r.series) {
      const deco: Record<string, string> = {};
      for (const [k, v] of Object.entries(row)) {
        if (k.startsWith("_") && typeof v === "string" && v) deco[k] = v;
      }
      if (!Object.keys(deco).length) continue;
      for (const [k, v] of Object.entries(row)) {
        if (k.startsWith("_") || typeof v !== "string" || !v) continue;
        const key = v.trim().toLowerCase();
        // First writer wins — two entities sharing a printable value is
        // ambiguous, and a stale decoration is worse than a missing one.
        if (key && !idx.has(key)) idx.set(key, deco);
      }
    }
  }
  return idx;
}

/** Merge decorations into rows by cell-value match. Mutates rows in place. */
export function decorateRows(rows: Row[], idx: Map<string, Record<string, string>>): boolean {
  const decoKeys = new Set<string>();
  let matched = false;
  for (const row of rows) {
    for (const v of Object.values(row)) {
      if (typeof v !== "string") continue;
      const deco = idx.get(v.trim().toLowerCase());
      if (!deco) continue;
      for (const [k, dv] of Object.entries(deco)) {
        row[k] = dv;
        decoKeys.add(k);
      }
      matched = true;
      break; // one entity per row — first matching cell decides
    }
  }
  if (matched) {
    // Uniform key set across the table (see module doc).
    for (const row of rows) {
      for (const k of decoKeys) if (!(k in row)) row[k] = "";
    }
  }
  return matched;
}

/**
 * Did the user actually ask for visual decorations? Deterministic, in code —
 * the same posture as every other gate. Decorations are ON REQUEST, not
 * mandatory (Abhishek, 31-Aug): "top sellers" stays a clean table; "top
 * sellers with images" gets thumbnails. A tile created from an
 * images-mentioning ask keeps them on refresh, because refresh re-runs the
 * tile's own sourceQuestion through this same gate.
 */
export function decorationsRequested(question: string): boolean {
  return /\b(image|images|img|photo|photos|picture|pictures|thumbnail|thumbnails|visual)\b/i.test(question);
}

/**
 * Decorate every table the answer carries: flat tableData and table report
 * blocks. Chart data stays undecorated — a chart has nowhere to put an image.
 * No-op unless the question asked for decorations (see decorationsRequested).
 */
export function decorateAnswerTables(result: AskResult, gathered: MetricResult[], question: string): void {
  if (!decorationsRequested(question)) return;
  const idx = decorationIndex(gathered);
  if (!idx.size) return;
  if (result.tableData?.length) decorateRows(result.tableData, idx);
  for (const b of result.blocks ?? []) {
    if (b.kind === "table" && b.rows.length) decorateRows(b.rows, idx);
  }
}
