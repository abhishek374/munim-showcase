/**
 * Table grammar — the shared shell the generic board renderers draw inside.
 *
 * Phase B collapses the ~22 bespoke vizKind renderers onto a small set of
 * generic, registry-driven ones. The pieces that were duplicated (or trapped
 * local) across the bespoke tiles live here ONCE so every renderer — built-in
 * or Ask-generated — enforces the same design law and cannot drift:
 *
 *   - the ± section-outline toggle + section-header row + top-N fold note,
 *   - the indented first cell with the left group rule,
 *   - the threshold colour helpers (band / ceiling / floor), coloured only on a
 *     miss and never against a running (MTD) period,
 *   - the number grammar (re-exported from BoardChrome — `inr` already encodes
 *     the founder's locked digit budget: ≤4 integer digits + ≤2 decimals,
 *     L→Cr at ≥1 Cr, so `₹1.42Cr · ₹18.6L · ₹9.4k · ₹742`).
 *
 * These were the mockup's grammar living inside InventoryTiles.tsx; they are
 * board-agnostic, so the Sales / Product / Hourly renderers share them too.
 * `docs/BOARD-DESIGN-GUIDELINES.md` is the law; this file is its code form.
 */
import { useCallback, useContext, useState, type ReactNode } from "react"
import { createPortal } from "react-dom"
import { cn } from "@/lib/utils"
import { TileHeaderSlot } from "@/features/boards/components/BoardChrome"
// The base cell/number primitives already live in BoardChrome (the shared
// furniture home). Re-export the number grammar so a renderer needs one import.
export { inr, num, pct, StatusBadge, type StatusTone } from "@/features/boards/components/BoardChrome"

/** Rows shown before a section's + reveals the rest (the mockup's fold-to-top-N). */
export const TOP_N = 5

// ── Number grammar (digit budget) ───────────────────────────────────────────────

/**
 * General digit-budget formatter for NON-₹ metrics — the locked rule applied to
 * a plain count/ratio: ≤4 integer digits + ≤2 decimals, up-unit (k / L / Cr) to
 * shed integer digits, preferring the shortest faithful form. `inr` is the ₹
 * form of the same rule; use that for money. Built-in tiles keep their existing
 * per-cell formatting (byte-identical); reach for this where a metric has no
 * bespoke format yet — e.g. an Ask-generated numeric column.
 */
export function fmtNum(n: number | null | undefined): string {
  if (n == null || Number.isNaN(n)) return "—"
  const abs = Math.abs(n)
  // Up-unit only once the integer part would exceed the 4-digit ceiling.
  if (abs >= 1_00_00_000) return trimDec(n / 1_00_00_000) + "Cr"
  if (abs >= 10_00_000) return trimDec(n / 1_00_000) + "L" // ≥10L keeps ≤4 int digits
  if (abs >= 10_000) return trimDec(n / 1_000) + "k" // ≥10k → up-unit to k
  if (Number.isInteger(n)) return n.toLocaleString("en-IN")
  return trimDec(n)
}

/** ≤2 decimals, trailing zeros dropped — the "shortest faithful form" rule. */
function trimDec(n: number): string {
  return Number(n.toFixed(2)).toString()
}

// ── Threshold colour (a miss, never a running period) ────────────────────────────

/**
 * Colour ONLY on a miss, and never colour a running (MTD) period against a
 * full-period target (guideline 1.1). Three directions cover every board KPI:
 * a band [lo,hi], a ceiling (≤ max is good), a floor (≥ min is good).
 */
export function bandColor(
  value: number | null | undefined,
  lo: number,
  hi: number,
  running = false,
): string {
  if (value == null || running) return "var(--ink)"
  return value >= lo && value <= hi ? "var(--pos)" : "var(--neg)"
}
export function ceilingColor(value: number | null | undefined, max: number, running = false): string {
  if (value == null || running) return "var(--ink)"
  return value <= max ? "var(--pos)" : "var(--neg)"
}
export function floorColor(value: number | null | undefined, min: number, running = false): string {
  if (value == null || running) return "var(--ink)"
  return value >= min ? "var(--pos)" : "var(--neg)"
}

// ── Section machinery ────────────────────────────────────────────────────────────

/**
 * Open/closed state for a tile's collapsible SECTION GROUPS.
 *
 * Two layers, highest priority first: a hand toggle on this section (the click
 * was about this group), else the section's own `defaultOpen` — the design
 * default ("action-bearing sections open, reference collapsed") that every
 * board ships with. Anything with collapsible groups uses this hook so there
 * is one behaviour to reason about.
 *
 * There used to be a third layer between them: a board-wide Open / Collapsed
 * control in the "⋯" menu, backed by an app-wide remembered preference
 * (SectionsContext). Removed 16-Sep-2026 — it added nothing a reader could not
 * do with the ± toggles on the tile, and a control that changes every card on
 * the board from the header is exactly what BOARD-DESIGN-GUIDELINES §7 says
 * not to build. Because that layer only ever applied after the control was
 * clicked, a fresh board looks the same before and after its removal.
 *
 * Scope is section groups. Row-level drills — a value's disclosure in
 * FacetedTable, RowDrillPanel's detail — are a different affordance and are
 * deliberately left alone.
 */
export function useSectionDensity() {
  const [byHand, setByHand] = useState<Record<string, boolean>>({})

  const isOpen = useCallback(
    (id: string, defaultOpen: boolean) => byHand[id] ?? defaultOpen,
    [byHand],
  )
  const toggle = useCallback(
    (id: string, currentlyOpen: boolean) =>
      setByHand((prev) => ({ ...prev, [id]: !currentlyOpen })),
    [],
  )
  return { isOpen, toggle }
}

/** The one collapse affordance — a 15px square +/− "outline group" button. */
export function OutlineToggle({ open, onClick }: { open: boolean; onClick: () => void }) {
  return (
    <button
      onClick={onClick}
      className="num shrink-0"
      aria-label={open ? "Collapse" : "Expand"}
      data-no-print
      style={{
        width: 15,
        height: 15,
        marginTop: 1,
        border: "1px solid var(--rule2)",
        borderRadius: 3,
        background: "var(--surface)",
        color: "var(--mut)",
        fontSize: 12,
        lineHeight: 0,
        display: "flex",
        alignItems: "center",
        justifyContent: "center",
        cursor: "pointer",
        padding: 0,
      }}
    >
      {open ? "−" : "+"}
    </button>
  )
}

/** First cell of a section's data row — indented, with the left group rule.
 *  Mirrors Td's own size ramp (BoardChrome.tsx) since it renders a raw `<td>`
 *  rather than wrapping Td — the indent/rule-line layout needs its own
 *  padding, so it can't just pass through, but the type sizes must match. */
export function IndentTd({
  children,
  size = "lg",
}: {
  children: ReactNode
  /** "lg" is the default — see Td in BoardChrome.tsx for the rule. */
  size?: "sm" | "lg"
}) {
  return (
    <td
      className={size === "lg" ? "text-[14.5px] py-[4px] relative" : "text-[13px] py-[9px] relative"}
      style={{ paddingLeft: 36, paddingRight: 12 }}
    >
      <span
        style={{ position: "absolute", left: 19, top: 0, bottom: 0, width: 1, background: "var(--rule2)" }}
      />
      {children}
    </td>
  )
}

/**
 * A SKU's name + optional product thumbnail, with the subtext line every
 * name+category row already carries (category, store, drop% — whatever the
 * caller passes). Drop-in replacement for the `{it.name}<div>...</div>` block
 * every product-row tile used to inline — one place so a future visual change
 * (size, fallback, lazy-load) doesn't need touching 8 call sites again.
 *
 * `image` is optional and may be missing or fail to load (not every SKU has
 * a confident match yet) — on error the thumbnail is removed rather than
 * showing a broken-image icon, degrading to the pre-image text-only row.
 */
/**
 * The part of a product title that tells it apart from its siblings, for a
 * phone row where the thumbnail already shows the family: everything after
 * the first " - " ("Socks - Sushi" → "Sushi", "Slipper Gingham HK - Beige /
 * 38-39" → "Beige / 38-39"). A trailing "· SKU …1234" is kept — it is what
 * separates two listings of the same product. A title with no " - " is
 * returned whole.
 */
export function shortSkuName(name: string): string {
  const i = name.indexOf(" - ")
  if (i <= 0) return name
  const rest = name.slice(i + 3).trim()
  return rest.length > 0 ? rest : name
}

/**
 * Phone split of a product title: the short name, and the "SKU …1234" tail
 * that tells two listings apart. On a phone the tail moves to the small grey
 * line under the name, so the name itself fits two lines.
 */
export function splitSkuTail(name: string): { main: string; sku: string | null } {
  const short = shortSkuName(name)
  // Both tail forms the data service writes: "· SKU …1234" and "#1234".
  const m = short.match(/^(.*?)\s*(?:·\s*(SKU\s.+)|(#[\w-]+))$/)
  const sku = m ? (m[2] ?? m[3] ?? null) : null
  return m && m[1] && sku ? { main: m[1], sku } : { main: short, sku: null }
}

export function SkuCell({
  name,
  image,
  subtitle,
  wrap = false,
}: {
  name: ReactNode
  image?: string | null
  subtitle?: ReactNode
  /** Wrap the name onto the row's existing line-height instead of
   * single-line-truncating it with an ellipsis, capped at 2 lines (3 for a
   * genuinely long name) with its own ellipsis past that — an unbounded
   * wrap ran some real catalogue names ("Greeting Card - Sometimes You
   * Forget That You're Amazing...") to 5-6 lines, which is what this was
   * trying to avoid in the first place (Abhishek, 3-Sep: "it can do 2
   * lines... not 6 lines"). Off by default — the other 8 call sites of this
   * component keep today's truncate behaviour — opt in per tile where the
   * SKU column has real width to give the name (BOARD-DESIGN-GUIDELINES.md
   * §4), e.g. Web Flow's Product opportunities tile. */
  wrap?: boolean
}) {
  const [broken, setBroken] = useState(false)
  const showThumb = !!image && !broken
  const phone = typeof name === "string" ? splitSkuTail(name) : null
  return (
    <div className="flex items-center gap-2.5">
      {showThumb && (
        <img
          src={image!}
          alt=""
          loading="lazy"
          onError={() => setBroken(true)}
          className="shrink-0 rounded-[6px] object-cover"
          style={{ width: "var(--sku-thumb, 30px)", height: "var(--sku-thumb, 30px)", border: "1px solid var(--rule2)", background: "var(--panel)" }}
        />
      )}
      <div className="min-w-0">
        {/* Phone (20-Nov-2026): the picture carries the product family, so the
            name drops its family prefix ("DIY Block Set Super Hero - Spider
            Man" → "Spider Man") and wraps to two lines; the full title is the
            tap/hover title. Desktop keeps the full name. A name that is not a
            plain string shows as-is. */}
        {typeof name === "string" ? (
          <>
            <div className={cn("gg-phone-hide", wrap ? "whitespace-normal break-words leading-snug line-clamp-2" : "truncate")} title={name}>
              {name}
            </div>
            <div className="gg-phone-only whitespace-normal break-words leading-snug line-clamp-2" title={name}>
              {phone!.main}
            </div>
          </>
        ) : (
          <div className={wrap ? "whitespace-normal break-words leading-snug line-clamp-2" : "truncate"}>{name}</div>
        )}
        {(subtitle != null || phone?.sku) && (
          <div className="text-[10.5px] truncate" style={{ color: "var(--mut2)" }}>
            {subtitle}
            {phone?.sku && (
              <span className="gg-phone-only">
                {subtitle != null ? " · " : ""}
                {phone.sku}
              </span>
            )}
          </div>
        )}
      </div>
    </div>
  )
}

/** "showing top N · + for all M" / "M rows · − to collapse". */
export function sectionNote(total: number, open: boolean, unit = "rows"): string {
  if (total <= TOP_N) return `${total} ${unit}`
  return open ? `all ${total} ${unit} · − to collapse` : `showing top ${TOP_N} · + for all ${total}`
}

// ── Tile control strip ───────────────────────────────────────────────────────────

/**
 * The ONE home for a tile's filter row (channel, window, store, month…).
 *
 * Placement is design law, not a per-tile choice. Guideline 7: "filters live
 * top-right of the card header, on the same line as the title — never a separate
 * bar underneath", added after the Product board review found that a full-width
 * bar below the header read as misalignment and wasted white space. So this
 * PORTALS into the slot TileCard exposes in its header rather than rendering a
 * strip above the table.
 *
 * Outside a TileCard (Ask tiles, bare stat bands, tests) there is no header to
 * project into, so it falls back to rendering in place — still right-aligned, so
 * the fallback degrades to the old placement rather than to a left-aligned bar.
 *
 * Five tiles had hand-rolled this div and three had drifted left; that is the
 * copy-drift this grammar exists to prevent — every renderer's `control` prop
 * should be a TileControls and nothing else.
 *
 * `label` is the optional muted caption ("Channel", "Store"). Omit it when the
 * segment names already say what they switch (Overall / Retail / Website).
 */
export function TileControls({
  label,
  inline = false,
  children,
}: {
  label?: string
  /**
   * Keep the control where it is written instead of portaling it to the card
   * header. For a control that drives a SUB-SECTION of a tile rather than the
   * tile itself — the month switch on a category breakdown, say — the header is
   * the wrong place: guideline 7 also says put a control next to what it drives,
   * and the breakdown can sit a full table below the header.
   */
  inline?: boolean
  children: ReactNode
}) {
  const slot = useContext(TileHeaderSlot)
  const body = (
    <>
      {label && (
        <span
          className="text-[10.5px] uppercase"
          style={{ color: "var(--mut2)", letterSpacing: ".06em" }}
        >
          {label}
        </span>
      )}
      {children}
    </>
  )
  if (slot && !inline) return createPortal(body, slot)
  return (
    <div className="flex items-center justify-end gap-2.5 px-4 md:px-5 pb-2.5 flex-wrap" data-no-print>
      {body}
    </div>
  )
}

/**
 * The segmented switch itself — one pill row, active segment inked. Was copied
 * verbatim into five tiles; it lives here so the size ladder and the active
 * treatment stay identical everywhere.
 */
export function Segmented<T extends string | number>({
  value,
  options,
  onPick,
}: {
  value: T
  // NoInfer pins T to `value`. Without it a `Dispatch<SetStateAction<T>>` handler
  // offers `T | ((prev: T) => T)` as an inference candidate, which fails the
  // string|number constraint and silently widens T to the constraint itself.
  options: readonly (readonly [NoInfer<T>, string])[]
  onPick: (v: NoInfer<T>) => void
}) {
  return (
    <div className="flex rounded-[9px] border p-0.5 flex-wrap" style={{ borderColor: "var(--rule2)" }}>
      {options.map(([key, label]) => (
        <button
          key={String(key)}
          onClick={() => onPick(key)}
          className="text-[11.5px] px-2.5 rounded-[7px] h-9 md:h-[22px]"
          style={{
            background: value === key ? "var(--ink)" : "transparent",
            color: value === key ? "var(--bg)" : "var(--mut)",
          }}
        >
          {label}
        </button>
      ))}
    </div>
  )
}
