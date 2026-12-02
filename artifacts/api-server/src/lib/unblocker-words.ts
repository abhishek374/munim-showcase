/**
 * Unblocker codes → plain words.
 *
 * The d2c exporter's capability sheet tags each missing source with a short
 * code ("[PIX]", "door counter [FOOT]", "[PIX][PG]"). Those codes reached
 * owners verbatim in Ask refusals ("Needs: [PIX]"). parseCapabilities runs
 * every unblocker through plainUnblocker, so the gate, boards and Ask all
 * read words. Text with no code is returned unchanged.
 */

export const UNBLOCKER_CODES: Readonly<Record<string, string>> = {
  META: "Meta Ads connected",
  GK: "GoKwik checkout data",
  PG: "payment gateway data",
  POS: "physical-store sales (POS)",
  FOOT: "door-counter footfall",
  PIX: "a website event stream (web pixel)",
  PROBE: "a site uptime probe",
  CRM: "CRM campaign sends with holdouts",
  CFG: "a setting in Munim's configuration",
};

function joinAnd(items: string[]): string {
  if (items.length <= 1) return items.join("");
  return `${items.slice(0, -1).join(", ")} and ${items.at(-1)}`;
}

/** "door counter [FOOT]" → "Needs door-counter footfall"; "[PIX][PG]" → "Needs a website event stream (web pixel) and payment gateway data". */
export function plainUnblocker(text: string): string {
  if (!/\[[A-Z]{2,6}\]/.test(text)) return text;
  const codes: string[] = [];
  const rest = text
    .replace(/\[([A-Z]{2,6})\]/g, (m, code: string) => {
      const words = UNBLOCKER_CODES[code];
      if (!words) return m;
      if (!codes.includes(words)) codes.push(words);
      return "";
    })
    .replace(/\s{2,}/g, " ")
    .trim()
    .replace(/^[,;:+&\s-]+|[,;:+&\s-]+$/g, "");
  if (!codes.length) return text;
  const needs = `Needs ${joinAnd(codes)}`;
  // Words left beside a code ("door counter", "sends with holdouts") usually
  // repeat what the code's own words say; keep them only when they add more.
  const words = rest.toLowerCase().split(/[\s-]+/).filter(Boolean);
  if (!words.length || codes.some((c) => words.every((w) => c.toLowerCase().includes(w)))) return needs;
  return `${needs} (${rest})`;
}
