/**
 * Rotating placeholder hints for the Ask composer.
 *
 * The box used to say only "Ask about sales, inventory, campaigns…", which
 * never taught anyone the magic words. Each hint names ONE mode and the word
 * that triggers it — and only modes that actually work today. When a new mode
 * ships (e.g. "export" once the server-side extract lands), it earns a line
 * here; nothing gets hinted before it works.
 */
export const COMPOSER_HINTS = [
  "Ask about sales, inventory, campaigns…",
  'Say "report" to get charts and tables together',
  'Ask "why did … drop?" and Munim investigates the cause',
  'Want just the numbers? Ask for "a table of …"',
  'After an answer, say "add this to my board"',
  'Say "make this a pulse" to get it on a schedule',
] as const

/** How long each hint holds before the next fades in. */
export const HINT_ROTATE_MS = 6000

/**
 * The hint at `index`. A brand (presets loaded) gets a first hint that names
 * what every brand has — the legacy one names inventory and campaigns, which
 * an online-only brand may not have; the mode hints are the same for all.
 */
export const BRAND_FIRST_HINT = "Ask about sales, orders, products, customers…"

export function composerHintFor(index: number, brand: boolean): string {
  const i = ((index % COMPOSER_HINTS.length) + COMPOSER_HINTS.length) % COMPOSER_HINTS.length
  return brand && i === 0 ? BRAND_FIRST_HINT : COMPOSER_HINTS[i]!
}
