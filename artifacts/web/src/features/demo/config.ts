/** The public demo's fixed copy and links (d2c handoff §13–14). */
export const DEMO_BRAND = "GG Gifts"
export const DEMO_DATA_TO = "Sat 8-Aug-2026" // Munim's sample universe ends 2026-08-08

// The check-up door: the Munim Intelligence website's request form (founder, 5-Oct; d2c website
// brief 4-Oct). No phone number of Abhishek's anywhere, as text or in a wa.me link. Same tab: the
// visitor came from the website's "See the live demo". VITE_CHECKUP_URL overrides it.
const SITE = "https://munim-d2c-web-prod.fly.dev"
export const DOOR_URL = String(import.meta.env.VITE_CHECKUP_URL || `${SITE}/?utm_source=demo#request`)

/**
 * One long page (founder, 29-Sep): Pulse, then Agent, then Boards. `/demo/<id>` scrolls to that
 * section, so older links to the tabbed demo (/demo/agent, /demo/products) still land.
 */
export const DEMO_SECTIONS = [
  { id: "pulse", label: "Pulse" },
  { id: "agent", label: "Agent" },
  { id: "boards", label: "Boards" },
] as const
/** Old tab ids that now live inside a section. */
export const SECTION_ALIAS: Record<string, string> = { products: "boards" }

/** The Pulse section's cards (API: DEMO_CARDS files): both cards of the 09:00 Morning Brief. */
export const DEMO_PULSE_CARDS = [
  { file: "morning-brief", caption: "Card 1 · yesterday against a usual weekday, and the forecast" },
  { file: "morning-brief-2", caption: "Card 2 · every store against its target, month to date" },
] as const

/** The Boards section's toggle: which built-in board each shows (API: DEMO_BOARDS). */
export const DEMO_BOARD_TABS = [
  { slug: "sales-hourly", label: "Sales" },
  { slug: "product-catalogue", label: "Products" },
] as const
