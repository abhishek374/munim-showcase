/**
 * "₹2.53L", "₹82.9K", "₹640" — the compact Indian-rupee figure the answer prose
 * uses (lakh and crore to two decimals, thousands to one). Signed when asked.
 *
 * Its own module so a pure renderer (whatsapp-cloud/render-image.ts) can print
 * the same figure the answer's sentence does without importing the executor.
 */
export function compactInr(n: number, signed = false): string {
  const a = Math.abs(n);
  const sign = n < 0 ? "−" : signed ? "+" : "";
  if (a >= 1e7) return `${sign}₹${(a / 1e7).toFixed(2)}Cr`;
  if (a >= 1e5) return `${sign}₹${(a / 1e5).toFixed(2)}L`;
  if (a >= 1e3) return `${sign}₹${(a / 1e3).toFixed(1)}K`;
  return `${sign}₹${Math.round(a).toLocaleString("en-IN")}`;
}
