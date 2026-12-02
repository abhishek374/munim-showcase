/**
 * Value aliases (2-Oct-2026, PilotStore join bank J6).
 *
 * "Customers from Instagram vs Google" planned a filter on
 * first_order_utm_source = "instagram"; the store writes `ig`. Fuzzy value
 * search scores "instagram" against "ig" far below the confidence bar (it is
 * an abbreviation, not a typo), so the call ran for a value no row carries and
 * the answer said Instagram had no customers. An alias is what a person means
 * by a different spelling — never a guess the scorer could make.
 *
 * Two sources, merged:
 *   - BASE_VALUE_ALIASES: traffic-source spellings every store uses, for any
 *     source / UTM / channel / referrer column. Each group lists spellings of
 *     ONE source; a query in a group resolves to whichever members the column
 *     actually stores (checked by the caller against the real values).
 *   - the brand overlay's `value_aliases` ("<real table>.<column>" →
 *     {"<what people say>": ["<stored value>", …]}): the spelling clusters
 *     and synonyms the value dictionary generated from the data (case,
 *     plural, typo — `August100` / `AUGUST100`, `Journals` / `Journas`) plus
 *     the brand's own words, for any column; in legacy mode the generated
 *     value-dictionary.generated.ts groups. A group is symmetric: any member
 *     (or the word people say) finds every other member.
 *
 * Pure: says which spellings to look for; the caller decides what exists.
 */
import { spellingGroups } from "./semantic-layer/value-dictionary.js";

/** One group per traffic source; every member is a spelling of the same source. */
export const BASE_VALUE_ALIASES: readonly (readonly string[])[] = [
  ["instagram", "ig", "insta", "instagram.com", "l.instagram.com", "instagram_ads"],
  ["facebook", "fb", "meta", "facebook.com", "m.facebook.com", "l.facebook.com", "lm.facebook.com", "facebook_ads"],
  ["google", "google.com", "googleads", "google_ads", "adwords", "gads", "google ads"],
  ["youtube", "yt", "youtube.com"],
  ["whatsapp", "wa", "wa.me", "whatsapp business"],
  ["email", "e-mail", "mail", "newsletter"],
  ["chatgpt", "chatgpt.com", "openai"],
];

/** Media spellings (Ask v2): paid social is written four ways, and stored as a source too. */
export const BASE_MEDIUM_ALIASES: readonly (readonly string[])[] = [
  ["paid social", "paid_social", "paidsocial", "paid-social", "paid social ads", "social paid"],
  ["google shopping", "product_sync", "shopping", "google_shopping"],
  ["cpc", "ppc", "paid search", "paid_search"],
];

/** Columns the base groups apply to: a traffic source, never a product or store name. */
const SOURCE_COLUMN = /(^|_)(utm_source|source|channel|referr(er|al)?|utm_campaign_source)$/i;
const MEDIUM_COLUMN = /(^|_)(utm_medium|medium)$/i;

const norm = (s: string): string => s.trim().toLowerCase();

/**
 * Spellings to look for when `value` was not found in `table.column`, the
 * value itself excluded, in a stable order (overlay first, then base).
 */
export function aliasesFor(table: string, column: string, value: string): string[] {
  const v = norm(value);
  if (!v) return [];
  const out: string[] = [];
  const push = (x: string) => {
    if (norm(x) !== v && !out.some((o) => norm(o) === norm(x))) out.push(x);
  };
  const overlay = spellingGroups()[`${table}.${column}`];
  if (overlay) {
    for (const [said, stored] of Object.entries(overlay)) {
      if (norm(said) === v || stored.some((s) => norm(s) === v)) {
        push(said.replace(/ \(synonyms\)$/, ""));
        stored.forEach(push);
      }
    }
  }
  const groups = [
    ...(SOURCE_COLUMN.test(column) ? [...BASE_VALUE_ALIASES, ...BASE_MEDIUM_ALIASES] : []),
    ...(MEDIUM_COLUMN.test(column) ? BASE_MEDIUM_ALIASES : []),
  ];
  for (const group of groups) {
    if (group.some((g) => norm(g) === v)) group.forEach(push);
  }
  return out;
}

/** The stored values among `aliases` (case-insensitive), in the stored spelling. */
export function storedAliases(aliases: string[], stored: string[]): string[] {
  const byNorm = new Map(stored.map((s) => [norm(s), s]));
  const hits: string[] = [];
  for (const a of aliases) {
    const s = byNorm.get(norm(a));
    if (s !== undefined && !hits.includes(s)) hits.push(s);
  }
  return hits;
}
