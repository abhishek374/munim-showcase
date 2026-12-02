/**
 * Number formatting for server-rendered action copy.
 *
 * A byte-for-byte mirror of the client's `inr()` / `num()` / `pct()` in
 * web/features/boards/components/BoardChrome.tsx — the rendering
 * guidelines (docs/ACTIONS-RENDERING-GUIDELINES.md §2) require that every
 * number in an item goes through those three, and a ledger-rendered `why`
 * sits in the same panel as provider-rendered copy. Keep the two in sync;
 * if BoardChrome's thresholds change, change these.
 */
import { percentPoints, type MetricDef } from "../ask/semantic-layer/schema.js";

type NumericValue = number | null | undefined;

function finiteNumber(n: NumericValue): number | null {
  return typeof n === "number" && Number.isFinite(n) ? n : null;
}

export function inr(n: NumericValue): string {
  const value = finiteNumber(n);
  if (value == null) return "—";
  // Tiers promote BEFORE rounding (PULSE-GUIDELINES "Numbers"): a value that
  // would print as ₹100.0L is ₹1.00Cr, ₹1000.0k is ₹1.0L, ₹1000 is ₹1.0k.
  // A negative reads "−₹71.0k" — a real minus (U+2212) before the symbol,
  // never "₹-71.0k" — and a value that rounds to ₹0 carries no sign.
  const abs = Math.abs(value);
  const body =
    abs >= 99_95_000
      ? `₹${(abs / 1_00_00_000).toFixed(2)}Cr`
      : abs >= 99_950
        ? `₹${(abs / 1_00_000).toFixed(1)}L`
        : abs >= 999.5
          ? `₹${(abs / 1_000).toFixed(1)}k`
          : `₹${Math.round(abs)}`;
  return value < 0 && body !== "₹0" ? `−${body}` : body;
}

export function num(n: NumericValue): string {
  const value = finiteNumber(n);
  return value == null ? "—" : value.toLocaleString("en-IN");
}

export function pct(n: NumericValue, digits = 1): string {
  const value = finiteNumber(n);
  if (value == null) return "—";
  // A real minus sign (U+2212), not a hyphen — PULSE-GUIDELINES "Numbers".
  // table-sort's parser already reads "−" back as negative.
  const sign = value > 0 ? "+" : value < 0 ? "\u2212" : "";
  return `${sign}${Math.abs(value).toFixed(digits)}%`;
}

/** "a, b and c" — the Oxford-free house list. */
export const list = (xs: string[]): string =>
  xs.length <= 1 ? (xs[0] ?? "") : `${xs.slice(0, -1).join(", ")} and ${xs[xs.length - 1]}`;

/** "a, b, c and 5 more" — a panel paragraph is not the place for eighteen names. */
export function shortList(xs: string[], max = 4): string {
  if (xs.length <= max) return list(xs);
  return `${xs.slice(0, max).join(", ")} and ${xs.length - max} more`;
}

/** "category [via order_lines.category_sales]" → "category (via order_lines.category_sales)". */
export const dimLabel = (d: string): string => d.replace(/ \[via ([^\]]+)\]/, " (via $1)").replace(/_/g, " ");

/**
 * Format a metric value by the semantic layer's declared unit. Pass the
 * metric's definition for a "%" metric: the data service returns some of them
 * as a 0–1 fraction and some in percent points, and only the definition says
 * which (schema.ts percentPoints). Without it a gross margin of 35.7% printed
 * "0.4%". A difference of two readings scales the same way, so a gap or a
 * change goes through here unchanged.
 */
export function byUnit(n: NumericValue, unit: string | undefined, def?: MetricDef): string {
  const u = (unit ?? "").toLowerCase();
  if (u.startsWith("inr") || u === "₹") return inr(n);
  if (u === "%") {
    const raw = finiteNumber(n);
    return pct(def && raw != null ? percentPoints(def, raw) : n, 1).replace(/^\+/, "");
  }
  const value = finiteNumber(n);
  if (value == null) return "—";
  if (u === "ratio" || u === "index") return value.toFixed(2);
  return num(Math.round(value * 10) / 10);
}
